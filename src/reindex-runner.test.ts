// RFC 017 M0b — unit tests for src/reindex-runner.ts.
//
// Each test isolates FAISS_INDEX_PATH + KNOWLEDGE_BASES_ROOT_DIR under
// a fresh temp dir and re-imports the runner so its module-level
// `FAISS_INDEX_PATH` snapshot picks up the per-test value. The actual
// `updateIndex` call is mocked via the `runUpdateIndex` test seam, so
// no real embedding provider or FAISS native code runs.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';

type RunnerModule = typeof import('./reindex-runner.js');

let tempDir: string;
let savedEnv: Record<string, string | undefined>;
let runner: RunnerModule;

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function makeNeverRunSummary(): import('./FaissIndexManager.js').IndexUpdateSummary {
  return {
    status: 'success',
    scope: 'global',
    model_id: 'test-model',
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    duration_ms: 1,
    files_scanned: 0,
    files_changed: 0,
    files_unchanged: 0,
    files_failed: 0,
    failure_count: 0,
    failures: [],
  } as unknown as import('./FaissIndexManager.js').IndexUpdateSummary;
}

/**
 * Issue #1043 — register a model under the temp FAISS dir so
 * `resolveActiveModel` treats it as registered (dir + model_name.txt, no
 * `.adding` sentinel). Does NOT touch active.txt.
 */
async function registerModel(modelId: string, modelName: string): Promise<void> {
  const dir = path.join(tempDir, 'faiss', 'models', modelId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'model_name.txt'), modelName);
}

/** Register a model AND point active.txt at it. */
async function registerActiveModel(modelId: string, modelName: string): Promise<void> {
  await registerModel(modelId, modelName);
  await fsp.writeFile(path.join(tempDir, 'faiss', 'active.txt'), modelId);
}

beforeEach(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-reindex-runner-'));
  savedEnv = {
    FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
    KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
    KB_CONTEXTUAL_RETRIEVAL: process.env.KB_CONTEXTUAL_RETRIEVAL,
    // Issue #1043 — tests below set these to simulate the playbook env typo,
    // so capture and restore them.
    EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER,
    OLLAMA_MODEL: process.env.OLLAMA_MODEL,
    KB_ACTIVE_MODEL: process.env.KB_ACTIVE_MODEL,
  };
  setEnv('FAISS_INDEX_PATH', path.join(tempDir, 'faiss'));
  setEnv('KNOWLEDGE_BASES_ROOT_DIR', path.join(tempDir, 'kbs'));
  // Default off so result-reporting tests are deterministic regardless of
  // the ambient environment; the #409 tests opt in explicitly.
  setEnv('KB_CONTEXTUAL_RETRIEVAL', undefined);
  await fsp.mkdir(path.join(tempDir, 'kbs', 'alpha'), { recursive: true });
  await fsp.mkdir(path.join(tempDir, 'kbs', 'beta'), { recursive: true });
  // Need a real ingestable file so listKnowledgeBases finds the KBs.
  await fsp.writeFile(path.join(tempDir, 'kbs', 'alpha', 'a.md'), '# a\n');
  await fsp.writeFile(path.join(tempDir, 'kbs', 'beta', 'b.md'), '# b\n');
  // jest.resetModules() ensures the runner re-reads the env at import.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  jest.resetModules();
  runner = (await import('./reindex-runner.js')) as RunnerModule;
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) setEnv(key, value);
  await fsp.rm(tempDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Guard boundary cases (deterministic UTC math).
// ---------------------------------------------------------------------------

describe('LRA guard window — UTC arithmetic', () => {
  it('rejects a run started exactly at 06:00:00 UTC', async () => {
    const now = new Date(Date.UTC(2026, 4, 15, 6, 0, 0));
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('guard_blocked');
  });

  it('allows a run at 05:59:59 UTC when the estimated runtime fits before 06:00', async () => {
    // No chunk manifest exists → estimate is 0 → cannot cross the window.
    const now = new Date(Date.UTC(2026, 4, 15, 5, 59, 59));
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('completed');
  });

  it('rejects a run at 10:29:59 UTC (still inside the window)', async () => {
    const now = new Date(Date.UTC(2026, 4, 15, 10, 29, 59));
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('guard_blocked');
  });

  it('allows a run at 10:30:00 UTC (window has just ended)', async () => {
    const now = new Date(Date.UTC(2026, 4, 15, 10, 30, 0));
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('completed');
  });

  it('--force bypasses the window guard', async () => {
    const now = new Date(Date.UTC(2026, 4, 15, 8, 0, 0));
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      now,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('completed');
  });
});

// ---------------------------------------------------------------------------
// Self-runtime estimator — chunk-count → seconds math.
// ---------------------------------------------------------------------------

describe('self-runtime estimator', () => {
  it('computes total_chunks * 8s as the budget upper bound', async () => {
    const kbsDir = path.join(tempDir, 'kbs');
    const indexDir = path.join(kbsDir, 'alpha', '.index');
    await fsp.mkdir(indexDir, { recursive: true });
    // 100 chunks × 8s = 800s estimated.
    await fsp.writeFile(
      path.join(indexDir, 'note.chunks.json'),
      JSON.stringify({ chunks: new Array(100).fill({}) }),
    );
    const got = await runner.estimateChunkCountForKbs(['alpha']);
    expect(got).toBe(100);
  });

  it('refuses to start when the estimated runtime would cross 06:00 UTC', async () => {
    const kbsDir = path.join(tempDir, 'kbs');
    const indexDir = path.join(kbsDir, 'alpha', '.index');
    await fsp.mkdir(indexDir, { recursive: true });
    await fsp.writeFile(path.join(kbsDir, 'alpha', 'note'), '# public source\n');
    // 1000 chunks × 8s = 8000s ≈ 2h13m. Starting at 04:00 UTC would
    // cross 06:00 UTC.
    await fsp.writeFile(
      path.join(indexDir, 'note.chunks.json'),
      JSON.stringify({ chunks: new Array(1000).fill({}) }),
    );
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 4, 0, 0)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('guard_blocked');
    expect(result.reason).toMatch(/cross the next LRA cron window/);
  });
});

// ---------------------------------------------------------------------------
// Cache-aware estimate (#408) — only chunks without a valid contextual-
// preface sidecar are priced at the 8s cold-LLM ceiling.
// ---------------------------------------------------------------------------

describe('cache-aware reindex estimate (#408)', () => {
  type ContextualPrefaceModule = typeof import('./contextual-preface.js');

  async function writeManifest(kb: string, relPath: string, chunkCount: number): Promise<void> {
    const manifestPath = path.join(tempDir, 'kbs', kb, '.index', `${relPath}.chunks.json`);
    await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
    const source = path.join(tempDir, 'kbs', kb, relPath);
    await fsp.mkdir(path.dirname(source), { recursive: true });
    await fsp.writeFile(source, '# public source\n');
    await fsp.writeFile(manifestPath, JSON.stringify({ chunks: new Array(chunkCount).fill({}) }));
  }

  async function writeSidecar(
    cp: ContextualPrefaceModule,
    kb: string,
    relPath: string,
    chunks: Array<Record<string, unknown>>,
  ): Promise<void> {
    const source = path.join(tempDir, 'kbs', kb, relPath);
    const sidecarPath = cp.sidecarPathFor(source, kb);
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(
      sidecarPath,
      JSON.stringify({
        schema_version: 'contextual-preface.sidecar.v1',
        source,
        knowledge_base: kb,
        document_hash: 'doc-hash',
        generator: cp.GENERATOR_VERSION,
        model: 'mock-llm',
        chunk_size: 1000,
        chunk_overlap: 200,
        chunks,
      }),
    );
  }

  it('estimateContextualReindexWork sums chunk counts from nested manifests', async () => {
    await writeManifest('alpha', 'top', 3);
    await writeManifest('alpha', path.join('sub', 'nested'), 5);
    const est = await runner.estimateContextualReindexWork(['alpha']);
    // No sidecars yet — every chunk is cold, identical to the pre-#408 estimate.
    expect(est).toEqual({ total_chunks: 8, cache_hits: 0, retry_skips: 0, cold_chunks: 8 });
  });

  it('estimateContextualReindexWork counts sidecar hits as non-cold', async () => {
    await writeManifest('alpha', 'note', 4);
    const cp = (await import('./contextual-preface.js')) as ContextualPrefaceModule;
    await writeSidecar(cp, 'alpha', 'note', [
      { chunk_index: 0, chunk_hash: 'a', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'b', preface: 'ctx 1' },
    ]);
    const est = await runner.estimateContextualReindexWork(['alpha']);
    expect(est).toEqual({ total_chunks: 4, cache_hits: 2, retry_skips: 0, cold_chunks: 2 });
  });

  it('does not price protected sources as contextual-preface work', async () => {
    await writeManifest('alpha', 'private', 3);
    const source = path.join(tempDir, 'kbs', 'alpha', 'private');
    await fsp.mkdir(path.dirname(source), { recursive: true });
    await fsp.writeFile(source, [
      '---',
      'kb_policy:',
      '  no_llm_context: true',
      '---',
      'private body',
    ].join('\n'));

    const est = await runner.estimateContextualReindexWork(['alpha']);
    expect(est).toEqual({ total_chunks: 3, cache_hits: 0, retry_skips: 0, cold_chunks: 0 });
  });

  it('adds embedding rebuild cost to cold-preface cost for the LRA-window guard', async () => {
    // 1000 chunks × 8s = 8000s (~2h13m) would cross 06:00 UTC from a
    // 04:00 start.
    // With 990 chunks cached, only 10 are cold: 80s of preface work plus
    // 30s to rebuild embeddings for all 1000 chunks = 110s.
    await writeManifest('alpha', 'note', 1000);
    const cp = (await import('./contextual-preface.js')) as ContextualPrefaceModule;
    const cachedChunks = Array.from({ length: 990 }, (_unused, i) => ({
      chunk_index: i,
      chunk_hash: `h${i}`,
      preface: `ctx ${i}`,
    }));
    await writeSidecar(cp, 'alpha', 'note', cachedChunks);
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 4, 0, 0)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('completed');
    expect(result.estimated_seconds).toBe(110);
    expect(result.contextual_estimate).toEqual({
      total_chunks: 1000,
      cache_hits: 990,
      retry_skips: 0,
      cold_chunks: 10,
    });
  });

  it('prices embedding rebuilds when every contextual preface is cached', async () => {
    await writeManifest('alpha', 'note', 1000);
    const cp = (await import('./contextual-preface.js')) as ContextualPrefaceModule;
    const cachedChunks = Array.from({ length: 1000 }, (_unused, i) => ({
      chunk_index: i,
      chunk_hash: `h${i}`,
      preface: `ctx ${i}`,
    }));
    await writeSidecar(cp, 'alpha', 'note', cachedChunks);

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 5, 59, 45)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });

    expect(result.outcome).toBe('guard_blocked');
    expect(result.estimated_seconds).toBe(30);
    expect(result.contextual_estimate).toMatchObject({
      total_chunks: 1000,
      cache_hits: 1000,
      cold_chunks: 0,
    });
  });

  it('still guard-blocks when nothing is cached and the run would cross the window', async () => {
    await writeManifest('alpha', 'note', 1000);
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 4, 0, 0)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.outcome).toBe('guard_blocked');
    expect(result.contextual_estimate).toEqual({
      total_chunks: 1000,
      cache_hits: 0,
      retry_skips: 0,
      cold_chunks: 1000,
    });
  });

  it('forces the manager refresh while contextual prefaces are still cold', async () => {
    await writeManifest('alpha', 'note', 4);
    let refreshMode: { force: boolean } | null = null;

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async (args) => {
        refreshMode = args;
        return makeNeverRunSummary();
      },
    });

    expect(result.outcome).toBe('completed');
    expect(result.contextual_estimate).toMatchObject({ cold_chunks: 4 });
    expect(refreshMode).toEqual({ force: true });
  });

  it('uses the incremental manager refresh once contextual prefaces are cached', async () => {
    await writeManifest('alpha', 'note', 4);
    const cp = (await import('./contextual-preface.js')) as ContextualPrefaceModule;
    await writeSidecar(cp, 'alpha', 'note', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'h1', preface: 'ctx 1' },
      { chunk_index: 2, chunk_hash: 'h2', preface: 'ctx 2' },
      { chunk_index: 3, chunk_hash: 'h3', preface: 'ctx 3' },
    ]);
    let refreshMode: { force: boolean } | null = null;

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async (args) => {
        refreshMode = args;
        return makeNeverRunSummary();
      },
    });

    expect(result.outcome).toBe('completed');
    expect(result.contextual_estimate).toMatchObject({ cache_hits: 4, cold_chunks: 0 });
    expect(refreshMode).toEqual({ force: false });
  });

  it('keeps --kb validation while estimating and refreshing the global corpus', async () => {
    await writeManifest('alpha', 'warm', 2);
    await writeManifest('beta', 'cold', 3);
    const cp = (await import('./contextual-preface.js')) as ContextualPrefaceModule;
    await writeSidecar(cp, 'alpha', 'warm', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'h1', preface: 'ctx 1' },
    ]);
    let refreshMode: { force: boolean } | null = null;

    const result = await runner.runReindex({
      knowledgeBases: ['alpha'],
      force: true,
      runUpdateIndex: async (args) => {
        refreshMode = args;
        return makeNeverRunSummary();
      },
    });

    expect(result.kbs_attempted).toBe(2);
    expect(result.contextual_estimate).toEqual({
      total_chunks: 5,
      cache_hits: 2,
      retry_skips: 0,
      cold_chunks: 3,
    });
    expect(refreshMode).toEqual({ force: true });
  });
});

// ---------------------------------------------------------------------------
// .reindex.run.json + PID liveness
// ---------------------------------------------------------------------------

describe('.reindex.run.json + PID liveness', () => {
  it('holds the model write lock while updating the manager', async () => {
    const modelDir = path.join(tempDir, 'faiss', 'models', 'test-model');
    let lockedDuringUpdate = false;
    const manager = {
      modelDir,
      updateIndex: async () => {
        lockedDuringUpdate = await fsp
          .stat(path.join(modelDir, '.kb-write.lock'))
          .then(() => true)
          .catch(() => false);
      },
      getLastIndexUpdateSummary: () => makeNeverRunSummary(),
    } as unknown as import('./FaissIndexManager.js').FaissIndexManager;

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      manager,
    });

    expect(result.outcome).toBe('completed');
    expect(lockedDuringUpdate).toBe(true);
  });

  it('initializes the default manager under the model write lock', async () => {
    // Issue #1043 — the default (non-injected) path resolves the ACTIVE model
    // from active.txt, so register one in the temp FAISS dir. The manager the
    // runner builds for `ollama__nomic-embed-text` then has its prototype
    // initialize/updateIndex spied below.
    await registerActiveModel('ollama__nomic-embed-text', 'nomic-embed-text');
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    let lockedDuringInitialize = false;
    const initialize = jest.spyOn(FaissIndexManager.prototype, 'initialize')
      .mockImplementation(async function (this: { modelDir: string }) {
        lockedDuringInitialize = await fsp
          .stat(path.join(this.modelDir, '.kb-write.lock'))
          .then(() => true)
          .catch(() => false);
      });
    const updateIndex = jest.spyOn(FaissIndexManager.prototype, 'updateIndex')
      .mockImplementation(async () => undefined);
    const getLastIndexUpdateSummary = jest
      .spyOn(FaissIndexManager.prototype, 'getLastIndexUpdateSummary')
      .mockReturnValue(makeNeverRunSummary());

    try {
      const result = await runner.runReindex({
        knowledgeBases: [],
        force: true,
        resolveKbs: async () => ['alpha'],
      });

      expect(result.outcome).toBe('completed');
      expect(lockedDuringInitialize).toBe(true);
    } finally {
      initialize.mockRestore();
      updateIndex.mockRestore();
      getLastIndexUpdateSummary.mockRestore();
    }
  });

  // Issue #1043 — the default (non-injected) path must bind the ACTIVE model
  // from active.txt, with `--model` the sole explicit override, so a stale
  // OLLAMA_MODEL/EMBEDDING_PROVIDER env can no longer create an empty parallel
  // store (and trigger the Issue #90 shared-cache purge). These tests capture
  // the model_id the runner actually bound via a prototype updateIndex spy.
  describe('active-model resolution (issue #1043)', () => {
    async function runAndCaptureBoundModel(opts: {
      model?: string;
    }): Promise<{ outcome: string; boundModelId: string | undefined }> {
      const { FaissIndexManager } = await import('./FaissIndexManager.js');
      let boundModelId: string | undefined;
      const updateIndex = jest
        .spyOn(FaissIndexManager.prototype, 'updateIndex')
        .mockImplementation(async function (this: { modelId: string }) {
          boundModelId = this.modelId;
        });
      const initialize = jest
        .spyOn(FaissIndexManager.prototype, 'initialize')
        .mockImplementation(async () => undefined);
      const getLast = jest
        .spyOn(FaissIndexManager.prototype, 'getLastIndexUpdateSummary')
        .mockReturnValue(makeNeverRunSummary());
      try {
        const result = await runner.runReindex({
          knowledgeBases: [],
          force: true,
          resolveKbs: async () => ['alpha'],
          model: opts.model,
        });
        return { outcome: result.outcome, boundModelId };
      } finally {
        updateIndex.mockRestore();
        initialize.mockRestore();
        getLast.mockRestore();
      }
    }

    it('binds the active.txt model, ignoring a mismatched OLLAMA_MODEL env typo', async () => {
      // The playbook bug: EMBEDDING_PROVIDER/OLLAMA_MODEL env derive a DIFFERENT
      // id (`ollama__nomic-embed-text-latest`, an empty parallel store) than the
      // live active model named in active.txt (`ollama__nomic-embed-text`).
      setEnv('EMBEDDING_PROVIDER', 'ollama');
      setEnv('OLLAMA_MODEL', 'nomic-embed-text:latest');
      setEnv('KB_ACTIVE_MODEL', undefined);
      jest.resetModules();
      runner = (await import('./reindex-runner.js')) as RunnerModule;

      await registerActiveModel('ollama__nomic-embed-text', 'nomic-embed-text');
      // The parallel :latest store also exists but must NOT be chosen.
      await registerModel('ollama__nomic-embed-text-latest', 'nomic-embed-text:latest');

      const { outcome, boundModelId } = await runAndCaptureBoundModel({});
      expect(outcome).toBe('completed');
      expect(boundModelId).toBe('ollama__nomic-embed-text');
    });

    it('honors an explicit --model override, binding that registered model', async () => {
      setEnv('KB_ACTIVE_MODEL', undefined);
      jest.resetModules();
      runner = (await import('./reindex-runner.js')) as RunnerModule;

      await registerActiveModel('ollama__nomic-embed-text', 'nomic-embed-text');
      await registerModel('ollama__other-embed', 'other-embed');

      const { outcome, boundModelId } = await runAndCaptureBoundModel({
        model: 'ollama__other-embed',
      });
      expect(outcome).toBe('completed');
      expect(boundModelId).toBe('ollama__other-embed');
    });

    it('rejects an unregistered --model and writes no run-state file', async () => {
      setEnv('KB_ACTIVE_MODEL', undefined);
      jest.resetModules();
      runner = (await import('./reindex-runner.js')) as RunnerModule;
      await registerActiveModel('ollama__nomic-embed-text', 'nomic-embed-text');

      await expect(
        runner.runReindex({
          knowledgeBases: [],
          force: true,
          resolveKbs: async () => ['alpha'],
          model: 'ollama__not-registered',
        }),
      ).rejects.toMatchObject({ name: 'ActiveModelResolutionError' });
      // The resolution happens before any run-state is written, so none leaks.
      await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
    });
  });

  it('reports model lock contention as lock_held', async () => {
    const modelDir = path.join(tempDir, 'faiss', 'models', 'test-model');
    const lockPath = path.join(modelDir, '.kb-write.lock');
    await fsp.mkdir(modelDir, { recursive: true });
    const release = await properLockfile.lock(modelDir, { lockfilePath: lockPath });
    try {
      const result = await runner.runReindex({
        knowledgeBases: [],
        force: true,
        resolveKbs: async () => ['alpha'],
        manager: {
          modelDir,
          updateIndex: async () => undefined,
          getLastIndexUpdateSummary: () => makeNeverRunSummary(),
        } as unknown as import('./FaissIndexManager.js').FaissIndexManager,
      });

      expect(result.outcome).toBe('lock_held');
      expect(result.reason).toContain('Refresh lock is already held');
    } finally {
      await release();
    }
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('does not overwrite or delete a live peer run-state file on write-lock contention (#1351)', async () => {
    const modelDir = path.join(tempDir, 'faiss', 'models', 'test-model');
    const lockPath = path.join(modelDir, '.kb-write.lock');
    await fsp.mkdir(modelDir, { recursive: true });
    const release = await properLockfile.lock(modelDir, { lockfilePath: lockPath });
    const peerState = {
      schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
      pid: process.pid,
      started_at: '2026-05-15T01:02:03.456Z',
      kbs_in_scope: ['peer-kb'],
      hostname: os.hostname(),
    };
    let injectedPeerFile = false;
    try {
      const result = await runner.runReindex({
        knowledgeBases: [],
        force: true,
        resolveKbs: async () => ['alpha'],
        manager: {
          get modelDir() {
            if (!injectedPeerFile) {
              injectedPeerFile = true;
              // Simulate a peer writing `.reindex.run.json` right after the
              // pre-lock check while still holding `.kb-write.lock`.
              fs.mkdirSync(path.dirname(runner.runStateFilePath()), { recursive: true });
              fs.writeFileSync(runner.runStateFilePath(), JSON.stringify(peerState, null, 2));
            }
            return modelDir;
          },
          updateIndex: async () => undefined,
          getLastIndexUpdateSummary: () => makeNeverRunSummary(),
        } as unknown as import('./FaissIndexManager.js').FaissIndexManager,
      });

      expect(result.outcome).toBe('lock_held');
      const survivingRaw = await fsp.readFile(runner.runStateFilePath(), 'utf-8');
      expect(JSON.parse(survivingRaw)).toEqual(peerState);
    } finally {
      await release();
    }
  });

  it('does not delete a peer run-state file whose pid/started_at differs on cleanup (#1351)', async () => {
    const peerState = {
      schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
      pid: process.pid,
      started_at: '2026-05-15T09:00:00.000Z',
      kbs_in_scope: ['other-kb'],
      hostname: os.hostname(),
    };
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        await fsp.writeFile(runner.runStateFilePath(), JSON.stringify(peerState, null, 2));
        return makeNeverRunSummary();
      },
    });
    expect(result.outcome).toBe('completed');
    const surviving = JSON.parse(await fsp.readFile(runner.runStateFilePath(), 'utf-8'));
    expect(surviving).toEqual(peerState);
  });

  it('reclaimRunState does not unlink a live peer run-state that replaced a stale file mid-check (#1351)', async () => {
    const staleState = {
      schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
      pid: 4_294_967_295,
      started_at: '2020-01-01T00:00:00.000Z',
      kbs_in_scope: ['stale-kb'],
      hostname: os.hostname(),
    };
    const livePeerState = {
      schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
      pid: process.pid,
      started_at: new Date().toISOString(),
      kbs_in_scope: ['live-peer-kb'],
      hostname: os.hostname(),
    };
    await fsp.mkdir(path.dirname(runner.runStateFilePath()), { recursive: true });
    await fsp.writeFile(runner.runStateFilePath(), JSON.stringify(staleState, null, 2));

    // Intercept the first readFile (inside checkReindexRunState) so right after
    // reading the stale state, a racing peer reclaims it and writes its own live
    // run-state file before reclaimRunState's ownership-checked delete runs.
    const realReadFile = fsp.readFile.bind(fsp);
    let swapped = false;
    const readSpy = jest.spyOn(fsp, 'readFile').mockImplementation(((
      filePath: Parameters<typeof fsp.readFile>[0],
      options?: Parameters<typeof fsp.readFile>[1],
    ) => {
      const promise = realReadFile(filePath, options);
      if (!swapped && filePath === runner.runStateFilePath()) {
        swapped = true;
        return promise.then(async (content) => {
          await fsp.writeFile(runner.runStateFilePath(), JSON.stringify(livePeerState, null, 2));
          return content;
        });
      }
      return promise;
    }) as typeof fsp.readFile);

    try {
      const check = await runner.checkReindexRunState();
      expect(check.alive).toBe(true);
      expect(check.state).toEqual(livePeerState);
    } finally {
      readSpy.mockRestore();
    }

    const surviving = JSON.parse(await fsp.readFile(runner.runStateFilePath(), 'utf-8'));
    expect(surviving).toEqual(livePeerState);
  });

  it('serializes concurrent reindexes across different models via the global run-state lock (#1568)', async () => {
    const modelDirA = path.join(tempDir, 'faiss', 'models', 'model-a');
    const modelDirB = path.join(tempDir, 'faiss', 'models', 'model-b');
    const entered: string[] = [];
    let releaseA!: () => void;
    let aEntered!: () => void;
    const aEnteredPromise = new Promise<void>((resolve) => { aEntered = resolve; });
    const aGate = new Promise<void>((resolve) => { releaseA = resolve; });

    const runA = runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      manager: {
        modelDir: modelDirA,
        updateIndex: async () => {
          entered.push('model-a');
          aEntered();
          await aGate;
        },
        getLastIndexUpdateSummary: () => makeNeverRunSummary(),
      } as unknown as import('./FaissIndexManager.js').FaissIndexManager,
    });

    await aEnteredPromise;
    const runB = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      manager: {
        modelDir: modelDirB,
        updateIndex: async () => {
          entered.push('model-b');
        },
        getLastIndexUpdateSummary: () => makeNeverRunSummary(),
      } as unknown as import('./FaissIndexManager.js').FaissIndexManager,
    });

    expect(runB.outcome).toBe('lock_held');
    expect(entered).toEqual(['model-a']);
    // model-a's run-state file must still be present with a unique run_id.
    const midRunState = JSON.parse(await fsp.readFile(runner.runStateFilePath(), 'utf-8')) as {
      run_id?: string;
    };
    expect(typeof midRunState.run_id).toBe('string');
    expect(midRunState.run_id).not.toBe('');

    releaseA();
    const resA = await runA;
    expect(resA.outcome).toBe('completed');
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('prevents two racing runUpdateIndex calls from both claiming .reindex.run.json (#1568)', async () => {
    const entered: string[] = [];
    let releaseGate!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => { firstEntered = resolve; });
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });

    const first = runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        entered.push('first');
        firstEntered();
        await gate;
        return makeNeverRunSummary();
      },
    });
    const second = runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        entered.push('second');
        firstEntered();
        await gate;
        return makeNeverRunSummary();
      },
    });

    await firstEnteredPromise;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loser = await Promise.race([
      first,
      second,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5_000);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    releaseGate();
    const results = await Promise.all([first, second]);

    expect(loser).not.toBeNull();
    expect(entered).toHaveLength(1);
    expect(results.map((r) => r.outcome).sort()).toEqual(['completed', 'lock_held']);
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('does not delete a peer run-state file with matching pid/started_at but different run_id (#1568)', async () => {
    let rewrittenPeer: Record<string, unknown> | undefined;
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        const current = JSON.parse(
          await fsp.readFile(runner.runStateFilePath(), 'utf-8'),
        ) as Record<string, unknown>;
        rewrittenPeer = { ...current, run_id: 'different-run-id' };
        await fsp.writeFile(
          runner.runStateFilePath(),
          JSON.stringify(rewrittenPeer, null, 2),
          'utf-8',
        );
        return makeNeverRunSummary();
      },
    });
    expect(result.outcome).toBe('completed');
    const surviving = JSON.parse(await fsp.readFile(runner.runStateFilePath(), 'utf-8'));
    expect(surviving).toEqual(rewrittenPeer);
  });

  it('writes the run-state file during a run and removes it on success', async () => {
    let stateAtMidRun: unknown = null;
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 0, 0, 0)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        // The runner has already written the run-state file at this
        // point. Capture it before letting updateIndex "finish".
        stateAtMidRun = await fsp.readFile(runner.runStateFilePath(), 'utf-8');
        return makeNeverRunSummary();
      },
    });
    expect(result.outcome).toBe('completed');
    expect(stateAtMidRun).toBeTruthy();
    const parsed = JSON.parse(stateAtMidRun as string);
    expect(parsed.schema_version).toBe(runner.REINDEX_RUN_SCHEMA_VERSION);
    expect(parsed.pid).toBe(process.pid);

    // File is gone after success.
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('removes the run-state file when updateIndex throws', async () => {
    await expect(
      runner.runReindex({
        knowledgeBases: [],
        force: false,
        now: new Date(Date.UTC(2026, 4, 15, 0, 0, 0)),
        resolveKbs: async () => ['alpha'],
        runUpdateIndex: async () => {
          throw new Error('synthetic boom');
        },
      }),
    ).resolves.toMatchObject({ outcome: 'failed' });
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('preserves the update summary when run-state lock fails during cleanup (#1581)', async () => {
    let releaseDuringCleanup: (() => Promise<void>) | undefined;
    const summary = makeNeverRunSummary();
    summary.files_changed = 7;

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        const targetPath = path.join(tempDir, 'faiss', '.reindex.run.lock.target');
        const lockfilePath = path.join(tempDir, 'faiss', '.reindex.run.lock');
        await fsp.mkdir(targetPath, { recursive: true });
        releaseDuringCleanup = await properLockfile.lock(targetPath, {
          lockfilePath,
          stale: 60_000,
        });
        return summary;
      },
    });

    try {
      expect(result.outcome).toBe('completed');
      expect(result.summary?.files_changed).toBe(7);
      // Cleanup skipped safely, leaving .reindex.run.json for zombie reclaim.
      await expect(fsp.access(runner.runStateFilePath())).resolves.toBeUndefined();
    } finally {
      await releaseDuringCleanup?.();
    }
  });

  it('preserves the original update exception when run-state lock fails during cleanup (#1581)', async () => {
    let releaseDuringCleanup: (() => Promise<void>) | undefined;

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        const targetPath = path.join(tempDir, 'faiss', '.reindex.run.lock.target');
        const lockfilePath = path.join(tempDir, 'faiss', '.reindex.run.lock');
        await fsp.mkdir(targetPath, { recursive: true });
        releaseDuringCleanup = await properLockfile.lock(targetPath, {
          lockfilePath,
          stale: 60_000,
        });
        throw new Error('original update failure');
      },
    });

    try {
      expect(result.outcome).toBe('failed');
      expect(result.reason).toBe('original update failure');
      await expect(fsp.access(runner.runStateFilePath())).resolves.toBeUndefined();
    } finally {
      await releaseDuringCleanup?.();
    }
  });

  it('refuses to start when a peer reindex is alive', async () => {
    // Write a run-state file naming THIS process's PID (always alive).
    await fsp.mkdir(path.dirname(runner.runStateFilePath()), { recursive: true });
    await fsp.writeFile(
      runner.runStateFilePath(),
      JSON.stringify({
        schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
        pid: process.pid,
        started_at: new Date().toISOString(),
        kbs_in_scope: ['alpha'],
      }),
    );
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: false,
      now: new Date(Date.UTC(2026, 4, 15, 0, 0, 0)),
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    // The runner returns a `lock_held` result (not a throw) so the CLI
    // can map it to exit code 4 without unwrapping an exception.
    expect(result.outcome).toBe('lock_held');
    expect(result.reason).toMatch(/in progress/);
  });

  it('cleans up a zombie state file (dead PID) and proceeds', async () => {
    // Write a run-state file naming a definitely-dead PID. PID 1 is
    // alive on most systems; we use a high number unlikely to exist.
    // Worst case the test is brittle on systems where the chosen PID
    // happens to exist — choose Number.MAX_SAFE_INTEGER to make that
    // effectively impossible.
    const zombiePid = 4_294_967_295; // 2^32 - 1; far above any real PID
    await fsp.mkdir(path.dirname(runner.runStateFilePath()), { recursive: true });
    await fsp.writeFile(
      runner.runStateFilePath(),
      JSON.stringify({
        schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
        pid: zombiePid,
        started_at: '2020-01-01T00:00:00.000Z',
        kbs_in_scope: ['alpha'],
      }),
    );

    expect(runner.isPidAlive(zombiePid)).toBe(false);

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(false);
    // File should have been deleted by the zombie cleanup.
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  // --- Issue #906: guard against PID recycling + cross-host confusion ---

  async function writeRunStateFile(fields: {
    pid: number;
    started_at: string;
    hostname?: string;
    kbs_in_scope?: string[];
  }): Promise<void> {
    await fsp.mkdir(path.dirname(runner.runStateFilePath()), { recursive: true });
    await fsp.writeFile(
      runner.runStateFilePath(),
      JSON.stringify({
        schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
        pid: fields.pid,
        started_at: fields.started_at,
        kbs_in_scope: fields.kbs_in_scope ?? ['alpha'],
        ...(fields.hostname === undefined ? {} : { hostname: fields.hostname }),
      }),
    );
  }

  it('#906 reclaims a recycled-PID false-alive run-state (live PID but aged out)', async () => {
    // process.pid is alive, mirroring an OS-recycled PID that liveness would
    // wrongly report as the reindex still running. The age bound overrides it.
    const agedOut = new Date(Date.now() - runner.REINDEX_RUN_STALE_MS - 60_000).toISOString();
    await writeRunStateFile({ pid: process.pid, started_at: agedOut, hostname: os.hostname() });
    expect(runner.isPidAlive(process.pid)).toBe(true);

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(false);
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('#906 reclaims a foreign-host run-state that cannot be liveness-checked', async () => {
    // Recent timestamp so the age bound does not fire; a live local PID so the
    // reclaim is driven purely by the host mismatch, not liveness.
    await writeRunStateFile({
      pid: process.pid,
      started_at: new Date().toISOString(),
      hostname: `${os.hostname()}-some-other-host`,
    });

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(false);
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('#906 reclaims an aged-out run-state at the max-reindex-age boundary', async () => {
    // Just past the bound → reclaimed, even with a live same-host PID.
    const justOver = new Date(Date.now() - runner.REINDEX_RUN_STALE_MS - 1_000).toISOString();
    await writeRunStateFile({ pid: process.pid, started_at: justOver, hostname: os.hostname() });

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(false);
    await expect(fsp.access(runner.runStateFilePath())).rejects.toThrow();
  });

  it('#906 keeps a live, same-host, recent run-state blocking', async () => {
    // Well inside the age bound, local host, live PID → still counts as active.
    const recent = new Date(Date.now() - 5_000).toISOString();
    await writeRunStateFile({ pid: process.pid, started_at: recent, hostname: os.hostname() });

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(true);
    expect(check.state?.pid).toBe(process.pid);
    // The blocking state file must survive the check.
    await expect(fsp.access(runner.runStateFilePath())).resolves.toBeUndefined();
  });

  it('#906 tolerates a legacy run-state with no hostname (age + PID fallback)', async () => {
    // A recent legacy v1 file (no hostname) with a live PID still blocks —
    // the cross-host check is skipped when the field is absent.
    const recent = new Date(Date.now() - 5_000).toISOString();
    await writeRunStateFile({ pid: process.pid, started_at: recent });

    const check = await runner.checkReindexRunState();
    expect(check.alive).toBe(true);
    expect(check.state?.hostname).toBeUndefined();
  });

  it('#906 records the local hostname when it writes the run-state', async () => {
    // Capture the run-state while updateIndex is executing (the runner deletes
    // it on completion), and assert the hostname was persisted.
    let capturedHostname: string | undefined;
    await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        const raw = await fsp.readFile(runner.runStateFilePath(), 'utf-8');
        capturedHostname = (JSON.parse(raw) as { hostname?: string }).hostname;
        return makeNeverRunSummary();
      },
    });
    expect(capturedHostname).toBe(os.hostname());
  });

  // --- Issue #992: isRunStateActiveSync pure-function parity with #906 ---

  describe('isRunStateActiveSync', () => {
    const localHost = os.hostname();

    function makeState(fields: {
      pid: number;
      started_at: string;
      hostname?: string;
    }): { schema_version: typeof import('./reindex-runner.js')['REINDEX_RUN_SCHEMA_VERSION']; pid: number; started_at: string; kbs_in_scope: string[]; hostname?: string } {
      return {
        schema_version: runner.REINDEX_RUN_SCHEMA_VERSION,
        pid: fields.pid,
        started_at: fields.started_at,
        kbs_in_scope: ['alpha'],
        ...(fields.hostname === undefined ? {} : { hostname: fields.hostname }),
      };
    }

    it('returns false for an aged-out run-state even with a live same-host PID', () => {
      const now = new Date();
      const agedOut = new Date(now.getTime() - runner.REINDEX_RUN_STALE_MS - 60_000).toISOString();
      const state = makeState({ pid: process.pid, started_at: agedOut, hostname: localHost });
      expect(runner.isRunStateActiveSync(state, now, localHost)).toBe(false);
    });

    it('returns false for a foreign-host run-state even with a live, recent PID', () => {
      const now = new Date();
      const state = makeState({
        pid: process.pid,
        started_at: now.toISOString(),
        hostname: `${localHost}-some-other-host`,
      });
      expect(runner.isRunStateActiveSync(state, now, localHost)).toBe(false);
    });

    it('returns false just over the REINDEX_RUN_STALE_MS boundary', () => {
      const now = new Date();
      const justOver = new Date(now.getTime() - runner.REINDEX_RUN_STALE_MS - 1_000).toISOString();
      const state = makeState({ pid: process.pid, started_at: justOver, hostname: localHost });
      expect(runner.isRunStateActiveSync(state, now, localHost)).toBe(false);
    });

    it('returns true for a recent, same-host, live-PID run-state', () => {
      const now = new Date();
      const recent = new Date(now.getTime() - 5_000).toISOString();
      const state = makeState({ pid: process.pid, started_at: recent, hostname: localHost });
      expect(runner.isRunStateActiveSync(state, now, localHost)).toBe(true);
    });

    it('returns true for a legacy no-hostname run-state that is recent and live', () => {
      const now = new Date();
      const recent = new Date(now.getTime() - 5_000).toISOString();
      const state = makeState({ pid: process.pid, started_at: recent });
      expect(runner.isRunStateActiveSync(state, now, localHost)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------

describe('result reporting', () => {
  it('reports completed when updateIndex returns success', async () => {
    const summary = makeNeverRunSummary();
    summary.files_changed = 12;
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha', 'beta'],
      runUpdateIndex: async () => summary,
    });
    expect(result.outcome).toBe('completed');
    expect(result.kbs_attempted).toBe(2);
    expect(result.summary?.files_changed).toBe(12);
  });

  it('reports partial when updateIndex returns partial', async () => {
    const summary = makeNeverRunSummary();
    summary.status = 'partial';
    summary.failure_count = 3;
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => summary,
    });
    expect(result.outcome).toBe('partial');
    expect(result.reason).not.toBeNull();
  });

  it('reports failed when updateIndex throws', async () => {
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => {
        throw new Error('embedding provider unreachable');
      },
    });
    expect(result.outcome).toBe('failed');
    expect(result.reason).toMatch(/embedding provider unreachable/);
  });
});

// ---------------------------------------------------------------------------
// #409 — post-run contextual-preface diagnostics on ReindexResult.
// ---------------------------------------------------------------------------

describe('contextual-preface summary (#409)', () => {
  async function writeSidecar(
    kb: string,
    fileName: string,
    chunks: Array<Record<string, unknown>>,
  ): Promise<void> {
    const dir = path.join(tempDir, 'faiss', '.contextual-prefaces', kb);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      path.join(dir, fileName),
      JSON.stringify({ schema_version: 'contextual-preface.sidecar.v1', model: 'mock-llm', chunks }),
      'utf-8',
    );
  }

  it('leaves result.contextual null when KB_CONTEXTUAL_RETRIEVAL is off', async () => {
    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });
    expect(result.contextual).toBeNull();
  });

  it('aggregates sidecar cache / failure counters across in-scope KBs when enabled', async () => {
    setEnv('KB_CONTEXTUAL_RETRIEVAL', 'on');
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await writeSidecar('alpha', 'a.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'h1', preface: null, error_code: 'llm_unreachable', next_retry_after: future },
    ]);
    await writeSidecar('beta', 'b.json', [
      { chunk_index: 0, chunk_hash: 'h2', preface: 'ctx 2' },
      { chunk_index: 1, chunk_hash: 'h3', preface: 'ctx 3' },
      { chunk_index: 2, chunk_hash: 'h4', preface: null, error_code: 'llm_malformed', next_retry_after: past },
    ]);

    const result = await runner.runReindex({
      knowledgeBases: [],
      force: true,
      resolveKbs: async () => ['alpha', 'beta'],
      runUpdateIndex: async () => makeNeverRunSummary(),
    });

    expect(result.outcome).toBe('completed');
    expect(result.contextual).toEqual({
      kbs: 2,
      covered_chunks: 3,
      null_preface_chunks: 2,
      // Only alpha's future-dated failure is still inside its backoff.
      retry_pending_chunks: 1,
      failures_by_error_code: { llm_unreachable: 1, llm_malformed: 1 },
    });
  });

  it('summarizeContextualOutcome returns null when contextual retrieval is disabled', async () => {
    await expect(runner.summarizeContextualOutcome(['alpha'])).resolves.toBeNull();
  });
});
