import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { mapBounded } from './bounded-concurrency.js';
import {
  changedDuringScanWarning,
  classifyManifestUpdate,
  loadAndChunkScannedFile,
  stillMatchesScan,
} from './faiss-update-ingest.js';
import {
  createRunSummaryRecorder,
  createUpdateProgressEmitter,
  type IndexableScan,
  type IngestedFileEntry,
  type MetadataOnlyFileUpdate,
} from './faiss-update-reporter.js';
import { buildChunkManifest, writeChunkManifests } from './file-ingest.js';
import { calculateSHA256 } from './file-utils.js';
import { logger } from './logger.js';

function makeDoc(text: string, chunkIndex: number, source = '/kb/note.md'): Document {
  return new Document({
    pageContent: text,
    metadata: {
      source,
      relativePath: 'kb/note.md',
      knowledgeBase: 'kb',
      extension: '.md',
      chunkIndex,
      tags: [],
    },
  });
}

async function makeScan(
  kbPath: string,
  relativePath: string,
  content: string,
  storedHash: string | null = null,
): Promise<IndexableScan> {
  const filePath = path.join(kbPath, relativePath);
  const indexFilePath = path.join(kbPath, '.index', relativePath);
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.mkdir(path.dirname(indexFilePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf-8');
  const stat = await fsp.stat(filePath);
  const fileHash = await calculateSHA256(filePath);
  return {
    knowledgeBaseName: 'kb',
    knowledgeBasePath: kbPath,
    filePath,
    relativePath,
    indexFilePath,
    chunkManifestPath: `${indexFilePath}.chunks.json`,
    fileHash,
    storedHash,
    fileSize: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

describe('faiss-update-ingest', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-update-ingest-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('changedDuringScanWarning', () => {
    it('builds the canonical warning payload including quiesce_ms', () => {
      expect(changedDuringScanWarning('docs/a.md', 750)).toEqual({
        relative_path: 'docs/a.md',
        code: 'KB_REFRESH_FILE_CHANGED_DURING_SCAN',
        message:
          'Skipping docs/a.md because its size, mtime, or hash changed ' +
          'while refresh was scanning it; a later refresh will retry it.',
        quiesce_ms: 750,
      });
    });
  });

  describe('stillMatchesScan', () => {
    it('short-circuits to null when refreshQuiesceMs <= 0', async () => {
      const missingPath = path.join(tmpDir, 'missing.md');
      await expect(
        stillMatchesScan(
          { filePath: missingPath, relativePath: 'missing.md', fileHash: 'abc', fileSize: 10, mtimeMs: 1 },
          0,
        ),
      ).resolves.toBeNull();
    });

    it('returns null when size, mtimeMs, and hash match', async () => {
      const scan = await makeScan(tmpDir, 'stable.md', '# Stable\nhello world\n');
      await expect(stillMatchesScan(scan, 500)).resolves.toBeNull();
    });

    it('defers on size change, mtime change, same-size/same-mtime hash change, and ENOENT', async () => {
      const scan = await makeScan(tmpDir, 'mutating.md', 'abcdef');
      const originalStat = await fsp.stat(scan.filePath);

      // Same size, same mtimeMs, different content -> hash check catches it.
      await fsp.writeFile(scan.filePath, 'abXdef', 'utf-8');
      await fsp.utimes(scan.filePath, originalStat.atime, originalStat.mtime);
      expect((await stillMatchesScan(scan, 500))?.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');

      // Same content, different mtimeMs -> stat check catches it.
      await fsp.writeFile(scan.filePath, 'abcdef', 'utf-8');
      await fsp.utimes(scan.filePath, originalStat.atime, new Date(originalStat.mtimeMs + 5000));
      expect((await stillMatchesScan(scan, 500))?.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');

      // Different size -> stat check catches it.
      await fsp.writeFile(scan.filePath, 'abcdefg', 'utf-8');
      expect((await stillMatchesScan(scan, 500))?.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');

      // Missing file -> catch defers it.
      await fsp.rm(scan.filePath);
      expect((await stillMatchesScan(scan, 500))?.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');
    });
  });

  describe('loadAndChunkScannedFile', () => {
    it('consumes and deletes preloadedContent while still enforcing quiescence', async () => {
      const scan = await makeScan(tmpDir, 'preloaded.md', '# Title\nprechecked body\n');
      const preloaded = new Map<string, { content: string }>([
        [scan.filePath, { content: '# Title\nprechecked body\n' }],
      ]);

      const okResult = await loadAndChunkScannedFile(scan, {
        quiescence: {
          mode: 'stat-and-hash',
          refreshQuiesceMs: 500,
          fileSize: scan.fileSize,
          mtimeMs: scan.mtimeMs,
          fileHash: scan.fileHash,
        },
        preloadedContent: preloaded,
      });

      expect(preloaded.has(scan.filePath)).toBe(false);
      expect(okResult.kind).toBe('ok');
      if (okResult.kind === 'ok') {
        expect(okResult.documents.length).toBeGreaterThan(0);
        expect(okResult.semanticHash).toMatch(/^[0-9a-f]{64}$/);
      }

      // Modify file after precheck; preloadedContent hit must still defer and delete the entry.
      preloaded.set(scan.filePath, { content: '# Title\nprechecked body\n' });
      await fsp.writeFile(scan.filePath, '# Title\nchanged after precheck\n', 'utf-8');

      const deferred = await loadAndChunkScannedFile(scan, {
        quiescence: {
          mode: 'stat-and-hash',
          refreshQuiesceMs: 500,
          fileSize: scan.fileSize,
          mtimeMs: scan.mtimeMs,
          fileHash: scan.fileHash,
        },
        preloadedContent: preloaded,
      });

      expect(preloaded.has(scan.filePath)).toBe(false);
      expect(deferred.kind).toBe('deferred');
      if (deferred.kind === 'deferred') {
        expect(deferred.warning.code).toBe('KB_REFRESH_FILE_CHANGED_DURING_SCAN');
        expect(deferred.warning.quiesce_ms).toBe(500);
      }
    });

    it('supports hash-only mode (tolerates mtime-only changes, defers on hash change or removal)', async () => {
      const scan = await makeScan(tmpDir, 'hash-only.md', '# Hash\nsame content\n');
      const stat = await fsp.stat(scan.filePath);
      await fsp.utimes(scan.filePath, stat.atime, new Date(stat.mtimeMs + 10_000));

      const ok = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'hash-only', refreshQuiesceMs: 500, fileHash: scan.fileHash },
      });
      expect(ok.kind).toBe('ok');

      const deferredHash = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'hash-only', refreshQuiesceMs: 500, fileHash: '0'.repeat(64) },
      });
      expect(deferredHash.kind).toBe('deferred');

      // refreshQuiesceMs <= 0 disables hash-only check.
      const okDisabled = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'hash-only', refreshQuiesceMs: 0, fileHash: '0'.repeat(64) },
      });
      expect(okDisabled.kind).toBe('ok');

      // Preloaded entry + missing file in hash-only mode defers via catch.
      await fsp.rm(scan.filePath);
      const deferredMissing = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'hash-only', refreshQuiesceMs: 500, fileHash: scan.fileHash },
        preloadedContent: new Map([[scan.filePath, { content: '# Hash\nsame content\n' }]]),
      });
      expect(deferredMissing.kind).toBe('deferred');
    });

    it('skips quiescence checks in none mode and reports load errors cleanly', async () => {
      const scan = await makeScan(tmpDir, 'none-mode.md', '# None\nbody\n');
      await fsp.rm(scan.filePath);

      const okNone = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'none' },
        preloadedContent: new Map([[scan.filePath, { content: '# None\nbody\n' }]]),
      });
      expect(okNone.kind).toBe('ok');

      const loadErr = await loadAndChunkScannedFile(scan, {
        quiescence: { mode: 'none' },
      });
      expect(loadErr.kind).toBe('error');
      if (loadErr.kind === 'error') {
        expect(loadErr.phase).toBe('load');
      }
    });

    it('returns phase indexing when chunking fails (secret detected)', async () => {
      const scan = await makeScan(tmpDir, 'chunk-err.md', '# Secret\nplaceholder\n');
      const prevSecretScan = process.env.KB_INGEST_SECRET_SCAN;
      process.env.KB_INGEST_SECRET_SCAN = 'true';
      try {
        // Build a synthetic GitHub PAT pattern at runtime so static secret scanners stay clean.
        const syntheticToken = ['gh', 'p_', 'A'.repeat(36)].join('');
        const result = await loadAndChunkScannedFile(scan, {
          quiescence: { mode: 'none' },
          preloadedContent: new Map([[scan.filePath, { content: `token: ${syntheticToken}` }]]),
        });
        expect(result.kind).toBe('error');
        if (result.kind === 'error') {
          expect(result.phase).toBe('indexing');
        }
      } finally {
        if (prevSecretScan === undefined) delete process.env.KB_INGEST_SECRET_SCAN;
        else process.env.KB_INGEST_SECRET_SCAN = prevSecretScan;
      }
    });
  });

  describe('classifyManifestUpdate', () => {
    it('appends new files without manifest, triggers rebuild when prior vectors or hash exist', async () => {
      jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      const doc = makeDoc('hello', 0);

      const brandNew = await makeScan(tmpDir, 'new.md', 'hello', null);
      const resNew = await classifyManifestUpdate(brandNew, [doc], undefined, {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => false,
      });
      expect(resNew.requiresFullRebuild).toBe(false);
      expect(resNew.changedEntry?.documents).toEqual([doc]);
      expect(resNew.metadataOnlyEntry).toBeUndefined();

      const withStoredHash = await makeScan(tmpDir, 'hash.md', 'hello', 'f'.repeat(64));
      const resHash = await classifyManifestUpdate(withStoredHash, [doc], undefined, {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => false,
      });
      expect(resHash).toEqual({ requiresFullRebuild: true });

      const withVectors = await makeScan(tmpDir, 'vec.md', 'hello', null);
      const resVec = await classifyManifestUpdate(withVectors, [doc], undefined, {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => true,
      });
      expect(resVec).toEqual({ requiresFullRebuild: true });
    });

    it('handles stable append, identical metadata-only update, and prefix mismatch', async () => {
      jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      const scan = await makeScan(tmpDir, 'append.md', 'v1', '1'.repeat(64));
      const doc0 = makeDoc('chunk-0', 0, scan.filePath);
      const doc1 = makeDoc('chunk-1', 1, scan.filePath);
      const prevManifest = buildChunkManifest([doc0], '1'.repeat(64));
      await writeChunkManifests([{ path: scan.chunkManifestPath, manifest: prevManifest }]);

      const appendRes = await classifyManifestUpdate(scan, [doc0, doc1], '2'.repeat(64), {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => true,
      });
      expect(appendRes.requiresFullRebuild).toBe(false);
      expect(appendRes.changedEntry?.documents).toEqual([doc1]);
      expect(appendRes.changedEntry?.manifest.semantic_sha256).toBe('2'.repeat(64));

      const sameRes = await classifyManifestUpdate(scan, [doc0], '3'.repeat(64), {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => true,
      });
      expect(sameRes.requiresFullRebuild).toBe(false);
      expect(sameRes.changedEntry).toBeUndefined();
      expect(sameRes.metadataOnlyEntry?.manifest.semantic_sha256).toBe('3'.repeat(64));

      const modifiedRes = await classifyManifestUpdate(
        scan,
        [makeDoc('chunk-0-edited', 0, scan.filePath)],
        undefined,
        {
          rebuildFromEmptyIndex: false,
          forceReindex: false,
          isHealed: false,
          fileHasCommittedVectors: () => true,
        },
      );
      expect(modifiedRes).toEqual({ requiresFullRebuild: true });
    });

    it('emits healEmptyEntry unconditionally when a healed file yields no chunks and detects removed content', async () => {
      jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      const healedScan = await makeScan(tmpDir, 'healed-empty.md', '', '1'.repeat(64));
      const healedRes = await classifyManifestUpdate(healedScan, [], 'a'.repeat(64), {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: true,
        fileHasCommittedVectors: () => false,
      });
      expect(healedRes.requiresFullRebuild).toBe(false);
      expect(healedRes.healEmptyEntry?.manifest.chunks).toEqual([]);
      expect(healedRes.healEmptyEntry?.manifest.semantic_sha256).toBe('a'.repeat(64));

      const emptiedScan = await makeScan(tmpDir, 'emptied.md', '', '1'.repeat(64));
      await writeChunkManifests([
        {
          path: emptiedScan.chunkManifestPath,
          manifest: buildChunkManifest([makeDoc('old', 0, emptiedScan.filePath)], '1'.repeat(64)),
        },
      ]);
      const emptiedRes = await classifyManifestUpdate(emptiedScan, [], undefined, {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => true,
      });
      expect(emptiedRes).toEqual({ requiresFullRebuild: true });

      // Empty prior manifest does not trigger a rebuild.
      await writeChunkManifests([
        {
          path: emptiedScan.chunkManifestPath,
          manifest: buildChunkManifest([], '1'.repeat(64)),
        },
      ]);
      const alreadyEmptyRes = await classifyManifestUpdate(emptiedScan, [], undefined, {
        rebuildFromEmptyIndex: false,
        forceReindex: false,
        isHealed: false,
        fileHasCommittedVectors: () => true,
      });
      expect(alreadyEmptyRes).toEqual({ requiresFullRebuild: false });
    });

    it('preserves input-order determinism under fsConcurrency > 1, sticky requiresFullRebuild, and unconditional healEmptyEntry', async () => {
      jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      const triggerRebuild = await makeScan(tmpDir, '01-rebuild.md', 'old', '1'.repeat(64));
      const appendLater = await makeScan(tmpDir, '02-append.md', 'new', null);
      const healedEmpty = await makeScan(tmpDir, '03-healed.md', '', '2'.repeat(64));
      const queue = [triggerRebuild, appendLater, healedEmpty];

      // Force out-of-order completion under concurrency = 3.
      const preloaded = new Map<string, { content: string }>([
        [triggerRebuild.filePath, { content: 'old' }],
        [appendLater.filePath, { content: 'new' }],
        [healedEmpty.filePath, { content: '' }],
      ]);
      const extractionResults = await mapBounded(queue, 3, async (scan) => {
        if (scan.filePath === triggerRebuild.filePath) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return {
          scan,
          result: await loadAndChunkScannedFile(scan, {
            quiescence: { mode: 'none' },
            preloadedContent: preloaded,
          }),
        };
      });

      const { summary, recordFailure } = createRunSummaryRecorder('m1', 'global', Date.now());
      const loadOrder: string[] = [];
      const progress = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now(),
        totalFiles: queue.length,
        progressIntervalFiles: 1,
        onProgress: (p) => {
          if (p.phase === 'load') loadOrder.push(path.basename(p.currentFile));
        },
        summary,
      });

      let requiresFullRebuild = false;
      const changedFileDocuments: IngestedFileEntry[] = [];
      const metadataOnlyFileUpdates: MetadataOnlyFileUpdate[] = [];
      for (const { scan, result } of extractionResults) {
        if (result.kind === 'error') {
          recordFailure(scan.relativePath, result.phase, result.error);
          await progress.reportLoad(scan.filePath);
          continue;
        }
        if (result.kind === 'deferred') {
          await progress.reportLoad(scan.filePath);
          continue;
        }
        summary.chunks_attempted += result.documents.length;
        const classification = await classifyManifestUpdate(
          scan,
          result.documents,
          result.semanticHash,
          {
            rebuildFromEmptyIndex: false,
            forceReindex: false,
            isHealed: scan.filePath === healedEmpty.filePath,
            fileHasCommittedVectors: () => false,
          },
        );
        requiresFullRebuild ||= classification.requiresFullRebuild;
        if (classification.healEmptyEntry !== undefined) {
          metadataOnlyFileUpdates.push(classification.healEmptyEntry);
        }
        if (!requiresFullRebuild) {
          if (classification.changedEntry !== undefined) {
            changedFileDocuments.push(classification.changedEntry);
          } else if (classification.metadataOnlyEntry !== undefined) {
            metadataOnlyFileUpdates.push(classification.metadataOnlyEntry);
          }
        }
        await progress.reportLoad(scan.filePath);
      }

      expect(requiresFullRebuild).toBe(true);
      expect(changedFileDocuments).toEqual([]);
      expect(metadataOnlyFileUpdates.map((e) => e.relativePath)).toEqual(['03-healed.md']);
      expect(loadOrder).toEqual(['01-rebuild.md', '02-append.md', '03-healed.md']);
    });

    it('preserves input-order failures[] truncation and changedFileDocuments under fsConcurrency > 1', async () => {
      jest.spyOn(logger, 'info').mockImplementation(() => undefined);
      jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
      const scans: IndexableScan[] = [];
      for (let i = 0; i < 15; i += 1) {
        const name = `${String(i).padStart(2, '0')}-item.md`;
        const scan = await makeScan(tmpDir, name, `body ${i}`, null);
        if (i < 12) {
          await fsp.rm(scan.filePath); // force 12 load errors to exercise MAX_INDEX_UPDATE_FAILURES truncation
        }
        scans.push(scan);
      }

      const extractionResults = await mapBounded(scans, 4, async (scan) => {
        // Delay earlier indices longer so completion order differs from input order.
        await new Promise((resolve) => setTimeout(resolve, (15 - scans.indexOf(scan)) * 2));
        return {
          scan,
          result: await loadAndChunkScannedFile(scan, { quiescence: { mode: 'none' } }),
        };
      });

      const { summary, recordFailure } = createRunSummaryRecorder('m1', 'global', Date.now());
      const changedFileDocuments: IngestedFileEntry[] = [];
      for (const { scan, result } of extractionResults) {
        if (result.kind === 'error') {
          recordFailure(scan.relativePath, result.phase, result.error);
          continue;
        }
        if (result.kind === 'ok') {
          const classification = await classifyManifestUpdate(
            scan,
            result.documents,
            result.semanticHash,
            {
              rebuildFromEmptyIndex: false,
              forceReindex: false,
              isHealed: false,
              fileHasCommittedVectors: () => false,
            },
          );
          if (classification.changedEntry) changedFileDocuments.push(classification.changedEntry);
        }
      }

      expect(summary.failure_count).toBe(12);
      expect(summary.failures).toHaveLength(10);
      expect(summary.failures.map((f) => f.relative_path)).toEqual(
        Array.from({ length: 10 }, (_, i) => `${String(i).padStart(2, '0')}-item.md`),
      );
      expect(changedFileDocuments.map((e) => e.relativePath)).toEqual([
        '12-item.md',
        '13-item.md',
        '14-item.md',
      ]);
    });
  });
});
