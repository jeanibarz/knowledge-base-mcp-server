import { describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Issue #157 — direct tests for the computeKbStats data layer extracted out
// of KnowledgeBaseServer.handleKbStats (#54). The integration tests in
// KnowledgeBaseServer.test.ts cover the MCP wire wrapping; these cover the
// pure data contract that a future `kb stats` CLI will consume.

interface FakeManager {
  embeddingProvider: string;
  modelName: string;
  modelId: string;
  getStats(): {
    totalChunks: number;
    chunkCountsByKb: Record<string, number>;
    contextualChunkCountsByKb?: Record<string, number>;
    dim: number | null;
    indexType: 'flat' | 'sq8';
  };
  getLastIndexUpdateSummary(): unknown;
}

function makeManager(opts: {
  provider?: string;
  modelName?: string;
  modelId?: string;
  chunkCountsByKb?: Record<string, number>;
  contextualChunkCountsByKb?: Record<string, number>;
  dim?: number | null;
  indexType?: 'flat' | 'sq8';
  lastIndexUpdateSummary?: unknown;
}): FakeManager {
  const modelId = opts.modelId ?? 'huggingface__BAAI-bge-small-en-v1.5';
  return {
    embeddingProvider: opts.provider ?? 'huggingface',
    modelName: opts.modelName ?? 'BAAI/bge-small-en-v1.5',
    modelId,
    getStats: () => ({
      totalChunks: Object.values(opts.chunkCountsByKb ?? {}).reduce((s, n) => s + n, 0),
      chunkCountsByKb: opts.chunkCountsByKb ?? {},
      ...(opts.contextualChunkCountsByKb !== undefined
        ? { contextualChunkCountsByKb: opts.contextualChunkCountsByKb }
        : {}),
      dim: opts.dim ?? null,
      indexType: opts.indexType ?? 'flat',
    }),
    getLastIndexUpdateSummary: () => opts.lastIndexUpdateSummary ?? ({
      status: 'never_run',
      scope: null,
      model_id: modelId,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 0,
      files_changed: 0,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 0,
      chunks_added: 0,
      index_mutated: false,
      saved: false,
      sidecars_written: false,
      failure_count: 0,
      failures: [],
    }),
  };
}

function successfulSummary(modelId = 'huggingface__BAAI-bge-small-en-v1.5') {
  return {
    status: 'success',
    scope: 'global',
    model_id: modelId,
    started_at: '2026-05-12T10:00:00.000Z',
    finished_at: '2026-05-12T10:00:05.000Z',
    duration_ms: 5000,
    files_scanned: 3,
    files_changed: 2,
    files_unchanged: 1,
    files_skipped: 0,
    chunks_attempted: 4,
    chunks_added: 4,
    index_mutated: true,
    saved: true,
    sidecars_written: true,
    failure_count: 0,
    failures: [],
  };
}

async function freshKbStats(env: Record<string, string>): Promise<typeof import('./kb-stats.js')> {
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  jest.resetModules();
  return import('./kb-stats.js');
}

describe('computeKbStats', () => {
  const originalEnv = {
    KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
    FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
    KB_FLAT_SEARCH_P95_ADVISORY_MS: process.env.KB_FLAT_SEARCH_P95_ADVISORY_MS,
    INGEST_EXCLUDE_PATHS: process.env.INGEST_EXCLUDE_PATHS,
    INGEST_EXTRA_EXTENSIONS: process.env.INGEST_EXTRA_EXTENSIONS,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(originalEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('returns one row per registered KB with file_count, total_bytes_indexed, chunk_count', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'one.md'), 'hello world'); // 11 bytes
    await fsp.writeFile(path.join(tempDir, 'alpha', 'two.md'), '12345');       // 5
    await fsp.writeFile(path.join(tempDir, 'beta', 'long.md'), 'x'.repeat(100));

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });

    const manager = makeManager({
      chunkCountsByKb: { alpha: 4, beta: 3 },
      dim: 384,
    });

    const startedAt = Date.now() - 5;
    const payload = await computeKbStats(manager as any, {
      serverVersion: '9.9.9',
      startedAt,
    });

    expect(Object.keys(payload.knowledge_bases).sort()).toEqual(['alpha', 'beta']);
    // RFC 017 added the additive `contextual_preface` field; use
    // toMatchObject so the assertion remains agnostic to the new block
    // (which is verified separately in its own test).
    expect(payload.knowledge_bases.alpha).toMatchObject({
      file_count: 2,
      chunk_count: 4,
      total_bytes_indexed: 16,
      last_updated_at: null,
    });
    expect(payload.knowledge_bases.beta).toMatchObject({
      file_count: 1,
      chunk_count: 3,
      total_bytes_indexed: 100,
    });
    expect(payload.quarantined).toEqual({ alpha: 0, beta: 0 });
    expect(payload.embedding).toEqual({
      provider: 'huggingface',
      model: 'BAAI/bge-small-en-v1.5',
      dim: 384,
      index_type: 'flat',
      index_factory: 'Flat',
    });
    expect(payload.index_path).toBe(path.join(tempDir, '.faiss'));
    expect(payload.last_index_update).toMatchObject({
      status: 'never_run',
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
    });
    expect(payload.server.version).toBe('9.9.9');
    expect(payload.server.commit).toBe('unknown');
    expect(payload.server.uptime_ms).toBeGreaterThanOrEqual(0);

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('carries the supplied server commit in the stats payload', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-build-info-'));
    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });

    const payload = await computeKbStats(makeManager({}) as any, {
      serverVersion: '9.9.9',
      serverCommit: 'abc123def456',
      startedAt: Date.now(),
    });

    expect(payload.server).toMatchObject({
      version: '9.9.9',
      commit: 'abc123def456',
    });

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('surfaces a contextual_preface failure breakdown derived from sidecars (#409)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-contextual-'));
    const faissPath = path.join(tempDir, '.faiss');
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'body');
    await fsp.writeFile(path.join(tempDir, 'beta', 'doc.md'), 'body');

    const sidecarDir = path.join(faissPath, '.contextual-prefaces', 'alpha');
    await fsp.mkdir(sidecarDir, { recursive: true });
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await fsp.writeFile(
      path.join(sidecarDir, 'doc.json'),
      JSON.stringify({
        schema_version: 'contextual-preface.sidecar.v1',
        model: 'mock-llm',
        chunks: [
          { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' },
          { chunk_index: 1, chunk_hash: 'h1', preface: 'ctx 1' },
          { chunk_index: 2, chunk_hash: 'h2', preface: null, error_code: 'llm_unreachable', next_retry_after: future },
        ],
      }),
    );

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: faissPath,
    });
    const manager = makeManager({ chunkCountsByKb: { alpha: 3, beta: 2 } });
    const payload = await computeKbStats(manager as any, {
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });

    const alpha = payload.knowledge_bases.alpha.contextual_preface;
    expect(alpha?.covered_chunks).toBe(2);
    expect(alpha?.null_preface_chunks).toBe(1);
    expect(alpha?.indexed_covered_chunks).toBe(0);
    expect(alpha?.indexed_coverage_pct).toBe(0);
    // Sidecars exist on disk while the active docstore has 0 prefaces.
    expect(alpha?.reindex_state).toBe('stale');
    expect(alpha?.model).toBe('mock-llm');
    expect(alpha?.failures).toEqual({
      retry_pending: 1,
      by_error_code: { llm_unreachable: 1 },
    });

    // A KB with no sidecars still carries a zeroed `failures` block.
    const beta = payload.knowledge_bases.beta.contextual_preface;
    expect(beta?.reindex_state).toBe('never');
    expect(beta?.indexed_covered_chunks).toBe(0);
    expect(beta?.indexed_coverage_pct).toBe(0);
    expect(beta?.failures).toEqual({ retry_pending: 0, by_error_code: {} });

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('distinguishes partial and completed contextual_preface states from docstore counts', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-indexed-ctx-'));
    const faissPath = path.join(tempDir, '.faiss');
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'body');
    await fsp.writeFile(path.join(tempDir, 'beta', 'doc.md'), 'body');

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: faissPath,
    });
    const manager = makeManager({
      chunkCountsByKb: { alpha: 3, beta: 2 },
      contextualChunkCountsByKb: { alpha: 1, beta: 2 },
    });
    const payload = await computeKbStats(manager as any, {
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });

    expect(payload.knowledge_bases.alpha.contextual_preface).toMatchObject({
      reindex_state: 'partial',
      indexed_covered_chunks: 1,
      indexed_coverage_pct: 33.3,
    });
    expect(payload.knowledge_bases.beta.contextual_preface).toMatchObject({
      reindex_state: 'completed',
      indexed_covered_chunks: 2,
      indexed_coverage_pct: 100,
    });

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('marks zero-chunk KBs with sidecar prefaces stale and failure-only sidecars partial', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-ctx-edges-'));
    const faissPath = path.join(tempDir, '.faiss');
    await fsp.mkdir(path.join(tempDir, 'orphan'));
    await fsp.mkdir(path.join(tempDir, 'failed'));
    await fsp.writeFile(path.join(tempDir, 'orphan', 'doc.md'), 'body');
    await fsp.writeFile(path.join(tempDir, 'failed', 'doc.md'), 'body');

    await fsp.mkdir(path.join(faissPath, '.contextual-prefaces', 'orphan'), { recursive: true });
    await fsp.writeFile(
      path.join(faissPath, '.contextual-prefaces', 'orphan', 'doc.json'),
      JSON.stringify({
        schema_version: 'contextual-preface.sidecar.v1',
        model: 'mock-llm',
        chunks: [{ chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' }],
      }),
    );
    await fsp.mkdir(path.join(faissPath, '.contextual-prefaces', 'failed'), { recursive: true });
    await fsp.writeFile(
      path.join(faissPath, '.contextual-prefaces', 'failed', 'doc.json'),
      JSON.stringify({
        schema_version: 'contextual-preface.sidecar.v1',
        model: 'mock-llm',
        chunks: [{ chunk_index: 0, chunk_hash: 'h0', preface: null, error_code: 'llm_unreachable' }],
      }),
    );

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: faissPath,
    });
    const manager = makeManager({ chunkCountsByKb: { orphan: 0, failed: 1 } });
    const payload = await computeKbStats(manager as any, {
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });

    expect(payload.knowledge_bases.orphan.contextual_preface?.reindex_state).toBe('stale');
    expect(payload.knowledge_bases.failed.contextual_preface?.reindex_state).toBe('partial');

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('scopes to a single KB when knowledgeBaseName is set', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-scope-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'aaa');
    await fsp.writeFile(path.join(tempDir, 'beta', 'b.md'), 'bbbb');

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });

    const manager = makeManager({
      chunkCountsByKb: { alpha: 5, beta: 4 },
      dim: 768,
    });

    const payload = await computeKbStats(manager as any, {
      knowledgeBaseName: 'alpha',
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });

    expect(Object.keys(payload.knowledge_bases)).toEqual(['alpha']);
    expect(payload.knowledge_bases.alpha.chunk_count).toBe(5);
    expect(payload.embedding.dim).toBe(768);

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("throws KBError('KB_NOT_FOUND') when knowledgeBaseName is unregistered (handler maps to wire shape)", async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-missing-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });
    const { KBError } = await import('./errors.js');

    const manager = makeManager({});
    await expect(
      computeKbStats(manager as any, {
        knowledgeBaseName: 'doesnotexist',
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      }),
    ).rejects.toMatchObject({
      // Throws the typed error rather than wrapping in MCP shape — the
      // handler is responsible for transport conversion (#157 boundary).
      code: 'KB_NOT_FOUND',
    });
    // Sanity: the thrown error is a real KBError instance, not a plain Error.
    await expect(
      computeKbStats(manager as any, {
        knowledgeBaseName: 'doesnotexist',
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      }),
    ).rejects.toBeInstanceOf(KBError);

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('derives last_updated_at from the most recent mtime under <kb>/.index/', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-mtime-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const sidecarDir = path.join(tempDir, 'alpha', '.index');
    await fsp.mkdir(sidecarDir, { recursive: true });
    const sidecar = path.join(sidecarDir, 'a.md');
    await fsp.writeFile(sidecar, 'hash');
    const fixedMs = 1_700_000_000_000;
    await fsp.utimes(sidecar, fixedMs / 1000, fixedMs / 1000);

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });

    const manager = makeManager({});
    const payload = await computeKbStats(manager as any, {
      knowledgeBaseName: 'alpha',
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });
    expect(payload.knowledge_bases.alpha.last_updated_at).toBe(new Date(fixedMs).toISOString());

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('uses a persisted update summary when the fresh manager summary is never_run', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-persisted-summary-'));
    try {
      const kbRoot = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(kbRoot, 'alpha'), { recursive: true });
      await fsp.writeFile(path.join(kbRoot, 'alpha', 'a.md'), 'alpha');
      await fsp.mkdir(path.join(faissDir, 'models', modelId), { recursive: true });
      await fsp.writeFile(
        path.join(faissDir, 'models', modelId, 'last-index-update.json'),
        JSON.stringify({
          schema_version: 'kb.last-index-update.v1',
          summary: successfulSummary(modelId),
        }),
      );

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: kbRoot,
        FAISS_INDEX_PATH: faissDir,
      });

      const payload = await computeKbStats(makeManager({ modelId }) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      });

      expect(payload.last_index_update).toMatchObject({
        status: 'success',
        scope: 'global',
        model_id: modelId,
        duration_ms: 5000,
        files_changed: 2,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('falls back to the fresh manager summary when the persisted summary is missing or malformed', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-persisted-summary-fallback-'));
    try {
      const kbRoot = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(kbRoot, 'alpha'), { recursive: true });
      await fsp.writeFile(path.join(kbRoot, 'alpha', 'a.md'), 'alpha');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: kbRoot,
        FAISS_INDEX_PATH: faissDir,
      });

      const missing = await computeKbStats(makeManager({ modelId }) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      });
      expect(missing.last_index_update).toMatchObject({
        status: 'never_run',
        model_id: modelId,
      });

      await fsp.mkdir(path.join(faissDir, 'models', modelId), { recursive: true });
      await fsp.writeFile(
        path.join(faissDir, 'models', modelId, 'last-index-update.json'),
        '{not-json',
      );

      const malformed = await computeKbStats(makeManager({ modelId }) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      });
      expect(malformed.last_index_update).toMatchObject({
        status: 'never_run',
        model_id: modelId,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('returns an empty provider_calls map by default and a populated one after telemetry is recorded (issue #210)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-metrics-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });
      const { ProviderCallMetrics } = await import('./metrics-recording.js');
      const metrics = new ProviderCallMetrics({ now: () => 1_700_000_000_000 });

      const empty = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        metrics,
      });
      expect(empty.provider_calls).toEqual({});

      metrics.record('huggingface__bge-small', { latencyMs: 5, ok: true });
      metrics.record('huggingface__bge-small', { latencyMs: 50, ok: false });
      metrics.record('huggingface__bge-small', { latencyMs: 250, ok: true, tokensIn: 12 });

      const populated = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        metrics,
      });
      const row = populated.provider_calls['huggingface__bge-small'];
      expect(row.count).toBe(3);
      expect(row.errors).toBe(1);
      expect(row.tokens_in).toBe(12);
      expect(row.latency_ms.p95).toBeGreaterThanOrEqual(row.latency_ms.p50);
      expect(row.since_started_at).toBe(new Date(1_700_000_000_000).toISOString());
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('surfaces bounded chat-completion telemetry in the stats payload (issue #831)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-llm-metrics-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });
      const { LlmCallMetrics } = await import('./metrics-recording.js');
      const llmMetrics = new LlmCallMetrics({ now: () => 1_700_000_000_000 });

      const empty = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        llmMetrics,
      });
      expect(empty.llm_calls).toEqual({});

      llmMetrics.record('ask', {
        latencyMs: 12,
        ok: true,
        promptTokens: 20,
        completionTokens: 7,
      });
      llmMetrics.record('gate', { latencyMs: 5, ok: false });

      const populated = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        llmMetrics,
      });
      expect(populated.llm_calls?.ask).toMatchObject({
        count: 1,
        errors: 0,
        prompt_tokens: 20,
        completion_tokens: 7,
        latency_ms: { count: 1, sum_ms: 12 },
      });
      expect(populated.llm_calls?.gate).toMatchObject({ count: 1, errors: 1 });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('surfaces write-lock wait and hold telemetry when recorded (issue #714)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-write-locks-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });
      const { WriteLockMetrics } = await import('./metrics-recording.js');
      const writeLockMetrics = new WriteLockMetrics({ now: () => 1_700_000_000_000 });

      const empty = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        writeLockMetrics,
      });
      expect(empty.write_locks).toEqual({ wait: {}, hold: {} });

      writeLockMetrics.record({ resourceKind: 'model_index', waitMs: 12, holdMs: 80 });

      const populated = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        writeLockMetrics,
      });
      expect(populated.write_locks.wait.model_index).toMatchObject({
        count: 1,
        sum_ms: 12,
        since_started_at: new Date(1_700_000_000_000).toISOString(),
      });
      expect(populated.write_locks.hold.model_index).toMatchObject({
        count: 1,
        sum_ms: 80,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('summarizes dense flat-search latency and emits an advisory above the p95 threshold (#604)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-search-latency-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
        KB_FLAT_SEARCH_P95_ADVISORY_MS: '50',
      });
      const { SearchLatencyMetrics } = await import('./search-latency-metrics.js');
      const searchMetrics = new SearchLatencyMetrics({ now: () => 1_700_000_000_000 });
      searchMetrics.record({
        mode: 'dense',
        status: 'success',
        totalMs: 125,
        stageDurationsMs: { faiss_search: 75 },
      });
      searchMetrics.record({
        mode: 'dense',
        status: 'success',
        totalMs: 160,
        stageDurationsMs: { faiss_search: 125 },
      });

      const payload = await computeKbStats(makeManager({ indexType: 'flat' }) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        searchMetrics,
      });

      expect(payload.embedding).toMatchObject({
        index_type: 'flat',
        index_factory: 'Flat',
      });
      expect(payload.dense_search_latency).toMatchObject({
        mode: 'dense',
        stage: 'faiss_search',
        status: 'success',
        active_index: { type: 'flat', factory: 'Flat' },
        sample_count: 2,
        p50_ms: 100,
        p95_ms: 280,
        threshold_ms: 50,
        since_started_at: new Date(1_700_000_000_000).toISOString(),
        advisory: {
          code: 'FLAT_SCAN_P95_ABOVE_THRESHOLD',
          docs: expect.arrayContaining([
            'docs/architecture/adr/0011-hnsw-binding-evaluation.md',
            'https://github.com/jeanibarz/knowledge-base-mcp-server/issues/596',
          ]),
        },
      });
      expect(payload.dense_search_latency?.advisory?.message).toContain('not auto-enabled');
      expect(payload.dense_search_latency?.advisory?.message).toContain('issue #596 is blocked');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps dense latency advisory quiet when search timing is missing or below threshold (#604)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-search-latency-quiet-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
        KB_FLAT_SEARCH_P95_ADVISORY_MS: '50',
      });
      const { SearchLatencyMetrics } = await import('./search-latency-metrics.js');
      const emptyMetrics = new SearchLatencyMetrics({ now: () => 1 });

      const missing = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        searchMetrics: emptyMetrics,
      });
      expect(missing.dense_search_latency).toBeUndefined();

      const lowMetrics = new SearchLatencyMetrics({ now: () => 1_700_000_000_000 });
      lowMetrics.record({
        mode: 'dense',
        status: 'success',
        totalMs: 15,
        stageDurationsMs: { faiss_search: 12 },
      });
      const belowThreshold = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        searchMetrics: lowMetrics,
      });
      expect(belowThreshold.dense_search_latency?.advisory).toBeNull();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('includes remote transport counters only when supplied by the server (issue #430)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-transport-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      const withoutTransport = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      });
      expect(withoutTransport.remote_transport).toBeUndefined();

      const remoteTransportStats = {
        transport: 'sse' as const,
        sessions_opened: 2,
        sessions_closed: 1,
        current_sessions: 1,
        in_flight_requests: 0,
        requests_total: 5,
        response_status_buckets: {
          '1xx': 0,
          '2xx': 3,
          '3xx': 0,
          '4xx': 2,
          '5xx': 0,
        },
        auth_failures: 1,
        origin_denials: 1,
        host_denials: 0,
        last_error: null,
      };
      const withTransport = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
        remoteTransportStats,
      });
      expect(withTransport.remote_transport).toEqual(remoteTransportStats);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('respects INGEST_EXCLUDE_PATHS so excluded files do not contribute to file_count or bytes', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-exclude-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'pdfs'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'note.md'), 'hello');         // 5
    await fsp.writeFile(path.join(tempDir, 'alpha', 'pdfs', 'paper.md'), 'xxx');  // excluded by pattern

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      INGEST_EXCLUDE_PATHS: 'pdfs/**',
    });

    const manager = makeManager({});
    const payload = await computeKbStats(manager as any, {
      serverVersion: '0.0.0',
      startedAt: Date.now(),
    });
    expect(payload.knowledge_bases.alpha.file_count).toBe(1);
    expect(payload.knowledge_bases.alpha.total_bytes_indexed).toBe(5);

    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('reports per-KB ingest quarantine counts', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-quarantine-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.mkdir(path.join(tempDir, 'beta'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'aaa');
      await fsp.writeFile(path.join(tempDir, 'beta', 'b.md'), 'bbbb');

      const { computeKbStats } = await freshKbStats({
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });
      const { recordIngestFailure } = await import('./ingest-quarantine.js');
      await recordIngestFailure({
        kbPath: path.join(tempDir, 'alpha'),
        relativePath: 'a.md',
        sourceHash: 'hash-a',
        error: new Error('bad input'),
      });

      const payload = await computeKbStats(makeManager({}) as any, {
        serverVersion: '0.0.0',
        startedAt: Date.now(),
      });

      expect(payload.quarantined).toEqual({ alpha: 1, beta: 0 });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('enumerateIngestableKbFiles', () => {
  it('returns one entry per requested KB, preserving input order', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-enum-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.mkdir(path.join(tempDir, 'beta'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'a');
      await fsp.writeFile(path.join(tempDir, 'beta', 'b.md'), 'b');

      const { enumerateIngestableKbFiles } = await import('./kb-fs.js');
      const out = await enumerateIngestableKbFiles(tempDir, ['beta', 'alpha']);
      expect(out.map((e) => e.kbName)).toEqual(['beta', 'alpha']);
      expect(out[0].kbPath).toBe(path.join(tempDir, 'beta'));
      expect(out[0].filePaths.map((p) => path.basename(p))).toEqual(['b.md']);
      expect(out[1].filePaths.map((p) => path.basename(p))).toEqual(['a.md']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('applies extraExtensions and excludePaths from options', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-enum-opts-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'kb'));
      await fsp.mkdir(path.join(tempDir, 'kb', 'logs'));
      await fsp.writeFile(path.join(tempDir, 'kb', 'note.md'), 'a');
      await fsp.writeFile(path.join(tempDir, 'kb', 'data.csv'), 'a,b');
      await fsp.writeFile(path.join(tempDir, 'kb', 'logs', 'r.md'), 'a');

      const { enumerateIngestableKbFiles } = await import('./kb-fs.js');
      const out = await enumerateIngestableKbFiles(tempDir, ['kb'], {
        extraExtensions: ['.csv'],
        excludePaths: ['logs/**'],
      });
      const names = out[0].filePaths.map((p) => path.basename(p)).sort();
      expect(names).toEqual(['data.csv', 'note.md']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('returns an empty filePaths array for a missing KB directory', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-enum-missing-'));
    try {
      const { enumerateIngestableKbFiles } = await import('./kb-fs.js');
      const out = await enumerateIngestableKbFiles(tempDir, ['ghost']);
      // getFilesRecursively logs and returns [] on ENOENT — caller-stable.
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({
        kbName: 'ghost',
        kbPath: path.join(tempDir, 'ghost'),
        filePaths: [],
        diagnostics: {
          failure_count: 1,
          failures: [{
            path: path.join(tempDir, 'ghost'),
            code: 'ENOENT',
            message: expect.stringContaining('no such file or directory'),
          }],
        },
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

// Issue #878 — the corpus-size enumeration (file counts + total_bytes_indexed)
// is the expensive part of a stats call. `kb serve` serves it from a cache so
// repeated /metrics scrapes do not re-walk + re-stat the whole corpus.
describe('CorpusSizeCache (#878)', () => {
  const emptyFailures = { failure_count: 0, failures: [] };
  const result = (fileCount: number) => ({
    sizes: { alpha: { file_count: fileCount, total_bytes_indexed: fileCount * 10 } },
    enumerationFailures: emptyFailures,
  });

  it('computes once and reuses for the same signature and KB set', async () => {
    const { CorpusSizeCache } = await import('./kb-stats.js');
    const cache = new CorpusSizeCache();
    const compute = jest.fn(async (_kbs?: readonly string[]) => result(3));

    const first = await cache.load(['alpha'], 'sig-1', compute);
    const second = await cache.load(['alpha'], 'sig-1', compute);

    expect(first).toBe(second);
    expect(first.sizes.alpha.total_bytes_indexed).toBe(30);
    expect(compute).toHaveBeenCalledTimes(1);
    expect(compute).toHaveBeenCalledWith(['alpha']);
  });

  it('recomputes when the index signature changes (reindex)', async () => {
    const { CorpusSizeCache } = await import('./kb-stats.js');
    const cache = new CorpusSizeCache();
    let count = 3;
    const compute = jest.fn(async (_kbs?: readonly string[]) => result(count));

    await cache.load(['alpha'], 'sig-1', compute);
    count = 7;
    const after = await cache.load(['alpha'], 'sig-2', compute);

    expect(after.sizes.alpha.file_count).toBe(7);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('recomputes when the requested KB set changes', async () => {
    const { CorpusSizeCache } = await import('./kb-stats.js');
    const cache = new CorpusSizeCache();
    const compute = jest.fn(async (_kbs?: readonly string[]) => result(3));

    await cache.load(['alpha'], 'sig-1', compute);
    await cache.load(['alpha', 'beta'], 'sig-1', compute);

    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('does not confuse a KB named with a space for a two-KB set', async () => {
    const { CorpusSizeCache } = await import('./kb-stats.js');
    const cache = new CorpusSizeCache();
    const compute = jest.fn(async (_kbs?: readonly string[]) => result(3));

    // The JSON key encodes array boundaries, so `["a b"]` and `["a","b"]`
    // are distinct even though a naive space-joined key would collide.
    await cache.load(['a b'], 'sig-1', compute);
    await cache.load(['a', 'b'], 'sig-1', compute);

    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe('computeKbStats corpus-size seam (#878)', () => {
  const originalRoot = process.env.KNOWLEDGE_BASES_ROOT_DIR;
  const originalFaiss = process.env.FAISS_INDEX_PATH;

  afterEach(() => {
    if (originalRoot === undefined) delete process.env.KNOWLEDGE_BASES_ROOT_DIR;
    else process.env.KNOWLEDGE_BASES_ROOT_DIR = originalRoot;
    if (originalFaiss === undefined) delete process.env.FAISS_INDEX_PATH;
    else process.env.FAISS_INDEX_PATH = originalFaiss;
  });

  it('serves file_count/total_bytes from the injected loader while keeping chunk_count live', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-stats-corpus-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    // Real on-disk bytes differ from the injected loader's numbers, so a match
    // proves the seam is used instead of the uncached walk.
    await fsp.writeFile(path.join(tempDir, 'alpha', 'one.md'), 'hello world');

    const { computeKbStats } = await freshKbStats({
      KNOWLEDGE_BASES_ROOT_DIR: tempDir,
      FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
    });

    const computeCorpusSizes = jest.fn(async (_kbs?: readonly string[]) => ({
      sizes: { alpha: { file_count: 42, total_bytes_indexed: 4242 } },
      enumerationFailures: {
        failure_count: 1,
        failures: [{ kbName: 'alpha', path: '/x', code: 'EACCES', message: 'denied' }],
      },
    }));

    const manager = makeManager({ chunkCountsByKb: { alpha: 9 } });
    const payload = await computeKbStats(manager as any, {
      serverVersion: '9.9.9',
      startedAt: Date.now(),
      computeCorpusSizes,
    });

    expect(computeCorpusSizes).toHaveBeenCalledTimes(1);
    expect(computeCorpusSizes).toHaveBeenCalledWith(['alpha']);
    expect(payload.knowledge_bases.alpha).toMatchObject({
      file_count: 42,
      total_bytes_indexed: 4242,
      chunk_count: 9, // live from the manager, never cached
    });
    // enumeration diagnostics also flow from the injected loader's result.
    expect(payload.filesystem.enumeration_failures.failure_count).toBe(1);

    await fsp.rm(tempDir, { recursive: true, force: true });
  });
});
