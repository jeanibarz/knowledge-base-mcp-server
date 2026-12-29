import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  createDeferredPathTracker,
  createRunSummaryRecorder,
  createUpdateProgressEmitter,
  type IndexableScan,
  type QuarantineReporter,
} from './faiss-update-reporter.js';
import {
  runSemanticBackfill,
  runSemanticPrecheck,
  totalFileCount,
} from './faiss-update-scan.js';
import {
  buildChunkDocumentsWithSemanticHash,
  buildChunkManifest,
  computeSemanticSourceHash,
  writeChunkManifests,
} from './file-ingest.js';
import { calculateSHA256 } from './file-utils.js';
import { IngestQuarantineSnapshot } from './ingest-quarantine.js';
import type { KbFileEnumeration } from './kb-fs.js';
import { logger } from './logger.js';

function makeDoc(source: string, knowledgeBase = 'kb', relativePath = 'kb/note.md'): Document {
  return new Document({
    pageContent: 'chunk body',
    metadata: {
      source,
      relativePath,
      knowledgeBase,
      extension: '.md',
      chunkIndex: 0,
      tags: [],
    },
  });
}

async function writeAgedFile(
  filePath: string,
  content: string,
  ageMs = 60_000,
): Promise<{ fileHash: string; fileSize: number; mtimeMs: number }> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf-8');
  const aged = new Date(Date.now() - ageMs);
  await fsp.utimes(filePath, aged, aged);
  const stat = await fsp.stat(filePath);
  const fileHash = await calculateSHA256(filePath);
  return { fileHash, fileSize: stat.size, mtimeMs: stat.mtimeMs };
}

async function writeHashSidecar(kbPath: string, relativePath: string, hash: string): Promise<string> {
  const indexFilePath = path.join(
    kbPath,
    '.index',
    path.dirname(relativePath),
    path.basename(relativePath),
  );
  await fsp.mkdir(path.dirname(indexFilePath), { recursive: true });
  await fsp.writeFile(indexFilePath, hash, 'utf-8');
  return indexFilePath;
}

function makeScanObj(
  kbName: string,
  kbPath: string,
  relativePath: string,
  meta: { fileHash: string; storedHash: string | null; fileSize: number; mtimeMs: number },
): IndexableScan {
  const filePath = path.join(kbPath, relativePath);
  const indexFilePath = path.join(
    kbPath,
    '.index',
    path.dirname(relativePath),
    path.basename(relativePath),
  );
  return {
    knowledgeBaseName: kbName,
    knowledgeBasePath: kbPath,
    filePath,
    relativePath,
    indexFilePath,
    chunkManifestPath: `${indexFilePath}.chunks.json`,
    fileHash: meta.fileHash,
    storedHash: meta.storedHash,
    fileSize: meta.fileSize,
    mtimeMs: meta.mtimeMs,
  };
}

function makeStubQuarantine(): {
  quarantine: QuarantineReporter;
  recordFailure: jest.MockedFunction<QuarantineReporter['recordFailure']>;
  recordSuccess: jest.MockedFunction<QuarantineReporter['recordSuccess']>;
} {
  const recordFailure = jest.fn<QuarantineReporter['recordFailure']>().mockResolvedValue(undefined);
  const recordSuccess = jest.fn<QuarantineReporter['recordSuccess']>().mockResolvedValue(undefined);
  return {
    quarantine: { recordFailure, recordSuccess },
    recordFailure,
    recordSuccess,
  };
}

async function loadIsolatedScanModule(
  rootDir: string,
  overrides?: {
    enumerateIngestableKbFiles?: jest.Mock<() => Promise<KbFileEnumeration[]>>;
    shouldRetryIngest?: unknown;
    calculateSHA256?: unknown;
  },
): Promise<{
  discoverAndEnumerateKbs: typeof import('./faiss-update-scan.js').discoverAndEnumerateKbs;
  scanAndClassifyKbFiles: typeof import('./faiss-update-scan.js').scanAndClassifyKbFiles;
}> {
  jest.resetModules();
  jest.doMock('./config/paths.js', () => ({
    KNOWLEDGE_BASES_ROOT_DIR: rootDir,
    DEFAULT_FAISS_INDEX_PATH: path.join(rootDir, '.faiss'),
    FAISS_INDEX_PATH: path.join(rootDir, '.faiss'),
    resolveKnowledgeBasesRootDir: (raw: string | undefined) => raw || rootDir,
    defaultFaissIndexPath: (dir: string) => path.join(dir, '.faiss'),
  }));
  if (overrides?.enumerateIngestableKbFiles) {
    const actualKbFs = await import('./kb-fs.js');
    jest.doMock('./kb-fs.js', () => ({
      ...actualKbFs,
      enumerateIngestableKbFiles: overrides.enumerateIngestableKbFiles,
    }));
  }
  if (overrides?.shouldRetryIngest) {
    const actualQuarantine = await import('./ingest-quarantine.js');
    jest.doMock('./ingest-quarantine.js', () => ({
      ...actualQuarantine,
      shouldRetryIngest: overrides.shouldRetryIngest,
    }));
  }
  if (overrides?.calculateSHA256) {
    const actualFileUtils = await import('./file-utils.js');
    jest.doMock('./file-utils.js', () => ({
      ...actualFileUtils,
      calculateSHA256: overrides.calculateSHA256,
    }));
  }
  const mod = await import('./faiss-update-scan.js');
  return {
    discoverAndEnumerateKbs: mod.discoverAndEnumerateKbs,
    scanAndClassifyKbFiles: mod.scanAndClassifyKbFiles,
  };
}

describe('faiss-update-scan', () => {
  let tmpDir: string;
  let prevContextual: string | undefined;
  let prevSecretScan: string | undefined;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-update-scan-'));
    prevContextual = process.env.KB_CONTEXTUAL_RETRIEVAL;
    prevSecretScan = process.env.KB_INGEST_SECRET_SCAN;
    delete process.env.KB_CONTEXTUAL_RETRIEVAL;
    delete process.env.KB_INGEST_SECRET_SCAN;
    jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.dontMock('./config/paths.js');
    jest.dontMock('./kb-fs.js');
    jest.dontMock('./ingest-quarantine.js');
    jest.dontMock('./file-utils.js');
    jest.restoreAllMocks();
    if (prevContextual === undefined) delete process.env.KB_CONTEXTUAL_RETRIEVAL;
    else process.env.KB_CONTEXTUAL_RETRIEVAL = prevContextual;
    if (prevSecretScan === undefined) delete process.env.KB_INGEST_SECRET_SCAN;
    else process.env.KB_INGEST_SECRET_SCAN = prevSecretScan;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('totalFileCount', () => {
    it('sums filePaths lengths across entries', () => {
      expect(totalFileCount([])).toBe(0);
      expect(
        totalFileCount([
          { filePaths: ['a.md', 'b.md'] },
          { filePaths: [] },
          { filePaths: ['c.md'] },
        ]),
      ).toBe(3);
    });
  });

  describe('discoverAndEnumerateKbs', () => {
    it('skips dot folders, supports scoped KB, and separates failedKbs from purgeExcludedKbs', async () => {
      const kbWithIndex = path.join(tmpDir, 'empty-with-index');
      const kbWithoutIndex = path.join(tmpDir, 'empty-no-index');
      const kbNormal = path.join(tmpDir, 'normal');
      const kbFailed = path.join(tmpDir, 'broken');
      const dotDir = path.join(tmpDir, '.faiss');
      await fsp.mkdir(path.join(kbWithIndex, '.index'), { recursive: true });
      await fsp.mkdir(kbWithoutIndex, { recursive: true });
      await fsp.mkdir(kbNormal, { recursive: true });
      await fsp.mkdir(kbFailed, { recursive: true });
      await fsp.mkdir(dotDir, { recursive: true });
      const normalFile = path.join(kbNormal, 'doc.md');
      await fsp.writeFile(normalFile, '# doc\n', 'utf-8');

      // 12 failures across the broken KB -> enumerationFailureCount=12, capped list=10.
      const failures = Array.from({ length: 12 }, (_, i) => ({
        path: path.join(kbFailed, `dir-${i}`),
        code: 'EACCES',
        message: `EACCES: permission denied ${path.join(kbFailed, `dir-${i}`)}`,
      }));
      const mockEnum = jest.fn<() => Promise<KbFileEnumeration[]>>().mockResolvedValue([
        {
          kbName: 'empty-with-index',
          kbPath: kbWithIndex,
          filePaths: [],
          diagnostics: { failure_count: 0, failures: [] },
        },
        {
          kbName: 'empty-no-index',
          kbPath: kbWithoutIndex,
          filePaths: [],
          diagnostics: { failure_count: 0, failures: [] },
        },
        {
          kbName: 'normal',
          kbPath: kbNormal,
          filePaths: [normalFile],
          diagnostics: { failure_count: 0, failures: [] },
        },
        {
          kbName: 'broken',
          kbPath: kbFailed,
          filePaths: [],
          diagnostics: { failure_count: 12, failures },
        },
      ]);

      const { discoverAndEnumerateKbs } = await loadIsolatedScanModule(tmpDir, {
        enumerateIngestableKbFiles: mockEnum,
      });

      const result = await discoverAndEnumerateKbs(undefined);
      expect(mockEnum).toHaveBeenCalledTimes(1);
      const passedNames = (mockEnum.mock.calls[0] as unknown as [string, string[]])[1];
      expect(passedNames).not.toContain('.faiss');
      expect(passedNames.sort()).toEqual(['broken', 'empty-no-index', 'empty-with-index', 'normal']);

      expect(result.totalFiles).toBe(1);
      expect([...result.failedKbs]).toEqual(['broken']);
      expect([...result.purgeExcludedKbs].sort()).toEqual(['broken', 'empty-no-index']);
      expect(result.enumerationFailureCount).toBe(12);
      expect(result.enumerationFailures).toHaveLength(10);
      expect(result.enumerationFailures[0]).toMatchObject({
        relative_path: path.join('broken', 'dir-0'),
        phase: 'enumeration',
        code: 'EACCES',
      });

      // Scoped mode passes only the requested KB (and skips dot folders if scoped to one).
      mockEnum.mockResolvedValueOnce([
        {
          kbName: 'normal',
          kbPath: kbNormal,
          filePaths: [normalFile],
          diagnostics: { failure_count: 0, failures: [] },
        },
      ]);
      const scoped = await discoverAndEnumerateKbs('normal');
      expect((mockEnum.mock.calls[1] as unknown as [string, string[]])[1]).toEqual(['normal']);
      expect(scoped.knowledgeBaseFiles).toHaveLength(1);
      expect(scoped.enumerationFailureCount).toBe(0);
    });
  });

  describe('scanAndClassifyKbFiles', () => {
    it('returns empty results with anyFileProcessed=false when there are no files', async () => {
      const { scanAndClassifyKbFiles } = await loadIsolatedScanModule(tmpDir);
      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder('m1', 'global', Date.now());
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 0,
        progressIntervalFiles: 1,
        summary,
      });
      const { recordDeferred } = createDeferredPathTracker(500, recordWarning, summary);
      const { quarantine } = makeStubQuarantine();

      const res = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [{ knowledgeBaseName: 'kb', knowledgeBasePath: path.join(tmpDir, 'kb'), filePaths: [] }],
        modelId: 'm1',
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: false,
        docstoreEntries: () => [],
        semanticBackfillDone: new Set(),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress,
        summary,
        recordFailure,
        recordDeferred,
      });

      expect(res.anyFileProcessed).toBe(false);
      expect(res.indexableScans).toEqual([]);
      expect(res.extractionJobs).toEqual([]);
      // Distinct from empty iterable: !hasLoadedIndex always returns true.
      const dummyScan = makeScanObj('kb', path.join(tmpDir, 'kb'), 'x.md', {
        fileHash: 'a',
        storedHash: null,
        fileSize: 1,
        mtimeMs: 1,
      });
      expect(res.fileHasCommittedVectors(dummyScan)).toBe(true);
    });

    it('classifies changed, unchanged, unreadable, non-quiescent, size-changed, and quarantined files', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const changedPath = path.join(kbPath, 'changed.md');
      const unchangedPath = path.join(kbPath, 'unchanged.md');
      const freshPath = path.join(kbPath, 'fresh.md');
      const mutatingPath = path.join(kbPath, 'mutating.md');
      const quarantinedPath = path.join(kbPath, 'quarantined.md');
      const missingPath = path.join(kbPath, 'missing.md');

      await writeAgedFile(changedPath, '# changed v2\n');
      const unchangedMeta = await writeAgedFile(unchangedPath, '# unchanged\n');
      await writeHashSidecar(kbPath, 'unchanged.md', unchangedMeta.fileHash);
      await writeAgedFile(freshPath, '# fresh\n', 0);
      await writeAgedFile(mutatingPath, '# mutating\n');
      await writeAgedFile(quarantinedPath, '# quarantined\n');

      const actualFileUtils = await import('./file-utils.js');
      const mockSha = jest.fn(async (target: string) => {
        if (target === mutatingPath) {
          // Mutate size/mtime between beforeStat and afterStat during scan.
          await fsp.writeFile(mutatingPath, '# mutating longer content\n', 'utf-8');
        }
        return actualFileUtils.calculateSHA256(target);
      });
      const actualQuarantine = await import('./ingest-quarantine.js');
      const mockShouldRetry = jest.fn(async (_kb: string, rel: string, opts: Parameters<typeof actualQuarantine.shouldRetryIngest>[2]) => {
        if (rel === 'quarantined.md') {
          return {
            retry: false,
            reason: 'backoff',
            record: { next_retry_at: '2099-01-01T00:00:00.000Z' },
          };
        }
        return actualQuarantine.shouldRetryIngest(_kb, rel, opts);
      });

      const { scanAndClassifyKbFiles } = await loadIsolatedScanModule(tmpDir, {
        calculateSHA256: mockSha,
        shouldRetryIngest: mockShouldRetry,
      });

      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder('m1', 'global', Date.now());
      const scanEvents: string[] = [];
      const loadEvents: string[] = [];
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 6,
        progressIntervalFiles: 1,
        onProgress: (p) => {
          if (p.phase === 'scan') scanEvents.push(path.basename(p.currentFile));
          if (p.phase === 'load') loadEvents.push(path.basename(p.currentFile));
        },
        summary,
      });
      const { deferredPaths, recordDeferred } = createDeferredPathTracker(10_000, recordWarning, summary);
      const { quarantine, recordFailure: qFail, recordSuccess: qOk } = makeStubQuarantine();

      const res = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [changedPath, unchangedPath, freshPath, mutatingPath, quarantinedPath, missingPath],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 2,
        refreshQuiesceMs: 10_000,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries: () => [['id-1', makeDoc(unchangedPath)]],
        semanticBackfillDone: new Set(),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress,
        summary,
        recordFailure,
        recordDeferred,
      });

      expect(res.anyFileProcessed).toBe(true);
      expect(summary.files_scanned).toBe(6);
      expect(summary.files_changed).toBe(1);
      expect(summary.files_unchanged).toBe(1);
      expect(summary.files_skipped).toBe(4);
      expect(scanEvents).toHaveLength(6);
      expect(loadEvents.sort()).toEqual([
        'fresh.md',
        'missing.md',
        'mutating.md',
        'quarantined.md',
        'unchanged.md',
      ]);
      expect(res.extractionJobs.map((j) => j.relativePath)).toEqual(['changed.md']);
      expect(res.loaderFailurePaths.has(missingPath)).toBe(true);
      expect(qFail).toHaveBeenCalledWith(kbPath, 'missing.md', null, expect.anything());
      expect(qOk).toHaveBeenCalledWith(kbPath, 'unchanged.md');
      expect([...res.semanticBackfillKbs]).toEqual(['kb']);
      expect(res.semanticBackfillScans.map((s) => s.relativePath)).toEqual(['unchanged.md']);

      // Verify scan-phase wording stays distinct from changedDuringScanWarning ("size, mtime, or hash changed").
      expect(deferredPaths.has(freshPath)).toBe(true);
      expect(deferredPaths.has(mutatingPath)).toBe(true);
      const changedWarning = summary.warnings.find((w) => w.relative_path === 'mutating.md');
      expect(changedWarning?.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');
      expect(changedWarning?.message).toContain('size or mtime changed');
      expect(changedWarning?.message).not.toContain('or hash changed');
      const notQuiescentWarning = summary.warnings.find((w) => w.relative_path === 'fresh.md');
      expect(notQuiescentWarning?.code).toBe('KB_REFRESH_NOT_QUIESCENT');
    });

    it('treats ENOTDIR when reading a sidecar hash as missing rather than a load failure (#1568)', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      // Previously "notes" was a file with sidecar `.index/notes`, then became a directory `notes/a.md`.
      await fsp.mkdir(path.join(kbPath, '.index'), { recursive: true });
      await fsp.writeFile(path.join(kbPath, '.index', 'notes'), 'old-hash', 'utf-8');
      const nestedFile = path.join(kbPath, 'notes', 'a.md');
      await writeAgedFile(nestedFile, '# nested note\n');

      const { scanAndClassifyKbFiles } = await loadIsolatedScanModule(tmpDir);
      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder('m1', 'global', Date.now());
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 1,
        progressIntervalFiles: 1,
        summary,
      });
      const { recordDeferred } = createDeferredPathTracker(0, recordWarning, summary);
      const { quarantine, recordFailure: qFail } = makeStubQuarantine();

      const res = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [nestedFile],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 1,
        refreshQuiesceMs: 0,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries: () => [],
        semanticBackfillDone: new Set(),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress,
        summary,
        recordFailure,
        recordDeferred,
      });

      expect(summary.failure_count).toBe(0);
      expect(qFail).not.toHaveBeenCalled();
      expect(res.extractionJobs.map((j) => ({ rel: j.relativePath, storedHash: j.storedHash }))).toEqual([
        { rel: 'notes/a.md', storedHash: null },
      ]);
    });

    it('heals unchanged vectorless files only under current root and shares lazy docstore cache', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const missingVecPath = path.join(kbPath, 'orphan-sidecar.md');
      const liveVecPath = path.join(kbPath, 'live.md');
      const movedVecPath = path.join(kbPath, 'moved.md');
      const metaMissing = await writeAgedFile(missingVecPath, '# missing vec\n');
      const metaLive = await writeAgedFile(liveVecPath, '# live\n');
      const metaMoved = await writeAgedFile(movedVecPath, '# moved\n');
      const idxMissing = await writeHashSidecar(kbPath, 'orphan-sidecar.md', metaMissing.fileHash);
      await writeHashSidecar(kbPath, 'live.md', metaLive.fileHash);
      await writeHashSidecar(kbPath, 'moved.md', metaMoved.fileHash);
      await writeChunkManifests([
        {
          path: `${idxMissing}.chunks.json`,
          manifest: buildChunkManifest([makeDoc(missingVecPath)], metaMissing.fileHash),
        },
      ]);

      const { scanAndClassifyKbFiles } = await loadIsolatedScanModule(tmpDir);
      const docstoreEntries = jest.fn(() => [
        ['1', makeDoc(liveVecPath, 'kb', 'kb/live.md')],
        // Moved absolute source matched via kb::kb/rel fallback key.
        ['2', makeDoc('/old-root/kb/moved.md', 'kb', 'kb/moved.md')],
      ] as Array<[string, Document]>);
      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder('m1', 'global', Date.now());
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 3,
        progressIntervalFiles: 1,
        summary,
      });
      const { recordDeferred } = createDeferredPathTracker(500, recordWarning, summary);
      const { quarantine } = makeStubQuarantine();

      const res = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [missingVecPath, liveVecPath, movedVecPath],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries,
        semanticBackfillDone: new Set(['kb']),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress,
        summary,
        recordFailure,
        recordDeferred,
      });

      expect([...res.healPaths]).toEqual([missingVecPath]);
      expect(res.extractionJobs.map((j) => j.relativePath)).toEqual(['orphan-sidecar.md']);
      // Reuse of fileHasCommittedVectors must not re-scan docstore.
      const callsBefore = docstoreEntries.mock.calls.length;
      expect(res.fileHasCommittedVectors(makeScanObj('kb', kbPath, 'moved.md', { ...metaMoved, storedHash: metaMoved.fileHash }))).toBe(true);
      expect(res.fileHasCommittedVectors(makeScanObj('kb', kbPath, 'orphan-sidecar.md', { ...metaMissing, storedHash: metaMissing.fileHash }))).toBe(false);
      expect(docstoreEntries.mock.calls.length).toBe(callsBefore);

      // Empty loaded index: distinct from !hasLoadedIndex (fileHasCommittedVectors returns false),
      // and indexIsUnderCurrentRoot() is false so heal is skipped.
      const emptySummary = createRunSummaryRecorder('m1', 'global', Date.now());
      const emptyProgress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 1,
        progressIntervalFiles: 1,
        summary: emptySummary.summary,
      });
      const emptyRes = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [missingVecPath],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 1,
        refreshQuiesceMs: 500,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries: () => [],
        semanticBackfillDone: new Set(['kb']),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress: emptyProgress,
        summary: emptySummary.summary,
        recordFailure: emptySummary.recordFailure,
        recordDeferred: createDeferredPathTracker(500, emptySummary.recordWarning, emptySummary.summary).recordDeferred,
      });
      expect(emptyRes.healPaths.size).toBe(0);
      expect(
        emptyRes.fileHasCommittedVectors(
          makeScanObj('kb', kbPath, 'orphan-sidecar.md', { ...metaMissing, storedHash: metaMissing.fileHash }),
        ),
      ).toBe(false);

      // Legacy index whose sources live outside KNOWLEDGE_BASES_ROOT_DIR must skip healing.
      const legacySummary = createRunSummaryRecorder('m1', 'global', Date.now());
      const legacyProgress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 1,
        progressIntervalFiles: 1,
        summary: legacySummary.summary,
      });
      const legacyRes = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [missingVecPath],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 1,
        refreshQuiesceMs: 500,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries: () => [['old', makeDoc('/somewhere-else/kb/other.md', 'kb', 'kb/other.md')]],
        semanticBackfillDone: new Set(['kb']),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress: legacyProgress,
        summary: legacySummary.summary,
        recordFailure: legacySummary.recordFailure,
        recordDeferred: createDeferredPathTracker(500, legacySummary.recordWarning, legacySummary.summary).recordDeferred,
      });
      expect(legacyRes.healPaths.size).toBe(0);
    });
  });

  describe('runSemanticPrecheck', () => {
    it('returns jobs untouched when disabled or empty', async () => {
      const scan = makeScanObj('kb', tmpDir, 'a.md', {
        fileHash: '1'.repeat(64),
        storedHash: '2'.repeat(64),
        fileSize: 10,
        mtimeMs: 1,
      });
      const disabled = await runSemanticPrecheck([scan], new Set(), {
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        enabled: false,
      });
      expect(disabled.extractionQueue).toEqual([scan]);
      expect(disabled.skippedFilePaths).toEqual([]);
      expect(disabled.semanticPrecheck.size).toBe(0);

      const empty = await runSemanticPrecheck([], new Set(), {
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        enabled: true,
      });
      expect(empty.extractionQueue).toEqual([]);
    });

    it('skips semantically identical frontmatter changes, preloads differing ones, and falls through on uncertainty', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const sameSemPath = path.join(kbPath, 'same-sem.md');
      const diffSemPath = path.join(kbPath, 'diff-sem.md');
      const healPath = path.join(kbPath, 'heal.md');
      const noManifestPath = path.join(kbPath, 'no-manifest.md');
      const txtPath = path.join(kbPath, 'plain.txt');

      const v1Same = '---\nreviewed: false\n---\n# Title\nBody text.\n';
      const v2Same = '---\nreviewed: true\n---\n# Title\nBody text.\n';
      const v1Diff = '# Title\nOld body.\n';
      const v2Diff = '# Title\nNew body.\n';

      const oldHash = 'a'.repeat(64);
      const sameMeta = await writeAgedFile(sameSemPath, v2Same);
      const diffMeta = await writeAgedFile(diffSemPath, v2Diff);
      const healMeta = await writeAgedFile(healPath, v2Same);
      const noManifestMeta = await writeAgedFile(noManifestPath, v2Same);
      const txtMeta = await writeAgedFile(txtPath, 'plain text');

      const sameScan = makeScanObj('kb', kbPath, 'same-sem.md', { ...sameMeta, storedHash: oldHash });
      const diffScan = makeScanObj('kb', kbPath, 'diff-sem.md', { ...diffMeta, storedHash: oldHash });
      const healScan = makeScanObj('kb', kbPath, 'heal.md', { ...healMeta, storedHash: oldHash });
      const noManifestScan = makeScanObj('kb', kbPath, 'no-manifest.md', { ...noManifestMeta, storedHash: oldHash });
      const txtScan = makeScanObj('kb', kbPath, 'plain.txt', { ...txtMeta, storedHash: oldHash });

      const sameSemHash = computeSemanticSourceHash(sameSemPath, v1Same, 'kb');
      const diffSemHash = computeSemanticSourceHash(diffSemPath, v1Diff, 'kb');
      expect(sameSemHash).toBeDefined();
      expect(diffSemHash).toBeDefined();

      await writeChunkManifests([
        {
          path: sameScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(sameSemPath)], oldHash, sameSemHash),
        },
        {
          path: diffScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(diffSemPath)], oldHash, diffSemHash),
        },
        {
          path: healScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(healPath)], oldHash, sameSemHash),
        },
      ]);

      const res = await runSemanticPrecheck(
        [sameScan, diffScan, healScan, noManifestScan, txtScan],
        new Set([healScan.filePath]),
        { fsConcurrency: 3, refreshQuiesceMs: 500, enabled: true },
      );

      expect(res.skippedFilePaths).toEqual([sameScan.filePath]);
      expect(res.extractionQueue.map((s) => s.relativePath)).toEqual([
        'diff-sem.md',
        'heal.md',
        'no-manifest.md',
        'plain.txt',
      ]);
      expect(res.metadataOnlyFileUpdates).toHaveLength(1);
      expect(res.metadataOnlyFileUpdates[0].fileHash).toBe(sameMeta.fileHash);
      expect(res.metadataOnlyFileUpdates[0].manifest.source_sha256).toBe(sameMeta.fileHash);
      expect(res.metadataOnlyFileUpdates[0].manifest.semantic_sha256).toBe(sameSemHash);
      expect(res.semanticPrecheck.get(diffScan.filePath)?.content).toBe(v2Diff);
      expect(res.semanticPrecheck.has(healScan.filePath)).toBe(false);
    });

    it('falls through to extractionQueue on load error or quiescence mismatch', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const missingFile = path.join(kbPath, 'gone.md');
      const changedFile = path.join(kbPath, 'racy.md');
      const oldHash = 'b'.repeat(64);
      const changedMeta = await writeAgedFile(changedFile, '# title\nbody\n');
      const goneScan = makeScanObj('kb', kbPath, 'gone.md', {
        fileHash: 'c'.repeat(64),
        storedHash: oldHash,
        fileSize: 10,
        mtimeMs: Date.now() - 60_000,
      });
      const racyScan = makeScanObj('kb', kbPath, 'racy.md', {
        fileHash: '0'.repeat(64), // forces stillMatchesScan mismatch
        storedHash: oldHash,
        fileSize: changedMeta.fileSize,
        mtimeMs: changedMeta.mtimeMs,
      });
      const semHash = computeSemanticSourceHash(changedFile, '# title\nbody\n', 'kb');
      await writeChunkManifests([
        {
          path: goneScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(missingFile)], oldHash, semHash),
        },
        {
          path: racyScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(changedFile)], oldHash, semHash),
        },
      ]);

      const res = await runSemanticPrecheck([goneScan, racyScan], new Set(), {
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        enabled: true,
      });
      expect(res.skippedFilePaths).toEqual([]);
      expect(res.semanticPrecheck.size).toBe(0);
      expect(res.extractionQueue).toHaveLength(2);
    });
  });

  describe('runSemanticBackfill', () => {
    it('stamps semantic_sha256 without secret scanning when chunks match, skips mismatched/existing, and flags incomplete', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      // Build synthetic GitHub PAT at runtime so secret scanners stay clean.
      const syntheticToken = ['gh', 'p_', 'B'.repeat(36)].join('');
      const matchContent = `# Backfill\ntoken: ${syntheticToken}\n`;
      const matchPath = path.join(kbPath, 'match.md');
      const existingPath = path.join(kbPath, 'existing.md');
      const driftPath = path.join(kbPath, 'drift.md');
      const errPath = path.join(kbPath, 'missing.md');

      const matchMeta = await writeAgedFile(matchPath, matchContent);
      const existingMeta = await writeAgedFile(existingPath, '# Existing\nhello\n');
      const driftMeta = await writeAgedFile(driftPath, '# Drift\nhello\n');

      const matchScan = makeScanObj('kb', kbPath, 'match.md', { ...matchMeta, storedHash: matchMeta.fileHash });
      const existingScan = makeScanObj('kb', kbPath, 'existing.md', { ...existingMeta, storedHash: existingMeta.fileHash });
      const driftScan = makeScanObj('kb', kbPath, 'drift.md', { ...driftMeta, storedHash: driftMeta.fileHash });
      const errScan = makeScanObj('kb', kbPath, 'missing.md', {
        fileHash: 'd'.repeat(64),
        storedHash: 'd'.repeat(64),
        fileSize: 10,
        mtimeMs: Date.now() - 60_000,
      });

      const rebuilt = await buildChunkDocumentsWithSemanticHash(matchPath, matchContent, 'kb', {
        generateContextualPrefaces: false,
        enforceSecretScan: false,
      });
      expect(rebuilt.semanticHash).toBeDefined();

      await writeChunkManifests([
        {
          path: matchScan.chunkManifestPath,
          manifest: buildChunkManifest(rebuilt.documents, matchMeta.fileHash), // no semantic_sha256
        },
        {
          path: existingScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(existingPath)], existingMeta.fileHash, 'e'.repeat(64)),
        },
        {
          path: driftScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(driftPath)], driftMeta.fileHash), // different chunks
        },
        {
          path: errScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(errPath)], errScan.fileHash),
        },
      ]);

      process.env.KB_INGEST_SECRET_SCAN = 'true';
      const res = await runSemanticBackfill([matchScan, existingScan, driftScan, errScan], {
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
      });
      expect(res.semanticBackfillIncomplete).toBe(true); // errScan load threw ENOENT
      expect(res.metadataOnlyFileUpdates).toHaveLength(1);
      expect(res.metadataOnlyFileUpdates[0].relativePath).toBe('match.md');
      expect(res.metadataOnlyFileUpdates[0].manifest.semantic_sha256).toBe(rebuilt.semanticHash);

      // Short-circuits completely when contextual retrieval is enabled.
      process.env.KB_CONTEXTUAL_RETRIEVAL = 'true';
      const skipped = await runSemanticBackfill([matchScan, errScan], {
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
      });
      expect(skipped).toEqual({
        metadataOnlyFileUpdates: [],
        semanticBackfillIncomplete: false,
      });
    });

    it('marks semanticBackfillIncomplete on quiescence mismatch', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const racyPath = path.join(kbPath, 'racy.md');
      const meta = await writeAgedFile(racyPath, '# Racy\nbody\n');
      const scan = makeScanObj('kb', kbPath, 'racy.md', {
        fileHash: meta.fileHash,
        storedHash: meta.fileHash,
        fileSize: meta.fileSize + 5, // triggers stillMatchesScan warning
        mtimeMs: meta.mtimeMs,
      });
      await writeChunkManifests([
        {
          path: scan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc(racyPath)], meta.fileHash),
        },
      ]);
      const res = await runSemanticBackfill([scan], {
        fsConcurrency: 1,
        refreshQuiesceMs: 500,
      });
      expect(res.semanticBackfillIncomplete).toBe(true);
      expect(res.metadataOnlyFileUpdates).toEqual([]);
    });
  });

  describe('sidecar hash read error handling (#1486)', () => {
    it('treats ENOENT as missing storedHash but records non-ENOENT read errors as failures', async () => {
      const kbPath = path.join(tmpDir, 'kb');
      const missingSidecarDoc = path.join(kbPath, 'new.md');
      const unreadableSidecarDoc = path.join(kbPath, 'bad-sidecar.md');
      await writeAgedFile(missingSidecarDoc, '# new doc\n');
      await writeAgedFile(unreadableSidecarDoc, '# bad sidecar doc\n');

      // Directory at indexFilePath triggers EISDIR deterministically even as root.
      const dirSidecarPath = path.join(kbPath, '.index', 'bad-sidecar.md');
      await fsp.mkdir(dirSidecarPath, { recursive: true });

      const { scanAndClassifyKbFiles } = await loadIsolatedScanModule(tmpDir);
      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder('m1', 'global', Date.now());
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: 2,
        progressIntervalFiles: 1,
        summary,
      });
      const { recordDeferred } = createDeferredPathTracker(500, recordWarning, summary);
      const { quarantine, recordFailure: qFail } = makeStubQuarantine();

      const res = await scanAndClassifyKbFiles({
        knowledgeBaseFiles: [
          {
            knowledgeBaseName: 'kb',
            knowledgeBasePath: kbPath,
            filePaths: [missingSidecarDoc, unreadableSidecarDoc],
          },
        ],
        modelId: 'm1',
        fsConcurrency: 2,
        refreshQuiesceMs: 500,
        forceReindex: false,
        rebuildFromEmptyIndex: false,
        hasLoadedIndex: true,
        docstoreEntries: () => [],
        semanticBackfillDone: new Set(),
        quarantineSnapshot: new IngestQuarantineSnapshot(),
        quarantine,
        progress,
        summary,
        recordFailure,
        recordDeferred,
      });

      expect(res.extractionJobs.map((j) => j.relativePath)).toEqual(['new.md']);
      expect(res.extractionJobs[0].storedHash).toBeNull();
      expect(res.loaderFailurePaths.has(unreadableSidecarDoc)).toBe(true);
      expect(summary.files_skipped).toBe(1);
      expect(summary.failures).toEqual([
        expect.objectContaining({
          relative_path: 'bad-sidecar.md',
          phase: 'load',
          code: 'EISDIR',
        }),
      ]);
      expect(qFail).toHaveBeenCalledWith(
        kbPath,
        'bad-sidecar.md',
        null,
        expect.objectContaining({ code: 'EISDIR' }),
      );
    });
  });
});
