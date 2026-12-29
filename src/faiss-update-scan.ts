import * as fsp from 'fs/promises';
import * as path from 'path';
import type { Document } from '@langchain/core/documents';
import { mapBounded } from './bounded-concurrency.js';
import { isContextualRetrievalEnabled } from './config/contextual-preface.js';
import { INGEST_EXCLUDE_PATHS, INGEST_EXTRA_EXTENSIONS } from './config/ingest.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { isCheckableSource } from './deleted-sources.js';
import { toError } from './error-utils.js';
import {
  MAX_INDEX_UPDATE_FAILURES,
  sanitizeFailureMessage,
  type IndexUpdateFailureSummary,
  type IndexUpdateSummary,
  type IndexUpdateWarningSummary,
} from './faiss-index-update-summary.js';
import { stillMatchesScan } from './faiss-update-ingest.js';
import type {
  IndexableScan,
  MetadataOnlyFileUpdate,
  QuarantineReporter,
  UpdateProgressEmitter,
} from './faiss-update-reporter.js';
import {
  buildChunkDocumentsWithSemanticHash,
  buildChunkManifest,
  computeSemanticSourceHash,
  isMarkdownSource,
  readChunkManifest,
} from './file-ingest.js';
import { calculateSHA256, pathExists } from './file-utils.js';
import {
  shouldRetryIngest,
  type IngestQuarantineSnapshot,
} from './ingest-quarantine.js';
import { dropExternalShelfAliases, enumerateIngestableKbFiles } from './kb-fs.js';
import { loadFile } from './loaders.js';
import { logger } from './logger.js';

// KB discovery/enumeration, bounded concurrent scan & classification, and
// RFC 023 semantic precheck/backfill extracted from FaissIndexManager.updateIndex()
// (RFC 024 P3). Downward-only dependencies: never import FaissIndexManager,
// faiss-sidecar-recovery, or any embedding provider module.

export function totalFileCount(
  entries: ReadonlyArray<{ filePaths: readonly string[] }>,
): number {
  return entries.reduce((sum, entry) => sum + entry.filePaths.length, 0);
}

export interface DiscoveredKbEntry {
  knowledgeBaseName: string;
  knowledgeBasePath: string;
  filePaths: string[];
}

export interface EnumerationResult {
  knowledgeBaseFiles: DiscoveredKbEntry[];
  totalFiles: number;
  failedKbs: Set<string>;
  purgeExcludedKbs: Set<string>;
  // Preserves full failure_count (even past MAX_INDEX_UPDATE_FAILURES) and custom phase:'enumeration' + failure.code.
  enumerationFailureCount: number;
  enumerationFailures: IndexUpdateFailureSummary[];
}

export async function discoverAndEnumerateKbs(
  scopedKnowledgeBase: string | undefined,
): Promise<EnumerationResult> {
  let knowledgeBases: string[] = [];
  if (scopedKnowledgeBase) {
    knowledgeBases.push(scopedKnowledgeBase);
  } else {
    // #1088: alias dedupe only (a no-op unless KB_EXTERNAL_SHELF_ROOTS is set).
    knowledgeBases = await dropExternalShelfAliases(
      KNOWLEDGE_BASES_ROOT_DIR,
      await fsp.readdir(KNOWLEDGE_BASES_ROOT_DIR),
    );
  }

  // First enumerate every candidate path so progress notifications can
  // report a stable denominator before embedding begins. `knowledgeBases`
  // can come from a raw `fsp.readdir` above and may include dot folders
  // (`.faiss`, `.reindex-trigger`); filter them here since the shared
  // helper does not.
  const ingestableKbNames = knowledgeBases.filter((knowledgeBaseName) => {
    if (knowledgeBaseName.startsWith('.')) {
      logger.debug(`Skipping dot folder: ${knowledgeBaseName}`);
      return false;
    }
    return true;
  });
  const enumerations = await enumerateIngestableKbFiles(
    KNOWLEDGE_BASES_ROOT_DIR,
    ingestableKbNames,
    {
      extraExtensions: INGEST_EXTRA_EXTENSIONS,
      excludePaths: INGEST_EXCLUDE_PATHS,
    },
  );
  let enumerationFailureCount = 0;
  const enumerationFailures: IndexUpdateFailureSummary[] = [];
  for (const entry of enumerations) {
    if (entry.diagnostics.failure_count === 0) continue;
    enumerationFailureCount += entry.diagnostics.failure_count;
    for (const failure of entry.diagnostics.failures) {
      if (enumerationFailures.length >= MAX_INDEX_UPDATE_FAILURES) break;
      const relativePath = path.relative(KNOWLEDGE_BASES_ROOT_DIR, failure.path);
      enumerationFailures.push({
        relative_path: relativePath,
        phase: 'enumeration',
        code: failure.code,
        message: sanitizeFailureMessage(failure.message, relativePath, failure.path),
      });
    }
  }
  // Issue #1401 — a KB whose enumeration failed this run must not be judged
  // by its (partial) file list: its vectors are neither purged nor its
  // sidecars removed.
  const failedKbs = new Set(
    enumerations
      .filter((entry) => entry.diagnostics.failure_count > 0)
      .map((entry) => entry.kbName),
  );
  // A KB directory with no files and no `.index/` looks like an empty
  // mountpoint (or a freshly recreated directory), not a KB whose files were
  // all deleted (that one still holds the sidecars of those files). Its
  // vectors are kept; the retrieval guard still hides them while it is empty.
  const purgeExcludedKbs = new Set(failedKbs);
  for (const entry of enumerations) {
    if (entry.filePaths.length === 0 && !(await pathExists(path.join(entry.kbPath, '.index')))) {
      purgeExcludedKbs.add(entry.kbName);
    }
  }
  const knowledgeBaseFiles: DiscoveredKbEntry[] = enumerations.map((entry) => ({
    knowledgeBaseName: entry.kbName,
    knowledgeBasePath: entry.kbPath,
    filePaths: entry.filePaths,
  }));
  const totalFiles = totalFileCount(knowledgeBaseFiles);
  return {
    knowledgeBaseFiles,
    totalFiles,
    failedKbs,
    purgeExcludedKbs,
    enumerationFailureCount,
    enumerationFailures,
  };
}

export interface ScanClassifyInput {
  knowledgeBaseFiles: readonly DiscoveredKbEntry[];
  modelId: string;
  fsConcurrency: number;
  refreshQuiesceMs: number;
  forceReindex: boolean;
  rebuildFromEmptyIndex: boolean;
  // Distinct from empty iterable: fileHasCommittedVectors returns true when !hasLoadedIndex.
  hasLoadedIndex: boolean;
  docstoreEntries: () => Iterable<[string, Document]>;
  semanticBackfillDone: ReadonlySet<string>;
  quarantineSnapshot: IngestQuarantineSnapshot;
  quarantine: QuarantineReporter;
  progress: Pick<UpdateProgressEmitter, 'reportScan' | 'reportLoad'>;
  summary: Pick<
    IndexUpdateSummary,
    'files_scanned' | 'files_skipped' | 'files_changed' | 'files_unchanged'
  >;
  recordFailure: (
    relativePath: string | null,
    phase: IndexUpdateFailureSummary['phase'],
    error: unknown,
  ) => void;
  recordDeferred: (filePath: string, warning: IndexUpdateWarningSummary) => void;
}

export interface ScanClassifyResult {
  anyFileProcessed: boolean;
  indexableScans: IndexableScan[];
  extractionJobs: IndexableScan[];
  healPaths: Set<string>;
  loaderFailurePaths: Set<string>;
  semanticBackfillKbs: Set<string>;
  semanticBackfillScans: IndexableScan[];
  // Shared lazy O(ntotal) cache reused by Loop 1's classifyManifestUpdate so docstore is scanned at most once.
  fileHasCommittedVectors: (scan: IndexableScan) => boolean;
}

export async function scanAndClassifyKbFiles(
  input: ScanClassifyInput,
): Promise<ScanClassifyResult> {
  let anyFileProcessed = false;
  const indexableScans: IndexableScan[] = [];
  const extractionJobs: IndexableScan[] = [];
  const healPaths = new Set<string>();
  const loaderFailurePaths = new Set<string>();
  const semanticBackfillKbs = new Set<string>();
  const semanticBackfillScans: IndexableScan[] = [];

  const fileScanJobs = input.knowledgeBaseFiles.flatMap(
    ({ knowledgeBaseName, knowledgeBasePath, filePaths }) =>
      filePaths.map((filePath) => {
        const relativePath = path.relative(knowledgeBasePath, filePath);
        const indexFilePath = path.join(
          knowledgeBasePath,
          '.index',
          path.dirname(relativePath),
          path.basename(filePath),
        );
        return {
          knowledgeBaseName,
          knowledgeBasePath,
          filePath,
          relativePath,
          indexFilePath,
          chunkManifestPath: `${indexFilePath}.chunks.json`,
        };
      }),
  );

  const fileScanResults = await mapBounded(
    fileScanJobs,
    input.fsConcurrency,
    async (job) => {
      try {
        const beforeStat = await fsp.stat(job.filePath);
        let stableStat = beforeStat;
        if (input.refreshQuiesceMs > 0) {
          const mtimeAgeMs = Math.max(0, Date.now() - beforeStat.mtimeMs);
          if (mtimeAgeMs < input.refreshQuiesceMs) {
            return {
              ...job,
              success: false as const,
              deferred: true as const,
              error: new Error('refresh file is not quiescent'),
              warning: {
                relative_path: job.relativePath,
                code: 'KB_REFRESH_NOT_QUIESCENT' as const,
                message:
                  `Skipping ${job.relativePath} because its mtime age ` +
                  `${Math.floor(mtimeAgeMs)}ms is below KB_REFRESH_QUIESCE_MS=${input.refreshQuiesceMs}; ` +
                  `a later refresh will retry it.`,
                mtime_age_ms: Math.floor(mtimeAgeMs),
                quiesce_ms: input.refreshQuiesceMs,
              },
            };
          }
        }
        const fileHash = await calculateSHA256(job.filePath);
        if (input.refreshQuiesceMs > 0) {
          const afterStat = await fsp.stat(job.filePath);
          if (
            beforeStat.size !== afterStat.size ||
            beforeStat.mtimeMs !== afterStat.mtimeMs
          ) {
            return {
              ...job,
              success: false as const,
              deferred: true as const,
              error: new Error('refresh file changed during scan'),
              // Keep scan-phase wording ("size or mtime changed") distinct from
              // changedDuringScanWarning ("size, mtime, or hash changed").
              warning: {
                relative_path: job.relativePath,
                code: 'KB_REFRESH_FILE_CHANGED_DURING_SCAN' as const,
                message:
                  `Skipping ${job.relativePath} because its size or mtime changed ` +
                  `while refresh was scanning it; a later refresh will retry it.`,
                quiesce_ms: input.refreshQuiesceMs,
              },
            };
          }
          stableStat = afterStat;
        }
        let storedHash: string | null = null;
        try {
          const buffer = await fsp.readFile(job.indexFilePath);
          storedHash = buffer.toString('utf-8');
        } catch (error: unknown) {
          // The hash file may not exist yet (or an ancestor path was previously
          // a file sidecar before becoming a directory); other read errors must surface.
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
        return {
          ...job,
          success: true as const,
          fileHash,
          storedHash,
          fileSize: stableStat.size,
          mtimeMs: stableStat.mtimeMs,
        };
      } catch (error: unknown) {
        return { ...job, success: false as const, error };
      } finally {
        await input.progress.reportScan(job.filePath);
      }
    },
  );

  // Files whose chunk manifest is missing are only rebuild-worthy when
  // vectors for them may already be committed: a stored hash sidecar or a
  // docstore entry proves prior indexing. A brand-new file has neither, so
  // its chunks can append without invalidating anything. The docstore set
  // is built lazily — manifest misses are rare and the scan is O(ntotal)
  // on first use only.
  let committedFileKeys: Set<string> | null = null;
  const fileHasCommittedVectors = (scan: IndexableScan): boolean => {
    if (!input.hasLoadedIndex) return true;
    if (committedFileKeys === null) {
      committedFileKeys = new Set<string>();
      for (const [, document] of input.docstoreEntries()) {
        const metadata = document.metadata as Record<string, unknown> | undefined;
        const source = metadata?.source;
        if (typeof source === 'string' && source.length > 0) {
          committedFileKeys.add(source);
        }
        // relativePath is stored root-relative (kbName/relPath), so it can
        // disambiguate files whose absolute source moved between runs.
        const kb = metadata?.knowledgeBase;
        const rel = metadata?.relativePath;
        if (typeof kb === 'string' && typeof rel === 'string') {
          committedFileKeys.add(`${kb}::${rel}`);
        }
      }
    }
    return (
      committedFileKeys.has(scan.filePath) ||
      committedFileKeys.has(
        `${scan.knowledgeBaseName}::${scan.knowledgeBaseName}/${scan.relativePath}`,
      )
    );
  };

  // Issue #1401 — true when at least one stored source lives under the
  // current KB root. A legacy index (no relativePath/knowledgeBase) whose
  // root was relocated has none, and every file would look vectorless;
  // healing then would duplicate the whole corpus, so it is skipped.
  let indexReferencesCurrentRoot: boolean | null = null;
  const indexIsUnderCurrentRoot = (): boolean => {
    if (indexReferencesCurrentRoot === null) {
      indexReferencesCurrentRoot = false;
      if (input.hasLoadedIndex) {
        for (const [, document] of input.docstoreEntries()) {
          const source = (document.metadata as Record<string, unknown> | undefined)?.source;
          if (typeof source === 'string' && isCheckableSource(source)) {
            indexReferencesCurrentRoot = true;
            break;
          }
        }
      }
    }
    return indexReferencesCurrentRoot;
  };

  for (const scan of fileScanResults) {
    anyFileProcessed = true;
    input.summary.files_scanned += 1;

    if (!scan.success) {
      if ('deferred' in scan && scan.deferred) {
        input.recordDeferred(scan.filePath, scan.warning);
        await input.progress.reportLoad(scan.filePath);
        continue;
      }
      logger.warn(`Quarantining unreadable file ${scan.filePath}:`, toError(scan.error));
      input.summary.files_skipped += 1;
      loaderFailurePaths.add(scan.filePath);
      input.recordFailure(scan.relativePath, 'load', scan.error);
      await input.quarantine.recordFailure(
        scan.knowledgeBasePath,
        scan.relativePath,
        null,
        scan.error,
      );
      await input.progress.reportLoad(scan.filePath);
      continue;
    }

    const retryDecision = await shouldRetryIngest(
      scan.knowledgeBasePath,
      scan.relativePath,
      {
        sourceHash: scan.fileHash,
        snapshot: input.quarantineSnapshot,
        modelId: input.modelId,
      },
    );
    if (!retryDecision.retry) {
      input.summary.files_skipped += 1;
      logger.warn(
        `Skipping quarantined file ${scan.filePath} ` +
          `(${retryDecision.reason}; next_retry_at=${retryDecision.record?.next_retry_at ?? '<unknown>'})`,
      );
      await input.progress.reportLoad(scan.filePath);
      continue;
    }

    const indexableScan: IndexableScan = {
      knowledgeBaseName: scan.knowledgeBaseName,
      knowledgeBasePath: scan.knowledgeBasePath,
      filePath: scan.filePath,
      relativePath: scan.relativePath,
      indexFilePath: scan.indexFilePath,
      chunkManifestPath: scan.chunkManifestPath,
      fileHash: scan.fileHash,
      storedHash: scan.storedHash,
      fileSize: scan.fileSize,
      mtimeMs: scan.mtimeMs,
    };
    indexableScans.push(indexableScan);

    const isSemanticBackfillKb = !input.semanticBackfillDone.has(scan.knowledgeBaseName);
    if (isSemanticBackfillKb && isMarkdownSource(scan.filePath)) {
      semanticBackfillKbs.add(scan.knowledgeBaseName);
    }

    // If the file is new/changed, or the index itself is absent,
    // process it. The missing-index case must ignore matching sidecars:
    // otherwise a rebuild can silently omit files whose hashes were
    // already current.
    if (
      input.rebuildFromEmptyIndex ||
      input.forceReindex ||
      scan.fileHash !== scan.storedHash
    ) {
      input.summary.files_changed += 1;
      logger.info(
        input.forceReindex
          ? `Force rebuild: re-embedding all chunks from ${scan.filePath} ` +
              `(existing index will be replaced)...`
          : input.rebuildFromEmptyIndex
            ? `FAISS index is empty. Rebuilding from ${scan.filePath}...`
            : `File ${scan.filePath} has changed. Updating index...`,
      );
      extractionJobs.push(indexableScan);
    } else if (
      input.hasLoadedIndex &&
      scan.storedHash !== null &&
      !fileHasCommittedVectors(indexableScan) &&
      indexIsUnderCurrentRoot() &&
      ((await readChunkManifest(scan.chunkManifestPath))?.chunks.length ?? 0) > 0
    ) {
      // Issue #1401 — files whose bytes match their sidecar but whose vectors are
      // missing from the index (restored after a purge, or sidecars that outlived
      // the vectors) are re-embedded instead of skipped forever.
      healPaths.add(scan.filePath);
      input.summary.files_changed += 1;
      logger.info(
        `File ${scan.filePath} is unchanged but has no vectors in the index. Re-embedding it...`,
      );
      extractionJobs.push(indexableScan);
    } else {
      await input.quarantine.recordSuccess(scan.knowledgeBasePath, scan.relativePath);
      input.summary.files_unchanged += 1;
      logger.debug(`File ${scan.filePath} unchanged, skipping.`);
      if (isSemanticBackfillKb && isMarkdownSource(scan.filePath)) {
        semanticBackfillScans.push(indexableScan);
      }
      await input.progress.reportLoad(scan.filePath);
    }
  }

  return {
    anyFileProcessed,
    indexableScans,
    extractionJobs,
    healPaths,
    loaderFailurePaths,
    semanticBackfillKbs,
    semanticBackfillScans,
    fileHasCommittedVectors,
  };
}

export interface SemanticPrecheckResult {
  extractionQueue: IndexableScan[];
  semanticPrecheck: Map<string, { content: string }>;
  metadataOnlyFileUpdates: MetadataOnlyFileUpdate[];
  skippedFilePaths: string[]; // caller adjusts files_changed/files_unchanged, logs RFC 023 info, emits reportLoad
}

// RFC 023 — semantic pre-check. A markdown file whose bytes changed may
// still be semantically identical (only frontmatter that never reaches
// the stored chunks changed). Compare against the semantic hash stored
// in its previous chunk manifest; on a match skip chunking/embedding and
// only advance the byte hash + manifest. Anything uncertain (no previous
// semantic hash, manifest out of step with the byte sidecar, load or
// parse failure) falls through to the normal re-embed path.
export async function runSemanticPrecheck(
  extractionJobs: readonly IndexableScan[],
  healPaths: ReadonlySet<string>,
  opts: { fsConcurrency: number; refreshQuiesceMs: number; enabled: boolean },
): Promise<SemanticPrecheckResult> {
  const semanticPrecheck = new Map<string, { content: string }>();
  const metadataOnlyFileUpdates: MetadataOnlyFileUpdate[] = [];
  if (!opts.enabled || extractionJobs.length === 0) {
    return {
      extractionQueue: [...extractionJobs],
      semanticPrecheck,
      metadataOnlyFileUpdates,
      skippedFilePaths: [],
    };
  }

  const outcomes = await mapBounded(extractionJobs, opts.fsConcurrency, async (scan) => {
    if (
      !isMarkdownSource(scan.filePath) ||
      scan.storedHash === null ||
      healPaths.has(scan.filePath)
    ) {
      return null;
    }
    const previous = await readChunkManifest(scan.chunkManifestPath).catch(() => null);
    if (
      previous === null ||
      previous.semantic_sha256 === undefined ||
      previous.source_sha256 !== scan.storedHash
    ) {
      return null;
    }
    let content: string;
    try {
      content = await loadFile(scan.filePath);
    } catch {
      return null; // the extraction pass reports the load failure
    }
    if ((await stillMatchesScan(scan, opts.refreshQuiesceMs)) !== null) {
      return null; // extraction pass defers it
    }
    const semanticHash = computeSemanticSourceHash(
      scan.filePath,
      content,
      scan.knowledgeBaseName,
    );
    if (semanticHash !== undefined && semanticHash === previous.semantic_sha256) {
      const update: MetadataOnlyFileUpdate = {
        knowledgeBasePath: scan.knowledgeBasePath,
        relativePath: scan.relativePath,
        filePath: scan.filePath,
        indexFilePath: scan.indexFilePath,
        chunkManifestPath: scan.chunkManifestPath,
        fileHash: scan.fileHash,
        manifest: {
          ...previous,
          source_sha256: scan.fileHash,
          semantic_sha256: semanticHash,
        },
      };
      return { kind: 'skipped' as const, filePath: scan.filePath, update };
    }
    return { kind: 'preloaded' as const, filePath: scan.filePath, content };
  });

  const skipped = new Set<string>();
  const skippedFilePaths: string[] = [];
  for (const outcome of outcomes) {
    if (outcome === null) continue;
    if (outcome.kind === 'skipped') {
      skipped.add(outcome.filePath);
      skippedFilePaths.push(outcome.filePath);
      metadataOnlyFileUpdates.push(outcome.update);
    } else {
      semanticPrecheck.set(outcome.filePath, { content: outcome.content });
    }
  }
  return {
    extractionQueue: extractionJobs.filter((scan) => !skipped.has(scan.filePath)),
    semanticPrecheck,
    metadataOnlyFileUpdates,
    skippedFilePaths,
  };
}

export interface SemanticBackfillResult {
  metadataOnlyFileUpdates: MetadataOnlyFileUpdate[];
  semanticBackfillIncomplete: boolean;
}

// RFC 023 migration — stamp `semantic_sha256` onto manifests written
// before it existed. The file is unchanged (byte hash matches), so this
// only rewrites the small manifest; nothing is re-chunked or re-embedded.
// With contextual retrieval on, stored metadataHash includes the preface,
// which cannot be reproduced without the LLM, so stored metadata cannot
// be verified: record no hash (each file re-embeds once on its first real
// change, as before RFC 023).
export async function runSemanticBackfill(
  semanticBackfillScans: readonly IndexableScan[],
  opts: { fsConcurrency: number; refreshQuiesceMs: number },
): Promise<SemanticBackfillResult> {
  const metadataOnlyFileUpdates: MetadataOnlyFileUpdate[] = [];
  let semanticBackfillIncomplete = false;
  if (semanticBackfillScans.length === 0 || isContextualRetrievalEnabled()) {
    return { metadataOnlyFileUpdates, semanticBackfillIncomplete };
  }

  const outcomes = await mapBounded(semanticBackfillScans, opts.fsConcurrency, async (scan) => {
    try {
      const previous = await readChunkManifest(scan.chunkManifestPath);
      if (
        previous === null ||
        previous.semantic_sha256 !== undefined ||
        previous.source_sha256 !== scan.fileHash
      ) {
        return { kind: 'none' as const };
      }
      const content = await loadFile(scan.filePath);
      if ((await stillMatchesScan(scan, opts.refreshQuiesceMs)) !== null) {
        return { kind: 'incomplete' as const };
      }
      // The stored chunks were built from the file and settings of the
      // time they were indexed, which may differ from today's (e.g. a
      // changed KB_CHUNK_SIZE). Only claim today's semantic hash for them
      // if re-chunking today (no embedding, no LLM, no secret scan)
      // reproduces the stored chunks; otherwise leave the field absent so
      // the next real change re-embeds as before.
      const rebuilt = await buildChunkDocumentsWithSemanticHash(
        scan.filePath,
        content,
        scan.knowledgeBaseName,
        { generateContextualPrefaces: false, enforceSecretScan: false },
      );
      if (rebuilt.semanticHash === undefined) return { kind: 'none' as const }; // malformed/oversized: stays on the byte hash
      const rebuiltManifest = buildChunkManifest(rebuilt.documents, scan.fileHash);
      const sameChunks =
        rebuiltManifest.chunks.length === previous.chunks.length &&
        rebuiltManifest.chunks.every((chunk, i) => {
          const stored = previous.chunks[i];
          return (
            chunk.chunkIndex === stored.chunkIndex &&
            chunk.textHash === stored.textHash &&
            chunk.metadataHash === stored.metadataHash
          );
        });
      if (!sameChunks) return { kind: 'none' as const };
      const update: MetadataOnlyFileUpdate = {
        knowledgeBasePath: scan.knowledgeBasePath,
        relativePath: scan.relativePath,
        filePath: scan.filePath,
        indexFilePath: scan.indexFilePath,
        chunkManifestPath: scan.chunkManifestPath,
        fileHash: scan.fileHash,
        manifest: { ...previous, semantic_sha256: rebuilt.semanticHash },
      };
      return { kind: 'update' as const, update };
    } catch {
      return { kind: 'incomplete' as const };
    }
  });

  for (const outcome of outcomes) {
    if (outcome.kind === 'incomplete') {
      semanticBackfillIncomplete = true;
    } else if (outcome.kind === 'update') {
      metadataOnlyFileUpdates.push(outcome.update);
    }
  }
  return { metadataOnlyFileUpdates, semanticBackfillIncomplete };
}
