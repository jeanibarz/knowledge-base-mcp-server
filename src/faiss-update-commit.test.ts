import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { FRONTMATTER_EXTRAS_WIRE_VISIBLE } from './config/retrieval.js';
import { readSemanticBackfillRecord } from './faiss-sidecar-recovery.js';
import type { IndexUpdateProgress } from './faiss-update-reporter.js';
import type { PersistedStorePurgeReason } from './faiss-sidecar-recovery.js';
import type { ChunkManifest } from './file-ingest.js';
import { freshnessManifestPath } from './freshness-manifest.js';
import { logger } from './logger.js';
import {
  createPendingSidecarCommitOwner,
  pendingSidecarCommitManifestPath,
  readPendingSidecarCommitManifest,
  writePendingSidecarCommitManifest,
} from './pending-sidecar-commit.js';
import type { SearchIndexAdapter } from './search-index-adapter.js';

function makeManifest(sourceHash: string): ChunkManifest {
  return {
    schema_version: 'kb.chunk-manifest.v1',
    source_sha256: sourceHash,
    chunks: [
      {
        chunkIndex: 0,
        textHash: '1'.repeat(64),
        metadataHash: '2'.repeat(64),
        vectorDocstoreId: '3'.repeat(64),
      },
    ],
  };
}

function makeDoc(source: string): Document {
  return new Document({
    pageContent: 'chunk',
    metadata: {
      source,
      relativePath: path.basename(source),
      knowledgeBase: 'kb',
      extension: '.md',
      chunkIndex: 0,
      tags: [],
    },
  });
}

async function loadIsolatedCommitModule(
  rootDir: string,
  faissDir: string,
  overrides?: {
    writePendingSidecarCommitManifest?: unknown;
    writeSidecarHashes?: unknown;
    writeChunkManifests?: unknown;
    writeSemanticBackfillDone?: unknown;
    removeOrphanSidecars?: unknown;
  },
): Promise<{
  commit: typeof import('./faiss-update-commit.js');
  writeLock: typeof import('./write-lock.js');
  loggerWarn: jest.SpiedFunction<typeof logger.warn>;
}> {
  jest.resetModules();
  jest.doMock('./config/paths.js', () => ({
    KNOWLEDGE_BASES_ROOT_DIR: rootDir,
    DEFAULT_FAISS_INDEX_PATH: faissDir,
    FAISS_INDEX_PATH: faissDir,
    resolveKnowledgeBasesRootDir: (raw: string | undefined) => raw || rootDir,
    defaultFaissIndexPath: () => faissDir,
  }));
  if (overrides?.writePendingSidecarCommitManifest) {
    const actual = await import('./pending-sidecar-commit.js');
    jest.doMock('./pending-sidecar-commit.js', () => ({
      ...actual,
      writePendingSidecarCommitManifest: overrides.writePendingSidecarCommitManifest,
    }));
  }
  if (overrides?.writeSidecarHashes || overrides?.writeChunkManifests) {
    const actual = await import('./file-ingest.js');
    jest.doMock('./file-ingest.js', () => ({
      ...actual,
      ...(overrides.writeSidecarHashes ? { writeSidecarHashes: overrides.writeSidecarHashes } : {}),
      ...(overrides.writeChunkManifests ? { writeChunkManifests: overrides.writeChunkManifests } : {}),
    }));
  }
  if (overrides?.writeSemanticBackfillDone) {
    const actual = await import('./faiss-sidecar-recovery.js');
    jest.doMock('./faiss-sidecar-recovery.js', () => ({
      ...actual,
      writeSemanticBackfillDone: overrides.writeSemanticBackfillDone,
    }));
  }
  if (overrides?.removeOrphanSidecars) {
    const actual = await import('./deleted-sources.js');
    jest.doMock('./deleted-sources.js', () => ({
      ...actual,
      removeOrphanSidecars: overrides.removeOrphanSidecars,
    }));
  }
  const [commit, writeLock, isolatedLogger] = await Promise.all([
    import('./faiss-update-commit.js'),
    import('./write-lock.js'),
    import('./logger.js'),
  ]);
  const loggerWarn = jest.spyOn(isolatedLogger.logger, 'warn').mockImplementation(() => undefined);
  jest.spyOn(isolatedLogger.logger, 'info').mockImplementation(() => undefined);
  jest.spyOn(isolatedLogger.logger, 'error').mockImplementation(() => undefined);
  return { commit, writeLock, loggerWarn };
}

describe('faiss-update-commit', () => {
  let tmpDir: string;
  let kbRoot: string;
  let faissDir: string;
  let modelDir: string;
  let prevFaissIndexPath: string | undefined;
  let prevKbRoot: string | undefined;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-update-commit-'));
    kbRoot = path.join(tmpDir, 'kb');
    faissDir = path.join(tmpDir, '.faiss');
    modelDir = path.join(faissDir, 'models', 'test-model');
    await fsp.mkdir(kbRoot, { recursive: true });
    await fsp.mkdir(modelDir, { recursive: true });
    prevFaissIndexPath = process.env.FAISS_INDEX_PATH;
    prevKbRoot = process.env.KNOWLEDGE_BASES_ROOT_DIR;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.KNOWLEDGE_BASES_ROOT_DIR = kbRoot;
    jest.spyOn(logger, 'info').mockImplementation(() => undefined);
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.dontMock('./config/paths.js');
    jest.dontMock('./pending-sidecar-commit.js');
    jest.dontMock('./file-ingest.js');
    jest.dontMock('./faiss-sidecar-recovery.js');
    jest.dontMock('./deleted-sources.js');
    jest.restoreAllMocks();
    if (prevFaissIndexPath === undefined) delete process.env.FAISS_INDEX_PATH;
    else process.env.FAISS_INDEX_PATH = prevFaissIndexPath;
    if (prevKbRoot === undefined) delete process.env.KNOWLEDGE_BASES_ROOT_DIR;
    else process.env.KNOWLEDGE_BASES_ROOT_DIR = prevKbRoot;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe('recoverPendingSidecarCommit', () => {
    it('throws when called without holding withWriteLock(modelDir)', async () => {
      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const callbacks = {
        resolveActiveIndexFilePath: jest.fn(async () => null),
        purgePersistedIndexStore: jest.fn(async () => undefined),
        purgeStaleSidecars: jest.fn(async () => undefined),
        invalidateMetadataSidecar: jest.fn(async () => undefined),
      };

      await expect(
        commit.recoverPendingSidecarCommit(modelDir, 'test-model', callbacks),
      ).rejects.toThrow(/Expected write lock to be held/);
      expect(callbacks.purgePersistedIndexStore).not.toHaveBeenCalled();
      expect(callbacks.purgeStaleSidecars).not.toHaveBeenCalled();
      expect(callbacks.invalidateMetadataSidecar).not.toHaveBeenCalled();
    });

    it('is a no-op when no pending manifest exists', async () => {
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const callbacks = {
        resolveActiveIndexFilePath: jest.fn(async () => path.join(modelDir, 'index', 'faiss.index')),
        purgePersistedIndexStore: jest.fn(async () => undefined),
        purgeStaleSidecars: jest.fn(async () => undefined),
        invalidateMetadataSidecar: jest.fn(async () => undefined),
      };

      await writeLock.withWriteLock(modelDir, () =>
        commit.recoverPendingSidecarCommit(modelDir, 'test-model', callbacks),
      );
      expect(callbacks.purgePersistedIndexStore).not.toHaveBeenCalled();
      expect(callbacks.purgeStaleSidecars).not.toHaveBeenCalled();
      expect(callbacks.resolveActiveIndexFilePath).not.toHaveBeenCalled();
      expect(callbacks.invalidateMetadataSidecar).not.toHaveBeenCalled();
    });

    it('leaves a save-started manifest intact while its same-host owner is alive', async () => {
      await writePendingSidecarCommitManifest({
        modelDir,
        phase: 'save-started',
        pendingHashWrites: [],
        pendingChunkManifestWrites: [],
        owner: createPendingSidecarCommitOwner(),
      });
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const callbacks = {
        resolveActiveIndexFilePath: jest.fn(async () => null),
        purgePersistedIndexStore: jest.fn(async () => undefined),
        purgeStaleSidecars: jest.fn(async () => undefined),
        invalidateMetadataSidecar: jest.fn(async () => undefined),
      };

      await writeLock.withWriteLock(modelDir, () =>
        commit.recoverPendingSidecarCommit(modelDir, 'test-model', callbacks),
      );
      expect(callbacks.purgePersistedIndexStore).not.toHaveBeenCalled();
      expect(callbacks.purgeStaleSidecars).not.toHaveBeenCalled();
      expect(callbacks.invalidateMetadataSidecar).not.toHaveBeenCalled();
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toMatchObject({
        phase: 'save-started',
      });
    });

    it('invokes manager purge callbacks and clears a stale save-started manifest', async () => {
      await writePendingSidecarCommitManifest({
        modelDir,
        phase: 'save-started',
        pendingHashWrites: [],
        pendingChunkManifestWrites: [],
        owner: {
          pid: process.pid,
          hostname: `${os.hostname()}-foreign`,
          started_at: '2026-01-01T00:00:00.000Z',
        },
      });
      const order: string[] = [];
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const callbacks = {
        resolveActiveIndexFilePath: jest.fn(async () => null),
        purgePersistedIndexStore: jest.fn(async (reason: string) => {
          order.push(`store:${reason}`);
        }),
        purgeStaleSidecars: jest.fn(async (reason: string) => {
          order.push(`sidecars:${reason}`);
        }),
        invalidateMetadataSidecar: jest.fn(async () => undefined),
      };

      await writeLock.withWriteLock(modelDir, () =>
        commit.recoverPendingSidecarCommit(modelDir, 'test-model', callbacks),
      );
      expect(order).toEqual(['store:pending_sidecar_commit', 'sidecars:pending_sidecar_commit']);
      expect(callbacks.invalidateMetadataSidecar).not.toHaveBeenCalled();
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toBeNull();
    });

    it('refuses save-complete when no active index exists and replays writes when it does', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'note.md');
      const chunkManifestPath = `${sidecarPath}.chunks.json`;
      const hash = 'a'.repeat(64);
      const manifest = makeManifest(hash);
      await writePendingSidecarCommitManifest({
        modelDir,
        phase: 'save-complete',
        pendingHashWrites: [{ path: sidecarPath, hash }],
        pendingChunkManifestWrites: [{ path: chunkManifestPath, manifest }],
      });

      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const refusedInvalidate = jest.fn(async () => undefined);
      await expect(
        writeLock.withWriteLock(modelDir, () =>
          commit.recoverPendingSidecarCommit(modelDir, 'test-model', {
            resolveActiveIndexFilePath: async () => null,
            purgePersistedIndexStore: async () => undefined,
            purgeStaleSidecars: async () => undefined,
            invalidateMetadataSidecar: refusedInvalidate,
          }),
        ),
      ).rejects.toThrow(/marked save-complete/);
      expect(refusedInvalidate).not.toHaveBeenCalled();
      await expect(fsp.stat(sidecarPath)).rejects.toMatchObject({ code: 'ENOENT' });

      const events: string[] = [];
      await writeLock.withWriteLock(modelDir, () =>
        commit.recoverPendingSidecarCommit(modelDir, 'test-model', {
          resolveActiveIndexFilePath: async () => path.join(modelDir, 'index', 'faiss.index'),
          purgePersistedIndexStore: async () => undefined,
          purgeStaleSidecars: async () => undefined,
          invalidateMetadataSidecar: async () => {
            events.push(
              (await readPendingSidecarCommitManifest(modelDir)) === null
                ? 'invalidate:after-clear'
                : 'invalidate:before-clear',
            );
          },
        }),
      );
      expect(events).toEqual(['invalidate:before-clear']);
      await expect(fsp.readFile(sidecarPath, 'utf-8')).resolves.toBe(hash);
      await expect(fsp.readFile(chunkManifestPath, 'utf-8')).resolves.toBe(JSON.stringify(manifest));
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toBeNull();
    });
  });

  describe('commitIndexAndSidecars', () => {
    it('returns immediately when nothing is pending', async () => {
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const atomicSave = jest.fn(async () => undefined);
      const onSaved = jest.fn();
      const onSidecarsWritten = jest.fn();
      await writeLock.withWriteLock(modelDir, () =>
        commit.commitIndexAndSidecars(
          {
            modelDir,
            modelId: 'test-model',
            hasPendingSave: false,
            hasLiveIndex: true,
            pendingHashWrites: [],
            pendingChunkManifestWrites: [],
            successfulIndexedFiles: [],
            processedFiles: 0,
            totalFiles: 0,
          },
          {
            atomicSave,
            refreshMetadataSidecar: async () => undefined,
            emitProgress: async () => undefined,
            recordFailure: () => undefined,
            recordQuarantineSuccess: async () => undefined,
            onSaved,
            onSidecarsWritten,
          },
        ),
      );
      expect(atomicSave).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
      expect(onSidecarsWritten).not.toHaveBeenCalled();
    });

    it('commits in exact #1345 order and refreshes metadata sidecar best-effort', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'doc.md');
      const chunkManifestPath = `${sidecarPath}.chunks.json`;
      const hash = 'b'.repeat(64);
      const manifest = makeManifest(hash);
      const events: string[] = [];
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir, {
        writeSidecarHashes: jest.fn(async () => {
          events.push('writeSidecarHashes');
        }),
        writeChunkManifests: jest.fn(async () => {
          events.push('writeChunkManifests');
        }),
      });

      await writeLock.withWriteLock(modelDir, () =>
        commit.commitIndexAndSidecars(
          {
            modelDir,
            modelId: 'test-model',
            hasPendingSave: true,
            hasLiveIndex: true,
            pendingHashWrites: [{ path: sidecarPath, hash }],
            pendingChunkManifestWrites: [{ path: chunkManifestPath, manifest }],
            successfulIndexedFiles: [{ knowledgeBasePath: kbPath, relativePath: 'doc.md' }],
            processedFiles: 1,
            totalFiles: 1,
          },
          {
            atomicSave: async ({ onCommitted }) => {
              const before = await readPendingSidecarCommitManifest(modelDir);
              events.push(`save-before:${before?.phase}`);
              await onCommitted?.();
              const after = await readPendingSidecarCommitManifest(modelDir);
              events.push(`save-after:${after?.phase}`);
            },
            refreshMetadataSidecar: async () => {
              events.push('refreshMetadataSidecar');
              throw new Error('metadata refresh failed');
            },
            emitProgress: async (p) => {
              events.push(`progress:${p.phase}:${p.phaseStatus}`);
            },
            recordFailure: () => {
              events.push('recordFailure');
            },
            recordQuarantineSuccess: async () => {
              events.push('recordQuarantineSuccess');
            },
            onSaved: () => {
              events.push('onSaved');
            },
            onSidecarsWritten: (written) => {
              events.push(`onSidecarsWritten:${written}`);
            },
          },
        ),
      );

      expect(events).toEqual([
        'progress:save:started',
        'save-before:save-started',
        'save-after:save-complete',
        'onSaved',
        'progress:save:completed',
        'progress:sidecar:started',
        'writeSidecarHashes',
        'writeChunkManifests',
        'refreshMetadataSidecar',
        'onSidecarsWritten:true',
        'progress:sidecar:completed',
        'recordQuarantineSuccess',
      ]);
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toBeNull();
    });

    it('keeps save-started manifest and leaves onSaved uncalled when post-swap save-complete write fails (#1345)', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'doc.md');
      const hash = 'c'.repeat(64);
      const actualPending = await import('./pending-sidecar-commit.js');
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir, {
        writePendingSidecarCommitManifest: jest.fn(
          async (opts: Parameters<typeof actualPending.writePendingSidecarCommitManifest>[0]) => {
            if (opts.phase === 'save-complete') {
              throw new Error('save-complete failed');
            }
            return actualPending.writePendingSidecarCommitManifest(opts);
          },
        ),
      });
      const onSaved = jest.fn();
      const recordFailure = jest.fn();

      await expect(
        writeLock.withWriteLock(modelDir, () =>
          commit.commitIndexAndSidecars(
            {
              modelDir,
              modelId: 'test-model',
              hasPendingSave: true,
              hasLiveIndex: true,
              pendingHashWrites: [{ path: sidecarPath, hash }],
              pendingChunkManifestWrites: [],
              successfulIndexedFiles: [],
              processedFiles: 1,
              totalFiles: 1,
            },
            {
              atomicSave: async ({ onCommitted }) => {
                await onCommitted?.();
              },
              refreshMetadataSidecar: async () => undefined,
              emitProgress: async () => undefined,
              recordFailure,
              recordQuarantineSuccess: async () => undefined,
              onSaved,
              onSidecarsWritten: () => undefined,
            },
          ),
        ),
      ).rejects.toThrow('save-complete failed');

      expect(onSaved).not.toHaveBeenCalled();
      expect(recordFailure).toHaveBeenCalledWith(null, 'save', expect.any(Error));
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toMatchObject({
        phase: 'save-started',
      });
    });

    it('clears save-started manifest on pre-swap atomicSave failure', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'doc.md');
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const onSaved = jest.fn();
      const recordFailure = jest.fn();

      await expect(
        writeLock.withWriteLock(modelDir, () =>
          commit.commitIndexAndSidecars(
            {
              modelDir,
              modelId: 'test-model',
              hasPendingSave: true,
              hasLiveIndex: true,
              pendingHashWrites: [{ path: sidecarPath, hash: 'd'.repeat(64) }],
              pendingChunkManifestWrites: [],
              successfulIndexedFiles: [],
              processedFiles: 1,
              totalFiles: 1,
            },
            {
              atomicSave: async () => {
                throw new Error('pre-swap failure');
              },
              refreshMetadataSidecar: async () => undefined,
              emitProgress: async () => undefined,
              recordFailure,
              recordQuarantineSuccess: async () => undefined,
              onSaved,
              onSidecarsWritten: () => undefined,
            },
          ),
        ),
      ).rejects.toThrow('pre-swap failure');

      expect(onSaved).not.toHaveBeenCalled();
      expect(recordFailure).toHaveBeenCalledWith(null, 'save', expect.any(Error));
      await expect(fsp.stat(pendingSidecarCommitManifestPath(modelDir))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('calls onSaved before sidecarError throws and leaves save-complete manifest intact', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'doc.md');
      const events: string[] = [];
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir, {
        writeSidecarHashes: jest.fn(async () => {
          events.push('sidecar-throw');
          throw new Error('disk full');
        }),
      });
      const recordFailure = jest.fn();
      const onSidecarsWritten = jest.fn();

      await expect(
        writeLock.withWriteLock(modelDir, () =>
          commit.commitIndexAndSidecars(
            {
              modelDir,
              modelId: 'test-model',
              hasPendingSave: true,
              hasLiveIndex: true,
              pendingHashWrites: [{ path: sidecarPath, hash: 'e'.repeat(64) }],
              pendingChunkManifestWrites: [],
              successfulIndexedFiles: [],
              processedFiles: 1,
              totalFiles: 1,
            },
            {
              atomicSave: async ({ onCommitted }) => {
                await onCommitted?.();
              },
              refreshMetadataSidecar: async () => undefined,
              emitProgress: async () => undefined,
              recordFailure,
              recordQuarantineSuccess: async () => undefined,
              onSaved: () => {
                events.push('onSaved');
              },
              onSidecarsWritten,
            },
          ),
        ),
      ).rejects.toThrow('disk full');

      expect(events).toEqual(['onSaved', 'sidecar-throw']);
      expect(onSidecarsWritten).not.toHaveBeenCalled();
      expect(recordFailure).toHaveBeenCalledWith(null, 'sidecar', expect.any(Error));
      await expect(readPendingSidecarCommitManifest(modelDir)).resolves.toMatchObject({
        phase: 'save-complete',
      });
    });

    it('writes metadata-only sidecars without calling atomicSave or refreshMetadataSidecar', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      const sidecarPath = path.join(kbPath, '.index', 'doc.md');
      const hash = 'f'.repeat(64);
      const { commit, writeLock } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const atomicSave = jest.fn(async () => undefined);
      const refreshMetadataSidecar = jest.fn(async () => undefined);
      const onSaved = jest.fn();
      const onSidecarsWritten = jest.fn();
      const recordQuarantineSuccess = jest.fn<
        (kbPath: string, relativePath: string) => Promise<void>
      >(async () => undefined);

      await writeLock.withWriteLock(modelDir, () =>
        commit.commitIndexAndSidecars(
          {
            modelDir,
            modelId: 'test-model',
            hasPendingSave: false,
            hasLiveIndex: false,
            pendingHashWrites: [{ path: sidecarPath, hash }],
            pendingChunkManifestWrites: [],
            successfulIndexedFiles: [{ knowledgeBasePath: kbPath, relativePath: 'doc.md' }],
            processedFiles: 1,
            totalFiles: 1,
          },
          {
            atomicSave,
            refreshMetadataSidecar,
            emitProgress: async () => undefined,
            recordFailure: () => undefined,
            recordQuarantineSuccess,
            onSaved,
            onSidecarsWritten,
          },
        ),
      );

      expect(atomicSave).not.toHaveBeenCalled();
      expect(refreshMetadataSidecar).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
      expect(onSidecarsWritten).toHaveBeenCalledWith(true);
      expect(recordQuarantineSuccess).toHaveBeenCalledWith(kbPath, 'doc.md');
      await expect(fsp.readFile(sidecarPath, 'utf-8')).resolves.toBe(hash);
    });
  });

  describe('cleanupOrphanSidecars', () => {
    it('excludes failedKbs (not purgeExcludedKbs), scans docstore once, and continues past errors', async () => {
      const kbOk = path.join(kbRoot, 'ok');
      const kbEmptyNoIndex = path.join(kbRoot, 'empty-no-index');
      const kbFailed = path.join(kbRoot, 'failed');
      const kbErr = path.join(kbRoot, 'errored');
      await fsp.mkdir(path.join(kbOk, '.index'), { recursive: true });
      await fsp.mkdir(kbEmptyNoIndex, { recursive: true });
      await fsp.mkdir(path.join(kbFailed, '.index'), { recursive: true });
      await fsp.mkdir(path.join(kbErr, '.index'), { recursive: true });

      const liveSource = path.join(kbOk, 'live.md');
      const deletedSource = path.join(kbOk, 'deleted.md');
      const liveSidecar = path.join(kbOk, '.index', 'live.md');
      const orphanSidecar = path.join(kbOk, '.index', 'deleted.md');
      await fsp.writeFile(liveSource, '# live', 'utf-8');
      await fsp.writeFile(liveSidecar, '1'.repeat(64), 'utf-8');
      await fsp.writeFile(orphanSidecar, '2'.repeat(64), 'utf-8');

      const docstoreEntries = jest.fn(() => [['id-1', makeDoc(liveSource)]] as Array<[string, Document]>);
      const adapter = { docstoreEntries } as unknown as SearchIndexAdapter;

      const actualDeleted = await import('./deleted-sources.js');
      const mockRemove = jest.fn(
        async (kbPath: string, isIndexed: (source: string) => boolean) => {
          if (kbPath === kbErr) throw new Error('permission denied');
          // Exercise both live and deleted predicates to confirm single lazy scan.
          isIndexed(liveSource);
          isIndexed(deletedSource);
          return actualDeleted.removeOrphanSidecars(kbPath, isIndexed);
        },
      );

      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir, {
        removeOrphanSidecars: mockRemove,
      });

      await commit.cleanupOrphanSidecars(
        [
          { knowledgeBaseName: 'ok', knowledgeBasePath: kbOk, filePaths: [liveSource] },
          { knowledgeBaseName: 'empty-no-index', knowledgeBasePath: kbEmptyNoIndex, filePaths: [] },
          { knowledgeBaseName: 'failed', knowledgeBasePath: kbFailed, filePaths: [] },
          { knowledgeBaseName: 'errored', knowledgeBasePath: kbErr, filePaths: [] },
        ],
        new Set(['failed']),
        adapter,
        2,
      );

      const visited = mockRemove.mock.calls.map((c) => c[0]).sort();
      expect(visited).toEqual([kbEmptyNoIndex, kbErr, kbOk].sort());
      expect(docstoreEntries).toHaveBeenCalledTimes(1);
      await expect(fsp.stat(liveSidecar)).resolves.toBeTruthy();
      await expect(fsp.stat(orphanSidecar)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  describe('finalizeFreshnessAndBackfill', () => {
    it('writes semantic backfill when guards pass and writes freshness manifest with complete flag', async () => {
      const kbPath = path.join(kbRoot, 'alpha');
      await fsp.mkdir(kbPath, { recursive: true });
      const activeIndexPath = path.join(modelDir, 'faiss.index');
      await fsp.writeFile(activeIndexPath, 'index-bytes', 'utf-8');
      const emitProgress = jest.fn<(progress: Omit<IndexUpdateProgress, 'modelId'>) => Promise<void>>(
        async () => undefined,
      );
      const purgePersistedIndexStore = jest.fn<
        (reason: PersistedStorePurgeReason) => Promise<void>
      >(async () => undefined);
      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir);

      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: true,
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: false,
          failureCount: 0,
          semanticBackfillDone: new Set(['prior']),
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 3,
          totalFiles: 3,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress,
        },
      );

      expect(purgePersistedIndexStore).not.toHaveBeenCalled();
      const record = await readSemanticBackfillRecord(modelDir);
      expect([...record.kbs].sort()).toEqual(['alpha', 'prior']);
      expect(record.extrasWireVisible).toBe(FRONTMATTER_EXTRAS_WIRE_VISIBLE);
      const manifest = JSON.parse(
        await fsp.readFile(freshnessManifestPath(modelDir), 'utf-8'),
      ) as { complete: boolean; model_id: string };
      expect(manifest).toMatchObject({ complete: true, model_id: 'test-model' });
      expect(emitProgress).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'manifest', phaseStatus: 'completed' }),
      );
    });

    it.each([
      [
        'semanticBackfillIncomplete is true',
        {
          hasIndex: true,
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: true,
          deferredNonQuiescentCount: 0,
        },
      ],
      [
        'deferredNonQuiescentCount is non-zero',
        {
          hasIndex: true,
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 1,
        },
      ],
      [
        'hasIndex is false (even with semanticFlagMatches false)',
        {
          hasIndex: false,
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: false,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
        },
      ],
      [
        'no backfill KBs and semanticFlagMatches is true',
        {
          hasIndex: true,
          semanticBackfillKbs: new Set<string>(),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
        },
      ],
    ])('skips semantic backfill write when %s', async (_label, overrides) => {
      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir);
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: true,
          failureCount: 0,
          semanticBackfillDone: new Set(),
          processedFiles: 1,
          totalFiles: 1,
          ...overrides,
        },
        {
          resolveActiveIndexFilePath: async () => null,
          purgePersistedIndexStore: async () => undefined,
          emitProgress: async () => undefined,
        },
      );
      await expect(fsp.stat(path.join(modelDir, 'semantic-backfill.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('writes semantic backfill when semanticFlagMatches is false even with empty semanticBackfillKbs', async () => {
      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir);
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: true,
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: true,
          failureCount: 0,
          semanticBackfillDone: new Set(['prior']),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: false,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => null,
          purgePersistedIndexStore: async () => undefined,
          emitProgress: async () => undefined,
        },
      );
      const record = await readSemanticBackfillRecord(modelDir);
      expect([...record.kbs]).toEqual(['prior']);
      expect(record.extrasWireVisible).toBe(FRONTMATTER_EXTRAS_WIRE_VISIBLE);
    });

    it('respects skipFreshnessManifestWrite, failureCount, and empty-store purge reason', async () => {
      const activeIndexPath = path.join(modelDir, 'faiss.index');
      await fsp.writeFile(activeIndexPath, 'index-bytes', 'utf-8');
      const { commit } = await loadIsolatedCommitModule(kbRoot, faissDir);
      const purgePersistedIndexStore = jest.fn<
        (reason: PersistedStorePurgeReason) => Promise<void>
      >(async () => undefined);

      // skipFreshnessManifestWrite=true leaves freshness.json absent.
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: true,
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: true,
          failureCount: 2,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: false,
          semanticBackfillIncomplete: true,
          deferredNonQuiescentCount: 1,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      await expect(fsp.stat(path.join(modelDir, 'semantic-backfill.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(fsp.stat(freshnessManifestPath(modelDir))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Empty index purge chooses 'force_reindex' when forceReindex=true and skips backfill write.
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: false,
          shouldPurgePersistedIndexIfEmpty: true,
          forceReindex: true,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: false,
          failureCount: 0,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: false,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 0,
          totalFiles: 0,
        },
        {
          resolveActiveIndexFilePath: async () => null,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      expect(purgePersistedIndexStore).toHaveBeenLastCalledWith('force_reindex');
      await expect(fsp.stat(path.join(modelDir, 'semantic-backfill.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Empty index purge chooses rebuildReason when forceReindex=false, even when an unrelated file fails.
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: false,
          shouldPurgePersistedIndexIfEmpty: true,
          forceReindex: false,
          rebuildReason: 'deleted_sources',
          skipFreshnessManifestWrite: false,
          failureCount: 1,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 0,
          totalFiles: 0,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      expect(purgePersistedIndexStore).toHaveBeenLastCalledWith('deleted_sources');

      // Does not purge or overwrite freshness.json when files failed or were deferred (#1560).
      purgePersistedIndexStore.mockClear();
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: false,
          shouldPurgePersistedIndexIfEmpty: true,
          forceReindex: false,
          rebuildReason: 'kb_root_changed',
          skipFreshnessManifestWrite: false,
          failureCount: 1,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: false,
          shouldPurgePersistedIndexIfEmpty: true,
          forceReindex: true,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: false,
          failureCount: 0,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 1,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      expect(purgePersistedIndexStore).not.toHaveBeenCalled();
      await expect(fsp.stat(freshnessManifestPath(modelDir))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // failureCount > 0 still writes freshness.json with complete=false.
      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: true,
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: false,
          failureCount: 2,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => activeIndexPath,
          purgePersistedIndexStore,
          emitProgress: async () => undefined,
        },
      );
      const partialManifest = JSON.parse(
        await fsp.readFile(freshnessManifestPath(modelDir), 'utf-8'),
      ) as { complete: boolean };
      expect(partialManifest.complete).toBe(false);
    });

    it('warns and continues if writeSemanticBackfillDone fails', async () => {
      const { commit, loggerWarn } = await loadIsolatedCommitModule(kbRoot, faissDir, {
        writeSemanticBackfillDone: jest.fn(async () => {
          throw new Error('readonly fs');
        }),
      });
      const emitProgress = jest.fn<(progress: Omit<IndexUpdateProgress, 'modelId'>) => Promise<void>>(
        async () => undefined,
      );

      await commit.finalizeFreshnessAndBackfill(
        {
          modelDir,
          modelId: 'test-model',
          hasIndex: true,
          shouldPurgePersistedIndexIfEmpty: false,
          forceReindex: false,
          rebuildReason: 'ingest_filter_changed',
          skipFreshnessManifestWrite: true,
          failureCount: 0,
          semanticBackfillDone: new Set(),
          semanticBackfillKbs: new Set(['alpha']),
          semanticFlagMatches: true,
          semanticBackfillIncomplete: false,
          deferredNonQuiescentCount: 0,
          processedFiles: 1,
          totalFiles: 1,
        },
        {
          resolveActiveIndexFilePath: async () => null,
          purgePersistedIndexStore: async () => undefined,
          emitProgress,
        },
      );

      expect(loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('could not record semantic-hash backfill'),
      );
      expect(emitProgress).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'manifest', phaseStatus: 'completed' }),
      );
    });
  });
});
