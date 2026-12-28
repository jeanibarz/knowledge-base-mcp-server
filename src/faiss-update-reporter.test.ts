import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { MAX_INDEX_UPDATE_FAILURES, type IndexUpdateWarningSummary } from './faiss-index-update-summary.js';
import {
  canonicalProcessFromArgv,
  createDeferredPathTracker,
  createQuarantineReporter,
  createRunSummaryRecorder,
  createUpdateProgressEmitter,
  type IndexUpdateProgress,
} from './faiss-update-reporter.js';
import { IngestQuarantineSnapshot, listIngestQuarantine } from './ingest-quarantine.js';
import { logger } from './logger.js';
import { IngestSecretDetectedError } from './secret-scanner.js';

describe('faiss-update-reporter', () => {
  const originalArgv = process.argv;
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-update-reporter-'));
  });

  afterEach(async () => {
    process.argv = originalArgv;
    jest.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('canonicalProcessFromArgv', () => {
    it('returns cli for cli.js, cli.ts, and cli.mjs across POSIX and Windows paths', () => {
      for (const argvEntry of [
        '/app/build/cli.js',
        '/app/src/cli.ts',
        'C:\\app\\cli.mjs',
        'cli.js',
      ]) {
        process.argv = ['node', argvEntry];
        expect(canonicalProcessFromArgv()).toBe('cli');
      }
    });

    it('returns mcp when argv has no cli entrypoint', () => {
      process.argv = ['node', '/app/build/index.js', 'my-cli.js'];
      expect(canonicalProcessFromArgv()).toBe('mcp');
    });
  });

  describe('createRunSummaryRecorder', () => {
    it('initializes plain writable scalar fields without getters or setters', () => {
      const startedAtMs = Date.UTC(2026, 11, 28, 12, 0, 0);
      const { summary } = createRunSummaryRecorder('model-a', 'kb-one', startedAtMs);

      expect(summary.status).toBe('success');
      expect(summary.scope).toBe('kb-one');
      expect(summary.model_id).toBe('model-a');
      expect(summary.started_at).toBe('2026-12-28T12:00:00.000Z');
      expect(summary.finished_at).toBeNull();
      expect(summary.duration_ms).toBeNull();
      expect(summary.index_mutated).toBe(false);
      expect(summary.saved).toBe(false);
      expect(summary.sidecars_written).toBe(false);

      for (const key of ['files_scanned', 'files_changed', 'files_skipped', 'index_mutated', 'saved'] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(summary, key);
        expect(descriptor?.get).toBeUndefined();
        expect(descriptor?.set).toBeUndefined();
        expect(descriptor?.writable).toBe(true);
      }
    });

    it('counts failures and warnings past MAX_INDEX_UPDATE_FAILURES while capping arrays in order', () => {
      const { summary, recordFailure, recordWarning } = createRunSummaryRecorder(
        'model-b',
        'global',
        Date.now(),
      );

      for (let i = 0; i < MAX_INDEX_UPDATE_FAILURES + 3; i += 1) {
        recordFailure(`note-${i}.md`, i % 2 === 0 ? 'load' : 'indexing', new Error(`err-${i}`));
        recordWarning({
          relative_path: `warn-${i}.md`,
          code: 'KB_REFRESH_NOT_QUIESCENT',
          message: `warning-${i}`,
          quiesce_ms: 500,
        });
      }

      expect(summary.failure_count).toBe(MAX_INDEX_UPDATE_FAILURES + 3);
      expect(summary.failures).toHaveLength(MAX_INDEX_UPDATE_FAILURES);
      expect(summary.failures.map((f) => f.relative_path)).toEqual(
        Array.from({ length: MAX_INDEX_UPDATE_FAILURES }, (_, i) => `note-${i}.md`),
      );
      expect(summary.warning_count).toBe(MAX_INDEX_UPDATE_FAILURES + 3);
      expect(summary.warnings).toHaveLength(MAX_INDEX_UPDATE_FAILURES);
      expect(summary.warnings.map((w) => w.relative_path)).toEqual(
        Array.from({ length: MAX_INDEX_UPDATE_FAILURES }, (_, i) => `warn-${i}.md`),
      );
    });
  });

  describe('createQuarantineReporter', () => {
    it('emits canonical secret_detected log for IngestSecretDetectedError and persists quarantine record', async () => {
      process.argv = ['node', '/app/build/cli.js'];
      const canonicalSpy = jest.spyOn(logger, 'canonical').mockImplementation(() => undefined);
      const kbPath = path.join(tmpDir, 'notes-kb');
      await fsp.mkdir(kbPath, { recursive: true });
      const snapshot = new IngestQuarantineSnapshot();
      const reporter = createQuarantineReporter('model-sec', snapshot);

      const secretErr = new IngestSecretDetectedError('secret.md', [
        { category: 'github_token', chunkIndex: 0, location: 'chunk' },
        { category: 'github_token', chunkIndex: 2, location: 'file' },
      ]);

      await reporter.recordFailure(kbPath, 'secret.md', 'a'.repeat(64), secretErr);

      expect(canonicalSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(canonicalSpy.mock.calls[0][0]) as Record<string, unknown>;
      expect(payload).toMatchObject({
        process: 'cli',
        event: 'secret_detected',
        level: 'warn',
        kb_scope: 'notes-kb',
        top_sources: ['secret.md'],
        took_ms: 0,
        error: { code: secretErr.code, category: 'input' },
        secret_scan: {
          categories: ['github_token'],
          chunk_indexes: [0, 2],
          locations: ['chunk', 'file'],
        },
      });

      const stored = await snapshot.get(kbPath, 'secret.md');
      expect(stored?.error_category).toBe('secret_detected');
      expect(stored?.model_id).toBeUndefined();
    });

    it('forwards modelScoped: true to recordIngestFailure and clears record on recordSuccess', async () => {
      const kbPath = path.join(tmpDir, 'scoped-kb');
      await fsp.mkdir(kbPath, { recursive: true });
      const snapshot = new IngestQuarantineSnapshot();
      const reporter = createQuarantineReporter('model-scoped-1', snapshot);

      await reporter.recordFailure(
        kbPath,
        'batch.md',
        'b'.repeat(64),
        new Error('413 payload too large'),
        { modelScoped: true },
      );

      const onDiskAfterFail = await listIngestQuarantine(kbPath, { useLock: false });
      expect(onDiskAfterFail).toHaveLength(1);
      expect(onDiskAfterFail[0].model_id).toBe('model-scoped-1');
      expect(await snapshot.get(kbPath, 'batch.md', 'model-scoped-1')).not.toBeNull();
      expect(await snapshot.get(kbPath, 'batch.md')).toBeNull();

      await reporter.recordSuccess(kbPath, 'batch.md');

      const onDiskAfterSuccess = await listIngestQuarantine(kbPath, { useLock: false });
      expect(onDiskAfterSuccess).toEqual([]);
      expect(await snapshot.get(kbPath, 'batch.md', 'model-scoped-1')).toBeNull();
    });

    it('logs warnings instead of throwing when quarantine persistence fails', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const kbPath = path.join(tmpDir, 'bad-kb');
      const snapshot = new IngestQuarantineSnapshot();
      const reporter = createQuarantineReporter('model-warn', snapshot);

      await expect(
        reporter.recordFailure(kbPath, 'bad\0path.md', null, new Error('boom')),
      ).resolves.toBeUndefined();
      await expect(
        reporter.recordSuccess(kbPath, 'bad\0path.md'),
      ).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0][0]).toContain('Could not update ingest quarantine');
      expect(warnSpy.mock.calls[1][0]).toContain('Could not clear ingest quarantine');
    });
  });

  describe('createUpdateProgressEmitter', () => {
    it('emits scan, load, and indexed events on interval boundaries and totalFiles', async () => {
      const events: IndexUpdateProgress[] = [];
      const summary = { files_changed: 2, files_skipped: 1, chunks_attempted: 7 };
      const emitter = createUpdateProgressEmitter({
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
        startedAtMs: Date.now() - 25,
        totalFiles: 3,
        progressIntervalFiles: 2,
        onProgress: (p) => {
          events.push(p);
        },
        summary,
      });

      await emitter.reportScan('f1.md');
      await emitter.reportScan('f2.md');
      await emitter.reportScan('f3.md');
      expect(events.map((e) => [e.phase, e.filesScanned, e.currentFile])).toEqual([
        ['scan', 2, 'f2.md'],
        ['scan', 3, 'f3.md'],
      ]);

      events.length = 0;
      await emitter.reportLoad('f1.md');
      await emitter.reportLoad('f2.md');
      await emitter.reportLoad('f3.md');
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        phase: 'load',
        phaseStatus: 'progress',
        filesScanned: 2,
        filesChanged: 2,
        filesSkipped: 1,
        chunksDiscovered: 7,
        currentFile: 'f2.md',
        modelId: 'm1',
        provider: 'huggingface',
        modelName: 'test-model',
      });
      expect(events[0].elapsedMs).toBeGreaterThanOrEqual(0);
      expect(events[1].filesScanned).toBe(3);

      events.length = 0;
      await emitter.reportIndexed('f1.md');
      expect(emitter.getProcessedFiles()).toBe(1);
      await emitter.reportIndexed('f2.md');
      expect(emitter.getProcessedFiles()).toBe(2);
      await emitter.reportIndexed('f3.md');
      expect(emitter.getProcessedFiles()).toBe(3);
      expect(events.map((e) => [e.processedFiles, e.totalFiles, e.currentFile])).toEqual([
        [2, 3, 'f2.md'],
        [3, 3, 'f3.md'],
      ]);
    });

    it('increments getProcessedFiles even when onProgress is omitted and clamps interval to >= 1', async () => {
      const emitterWithoutCb = createUpdateProgressEmitter({
        modelId: 'm2',
        provider: 'ollama',
        modelName: 'nomic',
        startedAtMs: Date.now(),
        totalFiles: 2,
        progressIntervalFiles: 0,
        summary: { files_changed: 0, files_skipped: 0, chunks_attempted: 0 },
      });
      await emitterWithoutCb.reportScan('a.md');
      await emitterWithoutCb.reportLoad('a.md');
      await emitterWithoutCb.reportIndexed('a.md');
      await emitterWithoutCb.reportIndexed('b.md');
      expect(emitterWithoutCb.getProcessedFiles()).toBe(2);

      const seen: IndexUpdateProgress[] = [];
      const emitterClamped = createUpdateProgressEmitter({
        modelId: 'm2',
        provider: 'ollama',
        modelName: 'nomic',
        startedAtMs: Date.now(),
        totalFiles: 2,
        progressIntervalFiles: -3.5,
        onProgress: (p) => {
          seen.push(p);
        },
        summary: { files_changed: 0, files_skipped: 0, chunks_attempted: 0 },
      });
      await emitterClamped.reportIndexed('a.md');
      await emitterClamped.reportIndexed('b.md');
      expect(seen.map((e) => e.processedFiles)).toEqual([1, 2]);
    });
  });

  describe('createDeferredPathTracker', () => {
    it('deduplicates repeated deferrals per file path across passes', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const recordWarning = jest.fn<(warning: IndexUpdateWarningSummary) => void>();
      const summary = { files_skipped: 0 };
      const tracker = createDeferredPathTracker(500, recordWarning, summary);

      const warningA: IndexUpdateWarningSummary = {
        relative_path: 'a.md',
        code: 'KB_REFRESH_FILE_CHANGED_DURING_SCAN',
        message: 'a changed',
        quiesce_ms: 500,
      };
      const warningB: IndexUpdateWarningSummary = {
        relative_path: 'b.md',
        code: 'KB_REFRESH_NOT_QUIESCENT',
        message: 'b not quiescent',
        mtime_age_ms: 10,
        quiesce_ms: 500,
      };

      tracker.recordDeferred('/kb/a.md', warningA);
      tracker.recordDeferred('/kb/a.md', warningA);
      tracker.recordDeferred('/kb/b.md', warningB);

      expect(tracker.deferredPaths.has('/kb/a.md')).toBe(true);
      expect(tracker.deferredPaths.has('/kb/b.md')).toBe(true);
      expect(tracker.deferredPaths.size).toBe(2);
      expect(summary.files_skipped).toBe(2);
      expect(recordWarning).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenNthCalledWith(1, 'a changed');
      expect(warnSpy).toHaveBeenNthCalledWith(2, 'b not quiescent');
    });
  });
});
