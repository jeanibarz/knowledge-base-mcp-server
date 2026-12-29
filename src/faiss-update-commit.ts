import * as fsp from 'fs/promises';
import { mapBounded } from './bounded-concurrency.js';
import { FRONTMATTER_EXTRAS_WIRE_VISIBLE } from './config/retrieval.js';
import { removeOrphanSidecars } from './deleted-sources.js';
import { handleFsOperationError, toError } from './error-utils.js';
import type { IndexUpdateFailureSummary } from './faiss-index-update-summary.js';
import {
  writeSemanticBackfillDone,
  type PersistedStorePurgeReason,
  type SidecarPurgeReason,
} from './faiss-sidecar-recovery.js';
import type { UpdateProgressEmitter } from './faiss-update-reporter.js';
import type { DiscoveredKbEntry } from './faiss-update-scan.js';
import {
  type ChunkManifest,
  writeChunkManifests,
  writeSidecarHashes,
} from './file-ingest.js';
import { writeFreshnessManifest } from './freshness-manifest.js';
import { logger } from './logger.js';
import {
  clearPendingSidecarCommitManifest,
  createPendingSidecarCommitOwner,
  isPendingSidecarCommitOwnerAlive,
  readPendingSidecarCommitManifest,
  writePendingSidecarCommitManifest,
} from './pending-sidecar-commit.js';
import type { SearchIndexAdapter } from './search-index-adapter.js';
import { assertWriteLockHeld } from './write-lock.js';

// Commit, pending-manifest recovery (#1345), orphan sidecar GC (#1401), and
// freshness/semantic-backfill finalization extracted from FaissIndexManager
// (RFC 024 P4). Downward-only dependencies: never import FaissIndexManager,
// any embedding provider module, or raw purgeStaleKbSidecars /
// purgePersistedIndexStore helpers from faiss-sidecar-recovery.ts.
//
// LOCK PRECONDITION (applies to every exported entry point in this module):
//   - Caller MUST hold `withWriteLock(modelDir)`.
//   - Caller MUST NOT hold `withSidecarLock(...)`. Unlike `withWriteLock`,
//     `withSidecarLock` (src/write-lock.ts) has no AsyncLocalStorage
//     re-entrancy guard: nesting stalls across retries before failing open
//     and losing cross-model sidecar serialization.

export interface PendingCommitRecoveryCallbacks {
  resolveActiveIndexFilePath: () => Promise<string | null>;
  // Must invoke manager wrappers (withSidecarLock + loadedPersistedGeneration/cache resets), NOT raw helpers.
  purgePersistedIndexStore: (reason: PersistedStorePurgeReason) => Promise<void>;
  purgeStaleSidecars: (reason: SidecarPurgeReason) => Promise<void>;
  invalidateMetadataSidecar: () => Promise<void>;
}

/**
 * Reconcile an interrupted `pending-manifest.json` before loading the index.
 *
 * Precondition: caller MUST hold `withWriteLock(modelDir)` (enforced via
 * `assertWriteLockHeld`) and MUST NOT hold `withSidecarLock`.
 */
export async function recoverPendingSidecarCommit(
  modelDir: string,
  modelId: string,
  callbacks: PendingCommitRecoveryCallbacks,
): Promise<void> {
  assertWriteLockHeld(modelDir);

  const pending = await readPendingSidecarCommitManifest(modelDir);
  if (pending === null) return;

  if (pending.phase === 'save-started') {
    if (pending.owner !== undefined && isPendingSidecarCommitOwnerAlive(pending.owner)) {
      logger.warn(
        `Pending sidecar commit for model ${modelId} is still owned by ` +
          `a live writer on ${pending.owner.hostname} (pid=${pending.owner.pid}); ` +
          `leaving the manifest and persisted store intact until that writer finishes.`,
      );
      return;
    }
    logger.warn(
      `Pending sidecar commit for model ${modelId} was interrupted before ` +
        `the FAISS save was confirmed. Removing the persisted store and stale ` +
        `sidecars so the next updateIndex rebuilds instead of risking duplicate vectors.`,
    );
    await callbacks.purgePersistedIndexStore('pending_sidecar_commit');
    await callbacks.purgeStaleSidecars('pending_sidecar_commit');
    await clearPendingSidecarCommitManifest(modelDir);
    return;
  }

  const activeIndexFilePath = await callbacks.resolveActiveIndexFilePath();
  if (activeIndexFilePath === null) {
    throw new Error(
      `Pending sidecar commit for model ${modelId} is marked save-complete, ` +
        `but no active FAISS index file exists under ${modelDir}. Refusing ` +
        `to write hash sidecars for vectors that cannot be verified on disk.`,
    );
  }

  logger.warn(
    `Recovering pending sidecar commit for model ${modelId}: ` +
      `${pending.pending_hash_writes.length} hash sidecar(s), ` +
      `${pending.pending_chunk_manifest_writes.length} chunk manifest(s).`,
  );
  await writeSidecarHashes(pending.pending_hash_writes);
  await writeChunkManifests(pending.pending_chunk_manifest_writes);
  // Issue #1496 — the recovered index may have replaced vectors without
  // changing ntotal, so drop any surviving metadata-sidecar.jsonl rather than
  // letting equal-totalChunks fast-path short-circuit scoped queries to [].
  await callbacks.invalidateMetadataSidecar();
  await clearPendingSidecarCommitManifest(modelDir);
}

export interface CommitIndexAndSidecarsInput {
  modelDir: string;
  modelId: string;
  hasPendingSave: boolean;
  hasLiveIndex: boolean;
  pendingHashWrites: Array<{ path: string; hash: string }>;
  pendingChunkManifestWrites: Array<{ path: string; manifest: ChunkManifest }>;
  successfulIndexedFiles: Array<{ knowledgeBasePath: string; relativePath: string }>;
  processedFiles: number;
  totalFiles: number;
}

export interface CommitIndexAndSidecarsCallbacks {
  atomicSave: (opts: { onCommitted?: () => Promise<void> }) => Promise<void>;
  refreshMetadataSidecar: () => Promise<void>;
  emitProgress: UpdateProgressEmitter['emit'];
  recordFailure: (
    relativePath: string | null,
    phase: IndexUpdateFailureSummary['phase'],
    error: unknown,
  ) => void;
  recordQuarantineSuccess: (kbPath: string, relativePath: string) => Promise<void>;
  // MUST mutate runSummary.saved = true immediately after atomicSave resolves and BEFORE sidecar writes run,
  // so a sidecarError throw never triggers a spurious reloadPersistedIndex() rollback.
  onSaved: () => void;
  onSidecarsWritten: (written: boolean) => void;
}

/**
 * Commit the index store and per-KB sidecars using the #1345 journal ordering:
 * `save-started` -> `atomicSave({ onCommitted })` setting
 * `indexSymlinkSwapped = true` before `save-complete` -> `callbacks.onSaved()`
 * immediately after `atomicSave()` resolves (never inside `onCommitted`, and
 * before sidecar writes) -> sidecar writes -> best-effort metadata sidecar
 * refresh -> `callbacks.onSidecarsWritten(...)` -> quarantine clearing ->
 * clear `pending-manifest.json`.
 *
 * Precondition: caller MUST hold `withWriteLock(input.modelDir)` and MUST NOT
 * hold `withSidecarLock`.
 */
export async function commitIndexAndSidecars(
  input: CommitIndexAndSidecarsInput,
  callbacks: CommitIndexAndSidecarsCallbacks,
): Promise<void> {
  if (
    !(
      (input.hasPendingSave && input.hasLiveIndex) ||
      input.pendingHashWrites.length > 0 ||
      input.pendingChunkManifestWrites.length > 0
    )
  ) {
    return;
  }

  // RFC 014 — atomicSave writes to a versioned `index.vN/` and swaps
  // the `index` symlink atomically. The legacy `faiss.index/` directory
  // (if present from a pre-RFC-014 install) is intentionally NOT
  // updated; first save under v014 effectively migrates the model to
  // versioned layout.
  const shouldPersistPendingSidecarCommit =
    input.hasPendingSave &&
    (input.pendingHashWrites.length > 0 || input.pendingChunkManifestWrites.length > 0);
  const pendingSidecarCommitOwner = shouldPersistPendingSidecarCommit
    ? createPendingSidecarCommitOwner()
    : undefined;
  if (input.hasPendingSave) {
    let faissStoreCommitted = false;
    // Issue #1345 — whether the active-index symlink already moved to
    // the new generation. Once it has, pending-manifest.json is the
    // only record of the still-pending sidecar commit and must survive
    // a failed save-complete marker write for the next initialize() to
    // recover.
    let indexSymlinkSwapped = false;
    try {
      const saveStartedAtMs = Date.now();
      await callbacks.emitProgress({
        processedFiles: input.processedFiles,
        totalFiles: input.totalFiles,
        currentFile: '',
        phase: 'save',
        phaseStatus: 'started',
      });
      if (shouldPersistPendingSidecarCommit) {
        await writePendingSidecarCommitManifest({
          modelDir: input.modelDir,
          phase: 'save-started',
          pendingHashWrites: input.pendingHashWrites,
          pendingChunkManifestWrites: input.pendingChunkManifestWrites,
          owner: pendingSidecarCommitOwner,
        });
      }
      await callbacks.atomicSave({
        onCommitted: shouldPersistPendingSidecarCommit
          ? async () => {
              // The index pointer has already moved by the time this
              // callback runs, so record that BEFORE attempting the
              // durable save-complete marker. If the write below fails,
              // the save-started manifest must stay on disk — clearing
              // it would leave a live index whose sidecar commit was
              // never recorded (#1345).
              indexSymlinkSwapped = true;
              await writePendingSidecarCommitManifest({
                modelDir: input.modelDir,
                phase: 'save-complete',
                pendingHashWrites: input.pendingHashWrites,
                pendingChunkManifestWrites: input.pendingChunkManifestWrites,
                owner: pendingSidecarCommitOwner,
              });
              faissStoreCommitted = true;
            }
          : undefined,
      });
      callbacks.onSaved();
      await callbacks.emitProgress({
        processedFiles: input.processedFiles,
        totalFiles: input.totalFiles,
        currentFile: '',
        phase: 'save',
        phaseStatus: 'completed',
        phaseElapsedMs: Date.now() - saveStartedAtMs,
        saved: true,
      });
    } catch (saveError: unknown) {
      callbacks.recordFailure(null, 'save', saveError);
      handleFsOperationError(
        'save FAISS index for model',
        input.modelId,
        saveError,
      );
    } finally {
      // Only a pre-swap failure may discard the marker. After the
      // symlink moved, a stale save-started manifest is the recovery
      // record for a commit that never reached save-complete (#1345).
      if (!faissStoreCommitted && shouldPersistPendingSidecarCommit && !indexSymlinkSwapped) {
        await clearPendingSidecarCommitManifest(input.modelDir).catch(() => undefined);
      }
    }
  }
  // Sidecars are written only after any needed index save has
  // completed. Metadata-only updates (same chunks, different file
  // bytes) do not need a FAISS save, but can still advance sidecars.
  // `writeSidecarHashes` runs the batch under `withSidecarLock` so a
  // concurrent model's `purgeStaleSidecars` cannot rmrf
  // `<kb>/.index/` between our pre-loop `mkdir` and `rename` (issue
  // #90 follow-up). For index-mutating updates, pending-manifest.json
  // remains on disk until every sidecar write completes so initialize()
  // can finish the sidecar commit after a process crash.
  try {
    const sidecarStartedAtMs = Date.now();
    await callbacks.emitProgress({
      processedFiles: input.processedFiles,
      totalFiles: input.totalFiles,
      currentFile: '',
      phase: 'sidecar',
      phaseStatus: 'started',
      sidecarsWritten: input.pendingHashWrites.length + input.pendingChunkManifestWrites.length,
    });
    await writeSidecarHashes(input.pendingHashWrites);
    await writeChunkManifests(input.pendingChunkManifestWrites);
    if (input.hasPendingSave && input.hasLiveIndex) {
      // Issue #283 — keep the predicate-pushdown sidecar in sync
      // with the FAISS docstore. Best-effort: a write failure here
      // logs and falls through; the next query simply picks the
      // post-filter ladder until the next successful refresh.
      try {
        await callbacks.refreshMetadataSidecar();
      } catch (sidecarRefreshError: unknown) {
        logger.warn(
          `Issue #283 metadata sidecar refresh failed for ${input.modelId}: ` +
            `${toError(sidecarRefreshError).message}. Queries will use the ` +
            `post-filter overfetch ladder until the next successful refresh.`,
        );
      }
    }
    callbacks.onSidecarsWritten(
      input.pendingHashWrites.length > 0 || input.pendingChunkManifestWrites.length > 0,
    );
    await callbacks.emitProgress({
      processedFiles: input.processedFiles,
      totalFiles: input.totalFiles,
      currentFile: '',
      phase: 'sidecar',
      phaseStatus: 'completed',
      phaseElapsedMs: Date.now() - sidecarStartedAtMs,
      sidecarsWritten: input.pendingHashWrites.length + input.pendingChunkManifestWrites.length,
    });
    for (const entry of input.successfulIndexedFiles) {
      await callbacks.recordQuarantineSuccess(entry.knowledgeBasePath, entry.relativePath);
    }
    if (shouldPersistPendingSidecarCommit) {
      await clearPendingSidecarCommitManifest(input.modelDir);
    }
  } catch (sidecarError: unknown) {
    callbacks.recordFailure(null, 'sidecar', sidecarError);
    throw sidecarError;
  }
}

/**
 * Remove orphan sidecars and chunk manifests of deleted sources after the
 * index no longer holds their vectors. Excludes `failedKbs` (NOT
 * `purgeExcludedKbs`).
 *
 * Precondition: caller MUST hold `withWriteLock(modelDir)` and MUST NOT hold
 * `withSidecarLock`.
 */
export async function cleanupOrphanSidecars(
  knowledgeBaseFiles: readonly DiscoveredKbEntry[],
  failedKbs: ReadonlySet<string>,
  adapter: SearchIndexAdapter | null,
  fsConcurrency: number,
): Promise<void> {
  // Issue #1401 — sidecars and chunk manifests of deleted sources go only
  // after the index no longer holds their vectors (saved above). A crash
  // before this point leaves orphan sidecars that the next refresh removes
  // here, so the purge always converges.
  // A sidecar survives while its source still has vectors in the index.
  let indexedSources: Set<string> | null = null;
  const isIndexed = (source: string): boolean => {
    if (indexedSources === null) {
      indexedSources = new Set<string>();
      for (const [, doc] of adapter?.docstoreEntries() ?? []) {
        const src = (doc.metadata as Record<string, unknown> | undefined)?.source;
        if (typeof src === 'string') indexedSources.add(src);
      }
    }
    return indexedSources.has(source);
  };
  await mapBounded(
    knowledgeBaseFiles.filter(({ knowledgeBaseName }) => !failedKbs.has(knowledgeBaseName)),
    fsConcurrency,
    async ({ knowledgeBasePath }) => {
      try {
        const removedSidecars = await removeOrphanSidecars(knowledgeBasePath, isIndexed);
        if (removedSidecars.length > 0) {
          logger.info(
            `Removed ${removedSidecars.length} orphan sidecar(s) of deleted sources under ` +
              `${knowledgeBasePath}.`,
          );
        }
      } catch (orphanError: unknown) {
        logger.warn(
          `Could not remove orphan sidecars under ${knowledgeBasePath}: ` +
            `${toError(orphanError).message}`,
        );
      }
    },
  );
}

export interface FinalizeFreshnessAndBackfillInput {
  modelDir: string;
  modelId: string;
  hasIndex: boolean;
  shouldPurgePersistedIndexIfEmpty: boolean;
  forceReindex: boolean;
  rebuildReason: PersistedStorePurgeReason;
  skipFreshnessManifestWrite: boolean;
  failureCount: number;
  semanticBackfillDone: ReadonlySet<string>;
  semanticBackfillKbs: ReadonlySet<string>;
  semanticFlagMatches: boolean;
  semanticBackfillIncomplete: boolean;
  deferredNonQuiescentCount: number;
  processedFiles: number;
  totalFiles: number;
}

export interface FinalizeFreshnessAndBackfillCallbacks {
  resolveActiveIndexFilePath: () => Promise<string | null>;
  purgePersistedIndexStore: (reason: PersistedStorePurgeReason) => Promise<void>;
  emitProgress: UpdateProgressEmitter['emit'];
}

/**
 * Record completed RFC 023 semantic-hash backfill and either purge an emptied
 * persisted store or write `freshness.json`. Sole runtime caller of
 * `writeSemanticBackfillDone`.
 *
 * Precondition: caller MUST hold `withWriteLock(input.modelDir)` and MUST NOT
 * hold `withSidecarLock`.
 */
export async function finalizeFreshnessAndBackfill(
  input: FinalizeFreshnessAndBackfillInput,
  callbacks: FinalizeFreshnessAndBackfillCallbacks,
): Promise<void> {
  if (
    (input.semanticBackfillKbs.size > 0 || !input.semanticFlagMatches) &&
    !input.semanticBackfillIncomplete &&
    input.deferredNonQuiescentCount === 0 &&
    input.hasIndex
  ) {
    try {
      await writeSemanticBackfillDone(
        input.modelDir,
        new Set([...input.semanticBackfillDone, ...input.semanticBackfillKbs]),
        FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      );
    } catch (backfillMarkError: unknown) {
      logger.warn(
        `RFC 023: could not record semantic-hash backfill for ${input.modelId}: ` +
          `${toError(backfillMarkError).message}; it will be retried on the next refresh.`,
      );
    }
  }
  try {
    const manifestStartedAtMs = Date.now();
    const activeIndexFilePath = await callbacks.resolveActiveIndexFilePath();
    if (!input.hasIndex && input.shouldPurgePersistedIndexIfEmpty) {
      // Deletion-emptied indexes depend only on absent files (purgeDeletedSourceVectors
      // already excludes failed KBs), so an unrelated file failure must not leave deleted
      // vectors on disk. Only rebuild-emptied stores require a clean scan before purging.
      const canPurge =
        (!input.forceReindex && input.rebuildReason === 'deleted_sources') ||
        (input.failureCount === 0 && input.deferredNonQuiescentCount === 0);
      if (canPurge) {
        await callbacks.purgePersistedIndexStore(
          input.forceReindex ? 'force_reindex' : input.rebuildReason,
        );
      }
    } else if (activeIndexFilePath !== null && !input.skipFreshnessManifestWrite) {
      // Issue #1345 — write the freshness record even when the run had
      // file-level failures: skipping it makes the next refresh misread
      // "no manifest" as "ingest filter changed" and re-embed the whole
      // corpus on every cycle. `complete` records whether the scan was
      // clean so readers can still tell partial and full runs apart.
      const indexStat = await fsp.stat(activeIndexFilePath);
      await writeFreshnessManifest({
        modelId: input.modelId,
        modelDir: input.modelDir,
        indexMtimeMs: indexStat.mtimeMs,
        complete: input.failureCount === 0,
      });
    }
    await callbacks.emitProgress({
      processedFiles: input.processedFiles,
      totalFiles: input.totalFiles,
      currentFile: '',
      phase: 'manifest',
      phaseStatus: 'completed',
      phaseElapsedMs: Date.now() - manifestStartedAtMs,
    });
  } catch (manifestError: unknown) {
    logger.warn(
      `Could not write freshness manifest for ${input.modelId}: ${toError(manifestError).message}`,
    );
  }
}
