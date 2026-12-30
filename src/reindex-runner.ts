// RFC 017 M0b — orchestration for `kb reindex --with-context`.
//
// The initial contextual backfill is delegated to the existing
// `FaissIndexManager.updateIndex(undefined, { force: true })` path —
// that walks every KB, re-embeds every chunk through the adapter
// (patched by M0a to apply contextual prefaces upstream of the
// embedder), and atomically swaps the FAISS index per RFC 014. Once the
// contextual-preface sidecar cache is warm, follow-up runs delegate to
// the normal incremental `updateIndex()` path so unchanged files do not
// get re-embedded every day. M0b's job is the orchestration around it:
//
//  1. Resolve in-scope KBs (default: every registered KB). Count total
//     chunks from existing chunk manifests and estimate cold-preface plus
//     possible whole-index embedding-rebuild work.
//  2. Refuse to start inside the LRA cron window (06:00-10:30 UTC) or
//     when the estimated runtime would cross it, unless `--force`.
//  3. Check for a peer reindex via `.reindex.run.json` + PID liveness;
//     refuse if alive; clean up the stale file (zombie) otherwise.
//  4. Write `.reindex.run.json` with this process's PID + scope. The
//     trigger watcher consults this file before grabbing the per-model
//     write lock, deferring its update until we finish (M0b §5 step 5).
//  5. Run `updateIndex(undefined, { force })`, where `force` is true
//     only while the contextual-preface estimate still has cold chunks.
//  6. Delete `.reindex.run.json` on success or failure.
//
// The manager initialization and update are both serialized under the
// per-model write lock. The `.reindex.run.json` file remains the
// *cooperative* coordination signal for the trigger watcher, while the lock
// is the strict serialization boundary for every writer.

import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';

import {
  FAISS_INDEX_PATH,
  KNOWLEDGE_BASES_ROOT_DIR,
} from './config/paths.js';
import { emitCanonicalLog } from './canonical-log.js';
import {
  isContextualRetrievalEnabled,
  type ContextualErrorCode,
} from './config/contextual-preface.js';
import {
  aggregateContextualSidecarStats,
  classifyContextualSidecarChunks,
} from './contextual-preface.js';
import { KBError } from './errors.js';
import { FaissIndexManager, type IndexUpdateSummary } from './FaissIndexManager.js';
import { parseModelId, type EmbeddingProvider } from './model-id.js';
import { ActiveModelResolutionError, resolveActiveModel } from './model-resolution.js';
import { readStoredIndexType, readStoredModelName } from './model-storage-layout.js';
import { writeFileAtomicDurable } from './file-utils.js';
import { listKnowledgeBases } from './kb-fs.js';
import { logger } from './logger.js';
import { readLlmContextPolicy } from './sensitivity-policy.js';
import { isPidAlive } from './process-liveness.js';
import {
  isRunStateActiveSync,
  REINDEX_RUN_FILENAME,
  REINDEX_RUN_SCHEMA_VERSION,
  REINDEX_RUN_STALE_MS,
  runStateFilePath,
  type RunStateFile,
} from './reindex-run-state.js';
import { WriteLockContentionError, withWriteLock } from './write-lock.js';

export { isPidAlive } from './process-liveness.js';
export {
  isRunStateActiveSync,
  REINDEX_RUN_FILENAME,
  REINDEX_RUN_SCHEMA_VERSION,
  REINDEX_RUN_STALE_MS,
  runStateFilePath,
  type RunStateFile,
} from './reindex-run-state.js';

// RFC 017 §5 step 1 — cold-case per-chunk cost upper bound. Used by the
// self-runtime estimator. Tuned to 8s based on cold KV-cache miss
// latency observed against Qwen3.6-35B-A3B at the deployed context;
// warm tenancy lands closer to 1-2s but the guard uses the ceiling.
export const REINDEX_PER_CHUNK_ESTIMATE_MS = 8_000;

// A changed file can make the incremental FAISS path rebuild the whole
// index because individual vectors cannot be deleted. Price that possible
// rebuild at the observed steady-state throughput (~30ms/chunk) so a warm
// contextual-preface cache does not reduce a non-trivial run to 0 seconds.
export const REINDEX_EMBEDDING_PER_CHUNK_ESTIMATE_MS = 30;

// RFC 017 §5 step 2 — LRA cron guard window in UTC. Hard-coded rather
// than env-tunable: there is exactly one operator and one downstream
// consumer (the local-research-agent cron), and `--force` is the
// documented escape hatch.
export const REINDEX_GUARD_WINDOW_START_UTC = { hour: 6, minute: 0 };
export const REINDEX_GUARD_WINDOW_END_UTC = { hour: 10, minute: 30 };

// Run-state constants (`REINDEX_RUN_FILENAME`, `REINDEX_RUN_SCHEMA_VERSION`,
// `REINDEX_RUN_STALE_MS`), `RunStateFile`, `runStateFilePath`, and
// `isRunStateActiveSync` live in `src/reindex-run-state.ts` and are
// re-exported above.

export interface ReindexOptions {
  /**
   * KB names supplied by the CLI. They are validated in production, but the
   * estimate, guard arithmetic, summary, and actual update all use every
   * registered KB because `updateIndex` is always invoked with an `undefined`
   * (whole-corpus) scope; see `runManagerUpdateIndex`. A partial rebuild would
   * orphan the other shelves' vectors in the single-index-per-model FAISS
   * layout. Empty array means "every registered KB". The `resolveKbs` test
   * seam may return a deterministic scope.
   */
  knowledgeBases: readonly string[];
  /**
   * Skip the LRA-cron guard AND the self-runtime-budget guard. Operators
   * pass `--force` from the CLI; tests pass `force: true` directly.
   */
  force: boolean;
  /**
   * Issue #1043 — explicit `--model=<id>` override. When set, it is passed to
   * `resolveActiveModel` as the per-call override (validated + must be a
   * registered model). When omitted, the reindex targets the ACTIVE model from
   * `active.txt` (the same precedence `kb search` uses), NOT whatever
   * `OLLAMA_MODEL`/`EMBEDDING_PROVIDER` env happens to be set — see the manager
   * resolution in `runReindex`.
   */
  model?: string;
  /**
   * Test seam: the manager whose model directory and embeddings will be
   * the target. Production callers omit this and the orchestrator resolves
   * the active model (`active.txt` / `--model`) and constructs the manager.
   */
  manager?: FaissIndexManager;
  /**
   * Test seam: current wall-clock UTC date for guard arithmetic. Used
   * for deterministic boundary tests.
   */
  now?: Date;
  /** Test seam: bypass disk listing for KB resolution. */
  resolveKbs?: () => Promise<string[]>;
  /**
   * Test seam: bypass the actual updateIndex call (which requires a
   * working embedding provider). Returns a synthetic IndexUpdateSummary.
   */
  runUpdateIndex?: (args: { force: boolean }) => Promise<IndexUpdateSummary>;
}

/**
 * RFC 017 §5 step 1 (cache-aware refinement, #408) — breakdown of the
 * contextual-preface work the runtime estimate is built from. `cold_chunks`
 * is the eligible-source count priced at the 8s cold-LLM ceiling; every
 * `total_chunks` entry, including policy-excluded sources, is also priced at
 * the embedding rebuild rate because the incremental FAISS path may rebuild
 * the whole index.
 */
export interface ContextualReindexEstimate {
  /** Total chunks across all in-scope KBs, summed from chunk manifests. */
  total_chunks: number;
  /** Chunks with a valid cached preface — no LLM call. */
  cache_hits: number;
  /** Chunks with a recorded failure whose retry-after has not elapsed. */
  retry_skips: number;
  /** Chunks needing a cold LLM call: misses, expired failures, no sidecar. */
  cold_chunks: number;
}

export interface ReindexResult {
  outcome: 'completed' | 'partial' | 'failed' | 'guard_blocked' | 'lock_held';
  kbs_attempted: number;
  total_chunks_estimate: number;
  estimated_seconds: number;
  /** Cache-aware breakdown behind `estimated_seconds` (#408). */
  contextual_estimate: ContextualReindexEstimate;
  took_ms: number;
  reason: string | null;
  summary: IndexUpdateSummary | null;
  /**
   * #409 — post-run contextual-preface diagnostics, aggregated from the
   * sidecars of the in-scope KBs after `updateIndex` finishes. `null` when
   * contextual retrieval is disabled or the run never reached the rebuild
   * (`guard_blocked` / `lock_held` / pre-flight `failed`). Surfacing this
   * keeps preface cache / failure detail out of debug-only logs.
   */
  contextual: ContextualReindexSummary | null;
}

/**
 * #409 — contextual-preface cache / failure counters summed across the
 * in-scope KBs, read back from the sidecars the just-completed reindex
 * persisted. `covered_chunks` are successful prefaces; `null_preface_chunks`
 * failed; `retry_pending_chunks` are the failed subset still inside their
 * per-error backoff (the next reindex skips them).
 */
export interface ContextualReindexSummary {
  kbs: number;
  covered_chunks: number;
  null_preface_chunks: number;
  retry_pending_chunks: number;
  failures_by_error_code: Partial<Record<ContextualErrorCode, number>>;
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

function isInsideGuardWindow(now: Date): boolean {
  const totalMins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const startMins = REINDEX_GUARD_WINDOW_START_UTC.hour * 60 + REINDEX_GUARD_WINDOW_START_UTC.minute;
  const endMins = REINDEX_GUARD_WINDOW_END_UTC.hour * 60 + REINDEX_GUARD_WINDOW_END_UTC.minute;
  return totalMins >= startMins && totalMins < endMins;
}

/**
 * Returns true when an `estimated_seconds`-long run that starts at
 * `now` would still be running when the next LRA cron window opens
 * (06:00 UTC, possibly tomorrow if `now` is already past it).
 */
export function wouldCrossLraWindow(now: Date, estimatedSeconds: number): boolean {
  if (estimatedSeconds <= 0) return false;
  const endMs = now.getTime() + estimatedSeconds * 1_000;

  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    REINDEX_GUARD_WINDOW_START_UTC.hour,
    REINDEX_GUARD_WINDOW_START_UTC.minute,
    0,
    0,
  ));
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return endMs >= next.getTime();
}

// ---------------------------------------------------------------------------
// Run-state file (.reindex.run.json) + PID liveness
// ---------------------------------------------------------------------------

function runStateLockPath(): string {
  return path.join(FAISS_INDEX_PATH, '.reindex.run.lock');
}

function runStateLockTargetPath(): string {
  return path.join(FAISS_INDEX_PATH, '.reindex.run.lock.target');
}

async function withRunStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const targetPath = runStateLockTargetPath();
  const lockfilePath = runStateLockPath();
  await fsp.mkdir(targetPath, { recursive: true });
  const release = await properLockfile.lock(targetPath, {
    lockfilePath,
    stale: 10_000,
    retries: { retries: 10, factor: 1.5, minTimeout: 20, maxTimeout: 200 },
  });
  try {
    return await fn();
  } finally {
    try {
      await release();
    } catch {
      // best-effort
    }
  }
}

async function writeRunState(state: RunStateFile): Promise<void> {
  const target = runStateFilePath();
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomicDurable(target, JSON.stringify(state, null, 2));
}

async function readRunState(): Promise<RunStateFile | null> {
  try {
    const raw = await fsp.readFile(runStateFilePath(), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<RunStateFile>;
    if (parsed?.schema_version !== REINDEX_RUN_SCHEMA_VERSION) return null;
    if (typeof parsed.pid !== 'number' || typeof parsed.started_at !== 'string') return null;
    if (!Array.isArray(parsed.kbs_in_scope)) return null;
    // `hostname` and `run_id` are optional (absent in legacy v1 files); reject
    // only a present-but-wrong-typed value so a corrupt field can't masquerade.
    if (parsed.hostname !== undefined && typeof parsed.hostname !== 'string') return null;
    if (parsed.run_id !== undefined && typeof parsed.run_id !== 'string') return null;
    return parsed as RunStateFile;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logger.warn(`RFC 017 M0b: failed to read run-state file: ${(err as Error).message}`);
    }
    return null;
  }
}

function buildRunState(kbs: readonly string[]): RunStateFile {
  return {
    schema_version: REINDEX_RUN_SCHEMA_VERSION,
    pid: process.pid,
    started_at: new Date().toISOString(),
    kbs_in_scope: [...kbs],
    // Issue #906 — record the host so a run-state on a shared/NFS index dir
    // can be reclaimed from another host, and a false-alive recycled PID on
    // the same host is caught by the age bound in `checkReindexRunState`.
    hostname: os.hostname(),
    run_id: crypto.randomUUID(),
  };
}

async function deleteRunState(): Promise<void> {
  try {
    await fsp.unlink(runStateFilePath());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logger.warn(`RFC 017 M0b: failed to remove run-state file: ${(err as Error).message}`);
    }
  }
}

async function deleteRunStateIfOwnedLocked(
  owner: Pick<RunStateFile, 'pid' | 'started_at' | 'run_id'>,
): Promise<void> {
  const current = await readRunState();
  if (
    current === null ||
    current.pid !== owner.pid ||
    current.started_at !== owner.started_at ||
    current.run_id !== owner.run_id
  ) {
    return;
  }
  await deleteRunState();
}

async function deleteRunStateIfOwned(
  owner: Pick<RunStateFile, 'pid' | 'started_at' | 'run_id'>,
): Promise<void> {
  try {
    await withRunStateLock(() => deleteRunStateIfOwnedLocked(owner));
  } catch (err) {
    logger.warn(
      `RFC 017 M0b: failed to acquire run-state lock during cleanup; leaving .reindex.run.json for zombie reclaim: ${(err as Error).message}`,
    );
  }
}

async function claimRunState(kbs: readonly string[]): Promise<
  | { claimed: true; state: RunStateFile }
  | { claimed: false; state: RunStateFile }
> {
  return withRunStateLock(async () => {
    const existing = await checkReindexRunStateLocked();
    if (existing.alive && existing.state !== null) {
      return { claimed: false as const, state: existing.state };
    }
    const state = buildRunState(kbs);
    await writeRunState(state);
    return { claimed: true as const, state };
  });
}

function classifyRunStateStaleness(
  state: RunStateFile,
  now: Date,
  localHost: string,
): { reason: 'aged-out' | 'foreign-host' | 'dead-pid'; ageMs: number } | null {
  const startedMs = Date.parse(state.started_at);
  const ageMs = Number.isFinite(startedMs) ? now.getTime() - startedMs : Number.POSITIVE_INFINITY;
  if (ageMs > REINDEX_RUN_STALE_MS) return { reason: 'aged-out', ageMs };
  if (state.hostname !== undefined && state.hostname !== localHost) {
    return { reason: 'foreign-host', ageMs };
  }
  if (isRunStateActiveSync(state, now, localHost)) return null;
  return { reason: 'dead-pid', ageMs };
}

async function checkReindexRunStateLocked(): Promise<{
  alive: boolean;
  state: RunStateFile | null;
}> {
  const state = await readRunState();
  if (state === null) return { alive: false, state: null };

  const now = new Date();
  const localHost = os.hostname();
  const stale = classifyRunStateStaleness(state, now, localHost);
  if (stale === null) return { alive: true, state };

  if (stale.reason === 'aged-out') {
    logger.warn(
      `Issue #906: reclaiming stale reindex run-state (age ${Math.round(stale.ageMs / 1_000)}s ` +
        `> ${Math.round(REINDEX_RUN_STALE_MS / 1_000)}s, pid=${state.pid}, ` +
        `host=${state.hostname ?? 'unknown'}); a prior reindex likely died uncleanly.`,
    );
  } else if (stale.reason === 'foreign-host') {
    logger.warn(
      `Issue #906: reclaiming reindex run-state from a different host ` +
        `(recorded host=${state.hostname}, local host=${localHost}, pid=${state.pid}); ` +
        `its PID cannot be liveness-checked here.`,
    );
  }
  await reclaimRunStateLocked(state, stale.reason);
  return { alive: false, state: null };
}

/**
 * RFC 017 §5 — read the run-state file and decide whether a reindex is
 * currently active. Cleans up unreclaimable state files as a side effect;
 * returns `{alive: false, state: null}` after cleanup. Called by both the
 * reindex CLI (refuses to start when alive) and the trigger watcher (defers
 * updateIndex when alive).
 *
 * Issue #906 — the state is reclaimed (deleted, treated as not-alive) when
 * any of the following holds, checked in this order:
 *   1. Age bound: `started_at` is older than `REINDEX_RUN_STALE_MS`. This is
 *      the fallback that recovers a false-alive recycled PID — after an
 *      unclean kill the OS may reuse the dead PID for an unrelated process,
 *      so `process.kill(pid, 0)` lies; a state this old is stale regardless.
 *   2. Cross-host: the recorded `hostname` differs from the local host. On a
 *      shared/NFS `FAISS_INDEX_PATH` a PID from another host cannot be
 *      liveness-checked here, so it must not block indefinitely.
 *   3. Dead PID: same host (or legacy no-host) and `process.kill(pid, 0)`
 *      reports the PID gone — the original zombie-cleanup path.
 * Only a recent, same-host, live PID keeps blocking.
 */
export async function checkReindexRunState(): Promise<{
  alive: boolean;
  state: RunStateFile | null;
}> {
  const initial = await readRunState();
  if (initial === null) return { alive: false, state: null };
  if (classifyRunStateStaleness(initial, new Date(), os.hostname()) === null) {
    return { alive: true, state: initial };
  }
  return withRunStateLock(() => checkReindexRunStateLocked());
}

/**
 * Emit the reclaim audit record and delete the run-state file. `reason`
 * distinguishes the #906 staleness paths (`aged-out`, `foreign-host`) from
 * the original dead-PID zombie cleanup in the canonical log.
 */
async function reclaimRunStateLocked(state: RunStateFile, reason: string): Promise<void> {
  emitCanonicalLog({
    process: 'cli',
    cmd: 'reindex.zombie-cleanup',
    took_ms: 0,
    top_sources: [reason, String(state.pid), state.hostname ?? 'unknown', state.started_at],
  });
  await deleteRunStateIfOwnedLocked(state);
}

// ---------------------------------------------------------------------------
// KB enumeration / chunk-count estimate
// ---------------------------------------------------------------------------

async function resolveKbsInScope(opts: ReindexOptions): Promise<string[]> {
  if (opts.resolveKbs) return opts.resolveKbs();
  const registered = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  if (opts.knowledgeBases.length > 0) {
    const missing = opts.knowledgeBases.filter((kb) => !registered.includes(kb));
    if (missing.length > 0) {
      throw new KBError(
        'KB_NOT_FOUND',
        `Unknown knowledge base(s): ${missing.join(', ')}. Run \`kb list\` to see registered KBs.`,
      );
    }
  }
  // `--kb` is a validation/reporting hint only. The FAISS layout is one
  // global index per model, so the update and its safety estimate must cover
  // every registered shelf even when the caller names one shelf.
  return registered;
}

/**
 * Approximate the chunk count by reading existing chunk manifests under
 * `<kb>/.index/`. Fast: each manifest is a small JSON file and we only
 * read its `chunks.length`. If no manifest exists (KB never indexed),
 * we contribute 0 — a first-time reindex can't be estimated meaningfully
 * and the operator should pass `--force` or schedule outside the window.
 */
export async function estimateChunkCountForKbs(kbs: readonly string[]): Promise<number> {
  let total = 0;
  for (const kb of kbs) {
    const indexDir = path.join(KNOWLEDGE_BASES_ROOT_DIR, kb, '.index');
    for (const manifestPath of await collectChunkManifestPaths(indexDir)) {
      total += await readManifestChunkCount(manifestPath);
    }
  }
  return total;
}

/**
 * Recursively collect every `*.chunks.json` manifest path under a KB's
 * `.index/` directory. The manifest tree mirrors the KB's own directory
 * layout (`FaissIndexManager` writes `<kb>/.index/<rel-dir>/<file>.chunks.json`),
 * so a non-recursive `readdir` would miss manifests for nested sources.
 */
async function collectChunkManifestPaths(indexDir: string): Promise<string[]> {
  let entries: Array<import('fs').Dirent>;
  try {
    entries = await fsp.readdir(indexDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(indexDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectChunkManifestPaths(full)));
    } else if (entry.isFile() && entry.name.endsWith('.chunks.json')) {
      out.push(full);
    }
  }
  return out;
}

/** Read a chunk manifest's chunk count; best-effort, 0 on any failure. */
async function readManifestChunkCount(manifestPath: string): Promise<number> {
  try {
    const raw = await fsp.readFile(manifestPath, 'utf-8');
    const parsed = JSON.parse(raw) as { chunks?: unknown };
    return Array.isArray(parsed.chunks) ? parsed.chunks.length : 0;
  } catch {
    return 0;
  }
}

/**
 * RFC 017 §5 step 1 (cache-aware refinement, #408) — estimate how much
 * *cold* contextual-preface LLM work a `kb reindex` would actually incur,
 * instead of pricing every chunk at the 8s cold-case ceiling.
 *
 * The original estimator multiplied the total chunk count by 8s. After a
 * partial or successful contextual run, the per-source sidecars under
 * `$FAISS_INDEX_PATH/.contextual-prefaces/` already hold valid prefaces for
 * many chunks; the rebuild reuses them with no LLM call. This walks both
 * read-only inputs and returns the breakdown:
 *
 *   - chunk manifests under `<kb>/.index/**.chunks.json` give the
 *     authoritative count of chunks the rebuild will process.
 *   - contextual-preface sidecars classify each chunk as a cache hit, a
 *     not-yet-due retry skip, or a cold LLM call (see
 *     `classifyContextualSidecarChunks`).
 *
 * The cache-aware runtime estimate adds cold-preface work to the possible
 * whole-index embedding rebuild. A first-ever reindex (no sidecars) yields
 * `cold_chunks === total_chunks` when all sources are LLM-eligible; protected
 * sources remain in `total_chunks` but contribute no cold LLM work. A warm
 * cache still retains embedding cost.
 */
export async function estimateContextualReindexWork(
  kbs: readonly string[],
  now: Date = new Date(),
): Promise<ContextualReindexEstimate> {
  const nowMs = now.getTime();
  let totalChunks = 0;
  let cacheHits = 0;
  let retrySkips = 0;
  let coldChunks = 0;

  for (const kb of kbs) {
    const indexDir = path.join(KNOWLEDGE_BASES_ROOT_DIR, kb, '.index');
    for (const manifestPath of await collectChunkManifestPaths(indexDir)) {
      const chunkCount = await readManifestChunkCount(manifestPath);
      if (chunkCount <= 0) continue;
      // The manifest path mirrors the source layout:
      // `<kb>/.index/<rel>.chunks.json` → source `<kb>/<rel>`.
      const rel = path.relative(indexDir, manifestPath).replace(/\.chunks\.json$/, '');
      const source = path.join(KNOWLEDGE_BASES_ROOT_DIR, kb, rel);
      totalChunks += chunkCount;
      const sourcePolicy = await readLlmContextPolicy(source);
      if (!sourcePolicy.readable || !sourcePolicy.valid || sourcePolicy.policy?.no_llm_context === true) {
        // Protected sources are retrieval/index inputs, but they deliberately
        // have no contextual-preface LLM work to price or resume. Keep their
        // chunks in total_chunks because the FAISS rebuild still processes the
        // whole corpus.
        continue;
      }
      const tally = await classifyContextualSidecarChunks(source, kb, chunkCount, nowMs);
      cacheHits += tally.cache_hits;
      retrySkips += tally.retry_skips;
      coldChunks += tally.cold_chunks;
    }
  }

  return {
    total_chunks: totalChunks,
    cache_hits: cacheHits,
    retry_skips: retrySkips,
    cold_chunks: coldChunks,
  };
}

/**
 * #409 — after a reindex actually runs, sum the contextual-preface
 * sidecar counters across the in-scope KBs so `kb reindex` can report
 * preface cache / failure detail instead of leaving it in debug logs.
 * Returns `null` when contextual retrieval is disabled (the reindex
 * embedded chunks verbatim, so any stale sidecars would be misleading).
 */
export async function summarizeContextualOutcome(
  kbs: readonly string[],
): Promise<ContextualReindexSummary | null> {
  if (!isContextualRetrievalEnabled()) return null;
  const summary: ContextualReindexSummary = {
    kbs: kbs.length,
    covered_chunks: 0,
    null_preface_chunks: 0,
    retry_pending_chunks: 0,
    failures_by_error_code: {},
  };
  for (const kb of kbs) {
    const stats = await aggregateContextualSidecarStats(kb);
    summary.covered_chunks += stats.covered_chunks;
    summary.null_preface_chunks += stats.null_preface_chunks;
    summary.retry_pending_chunks += stats.retry_pending_chunks;
    for (const [code, count] of Object.entries(stats.failures_by_error_code)) {
      const key = code as ContextualErrorCode;
      summary.failures_by_error_code[key] =
        (summary.failures_by_error_code[key] ?? 0) + (count ?? 0);
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function runReindex(options: ReindexOptions): Promise<ReindexResult> {
  const startedAtMs = Date.now();
  const now = options.now ?? new Date();

  // 1. Resolve scope + estimate runtime. The estimate is cache-aware
  //    (#408): only chunks without a valid contextual-preface sidecar are
  //    priced at the 8s cold-LLM ceiling. Every chunk is additionally priced
  //    at the observed embedding rebuild rate because an incremental update
  //    can escalate to a whole-index FAISS rebuild.
  const kbs = await resolveKbsInScope(options);

  // Issue #1043 — resolve the embedding target to the ACTIVE model up front,
  // before any run-state is written, so a resolution error fails cleanly
  // (and leaves no orphaned `.reindex.run.json`). Previously the manager was
  // constructed via `new FaissIndexManager()`, which derives its model_id from
  // `EMBEDDING_PROVIDER`/`OLLAMA_MODEL` env — so a playbook env typo (e.g.
  // `OLLAMA_MODEL=nomic-embed-text:latest`) bound a *different*, empty
  // `ollama__nomic-embed-text-latest` store instead of the live
  // `ollama__nomic-embed-text` named in `active.txt`. That empty parallel store
  // then triggered the Issue #90 empty-index cleanup, which deletes the shared,
  // cross-model per-KB `.index` content-hash caches the active model still
  // needs. Resolving from `active.txt` (with `--model` as the sole explicit
  // override) matches `kb search`/MCP/`kb ask` and makes an env typo inert.
  // Test seams (`manager` / `runUpdateIndex`) bypass this entirely.
  let resolvedManager: FaissIndexManager | undefined = options.manager;
  let managerNeedsInit = false;
  if (options.manager === undefined && options.runUpdateIndex === undefined) {
    const modelId = await resolveActiveModel({ explicitOverride: options.model });
    const { provider } = parseModelId(modelId);
    const modelName = await readStoredModelName(modelId);
    if (modelName === null) {
      throw new ActiveModelResolutionError(
        `model_name.txt missing for registered model "${modelId}"; the model directory ` +
          `is half-built. Run \`kb models list\` and re-add it if needed.`,
      );
    }
    resolvedManager = new FaissIndexManager({
      provider: provider as EmbeddingProvider,
      modelName,
      indexType: await readStoredIndexType(modelId),
    });
    managerNeedsInit = true;
  }

  const estimate = await estimateContextualReindexWork(kbs, now);
  const totalChunks = estimate.total_chunks;
  const estimatedSeconds = Math.ceil(
    (
      estimate.cold_chunks * REINDEX_PER_CHUNK_ESTIMATE_MS
      + estimate.total_chunks * REINDEX_EMBEDDING_PER_CHUNK_ESTIMATE_MS
    ) / 1_000,
  );

  emitCanonicalLog({
    process: 'cli',
    cmd: 'reindex.start',
    took_ms: 0,
    kb_scope: kbs.length === 1 ? kbs[0] : null,
    top_sources: kbs.slice(0, 3),
    k: totalChunks,
    result_count: estimate.cold_chunks,
    threshold: estimatedSeconds,
  });

  // 2. Guards.
  if (!options.force) {
    if (isInsideGuardWindow(now)) {
      return finalizeGuardBlocked(
        kbs.length,
        estimate,
        estimatedSeconds,
        startedAtMs,
        `Inside LRA cron window (${formatWindow()} UTC). Pass --force to override.`,
      );
    }
    if (wouldCrossLraWindow(now, estimatedSeconds)) {
      return finalizeGuardBlocked(
        kbs.length,
        estimate,
        estimatedSeconds,
        startedAtMs,
        `Estimated runtime ${estimatedSeconds}s would cross the next LRA cron window (${formatWindow()} UTC). Pass --force to override or schedule for a longer window.`,
      );
    }
  }

  // 3. Refuse if a peer reindex is already running (and clean up zombies).
  const runState = await checkReindexRunState();
  if (runState.alive && runState.state !== null) {
    const reason = `Another reindex is in progress (PID ${runState.state.pid}, started at ${runState.state.started_at}).`;
    logger.warn(`RFC 017 M0b: ${reason}`);
    emitCanonicalLog({
      process: 'cli',
      cmd: 'reindex.exit',
      took_ms: Date.now() - startedAtMs,
      result_count: 0,
      k: kbs.length,
      error: { code: 'REINDEX_LOCK_HELD', category: 'lock' },
    });
    return {
      outcome: 'lock_held',
      kbs_attempted: kbs.length,
      total_chunks_estimate: totalChunks,
      estimated_seconds: estimatedSeconds,
      contextual_estimate: estimate,
      took_ms: Date.now() - startedAtMs,
      reason,
      summary: null,
      contextual: null,
    };
  }

  // 4 & 5. Acquire the per-model write lock BEFORE writing `.reindex.run.json`
  //    so a contending `kb reindex` cannot overwrite or delete a live peer's
  //    run-state file when it fails with `WriteLockContentionError`. Cold
  //    contextual-preface chunks mean this is still a backfill: force a global
  //    rebuild so all existing vectors are rewritten with contextual embedding
  //    inputs. Once the sidecar cache is warm, use the normal incremental path;
  //    it embeds only changed/appended chunks and falls back to a full rebuild
  //    when FAISS deletion limits require it.
  const shouldForceRebuild = estimate.cold_chunks > 0;
  let summary: IndexUpdateSummary;
  try {
    if (options.runUpdateIndex) {
      // Test seam (or an injecting caller): bypass manager construction
      // and initialization entirely. A real manager resolves the embedding
      // provider during `initialize()`, which throws when no provider key is
      // configured (e.g. in CI) even when `updateIndex` is mocked here.
      const claim = await claimRunState(kbs);
      if (!claim.claimed) {
        const reason = `Another reindex is in progress (PID ${claim.state.pid}, started at ${claim.state.started_at}).`;
        logger.warn(`RFC 017 M0b: ${reason}`);
        emitCanonicalLog({
          process: 'cli',
          cmd: 'reindex.exit',
          took_ms: Date.now() - startedAtMs,
          result_count: 0,
          k: kbs.length,
          error: { code: 'REINDEX_LOCK_HELD', category: 'lock' },
        });
        return {
          outcome: 'lock_held',
          kbs_attempted: kbs.length,
          total_chunks_estimate: totalChunks,
          estimated_seconds: estimatedSeconds,
          contextual_estimate: estimate,
          took_ms: Date.now() - startedAtMs,
          reason,
          summary: null,
          contextual: null,
        };
      }
      try {
        summary = await options.runUpdateIndex({ force: shouldForceRebuild });
      } finally {
        await deleteRunStateIfOwned(claim.state);
      }
    } else {
      // `resolvedManager` is always set on this branch: it is either the
      // injected test manager or the active-model manager built above.
      const manager = resolvedManager!;
      const lockedResult = await withWriteLock(manager.modelDir, async () => {
        // Atomically check/reclaim/claim the global `.reindex.run.json` under
        // its own lock so concurrent reindexes for different models cannot
        // overwrite or delete each other's run-state file.
        const claim = await claimRunState(kbs);
        if (!claim.claimed) {
          const reason = `Another reindex is in progress (PID ${claim.state.pid}, started at ${claim.state.started_at}).`;
          logger.warn(`RFC 017 M0b: ${reason}`);
          return { kind: 'lock_held' as const, reason };
        }
        try {
          // Initialization can recover a pending sidecar commit and repair the
          // persisted index, so keep it under the same lock as updateIndex.
          // The lock primitive is re-entrant for this async flow. Only the
          // manager we constructed needs initialize(); an injected one is
          // assumed ready (preserves the pre-#1043 `options.manager` contract).
          if (managerNeedsInit) await manager.initialize({ allowRebuild: true });
          return {
            kind: 'done' as const,
            summary: await runManagerUpdateIndex(manager, { force: shouldForceRebuild }),
          };
        } finally {
          // Always verify PID + started_at + run_id ownership under the
          // run-state lock before unlinking so a peer's file is never deleted.
          await deleteRunStateIfOwned(claim.state);
        }
      });
      if (lockedResult.kind === 'lock_held') {
        emitCanonicalLog({
          process: 'cli',
          cmd: 'reindex.exit',
          took_ms: Date.now() - startedAtMs,
          result_count: 0,
          k: kbs.length,
          error: { code: 'REINDEX_LOCK_HELD', category: 'lock' },
        });
        return {
          outcome: 'lock_held',
          kbs_attempted: kbs.length,
          total_chunks_estimate: totalChunks,
          estimated_seconds: estimatedSeconds,
          contextual_estimate: estimate,
          took_ms: Date.now() - startedAtMs,
          reason: lockedResult.reason,
          summary: null,
          contextual: null,
        };
      }
      summary = lockedResult.summary;
    }
  } catch (err) {
    if (err instanceof WriteLockContentionError) {
      emitCanonicalLog({
        process: 'cli',
        cmd: 'reindex.exit',
        took_ms: Date.now() - startedAtMs,
        result_count: 0,
        k: kbs.length,
        error: { code: 'REINDEX_LOCK_HELD', category: 'lock' },
      });
      return {
        outcome: 'lock_held',
        kbs_attempted: kbs.length,
        total_chunks_estimate: totalChunks,
        estimated_seconds: estimatedSeconds,
        contextual_estimate: estimate,
        took_ms: Date.now() - startedAtMs,
        reason: err.message,
        summary: null,
        contextual: null,
      };
    }
    emitCanonicalLog({
      process: 'cli',
      cmd: 'reindex.exit',
      took_ms: Date.now() - startedAtMs,
      result_count: 0,
      k: kbs.length,
      error: { code: 'INTERNAL', category: 'unknown' },
    });
    return {
      outcome: 'failed',
      kbs_attempted: kbs.length,
      total_chunks_estimate: totalChunks,
      estimated_seconds: estimatedSeconds,
      contextual_estimate: estimate,
      took_ms: Date.now() - startedAtMs,
      reason: (err as Error).message,
      summary: null,
      contextual: null,
    };
  }

  const outcome: ReindexResult['outcome'] = summary.status === 'success'
    ? 'completed'
    : summary.status === 'partial'
      ? 'partial'
      : 'failed';

  emitCanonicalLog({
    process: 'cli',
    cmd: 'reindex.exit',
    took_ms: Date.now() - startedAtMs,
    result_count: kbs.length,
    k: summary.files_changed ?? 0,
  });

  return {
    outcome,
    kbs_attempted: kbs.length,
    total_chunks_estimate: totalChunks,
    estimated_seconds: estimatedSeconds,
    contextual_estimate: estimate,
    took_ms: Date.now() - startedAtMs,
    reason: outcome === 'completed' ? null : 'updateIndex reported non-success status',
    summary,
    contextual: await summarizeContextualOutcome(kbs),
  };
}

async function runManagerUpdateIndex(
  manager: FaissIndexManager,
  options: { force: boolean },
): Promise<IndexUpdateSummary> {
  // Forced mode is for the initial contextual backfill. Non-forced mode
  // keeps daily follow-up runs incremental while preserving
  // FaissIndexManager's full-rebuild fallback for unsafe deltas.
  await manager.updateIndex(undefined, { force: options.force });
  return manager.getLastIndexUpdateSummary();
}

function formatWindow(): string {
  const s = (n: number) => n.toString().padStart(2, '0');
  return `${s(REINDEX_GUARD_WINDOW_START_UTC.hour)}:${s(REINDEX_GUARD_WINDOW_START_UTC.minute)}-${s(REINDEX_GUARD_WINDOW_END_UTC.hour)}:${s(REINDEX_GUARD_WINDOW_END_UTC.minute)}`;
}

function finalizeGuardBlocked(
  kbCount: number,
  estimate: ContextualReindexEstimate,
  estimatedSeconds: number,
  startedAtMs: number,
  reason: string,
): ReindexResult {
  logger.warn(`RFC 017 M0b: ${reason}`);
  emitCanonicalLog({
    process: 'cli',
    cmd: 'reindex.exit',
    took_ms: Date.now() - startedAtMs,
    result_count: 0,
    k: kbCount,
    error: { code: 'REINDEX_BUDGET_EXCEEDED', category: 'input' },
  });
  return {
    outcome: 'guard_blocked',
    kbs_attempted: kbCount,
    total_chunks_estimate: estimate.total_chunks,
    estimated_seconds: estimatedSeconds,
    contextual_estimate: estimate,
    took_ms: Date.now() - startedAtMs,
    reason,
    summary: null,
    contextual: null,
  };
}
