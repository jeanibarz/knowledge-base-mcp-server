import * as path from 'path';
import type { Document } from '@langchain/core/documents';
import { emitCanonicalLog, type CanonicalProcess } from './canonical-log.js';
import { toError } from './error-utils.js';
import {
  MAX_INDEX_UPDATE_FAILURES,
  createNeverRunIndexUpdateSummary,
  failureSummary,
  type IndexUpdateFailureSummary,
  type IndexUpdateSummary,
  type IndexUpdateWarningSummary,
} from './faiss-index-update-summary.js';
import type { ChunkManifest } from './file-ingest.js';
import {
  IngestQuarantineSnapshot,
  recordIngestFailure,
  recordIngestSuccess,
} from './ingest-quarantine.js';
import { logger } from './logger.js';
import type { EmbeddingProvider } from './model-id.js';
import { IngestSecretDetectedError } from './secret-scanner.js';

// Narrow role helpers and shared scan/update data shapes extracted from
// FaissIndexManager.updateIndex() (RFC 024 P2). Downward-only dependencies:
// never import FaissIndexManager or any embedding provider module.

export interface ScannedFileRef {
  knowledgeBaseName: string;
  knowledgeBasePath: string;
  filePath: string;
  relativePath: string;
  indexFilePath: string;
  chunkManifestPath: string;
}

export interface IndexableScan extends ScannedFileRef {
  fileHash: string;
  storedHash: string | null;
  fileSize: number;
  mtimeMs: number;
}

export interface IngestedFileEntry {
  knowledgeBasePath: string;
  relativePath: string;
  filePath: string;
  indexFilePath: string;
  chunkManifestPath: string;
  fileHash: string | null;
  documents: Document[];
  manifest: ChunkManifest;
}

export interface MetadataOnlyFileUpdate {
  knowledgeBasePath: string;
  relativePath: string;
  filePath: string;
  indexFilePath: string;
  chunkManifestPath: string;
  fileHash: string;
  manifest: ChunkManifest;
}

export interface IndexUpdateProgress {
  processedFiles: number;
  totalFiles: number;
  currentFile: string;
  modelId: string;
  phase?: 'scan' | 'load' | 'embed' | 'save' | 'sidecar' | 'manifest';
  phaseStatus?: 'started' | 'progress' | 'completed';
  filesScanned?: number;
  filesChanged?: number;
  filesSkipped?: number;
  chunksDiscovered?: number;
  processedChunks?: number;
  totalChunks?: number;
  batchIndex?: number;
  batchCount?: number;
  batchSize?: number;
  provider?: EmbeddingProvider;
  modelName?: string;
  elapsedMs?: number;
  phaseElapsedMs?: number;
  throughputChunksPerSecond?: number;
  saved?: boolean;
  sidecarsWritten?: number;
}

export function canonicalProcessFromArgv(): CanonicalProcess {
  return process.argv.some((entry) => /(?:^|[/\\])cli\.(?:js|ts|mjs)$/.test(entry))
    ? 'cli'
    : 'mcp';
}

export interface RunSummaryRecorder {
  summary: IndexUpdateSummary;
  recordFailure: (
    relativePath: string | null,
    phase: IndexUpdateFailureSummary['phase'],
    error: unknown,
  ) => void;
  recordWarning: (warning: IndexUpdateWarningSummary) => void;
}

export function createRunSummaryRecorder(
  modelId: string,
  scope: string,
  startedAtMs: number,
): RunSummaryRecorder {
  const summary: IndexUpdateSummary = {
    ...createNeverRunIndexUpdateSummary(modelId),
    status: 'success',
    scope,
    started_at: new Date(startedAtMs).toISOString(),
    finished_at: null,
    duration_ms: null,
  };
  const recordFailure: RunSummaryRecorder['recordFailure'] = (
    relativePath,
    phase,
    error,
  ) => {
    summary.failure_count += 1;
    if (summary.failures.length < MAX_INDEX_UPDATE_FAILURES) {
      summary.failures.push(failureSummary(relativePath, phase, error));
    }
  };
  const recordWarning: RunSummaryRecorder['recordWarning'] = (warning) => {
    summary.warning_count += 1;
    if (summary.warnings.length < MAX_INDEX_UPDATE_FAILURES) {
      summary.warnings.push(warning);
    }
  };
  return { summary, recordFailure, recordWarning };
}

export interface QuarantineReporter {
  recordFailure: (
    kbPath: string,
    relativePath: string,
    sourceHash: string | null,
    error: unknown,
    options?: { modelScoped?: boolean },
  ) => Promise<void>;
  recordSuccess: (kbPath: string, relativePath: string) => Promise<void>;
}

export function createQuarantineReporter(
  modelId: string,
  snapshot: IngestQuarantineSnapshot,
): QuarantineReporter {
  const recordFailure: QuarantineReporter['recordFailure'] = async (
    kbPath,
    relativePath,
    sourceHash,
    error,
    options = {},
  ) => {
    if (error instanceof IngestSecretDetectedError) {
      emitCanonicalLog({
        process: canonicalProcessFromArgv(),
        event: 'secret_detected',
        level: 'warn',
        kb_scope: path.basename(kbPath),
        top_sources: [relativePath],
        took_ms: 0,
        error: { code: error.code, category: 'input' },
        secret_scan: {
          categories: error.categories,
          chunk_indexes: error.chunkIndexes,
          locations: error.locations,
        },
      });
    }
    try {
      const record = await recordIngestFailure({
        kbPath,
        relativePath,
        sourceHash,
        error,
        modelId,
        modelScoped: options.modelScoped,
      });
      await snapshot.set(kbPath, record);
    } catch (quarantineError: unknown) {
      logger.warn(
        `Could not update ingest quarantine for ${path.join(kbPath, relativePath)}: ` +
          toError(quarantineError).message,
      );
    }
  };
  const recordSuccess: QuarantineReporter['recordSuccess'] = async (
    kbPath,
    relativePath,
  ) => {
    try {
      await recordIngestSuccess(kbPath, relativePath, {
        snapshot,
        modelId,
      });
    } catch (quarantineError: unknown) {
      logger.warn(
        `Could not clear ingest quarantine for ${path.join(kbPath, relativePath)}: ` +
          toError(quarantineError).message,
      );
    }
  };
  return { recordFailure, recordSuccess };
}

export interface UpdateProgressEmitterOptions {
  modelId: string;
  provider: EmbeddingProvider;
  modelName: string;
  startedAtMs: number;
  totalFiles: number;
  progressIntervalFiles: number;
  onProgress?: (progress: IndexUpdateProgress) => void | Promise<void>;
  summary: Pick<IndexUpdateSummary, 'files_changed' | 'files_skipped' | 'chunks_attempted'>;
}

export interface UpdateProgressEmitter {
  emit: (
    progress: Omit<IndexUpdateProgress, 'modelId' | 'provider' | 'modelName' | 'elapsedMs'>,
  ) => Promise<void>;
  reportScan: (currentFile: string) => Promise<void>;
  reportLoad: (currentFile: string) => Promise<void>;
  reportIndexed: (currentFile: string) => Promise<void>;
  getProcessedFiles: () => number;
}

export function createUpdateProgressEmitter(
  opts: UpdateProgressEmitterOptions,
): UpdateProgressEmitter {
  const intervalFiles = Math.max(1, Math.floor(opts.progressIntervalFiles));
  let processedFiles = 0;
  let lastProgressFileCount = 0;
  let scannedFilesForProgress = 0;
  let lastScanProgressFileCount = 0;
  let loadedFilesForProgress = 0;
  let lastLoadProgressFileCount = 0;

  const emit: UpdateProgressEmitter['emit'] = async (progress) => {
    if (!opts.onProgress) return;
    await opts.onProgress({
      ...progress,
      modelId: opts.modelId,
      provider: opts.provider,
      modelName: opts.modelName,
      elapsedMs: Date.now() - opts.startedAtMs,
    });
  };

  const reportScan: UpdateProgressEmitter['reportScan'] = async (currentFile) => {
    scannedFilesForProgress += 1;
    if (!opts.onProgress || scannedFilesForProgress === lastScanProgressFileCount) {
      return;
    }
    if (
      scannedFilesForProgress % intervalFiles !== 0 &&
      scannedFilesForProgress !== opts.totalFiles
    ) {
      return;
    }
    lastScanProgressFileCount = scannedFilesForProgress;
    await emit({
      processedFiles,
      totalFiles: opts.totalFiles,
      currentFile,
      phase: 'scan',
      phaseStatus: 'progress',
      filesScanned: scannedFilesForProgress,
    });
  };

  const reportLoad: UpdateProgressEmitter['reportLoad'] = async (currentFile) => {
    loadedFilesForProgress += 1;
    if (!opts.onProgress || loadedFilesForProgress === lastLoadProgressFileCount) {
      return;
    }
    if (
      loadedFilesForProgress % intervalFiles !== 0 &&
      loadedFilesForProgress !== opts.totalFiles
    ) {
      return;
    }
    lastLoadProgressFileCount = loadedFilesForProgress;
    await emit({
      processedFiles,
      totalFiles: opts.totalFiles,
      currentFile,
      phase: 'load',
      phaseStatus: 'progress',
      filesScanned: loadedFilesForProgress,
      filesChanged: opts.summary.files_changed,
      filesSkipped: opts.summary.files_skipped,
      chunksDiscovered: opts.summary.chunks_attempted,
    });
  };

  const reportIndexed: UpdateProgressEmitter['reportIndexed'] = async (currentFile) => {
    processedFiles += 1;
    if (!opts.onProgress || processedFiles === lastProgressFileCount) {
      return;
    }
    if (
      processedFiles % intervalFiles !== 0 &&
      processedFiles !== opts.totalFiles
    ) {
      return;
    }
    lastProgressFileCount = processedFiles;
    await emit({
      processedFiles,
      totalFiles: opts.totalFiles,
      currentFile,
    });
  };

  return {
    emit,
    reportScan,
    reportLoad,
    reportIndexed,
    getProcessedFiles: () => processedFiles,
  };
}

export interface DeferredPathTracker {
  deferredPaths: Set<string>;
  recordDeferred: (filePath: string, warning: IndexUpdateWarningSummary) => void;
}

export function createDeferredPathTracker(
  refreshQuiesceMs: number,
  recordWarning: (warning: IndexUpdateWarningSummary) => void,
  summary: Pick<IndexUpdateSummary, 'files_skipped'>,
): DeferredPathTracker {
  void refreshQuiesceMs;
  const deferredPaths = new Set<string>();
  const recordDeferred: DeferredPathTracker['recordDeferred'] = (filePath, warning) => {
    if (deferredPaths.has(filePath)) {
      return;
    }
    deferredPaths.add(filePath);
    summary.files_skipped += 1;
    recordWarning(warning);
    logger.warn(warning.message);
  };
  return { deferredPaths, recordDeferred };
}
