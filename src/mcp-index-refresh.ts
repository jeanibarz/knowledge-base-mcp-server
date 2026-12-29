// mcp-index-refresh.ts
import * as fsp from 'fs/promises';
import { FaissIndexManager } from './FaissIndexManager.js';
import { readStoredIndexType, readStoredModelName } from './model-storage-layout.js';
import { resolveRetrieveRefreshMode } from './config/retrieval.js';
import { resolveRefreshQuiesceMs } from './config/ingest.js';
import { WriteLockContentionError, withWriteLock } from './write-lock.js';
import { logger } from './logger.js';
import * as path from 'path';
import { BackgroundRefreshCoordinator, type RetrieveIndexStatus } from './retrieve-refresh.js';
import { parseModelId, type EmbeddingProvider } from './model-id.js';

// RFC 022 — backoff for the background refresh that waits out a lock holder.
const MUTATION_REFRESH_RETRY_MIN_MS = 1_000;
const MUTATION_REFRESH_RETRY_MAX_MS = 30_000;
// RFC 022 — one re-run after a failed run or a run that deferred the new file.
const MUTATION_REFRESH_REARM_MS = 5_000;

/**
 * Upper bound on cached committed-index snapshots (one per model id, least
 * recently used evicted first). A server only ever serves the handful of models
 * registered on the host, so this is a safety net against unbounded growth over
 * a long-lived process (each entry pins a loaded read-only FAISS index), not a
 * tuning knob. An evicted model simply reloads its snapshot on the next
 * retrieval that needs one.
 */
export const COMMITTED_SNAPSHOT_MAX_ENTRIES = 8;

/**
 * Collaborators the controller cannot own itself: the server's in-flight
 * startup warmup (a synchronous refresh waits for it) and its read-only
 * manager factory (used for committed-snapshot loads).
 */
export interface IndexRefreshDeps {
  getActiveWarmup: () => Promise<void> | null;
  createReadOnlyManager: (modelId: string) => Promise<FaissIndexManager>;
}

export async function createReadOnlyManagerForModel(modelId: string): Promise<FaissIndexManager> {
  const { provider } = parseModelId(modelId);
  const modelName = await readStoredModelName(modelId);
  if (modelName === null) {
    throw new Error(`model_name.txt missing for "${modelId}" - corrupt model directory`);
  }
  const manager = new FaissIndexManager({
    provider: provider as EmbeddingProvider,
    modelName,
    indexType: await readStoredIndexType(modelId),
  });
  await manager.initialize({ readOnly: true });
  return manager;
}

/**
 * Owns the two background-refresh coordinators (read-triggered and
 * mutation-triggered), the mutation-refresh shutdown flag and wake-ups, and the
 * per-model committed-snapshot cache.
 */
export class IndexRefreshController {
  readonly retrieveRefresh = new BackgroundRefreshCoordinator();
  // RFC 022 — mutation-triggered refreshes run on their own coordinator so a run
  // that is waiting out a long lock holder never looks like an in-flight read refresh
  // (`refreshForRetrieve` would otherwise park on it instead of failing fast).
  readonly mutationRefresh = new BackgroundRefreshCoordinator();
  // RFC 022 — set on shutdown so a background mutation refresh stops waiting for the lock.
  mutationRefreshStopped = false;
  private readonly mutationRefreshWake = new Map<string, () => void>();
  private readonly committedSnapshots = new Map<string, { token: string; load: Promise<FaissIndexManager | null> }>();

  constructor(private readonly deps: IndexRefreshDeps) {}

  /** Stops new background mutation refreshes and wakes any that are sleeping between retries. */
  stop(): void {
    this.mutationRefreshStopped = true;
    for (const wake of this.mutationRefreshWake.values()) wake();
  }

  /**
   * Issue #1228 — the dense/hybrid pre-search refresh, gated by
   * `KB_RETRIEVE_REFRESH_MODE`. Returns the manager to search with plus the
   * `index_status` to report.
   *
   * - `sync` (default): the historical inline refresh under the per-model
   *   write lock; no status, so the response stays byte-identical.
   * - `off`: no refresh, search the loaded index; `stale_unchecked`.
   * - `async`: join or start the model's single background refresh. While it
   *   is in flight the shared writer manager is being mutated (a rebuild sets
   *   its index to null, then fills a partial new one), so the search is
   *   served from a read-only manager of the last committed version
   *   (`served_from: 'committed_snapshot'`). With no committed version it
   *   awaits the in-flight refresh; if that refresh failed, its error is
   *   thrown as `sync` would (never reported as `fresh`).
   * - Cold start (`async`/`off`, no loaded index, no refresh in flight):
   *   synchronous refresh so the first call still returns results.
   *
   * The background refresh covers all KBs of the model (like the trigger
   * watcher), so one in-flight run serves every scope.
   */
  async refreshForRetrieve(
    manager: FaissIndexManager,
    knowledgeBaseName: string | undefined,
    knowledgeBaseNames: readonly string[] | undefined,
  ): Promise<{ searchManager: FaissIndexManager; indexStatus: RetrieveIndexStatus | undefined }> {
    const mode = resolveRetrieveRefreshMode();
    const refreshSync = async () => {
      if (this.deps.getActiveWarmup() !== null) {
        await this.deps.getActiveWarmup();
      }
      return withWriteLock(manager.modelDir, async () => {
        if (knowledgeBaseNames !== undefined) {
          for (const name of knowledgeBaseNames) {
            await manager.updateIndex(name);
          }
        } else {
          await manager.updateIndex(knowledgeBaseName);
        }
      });
    };
    if (mode === 'sync') {
      await refreshSync();
      return { searchManager: manager, indexStatus: undefined };
    }
    const key = manager.modelDir;
    if (mode === 'off') {
      if (!manager.hasLoadedIndex) {
        await refreshSync();
        return { searchManager: manager, indexStatus: { refresh_mode: 'off', state: 'fresh' } };
      }
      return { searchManager: manager, indexStatus: { refresh_mode: 'off', state: 'stale_unchecked' } };
    }
    if (!manager.hasLoadedIndex && !this.retrieveRefresh.isRefreshing(key)) {
      await refreshSync();
      return { searchManager: manager, indexStatus: { refresh_mode: 'async', state: 'fresh' } };
    }
    this.retrieveRefresh.trigger(key, () =>
      withWriteLock(manager.modelDir, () => manager.updateIndex(undefined)).then(() => undefined));
    const snapshot = await this.getCommittedSnapshot(manager);
    if (snapshot !== null) {
      return {
        searchManager: snapshot,
        indexStatus: { refresh_mode: 'async', state: 'refreshing', served_from: 'committed_snapshot' },
      };
    }
    // Nothing committed to fall back on: wait for the in-flight refresh.
    // A failed run leaves the writer index partial and unsaved: surface the
    // refresh error exactly as `sync` would, never label it `fresh`.
    const outcome = await this.retrieveRefresh.settled(key);
    if (!outcome.ok) throw outcome.error;
    if (!manager.hasLoadedIndex) await refreshSync();
    return { searchManager: manager, indexStatus: { refresh_mode: 'async', state: 'fresh' } };
  }

  /**
   * Read-only manager of the last committed index version, cached per model
   * and reused while the committed version is unchanged. The cache key is the
   * `index` pointer target plus that directory's inode and mtime, because
   * version numbers can restart and reuse a name. Concurrent callers share one
   * load. Null when no version is committed or it cannot be loaded (a failed
   * load is not cached, so the next call retries).
   */
  private async getCommittedSnapshot(manager: FaissIndexManager): Promise<FaissIndexManager | null> {
    let token: string;
    try {
      const target = await fsp.readlink(path.join(manager.modelDir, 'index'));
      const st = await fsp.stat(path.resolve(manager.modelDir, target));
      token = `${target}:${st.ino}:${st.mtimeMs}`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EINVAL') return null;
      throw err;
    }
    const cached = this.committedSnapshots.get(manager.modelId);
    if (cached !== undefined && cached.token === token) {
      // Re-insert so Map iteration order stays least- to most-recently used.
      this.committedSnapshots.delete(manager.modelId);
      this.committedSnapshots.set(manager.modelId, cached);
      return cached.load;
    }
    const load = (async (): Promise<FaissIndexManager | null> => {
      try {
        const snapshot = await this.deps.createReadOnlyManager(manager.modelId);
        return snapshot.hasLoadedIndex ? snapshot : null;
      } catch (err) {
        logger.warn(`Committed index snapshot unavailable for ${manager.modelId}: ${(err as Error).message}`);
        return null;
      }
    })();
    const entry = { token, load };
    this.committedSnapshots.delete(manager.modelId);
    this.committedSnapshots.set(manager.modelId, entry);
    while (this.committedSnapshots.size > COMMITTED_SNAPSHOT_MAX_ENTRIES) {
      const oldest = this.committedSnapshots.keys().next().value as string;
      this.committedSnapshots.delete(oldest);
    }
    void load.then((snapshot) => {
      if (snapshot === null && this.committedSnapshots.get(manager.modelId) === entry) {
        this.committedSnapshots.delete(manager.modelId);
      }
    });
    return load;
  }

  /**
   * RFC 022 — queue the embed for a document accepted while another writer
   * held the model's write lock. Starts (or, if one is running, queues one
   * coalesced follow-up behind) a background refresh of every KB of the model.
   * The run itself waits for the lock holder: it retries on contention, with
   * backoff, instead of failing after the short mutation budget, so a long
   * reindex only delays the embed. If this process exits first nothing is
   * lost: the file is on disk and its hash sidecar is stale or absent, so the
   * next refresh from any process (trigger watcher, `kb reindex`, retrieval)
   * embeds it.
   */
  scheduleMutationRefresh(manager: FaissIndexManager): 'refreshing' | 'queued' {
    const key = manager.modelDir;
    const wasRunning = this.mutationRefresh.isRefreshing(key);
    // Shutting down: do not start new background work. The file is already on
    // disk, so the next refresh from any process embeds it.
    if (!this.mutationRefreshStopped) {
      this.mutationRefresh.trigger(
        key,
        () => this.refreshModelWhenLockFree(manager),
        { followUp: true },
      );
    }
    return wasRunning ? 'refreshing' : 'queued';
  }

  /** Sleeps `ms` (unref'd); shutdown wakes every sleeper early. Resolves false if shutdown began. */
  private async sleepUnlessStopped(key: string, ms: number): Promise<boolean> {
    await new Promise<void>((resolve) => {
      if (this.mutationRefreshStopped) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.mutationRefreshWake.set(key, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.mutationRefreshWake.delete(key);
    return !this.mutationRefreshStopped;
  }

  /** True when the last refresh left a file for "a later refresh" (quiesce or changed-during-scan). */
  private lastRefreshDeferredFiles(manager: FaissIndexManager): boolean {
    const summary = typeof manager.getLastIndexUpdateSummary === 'function'
      ? manager.getLastIndexUpdateSummary()
      : undefined;
    return (summary?.warnings ?? []).some((w) =>
      w.code === 'KB_REFRESH_NOT_QUIESCENT' || w.code === 'KB_REFRESH_FILE_CHANGED_DURING_SCAN');
  }

  async refreshModelWhenLockFree(manager: FaissIndexManager): Promise<void> {
    const key = manager.modelDir;
    let delayMs = MUTATION_REFRESH_RETRY_MIN_MS;
    let rearmed = false;
    for (;;) {
      if (this.mutationRefreshStopped) {
        throw new Error('background mutation refresh abandoned: server is shutting down');
      }
      try {
        await withWriteLock(key, () => manager.updateIndex(undefined));
        if (rearmed || !this.lastRefreshDeferredFiles(manager)) return;
        // A file was skipped as not yet quiescent / changed mid-scan and nothing
        // else will retry it: re-arm once after the quiesce window.
        rearmed = true;
        delayMs = Math.max(MUTATION_REFRESH_REARM_MS, resolveRefreshQuiesceMs() + 500);
      } catch (err) {
        if (err instanceof WriteLockContentionError) {
          delayMs = Math.min(delayMs * 2, MUTATION_REFRESH_RETRY_MAX_MS);
        } else if (!rearmed) {
          // A failed run is retried once with backoff before giving up.
          rearmed = true;
          delayMs = MUTATION_REFRESH_REARM_MS;
        } else {
          throw err;
        }
      }
      if (!(await this.sleepUnlessStopped(key, delayMs))) {
        throw new Error('background mutation refresh abandoned: server is shutting down');
      }
    }
  }
}
