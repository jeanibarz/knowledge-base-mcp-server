import * as fsp from 'fs/promises';
import type { Document } from '@langchain/core/documents';
import { mapBounded } from './bounded-concurrency.js';
import type { IndexUpdateWarningSummary } from './faiss-index-update-summary.js';
import type {
  IndexableScan,
  IngestedFileEntry,
  MetadataOnlyFileUpdate,
} from './faiss-update-reporter.js';
import {
  buildChunkDocumentsWithSemanticHash,
  buildChunkManifest,
  countStableChunkPrefix,
  readChunkManifest,
} from './file-ingest.js';
import { calculateSHA256 } from './file-utils.js';
import { loadFile } from './loaders.js';
import { logger } from './logger.js';

// Single-file ingestion and manifest classification primitives extracted from
// FaissIndexManager.updateIndex() (RFC 024 P2). Each of the three updateIndex
// loops keeps its own policy (concurrency, logging, fallback guards) at the
// call site. Downward-only dependencies: never import FaissIndexManager or any
// embedding provider module.

export type QuiescenceCheck =
  | { mode: 'none' }
  | {
      mode: 'stat-and-hash';
      refreshQuiesceMs: number;
      fileSize: number;
      mtimeMs: number;
      fileHash: string;
    }
  | { mode: 'hash-only'; refreshQuiesceMs: number; fileHash: string };

export type LoadAndChunkResult =
  | { kind: 'ok'; documents: Document[]; semanticHash: string | undefined }
  | { kind: 'deferred'; warning: IndexUpdateWarningSummary }
  | { kind: 'error'; phase: 'load' | 'indexing'; error: unknown };

export function changedDuringScanWarning(
  relativePath: string,
  refreshQuiesceMs: number,
): IndexUpdateWarningSummary {
  return {
    relative_path: relativePath,
    code: 'KB_REFRESH_FILE_CHANGED_DURING_SCAN',
    message:
      `Skipping ${relativePath} because its size, mtime, or hash changed ` +
      `while refresh was scanning it; a later refresh will retry it.`,
    quiesce_ms: refreshQuiesceMs,
  };
}

export async function stillMatchesScan(
  scan: {
    filePath: string;
    relativePath: string;
    fileHash: string;
    fileSize: number;
    mtimeMs: number;
  },
  refreshQuiesceMs: number,
): Promise<IndexUpdateWarningSummary | null> {
  if (refreshQuiesceMs <= 0) {
    return null;
  }
  try {
    const afterLoadStat = await fsp.stat(scan.filePath);
    if (afterLoadStat.size !== scan.fileSize || afterLoadStat.mtimeMs !== scan.mtimeMs) {
      return changedDuringScanWarning(scan.relativePath, refreshQuiesceMs);
    }
    const afterLoadHash = await calculateSHA256(scan.filePath);
    if (afterLoadHash !== scan.fileHash) {
      return changedDuringScanWarning(scan.relativePath, refreshQuiesceMs);
    }
    return null;
  } catch {
    return changedDuringScanWarning(scan.relativePath, refreshQuiesceMs);
  }
}

async function verifyQuiescence(
  scan: Pick<IndexableScan, 'filePath' | 'relativePath'>,
  quiescence: QuiescenceCheck,
): Promise<IndexUpdateWarningSummary | null> {
  if (quiescence.mode === 'none') {
    return null;
  }
  if (quiescence.mode === 'stat-and-hash') {
    return stillMatchesScan(
      {
        filePath: scan.filePath,
        relativePath: scan.relativePath,
        fileHash: quiescence.fileHash,
        fileSize: quiescence.fileSize,
        mtimeMs: quiescence.mtimeMs,
      },
      quiescence.refreshQuiesceMs,
    );
  }
  if (quiescence.refreshQuiesceMs <= 0) {
    return null;
  }
  try {
    const afterLoadHash = await calculateSHA256(scan.filePath);
    if (afterLoadHash !== quiescence.fileHash) {
      return changedDuringScanWarning(scan.relativePath, quiescence.refreshQuiesceMs);
    }
    return null;
  } catch {
    return changedDuringScanWarning(scan.relativePath, quiescence.refreshQuiesceMs);
  }
}

export async function loadAndChunkScannedFile(
  scan: Pick<IndexableScan, 'knowledgeBaseName' | 'filePath' | 'relativePath'>,
  opts: {
    quiescence: QuiescenceCheck;
    // Mutable Map: consumed entries are .delete()d so prechecked bodies do not stay pinned in RAM.
    preloadedContent?: Map<string, { content: string }>;
    acquireContextualSlot?: () => Promise<{ slotId: number; release: () => void }>;
  },
): Promise<LoadAndChunkResult> {
  const prechecked = opts.preloadedContent?.get(scan.filePath);
  opts.preloadedContent?.delete(scan.filePath);
  let content = '';
  if (prechecked !== undefined) {
    content = prechecked.content;
  } else {
    try {
      content = await loadFile(scan.filePath);
    } catch (error: unknown) {
      return { kind: 'error', phase: 'load', error };
    }
  }
  const loadWarning = await verifyQuiescence(scan, opts.quiescence);
  if (loadWarning !== null) {
    return { kind: 'deferred', warning: loadWarning };
  }
  try {
    const { documents, semanticHash } = await buildChunkDocumentsWithSemanticHash(
      scan.filePath,
      content,
      scan.knowledgeBaseName,
      opts.acquireContextualSlot !== undefined
        ? { acquireContextualSlot: opts.acquireContextualSlot }
        : undefined,
    );
    return { kind: 'ok', documents, semanticHash };
  } catch (error: unknown) {
    return { kind: 'error', phase: 'indexing', error };
  }
}

export async function loadRebuildScans(
  scans: readonly IndexableScan[],
  opts: {
    loaderFailurePaths: ReadonlySet<string>;
    fsConcurrency: number;
    refreshQuiesceMs: number;
    acquireContextualSlot?: () => Promise<{ slotId: number; release: () => void }>;
  },
): Promise<Array<{ scan: IndexableScan; result: LoadAndChunkResult }>> {
  // Issue #1510 — skip files that already failed in Loop 1 so they are not
  // re-loaded, double-counted, or double-quarantined.
  const rebuildScans = scans.filter((scan) => !opts.loaderFailurePaths.has(scan.filePath));
  return mapBounded(rebuildScans, opts.fsConcurrency, async (scan) => ({
    scan,
    result: await loadAndChunkScannedFile(scan, {
      quiescence: {
        mode: 'stat-and-hash',
        refreshQuiesceMs: opts.refreshQuiesceMs,
        fileSize: scan.fileSize,
        mtimeMs: scan.mtimeMs,
        fileHash: scan.fileHash,
      },
      acquireContextualSlot: opts.acquireContextualSlot,
    }),
  }));
}

export interface ManifestClassification {
  requiresFullRebuild: boolean;
  changedEntry?: IngestedFileEntry;
  metadataOnlyEntry?: MetadataOnlyFileUpdate;
  // Pushed unconditionally by the caller even when sticky requiresFullRebuild is true.
  healEmptyEntry?: MetadataOnlyFileUpdate;
}

export async function classifyManifestUpdate(
  scan: IndexableScan,
  documents: Document[],
  semanticHash: string | undefined,
  opts: {
    rebuildFromEmptyIndex: boolean;
    forceReindex: boolean;
    isHealed: boolean;
    fileHasCommittedVectors: (scan: IndexableScan) => boolean;
  },
): Promise<ManifestClassification> {
  if (documents.length > 0) {
    const nextManifest = buildChunkManifest(documents, scan.fileHash, semanticHash);
    let documentsForIndex = documents;
    let requiresFullRebuild = false;
    if (!opts.rebuildFromEmptyIndex && !opts.forceReindex && !opts.isHealed) {
      const previousManifest = await readChunkManifest(scan.chunkManifestPath);
      if (previousManifest === null) {
        if (scan.storedHash !== null || opts.fileHasCommittedVectors(scan)) {
          requiresFullRebuild = true;
          logger.info(
            `Chunk manifest missing for changed file ${scan.filePath}; ` +
              `falling back to a full rebuild to avoid stale vectors.`,
          );
        } else {
          logger.debug(
            `Chunk manifest absent for new file ${scan.filePath}; ` +
              `appending its chunks without a rebuild.`,
          );
        }
      } else {
        const stablePrefix = countStableChunkPrefix(previousManifest, nextManifest);
        if (
          stablePrefix === previousManifest.chunks.length &&
          nextManifest.chunks.length >= previousManifest.chunks.length
        ) {
          documentsForIndex = documents.slice(stablePrefix);
        } else {
          requiresFullRebuild = true;
          logger.info(
            `Chunk manifest for ${scan.filePath} changed outside a stable append; ` +
              `falling back to a full rebuild because FAISS vector deletion is unsupported.`,
          );
        }
      }
    }

    if (requiresFullRebuild) {
      return { requiresFullRebuild: true };
    }
    if (documentsForIndex.length > 0) {
      return {
        requiresFullRebuild: false,
        changedEntry: {
          knowledgeBasePath: scan.knowledgeBasePath,
          relativePath: scan.relativePath,
          filePath: scan.filePath,
          indexFilePath: scan.indexFilePath,
          chunkManifestPath: scan.chunkManifestPath,
          fileHash: scan.fileHash,
          documents: documentsForIndex,
          manifest: nextManifest,
        },
      };
    }
    return {
      requiresFullRebuild: false,
      metadataOnlyEntry: {
        knowledgeBasePath: scan.knowledgeBasePath,
        relativePath: scan.relativePath,
        filePath: scan.filePath,
        indexFilePath: scan.indexFilePath,
        chunkManifestPath: scan.chunkManifestPath,
        fileHash: scan.fileHash,
        manifest: nextManifest,
      },
    };
  }

  let healEmptyEntry: MetadataOnlyFileUpdate | undefined;
  if (opts.isHealed) {
    // Healed file that now yields no chunks: record the empty manifest
    // so the next refresh does not re-chunk it again.
    healEmptyEntry = {
      knowledgeBasePath: scan.knowledgeBasePath,
      relativePath: scan.relativePath,
      filePath: scan.filePath,
      indexFilePath: scan.indexFilePath,
      chunkManifestPath: scan.chunkManifestPath,
      fileHash: scan.fileHash,
      manifest: buildChunkManifest([], scan.fileHash, semanticHash),
    };
  }
  let requiresFullRebuild = false;
  if (!opts.rebuildFromEmptyIndex && !opts.forceReindex && !opts.isHealed) {
    const previousManifest = await readChunkManifest(scan.chunkManifestPath);
    const hadCommittedVectors =
      previousManifest !== null
        ? previousManifest.chunks.length > 0
        : scan.storedHash !== null || opts.fileHasCommittedVectors(scan);
    if (hadCommittedVectors) {
      requiresFullRebuild = true;
      logger.info(
        `Changed file ${scan.filePath} now emits no chunks; ` +
          `falling back to a full rebuild to remove stale vectors.`,
      );
    }
  }
  logger.debug(`No documents generated from ${scan.filePath}. Skipping index update.`);
  return {
    requiresFullRebuild,
    ...(healEmptyEntry !== undefined ? { healEmptyEntry } : {}),
  };
}
