import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { CompleteRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readBuildInfo } from './build-info.js';
import type { SimilaritySearchTiming } from './FaissIndexManager.js';

const initializeMock = jest.fn();
const updateIndexMock = jest.fn();
const reloadPersistedIndexMock = jest.fn();
const similaritySearchMock = jest.fn();
// Issue #1133 — find_related resolves a seed chunk via findChunkByReference,
// then runs similaritySearch on the seed text. Default to "no seed found" so
// tests that don't exercise find_related are unaffected.
const findChunkByReferenceMock = jest.fn((..._args: unknown[]) => null as unknown);
const expandWithNeighborContextMock = jest.fn((results: unknown, _options?: unknown) => results);
const hasLoadedIndexMock = jest.fn(() => true);
// #1228 — read-only (committed snapshot) managers report this instead.
const snapshotHasLoadedIndexMock = jest.fn(() => true);
// Optional overrides used only by read-only (snapshot) manager instances, so
// tests can tell which manager served a search.
let snapshotSimilaritySearchImpl: ((...a: unknown[]) => unknown) | null = null;
let snapshotExpandImpl: ((...a: unknown[]) => unknown) | null = null;
// Issue #54 — kb_stats reads chunk_count + dim from the manager. Default to
// an empty store so tests that don't care about stats still see a sane shape.
const getStatsMock = jest.fn(() => ({
  totalChunks: 0,
  chunkCountsByKb: {} as Record<string, number>,
  dim: null as number | null,
}));
const getLastIndexUpdateSummaryMock = jest.fn(() => ({
  status: 'never_run',
  scope: null,
  model_id: 'huggingface__BAAI-bge-small-en-v1.5',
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
}));

const FaissIndexManagerMock: any = jest.fn().mockImplementation((opts?: { provider?: string; modelName?: string; indexType?: string }) => {
  // RFC 013 M1+M2: the manager exposes modelDir / modelId / modelName for
  // callers (KnowledgeBaseServer's per-call lock acquisition + cache key).
  // Mock these so handleRetrieveKnowledge can do withWriteLock(manager.modelDir, ...).
  const provider = opts?.provider ?? 'huggingface';
  const modelName = opts?.modelName ?? 'BAAI/bge-small-en-v1.5';
  const modelId = `${provider}__${modelName.replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-')}`;
  const faissPath = process.env.FAISS_INDEX_PATH ?? '/tmp/kb-server-mock';
  const modelDir = path.join(faissPath, 'models', modelId);
  let readOnly = false;
  return {
    initialize: (o?: { readOnly?: boolean }) => {
      readOnly = o?.readOnly === true;
      return initializeMock(o);
    },
    updateIndex: updateIndexMock,
    reloadPersistedIndex: reloadPersistedIndexMock,
    similaritySearch: (...a: unknown[]) =>
      (readOnly && snapshotSimilaritySearchImpl ? snapshotSimilaritySearchImpl(...a) : similaritySearchMock(...a)),
    findChunkByReference: findChunkByReferenceMock,
    expandWithNeighborContext: (...a: unknown[]) =>
      (readOnly && snapshotExpandImpl ? snapshotExpandImpl(...a) : (expandWithNeighborContextMock as any)(...a)),
    getStats: getStatsMock,
    getLastIndexUpdateSummary: getLastIndexUpdateSummaryMock,
    modelDir,
    modelId,
    modelName,
    embeddingProvider: provider,
    get hasLoadedIndex() {
      return readOnly ? snapshotHasLoadedIndexMock() : hasLoadedIndexMock();
    },
  };
});
// bootstrapLayout is a static method; the mock returns a no-op promise.
FaissIndexManagerMock.bootstrapLayout = jest.fn().mockResolvedValue(undefined);

jest.mock('./FaissIndexManager.js', () => ({
  __esModule: true,
  FaissIndexManager: FaissIndexManagerMock,
}));

describe('KnowledgeBaseServer handlers', () => {
  const originalEnv = {
    KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
    FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
    EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER,
    HUGGINGFACE_API_KEY: process.env.HUGGINGFACE_API_KEY,
    LOG_FILE: process.env.LOG_FILE,
    KB_LOG_FORMAT: process.env.KB_LOG_FORMAT,
    KB_LLM_ENDPOINT: process.env.KB_LLM_ENDPOINT,
    KB_LLM_FAKE: process.env.KB_LLM_FAKE,
    KB_RERANK: process.env.KB_RERANK,
    KB_RERANK_TOP_N: process.env.KB_RERANK_TOP_N,
    ASK_KNOWLEDGE_DESCRIPTION: process.env.ASK_KNOWLEDGE_DESCRIPTION,
    RETRIEVE_KNOWLEDGE_DESCRIPTION: process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION,
    LIST_KNOWLEDGE_BASES_DESCRIPTION: process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION,
    KB_INGEST_ENABLED: process.env.KB_INGEST_ENABLED,
    INGEST_EXTRA_EXTENSIONS: process.env.INGEST_EXTRA_EXTENSIONS,
    INGEST_EXCLUDE_PATHS: process.env.INGEST_EXCLUDE_PATHS,
    KB_DENSE_DEGRADE_ON_PROVIDER_ERROR: process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR,
    KB_RETRIEVE_REFRESH_MODE: process.env.KB_RETRIEVE_REFRESH_MODE,
    KB_HYBRID_DENSE_WEIGHT: process.env.KB_HYBRID_DENSE_WEIGHT,
    KB_HYBRID_LEXICAL_WEIGHT: process.env.KB_HYBRID_LEXICAL_WEIGHT,
    // Captured so afterEach restores it: the FRONTMATTER_EXTRAS_WIRE_VISIBLE
    // test sets this to 'true', and without it here that value leaked into
    // every later test in the file (order-dependent flakiness).
    FRONTMATTER_EXTRAS_WIRE_VISIBLE: process.env.FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  };

  beforeEach(() => {
    FaissIndexManagerMock.mockClear();
    initializeMock.mockReset();
    updateIndexMock.mockReset();
    reloadPersistedIndexMock.mockReset();
    similaritySearchMock.mockReset();
    findChunkByReferenceMock.mockReset();
    findChunkByReferenceMock.mockReturnValue(null);
    expandWithNeighborContextMock.mockReset();
    expandWithNeighborContextMock.mockImplementation((results: unknown) => results);
    hasLoadedIndexMock.mockReset();
    hasLoadedIndexMock.mockReturnValue(true);
    snapshotSimilaritySearchImpl = null;
    snapshotExpandImpl = null;
    snapshotHasLoadedIndexMock.mockReset();
    snapshotHasLoadedIndexMock.mockReturnValue(true);
    getStatsMock.mockReset();
    getStatsMock.mockReturnValue({ totalChunks: 0, chunkCountsByKb: {}, dim: null });
    process.env.KB_LOG_FORMAT = 'text';
    getLastIndexUpdateSummaryMock.mockReset();
    getLastIndexUpdateSummaryMock.mockReturnValue({
      status: 'never_run',
      scope: null,
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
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
    });
  });

  afterEach(() => {
    const keys = Object.keys(originalEnv) as Array<keyof typeof originalEnv>;
    for (const key of keys) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    jest.restoreAllMocks();
  });

  async function setRetrieveEnv() {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-retrieve-'));
    const faissDir = path.join(tempDir, '.faiss');
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    // RFC 013 M1+M2: seed a registered model so resolveActiveModel() succeeds.
    // Default huggingface + BAAI/bge-small-en-v1.5 → this model_id.
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const modelDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.writeFile(path.join(modelDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), modelId);
    return tempDir;
  }

  async function freshServer(): Promise<any> {
    jest.resetModules();
    const { KnowledgeBaseServer } = await import('./KnowledgeBaseServer.js');
    return new KnowledgeBaseServer();
  }

  async function exists(target: string): Promise<boolean> {
    try {
      await fsp.stat(target);
      return true;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw error;
    }
  }

  async function readCanonicalEvents(logFile: string): Promise<Array<Record<string, any>>> {
    await new Promise((resolve) => setImmediate(resolve));
    const contents = await fsp.readFile(logFile, 'utf-8');
    return contents
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  function makeFakeOtelTracer(): {
    tracer: {
      startActiveSpan<T>(name: string, fn: (span: {
        setAttribute(key: string, value: unknown): unknown;
        setStatus(): unknown;
        recordException(): unknown;
        end(): unknown;
      }) => T): T;
    };
    spans: Array<{ name: string; attributes: Record<string, unknown> }>;
  } {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const tracer = {
      startActiveSpan<T>(name: string, fn: (span: {
        setAttribute(key: string, value: unknown): unknown;
        setStatus(): unknown;
        recordException(): unknown;
        end(): unknown;
      }) => T): T {
        const recorded = { name, attributes: {} as Record<string, unknown> };
        spans.push(recorded);
        return fn({
          setAttribute(key, value) {
            recorded.attributes[key] = value;
          },
          setStatus() { /* unused */ },
          recordException() { /* unused */ },
          end() { /* unused */ },
        });
      },
    };
    return { tracer, spans };
  }

  // --- handleListKnowledgeBases ---------------------------------------------

  it('handleListKnowledgeBases returns filtered (dot-free) entries', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-list-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.mkdir(path.join(tempDir, '.hidden'));
    await fsp.writeFile(path.join(tempDir, '.config'), '');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListKnowledgeBases']();

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const parsed = JSON.parse(result.content[0].text) as string[];
    expect(new Set(parsed)).toEqual(new Set(['alpha', 'beta']));
    // Explicit negative assertions so a regression that drops the dot filter
    // cannot pass by mere set-equality coincidence.
    expect(parsed).not.toContain('.hidden');
    expect(parsed).not.toContain('.config');
  });

  // Issue #1159 — include_counts: false / omitted preserves the bare-names array
  // so 0.x clients are unaffected by the new opt-in argument.
  it('handleListKnowledgeBases with include_counts=false returns the bare-names array', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-counts-off-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'one.md'), '# One\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListKnowledgeBases']({ include_counts: false });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual(['alpha']);
  });

  // Issue #1159 — include_counts: true returns one { name, document_count }
  // object per shelf with a correct ingestable-document count; an empty shelf
  // reports 0 and a nested document is counted by the recursive walk.
  it('handleListKnowledgeBases with include_counts=true returns per-shelf document counts', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-counts-on-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'one.md'), '# One\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'two.md'), '# Two\n');
    await fsp.mkdir(path.join(tempDir, 'beta')); // empty shelf -> 0
    await fsp.mkdir(path.join(tempDir, 'gamma'));
    await fsp.mkdir(path.join(tempDir, 'gamma', 'docs'));
    await fsp.writeFile(path.join(tempDir, 'gamma', 'docs', 'deep.md'), '# Deep\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListKnowledgeBases']({ include_counts: true });

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text) as Array<{ name: string; document_count: number }>;
    const byName = new Map(parsed.map((entry) => [entry.name, entry.document_count]));
    expect(byName).toEqual(
      new Map([
        ['alpha', 2],
        ['beta', 0],
        ['gamma', 1],
      ]),
    );
    // The Map equality above already pins the full shape: a bare-string entry
    // (the default output) would key the Map on undefined, and a stringified
    // count would fail numeric deep-equality — so no separate typeof guard is
    // needed to prove the { name, document_count } object shape.
  });

  it('handleListKnowledgeBases with include_counts=true surfaces write_policy when .kb-policy.json is present', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-counts-policy-'));
    await fsp.mkdir(path.join(tempDir, 'locked'));
    await fsp.writeFile(
      path.join(tempDir, 'locked', '.kb-policy.json'),
      JSON.stringify({ mutations: 'deny', reason: 'managed externally' }),
      'utf-8',
    );
    await fsp.mkdir(path.join(tempDir, 'open'));

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListKnowledgeBases']({ include_counts: true });

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text) as Array<Record<string, unknown>>;
    const byName = new Map(parsed.map((entry) => [entry.name as string, entry]));
    expect(byName.get('locked')).toEqual({
      name: 'locked',
      document_count: 0,
      write_policy: { mutations: 'deny', reason: 'managed externally' },
    });
    expect(byName.get('open')).toEqual({
      name: 'open',
      document_count: 0,
    });
  });

  // --- reindex_status (RFC 022 M3) -------------------------------------------

  it('handleReindexStatus reports idle then a pending mutation refresh for the active model', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const modelDir = path.join(process.env.FAISS_INDEX_PATH!, 'models', modelId);

    const idle = await server['handleReindexStatus']({});
    expect(idle.content[0].text).not.toContain('"error"');
    expect(idle.isError).toBeUndefined();
    expect(JSON.parse(idle.content[0].text)).toMatchObject({
      model_id: modelId,
      write_lock: { held: false, holder: null },
      mutation_refresh: { state: 'idle' },
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    server['mutationRefresh'].trigger(modelDir, () => gate);
    server['mutationRefresh'].trigger(modelDir, async () => undefined, { followUp: true });
    try {
      const busy = await server['handleReindexStatus']({ model_name: modelId });
      expect(JSON.parse(busy.content[0].text).mutation_refresh).toEqual({
        refreshing: true,
        pending: true,
        state: 'refreshing_with_pending',
      });
    } finally {
      release();
      await server['mutationRefresh'].idle();
    }
  });

  it('handleReindexStatus reads a cached manager summary through peek() and never constructs a manager', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const summary = {
      status: 'ok', scope: null, model_id: modelId, started_at: null, finished_at: null,
      duration_ms: 1, files_scanned: 4, files_changed: 2, files_unchanged: 2, files_skipped: 0,
      chunks_attempted: 0, chunks_added: 0, index_mutated: false, saved: false, sidecars_written: false,
      warning_count: 0, warnings: [], failure_count: 0, failures: [],
    };
    const registry = server['managers'];
    const peek = jest.spyOn(registry, 'peek').mockReturnValue({ getLastIndexUpdateSummary: () => summary } as any);
    const getOrCreate = jest.spyOn(registry, 'getOrCreate');
    const result = await server['handleReindexStatus']({});
    expect(peek).toHaveBeenCalledWith(modelId);
    expect(getOrCreate).not.toHaveBeenCalled();
    expect(JSON.parse(result.content[0].text).last_index_update).toMatchObject({ files_scanned: 4, files_changed: 2 });
  });

  it('handleReindexStatus returns KB_NOT_FOUND for a traversal or unknown knowledge_base_name', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    for (const name of ['../outside/sub', 'no-such-kb']) {
      const result = await server['handleReindexStatus']({ knowledge_base_name: name });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error.code).toBe('KB_NOT_FOUND');
    }
  });

  // --- handleListModels (RFC 013 M3 §4.5) ----------------------------------

  it('handleListModels returns registered models with active marker', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-listmodels-'));
    const faissDir = path.join(tempDir, '.faiss');
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const idA = 'huggingface__BAAI-bge-small-en-v1.5';
    const idB = 'ollama__nomic-embed-text-latest';
    for (const [id, name] of [[idA, 'BAAI/bge-small-en-v1.5'], [idB, 'nomic-embed-text:latest']] as const) {
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), name);
    }
    await fsp.writeFile(path.join(faissDir, 'active.txt'), idA);

    const server = await freshServer();
    const result = await server['handleListModels']();

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toHaveLength(2);
    const a = parsed.find((m: any) => m.model_id === idA);
    const b = parsed.find((m: any) => m.model_id === idB);
    expect(a).toMatchObject({ provider: 'huggingface', model_name: 'BAAI/bge-small-en-v1.5', active: true });
    expect(b).toMatchObject({ provider: 'ollama', model_name: 'nomic-embed-text:latest', active: false });
  });

  it('handleListModels skips models with .adding sentinel', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-listmodels-skip-'));
    const faissDir = path.join(tempDir, '.faiss');
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const idA = 'huggingface__BAAI-bge-small-en-v1.5';
    const idB = 'ollama__nomic-embed-text-latest';
    for (const [id, name] of [[idA, 'BAAI/bge-small-en-v1.5'], [idB, 'nomic-embed-text:latest']] as const) {
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), name);
    }
    await fsp.writeFile(path.join(faissDir, 'models', idB, '.adding'), `${process.pid}\n`);
    await fsp.writeFile(path.join(faissDir, 'active.txt'), idA);

    const server = await freshServer();
    const result = await server['handleListModels']();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.map((m: any) => m.model_id)).toEqual([idA]);
  });

  it('handleListModels returns empty array when no models registered', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-listmodels-empty-'));
    const faissDir = path.join(tempDir, '.faiss');
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListModels']();
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual([]);
  });

  it('handleListModels logs a warning when active.txt is malformed instead of swallowing silently (#1543)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-listmodels-warn-'));
    const faissDir = path.join(tempDir, '.faiss');
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const idA = 'huggingface__BAAI-bge-small-en-v1.5';
    await fsp.mkdir(path.join(faissDir, 'models', idA), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', idA, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../corrupt\n');

    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const server = await freshServer();
      const result = await server['handleListModels']();
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed).toEqual([
        expect.objectContaining({ model_id: idA, active: false }),
      ]);
      const warnings = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(warnings).toContain('list_models: could not resolve active model');
      expect(warnings).toContain('active.txt is malformed');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  // --- handleRetrieveKnowledge model_name override (RFC 013 M3) -------------

  it('handleRetrieveKnowledge with model_name=<unregistered> returns isError: true with hint', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q', model_name: 'ollama__not-here' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not registered');
  });

  it('handleRetrieveKnowledge with valid model_name override prepends model_id footer', async () => {
    await setRetrieveEnv();
    const faissDir = process.env.FAISS_INDEX_PATH!;
    const idB = 'ollama__nomic-embed-text-latest';
    await fsp.mkdir(path.join(faissDir, 'models', idB), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', idB, 'model_name.txt'), 'nomic-embed-text:latest');

    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'hello', metadata: { source: '/tmp/x.md' }, score: 0.5 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q', model_name: idB });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`Model: ${idB}`);
  });

  it('handleRetrieveKnowledge constructs managers with the stored index type', async () => {
    await setRetrieveEnv();
    const faissDir = process.env.FAISS_INDEX_PATH!;
    const idB = 'ollama__nomic-embed-text-latest';
    await fsp.mkdir(path.join(faissDir, 'models', idB), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', idB, 'model_name.txt'), 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'models', idB, 'index-type.txt'), 'hnsw\n');

    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'hello', metadata: { source: '/tmp/x.md' }, score: 0.5 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q', model_name: idB });

    expect(result.isError).toBeUndefined();
    expect(FaissIndexManagerMock).toHaveBeenCalledWith({
      provider: 'ollama',
      modelName: 'nomic-embed-text:latest',
      indexType: 'hnsw',
    });
  });

  it('createReadOnlyManagerForModel constructs managers with the stored index type', async () => {
    await setRetrieveEnv();
    const faissDir = process.env.FAISS_INDEX_PATH!;
    const id = 'huggingface__BAAI-bge-small-en-v1.5';
    await fsp.writeFile(path.join(faissDir, 'models', id, 'index-type.txt'), 'sq8\n');

    const server = await freshServer();
    await server['createReadOnlyManagerForModel'](id);

    expect(FaissIndexManagerMock).toHaveBeenCalledWith({
      provider: 'huggingface',
      modelName: 'BAAI/bge-small-en-v1.5',
      indexType: 'sq8',
    });
    expect(initializeMock).toHaveBeenCalledWith({ readOnly: true });
  });

  it('handleRetrieveKnowledge without model_name does NOT prepend model_id footer (back-compat)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'hello', metadata: { source: '/tmp/x.md' }, score: 0.5 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q' });
    expect(result.content[0].text).not.toContain('Model:');
  });

  // --- Issue #975: named subset of shelves (knowledge_base_names) ------------

  async function seedKbs(tempDir: string, names: string[]): Promise<void> {
    for (const name of names) {
      await fsp.mkdir(path.join(tempDir, name), { recursive: true });
      await fsp.writeFile(path.join(tempDir, name, 'd.md'), 'data');
    }
  }

  it('handleRetrieveKnowledge with knowledge_base_names scopes the dense leg to the subset (#975)', async () => {
    const tempDir = await setRetrieveEnv();
    await seedKbs(tempDir, ['alpha', 'beta', 'gamma']);
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'hit', metadata: { source: path.join(tempDir, 'alpha', 'd.md') }, score: 0.5 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      knowledge_base_names: ['alpha', 'beta'],
    });

    expect(result.isError).toBeUndefined();
    // The dense leg gets the subset via opts; the single-KB positional stays
    // undefined so the two scope inputs never mix.
    const call = similaritySearchMock.mock.calls[0];
    expect(call[3]).toBeUndefined();
    expect(call[6]?.knowledgeBaseNames).toEqual(['alpha', 'beta']);
    // Only the named KBs are refreshed under the write lock — gamma is not.
    expect(updateIndexMock.mock.calls.map((c: unknown[]) => c[0])).toEqual(['alpha', 'beta']);
  });

  it('handleRetrieveKnowledge without a subset keeps the all-KB default scope (#975)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'hello', metadata: { source: '/tmp/x.md' }, score: 0.5 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q' });

    expect(result.isError).toBeUndefined();
    const call = similaritySearchMock.mock.calls[0];
    expect(call[3]).toBeUndefined();
    expect(call[6]?.knowledgeBaseNames).toBeUndefined();
    // The whole corpus is refreshed with a single undefined-scoped updateIndex.
    expect(updateIndexMock.mock.calls).toEqual([[undefined]]);
  });

  describe('KB_RETRIEVE_REFRESH_MODE (#1228)', () => {
    const hit = [{ pageContent: 'hello', metadata: { source: '/tmp/x.md' }, score: 0.5 }];

    async function waitFor(cond: () => boolean) {
      for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 10));
    }

    function deferred() {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    }

    it('sync (default) awaits the refresh and adds no index_status', async () => {
      await setRetrieveEnv();
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      let done = false;
      const pending = server['handleRetrieveKnowledge']({ query: 'q' }).then((r: unknown) => { done = true; return r; });
      // Wait until the handler is parked on the gated refresh (the real write
      // lock can take 100ms+), then let pending microtasks/macrotasks flush so
      // a premature resolution would have surfaced before we assert.
      await waitFor(() => updateIndexMock.mock.calls.length > 0);
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
      expect(done).toBe(false);
      expect(similaritySearchMock).not.toHaveBeenCalled();
      gate.resolve();
      const result = await pending;
      expect(result.isError).toBeUndefined();
      expect((result as any).structuredContent?.index_status).toBeUndefined();
    });

    async function commitIndexPointer(version = 'index.v1') {
      const modelDir = path.join(process.env.FAISS_INDEX_PATH as string, 'models', 'huggingface__BAAI-bge-small-en-v1.5');
      const pointer = path.join(modelDir, 'index');
      await fsp.mkdir(path.join(modelDir, version), { recursive: true });
      await fsp.rm(pointer, { force: true });
      await fsp.symlink(version, pointer);
    }

    it('async does not block, joins the in-flight refresh without a rerun, and serves the committed snapshot', async () => {
      await setRetrieveEnv();
      await commitIndexPointer();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      const first = await server['handleRetrieveKnowledge']({ query: 'q' });
      const second = await server['handleRetrieveKnowledge']({ query: 'q2', knowledge_base_name: 'alpha' });
      expect(first.isError).toBeUndefined();
      expect(similaritySearchMock).toHaveBeenCalledTimes(2);
      const expected = { refresh_mode: 'async', state: 'refreshing', served_from: 'committed_snapshot' };
      expect((first as any).structuredContent.index_status).toEqual(expected);
      expect((second as any).structuredContent.index_status).toEqual(expected);
      // The refresh runs behind the real file lock; wait for it, not a fixed sleep.
      await waitFor(() => updateIndexMock.mock.calls.length === 1);
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
      expect(updateIndexMock).toHaveBeenCalledWith(undefined);

      gate.resolve();
      await server['retrieveRefresh'].idle();
      // No queued rerun: a call that arrived during the run only joined it.
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
      // The next call after it finished starts a new run.
      updateIndexMock.mockResolvedValue(undefined);
      await server['handleRetrieveKnowledge']({ query: 'q3' });
      await server['retrieveRefresh'].idle();
      expect(updateIndexMock).toHaveBeenCalledTimes(2);
    });

    it('async rebuild window: writer index is null, search runs on the cached read-only snapshot', async () => {
      await setRetrieveEnv();
      await commitIndexPointer('index.v1');
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue([{ pageContent: 'WRITER-PARTIAL', metadata: { source: '/tmp/w.md' }, score: 0.5 }]);
      snapshotSimilaritySearchImpl = async () => [{ pageContent: 'SNAPSHOT-COMMITTED', metadata: { source: '/tmp/s.md' }, score: 0.5 }];
      hasLoadedIndexMock.mockReturnValue(false); // writer mid-rebuild
      const server = await freshServer();
      // A refresh is already running (e.g. started by an earlier call).
      server['retrieveRefresh'].trigger(
        (await server['managers'].getOrCreate('huggingface__BAAI-bge-small-en-v1.5')).modelDir,
        () => gate.promise,
      );
      updateIndexMock.mockClear();
      initializeMock.mockClear();

      const r1 = await server['handleRetrieveKnowledge']({ query: 'q' });
      const r2 = await server['handleRetrieveKnowledge']({ query: 'q' });
      expect(r1.isError).toBeUndefined();
      expect((r1 as any).structuredContent.index_status).toEqual({
        refresh_mode: 'async', state: 'refreshing', served_from: 'committed_snapshot',
      });
      expect(r1.content[0].text).toContain('SNAPSHOT-COMMITTED');
      expect(r1.content[0].text).not.toContain('WRITER-PARTIAL');
      expect(similaritySearchMock).not.toHaveBeenCalled(); // writer never searched
      expect(updateIndexMock).not.toHaveBeenCalled();
      // Snapshot manager loaded once and reused while the pointer is unchanged.
      expect(initializeMock.mock.calls.filter((c: any[]) => c[0]?.readOnly === true)).toHaveLength(1);

      // A new committed version invalidates the cached snapshot.
      await commitIndexPointer('index.v2');
      await server['handleRetrieveKnowledge']({ query: 'q' });
      expect(initializeMock.mock.calls.filter((c: any[]) => c[0]?.readOnly === true)).toHaveLength(2);
      expect((r2 as any).structuredContent.index_status.served_from).toBe('committed_snapshot');
      gate.resolve();
      await server['retrieveRefresh'].idle();
    });

    it('async with no committed version awaits the in-flight refresh instead of erroring', async () => {
      await setRetrieveEnv(); // no `index` pointer on disk
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      let done = false;
      const pending = server['handleRetrieveKnowledge']({ query: 'q' }).then((r: unknown) => { done = true; return r; });
      // Wait until the handler is parked on the gated refresh (the real write
      // lock can take 100ms+), then let pending microtasks/macrotasks flush so
      // a premature resolution would have surfaced before we assert.
      await waitFor(() => updateIndexMock.mock.calls.length > 0);
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
      expect(done).toBe(false);
      expect(similaritySearchMock).not.toHaveBeenCalled();
      gate.resolve();
      const result = await pending;
      expect(result.isError).toBeUndefined();
      expect((result as any).structuredContent.index_status).toEqual({ refresh_mode: 'async', state: 'fresh' });
    });

    it('async with no committed version surfaces a failed refresh instead of serving a partial index as fresh', async () => {
      await setRetrieveEnv(); // no `index` pointer on disk
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      updateIndexMock.mockRejectedValue(new Error('embed backend down'));
      similaritySearchMock.mockResolvedValue(hit);
      hasLoadedIndexMock.mockReturnValue(true); // writer holds a partial, unsaved index
      const server = await freshServer();

      const result = await server['handleRetrieveKnowledge']({ query: 'q' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('embed backend down');
      expect(similaritySearchMock).not.toHaveBeenCalled();
      expect((result as any).structuredContent?.index_status).toBeUndefined();
    });

    it('concurrent cache misses share one snapshot load', async () => {
      await setRetrieveEnv();
      await commitIndexPointer();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();
      initializeMock.mockClear();

      await Promise.all([1, 2, 3].map((i) => server['handleRetrieveKnowledge']({ query: `q${i}` })));
      expect(initializeMock.mock.calls.filter((c: any[]) => c[0]?.readOnly === true)).toHaveLength(1);
      gate.resolve();
      await server['retrieveRefresh'].idle();
    });

    it('snapshot serves neighbour expansion too', async () => {
      await setRetrieveEnv();
      await commitIndexPointer();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const snapshotExpand = jest.fn((r: unknown) => r);
      snapshotExpandImpl = snapshotExpand;
      const server = await freshServer();

      const result = await server['handleRetrieveKnowledge']({ query: 'q', context_window: 1 });
      expect(result.isError).toBeUndefined();
      expect(snapshotExpand).toHaveBeenCalled();
      expect(expandWithNeighborContextMock).not.toHaveBeenCalled();
      gate.resolve();
      await server['retrieveRefresh'].idle();
    });

    it('async also applies to the hybrid path', async () => {
      await setRetrieveEnv();
      await commitIndexPointer();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      const result = await server['handleRetrieveKnowledge']({ query: 'q', search_mode: 'hybrid' });
      expect(result.isError).toBeUndefined();
      expect((result as any).structuredContent.index_status).toEqual({
        refresh_mode: 'async', state: 'refreshing', served_from: 'committed_snapshot',
      });
      gate.resolve();
      await server['retrieveRefresh'].idle();
    });

    it('off never refreshes and reports stale_unchecked', async () => {
      await setRetrieveEnv();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'off';
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      const result = await server['handleRetrieveKnowledge']({ query: 'q' });
      const hybrid = await server['handleRetrieveKnowledge']({ query: 'q', search_mode: 'hybrid' });
      expect(updateIndexMock).not.toHaveBeenCalled();
      expect((result as any).structuredContent.index_status).toEqual({ refresh_mode: 'off', state: 'stale_unchecked' });
      expect((hybrid as any).structuredContent.index_status.state).toBe('stale_unchecked');
    });

    it.each(['async', 'off'])('%s falls back to a synchronous refresh on cold start', async (mode) => {
      await setRetrieveEnv();
      process.env.KB_RETRIEVE_REFRESH_MODE = mode;
      hasLoadedIndexMock.mockReturnValue(false);
      const gate = deferred();
      updateIndexMock.mockReturnValue(gate.promise);
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      let done = false;
      const pending = server['handleRetrieveKnowledge']({ query: 'q' }).then((r: unknown) => { done = true; return r; });
      await waitFor(() => updateIndexMock.mock.calls.length > 0);
      expect(done).toBe(false);
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
      gate.resolve();
      const result = await pending;
      expect(result.isError).toBeUndefined();
      expect((result as any).structuredContent.index_status).toEqual({ refresh_mode: mode, state: 'fresh' });
    });

    it('a failing background refresh does not fail the search or reject', async () => {
      await setRetrieveEnv();
      await commitIndexPointer();
      process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
      updateIndexMock.mockRejectedValue(new Error('embed backend down'));
      similaritySearchMock.mockResolvedValue(hit);
      const server = await freshServer();

      const result = await server['handleRetrieveKnowledge']({ query: 'q' });
      expect(result.isError).toBeUndefined();
      await expect(server['retrieveRefresh'].idle()).resolves.toBeUndefined();
      expect(updateIndexMock).toHaveBeenCalledTimes(1);
    });
  });

  it('handleRetrieveKnowledge rejects knowledge_base_name + knowledge_base_names with VALIDATION (#975)', async () => {
    const tempDir = await setRetrieveEnv();
    await seedKbs(tempDir, ['alpha']);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      knowledge_base_name: 'alpha',
      knowledge_base_names: ['alpha'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('VALIDATION');
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('treats whitespace-only knowledge_base_names entries as no subset (#1607)', async () => {
    const { resolveKbSubsetScope } = await import('./mcp-retrieve-knowledge.js');
    await expect(resolveKbSubsetScope('alpha', ['   ', '\t'])).resolves.toEqual({
      names: undefined,
    });
  });

  it('handleRetrieveKnowledge fails closed with KB_NOT_FOUND for an unknown name in the subset (#975)', async () => {
    const tempDir = await setRetrieveEnv();
    await seedKbs(tempDir, ['alpha']);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      knowledge_base_names: ['alpha', 'doesnotexist'],
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(payload.error.message).toContain('doesnotexist');
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('handleAskKnowledge rejects knowledge_base_name + knowledge_base_names with VALIDATION (#975)', async () => {
    const tempDir = await setRetrieveEnv();
    await seedKbs(tempDir, ['alpha']);

    const server = await freshServer();
    const result = await server['handleAskKnowledge']({
      query: 'q',
      knowledge_base_name: 'alpha',
      knowledge_base_names: ['alpha'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('VALIDATION');
  });

  // Issue #1347 — ask_knowledge client-validation errors must map to
  // VALIDATION like retrieve_knowledge's do, not INTERNAL. Each row is an
  // input askKnowledge rejects before any retrieval work happens.
  it.each<[string, Record<string, unknown>]>([
    ['empty query', { query: '' }],
    ['whitespace-only query', { query: '   ' }],
    ['non-positive k', { query: 'q', k: 0 }],
    ['non-integer k', { query: 'q', k: 1.5 }],
    ['context_budget_tokens below minimum', { query: 'q', context_budget_tokens: 1 }],
    ['unparseable since', { query: 'q', since: 'not-a-date' }],
    ['since after until', { query: 'q', since: '2030-01-01', until: '2020-01-01' }],
    ['lexical search_mode with context_window', { query: 'q', search_mode: 'lexical', context_window: 1 }],
  ])('handleAskKnowledge maps client validation errors to VALIDATION — %s (#1347)', async (_label, args) => {
    const tempDir = await setRetrieveEnv();
    await seedKbs(tempDir, ['alpha']);

    const server = await freshServer();
    const result = await server['handleAskKnowledge'](args);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('VALIDATION');
  });

  it('handleRetrieveKnowledge expands neighbor context only when requested', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    const semanticResults = [
      {
        pageContent: 'match',
        metadata: { source: '/tmp/doc.md', chunkIndex: 1 },
        score: 0.5,
      },
    ];
    similaritySearchMock.mockResolvedValue(semanticResults);
    expandWithNeighborContextMock.mockReturnValue([
      {
        ...semanticResults[0],
        matchType: 'semantic',
        semanticMatch: true,
        contextChunks: [
          {
            pageContent: 'neighbor',
            metadata: { source: '/tmp/doc.md', chunkIndex: 2 },
            matchType: 'context',
            semanticMatch: false,
            contextDirection: 'after',
            contextDistance: 1,
          },
        ],
      },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      context_before: 1,
      context_after: 1,
    });

    expect(expandWithNeighborContextMock).toHaveBeenCalledWith(
      semanticResults,
      { before: 1, after: 1 },
    );
    expect(result.content[0].text).toContain('semantic match');
    expect(result.content[0].text).toContain('Context chunks');
    expect(result.content[0].text).toContain('neighbor');
  });

  it('handleRetrieveKnowledge rejects neighbor context for lexical mode', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      search_mode: 'lexical',
      context_window: 1,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('VALIDATION');
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('handleRetrieveKnowledge expands neighbor context in hybrid mode (#1224)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'HYBRID_NEIGHBOR_QUERY body');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([{
      pageContent: 'dense hit',
      metadata: { source: '/kb/doc.md', chunkIndex: 1 },
      score: 0.2,
    }]);
    expandWithNeighborContextMock.mockImplementation((results: unknown) => (results as any[]).map((r) => ({
      ...r,
      matchType: 'semantic',
      semanticMatch: true,
      contextChunks: [{
        pageContent: 'HYBRID_NEIGHBOR_CONTEXT',
        metadata: { source: '/kb/doc.md', chunkIndex: 2 },
        matchType: 'context',
        semanticMatch: false,
        contextDirection: 'after',
        contextDistance: 1,
      }],
    })));

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'HYBRID_NEIGHBOR_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
      context_after: 1,
    });

    expect(result.isError).toBeUndefined();
    expect(expandWithNeighborContextMock).toHaveBeenCalledTimes(1);
    expect(expandWithNeighborContextMock.mock.calls[0][1]).toEqual({ before: 0, after: 1 });
    expect(result.content[0].text).toContain('> _Mode: hybrid');
    expect(result.content[0].text).toContain('HYBRID_NEIGHBOR_CONTEXT');
  });

  it('handleRetrieveKnowledge hybrid without a window never calls neighbor expansion (#1224)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'HYBRID_PLAIN_QUERY body');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'HYBRID_PLAIN_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });

    expect(result.isError).toBeUndefined();
    expect(expandWithNeighborContextMock).not.toHaveBeenCalled();
  });

  // --- handleKbStats (#54) -------------------------------------------------

  it('handleKbStats with no args returns one entry per registered KB', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'one.md'), 'hello world');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'two.md'), '12345');
    await fsp.writeFile(path.join(tempDir, 'beta', 'long.md'), 'x'.repeat(100));

    getStatsMock.mockReturnValue({
      totalChunks: 7,
      chunkCountsByKb: { alpha: 4, beta: 3 },
      dim: 384,
    });

    const server = await freshServer();
    const result = await server['handleKbStats']({});

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const payload = JSON.parse(result.content[0].text);

    expect(Object.keys(payload.knowledge_bases).sort()).toEqual(['alpha', 'beta']);
    expect(payload.knowledge_bases.alpha.file_count).toBe(2);
    expect(payload.knowledge_bases.alpha.total_bytes_indexed).toBe(11 + 5);
    expect(payload.knowledge_bases.alpha.chunk_count).toBe(4);
    expect(payload.knowledge_bases.beta.file_count).toBe(1);
    expect(payload.knowledge_bases.beta.total_bytes_indexed).toBe(100);
    expect(payload.knowledge_bases.beta.chunk_count).toBe(3);

    expect(payload.embedding).toEqual({
      provider: 'huggingface',
      model: 'BAAI/bge-small-en-v1.5',
      dim: 384,
      index_type: 'flat',
      index_factory: 'Flat',
    });
    expect(payload.index_path).toBe(process.env.FAISS_INDEX_PATH);
    expect(payload.last_index_update.status).toBe('never_run');
    expect(payload.last_index_update.model_id).toBe('huggingface__BAAI-bge-small-en-v1.5');
    // Issue #1193 — must match the real build info, not a hardcoded literal.
    const buildInfo = readBuildInfo();
    expect(payload.server.version).toBe(buildInfo.version);
    expect(payload.server.commit).toBe(buildInfo.commit);
    expect(typeof payload.server.uptime_ms).toBe('number');
    expect(payload.server.uptime_ms).toBeGreaterThanOrEqual(0);
  });

  it('handleKbStats with knowledge_base_name returns only that KB and asserts chunk_count', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.mkdir(path.join(tempDir, 'beta'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'aaa');
    await fsp.writeFile(path.join(tempDir, 'beta', 'b.md'), 'bbbb');

    getStatsMock.mockReturnValue({
      totalChunks: 9,
      // chunk_count for `alpha` must come straight from this map even though
      // there is also a `beta` entry — kb_stats with a name MUST scope.
      chunkCountsByKb: { alpha: 5, beta: 4 },
      dim: 768,
    });

    const server = await freshServer();
    const result = await server['handleKbStats']({ knowledge_base_name: 'alpha' });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text);
    expect(Object.keys(payload.knowledge_bases)).toEqual(['alpha']);
    expect(payload.knowledge_bases.alpha.chunk_count).toBe(5);
    expect(payload.knowledge_bases.alpha.file_count).toBe(1);
    expect(payload.knowledge_bases.alpha.total_bytes_indexed).toBe(3);
    expect(payload.embedding.dim).toBe(768);
  });

  it('handleKbStats returns 0 chunk_count for a KB with no docs in the index', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'newkb'));
    await fsp.writeFile(path.join(tempDir, 'newkb', 'untouched.md'), 'data');

    getStatsMock.mockReturnValue({
      totalChunks: 0,
      chunkCountsByKb: {},
      dim: null,
    });

    const server = await freshServer();
    const result = await server['handleKbStats']({});
    const payload = JSON.parse(result.content[0].text);
    expect(payload.knowledge_bases.newkb.chunk_count).toBe(0);
    expect(payload.knowledge_bases.newkb.last_updated_at).toBeNull();
    expect(payload.embedding.dim).toBeNull();
  });

  it('handleKbStats includes remote transport counters when HTTP mode is active (#430)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'aaa');

    const remoteTransportStats = {
      transport: 'http' as const,
      sessions_opened: 2,
      sessions_closed: 1,
      current_sessions: 1,
      in_flight_requests: 3,
      requests_total: 8,
      response_status_buckets: {
        '1xx': 0,
        '2xx': 5,
        '3xx': 0,
        '4xx': 2,
        '5xx': 1,
      },
      auth_failures: 1,
      origin_denials: 1,
      host_denials: 0,
      last_error: {
        at: '2026-05-20T07:00:00.000Z',
        message: 'socket parse error',
      },
    };

    const server = await freshServer();
    server['transportMode'] = 'http';
    server['httpHost'] = {
      getRuntimeStats: () => remoteTransportStats,
    } as any;

    const result = await server['handleKbStats']({});

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text);
    expect(payload.remote_transport).toEqual(remoteTransportStats);
  });

  it('handleMetricsExport renders production stats with remote transport counters', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'aaa');

    getStatsMock.mockReturnValue({
      totalChunks: 2,
      chunkCountsByKb: { alpha: 2 },
      dim: 384,
    });

    const server = await freshServer();
    server['transportMode'] = 'http';
    server['httpHost'] = {
      getRuntimeStats: () => ({
        transport: 'http' as const,
        sessions_opened: 1,
        sessions_closed: 0,
        current_sessions: 1,
        in_flight_requests: 0,
        requests_total: 3,
        response_status_buckets: {
          '1xx': 0,
          '2xx': 2,
          '3xx': 0,
          '4xx': 1,
          '5xx': 0,
        },
        auth_failures: 1,
        origin_denials: 0,
        host_denials: 0,
        last_error: null,
      }),
    } as any;

    const text = await server['handleMetricsExport']();

    expect(text).toContain('kb_knowledge_base_chunks{kb="alpha"} 2');
    expect(text).toContain('# TYPE kb_remote_transport_requests counter');
    expect(text).toContain('kb_remote_transport_requests_total 3');
    expect(text.endsWith('# EOF\n')).toBe(true);
  });

  it('handleKbStats with unknown knowledge_base_name returns KB_NOT_FOUND error', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));

    const server = await freshServer();
    const result = await server['handleKbStats']({ knowledge_base_name: 'doesnotexist' });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(payload.error.message).toContain('doesnotexist');
  });

  it('handleKbStats derives last_updated_at from the most recent file mtime under <kb>/.index/', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'a.md'), 'x');
    const sidecarDir = path.join(tempDir, 'alpha', '.index');
    await fsp.mkdir(sidecarDir, { recursive: true });
    const sidecar = path.join(sidecarDir, 'a.md');
    await fsp.writeFile(sidecar, 'somehash');
    // Pin a known mtime so the assertion is exact.
    const fixedMs = 1_700_000_000_000;
    await fsp.utimes(sidecar, fixedMs / 1000, fixedMs / 1000);

    const server = await freshServer();
    const result = await server['handleKbStats']({ knowledge_base_name: 'alpha' });
    const payload = JSON.parse(result.content[0].text);
    expect(payload.knowledge_bases.alpha.last_updated_at).toBe(
      new Date(fixedMs).toISOString(),
    );
  });

  // --- ingest tools (#51) ---------------------------------------------------

  it('handleAddDocument writes content and updates that KB immediately', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const notify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n\nHello ingest.',
    });

    expect(result.isError).toBeUndefined();
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    await expect(fsp.readFile(documentPath, 'utf-8')).resolves.toBe('# New note\n\nHello ingest.');
    expect(updateIndexMock).toHaveBeenCalledWith('alpha');
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toMatchObject({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      absolute_path: documentPath,
      indexed: true,
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('RFC 022: add_document under a held lock is accepted, then one coalesced background refresh indexes it once the lock frees', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockResolvedValue(undefined);
    const modelDir = path.join(process.env.FAISS_INDEX_PATH as string, 'models', 'huggingface__BAAI-bge-small-en-v1.5');
    const server = await freshServer();
    const { withWriteLock } = await import('./write-lock.js');

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const gotLock = new Promise<void>((resolve) => { acquired = resolve; });
    const holder = withWriteLock(modelDir, async () => { acquired(); await held; });
    await gotLock;

    const first = await server['handleAddDocument']({ knowledge_base_name: 'alpha', path: 'a.md', content: 'one' });
    const second = await server['handleAddDocument']({ knowledge_base_name: 'alpha', path: 'b.md', content: 'two' });
    const firstPayload = JSON.parse(first.content[0].text);
    const secondPayload = JSON.parse(second.content[0].text);
    expect(first.isError).toBeUndefined();
    expect(firstPayload).toMatchObject({ indexed: false, index_status: { refresh_mode: 'background', state: 'queued' } });
    // The second add found our own background refresh already running.
    expect(secondPayload.index_status.state).toBe('refreshing');
    await expect(fsp.readFile(path.join(tempDir, 'alpha', 'a.md'), 'utf-8')).resolves.toBe('one');
    await expect(fsp.readFile(path.join(tempDir, 'alpha', 'b.md'), 'utf-8')).resolves.toBe('two');
    expect(updateIndexMock).not.toHaveBeenCalled();

    release();
    await holder;
    await server['mutationRefresh'].idle();
    // Run 1 started with the first add; the second add's bit queued exactly one follow-up.
    expect(updateIndexMock).toHaveBeenCalledTimes(2);
    expect(updateIndexMock.mock.calls).toEqual([[undefined], [undefined]]);
    // The lock is not left held.
    await withWriteLock(modelDir, async () => undefined, { retries: 0 });
  }, 30_000);

  it('RFC 022: an add that lands while a mutation refresh is mid-updateIndex queues exactly one follow-up run', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const server = await freshServer();
    const manager = await server['managers'].getOrCreate('huggingface__BAAI-bge-small-en-v1.5');
    // A refresh that has taken the lock and is parked inside updateIndex.
    const gates: Array<() => void> = [];
    updateIndexMock.mockImplementation(() => new Promise<void>((resolve) => { gates.push(resolve); }));
    server['mutationRefresh'].trigger(manager.modelDir, () => server['refreshModelWhenLockFree'](manager));
    for (let i = 0; i < 200 && gates.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(gates).toHaveLength(1);

    // The lock is held by that run: the add degrades to pending and joins it as `refreshing`.
    const added = await server['handleAddDocument']({ knowledge_base_name: 'alpha', path: 'late.md', content: 'late' });
    expect(JSON.parse(added.content[0].text)).toMatchObject({
      indexed: false,
      index_status: { refresh_mode: 'background', state: 'refreshing' },
    });
    expect(server['mutationRefresh'].hasPending(manager.modelDir)).toBe(true);
    expect(updateIndexMock).toHaveBeenCalledTimes(1);

    gates[0]();
    for (let i = 0; i < 200 && gates.length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(gates).toHaveLength(2);
    gates[1]();
    await server['mutationRefresh'].idle();
    expect(updateIndexMock.mock.calls).toEqual([[undefined], [undefined]]);
    await expect(fsp.readFile(path.join(tempDir, 'alpha', 'late.md'), 'utf-8')).resolves.toBe('late');
  }, 30_000);

  it('RFC 022: a failed background refresh is re-armed once, and shutdown abandons new background work', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const server = await freshServer();
    const manager = await server['managers'].getOrCreate('huggingface__BAAI-bge-small-en-v1.5');
    updateIndexMock.mockReset();
    updateIndexMock.mockRejectedValueOnce(new Error('transient')).mockResolvedValue(undefined);
    await server['refreshModelWhenLockFree'](manager);
    expect(updateIndexMock).toHaveBeenCalledTimes(2);

    // A second consecutive failure surfaces (and is logged by the coordinator) instead of looping.
    updateIndexMock.mockReset();
    updateIndexMock.mockRejectedValue(new Error('persistent'));
    await expect(server['refreshModelWhenLockFree'](manager)).rejects.toThrow('persistent');
    expect(updateIndexMock).toHaveBeenCalledTimes(2);

    // After shutdown began, nothing new is scheduled or started.
    updateIndexMock.mockReset();
    server['mutationRefreshStopped'] = true;
    expect(server['scheduleMutationRefresh'](manager)).toBe('queued');
    await server['mutationRefresh'].idle();
    await expect(server['refreshModelWhenLockFree'](manager)).rejects.toThrow('shutting down');
    expect(updateIndexMock).not.toHaveBeenCalled();
  }, 30_000);

  it('RFC 022: a lock-waiting mutation refresh does not make async-mode reads park on it', async () => {
    await setRetrieveEnv(); // no committed `index` pointer
    process.env.KB_RETRIEVE_REFRESH_MODE = 'async';
    hasLoadedIndexMock.mockReturnValue(false);
    const modelDir = path.join(process.env.FAISS_INDEX_PATH as string, 'models', 'huggingface__BAAI-bge-small-en-v1.5');
    await fsp.mkdir(path.join(process.env.KNOWLEDGE_BASES_ROOT_DIR as string, 'alpha'), { recursive: true });
    const server = await freshServer();
    const { withWriteLock } = await import('./write-lock.js');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const gotLock = new Promise<void>((resolve) => { acquired = resolve; });
    const holder = withWriteLock(modelDir, async () => { acquired(); await held; });
    await gotLock;
    try {
      const added = await server['handleAddDocument']({ knowledge_base_name: 'alpha', path: 'a.md', content: 'a' });
      expect(JSON.parse(added.content[0].text).indexed).toBe(false);
      const started = Date.now();
      const read = await server['handleRetrieveKnowledge']({ query: 'q' });
      // Fails fast with the lock error (as before RFC 022) instead of waiting for the holder.
      expect(read.isError).toBe(true);
      expect(read.content[0].text).toContain('REFRESH_LOCK_BUSY');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      release();
      await holder;
      await server['shutdown']();
    }
  }, 40_000);

  it('handleAddDocument sends resource list notifications through the HTTP host in HTTP mode', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const rootNotify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    const hostNotify = jest.fn().mockResolvedValue(undefined);
    server['transportMode'] = 'http';
    server['httpHost'] = { notifyResourceListChanged: hostNotify };

    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/http.md',
      content: '# HTTP\n',
    });

    expect(result.isError).toBeUndefined();
    expect(hostNotify).toHaveBeenCalledTimes(1);
    expect(rootNotify).not.toHaveBeenCalled();
  });

  it('handleAddDocument sends resource list notifications through the SSE host in SSE mode', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const rootNotify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    const hostNotify = jest.fn().mockResolvedValue(undefined);
    server['transportMode'] = 'sse';
    server['sseHost'] = { notifyResourceListChanged: hostNotify };

    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/sse.md',
      content: '# SSE\n',
    });

    expect(result.isError).toBeUndefined();
    expect(hostNotify).toHaveBeenCalledTimes(1);
    expect(rootNotify).not.toHaveBeenCalled();
  });

  it('handleAddDocument does not notify resources/list_changed for an overwrite', async () => {
    const tempDir = await setRetrieveEnv();
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'existing.md');
    await fsp.mkdir(path.dirname(documentPath), { recursive: true });
    await fsp.writeFile(documentPath, 'old content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const notify = jest.spyOn(server['mcp'], 'sendResourceListChanged');

    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/existing.md',
      content: 'new content',
    });

    expect(result.isError).toBeUndefined();
    await expect(fsp.readFile(documentPath, 'utf-8')).resolves.toBe('new content');
    expect(updateIndexMock).toHaveBeenCalledWith('alpha');
    expect(notify).not.toHaveBeenCalled();
  });

  it('handleAddDocument removes a new file when indexing fails after the write', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockRejectedValue(new Error('index boom'));

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    });

    expect(result.isError).toBe(true);
    expect(updateIndexMock).toHaveBeenCalledWith('alpha');
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    await expect(exists(documentPath)).resolves.toBe(false);
    await expect(exists(path.dirname(documentPath))).resolves.toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toMatchObject({
      error: {
        code: 'INTERNAL',
        rollback: {
          attempted: true,
          succeeded: true,
          message: 'removed newly written document',
        },
      },
    });
    expect(payload.error.message).toContain('index boom');
  });

  it('handleAddDocument restores overwritten content when indexing fails after the write', async () => {
    const tempDir = await setRetrieveEnv();
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'existing.md');
    await fsp.mkdir(path.dirname(documentPath), { recursive: true });
    await fsp.writeFile(documentPath, 'old content');
    await fsp.chmod(documentPath, 0o640);
    updateIndexMock.mockRejectedValue(new Error('index boom'));

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/existing.md',
      content: 'new content',
    });

    expect(result.isError).toBe(true);
    await expect(fsp.readFile(documentPath, 'utf-8')).resolves.toBe('old content');
    const stat = await fsp.stat(documentPath);
    expect(stat.mode & 0o777).toBe(0o640);
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toMatchObject({
      error: {
        rollback: {
          attempted: true,
          succeeded: true,
          message: 'restored previous document content',
        },
      },
    });
    expect(payload.error.message).toContain('index boom');
  });

  it('handleAddDocument reloads the previous FAISS state when indexing mutates memory but does not save', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockRejectedValueOnce(new Error('save boom'));
    getLastIndexUpdateSummaryMock.mockReturnValue({
      status: 'failed',
      scope: null,
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 1,
      files_changed: 1,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 1,
      chunks_added: 1,
      index_mutated: true,
      saved: false,
      sidecars_written: false,
      failure_count: 1,
      failures: [],
    });

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    });

    expect(result.isError).toBe(true);
    expect(updateIndexMock).toHaveBeenCalledTimes(1);
    expect(updateIndexMock).toHaveBeenCalledWith('alpha');
    expect(reloadPersistedIndexMock).toHaveBeenCalledTimes(1);
    await expect(exists(path.join(tempDir, 'alpha', 'notes', 'new.md'))).resolves.toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.rollback).toMatchObject({
      attempted: true,
      succeeded: true,
      message: 'removed newly written document; reloaded previous FAISS index state',
    });
  });

  it('handleAddDocument force-rebuilds FAISS when indexing saved before failing sidecar writes', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock
      .mockRejectedValueOnce(new Error('sidecar boom'))
      .mockResolvedValueOnce(undefined);
    getLastIndexUpdateSummaryMock.mockReturnValue({
      status: 'failed',
      scope: null,
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 1,
      files_changed: 1,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 1,
      chunks_added: 1,
      index_mutated: true,
      saved: true,
      sidecars_written: false,
      failure_count: 1,
      failures: [],
    });

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    });

    expect(result.isError).toBe(true);
    expect(updateIndexMock).toHaveBeenNthCalledWith(1, 'alpha');
    expect(updateIndexMock).toHaveBeenNthCalledWith(2, undefined, { force: true });
    expect(reloadPersistedIndexMock).not.toHaveBeenCalled();
    await expect(exists(path.join(tempDir, 'alpha', 'notes', 'new.md'))).resolves.toBe(false);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.rollback).toMatchObject({
      attempted: true,
      succeeded: true,
      message: 'removed newly written document; rebuilt FAISS index from rolled-back files',
    });
  });

  it('handleAddDocument reports rollback failure when cleanup cannot remove the new file', async () => {
    const tempDir = await setRetrieveEnv();
    const notesDir = path.join(tempDir, 'alpha', 'notes');
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockImplementationOnce(async () => {
      await fsp.chmod(notesDir, 0o500);
      throw new Error('index boom');
    });

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: 'new content',
    });

    await fsp.chmod(notesDir, 0o700);
    expect(result.isError).toBe(true);
    await expect(fsp.readFile(path.join(notesDir, 'new.md'), 'utf-8')).resolves.toBe('new content');
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.message).toContain('index boom');
    expect(payload.error.rollback).toMatchObject({
      attempted: true,
      succeeded: false,
    });
    expect(payload.error.rollback.message).toBeTruthy();
  });

  it('handleAddDocument rejects path traversal and does not update the index', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'alpha',
      path: '../escape.md',
      content: 'nope',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('VALIDATION');
    expect(payload.error.message).toContain('escapes KB root');
    await expect(exists(path.join(tempDir, 'escape.md'))).resolves.toBe(false);
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleAddDocument returns KB_NOT_FOUND for a missing KB', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleAddDocument']({
      knowledge_base_name: 'missing',
      path: 'doc.md',
      content: 'nope',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleDeleteDocument removes the file and hash sidecar without re-indexing', async () => {
    const tempDir = await setRetrieveEnv();
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'old.md');
    const sidecarPath = path.join(tempDir, 'alpha', '.index', 'notes', 'old.md');
    await fsp.mkdir(path.dirname(documentPath), { recursive: true });
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(documentPath, 'old');
    await fsp.writeFile(sidecarPath, 'hash');

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const notify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    const result = await server['handleDeleteDocument']({
      knowledge_base_name: 'alpha',
      path: 'notes/old.md',
    });

    expect(result.isError).toBeUndefined();
    await expect(exists(documentPath)).resolves.toBe(false);
    await expect(exists(sidecarPath)).resolves.toBe(false);
    expect(updateIndexMock).not.toHaveBeenCalled();
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toMatchObject({
      knowledge_base_name: 'alpha',
      path: 'notes/old.md',
      absolute_path: documentPath,
      sidecar_path: sidecarPath,
      deleted: true,
    });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('handleDeleteDocument rejects path traversal and leaves files intact', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const siblingPath = path.join(tempDir, 'escape.md');
    await fsp.writeFile(siblingPath, 'keep');

    const server = await freshServer();
    const result = await server['handleDeleteDocument']({
      knowledge_base_name: 'alpha',
      path: '../escape.md',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('VALIDATION');
    expect(payload.error.message).toContain('escapes KB root');
    await expect(fsp.readFile(siblingPath, 'utf-8')).resolves.toBe('keep');
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleDeleteDocument returns KB_NOT_FOUND for a missing KB', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleDeleteDocument']({
      knowledge_base_name: 'missing',
      path: 'doc.md',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleReindexKnowledgeBase forces a scoped KB update', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const notify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    const result = await server['handleReindexKnowledgeBase']({
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBeUndefined();
    expect(updateIndexMock).toHaveBeenCalledWith('alpha', { force: true, onProgress: expect.any(Function) });
    const payload = JSON.parse(result.content[0].text);
    // The rebuild always covers every KB (FAISS has no per-vector delete),
    // so the response advertises scope: 'global' even when a KB name was
    // passed. The KB name is preserved as a caller-provided echo.
    expect(payload).toEqual({ knowledge_base_name: 'alpha', reindexed: true, scope: 'global' });
    expect(notify).not.toHaveBeenCalled();
  });

  it('handleReindexKnowledgeBase reports the lock holder when REFRESH_LOCK_BUSY (RFC 022 M0)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const server = await freshServer();
    const { withWriteLock } = await import('./write-lock.js');
    const modelDir = path.join(
      process.env.FAISS_INDEX_PATH as string,
      'models',
      'huggingface__BAAI-bge-small-en-v1.5',
    );

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const lockTaken = new Promise<void>((resolve) => { acquired = resolve; });
    const holder = withWriteLock(modelDir, async () => {
      acquired();
      await held;
    });
    await lockTaken;
    try {
      const result = await server['handleReindexKnowledgeBase']({ knowledge_base_name: 'alpha' });
      expect(result.isError).toBe(true);
      const payload = JSON.parse(result.content[0].text);
      expect(payload.error.code).toBe('REFRESH_LOCK_BUSY');
      expect(payload.error.lock_holder.owner).toMatchObject({ pid: process.pid, pid_alive: true });
      expect(updateIndexMock).not.toHaveBeenCalled();
    } finally {
      release();
      await holder;
    }
  }, 30_000);

  it('handleReindexKnowledgeBase notifies when the resource listing changed since the last snapshot', async () => {
    const tempDir = await setRetrieveEnv();
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    await server['refreshResourceListFingerprint']();
    const notify = jest.spyOn(server['mcp'], 'sendResourceListChanged');
    await fsp.mkdir(path.dirname(documentPath), { recursive: true });
    await fsp.writeFile(documentPath, '# New\n');

    const result = await server['handleReindexKnowledgeBase']({
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBeUndefined();
    expect(updateIndexMock).toHaveBeenCalledWith('alpha', { force: true, onProgress: expect.any(Function) });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('handleReindexKnowledgeBase forces a global update when no KB is named', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const result = await server['handleReindexKnowledgeBase']({});

    expect(result.isError).toBeUndefined();
    expect(updateIndexMock).toHaveBeenCalledWith(undefined, { force: true, onProgress: expect.any(Function) });
    const payload = JSON.parse(result.content[0].text);
    expect(payload).toEqual({ knowledge_base_name: null, reindexed: true, scope: 'global' });
  });

  it('handleReindexKnowledgeBase rejects path-like KB names', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleReindexKnowledgeBase']({
      knowledge_base_name: '../alpha',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleReindexKnowledgeBase returns KB_NOT_FOUND for a missing KB', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleReindexKnowledgeBase']({
      knowledge_base_name: 'missing',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('KB_NOT_FOUND');
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('handleListKnowledgeBases surfaces readdir errors as { isError: true } naming the failure', async () => {
    const missingDir = path.join(os.tmpdir(), `kb-server-missing-${Date.now()}-${Math.random()}`);
    process.env.KNOWLEDGE_BASES_ROOT_DIR = missingDir;
    process.env.FAISS_INDEX_PATH = path.join(missingDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListKnowledgeBases']();

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error.code).toBe('INTERNAL');
    // readdir on a non-existent path emits ENOENT; the handler must surface
    // enough of the underlying failure to be actionable by the caller.
    expect(payload.error.message).toMatch(/ENOENT|no such file/i);
  });

  // --- MCP Resources (#49) --------------------------------------------------

  it('resources/list returns kb:// URIs across multiple KBs for ingestable files', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-list-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'beta'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'guide.md'), '# Guide\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'notes.txt'), 'notes\n');
    await fsp.writeFile(path.join(tempDir, 'beta', 'paper.pdf'), Buffer.from('%PDF-1.4\n'));
    await fsp.writeFile(path.join(tempDir, 'beta', 'page.html'), '<h1>Page</h1>');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListResources']();

    expect(result.resources.map((resource: { uri: string }) => resource.uri).sort()).toEqual([
      'kb://alpha/docs/guide.md',
      'kb://alpha/notes.txt',
      'kb://beta/page.html',
    ]);
    expect(result.resources.find((resource: { uri: string }) => resource.uri === 'kb://alpha/docs/guide.md')).toMatchObject({
      name: 'docs/guide.md',
      mimeType: 'text/markdown',
    });
    expect(result.resources.find((resource: { uri: string }) => resource.uri === 'kb://beta/page.html')).toMatchObject({
      mimeType: 'text/html',
    });
    expect(result.resources.map((resource: { uri: string }) => resource.uri)).not.toContain(
      'kb://beta/paper.pdf',
    );
  });

  it('resources/list supports KB and prefix filters with cursor pagination', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-page-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'alpha', 'notes'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'beta', 'docs'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'guide.md'), '# Guide\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'glossary.md'), '# Glossary\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'plan.md'), '# Plan\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'notes', 'general.md'), '# General\n');
    await fsp.writeFile(path.join(tempDir, 'beta', 'docs', 'guide.md'), '# Beta\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const firstPage = await server['handleListResources']({
      kbName: 'alpha',
      prefix: 'docs/g',
      limit: 1,
    });

    expect(firstPage.resources.map((resource: { uri: string }) => resource.uri)).toEqual([
      'kb://alpha/docs/glossary.md',
    ]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));

    const secondPage = await server['handleListResources']({ cursor: firstPage.nextCursor });

    expect(secondPage.resources.map((resource: { uri: string }) => resource.uri)).toEqual([
      'kb://alpha/docs/guide.md',
    ]);
    expect(secondPage.nextCursor).toBeUndefined();
  });

  it('resources/list keeps full listing as the no-parameter default', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-default-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'beta', 'docs'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'a.md'), '# A\n');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'b.md'), '# B\n');
    await fsp.writeFile(path.join(tempDir, 'beta', 'docs', 'c.md'), '# C\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListResources']();

    expect(result.resources.map((resource: { uri: string }) => resource.uri).sort()).toEqual([
      'kb://alpha/docs/a.md',
      'kb://alpha/docs/b.md',
      'kb://beta/docs/c.md',
    ]);
    expect(result.nextCursor).toBeUndefined();
  });

  it('resources/list paginates the unfiltered listing across KB boundaries', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-unfiltered-page-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'beta', 'docs'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'a.md'), '# A\n');
    await fsp.writeFile(path.join(tempDir, 'beta', 'docs', 'b.md'), '# B\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const firstPage = await server['handleListResources']({ limit: 1 });

    expect(firstPage.resources.map((resource: { uri: string }) => resource.uri)).toEqual([
      'kb://alpha/docs/a.md',
    ]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));

    const secondPage = await server['handleListResources']({ cursor: firstPage.nextCursor });

    expect(secondPage.resources.map((resource: { uri: string }) => resource.uri)).toEqual([
      'kb://beta/docs/b.md',
    ]);
    expect(secondPage.nextCursor).toBeUndefined();
  });

  it('resources/list rejects client-forged cursors with unsafe filters', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-forged-cursor-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'safe.md'), '# Safe\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const forgedCursor = `kbres1.${Buffer.from(JSON.stringify({
      v: 1,
      offset: 0,
      kbName: '../outside',
      prefix: '',
      limit: 10,
    }), 'utf-8').toString('base64url')}`;

    await expect(server['handleListResources']({ cursor: forgedCursor })).rejects.toThrow(
      /invalid resources\/list cursor/,
    );
  });

  it('resources/read returns markdown text for an existing file', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-read-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'onboarding.md'), '# Onboarding\n\nWelcome.\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleReadResource']('kb://alpha/docs/onboarding.md');

    expect(result.contents).toEqual([
      {
        uri: 'kb://alpha/docs/onboarding.md',
        mimeType: 'text/markdown',
        text: '# Onboarding\n\nWelcome.\n',
      },
    ]);
  });

  it('resources/read returns PDF bytes as a base64 blob', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-pdf-'));
    const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x0a, 0xff]);
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'paper.pdf'), pdfBytes);

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';
    process.env.INGEST_EXTRA_EXTENSIONS = '.pdf';

    const server = await freshServer();
    const listResult = await server['handleListResources']();
    expect(listResult.resources).toContainEqual({
      uri: 'kb://alpha/paper.pdf',
      name: 'paper.pdf',
      description: 'Document in knowledge base "alpha"',
      mimeType: 'application/pdf',
    });

    const result = await server['handleReadResource']('kb://alpha/paper.pdf');

    expect(result.contents).toHaveLength(1);
    const content = result.contents[0];
    expect(content.uri).toBe('kb://alpha/paper.pdf');
    expect(content.mimeType).toBe('application/pdf');
    expect('blob' in content ? content.blob : undefined).toBe(pdfBytes.toString('base64'));
    expect('text' in content ? content.text : undefined).toBeUndefined();
  });

  it('resources/list and resources/read honor ingest filters and quarantine state', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-ingest-policy-'));
    const kbPath = path.join(tempDir, 'alpha');
    await fsp.mkdir(path.join(kbPath, 'docs'), { recursive: true });
    await fsp.mkdir(path.join(kbPath, 'drafts'), { recursive: true });
    await fsp.mkdir(path.join(kbPath, 'logs'), { recursive: true });
    await fsp.writeFile(path.join(kbPath, 'docs', 'guide.md'), '# Guide\n');
    await fsp.writeFile(path.join(kbPath, 'docs', 'quarantined.md'), '# Broken\n');
    await fsp.writeFile(path.join(kbPath, 'drafts', 'hidden.md'), '# Draft\n');
    await fsp.writeFile(path.join(kbPath, 'logs', 'today.md'), '# Logs\n');
    await fsp.writeFile(path.join(kbPath, 'paper.pdf'), Buffer.from('%PDF-1.4\n'));
    await fsp.symlink('../docs/guide.md', path.join(kbPath, 'drafts', 'guide-link.md'));
    const { recordIngestFailure } = await import('./ingest-quarantine.js');
    await recordIngestFailure({
      kbPath,
      relativePath: 'docs/quarantined.md',
      error: new Error('loader rejected file'),
    });
    // Issue #1258 — one model's provider failure is not a property of the
    // document: it stays listed and readable.
    await fsp.writeFile(path.join(kbPath, 'docs', 'model-timeout.md'), '# Timeout\n');
    const { KBError } = await import('./errors.js');
    await recordIngestFailure({
      kbPath,
      relativePath: 'docs/model-timeout.md',
      error: new KBError('PROVIDER_TIMEOUT', 'embedding provider timed out'),
      modelId: 'openai__candidate',
    });

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';
    process.env.INGEST_EXCLUDE_PATHS = 'drafts/**';

    const server = await freshServer();
    const result = await server['handleListResources']();
    const uris = result.resources.map((resource: { uri: string }) => resource.uri).sort();

    expect(uris).toEqual(['kb://alpha/docs/guide.md', 'kb://alpha/docs/model-timeout.md']);
    await expect(server['handleReadResource']('kb://alpha/docs/guide.md')).resolves.toMatchObject({
      contents: [{ uri: 'kb://alpha/docs/guide.md', text: '# Guide\n' }],
    });
    await expect(server['handleReadResource']('kb://alpha/docs/model-timeout.md')).resolves.toMatchObject({
      contents: [{ uri: 'kb://alpha/docs/model-timeout.md', text: '# Timeout\n' }],
    });
    await expect(server['handleReadResource']('kb://alpha/docs/quarantined.md')).rejects.toThrow(
      /resource quarantined by ingest pipeline: "docs\/quarantined\.md"/,
    );
    await expect(server['handleReadResource']('kb://alpha/drafts/hidden.md')).rejects.toThrow(
      /resource excluded by ingest filters: "drafts\/hidden\.md"/,
    );
    await expect(server['handleReadResource']('kb://alpha/drafts/guide-link.md')).rejects.toThrow(
      /resource excluded by ingest filters: "drafts\/guide-link\.md"/,
    );
    await expect(server['handleReadResource']('kb://alpha/logs/today.md')).rejects.toThrow(
      /resource excluded by ingest filters: "logs\/today\.md"/,
    );
    await expect(server['handleReadResource']('kb://alpha/paper.pdf')).rejects.toThrow(
      /resource excluded by ingest filters: "paper\.pdf"/,
    );
  });

  it('resources/list and resources/read round-trip filenames with reserved URI characters', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-reserved-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'issues'), { recursive: true });
    // Filenames covering reserved chars `decodeURI` would leave literal:
    //   `#` (%23), `?` (%3F), `&` (%26), `+` (%2B), `=` (%3D), space (%20)
    const filename = 'bug#42 &v=2+rev?.md';
    await fsp.writeFile(path.join(tempDir, 'alpha', 'issues', filename), '# Reserved\n');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const listResult = await server['handleListResources']();
    const entry = listResult.resources.find((resource: { uri: string }) =>
      resource.uri.includes('issues/'),
    );
    expect(entry).toBeDefined();
    // The list URI must be percent-encoded so MCP clients can use it as-is.
    expect(entry!.uri).toBe(
      `kb://alpha/issues/${encodeURIComponent(filename)}`,
    );

    const readResult = await server['handleReadResource'](entry!.uri);
    expect(readResult.contents).toEqual([
      {
        uri: entry!.uri,
        mimeType: 'text/markdown',
        text: '# Reserved\n',
      },
    ]);
  });

  it('resources/read rejects a non-existent file with a clean error', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-missing-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    await expect(server['handleReadResource']('kb://alpha/missing.md')).rejects.toThrow(
      /path not found: "missing\.md"/,
    );
  });

  it.each([
    ['plain parent traversal', 'kb://alpha/../secret.md'],
    ['absolute path payload', 'kb://alpha//etc/passwd'],
    ['encoded parent traversal', 'kb://alpha/%2E%2E/secret.md'],
    ['encoded slash traversal', 'kb://alpha/..%2Fsecret.md'],
    ['encoded absolute path', 'kb://alpha/%2Fetc%2Fpasswd'],
  ])('resources/read rejects %s', async (_label, uri) => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-traversal-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'safe.md'), 'safe');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    await expect(server['handleReadResource'](uri)).rejects.toThrow(/path escapes KB root/);
  });

  it('resources/list excludes dot-prefixed files and directories', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-resources-dot-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', '.faiss'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'alpha', '.index'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'alpha', 'docs'), { recursive: true });
    await fsp.mkdir(path.join(tempDir, '.hidden-root'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'visible.md'), 'visible');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'docs', 'guide.md'), 'guide');
    await fsp.writeFile(path.join(tempDir, 'alpha', '.reindex-trigger'), '');
    await fsp.writeFile(path.join(tempDir, 'alpha', '.faiss', 'hidden.md'), 'hidden');
    await fsp.writeFile(path.join(tempDir, 'alpha', '.index', 'hidden.md'), 'hidden');
    await fsp.writeFile(path.join(tempDir, 'alpha', '.hidden.md'), 'hidden');
    await fsp.writeFile(path.join(tempDir, '.hidden-root', 'hidden.md'), 'hidden');

    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    process.env.FAISS_INDEX_PATH = path.join(tempDir, '.faiss');
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_API_KEY = 'test-key';

    const server = await freshServer();
    const result = await server['handleListResources']();
    const uris = result.resources.map((resource: { uri: string }) => resource.uri).sort();

    expect(uris).toEqual([
      'kb://alpha/docs/guide.md',
      'kb://alpha/visible.md',
    ]);
    expect(uris.join('\n')).not.toContain('.faiss');
    expect(uris.join('\n')).not.toContain('.index');
    expect(uris.join('\n')).not.toContain('.reindex-trigger');
    expect(uris.join('\n')).not.toContain('.hidden');
  });

  // --- handleFindRelated (#1133) --------------------------------------------

  it('handleFindRelated resolves a seed chunk id and returns semantically similar chunks (excluding the seed)', async () => {
    await setRetrieveEnv();
    const seed = {
      pageContent: 'deploy rollback seed text',
      metadata: {
        knowledgeBase: 'alpha',
        relativePath: 'alpha/docs/deploy.md',
        loc: { lines: { from: 1, to: 4 } },
        chunkIndex: 0,
      },
    };
    findChunkByReferenceMock.mockReturnValue(seed);
    // similaritySearch returns the seed itself (dropped by default) plus a
    // genuinely related chunk that must survive into the response.
    similaritySearchMock.mockResolvedValue([
      { ...seed, score: 0.01 },
      {
        pageContent: 'adjacent deploy note',
        metadata: {
          knowledgeBase: 'alpha',
          relativePath: 'alpha/docs/other.md',
          loc: { lines: { from: 9, to: 12 } },
          chunkIndex: 0,
        },
        score: 0.42,
      },
    ]);

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'alpha/docs/deploy.md#L1-L4',
      k: 1,
    });

    expect(result.isError).toBeUndefined();
    // The seed reference was parsed and resolved against the loaded index.
    expect(findChunkByReferenceMock).toHaveBeenCalledWith(expect.objectContaining({
      knowledgeBase: 'alpha',
      kbRelativePath: 'docs/deploy.md',
      lineFrom: 1,
      lineTo: 4,
    }));
    // The search runs on the seed's own text, scoped to the seed KB by default,
    // and over-fetches by one (k + 1) so the excluded seed leaves k results.
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'deploy rollback seed text',
      2,
      2,
      'alpha',
      undefined,
      expect.any(Object),
      { noCache: false },
    );
    const payload = JSON.parse(result.content[0].text) as {
      schema_version: string;
      seed: { chunk_id: string };
      scoped_kb: string;
      include_self: boolean;
      results: Array<{ chunk_id: string; content: string }>;
    };
    expect(payload.schema_version).toBe('kb.related.v1');
    expect(payload.seed.chunk_id).toBe('alpha/docs/deploy.md#L1-L4');
    expect(payload.scoped_kb).toBe('alpha');
    expect(payload.include_self).toBe(false);
    expect(payload.results).toEqual([
      expect.objectContaining({
        chunk_id: 'alpha/docs/other.md#L9-L12',
        content: 'adjacent deploy note',
      }),
    ]);
  });

  it('handleFindRelated returns KB_NOT_FOUND when no indexed chunk matches the seed', async () => {
    await setRetrieveEnv();
    findChunkByReferenceMock.mockReturnValue(null);

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'kb://alpha/docs/deploy.md#L1-L4',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('KB_NOT_FOUND');
    expect(result.content[0].text).toContain("no indexed chunk matched 'kb://alpha/docs/deploy.md#L1-L4'");
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('handleFindRelated rejects a bare <kb>/<path> location with VALIDATION (not a single chunk)', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleFindRelated']({ chunk_id: 'alpha/docs/deploy.md' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('VALIDATION');
    expect(findChunkByReferenceMock).not.toHaveBeenCalled();
  });

  it('handleFindRelated rejects knowledge_base_name + all_kbs with VALIDATION', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'alpha/docs/deploy.md#L1-L4',
      knowledge_base_name: 'alpha',
      all_kbs: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('VALIDATION');
    expect(findChunkByReferenceMock).not.toHaveBeenCalled();
  });

  it('handleFindRelated with all_kbs searches every KB (undefined scope) and include_self keeps the seed', async () => {
    await setRetrieveEnv();
    const seed = {
      pageContent: 'seed body',
      metadata: {
        knowledgeBase: 'alpha',
        relativePath: 'alpha/docs/deploy.md',
        loc: { lines: { from: 1, to: 4 } },
        chunkIndex: 0,
      },
    };
    findChunkByReferenceMock.mockReturnValue(seed);
    similaritySearchMock.mockResolvedValue([{ ...seed, score: 0.0 }]);

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'alpha/docs/deploy.md#L1-L4',
      all_kbs: true,
      include_self: true,
      k: 5,
    });

    expect(result.isError).toBeUndefined();
    // include_self=true → fetchK equals k (no over-fetch), scope undefined (all KBs).
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'seed body',
      5,
      2,
      undefined,
      undefined,
      expect.any(Object),
      { noCache: false },
    );
    const payload = JSON.parse(result.content[0].text) as {
      scoped_kb: string | null;
      include_self: boolean;
      results: unknown[];
    };
    expect(payload.scoped_kb).toBeNull();
    expect(payload.include_self).toBe(true);
    // The seed survives in the results when include_self is set.
    expect(payload.results).toHaveLength(1);
  });

  it('handleFindRelated scopes to an explicit knowledge_base_name different from the seed KB', async () => {
    await setRetrieveEnv();
    const seed = {
      pageContent: 'seed body',
      metadata: {
        knowledgeBase: 'alpha',
        relativePath: 'alpha/docs/deploy.md',
        loc: { lines: { from: 1, to: 4 } },
        chunkIndex: 0,
      },
    };
    findChunkByReferenceMock.mockReturnValue(seed);
    similaritySearchMock.mockResolvedValue([
      {
        pageContent: 'beta note',
        metadata: {
          knowledgeBase: 'beta',
          relativePath: 'beta/docs/note.md',
          loc: { lines: { from: 2, to: 5 } },
          chunkIndex: 0,
        },
        score: 0.3,
      },
    ]);

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'alpha/docs/deploy.md#L1-L4',
      knowledge_base_name: 'beta',
      k: 1,
    });

    expect(result.isError).toBeUndefined();
    // The explicit KB overrides the seed KB default: the search is scoped to
    // 'beta', not the seed's 'alpha'. Guards against a regression that drops
    // options.kb and always uses reference.knowledgeBase.
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'seed body',
      2,
      2,
      'beta',
      undefined,
      expect.any(Object),
      { noCache: false },
    );
    const payload = JSON.parse(result.content[0].text) as { scoped_kb: string | null };
    expect(payload.scoped_kb).toBe('beta');
  });

  it('handleFindRelated treats an empty/whitespace knowledge_base_name as the seed-KB default', async () => {
    await setRetrieveEnv();
    const seed = {
      pageContent: 'seed body',
      metadata: {
        knowledgeBase: 'alpha',
        relativePath: 'alpha/docs/deploy.md',
        loc: { lines: { from: 1, to: 4 } },
        chunkIndex: 0,
      },
    };
    findChunkByReferenceMock.mockReturnValue(seed);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleFindRelated']({
      chunk_id: 'alpha/docs/deploy.md#L1-L4',
      knowledge_base_name: '   ',
      k: 3,
    });

    expect(result.isError).toBeUndefined();
    // "   " is normalized to "unset" → scope falls back to the seed KB 'alpha',
    // never a literal KB named "   " (which would silently return nothing).
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'seed body',
      4,
      2,
      'alpha',
      undefined,
      expect.any(Object),
      { noCache: false },
    );
    const payload = JSON.parse(result.content[0].text) as { scoped_kb: string | null };
    expect(payload.scoped_kb).toBe('alpha');
  });

  // --- handleListFacets (#1151) ---------------------------------------------

  // Write a KB tree of markdown notes with YAML frontmatter under a fresh root
  // so list_facets has real files to scan (it reads disk, not the index).
  async function setFacetsEnv(
    kbs: Record<string, Record<string, string>>,
  ): Promise<string> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-facets-'));
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    for (const [kb, notes] of Object.entries(kbs)) {
      for (const [rel, body] of Object.entries(notes)) {
        const full = path.join(tempDir, kb, rel);
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, body, 'utf-8');
      }
    }
    return tempDir;
  }

  const note = (frontmatter: string, body = 'content\n'): string =>
    `---\n${frontmatter}\n---\n${body}`;

  it('handleListFacets returns a kb.tags.v1 payload with distinct values and per-note counts', async () => {
    await setFacetsEnv({
      alpha: {
        'a.md': note('tags: [deploy, ops]\nstatus: draft\ntype: guide'),
        'b.md': note('tags: [deploy]\nstatus: published'),
      },
    });

    const server = await freshServer();
    const result = await server['handleListFacets']({});

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as {
      schemaVersion: string;
      knowledgeBases: string[];
      notesScanned: number;
      facets: Record<string, Array<{ value: string; count: number }>>;
    };
    expect(payload.schemaVersion).toBe('kb.tags.v1');
    expect(payload.knowledgeBases).toEqual(['alpha']);
    expect(payload.notesScanned).toBe(2);
    // tags: deploy twice (count 2), ops once — sorted by count desc then value.
    expect(payload.facets.tags).toEqual([
      { value: 'deploy', count: 2 },
      { value: 'ops', count: 1 },
    ]);
    // status: one draft, one published (count ties → value asc).
    expect(payload.facets.status).toEqual([
      { value: 'draft', count: 1 },
      { value: 'published', count: 1 },
    ]);
    expect(payload.facets.type).toEqual([{ value: 'guide', count: 1 }]);
  });

  it('handleListFacets scopes to a single knowledge_base_name', async () => {
    await setFacetsEnv({
      alpha: { 'a.md': note('tags: [alpha-only]') },
      beta: { 'b.md': note('tags: [beta-only]') },
    });

    const server = await freshServer();
    const result = await server['handleListFacets']({ knowledge_base_name: 'beta' });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as {
      knowledgeBases: string[];
      facets: Record<string, Array<{ value: string; count: number }>>;
    };
    expect(payload.knowledgeBases).toEqual(['beta']);
    expect(payload.facets.tags).toEqual([{ value: 'beta-only', count: 1 }]);
  });

  it('handleListFacets reports a single arbitrary facet when facet is given', async () => {
    await setFacetsEnv({
      alpha: {
        'a.md': note('priority: high'),
        'b.md': note('priority: high\ntags: [ignored]'),
      },
    });

    const server = await freshServer();
    const result = await server['handleListFacets']({ facet: 'priority' });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as {
      facets: Record<string, Array<{ value: string; count: number }>>;
    };
    expect(Object.keys(payload.facets)).toEqual(['priority']);
    expect(payload.facets.priority).toEqual([{ value: 'high', count: 2 }]);
  });

  it('handleListFacets fails closed with KB_NOT_FOUND for an unknown knowledge_base_name', async () => {
    await setFacetsEnv({ alpha: { 'a.md': note('tags: [x]') } });

    const server = await freshServer();
    const result = await server['handleListFacets']({ knowledge_base_name: 'does-not-exist' });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text) as { error: { code: string } };
    expect(payload.error.code).toBe('KB_NOT_FOUND');
  });

  it('handleListFacets normalizes empty/whitespace scope + facet to the all-KBs / default-facet set', async () => {
    await setFacetsEnv({
      alpha: { 'a.md': note('tags: [t1]\nstatus: draft') },
      beta: { 'b.md': note('tags: [t2]') },
    });

    const server = await freshServer();

    type FacetsPayload = {
      knowledgeBases: string[];
      facets: Record<string, Array<{ value: string; count: number }>>;
    };
    const parse = (r: { content: Array<{ text: string }> }): FacetsPayload =>
      JSON.parse(r.content[0].text) as FacetsPayload;

    // Each blank form — whitespace and bare empty string — must behave as "unset":
    // scope → every KB (alpha + beta, sorted), facet → tags/status/type, with the
    // real aggregated values (not merely the right keys).
    for (const blank of ['   ', '']) {
      const result = await server['handleListFacets']({ knowledge_base_name: blank, facet: blank });
      expect(result.isError).toBeUndefined();
      const payload = parse(result);
      expect(payload.knowledgeBases).toEqual(['alpha', 'beta']);
      expect(Object.keys(payload.facets)).toEqual(['tags', 'status', 'type']);
      expect(payload.facets.tags).toEqual([
        { value: 't1', count: 1 },
        { value: 't2', count: 1 },
      ]);
      expect(payload.facets.status).toEqual([{ value: 'draft', count: 1 }]);
      expect(payload.facets.type).toEqual([]);
    }
  });

  // --- handleRecommendKnowledgeBase (#1152) ---------------------------------

  it('handleRecommendKnowledgeBase routes a topic to the best KB + file and returns a kb.recommend.v1 payload', async () => {
    await setRetrieveEnv();
    // Cross-KB hits: beta has the single closest chunk, so it is the
    // recommended shelf and its lowest-score file is the existing target.
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'a', metadata: { knowledgeBase: 'alpha', relativePath: 'alpha/notes/x.md' }, score: 0.85 },
      { pageContent: 'b', metadata: { knowledgeBase: 'beta', relativePath: 'beta/notes/y.md' }, score: 0.40 },
      { pageContent: 'c', metadata: { knowledgeBase: 'beta', relativePath: 'beta/notes/z.md' }, score: 0.55 },
    ]);

    const server = await freshServer();
    const result = await server['handleRecommendKnowledgeBase']({ topic: 'quarterly retro template', k: 5 });

    expect(result.isError).toBeUndefined();
    // The cross-KB search runs on the topic text with no KB filter and the
    // search-level threshold is infinite (the confidence cutoff is applied
    // afterwards by decideWhere) — identical to `kb where`.
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'quarterly retro template',
      5,
      Number.POSITIVE_INFINITY,
    );
    const payload = JSON.parse(result.content[0].text) as {
      schema_version: string;
      recommended_kb: string | null;
      existing_target: string | null;
      confidence: number | null;
      confident: boolean;
    };
    expect(payload).toEqual({
      schema_version: 'kb.recommend.v1',
      recommended_kb: 'beta',
      existing_target: 'beta/notes/y.md',
      confidence: 0.4,
      confident: true,
    });
    // The CLI-only copy-paste is never on the MCP wire.
    expect(result.content[0].text).not.toContain('suggested_invocation');
    expect(result.content[0].text).not.toContain('kb remember');
  });

  it('handleRecommendKnowledgeBase attaches write_policy when the recommended shelf denies MCP writes', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-server-recommend-policy-'));
    await fsp.mkdir(path.join(tempDir, 'locked'), { recursive: true });
    await fsp.writeFile(
      path.join(tempDir, 'locked', '.kb-policy.json'),
      JSON.stringify({ mutations: 'allow', surfaces: { mcp: 'deny' }, reason: 'CLI-only shelf' }),
      'utf-8',
    );
    await setRetrieveEnv();
    process.env.KNOWLEDGE_BASES_ROOT_DIR = tempDir;
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'a', metadata: { knowledgeBase: 'locked', relativePath: 'locked/a.md' }, score: 0.30 },
    ]);

    const server = await freshServer();
    const result = await server['handleRecommendKnowledgeBase']({ topic: 'locked topic' });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      schema_version: 'kb.recommend.v1',
      recommended_kb: 'locked',
      write_policy: {
        mutations: 'deny',
        reason: 'CLI-only shelf',
        surfaces: { mcp: 'deny' },
      },
    });
  });

  it('handleRecommendKnowledgeBase withholds the existing_target (confident=false) when the closest file is above the threshold', async () => {
    await setRetrieveEnv();
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'a', metadata: { knowledgeBase: 'alpha', relativePath: 'alpha/notes/loose.md' }, score: 1.4 },
    ]);

    const server = await freshServer();
    // threshold 1.0 (the default): 1.4 is above it → no high-confidence file.
    const result = await server['handleRecommendKnowledgeBase']({ topic: 'something unrelated', threshold: 1.0 });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as {
      recommended_kb: string | null;
      existing_target: string | null;
      confident: boolean;
    };
    expect(payload.recommended_kb).toBe('alpha');
    expect(payload.existing_target).toBeNull();
    expect(payload.confident).toBe(false);
  });

  it('handleRecommendKnowledgeBase returns an all-null recommendation when nothing is similar', async () => {
    await setRetrieveEnv();
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleRecommendKnowledgeBase']({ topic: 'empty corpus' });

    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;
    expect(payload).toEqual({
      schema_version: 'kb.recommend.v1',
      recommended_kb: null,
      existing_target: null,
      confidence: null,
      confident: false,
    });
  });

  it('handleRecommendKnowledgeBase with model_name=<unregistered> returns isError: true with a resolution hint', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const result = await server['handleRecommendKnowledgeBase']({ topic: 't', model_name: 'ollama__not-here' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not registered');
    // The bad model short-circuits before any search runs.
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  // --- handleExportCitations (#1153) ----------------------------------------

  async function writeCiteNote(rootDir: string): Promise<void> {
    await fsp.mkdir(path.join(rootDir, 'research', 'papers'), { recursive: true });
    await fsp.writeFile(
      path.join(rootDir, 'research', 'papers', 'paper.md'),
      [
        '---',
        'title: Example Paper',
        'authors:',
        '  - Ada Lovelace',
        'published: 1843-01-01',
        'doi: doi:10.1000/example',
        '---',
        '',
        '# Example Paper',
        '',
      ].join('\n'),
    );
  }

  it('handleExportCitations resolves a KB-relative path and returns a BibTeX entry from frontmatter', async () => {
    const tempDir = await setRetrieveEnv();
    await writeCiteNote(tempDir);
    const server = await freshServer();

    const result = await server['handleExportCitations']({ selector: 'research/papers/paper.md' });

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text as string;
    // Default format is bibtex; a frontmatter DOI promotes @misc → @article.
    expect(text).toBe(
      [
        '@article{lovelace-1843-example,',
        '  author = {Ada Lovelace},',
        '  title = {Example Paper},',
        '  year = {1843},',
        '  doi = {10.1000/example},',
        '  note = {KB note: research/papers/paper.md},',
        '}',
      ].join('\n'),
    );
  });

  it('handleExportCitations emits CSL-JSON when format=csl-json, resolving a kb:// URI selector', async () => {
    const tempDir = await setRetrieveEnv();
    await writeCiteNote(tempDir);
    const server = await freshServer();

    const result = await server['handleExportCitations']({
      selector: 'kb://research/papers/paper.md',
      format: 'csl-json',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text as string)).toEqual([
      {
        id: 'lovelace-1843-example',
        type: 'article-journal',
        note: 'KB note: research/papers/paper.md',
        title: 'Example Paper',
        author: [{ literal: 'Ada Lovelace' }],
        issued: { 'date-parts': [[1843, 1, 1]] },
        DOI: '10.1000/example',
      },
    ]);
  });

  it('handleExportCitations emits a RIS record when format=ris (#1157)', async () => {
    const tempDir = await setRetrieveEnv();
    await writeCiteNote(tempDir);
    const server = await freshServer();

    const result = await server['handleExportCitations']({
      selector: 'research/papers/paper.md',
      format: 'ris',
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe(
      [
        'TY  - JOUR',
        'TI  - Example Paper',
        'AU  - Ada Lovelace',
        'PY  - 1843',
        'DO  - 10.1000/example',
        'N1  - KB note: research/papers/paper.md',
        'ER  - ',
      ].join('\n'),
    );
  });

  it('handleExportCitations returns a path-keyed citation when frontmatter is missing (not an error)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'notes'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'notes', 'plain-note.md'), '# Plain note\n\nNo frontmatter here.\n');
    const server = await freshServer();

    const result = await server['handleExportCitations']({ selector: 'notes/plain-note.md', format: 'text' });

    // Mirrors `kb cite` degrading gracefully: a note without citation
    // frontmatter still yields a citation keyed from its path.
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('[plainnote-nd-plainnote] KB note: notes/plain-note.md');
  });

  it('handleExportCitations surfaces a VALIDATION error for a malformed selector', async () => {
    await setRetrieveEnv();
    const server = await freshServer();

    const result = await server['handleExportCitations']({ selector: 'not-a-reference' });

    expect(result.isError).toBe(true);
    const error = JSON.parse(result.content[0].text as string).error;
    expect(error.code).toBe('VALIDATION');
    expect(error.message).toContain("cannot parse reference 'not-a-reference'");
  });

  it('handleExportCitations returns a path-not-found (INTERNAL) error for a missing note at a valid KB path', async () => {
    const tempDir = await setRetrieveEnv();
    // The KB directory exists but the note does not: resolveKbPath throws a
    // plain Error("path not found: …"), which mcpErrorContent stamps INTERNAL
    // (not KB_NOT_FOUND — that is reserved for an unknown knowledge base).
    await fsp.mkdir(path.join(tempDir, 'research'), { recursive: true });
    const server = await freshServer();

    const result = await server['handleExportCitations']({ selector: 'research/missing.md' });

    expect(result.isError).toBe(true);
    const error = JSON.parse(result.content[0].text as string).error;
    expect(error.code).toBe('INTERNAL');
    expect(error.message).toContain('path not found');
  });

  it('handleExportCitations surfaces KB_NOT_FOUND when the selector names an unknown knowledge base', async () => {
    await setRetrieveEnv();
    const server = await freshServer();

    const result = await server['handleExportCitations']({ selector: 'no-such-kb/paper.md' });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text as string).error.code).toBe('KB_NOT_FOUND');
  });

  it('handleExportCitations merges an array of selectors into one BibTeX block, deduped by key (#1158)', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'research', 'papers'), { recursive: true });
    await fsp.writeFile(
      path.join(tempDir, 'research', 'papers', 'a.md'),
      ['---', 'title: Alpha', 'authors:', '  - Ada Lovelace', 'published: 1843', '---', ''].join('\n'),
    );
    await fsp.writeFile(
      path.join(tempDir, 'research', 'papers', 'b.md'),
      ['---', 'title: Beta', 'authors:', '  - Grace Hopper', 'published: 1952', '---', ''].join('\n'),
    );
    const server = await freshServer();

    // a.md is listed twice; the repeated cite key collapses to a single entry.
    const result = await server['handleExportCitations']({
      selector: ['research/papers/a.md', 'research/papers/b.md', 'research/papers/a.md'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe(
      [
        '@misc{lovelace-1843-alpha,',
        '  author = {Ada Lovelace},',
        '  title = {Alpha},',
        '  year = {1843},',
        '  note = {KB note: research/papers/a.md},',
        '}',
        '',
        '@misc{hopper-1952-beta,',
        '  author = {Grace Hopper},',
        '  title = {Beta},',
        '  year = {1952},',
        '  note = {KB note: research/papers/b.md},',
        '}',
      ].join('\n'),
    );
  });

  it('handleExportCitations merges an array of selectors into one CSL-JSON array (#1158)', async () => {
    const tempDir = await setRetrieveEnv();
    await writeCiteNote(tempDir);
    await fsp.writeFile(
      path.join(tempDir, 'research', 'papers', 'other.md'),
      ['---', 'title: Other Paper', 'authors:', '  - Grace Hopper', 'published: 1952', '---', ''].join('\n'),
    );
    const server = await freshServer();

    const result = await server['handleExportCitations']({
      selector: ['research/papers/paper.md', 'research/papers/other.md'],
      format: 'csl-json',
    });

    expect(result.isError).toBeFalsy();
    const parsed = JSON.parse(result.content[0].text as string) as Array<{ id: string }>;
    expect(parsed.map((e) => e.id)).toEqual(['lovelace-1843-example', 'hopper-1952-otherpaper']);
  });

  it('handleExportCitations errors the whole array call when any selector fails (no partial output) (#1158)', async () => {
    const tempDir = await setRetrieveEnv();
    await writeCiteNote(tempDir);
    const server = await freshServer();

    const result = await server['handleExportCitations']({
      selector: ['research/papers/paper.md', 'not-a-reference'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text as string).error.code).toBe('VALIDATION');
  });

  it('handleExportCitations enforces kb_policy.resource_read (deny, local_only on remote, malformed YAML)', async () => {
    const tempDir = await setRetrieveEnv();
    const kbDir = path.join(tempDir, 'research');
    await fsp.mkdir(kbDir, { recursive: true });
    await fsp.writeFile(
      path.join(kbDir, 'deny.md'),
      ['---', 'title: Secret Deny Title', 'kb_policy:', '  resource_read: deny', '---', '# body'].join('\n'),
    );
    await fsp.writeFile(
      path.join(kbDir, 'local-only.md'),
      ['---', 'title: Local Only Title', 'kb_policy:', '  resource_read: local_only', '---', '# body'].join('\n'),
    );
    await fsp.writeFile(
      path.join(kbDir, 'malformed.md'),
      ['---', 'title: [unterminated', 'kb_policy:', '  resource_read: deny', '---', '# body'].join('\n'),
    );

    const prevTransport = process.env.MCP_TRANSPORT;
    try {
      delete process.env.MCP_TRANSPORT;
      const localServer = await freshServer();

      const denied = await localServer['handleExportCitations']({ selector: 'research/deny.md' });
      expect(denied.isError).toBe(true);
      const deniedErr = JSON.parse(denied.content[0].text as string).error;
      expect(deniedErr.code).toBe('PERMISSION_DENIED');
      expect(deniedErr.message).toContain('kb_policy.resource_read');
      expect(deniedErr.message).not.toContain('Secret Deny Title');

      const malformed = await localServer['handleExportCitations']({ selector: 'research/malformed.md' });
      expect(malformed.isError).toBe(true);
      expect(JSON.parse(malformed.content[0].text as string).error.code).toBe('PERMISSION_DENIED');

      // local_only is permitted on local stdio transport
      const localAllowed = await localServer['handleExportCitations']({ selector: 'research/local-only.md' });
      expect(localAllowed.isError).toBeFalsy();
      expect(localAllowed.content[0].text).toContain('Local Only Title');

      // local_only is denied on remote HTTP/SSE transports
      process.env.MCP_TRANSPORT = 'http';
      const remoteServer = await freshServer();
      const remoteBlocked = await remoteServer['handleExportCitations']({ selector: 'research/local-only.md' });
      expect(remoteBlocked.isError).toBe(true);
      const remoteErr = JSON.parse(remoteBlocked.content[0].text as string).error;
      expect(remoteErr.code).toBe('PERMISSION_DENIED');
      expect(remoteErr.message).toContain('local_only');
      expect(remoteErr.message).not.toContain('Local Only Title');
    } finally {
      if (prevTransport === undefined) {
        delete process.env.MCP_TRANSPORT;
      } else {
        process.env.MCP_TRANSPORT = prevTransport;
      }
    }
  });

  it('handleExportCitations enforces ingest quarantine, dotfiles, and INGEST_EXCLUDE_PATHS', async () => {
    const tempDir = await setRetrieveEnv();
    const kbDir = path.join(tempDir, 'research');
    await fsp.mkdir(path.join(kbDir, 'drafts'), { recursive: true });
    await fsp.mkdir(path.join(kbDir, '.hidden'), { recursive: true });
    await fsp.writeFile(
      path.join(kbDir, 'quarantined.md'),
      ['---', 'title: Quarantined Secret', '---', 'body'].join('\n'),
    );
    await fsp.writeFile(
      path.join(kbDir, 'drafts', 'wip.md'),
      ['---', 'title: Excluded Draft', '---', 'body'].join('\n'),
    );
    await fsp.writeFile(
      path.join(kbDir, '.hidden', 'secret.md'),
      ['---', 'title: Hidden Dotfile', '---', 'body'].join('\n'),
    );
    await fsp.writeFile(path.join(kbDir, '.kb-policy.json'), '{"mutations":"allow"}\n');
    if (process.platform !== 'win32') {
      await fsp.symlink(path.join(kbDir, 'quarantined.md'), path.join(kbDir, 'alias-q.md'));
      await fsp.symlink(path.join(kbDir, '.hidden', 'secret.md'), path.join(kbDir, 'alias-dot.md'));
    }

    const { recordIngestFailure } = await import('./ingest-quarantine.js');
    await recordIngestFailure({
      kbPath: kbDir,
      relativePath: 'quarantined.md',
      error: new Error('secret detected'),
    });

    const prevExclude = process.env.INGEST_EXCLUDE_PATHS;
    try {
      process.env.INGEST_EXCLUDE_PATHS = 'drafts/**';
      const server = await freshServer();

      const quarantinedResult = await server['handleExportCitations']({ selector: 'research/quarantined.md' });
      expect(quarantinedResult.isError).toBe(true);
      expect(JSON.parse(quarantinedResult.content[0].text as string).error).toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('quarantined'),
      });

      const excludedResult = await server['handleExportCitations']({ selector: 'research/drafts/wip.md' });
      expect(excludedResult.isError).toBe(true);
      expect(JSON.parse(excludedResult.content[0].text as string).error).toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('excluded by ingest filters'),
      });

      const dotDirResult = await server['handleExportCitations']({ selector: 'research/.hidden/secret.md' });
      expect(dotDirResult.isError).toBe(true);
      expect(JSON.parse(dotDirResult.content[0].text as string).error).toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('excluded by ingest filters'),
      });

      const policyResult = await server['handleExportCitations']({ selector: 'research/.kb-policy.json' });
      expect(policyResult.isError).toBe(true);
      expect(JSON.parse(policyResult.content[0].text as string).error).toMatchObject({
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('excluded by ingest filters'),
      });

      if (process.platform !== 'win32') {
        const aliasQ = await server['handleExportCitations']({ selector: 'research/alias-q.md' });
        expect(aliasQ.isError).toBe(true);
        expect(JSON.parse(aliasQ.content[0].text as string).error).toMatchObject({
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('quarantined'),
        });

        const aliasDot = await server['handleExportCitations']({ selector: 'research/alias-dot.md' });
        expect(aliasDot.isError).toBe(true);
        expect(JSON.parse(aliasDot.content[0].text as string).error).toMatchObject({
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('excluded by ingest filters'),
        });
      }
    } finally {
      if (prevExclude === undefined) {
        delete process.env.INGEST_EXCLUDE_PATHS;
      } else {
        process.env.INGEST_EXCLUDE_PATHS = prevExclude;
      }
    }
  });

  // --- handleRetrieveKnowledge ----------------------------------------------

  it('handleRetrieveKnowledge formats multi-result responses with Result N, score, and source blocks', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    // Raw scores are chosen so the 2-decimal rounding in the handler
    // (score.toFixed(2)) produces a visibly different string than the raw
    // value — a regression that drops toFixed(2) would leak the raw digits.
    similaritySearchMock.mockImplementation(async (...args: unknown[]) => {
      const timing = args[5] as SimilaritySearchTiming;
      timing.embed_query_ms = 3;
      timing.faiss_search_ms = 5;
      timing.query_cache_telemetry = {
        enabled: true,
        outcome: 'disk_hit',
        model_id: 'huggingface__BAAI-bge-small-en-v1.5',
        elapsed_ms: 2,
      };
      return [
        { pageContent: 'Alpha content', metadata: { source: '/kb/a.md' }, score: 0.129876 },
        { pageContent: 'Beta content', metadata: { source: '/kb/b.md' }, score: 0.34567 },
      ];
    });

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'what is alpha' });

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const text: string = result.content[0].text;

    expect(text).toContain('## Semantic Search Results');
    expect(text).toContain('**Result 1:**');
    expect(text).toContain('**Result 2:**');
    expect(text).toContain('**Score:** 0.13');
    expect(text).toContain('**Score:** 0.35');
    expect(text).not.toContain('0.129876');
    expect(text).not.toContain('0.34567');
    expect(text).toContain('Alpha content');
    expect(text).toContain('Beta content');
    expect(text).toContain('**Source:**');
    expect(text).toContain('"source": "/kb/a.md"');
    expect(text).toContain('"source": "/kb/b.md"');
    // Results are joined by a horizontal rule and the disclaimer is appended.
    expect(text).toContain('\n\n---\n\n');
    expect(text).toContain('Disclaimer:');
    // Result ordering preserved (Result 1 precedes Result 2).
    expect(text.indexOf('**Result 1:**')).toBeLessThan(text.indexOf('**Result 2:**'));
  });

  it('handleRetrieveKnowledge returns dense gate verdicts in structuredContent and markdown', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Alpha content', metadata: { source: '/kb/a.md', chunkIndex: 0 }, score: 0.2 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'what is alpha',
      gate: 'on',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('> _Relevance gate: injected; kept 1/1._');
    expect((result as any).structuredContent.gate_verdict).toMatchObject({
      state: 'injected',
      input_count: 1,
      output_count: 1,
    });
  });

  it('handleRetrieveKnowledge returns hybrid gate verdicts in structuredContent and markdown', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha content');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Alpha content', metadata: { source: '/kb/a.md', chunkIndex: 0 }, score: 0.2 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'what is alpha',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
      gate: 'on',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('> _Mode: hybrid');
    expect(result.content[0].text).toContain('> _Relevance gate: injected; kept 2/2._');
    expect((result as any).structuredContent.gate_verdict).toMatchObject({
      state: 'injected',
      input_count: 2,
      output_count: 2,
    });
  });

  it('FR-SEARCH-912: applies process-wide weights to MCP hybrid retrieval', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(
      path.join(tempDir, 'alpha', 'lexical.md'),
      'WEIGHTED_MCP_QUERY lexical winner',
    );
    process.env.KB_HYBRID_DENSE_WEIGHT = '0';
    process.env.KB_HYBRID_LEXICAL_WEIGHT = '2';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([{
      pageContent: 'dense candidate must be absent',
      metadata: { source: '/kb/dense.md', chunkIndex: 0 },
      score: 0.1,
    }]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'WEIGHTED_MCP_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('WEIGHTED_MCP_QUERY lexical winner');
    expect(result.content[0].text).not.toContain('dense candidate must be absent');
  });

  it('NFR-SEARCH-910: reuses one parsed lexical index across retrieve and ask calls', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    const sourcePath = path.join(process.cwd(), 'package.json');
    const lexicalIndexPath = path.join(
      process.env.FAISS_INDEX_PATH!,
      'lexical',
      'alpha',
      'index.json',
    );
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(path.dirname(lexicalIndexPath), { recursive: true });
    await fsp.writeFile(lexicalIndexPath, JSON.stringify({
      version: 2,
      kbName: 'alpha',
      writtenAt: '2026-09-01T00:00:00.000Z',
      files: {
        'doc.md': {
          sha256: 'test-sha',
          chunks: [{
            pageContent: 'LEXICAL_CACHE_TOKEN survives warm reuse.',
            metadata: {
              knowledgeBase: 'alpha',
              relativePath: 'doc.md',
              source: sourcePath,
              chunkIndex: 0,
            },
          }],
        },
      },
    }));
    process.env.KB_LLM_FAKE = 'on';
    delete process.env.KB_LLM_ENDPOINT;
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    jest.resetModules();
    const { LexicalIndex } = await import('./lexical-index.js');
    const loadSpy = jest.spyOn(LexicalIndex, 'load');
    const { KnowledgeBaseServer } = await import('./KnowledgeBaseServer.js');
    const server = new KnowledgeBaseServer();

    const first = await server['handleRetrieveKnowledge']({
      query: 'LEXICAL_CACHE_TOKEN',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });
    const second = await server['handleRetrieveKnowledge']({
      query: 'LEXICAL_CACHE_TOKEN',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });
    const ask = await server['handleAskKnowledge']({
      query: 'LEXICAL_CACHE_TOKEN',
      knowledge_base_name: 'alpha',
      search_mode: 'lexical',
    });

    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    expect(ask.isError).toBeUndefined();
    expect((first.content[0] as { text: string }).text).toContain('LEXICAL_CACHE_TOKEN');
    expect((second.content[0] as { text: string }).text).toContain('LEXICAL_CACHE_TOKEN');
    expect(JSON.parse((ask.content[0] as { text: string }).text).answer).toContain('LEXICAL_CACHE_TOKEN');
    expect(loadSpy).toHaveBeenCalledTimes(1);
  });

  it('handleRetrieveKnowledge applies metadata filters to hybrid lexical results (#853)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    await fsp.mkdir(path.join(alphaDir, 'runbooks'), { recursive: true });
    await fsp.writeFile(
      path.join(alphaDir, 'runbooks', 'valid.md'),
      '---\ntags: [adr]\n---\nHYBRID_FILTER_QUERY valid result\n',
    );
    await fsp.writeFile(
      path.join(alphaDir, 'runbooks', 'wrong-tag.md'),
      '---\ntags: [other]\n---\nHYBRID_FILTER_QUERY wrong result\n',
    );
    updateIndexMock.mockResolvedValue(undefined);
    const denseCandidate = {
      pageContent: 'HYBRID_FILTER_QUERY dense candidate',
      metadata: {
        source: '/kb/dense.md',
        relativePath: 'alpha/dense.md',
        extension: '.md',
        tags: ['other'],
        chunkIndex: 0,
      },
      score: 0.1,
    };
    similaritySearchMock.mockImplementation(async (...args: unknown[]) => {
      const filters = args[4] as { tags?: readonly string[] } | undefined;
      return filters?.tags?.includes('adr') ? [] : [denseCandidate];
    });

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'HYBRID_FILTER_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
      tags: ['adr'],
      extensions: ['.md'],
      path_glob: 'runbooks/**',
      since: '2020-01-01',
      until: '2099-01-01',
    });

    expect(result.isError).toBeUndefined();
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'HYBRID_FILTER_QUERY',
      40,
      Number.POSITIVE_INFINITY,
      'alpha',
      expect.objectContaining({
        extensions: ['.md'],
        pathGlob: 'runbooks/**',
        tags: ['adr'],
        since: '2020-01-01',
        until: '2099-01-01',
      }),
      expect.any(Object),
    );
    const text: string = result.content[0].text;
    expect(text).toContain('HYBRID_FILTER_QUERY valid result');
    expect(text).not.toContain('HYBRID_FILTER_QUERY dense candidate');
    expect(text).not.toContain('wrong result');
  });

  it('handleRetrieveKnowledge fails closed on provider errors by default', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha',
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text as string).error.code).toBe('PROVIDER_UNAVAILABLE');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge degrades dense retrieval to lexical-only when opted in', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical.log');
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha lexical fallback content');
    await fsp.writeFile(path.join(tempDir, 'alpha', 'second.md'), 'Second alpha fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_TIMEOUT', 'embedding provider timed out'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha fallback',
      knowledge_base_name: 'alpha',
      gate: 'on',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('> _Mode: degraded lexical-only (reason: provider_timeout; original mode dense)._');
    expect(result.content[0].text).toContain('Alpha lexical fallback content');
    expect(result.content[0].text).toContain('Second alpha fallback content');
    expect((result as any).structuredContent).toMatchObject({
      degraded: true,
      degraded_stages: [{ stage: 'dense', reason: 'provider_timeout' }],
      degrade_reason: 'provider_timeout',
      gate_verdict: {
        state: 'injected',
        input_count: 2,
        output_count: 2,
      },
    });
    const events = (await readCanonicalEvents(logFile))
      .filter((event) => event.tool === 'retrieve_knowledge');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      search_mode: 'dense',
      degraded: true,
      degraded_stages: [{ stage: 'dense', reason: 'provider_timeout' }],
      degrade_reason: 'provider_timeout',
      result_count: 2,
    });
    expect(events[0].error).toBeUndefined();
  });

  it('handleRetrieveKnowledge does not degrade dense retrieval when metadata filters are present', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_TIMEOUT', 'embedding provider timed out'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha',
      knowledge_base_name: 'alpha',
      extensions: ['.md'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('PROVIDER_TIMEOUT');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge does not degrade provider auth errors', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_AUTH', 'missing provider credentials'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha',
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('PROVIDER_AUTH');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge returns the provider error when no lexical leg is available', async () => {
    await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha',
      knowledge_base_name: 'missing-kb',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('PROVIDER_UNAVAILABLE');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge returns the provider error when every lexical leg fails', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    jest.resetModules();
    const { LexicalIndex } = await import('./lexical-index.js');
    jest.spyOn(LexicalIndex, 'load').mockRejectedValueOnce(new Error('broken lexical index'));
    const { KnowledgeBaseServer } = await import('./KnowledgeBaseServer.js');
    const server = new KnowledgeBaseServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'alpha',
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text).error.code).toBe('PROVIDER_UNAVAILABLE');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge fails closed for hybrid provider errors by default', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Hybrid lexical fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'hybrid fallback',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('PROVIDER_UNAVAILABLE');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge does not degrade hybrid retrieval when request filters are present', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Hybrid lexical fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { searchLatencyMetrics } = await import('./search-latency-metrics.js');
    searchLatencyMetrics.reset();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_TIMEOUT', 'embedding provider timed out'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'hybrid fallback',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
      tags: ['ops'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe('PROVIDER_TIMEOUT');
    expect((result as any).structuredContent?.degraded).toBeUndefined();
    expect(searchLatencyMetrics.snapshot().degraded).toEqual({});
  });

  it('handleRetrieveKnowledge degrades hybrid retrieval to lexical-only when opted in', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical.log');
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Hybrid lexical fallback content');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { searchLatencyMetrics } = await import('./search-latency-metrics.js');
    searchLatencyMetrics.reset();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));

    const result = await server['handleRetrieveKnowledge']({
      query: 'hybrid fallback',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
      gate: 'on',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(
      '> _Mode: degraded lexical-only (reason: provider_unavailable; original mode hybrid); dense fetched 0, lexical fetched 1',
    );
    expect(result.content[0].text).toContain('Hybrid lexical fallback content');
    expect((result as any).structuredContent).toMatchObject({
      degraded: true,
      degraded_stages: [{ stage: 'dense', reason: 'provider_unavailable' }],
      degrade_reason: 'provider_unavailable',
      gate_verdict: {
        state: 'injected',
        input_count: 1,
        output_count: 1,
      },
    });
    const events = (await readCanonicalEvents(logFile))
      .filter((event) => event.tool === 'retrieve_knowledge');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      search_mode: 'hybrid',
      degraded: true,
      degraded_stages: [{ stage: 'dense', reason: 'provider_unavailable' }],
      degrade_reason: 'provider_unavailable',
      result_count: 1,
    });
    expect(searchLatencyMetrics.snapshot().degraded).toEqual({
      hybrid: { provider_unavailable: 1 },
    });
  });

  it('handleRetrieveKnowledge reranks hybrid results before returning markdown', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'winner.md'), 'Lexical winner content');
    process.env.KB_RERANK = 'on';
    process.env.KB_RERANK_TOP_N = '2';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Dense loser content', metadata: { source: '/kb/dense-loser.md', chunkIndex: 0 }, score: 0.2 },
    ]);

    const server = await freshServer();
    const { setRerankerFactoryForTests } = await import('./reranker.js');
    const restoreFactory = setRerankerFactoryForTests(async () => ({
      id: 'stub-reranker',
      rerank: async (_query: string, candidates: string[]) =>
        candidates.map((candidate) => (candidate.includes('Lexical winner') ? 10 : 0)),
    }));
    try {
      const result = await server['handleRetrieveKnowledge']({
        query: 'winner',
        knowledge_base_name: 'alpha',
        search_mode: 'hybrid',
      });

      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain('rerank stub-reranker');
      expect(text.indexOf('Lexical winner content')).toBeGreaterThanOrEqual(0);
      expect(text.indexOf('Lexical winner content')).toBeLessThan(text.indexOf('Dense loser content'));
    } finally {
      restoreFactory();
    }
  });

  it('handleRetrieveKnowledge surfaces reranker degradation in structured content and canonical logs', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical.log');
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    process.env.KB_RERANK = 'on';
    process.env.KB_RERANK_TOP_N = '2';
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha lexical content');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Dense content', metadata: { source: '/kb/dense.md', chunkIndex: 0 }, score: 0.2 },
    ]);

    const server = await freshServer();
    const { setRerankerFactoryForTests } = await import('./reranker.js');
    const restoreFactory = setRerankerFactoryForTests(async () => {
      throw new Error('reranker model unavailable');
    });
    try {
      const result = await server['handleRetrieveKnowledge']({
        query: 'alpha',
        knowledge_base_name: 'alpha',
        search_mode: 'hybrid',
      });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('rerank Xenova/ms-marco-MiniLM-L-6-v2 degraded');
      expect(result.content[0].text).toContain('> _Degraded stages: rerank (reranker model unavailable)._');
      expect((result as any).structuredContent).toMatchObject({
        degraded: true,
        degraded_stages: [{ stage: 'rerank', reason: 'reranker model unavailable' }],
      });
      expect((result as any).structuredContent.degrade_reason).toBeUndefined();

      const events = (await readCanonicalEvents(logFile))
        .filter((event) => event.tool === 'retrieve_knowledge');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        search_mode: 'hybrid',
        degraded: true,
        degraded_stages: [{ stage: 'rerank', reason: 'reranker model unavailable' }],
        rerank: {
          degraded: true,
          degrade_reason: 'reranker model unavailable',
        },
      });
      expect(events[0].degrade_reason).toBeUndefined();
    } finally {
      restoreFactory();
    }
  });

  it('handleRetrieveKnowledge reports malformed hybrid reranker config with a stable code', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'Alpha content');
    process.env.KB_RERANK = 'on';
    process.env.KB_RERANK_TOP_N = 'nope';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Alpha content', metadata: { source: '/kb/a.md', chunkIndex: 0 }, score: 0.2 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'what is alpha',
      knowledge_base_name: 'alpha',
      search_mode: 'hybrid',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error).toMatchObject({
      code: 'RERANK_CONFIG_INVALID',
      message: 'invalid KB_RERANK_TOP_N="nope" (expected integer 1-1000)',
    });
  });

  it('handleRetrieveKnowledge emits canonical events with redacted query and result fields (#216)', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical.log');
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockImplementation(async (...args: unknown[]) => {
      const timing = args[5] as SimilaritySearchTiming;
      timing.embed_query_ms = 3;
      timing.faiss_search_ms = 5;
      timing.query_cache_telemetry = {
        enabled: true,
        outcome: 'disk_hit',
        model_id: 'huggingface__BAAI-bge-small-en-v1.5',
        elapsed_ms: 2,
      };
      return [
        { pageContent: 'Alpha content', metadata: { source: '/kb/a.md' }, score: 0.129876 },
        { pageContent: 'Beta content', metadata: { source: '/kb/b.md' }, score: 0.34567 },
      ];
    });

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'raw private query',
      knowledge_base_name: 'alpha',
      threshold: 0.75,
    });

    expect(result.isError).toBeUndefined();
    const events = await readCanonicalEvents(logFile);
    const retrieveEvent = events.find((event) => event.tool === 'retrieve_knowledge');
    expect(retrieveEvent).toMatchObject({
      schema_version: 'kb-canonical.v1',
      process: 'mcp',
      tool: 'retrieve_knowledge',
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
      kb_scope: 'alpha',
      k: 10,
      threshold: 0.75,
      search_mode: 'dense',
      result_count: 2,
      top_score: 0.129876,
      top_sources: ['/kb/a.md', '/kb/b.md'],
      cache: 'disk_hit',
      query_cache: {
        enabled: true,
        outcome: 'disk_hit',
        model_id: 'huggingface__BAAI-bge-small-en-v1.5',
        elapsed_ms: 2,
      },
    });
    expect(retrieveEvent?.query_sha256).toMatch(/^[a-f0-9]{16}$/);
    expect(JSON.stringify(retrieveEvent)).not.toContain('raw private query');
    expect(events).toContainEqual(expect.objectContaining({
      event: 'write_lock',
      lock_resource_kind: 'model_index',
      lock_wait_ms: expect.any(Number),
      lock_hold_ms: expect.any(Number),
    }));
  });

  it('handleRetrieveKnowledge sets kb.request_id on the root span equal to the canonical line (#900)', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical-otel-retrieve.log');
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Alpha content', metadata: { source: '/kb/a.md' }, score: 0.12 },
    ]);

    const server = await freshServer();
    const otel = await import('./otel-trace.js');
    const { tracer, spans } = makeFakeOtelTracer();
    otel.setOtelTracerForTesting(tracer);
    try {
      const result = await server['handleRetrieveKnowledge']({
        query: 'what is alpha',
        knowledge_base_name: 'alpha',
      });
      expect(result.isError).toBeUndefined();

      const events = await readCanonicalEvents(logFile);
      const retrieveEvent = events.find((event) => event.tool === 'retrieve_knowledge');
      const root = spans.find((span) => span.name === 'kb.retrieve_knowledge');
      expect(typeof retrieveEvent?.request_id).toBe('string');
      expect(retrieveEvent?.request_id).not.toBe('');
      expect(root?.attributes['kb.request_id']).toBe(retrieveEvent?.request_id);
    } finally {
      otel.resetOtelForTesting();
    }
  });

  it('handleRetrieveKnowledge returns "_No similar results found._" when similaritySearch returns []', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'nothing matches' });

    expect(result.isError).toBeUndefined();
    const text: string = result.content[0].text;
    expect(text).toContain('## Semantic Search Results');
    expect(text).toContain('_No similar results found._');
    expect(text).not.toContain('**Result 1:**');
    expect(text).toContain('Disclaimer:');
  });

  it('handleAskKnowledge returns cited structured local-LLM answers without mutating the index', async () => {
    await setRetrieveEnv();
    process.env.KB_LLM_FAKE = 'on';
    delete process.env.KB_LLM_ENDPOINT;
    similaritySearchMock.mockResolvedValue([
      {
        pageContent: 'Rollback approval requires the release lead.',
        metadata: {
          knowledgeBase: 'ops',
          relativePath: 'runbooks/rollback.md',
          source: path.join(process.cwd(), 'package.json'),
          loc: { lines: { from: 4, to: 8 } },
        },
        score: 0.1,
      },
    ]);

    const server = await freshServer();
    const result = await server['handleAskKnowledge']({
      query: 'Who approves rollback?',
      knowledge_base_name: 'ops',
      task_context: 'answer an incident rollback question',
    });

    expect(result.isError).toBeUndefined();
    expect(updateIndexMock).not.toHaveBeenCalled();
    expect(initializeMock).toHaveBeenCalledWith({ readOnly: true });
    expect(reloadPersistedIndexMock).not.toHaveBeenCalled();
    expect(similaritySearchMock).toHaveBeenCalledWith(
      'Who approves rollback?',
      8,
      undefined,
      'ops',
      undefined,
      expect.any(Object),
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.answer).toContain('Rollback approval requires the release lead.');
    expect(payload.abstention_reason).toBeNull();
    expect(payload.citations).toEqual([
      {
        knowledge_base: 'ops',
        path: 'runbooks/rollback.md',
        score: 0.1,
        chunk_id: 'ops/runbooks/rollback.md#L4-L8',
        chunk_ids: ['ops/runbooks/rollback.md#L4-L8'],
      },
    ]);
    expect(payload.llm).toMatchObject({
      profile: 'fake',
      source: 'fake',
      model: 'kb-fake-llm',
    });
    expect(payload.retrieval).toMatchObject({
      embedding_model: 'huggingface__BAAI-bge-small-en-v1.5',
      k: 8,
      knowledge_base: 'ops',
      task_context_provided: true,
    });
    expect(payload.context_packing.included_chunks).toBe(1);
    expect(payload.timing).toMatchObject({
      context_included_chunks: 1,
      context_excluded_chunks: 0,
    });
    expect((result as any).structuredContent).toEqual(payload);
  });

  it('handleAskKnowledge sets kb.request_id on the root span equal to the canonical line (#900)', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical-otel-ask.log');
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';
    process.env.KB_LLM_FAKE = 'on';
    delete process.env.KB_LLM_ENDPOINT;
    similaritySearchMock.mockResolvedValue([
      {
        pageContent: 'Rollback approval requires the release lead.',
        metadata: {
          knowledgeBase: 'ops',
          relativePath: 'runbooks/rollback.md',
          source: path.join(process.cwd(), 'package.json'),
          loc: { lines: { from: 4, to: 8 } },
        },
        score: 0.1,
      },
    ]);

    const server = await freshServer();
    const otel = await import('./otel-trace.js');
    const { tracer, spans } = makeFakeOtelTracer();
    otel.setOtelTracerForTesting(tracer);
    try {
      const result = await server['handleAskKnowledge']({
        query: 'Who approves rollback?',
        knowledge_base_name: 'ops',
      });
      expect(result.isError).toBeUndefined();

      const events = await readCanonicalEvents(logFile);
      const askEvent = events.find((event) => event.tool === 'ask_knowledge');
      const root = spans.find((span) => span.name === 'kb.ask');
      expect(typeof askEvent?.request_id).toBe('string');
      expect(askEvent?.request_id).not.toBe('');
      expect(root?.attributes['kb.request_id']).toBe(askEvent?.request_id);
    } finally {
      otel.resetOtelForTesting();
    }
  });

  it('handleAskKnowledge updates lexical_coverage across cache hits in hybrid and lexical modes (#1494)', async () => {
    const prevAskCache = process.env.KB_ASK_CACHE;
    try {
      const tempDir = await setRetrieveEnv();
      process.env.KB_ASK_CACHE = 'on';
      process.env.KB_LLM_FAKE = 'on';
      delete process.env.KB_LLM_ENDPOINT;
      const alphaDir = path.join(tempDir, 'alpha');
      const betaDir = path.join(tempDir, 'beta');
      const gammaDir = path.join(tempDir, 'gamma');
      await fsp.mkdir(alphaDir, { recursive: true });
      await fsp.mkdir(betaDir, { recursive: true });
      await fsp.mkdir(gammaDir, { recursive: true });
      await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'alpha ask coverage fixture.\n');
      await fsp.writeFile(path.join(betaDir, 'doc.md'), 'beta ask coverage fixture.\n');
      await fsp.writeFile(path.join(gammaDir, 'doc.md'), 'gamma stays outside the requested subset.\n');
      const alphaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha', 'index.json');
      const betaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'beta', 'index.json');
      similaritySearchMock.mockResolvedValue([]);

      const server = await freshServer();
      const { defaultAnswerCache } = await import('./ask-answer-cache.js');
      expect(defaultAnswerCache.enabled).toBe(true);

      const setCorruptState = async (alphaBad: boolean, betaBad: boolean): Promise<void> => {
        if (alphaBad) {
          await fsp.mkdir(path.dirname(alphaLexicalFile), { recursive: true });
          await fsp.writeFile(alphaLexicalFile, '{not-json', 'utf-8');
        } else {
          await fsp.rm(alphaLexicalFile, { force: true });
        }
        if (betaBad) {
          await fsp.mkdir(path.dirname(betaLexicalFile), { recursive: true });
          await fsp.writeFile(betaLexicalFile, '{not-json', 'utf-8');
        } else {
          await fsp.rm(betaLexicalFile, { force: true });
        }
      };

      const states: Array<[boolean, boolean]> = [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
        [false, false],
      ];

      // Hybrid mode: total lexical failure keeps dense synthesis and reports 2/2.
      const hybridObserved: Array<unknown> = [];
      for (const [alphaBad, betaBad] of states) {
        await setCorruptState(alphaBad, betaBad);
        const result = await server['handleAskKnowledge']({
          query: 'ZZZZZZ_QHYB_1494',
          knowledge_base_names: ['alpha', 'beta'],
          search_mode: 'hybrid',
          timing: false,
        });
        expect(result.isError).toBeUndefined();
        const textPayload = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
        const structuredPayload = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
        expect(structuredPayload).toEqual(textPayload);
        expect(textPayload.abstention_reason).toBe('no_retrieved_context');
        expect(textPayload.timing).toBeUndefined();
        hybridObserved.push(textPayload.lexical_coverage);
      }
      expect(hybridObserved).toEqual([
        undefined,
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 2 },
        undefined,
      ]);
      expect((await defaultAnswerCache.stats()).outcomes).toMatchObject({ miss: 1, hit: 4 });

      // Lexical mode: total lexical failure stops synthesis with isError: true.
      const lexicalObserved: Array<unknown> = [];
      for (const [alphaBad, betaBad] of states) {
        await setCorruptState(alphaBad, betaBad);
        const result = await server['handleAskKnowledge']({
          query: 'ZZZZZZ_QLEX_1494',
          knowledge_base_names: ['alpha', 'beta'],
          search_mode: 'lexical',
          timing: false,
        });
        if (alphaBad && betaBad) {
          expect(result.isError).toBe(true);
          expect((result.content[0] as { text: string }).text).toContain(
            'lexical retrieval failed for every scoped knowledge base: alpha, beta',
          );
          lexicalObserved.push('error');
          continue;
        }
        expect(result.isError).toBeUndefined();
        const textPayload = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
        const structuredPayload = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
        expect(structuredPayload).toEqual(textPayload);
        expect(textPayload.abstention_reason).toBe('no_retrieved_context');
        expect(textPayload.timing).toBeUndefined();
        lexicalObserved.push(textPayload.lexical_coverage);
      }
      expect(lexicalObserved).toEqual([
        undefined,
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 1 },
        'error',
        undefined,
      ]);
      expect((await defaultAnswerCache.stats()).outcomes).toMatchObject({ miss: 2, hit: 7 });
    } finally {
      if (prevAskCache === undefined) delete process.env.KB_ASK_CACHE;
      else process.env.KB_ASK_CACHE = prevAskCache;
    }
  });

  it('handleRetrieveKnowledge forwards knowledge_base_name to updateIndex; passes undefined otherwise', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({ query: 'q', knowledge_base_name: 'alpha' });
    expect(updateIndexMock).toHaveBeenLastCalledWith('alpha');

    await server['handleRetrieveKnowledge']({ query: 'q' });
    expect(updateIndexMock).toHaveBeenLastCalledWith(undefined);

    expect(updateIndexMock).toHaveBeenCalledTimes(2);
  });

  it('handleRetrieveKnowledge serializes thrown errors as { isError: true } without crashing', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockRejectedValue(new Error('index boom'));
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q' });

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'index boom',
      },
    });
    // If similaritySearch itself throws, the same error-path must apply.
    similaritySearchMock.mockRejectedValueOnce(new Error('search boom'));
    updateIndexMock.mockResolvedValueOnce(undefined);
    const result2 = await server['handleRetrieveKnowledge']({ query: 'q' });
    expect(result2.isError).toBe(true);
    expect(JSON.parse(result2.content[0].text)).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'search boom',
      },
    });
  });

  it('handleRetrieveKnowledge preserves KBError codes in the MCP error payload', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    updateIndexMock.mockRejectedValue(new KBError('PROVIDER_AUTH', 'provider credentials are invalid'));

    const result = await server['handleRetrieveKnowledge']({ query: 'q' });

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(JSON.parse(result.content[0].text)).toEqual({
      error: {
        code: 'PROVIDER_AUTH',
        message: 'provider credentials are invalid',
      },
    });
  });

  it('handleRetrieveKnowledge emits canonical errors with RFC 009 category mapping (#216)', async () => {
    const tempDir = await setRetrieveEnv();
    const logFile = path.join(tempDir, 'canonical-error.log');
    process.env.LOG_FILE = logFile;
    process.env.KB_LOG_FORMAT = 'canonical';

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    updateIndexMock.mockRejectedValue(new KBError('PROVIDER_TIMEOUT', 'provider timed out'));

    const result = await server['handleRetrieveKnowledge']({ query: 'q' });

    expect(result.isError).toBe(true);
    const events = await readCanonicalEvents(logFile);
    const retrieveEvent = events.find((event) => event.tool === 'retrieve_knowledge');
    expect(retrieveEvent).toMatchObject({
      schema_version: 'kb-canonical.v1',
      process: 'mcp',
      tool: 'retrieve_knowledge',
      error: {
        code: 'PROVIDER_TIMEOUT',
        category: 'provider',
      },
    });
    expect(events).toContainEqual(expect.objectContaining({
      event: 'write_lock',
      lock_resource_kind: 'model_index',
      error: {
        code: 'PROVIDER_TIMEOUT',
        category: 'provider',
      },
    }));
  });

  it('threshold argument flows through to similaritySearch(query, 10, threshold, kb, filters)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({ query: 'q', threshold: 0.5 });
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 10, 0.5, undefined, undefined, expect.any(Object));

    await server['handleRetrieveKnowledge']({ query: 'q' });
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 10, undefined, undefined, undefined, expect.any(Object));

    expect(similaritySearchMock).toHaveBeenCalledTimes(2);
  });

  it('handleRetrieveKnowledge forwards knowledge_base_name to similaritySearch (#71)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({ query: 'q', knowledge_base_name: 'alpha' });
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 10, undefined, 'alpha', undefined, expect.any(Object));

    await server['handleRetrieveKnowledge']({
      query: 'q',
      knowledge_base_name: 'alpha',
      threshold: 0.25,
    });
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 10, 0.25, 'alpha', undefined, expect.any(Object));
  });

  // --- handleRetrieveKnowledge k / search_mode (#973) -----------------------

  it('handleRetrieveKnowledge honors a custom k, capping the dense FAISS fetch (#973)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({ query: 'q', k: 3 });
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 3, undefined, undefined, undefined, expect.any(Object));
  });

  it('handleRetrieveKnowledge rejects an out-of-range k at the tool schema boundary (#973)', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const schema = toolInputSchema(server, 'retrieve_knowledge');
    expect(() => schema.parse({ query: 'q', k: 0 })).toThrow();
    expect(() => schema.parse({ query: 'q', k: 51 })).toThrow();
    expect(schema.parse({ query: 'q', k: 3 }).k).toBe(3);
  });

  it('handleRetrieveKnowledge runs a BM25-only lexical search_mode and formats results like dense (#973)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'LEXICAL_MODE_QUERY matches this document.\n');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'LEXICAL_MODE_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'lexical',
    });

    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Mode: lexical');
    expect(text).toContain('LEXICAL_MODE_QUERY');
    // Dense FAISS is never consulted for a pure lexical request.
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('handleRetrieveKnowledge returns isError when every scoped lexical index fails (#1418)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'LEXICAL_FAILURE_QUERY appears here.\n');
    const lexicalDir = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha');
    await fsp.mkdir(lexicalDir, { recursive: true });
    await fsp.writeFile(path.join(lexicalDir, 'index.json'), '{not-json', 'utf-8');

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'LEXICAL_FAILURE_QUERY',
      knowledge_base_name: 'alpha',
      search_mode: 'lexical',
    });

    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({
      error: {
        code: expect.any(String),
        message: expect.stringContaining('every scoped knowledge base'),
      },
    });
  });

  it('handleRetrieveKnowledge keeps partial lexical results successful when only some KBs fail (#1418)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'broken index lives here.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'LEXICAL_PARTIAL_QUERY appears in the surviving index.\n');
    const lexicalDir = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha');
    await fsp.mkdir(lexicalDir, { recursive: true });
    await fsp.writeFile(path.join(lexicalDir, 'index.json'), '{not-json', 'utf-8');

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'LEXICAL_PARTIAL_QUERY',
      search_mode: 'lexical',
    });

    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('LEXICAL_PARTIAL_QUERY');
    expect(text).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((result as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      lexical_coverage: { scoped: 2, failed: 1 },
    });
    expect((result as { structuredContent?: Record<string, unknown> }).structuredContent?.degraded).toBeUndefined();

    // Zero-hit partial failure (#1459): caller must still see that scope coverage was incomplete.
    // Avoid overlapping tokens like "lexical" or "query" with the surviving document text.
    const emptyPartial = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1459',
      search_mode: 'lexical',
    });
    expect(emptyPartial.isError).toBeUndefined();
    const emptyPartialText = (emptyPartial.content[0] as { text: string }).text;
    expect(emptyPartialText).toContain('_No similar results found._');
    expect(emptyPartialText).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((emptyPartial as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      lexical_coverage: { scoped: 2, failed: 1 },
    });
    expect((emptyPartial as { structuredContent?: Record<string, unknown> }).structuredContent?.degraded).toBeUndefined();

    // Repair the broken index and repeat the same absent query: no notice or coverage metadata.
    await fsp.rm(path.join(lexicalDir, 'index.json'), { force: true });
    const healthyEmpty = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1459',
      search_mode: 'lexical',
    });
    expect(healthyEmpty.isError).toBeUndefined();
    const healthyEmptyText = (healthyEmpty.content[0] as { text: string }).text;
    expect(healthyEmptyText).toContain('_No similar results found._');
    expect(healthyEmptyText).not.toContain('Partial lexical coverage');
    expect((healthyEmpty as { structuredContent?: Record<string, unknown> }).structuredContent?.lexical_coverage).toBeUndefined();
  });

  it('handleRetrieveKnowledge reports partial lexical coverage when the second scoped KB fails with zero hits (#1459)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'healthy index lives here.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'broken index lives here.\n');
    const lexicalDir = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'beta');
    await fsp.mkdir(lexicalDir, { recursive: true });
    await fsp.writeFile(path.join(lexicalDir, 'index.json'), '{not-json', 'utf-8');

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1459',
      search_mode: 'lexical',
    });

    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('_No similar results found._');
    expect(text).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((result as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      lexical_coverage: { scoped: 2, failed: 1 },
    });
    expect((result as { structuredContent?: Record<string, unknown> }).structuredContent?.degraded).toBeUndefined();
  });

  it('handleRetrieveKnowledge reports partial lexical coverage in hybrid mode and omits it when all KBs succeed (#1477)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'broken hybrid lexical index lives here.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'HYBRID_PARTIAL_QUERY appears in the surviving lexical index.\n');
    const lexicalDir = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha');
    await fsp.mkdir(lexicalDir, { recursive: true });
    await fsp.writeFile(path.join(lexicalDir, 'index.json'), '{not-json', 'utf-8');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Dense hit from healthy vector leg', metadata: { source: path.join(betaDir, 'dense.md'), chunkIndex: 0 }, score: 0.1 },
    ]);

    const server = await freshServer();
    const partial = await server['handleRetrieveKnowledge']({
      query: 'HYBRID_PARTIAL_QUERY',
      search_mode: 'hybrid',
    });

    expect(partial.isError).toBeUndefined();
    const partialText = (partial.content[0] as { text: string }).text;
    expect(partialText).toContain('Mode: hybrid');
    expect(partialText).toContain('HYBRID_PARTIAL_QUERY');
    expect(partialText).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((partial as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      lexical_coverage: { scoped: 2, failed: 1 },
    });
    expect((partial as { structuredContent?: Record<string, unknown> }).structuredContent?.degraded).toBeUndefined();

    // Repair the broken lexical index and repeat: coverage metadata and notice are omitted.
    await fsp.rm(path.join(lexicalDir, 'index.json'), { force: true });
    const healthy = await server['handleRetrieveKnowledge']({
      query: 'HYBRID_PARTIAL_QUERY',
      search_mode: 'hybrid',
    });

    expect(healthy.isError).toBeUndefined();
    const healthyText = (healthy.content[0] as { text: string }).text;
    expect(healthyText).toContain('Mode: hybrid');
    expect(healthyText).not.toContain('Partial lexical coverage');
    expect((healthy as { structuredContent?: Record<string, unknown> }).structuredContent?.lexical_coverage).toBeUndefined();
  });

  it('handleRetrieveKnowledge reports partial lexical coverage on hybrid degraded lexical-only fallback (#1477)', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'broken degraded hybrid lexical index.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'DEGRADED_HYBRID_PARTIAL_QUERY survives fallback.\n');
    const lexicalDir = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha');
    await fsp.mkdir(lexicalDir, { recursive: true });
    await fsp.writeFile(path.join(lexicalDir, 'index.json'), '{not-json', 'utf-8');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_UNAVAILABLE', 'embedding provider unavailable'));
    const result = await server['handleRetrieveKnowledge']({
      query: 'DEGRADED_HYBRID_PARTIAL_QUERY',
      search_mode: 'hybrid',
    });

    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Mode: degraded lexical-only (reason: provider_unavailable; original mode hybrid)');
    expect(text).toContain('DEGRADED_HYBRID_PARTIAL_QUERY');
    expect(text).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((result as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      degraded: true,
      degrade_reason: 'provider_unavailable',
      degraded_stages: [{ stage: 'dense', reason: 'provider_unavailable' }],
      lexical_coverage: { scoped: 2, failed: 1 },
    });
  });

  it('handleRetrieveKnowledge reports partial lexical coverage on dense degraded fallback with named subset and clears on recovery (#1484)', async () => {
    const tempDir = await setRetrieveEnv();
    process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR = 'on';
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    const gammaDir = path.join(tempDir, 'gamma');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.mkdir(gammaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'alpha content for dense degraded fallback.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'beta content for dense degraded fallback.\n');
    await fsp.writeFile(path.join(gammaDir, 'doc.md'), 'gamma stays outside the requested subset.\n');
    const alphaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha', 'index.json');
    const betaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'beta', 'index.json');
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const { KBError } = await import('./errors.js');
    similaritySearchMock.mockRejectedValue(new KBError('PROVIDER_TIMEOUT', 'embedding provider timed out'));

    // 1) Healthy subset: dense degradation visible, lexical_coverage absent.
    const healthy1 = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1484',
      knowledge_base_names: ['alpha', 'beta'],
      search_mode: 'dense',
    });
    expect(healthy1.isError).toBeUndefined();
    const healthy1Text = (healthy1.content[0] as { text: string }).text;
    expect(healthy1Text).toContain('Mode: degraded lexical-only (reason: provider_timeout; original mode dense)');
    expect(healthy1Text).not.toContain('Partial lexical coverage');
    const healthy1Structured = (healthy1 as { structuredContent?: Record<string, unknown> }).structuredContent;
    expect(healthy1Structured).toMatchObject({
      degraded: true,
      degrade_reason: 'provider_timeout',
      degraded_stages: [{ stage: 'dense', reason: 'provider_timeout' }],
    });
    expect(healthy1Structured?.gate_verdict).toBeDefined();
    expect(healthy1Structured?.lexical_coverage).toBeUndefined();

    // 2) alpha fails within ['alpha', 'beta'] (gamma on disk): denominator must be 2, not 3.
    await fsp.mkdir(path.dirname(alphaLexicalFile), { recursive: true });
    await fsp.writeFile(alphaLexicalFile, '{not-json', 'utf-8');
    const alphaFailed = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1484',
      knowledge_base_names: ['alpha', 'beta'],
      search_mode: 'dense',
    });
    expect(alphaFailed.isError).toBeUndefined();
    const alphaFailedText = (alphaFailed.content[0] as { text: string }).text;
    expect(alphaFailedText).toContain('Mode: degraded lexical-only (reason: provider_timeout; original mode dense)');
    expect(alphaFailedText).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    const alphaFailedStructured = (alphaFailed as { structuredContent?: Record<string, unknown> }).structuredContent;
    expect(alphaFailedStructured).toMatchObject({
      degraded: true,
      degrade_reason: 'provider_timeout',
      degraded_stages: [{ stage: 'dense', reason: 'provider_timeout' }],
      lexical_coverage: { scoped: 2, failed: 1 },
    });
    expect(alphaFailedStructured?.gate_verdict).toBeDefined();

    // 3) Repair alpha, corrupt beta: still { scoped: 2, failed: 1 }.
    await fsp.rm(alphaLexicalFile, { force: true });
    await fsp.mkdir(path.dirname(betaLexicalFile), { recursive: true });
    await fsp.writeFile(betaLexicalFile, '{not-json', 'utf-8');
    const betaFailed = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1484',
      knowledge_base_names: ['alpha', 'beta'],
      search_mode: 'dense',
    });
    expect(betaFailed.isError).toBeUndefined();
    const betaFailedText = (betaFailed.content[0] as { text: string }).text;
    expect(betaFailedText).toContain('Partial lexical coverage: 1 of 2 scoped knowledge bases failed to search.');
    expect((betaFailed as { structuredContent?: Record<string, unknown> }).structuredContent).toMatchObject({
      degraded: true,
      degrade_reason: 'provider_timeout',
      lexical_coverage: { scoped: 2, failed: 1 },
    });

    // 4) Repair beta and retry: coverage notice and metadata clear.
    await fsp.rm(betaLexicalFile, { force: true });
    const recovered = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1484',
      knowledge_base_names: ['alpha', 'beta'],
      search_mode: 'dense',
    });
    expect(recovered.isError).toBeUndefined();
    expect((recovered.content[0] as { text: string }).text).not.toContain('Partial lexical coverage');
    expect((recovered as { structuredContent?: Record<string, unknown> }).structuredContent?.lexical_coverage).toBeUndefined();

    // 5) Both scoped lexical indexes fail: original provider error is thrown.
    await fsp.writeFile(alphaLexicalFile, '{not-json', 'utf-8');
    await fsp.writeFile(betaLexicalFile, '{not-json', 'utf-8');
    const allFailed = await server['handleRetrieveKnowledge']({
      query: 'ZZZZZZ_ABSENT_SENTINEL_1484',
      knowledge_base_names: ['alpha', 'beta'],
      search_mode: 'dense',
    });
    expect(allFailed.isError).toBe(true);
    expect((allFailed.content[0] as { text: string }).text).toContain('embedding provider timed out');
  });

  it('handleRetrieveKnowledge reports unavailable lexical coverage when all scoped lexical indexes fail in normal hybrid mode (#1483)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    const betaDir = path.join(tempDir, 'beta');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.mkdir(betaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'alpha content for all-failed hybrid lexical leg.\n');
    await fsp.writeFile(path.join(betaDir, 'doc.md'), 'beta content for all-failed hybrid lexical leg.\n');
    const alphaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'alpha', 'index.json');
    const betaLexicalFile = path.join(process.env.FAISS_INDEX_PATH as string, 'lexical', 'beta', 'index.json');
    await fsp.mkdir(path.dirname(alphaLexicalFile), { recursive: true });
    await fsp.mkdir(path.dirname(betaLexicalFile), { recursive: true });
    await fsp.writeFile(alphaLexicalFile, '{not-json', 'utf-8');
    await fsp.writeFile(betaLexicalFile, '{not-json', 'utf-8');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Dense hit survives total lexical outage', metadata: { source: path.join(betaDir, 'dense.md'), chunkIndex: 0 }, score: 0.1 },
    ]);

    const server = await freshServer();
    const allLexFailed = await server['handleRetrieveKnowledge']({
      query: 'ALL_LEX_FAILED_HYBRID_1483',
      search_mode: 'hybrid',
    });

    expect(allLexFailed.isError).toBeUndefined();
    const failedText = (allLexFailed.content[0] as { text: string }).text;
    expect(failedText).toContain('Mode: hybrid');
    expect(failedText).toContain('Dense hit survives total lexical outage');
    expect(failedText).toContain('Lexical coverage unavailable: 2 of 2 scoped knowledge bases failed to search.');
    const failedStructured = (allLexFailed as { structuredContent?: Record<string, unknown> }).structuredContent;
    expect(failedStructured).toMatchObject({
      lexical_coverage: { scoped: 2, failed: 2 },
    });
    expect(failedStructured?.degraded).toBeUndefined();

    // Repair both lexical indexes and retry: coverage notice and metadata clear.
    await fsp.rm(alphaLexicalFile, { force: true });
    await fsp.rm(betaLexicalFile, { force: true });
    const recovered = await server['handleRetrieveKnowledge']({
      query: 'ALL_LEX_FAILED_HYBRID_1483',
      search_mode: 'hybrid',
    });
    expect(recovered.isError).toBeUndefined();
    const recoveredText = (recovered.content[0] as { text: string }).text;
    expect(recoveredText).not.toContain('Lexical coverage unavailable');
    expect(recoveredText).not.toContain('Partial lexical coverage');
    expect((recovered as { structuredContent?: Record<string, unknown> }).structuredContent?.lexical_coverage).toBeUndefined();
  });

  it('handleRetrieveKnowledge resolves search_mode "auto" to hybrid for a code-token query (#973)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaDir = path.join(tempDir, 'alpha');
    await fsp.mkdir(alphaDir, { recursive: true });
    await fsp.writeFile(path.join(alphaDir, 'doc.md'), 'AUTO_MODE_TOKEN appears in this error-code-like query.\n');
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'AUTO_MODE_TOKEN', // matches the "constant or error-code token" auto heuristic -> hybrid
      knowledge_base_name: 'alpha',
      search_mode: 'auto',
    });

    expect(result.isError).toBeUndefined();
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('Mode: hybrid');
  });

  it('handleRetrieveKnowledge omitting k/search_mode keeps 10 dense hits unchanged (#973 no-regression)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      { pageContent: 'Alpha content', metadata: { source: '/kb/a.md' }, score: 0.1 },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q', knowledge_base_name: 'alpha' });

    expect(result.isError).toBeUndefined();
    expect(similaritySearchMock).toHaveBeenLastCalledWith('q', 10, undefined, 'alpha', undefined, expect.any(Object));
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain('Mode:');
    expect(text).toContain('Alpha content');
  });

  it('handleRetrieveKnowledge forwards extensions / path_glob / tags filters (#53)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({
      query: 'q',
      extensions: ['.md'],
      path_glob: 'runbooks/**',
      tags: ['ops', 'oncall'],
    });
    expect(similaritySearchMock).toHaveBeenLastCalledWith(
      'q',
      10,
      undefined,
      undefined,
      { extensions: ['.md'], pathGlob: 'runbooks/**', tags: ['ops', 'oncall'] },
      expect.any(Object),
    );

    await server['handleRetrieveKnowledge']({ query: 'q', extensions: ['.pdf'] });
    expect(similaritySearchMock).toHaveBeenLastCalledWith(
      'q',
      10,
      undefined,
      undefined,
      { extensions: ['.pdf'], pathGlob: undefined, tags: undefined },
      expect.any(Object),
    );
  });

  it('handleRetrieveKnowledge forwards since / until mtime filters (#609)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    await server['handleRetrieveKnowledge']({
      query: 'q',
      since: '30d',
      until: '24h',
    });

    expect(similaritySearchMock).toHaveBeenLastCalledWith(
      'q',
      10,
      undefined,
      undefined,
      { extensions: undefined, pathGlob: undefined, tags: undefined, since: '30d', until: '24h' },
      expect.any(Object),
    );
  });

  it('handleRetrieveKnowledge rejects invalid recency ranges before retrieval (#609)', async () => {
    await setRetrieveEnv();
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([]);

    const server = await freshServer();

    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      since: '24h',
      until: '30d',
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toMatchObject({
      code: 'VALIDATION',
      message: expect.stringContaining('invalid recency range'),
    });
    expect(updateIndexMock).not.toHaveBeenCalled();
    expect(similaritySearchMock).not.toHaveBeenCalled();
  });

  it('handleRetrieveKnowledge scopes returned sources to knowledge_base_name (#71)', async () => {
    const tempDir = await setRetrieveEnv();
    const alphaSource = path.join(tempDir, 'alpha', 'one.md');
    const betaSource = path.join(tempDir, 'beta', 'two.md');

    // The mock stands in for the post-fix similaritySearch contract: when a
    // knowledge_base_name is passed as the 4th arg, only that KB's documents
    // come back. On main the handler never passes the KB name, so kb is
    // undefined, both KBs leak through, and the "no beta source" assertion
    // below fails — demonstrating the bug.
    similaritySearchMock.mockImplementation(async (_query: string, _k: number, _threshold: number | undefined, kb?: string) => {
      const all = [
        { pageContent: 'Alpha body', metadata: { source: alphaSource }, score: 0.1 },
        { pageContent: 'Beta body', metadata: { source: betaSource }, score: 0.2 },
      ];
      if (!kb) return all;
      const prefix = path.join(tempDir, kb) + path.sep;
      return all.filter((d) => d.metadata.source.startsWith(prefix));
    });
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({
      query: 'q',
      knowledge_base_name: 'alpha',
    });

    expect(result.isError).toBeUndefined();
    const text: string = result.content[0].text;
    expect(text).toContain(`"source": ${JSON.stringify(alphaSource)}`);
    // The bug: before the fix, beta's source also leaks into the scoped
    // result. Asserting it does NOT appear is what proves the fix works.
    expect(text).not.toContain(`"source": ${JSON.stringify(betaSource)}`);
  });

  it('runStdio connects before active model warm-up completes so list tools are available (#87)', async () => {
    await setRetrieveEnv();
    let resolveUpdate!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      updateIndexMock.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((finish) => {
          resolveUpdate = finish;
        });
      });
    });
    hasLoadedIndexMock.mockReturnValue(false);

    const server = await freshServer();
    const connectMock = jest.fn().mockResolvedValue(undefined);
    server['mcp'].connect = connectMock;

    await expect(server['runStdio']()).resolves.toBeUndefined();
    expect(connectMock).toHaveBeenCalledTimes(1);

    await updateStarted;
    expect(updateIndexMock).toHaveBeenCalledTimes(1);
    resolveUpdate();
    await server['activeWarmupPromise'];
  });

  describe('process signal handlers (#1356)', () => {
    // Dependencies such as signal-exit (via proper-lockfile) own their own
    // SIGINT/SIGTERM listeners once imported, so assert on the delta over a
    // baseline taken after the server module is loaded.
    const counts = () => ({
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
    });

    it('constructing a server installs no SIGINT/SIGTERM handlers', async () => {
      await setRetrieveEnv();
      const first = await freshServer();
      const baseline = counts();
      new first.constructor();
      expect(counts()).toEqual(baseline);
    });

    it('run() installs SIGINT and SIGTERM handlers once, and shutdown removes them', async () => {
      await setRetrieveEnv();
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockResolvedValue(undefined);
      const baseline = counts();

      await server.run();
      await server.run();
      expect(counts()).toEqual({ sigint: baseline.sigint + 1, sigterm: baseline.sigterm + 1 });

      await server['shutdown']();
      expect(counts()).toEqual(baseline);
    });

    it('run() removes SIGINT and SIGTERM handlers if transport startup throws', async () => {
      await setRetrieveEnv();
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockRejectedValue(new Error('bind failed'));
      const baseline = counts();
      const prevExitCode = process.exitCode;
      try {
        await server.run();
        expect(process.exitCode).toBe(1);
        expect(counts()).toEqual(baseline);
      } finally {
        process.exitCode = prevExitCode;
      }
    });

    // Fire the handlers run() installed on top of the baseline listeners.
    async function runAndGetHandlers(server: any) {
      const baseline = counts();
      await server.run();
      const sigterm = process.listeners('SIGTERM').slice(baseline.sigterm)[0] as (s: NodeJS.Signals) => void;
      const sigint = process.listeners('SIGINT').slice(baseline.sigint)[0] as (s: NodeJS.Signals) => void;
      return {
        sigterm: () => sigterm('SIGTERM'),
        sigint: () => sigint('SIGINT'),
        cleanup: () => {
          process.off('SIGTERM', sigterm);
          process.off('SIGINT', sigint);
        },
      };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('SIGTERM drains the server and exits 0 on stdio, and a repeated signal drains only once', async () => {
      await setRetrieveEnv();
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockResolvedValue(undefined);
      const shutdown = jest.fn().mockResolvedValue(undefined);
      server['shutdown'] = shutdown;
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const handlers = await runAndGetHandlers(server);

      handlers.sigterm();
      await settle();
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(0);
      handlers.cleanup();
    });

    it('a hung drain is abandoned after the drain budget and exits non-zero', async () => {
      await setRetrieveEnv();
      process.env.KB_DAEMON_DRAIN_TIMEOUT_MS = '50';
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockResolvedValue(undefined);
      server['shutdown'] = jest.fn(() => new Promise<void>(() => {})); // e.g. a refresh stuck in an embed call
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const handlers = await runAndGetHandlers(server);
      try {
        handlers.sigterm();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(exit).not.toHaveBeenCalled();
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(1);
      } finally {
        delete process.env.KB_DAEMON_DRAIN_TIMEOUT_MS;
        handlers.cleanup();
      }
    });

    it('a second signal during a hung drain force-exits at once with 128 + signal', async () => {
      await setRetrieveEnv();
      process.env.KB_DAEMON_DRAIN_TIMEOUT_MS = '60000';
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockResolvedValue(undefined);
      let releaseDrain!: () => void;
      const shutdown = jest.fn(() => new Promise<void>((resolve) => { releaseDrain = resolve; }));
      server['shutdown'] = shutdown;
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const handlers = await runAndGetHandlers(server);
      try {
        handlers.sigterm();
        await settle();
        expect(exit).not.toHaveBeenCalled();
        handlers.sigterm();
        await settle();
        expect(exit).toHaveBeenCalledWith(143);
        handlers.sigint();
        await settle();
        expect(exit).toHaveBeenCalledWith(130);
        expect(shutdown).toHaveBeenCalledTimes(1);
        // Let the drain finish while process.exit is still mocked, so its budget
        // timer is cleared and nothing can call the real process.exit later.
        releaseDrain();
        await settle();
      } finally {
        delete process.env.KB_DAEMON_DRAIN_TIMEOUT_MS;
        handlers.cleanup();
      }
    });

    it('a rejected shutdown still exits, non-zero', async () => {
      await setRetrieveEnv();
      const server = await freshServer();
      server['runStdio'] = jest.fn().mockResolvedValue(undefined);
      server['shutdown'] = jest.fn().mockRejectedValue(new Error('idle wait failed'));
      const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      const handlers = await runAndGetHandlers(server);
      handlers.sigint();
      await settle();
      expect(exit).toHaveBeenCalledWith(1);
      handlers.cleanup();
    });
  });

  it('does not start background startup work when shutdown begins during startup (#1419)', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    server['mcp'].connect = jest.fn().mockResolvedValue(undefined);
    server['refreshResourceListFingerprint'] = jest.fn().mockImplementation(async () => {
      server['signalShutdownStarted'] = true;
    });
    server['startActiveManagerWarmup'] = jest.fn();
    server['startTriggerWatcher'] = jest.fn();
    server['startFsWatcher'] = jest.fn().mockResolvedValue(undefined);

    await server['runStdio']();

    expect(server['refreshResourceListFingerprint']).toHaveBeenCalledTimes(1);
    expect(server['startActiveManagerWarmup']).not.toHaveBeenCalled();
    expect(server['startTriggerWatcher']).not.toHaveBeenCalled();
    expect(server['startFsWatcher']).not.toHaveBeenCalled();
  });

  it('startup warm-up rebuilds the active model when initialize finds no loaded index (#87)', async () => {
    await setRetrieveEnv();
    hasLoadedIndexMock.mockReturnValue(false);
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    server['mcp'].connect = jest.fn().mockResolvedValue(undefined);
    server['mcp'].sendLoggingMessage = jest.fn().mockResolvedValue(undefined);

    await server['runStdio']();
    await server['activeWarmupPromise'];

    expect(updateIndexMock).toHaveBeenCalledTimes(1);
    expect(updateIndexMock.mock.calls[0][0]).toBeUndefined();
    expect(updateIndexMock.mock.calls[0][1]).toEqual({
      onProgress: expect.any(Function),
    });
  });

  it('startup warm-up does not rebuild when initialize loads a fresh index (#87)', async () => {
    await setRetrieveEnv();
    hasLoadedIndexMock.mockReturnValue(true);

    const server = await freshServer();
    server['mcp'].connect = jest.fn().mockResolvedValue(undefined);

    await server['runStdio']();
    await server['activeWarmupPromise'];

    expect(initializeMock).toHaveBeenCalledTimes(1);
    expect(updateIndexMock).not.toHaveBeenCalled();
  });

  it('startup warm-up emits MCP logging messages for rebuild progress (#87)', async () => {
    await setRetrieveEnv();
    hasLoadedIndexMock.mockReturnValue(false);
    updateIndexMock.mockImplementationOnce(async (
      _kb: string | undefined,
      opts: {
        onProgress: (progress: {
          processedFiles: number;
          totalFiles: number;
          currentFile: string;
          modelId: string;
        }) => Promise<void>;
      },
    ) => {
      await opts.onProgress({
        processedFiles: 10,
        totalFiles: 25,
        currentFile: '/tmp/kb/doc-10.md',
        modelId: 'huggingface__BAAI-bge-small-en-v1.5',
      });
    });

    const server = await freshServer();
    const sendLoggingMessageMock = jest.fn().mockResolvedValue(undefined);
    server['mcp'].connect = jest.fn().mockResolvedValue(undefined);
    server['mcp'].sendLoggingMessage = sendLoggingMessageMock;

    await server['runStdio']();
    await server['activeWarmupPromise'];

    expect(sendLoggingMessageMock).toHaveBeenCalledWith({
      level: 'info',
      logger: 'knowledge-base-server',
      data: 'Embedded 10/25 files for huggingface__BAAI-bge-small-en-v1.5',
    });
  });

  // Codex review on PR #121 caught that in SSE mode the root `this.mcp` is
  // never connected — every SSE session has its own `McpServer` (built via
  // `createMcpServer`). Calling `sendLoggingMessage` on the unconnected root
  // would silently drop the warm-up notifications. Issue #157 step 4
  // pushed the fan-out into the host (`SseHost.notify` / `StreamableHttp-
  // Host.notify`); the test now pins the server's contract with the host
  // — "delegate to notify, never touch the root mcp" — and the per-session
  // iteration is covered in `transport/sse.test.ts` + `transport/http.
  // test.ts`.
  it('SSE warm-up logging delegates to sseHost.notify; never reaches the unconnected root mcp (#87, #157 step 4)', async () => {
    await setRetrieveEnv();
    hasLoadedIndexMock.mockReturnValue(false);
    updateIndexMock.mockImplementationOnce(async (
      _kb: string | undefined,
      opts: {
        onProgress: (progress: {
          processedFiles: number;
          totalFiles: number;
          currentFile: string;
          modelId: string;
        }) => Promise<void>;
      },
    ) => {
      await opts.onProgress({
        processedFiles: 10,
        totalFiles: 25,
        currentFile: '/tmp/kb/doc-10.md',
        modelId: 'huggingface__BAAI-bge-small-en-v1.5',
      });
    });

    const server = await freshServer();
    server['transportMode'] = 'sse';
    const rootSendLoggingMessageMock = jest.fn().mockResolvedValue(undefined);
    server['mcp'].sendLoggingMessage = rootSendLoggingMessageMock;

    const notifyMock = jest.fn().mockResolvedValue(undefined);
    server['sseHost'] = { notify: notifyMock };

    await server['warmActiveManager']();

    expect(rootSendLoggingMessageMock).not.toHaveBeenCalled();
    expect(notifyMock).toHaveBeenCalledWith(
      'info',
      'knowledge-base-server',
      'Embedded 10/25 files for huggingface__BAAI-bge-small-en-v1.5',
    );
  });

  it('warm-up logging in SSE mode does not crash when sseHost is unset (graceful no-op, #157 step 4)', async () => {
    await setRetrieveEnv();
    hasLoadedIndexMock.mockReturnValue(false);
    updateIndexMock.mockResolvedValue(undefined);

    const server = await freshServer();
    server['transportMode'] = 'sse';
    const rootSendLoggingMessageMock = jest.fn().mockResolvedValue(undefined);
    server['mcp'].sendLoggingMessage = rootSendLoggingMessageMock;
    // sseHost intentionally undefined — the dispatcher must not fall back
    // to the unconnected root mcp, which is the bug this guards against.

    await expect(server['warmActiveManager']()).resolves.toBeUndefined();
    expect(rootSendLoggingMessageMock).not.toHaveBeenCalled();
  });

  // --- tool description overrides (#52, RFC 010 M2) -------------------------
  //
  // These tests assert behaviour visible at the MCP wire surface: the
  // `description` field the agent reads when picking which tool to call.
  // Inspecting `mcp.server._registeredTools` is the only path to that field
  // without spinning up a real client/transport — the SDK exposes neither a
  // public getter nor a `tools/list` shortcut on the server instance. The
  // shape is internal, so if a future SDK upgrade renames it these tests
  // fail loudly rather than silently passing on an empty map.

  function describeOf(server: any, toolName: string): string {
    const registered = server['mcp']._registeredTools as Record<string, { description?: string }>;
    expect(registered).toBeDefined();
    expect(registered[toolName]).toBeDefined();
    return registered[toolName].description ?? '';
  }

  function registeredToolNames(server: any): string[] {
    const registered = server['mcp']._registeredTools as Record<string, unknown>;
    expect(registered).toBeDefined();
    return Object.keys(registered);
  }

  function annotationsOf(server: any, toolName: string): Record<string, unknown> | undefined {
    const registered = server['mcp']._registeredTools as Record<
      string,
      { annotations?: Record<string, unknown> }
    >;
    expect(registered).toBeDefined();
    expect(registered[toolName]).toBeDefined();
    return registered[toolName].annotations;
  }

  // Issue #798 — every tool must advertise its advisory ToolAnnotations so MCP
  // clients can gate auto-approval and confirm destructive writes. The ten
  // readers are read-only; the three ingest-gated writes carry hand-reviewed
  // destructive/idempotent hints (delete is the only destructive one).
  it('registers each of the 14 tools with the expected ToolAnnotations hints', async () => {
    await setRetrieveEnv();
    process.env.KB_INGEST_ENABLED = 'true';
    const server = await freshServer();

    // All 14 tools present so we can assert the writes too.
    expect(registeredToolNames(server)).toEqual(
      expect.arrayContaining([
        'list_knowledge_bases',
        'retrieve_knowledge',
        'ask_knowledge',
        'list_models',
        'kb_stats',
        'diff_index',
        'find_related',
        'list_facets',
        'recommend_knowledge_base',
        'export_citations',
        'reindex_status',
        'add_document',
        'delete_document',
        'reindex_knowledge_base',
      ]),
    );

    for (const readOnlyTool of [
      'list_knowledge_bases',
      'retrieve_knowledge',
      'ask_knowledge',
      'list_models',
      'kb_stats',
      'diff_index',
      'find_related',
      'list_facets',
      'recommend_knowledge_base',
      'export_citations',
      'reindex_status',
    ]) {
      expect(annotationsOf(server, readOnlyTool)).toMatchObject({ readOnlyHint: true });
    }

    // add_document / reindex: mutating but additive and idempotent.
    expect(annotationsOf(server, 'add_document')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(annotationsOf(server, 'reindex_knowledge_base')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });

    // delete_document: the sole destructive write.
    expect(annotationsOf(server, 'delete_document')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });

    // A read-only tool must never advertise a destructive hint.
    expect(annotationsOf(server, 'retrieve_knowledge')).not.toMatchObject({ destructiveHint: true });
  });

  it('KB_INGEST_ENABLED=false hides MCP ingest tools while preserving read tools and resources', async () => {
    const tempDir = await setRetrieveEnv();
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    await fsp.writeFile(path.join(tempDir, 'alpha', 'note.md'), '# Alpha\n');

    delete process.env.KB_INGEST_ENABLED;
    const defaultServer = await freshServer();
    expect(registeredToolNames(defaultServer)).toEqual(expect.arrayContaining([
      'add_document',
      'delete_document',
      'reindex_knowledge_base',
    ]));

    process.env.KB_INGEST_ENABLED = 'false';
    const readOnlyServer = await freshServer();
    const tools = registeredToolNames(readOnlyServer);

    expect(tools).toEqual(expect.arrayContaining([
      'list_knowledge_bases',
      'retrieve_knowledge',
      'ask_knowledge',
      'list_models',
      'kb_stats',
      'diff_index',
      'list_facets',
    ]));
    expect(tools).not.toContain('add_document');
    expect(tools).not.toContain('delete_document');
    expect(tools).not.toContain('reindex_knowledge_base');

    const resources = await readOnlyServer['handleListResources']();
    expect(resources.resources.map((resource: { uri: string }) => resource.uri)).toContain('kb://alpha/note.md');
  });

  it('advertises MCP completions and registers completion/complete', async () => {
    await setRetrieveEnv();

    const server = await freshServer();
    const mcp = server['mcp'];

    expect(mcp.server.getCapabilities()).toMatchObject({ completions: {} });
    expect(mcp.server._requestHandlers.has(CompleteRequestSchema.shape.method.value)).toBe(true);
  });

  it('with neither override env set, tool descriptions match the legacy hard-coded strings', async () => {
    delete process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION;
    delete process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION;
    await setRetrieveEnv();

    const server = await freshServer();

    expect(describeOf(server, 'list_knowledge_bases')).toBe(
      'Lists the available knowledge bases. Returns a JSON array of knowledge-base names by default. Pass include_counts: true to instead return one object per shelf, { name, document_count }, where document_count is the number of ingestable documents on that shelf (0 for an empty shelf).'
    );
    expect(describeOf(server, 'retrieve_knowledge')).toBe(
      'Retrieves similar chunks from the knowledge base based on a query. Optionally, if a knowledge base is specified, only that one is searched; otherwise, all available knowledge bases are considered. By default, at most 10 documents are returned. Dense retrieval limits results to a similarity score of 2 by default; a different threshold can optionally be provided. Hybrid retrieval does not apply this threshold because both legs are over-fetched for fusion.'
    );
    expect(describeOf(server, 'ask_knowledge')).toContain('Answers a question from retrieved knowledge-base context');
    expect(describeOf(server, 'ask_knowledge')).toContain('abstention_reason');
    expect(describeOf(server, 'delete_document')).toContain('purged from the index');
    expect(describeOf(server, 'delete_document')).toContain('Orphan vectors');
    expect(describeOf(server, 'diff_index')).toContain('retrieval-result churn');
  });

  it('RETRIEVE_KNOWLEDGE_DESCRIPTION overrides only the retrieve_knowledge description', async () => {
    await setRetrieveEnv();
    process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION = 'custom retrieve desc';
    delete process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION;

    const server = await freshServer();

    expect(describeOf(server, 'retrieve_knowledge')).toBe('custom retrieve desc');
    // list_knowledge_bases must not be affected by the retrieve override.
    expect(describeOf(server, 'list_knowledge_bases')).toBe(
      'Lists the available knowledge bases. Returns a JSON array of knowledge-base names by default. Pass include_counts: true to instead return one object per shelf, { name, document_count }, where document_count is the number of ingestable documents on that shelf (0 for an empty shelf).'
    );
  });

  it('LIST_KNOWLEDGE_BASES_DESCRIPTION overrides only the list_knowledge_bases description', async () => {
    await setRetrieveEnv();
    process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION = 'custom list desc';
    delete process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION;

    const server = await freshServer();

    expect(describeOf(server, 'list_knowledge_bases')).toBe('custom list desc');
    // retrieve_knowledge must not be affected by the list override.
    expect(describeOf(server, 'retrieve_knowledge')).toBe(
      'Retrieves similar chunks from the knowledge base based on a query. Optionally, if a knowledge base is specified, only that one is searched; otherwise, all available knowledge bases are considered. By default, at most 10 documents are returned. Dense retrieval limits results to a similarity score of 2 by default; a different threshold can optionally be provided. Hybrid retrieval does not apply this threshold because both legs are over-fetched for fusion.'
    );
  });

  it('empty-string override env vars fall back to the defaults, not the empty string', async () => {
    await setRetrieveEnv();
    process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION = '';
    process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION = '';

    const server = await freshServer();

    expect(describeOf(server, 'retrieve_knowledge')).toBe(
      'Retrieves similar chunks from the knowledge base based on a query. Optionally, if a knowledge base is specified, only that one is searched; otherwise, all available knowledge bases are considered. By default, at most 10 documents are returned. Dense retrieval limits results to a similarity score of 2 by default; a different threshold can optionally be provided. Hybrid retrieval does not apply this threshold because both legs are over-fetched for fusion.'
    );
    expect(describeOf(server, 'list_knowledge_bases')).toBe(
      'Lists the available knowledge bases. Returns a JSON array of knowledge-base names by default. Pass include_counts: true to instead return one object per shelf, { name, document_count }, where document_count is the number of ingestable documents on that shelf (0 for an empty shelf).'
    );
  });

  // --- sanitizeMetadataForWire + FRONTMATTER_EXTRAS_WIRE_VISIBLE (RFC 011 §7.1 R1) ---

  it('handleRetrieveKnowledge strips frontmatter.extras from the wire by default (§9 S8 leak test)', async () => {
    await setRetrieveEnv();
    delete process.env.FRONTMATTER_EXTRAS_WIRE_VISIBLE;
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      {
        pageContent: 'chunk',
        metadata: {
          source: '/kb/paper.md',
          frontmatter: {
            arxiv_id: '2604.1',
            extras: { sentinel_key: 'SECRET_VALUE_XYZ' },
          },
        },
        score: 0.1,
      },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q' });
    const text: string = result.content[0].text;

    // The sentinel value MUST NOT appear anywhere in the response body.
    expect(text).not.toContain('SECRET_VALUE_XYZ');
    expect(text).not.toContain('sentinel_key');
    expect(text).not.toContain('"extras"');
    // Other whitelisted fields are preserved.
    expect(text).toContain('"arxiv_id": "2604.1"');
  });

  it('handleRetrieveKnowledge surfaces frontmatter.extras when FRONTMATTER_EXTRAS_WIRE_VISIBLE=true', async () => {
    await setRetrieveEnv();
    process.env.FRONTMATTER_EXTRAS_WIRE_VISIBLE = 'true';
    updateIndexMock.mockResolvedValue(undefined);
    similaritySearchMock.mockResolvedValue([
      {
        pageContent: 'chunk',
        metadata: {
          source: '/kb/paper.md',
          frontmatter: {
            arxiv_id: '2604.1',
            extras: { sentinel_key: 'SECRET_VALUE_XYZ' },
          },
        },
        score: 0.1,
      },
    ]);

    const server = await freshServer();
    const result = await server['handleRetrieveKnowledge']({ query: 'q' });
    const text: string = result.content[0].text;

    expect(text).toContain('SECRET_VALUE_XYZ');
    expect(text).toContain('"extras"');
  });

  it('sanitizeMetadataForWire passes through metadata with no frontmatter unchanged', async () => {
    const { sanitizeMetadataForWire } = await import('./formatter.js');
    const md = { source: '/kb/a.md', relativePath: 'a.md', tags: ['x'] };
    expect(sanitizeMetadataForWire(md, false)).toBe(md);
    expect(sanitizeMetadataForWire(md, true)).toBe(md);
  });

  it('sanitizeMetadataForWire passes through metadata whose frontmatter has no extras', async () => {
    const { sanitizeMetadataForWire } = await import('./formatter.js');
    const md = {
      source: '/kb/a.md',
      frontmatter: { arxiv_id: '2604.1', title: 'X' },
    };
    // No extras present → identity (no clone needed).
    expect(sanitizeMetadataForWire(md, false)).toBe(md);
  });

  it('sanitizeMetadataForWire does not mutate the input object', async () => {
    const { sanitizeMetadataForWire } = await import('./formatter.js');
    const md = {
      source: '/kb/a.md',
      frontmatter: {
        arxiv_id: '2604.1',
        extras: { leak: 'bad' },
      },
    };
    const originalExtras = (md.frontmatter as any).extras;
    const result = sanitizeMetadataForWire(md, false);
    // Input preserved — critical: the same metadata object sits on the
    // Document cached inside FaissStore, so a mutating sanitizer would
    // corrupt it for subsequent queries.
    expect((md.frontmatter as any).extras).toBe(originalExtras);
    // Output diverges — extras removed from the returned clone.
    expect((result as any).frontmatter.extras).toBeUndefined();
    expect((result as any).frontmatter.arxiv_id).toBe('2604.1');
  });

  // --- #660: bounded MCP tool inputs ----------------------------------------
  // The zod input schemas registered on the MCP tools must reject oversized
  // free-form inputs (query text, extensions[]/tags[] arrays, path_glob length
  // and wildcard complexity) so a hostile client cannot drive unbounded work.
  // These assert against the ACTUAL schema wired into each tool, not a copy.

  function toolInputSchema(server: any, toolName: string): any {
    const tool = server['mcp']['_registeredTools'][toolName];
    if (!tool) throw new Error(`tool ${toolName} not registered`);
    return tool.inputSchema;
  }

  // Read the bounds from the same (freshly reset) module instance the server
  // was built from, so the test sizes track the real wired defaults.
  async function inputBounds(): Promise<{
    KB_MAX_QUERY_CHARS: number;
    KB_MAX_FILTER_ITEMS: number;
    KB_MAX_GLOB_CHARS: number;
    KB_MAX_GLOB_WILDCARDS: number;
  }> {
    return import('./KnowledgeBaseServer.js');
  }

  it('retrieve_knowledge rejects a query longer than KB_MAX_QUERY_CHARS', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const { KB_MAX_QUERY_CHARS } = await inputBounds();
    const schema = toolInputSchema(server, 'retrieve_knowledge');
    // At the cap: accepted.
    expect(schema.safeParse({ query: 'a'.repeat(KB_MAX_QUERY_CHARS) }).success).toBe(true);
    // One over the cap: rejected.
    const over = schema.safeParse({ query: 'a'.repeat(KB_MAX_QUERY_CHARS + 1) });
    expect(over.success).toBe(false);
    expect(JSON.stringify(over.error)).toContain('at most');
  });

  it('retrieve_knowledge rejects extensions[] and tags[] longer than KB_MAX_FILTER_ITEMS', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const { KB_MAX_FILTER_ITEMS } = await inputBounds();
    const schema = toolInputSchema(server, 'retrieve_knowledge');
    const okItems = Array.from({ length: KB_MAX_FILTER_ITEMS }, () => '.md');
    const tooMany = Array.from({ length: KB_MAX_FILTER_ITEMS + 1 }, () => '.md');
    expect(schema.safeParse({ query: 'q', extensions: okItems }).success).toBe(true);
    expect(schema.safeParse({ query: 'q', extensions: tooMany }).success).toBe(false);
    expect(schema.safeParse({ query: 'q', tags: okItems }).success).toBe(true);
    expect(schema.safeParse({ query: 'q', tags: tooMany }).success).toBe(false);
  });

  it('retrieve_knowledge rejects an over-long or over-complex path_glob', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const { KB_MAX_GLOB_CHARS, KB_MAX_GLOB_WILDCARDS } = await inputBounds();
    const schema = toolInputSchema(server, 'retrieve_knowledge');
    // Within bounds: accepted.
    expect(schema.safeParse({ query: 'q', path_glob: 'runbooks/**' }).success).toBe(true);
    // Over the length cap (non-wildcard chars, so only length triggers).
    const longGlob = 'a'.repeat(KB_MAX_GLOB_CHARS + 1);
    expect(schema.safeParse({ query: 'q', path_glob: longGlob }).success).toBe(false);
    // Over the wildcard-complexity cap (short string, only wildcards trigger).
    const complexGlob = '*'.repeat(KB_MAX_GLOB_WILDCARDS + 1);
    expect(complexGlob.length).toBeLessThanOrEqual(KB_MAX_GLOB_CHARS);
    const complex = schema.safeParse({ query: 'q', path_glob: complexGlob });
    expect(complex.success).toBe(false);
    expect(JSON.stringify(complex.error)).toContain('wildcard');
  });

  it('ask_knowledge rejects a query longer than KB_MAX_QUERY_CHARS', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const { KB_MAX_QUERY_CHARS } = await inputBounds();
    const schema = toolInputSchema(server, 'ask_knowledge');
    expect(schema.safeParse({ query: 'a'.repeat(KB_MAX_QUERY_CHARS) }).success).toBe(true);
    expect(schema.safeParse({ query: 'a'.repeat(KB_MAX_QUERY_CHARS + 1) }).success).toBe(false);
  });

  it('diff_index bounds per-query length and the queries[] array size', async () => {
    await setRetrieveEnv();
    const server = await freshServer();
    const { KB_MAX_QUERY_CHARS, KB_MAX_FILTER_ITEMS } = await inputBounds();
    const schema = toolInputSchema(server, 'diff_index');
    const base = { before: '1', after: '2' };
    expect(schema.safeParse({ ...base, queries: ['ok'] }).success).toBe(true);
    // A single over-long query is rejected.
    expect(
      schema.safeParse({ ...base, queries: ['a'.repeat(KB_MAX_QUERY_CHARS + 1)] }).success,
    ).toBe(false);
    // Too many queries is rejected.
    const tooMany = Array.from({ length: KB_MAX_FILTER_ITEMS + 1 }, () => 'q');
    expect(schema.safeParse({ ...base, queries: tooMany }).success).toBe(false);
  });
});
