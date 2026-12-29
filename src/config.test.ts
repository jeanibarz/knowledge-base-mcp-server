import {
  resolveAskCacheDiskMaxBytes,
  resolveQueryCacheDiskMaxBytes,
} from './config/cache.js';
import {
  parseKbLargeFilePolicy,
  parseKbMaxExtractedTextBytes,
  parseKbMaxFileBytes,
} from './config/ingest.js';
import {
  resolveFlatSearchP95AdvisoryMs,
  resolveHnswIndexConfig,
  resolveFaissIndexType,
  resolveIndexType,
  resolveChunkSize,
  resolveIndexingBatchSize,
  resolveIndexingConcurrency,
} from './config/indexing.js';
import {
  parseKBLogFormat,
  parseKBLogMaxBytes,
  parseKBSlowQueryMs,
} from './config/logging.js';
import {
  clampTimeoutMs,
  isKnownEmbeddingProvider,
  KNOWN_EMBEDDING_PROVIDERS,
  MAX_SETTIMEOUT_MS,
  parseEmbeddingProvider,
  parseEmbeddingTaskPrefixes,
  parseKbEmbedTimeoutMs,
  parseKbReadyTimeoutMs,
  parseKbFakeDim,
  UnknownEmbeddingProviderError,
} from './config/provider.js';
import {
  MAX_GATE_LLM_TIMEOUT_MS,
  resolveRelevanceGateConfig,
} from './config/relevance-gate.js';
import {
  DEFAULT_RERANK_CACHE_DISK_MAX_BYTES,
  resolveRerankCacheDiskMaxBytes,
} from './config/reranker.js';
import {
  DEFAULT_HYBRID_RRF_WEIGHT,
  parseFrontmatterExtrasWireVisible,
  parseKBEditorUri,
  parseHybridRrfWeight,
  resolveHybridRrfWeights,
} from './config/retrieval.js';
import {
  parseKbFsWatchDebounceMs,
  parseKbFsWatchFlag,
  parseReindexTriggerPollMs,
  resolveReindexTriggerPath,
  resolveReindexTriggerPollMs,
} from './config/watchers.js';

describe('large-file ingest bounds (#285)', () => {
  it('uses conservative defaults for unset or invalid byte caps', () => {
    expect(parseKbMaxFileBytes(undefined)).toBe(100 * 1024 * 1024);
    expect(parseKbMaxFileBytes('')).toBe(100 * 1024 * 1024);
    expect(parseKbMaxFileBytes('not-a-number')).toBe(100 * 1024 * 1024);
    expect(parseKbMaxFileBytes('0')).toBe(100 * 1024 * 1024);

    expect(parseKbMaxExtractedTextBytes(undefined)).toBe(16 * 1024 * 1024);
    expect(parseKbMaxExtractedTextBytes('-1')).toBe(16 * 1024 * 1024);
  });

  it('honors positive byte caps and floors fractions', () => {
    expect(parseKbMaxFileBytes('4096')).toBe(4096);
    expect(parseKbMaxFileBytes('4096.9')).toBe(4096);
    expect(parseKbMaxExtractedTextBytes('8192')).toBe(8192);
  });

  it('parses the large-file policy', () => {
    expect(parseKbLargeFilePolicy(undefined)).toBe('skip');
    expect(parseKbLargeFilePolicy('')).toBe('skip');
    expect(parseKbLargeFilePolicy(' TrUnCaTe ')).toBe('truncate');
    expect(parseKbLargeFilePolicy('error')).toBe('error');
    expect(() => parseKbLargeFilePolicy('quarantine')).toThrow(/KB_LARGE_FILE_POLICY/);
  });
});

describe('hybrid RRF weights (FR-SEARCH-912)', () => {
  it('defaults both retrievers to equal weight', () => {
    expect(parseHybridRrfWeight(undefined, 'KB_HYBRID_DENSE_WEIGHT')).toBe(DEFAULT_HYBRID_RRF_WEIGHT);
    expect(parseHybridRrfWeight('  ', 'KB_HYBRID_LEXICAL_WEIGHT')).toBe(DEFAULT_HYBRID_RRF_WEIGHT);
    expect(resolveHybridRrfWeights({})).toEqual({ dense: 1, lexical: 1 });
  });

  it('accepts finite non-negative decimal weights', () => {
    expect(resolveHybridRrfWeights({
      KB_HYBRID_DENSE_WEIGHT: '0.25',
      KB_HYBRID_LEXICAL_WEIGHT: '2',
    })).toEqual({ dense: 0.25, lexical: 2 });
    expect(parseHybridRrfWeight('0', 'KB_HYBRID_DENSE_WEIGHT')).toBe(0);
  });

  it.each(['-1', 'NaN', 'Infinity', 'not-a-number'])(
    'rejects invalid weight %s',
    (raw) => {
      expect(() => parseHybridRrfWeight(raw, 'KB_HYBRID_DENSE_WEIGHT'))
        .toThrow(/invalid KB_HYBRID_DENSE_WEIGHT/);
    },
  );
});

describe('resolveIndexingBatchSize (issue #236 — INDEXING_BATCH_SIZE)', () => {
  const saved = process.env.INDEXING_BATCH_SIZE;

  afterEach(() => {
    if (saved === undefined) delete process.env.INDEXING_BATCH_SIZE; else process.env.INDEXING_BATCH_SIZE = saved;
  });

  it('uses conservative provider defaults when unset', () => {
    delete process.env.INDEXING_BATCH_SIZE;
    expect(resolveIndexingBatchSize('huggingface')).toBe(64);
    expect(resolveIndexingBatchSize('openai')).toBe(64);
    expect(resolveIndexingBatchSize('ollama')).toBe(16);
  });

  it('honors positive integer values', () => {
    process.env.INDEXING_BATCH_SIZE = '7';
    expect(resolveIndexingBatchSize('ollama')).toBe(7);
  });

  it('floors fractional values and caps very large batches', () => {
    process.env.INDEXING_BATCH_SIZE = '7.9';
    expect(resolveIndexingBatchSize('huggingface')).toBe(7);

    process.env.INDEXING_BATCH_SIZE = '9999';
    expect(resolveIndexingBatchSize('huggingface')).toBe(512);
  });

  it('falls back to the provider default for invalid values', () => {
    process.env.INDEXING_BATCH_SIZE = 'not-a-number';
    expect(resolveIndexingBatchSize('huggingface')).toBe(64);

    process.env.INDEXING_BATCH_SIZE = '0';
    expect(resolveIndexingBatchSize('ollama')).toBe(16);
  });
});

describe('resolveIndexingConcurrency (issue #613 — KB_INDEXING_CONCURRENCY)', () => {
  it('defaults to serial indexing for every provider', () => {
    expect(resolveIndexingConcurrency('huggingface', {})).toBe(1);
    expect(resolveIndexingConcurrency('openai', {})).toBe(1);
    expect(resolveIndexingConcurrency('ollama', {})).toBe(1);
  });

  it('allows bounded remote-provider concurrency when explicitly enabled', () => {
    expect(resolveIndexingConcurrency('huggingface', { KB_INDEXING_CONCURRENCY: '3' })).toBe(3);
    expect(resolveIndexingConcurrency('openai', { KB_INDEXING_CONCURRENCY: '9' })).toBe(4);
    expect(resolveIndexingConcurrency('openai', { KB_INDEXING_CONCURRENCY: '2.9' })).toBe(2);
  });

  it('falls back to serial indexing for invalid values', () => {
    expect(resolveIndexingConcurrency('huggingface', { KB_INDEXING_CONCURRENCY: 'nope' })).toBe(1);
    expect(resolveIndexingConcurrency('huggingface', { KB_INDEXING_CONCURRENCY: '0' })).toBe(1);
  });

  it('keeps ollama serial unless OLLAMA_NUM_PARALLEL opts in', () => {
    expect(resolveIndexingConcurrency('ollama', { KB_INDEXING_CONCURRENCY: '3' })).toBe(1);
    expect(resolveIndexingConcurrency('ollama', {
      KB_INDEXING_CONCURRENCY: '3',
      OLLAMA_NUM_PARALLEL: '1',
    })).toBe(1);
    expect(resolveIndexingConcurrency('ollama', {
      KB_INDEXING_CONCURRENCY: '3',
      OLLAMA_NUM_PARALLEL: '2',
    })).toBe(2);
  });
});

describe('resolveFaissIndexType (#468 — KB_INDEX_TYPE)', () => {
  it('defaults to flat for unset, blank, and unknown values', () => {
    expect(resolveFaissIndexType(undefined)).toBe('flat');
    expect(resolveFaissIndexType('')).toBe('flat');
    expect(resolveFaissIndexType('ivfpq')).toBe('flat');
  });

  it('accepts flat and sq8 case-insensitively', () => {
    expect(resolveFaissIndexType('flat')).toBe('flat');
    expect(resolveFaissIndexType(' SQ8 ')).toBe('sq8');
  });

  it('keeps hnsw opt-in on the generic parser without sending it to FAISS', () => {
    expect(resolveIndexType(' HNSW ')).toBe('hnsw');
    expect(resolveFaissIndexType('hnsw')).toBe('flat');
  });
});

describe('resolveHnswIndexConfig (#623)', () => {
  it('uses explicit non-binding defaults for HNSW tuning', () => {
    expect(resolveHnswIndexConfig({})).toEqual({
      m: 32,
      efConstruction: 200,
      efSearch: 100,
      metric: 'l2',
      capacityPolicy: 'resize_to_fit',
      randomSeed: 100,
    });
  });

  it('parses valid HNSW parameters and rejects invalid values', () => {
    expect(resolveHnswIndexConfig({
      KB_HNSW_M: '16',
      KB_HNSW_EF_CONSTRUCTION: '80',
      KB_HNSW_EF_SEARCH: '40',
      KB_HNSW_RANDOM_SEED: '1234',
    })).toMatchObject({
      m: 16,
      efConstruction: 80,
      efSearch: 40,
      randomSeed: 1234,
    });

    expect(() => resolveHnswIndexConfig({ KB_HNSW_M: '1' })).toThrow(/KB_HNSW_M/);
    expect(() => resolveHnswIndexConfig({
      KB_HNSW_M: '64',
      KB_HNSW_EF_CONSTRUCTION: '32',
    })).toThrow(/KB_HNSW_EF_CONSTRUCTION.*KB_HNSW_M/);
    expect(() => resolveHnswIndexConfig({ KB_HNSW_EF_SEARCH: '1.5' })).toThrow(/KB_HNSW_EF_SEARCH/);
  });
});

describe('resolveChunkSize (#107 follow-up — KB_CHUNK_SIZE / KB_CHUNK_OVERLAP env vars)', () => {
  const savedSize = process.env.KB_CHUNK_SIZE;
  const savedOverlap = process.env.KB_CHUNK_OVERLAP;

  afterEach(() => {
    if (savedSize === undefined) delete process.env.KB_CHUNK_SIZE; else process.env.KB_CHUNK_SIZE = savedSize;
    if (savedOverlap === undefined) delete process.env.KB_CHUNK_OVERLAP; else process.env.KB_CHUNK_OVERLAP = savedOverlap;
  });

  it('returns historical defaults (1000 / 200) when no env vars are set', () => {
    delete process.env.KB_CHUNK_SIZE;
    delete process.env.KB_CHUNK_OVERLAP;
    expect(resolveChunkSize()).toEqual({ chunkSize: 1000, chunkOverlap: 200 });
  });

  it('honors KB_CHUNK_SIZE; overlap scales as floor(chunkSize/5)', () => {
    process.env.KB_CHUNK_SIZE = '358';
    delete process.env.KB_CHUNK_OVERLAP;
    expect(resolveChunkSize()).toEqual({ chunkSize: 358, chunkOverlap: 71 });
  });

  it('honors an independent KB_CHUNK_OVERLAP', () => {
    process.env.KB_CHUNK_SIZE = '500';
    process.env.KB_CHUNK_OVERLAP = '50';
    expect(resolveChunkSize()).toEqual({ chunkSize: 500, chunkOverlap: 50 });
  });

  it('falls back to default 200 overlap when KB_CHUNK_SIZE is the default 1000 and overlap unset', () => {
    process.env.KB_CHUNK_SIZE = '1000';
    delete process.env.KB_CHUNK_OVERLAP;
    expect(resolveChunkSize()).toEqual({ chunkSize: 1000, chunkOverlap: 200 });
  });

  it('treats invalid / non-positive values as unset (preserves defaults)', () => {
    process.env.KB_CHUNK_SIZE = 'not-a-number';
    process.env.KB_CHUNK_OVERLAP = '-1';
    expect(resolveChunkSize()).toEqual({ chunkSize: 1000, chunkOverlap: 200 });
  });

  it('accepts zero overlap explicitly', () => {
    process.env.KB_CHUNK_SIZE = '500';
    process.env.KB_CHUNK_OVERLAP = '0';
    expect(resolveChunkSize()).toEqual({ chunkSize: 500, chunkOverlap: 0 });
  });
});

describe('parseReindexTriggerPollMs (RFC 011 §5.5)', () => {
  it('returns the default (5000) for undefined or empty input', () => {
    expect(parseReindexTriggerPollMs(undefined)).toBe(5000);
    expect(parseReindexTriggerPollMs('')).toBe(5000);
    expect(parseReindexTriggerPollMs('   ')).toBe(5000);
  });

  it('preserves 0 as the disabled-sentinel (does not clamp up to MIN)', () => {
    // Operators who set `REINDEX_TRIGGER_POLL_MS=0` expect the watcher
    // off. Rounding up to 1000 would silently re-enable it.
    expect(parseReindexTriggerPollMs('0')).toBe(0);
  });

  it('clamps small positive values up to MIN (1000)', () => {
    expect(parseReindexTriggerPollMs('1')).toBe(1000);
    expect(parseReindexTriggerPollMs('500')).toBe(1000);
    expect(parseReindexTriggerPollMs('999')).toBe(1000);
    // Fractional inputs round and then clamp.
    expect(parseReindexTriggerPollMs('1.5')).toBe(1000);
  });

  it('clamps large values down to MAX (60000)', () => {
    expect(parseReindexTriggerPollMs('60001')).toBe(60000);
    expect(parseReindexTriggerPollMs('999999')).toBe(60000);
  });

  it('accepts scientific notation', () => {
    // Number('1e3') === 1000 — accepted exactly, no clamp triggered.
    expect(parseReindexTriggerPollMs('1e3')).toBe(1000);
    expect(parseReindexTriggerPollMs('6e4')).toBe(60000);
  });

  it('falls back to the default on non-numeric and negative input', () => {
    expect(parseReindexTriggerPollMs('abc')).toBe(5000);
    expect(parseReindexTriggerPollMs('-5')).toBe(5000);
    expect(parseReindexTriggerPollMs('-0.1')).toBe(5000);
    // NaN / Infinity
    expect(parseReindexTriggerPollMs('NaN')).toBe(5000);
    expect(parseReindexTriggerPollMs('Infinity')).toBe(5000);
  });

  it('rounds fractional in-range values to an integer', () => {
    expect(parseReindexTriggerPollMs('1500.7')).toBe(1501);
    expect(parseReindexTriggerPollMs('59999.4')).toBe(59999);
  });
});

describe('resolveReindexTriggerPollMs (#334 doctor diagnostics)', () => {
  it('returns source metadata for defaults, disabled, and fallback values', () => {
    expect(resolveReindexTriggerPollMs(undefined)).toMatchObject({
      value: 5000,
      source: 'default',
      warning: null,
    });
    expect(resolveReindexTriggerPollMs('0')).toMatchObject({
      value: 0,
      source: 'env',
      warning: null,
    });
    expect(resolveReindexTriggerPollMs('nope')).toMatchObject({
      value: 5000,
      source: 'fallback',
      raw_value: 'nope',
    });
    expect(resolveReindexTriggerPollMs('nope').warning).toContain('REINDEX_TRIGGER_POLL_MS');
  });

  it('surfaces clamp and rounding warnings without changing parser semantics', () => {
    expect(resolveReindexTriggerPollMs('500')).toMatchObject({
      value: 1000,
      source: 'env',
    });
    expect(resolveReindexTriggerPollMs('500').warning).toContain('clamped');

    expect(resolveReindexTriggerPollMs('1500.7')).toMatchObject({
      value: 1501,
      source: 'env',
    });
    expect(resolveReindexTriggerPollMs('1500.7').warning).toContain('rounded');
  });
});

describe('resolveReindexTriggerPath (#334 doctor diagnostics)', () => {
  it('defaults to .reindex-trigger under the KB root when unset or blank', () => {
    expect(resolveReindexTriggerPath(undefined, '/tmp/kbs')).toEqual({
      path: '/tmp/kbs/.reindex-trigger',
      source: 'default',
      raw_value: null,
      warnings: [],
    });
    expect(resolveReindexTriggerPath('   ', '/tmp/kbs')).toMatchObject({
      path: '/tmp/kbs/.reindex-trigger',
      source: 'default',
    });
  });

  it('preserves explicit paths and warns when they are relative', () => {
    expect(resolveReindexTriggerPath('/tmp/custom-trigger', '/tmp/kbs')).toEqual({
      path: '/tmp/custom-trigger',
      source: 'env',
      raw_value: '/tmp/custom-trigger',
      warnings: [],
    });
    const relative = resolveReindexTriggerPath('relative-trigger', '/tmp/kbs');
    expect(relative.path).toBe('relative-trigger');
    expect(relative.warnings).toEqual([expect.stringContaining('relative')]);
  });
});

describe('parseKBEditorUri (#220 — KB_EDITOR_URI)', () => {
  it('defaults to none when unset or blank', () => {
    expect(parseKBEditorUri(undefined)).toBe('none');
    expect(parseKBEditorUri('')).toBe('none');
    expect(parseKBEditorUri('  ')).toBe('none');
  });

  it('accepts supported editor URI modes case-insensitively', () => {
    expect(parseKBEditorUri('vscode')).toBe('vscode');
    expect(parseKBEditorUri('Cursor')).toBe('cursor');
    expect(parseKBEditorUri('FILE')).toBe('file');
    expect(parseKBEditorUri('none')).toBe('none');
  });

  it('rejects unsupported modes', () => {
    expect(() => parseKBEditorUri('vim')).toThrow(/KB_EDITOR_URI/);
  });
});

describe('parseKBLogFormat (#216 — KB_LOG_FORMAT)', () => {
  it('defaults to both when unset, blank, or invalid', () => {
    expect(parseKBLogFormat(undefined)).toBe('both');
    expect(parseKBLogFormat('')).toBe('both');
    expect(parseKBLogFormat('nope')).toBe('both');
  });

  it('accepts text, canonical, and both case-insensitively', () => {
    expect(parseKBLogFormat('text')).toBe('text');
    expect(parseKBLogFormat('CANONICAL')).toBe('canonical');
    expect(parseKBLogFormat(' Both ')).toBe('both');
  });
});

describe('parseKbFsWatchFlag (#212 — KB_FS_WATCH)', () => {
  it('defaults to false when unset, blank, or whitespace', () => {
    expect(parseKbFsWatchFlag(undefined)).toBe(false);
    expect(parseKbFsWatchFlag('')).toBe(false);
    expect(parseKbFsWatchFlag('   ')).toBe(false);
  });

  it('accepts the documented truthy aliases (case-insensitive)', () => {
    for (const truthy of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
      expect(parseKbFsWatchFlag(truthy)).toBe(true);
    }
  });

  it('treats anything else as false (default off)', () => {
    expect(parseKbFsWatchFlag('0')).toBe(false);
    expect(parseKbFsWatchFlag('false')).toBe(false);
    expect(parseKbFsWatchFlag('no')).toBe(false);
    expect(parseKbFsWatchFlag('off')).toBe(false);
    expect(parseKbFsWatchFlag('garbage')).toBe(false);
  });
});

describe('parseKbFsWatchDebounceMs (#212 — KB_FS_WATCH_DEBOUNCE_MS)', () => {
  it('returns the 250 ms default when unset or blank', () => {
    expect(parseKbFsWatchDebounceMs(undefined)).toBe(250);
    expect(parseKbFsWatchDebounceMs('')).toBe(250);
    expect(parseKbFsWatchDebounceMs('   ')).toBe(250);
  });

  it('honors positive integer values', () => {
    expect(parseKbFsWatchDebounceMs('100')).toBe(100);
    expect(parseKbFsWatchDebounceMs('1500')).toBe(1500);
  });

  it('clamps absurdly small / large values into [MIN, MAX]', () => {
    // The lower clamp prevents a 5ms spin; the upper clamp prevents
    // an operator-supplied multi-hour interval that defeats the point
    // of the watcher.
    expect(parseKbFsWatchDebounceMs('1')).toBe(25);
    expect(parseKbFsWatchDebounceMs('999999999')).toBe(60_000);
  });

  it('falls back to default for non-numeric / non-positive inputs', () => {
    expect(parseKbFsWatchDebounceMs('not-a-number')).toBe(250);
    expect(parseKbFsWatchDebounceMs('0')).toBe(250);
    expect(parseKbFsWatchDebounceMs('-50')).toBe(250);
  });
});

describe('parseEmbeddingProvider (#204 — EMBEDDING_PROVIDER whitelist incl. fake)', () => {
  it('includes the deterministic offline fake provider', () => {
    expect(KNOWN_EMBEDDING_PROVIDERS).toEqual(
      expect.arrayContaining(['huggingface', 'ollama', 'openai', 'fake']),
    );
    expect(isKnownEmbeddingProvider('fake')).toBe(true);
  });

  it('returns the default huggingface provider when unset or blank', () => {
    expect(parseEmbeddingProvider(undefined)).toBe('huggingface');
    expect(parseEmbeddingProvider('')).toBe('huggingface');
    expect(parseEmbeddingProvider('   ')).toBe('huggingface');
  });

  it('accepts each of the known providers verbatim', () => {
    for (const p of KNOWN_EMBEDDING_PROVIDERS) {
      expect(parseEmbeddingProvider(p)).toBe(p);
    }
  });

  it('throws UnknownEmbeddingProviderError on a typo', () => {
    expect(() => parseEmbeddingProvider('hugginface')).toThrow(UnknownEmbeddingProviderError);
    expect(() => parseEmbeddingProvider('stub')).toThrow(/EMBEDDING_PROVIDER/);
  });
});

describe('parseKbFakeDim (#204 — KB_FAKE_DIM)', () => {
  it('returns the 256 default when unset or blank', () => {
    expect(parseKbFakeDim(undefined)).toBe(256);
    expect(parseKbFakeDim('')).toBe(256);
    expect(parseKbFakeDim('   ')).toBe(256);
  });

  it('honors positive integer values within [MIN, MAX]', () => {
    expect(parseKbFakeDim('64')).toBe(64);
    expect(parseKbFakeDim('1024')).toBe(1024);
  });

  it('floors fractional values', () => {
    expect(parseKbFakeDim('128.9')).toBe(128);
  });

  it('clamps tiny and huge values into [MIN, MAX]', () => {
    // MIN=8 prevents collapsing the hash bag; MAX=4096 caps memory.
    expect(parseKbFakeDim('1')).toBe(8);
    expect(parseKbFakeDim('999999')).toBe(4096);
  });

  it('falls back to default for non-numeric / non-positive inputs', () => {
    expect(parseKbFakeDim('not-a-number')).toBe(256);
    expect(parseKbFakeDim('0')).toBe(256);
    expect(parseKbFakeDim('-50')).toBe(256);
  });
});

describe('parseKbEmbedTimeoutMs (#793 — KB_EMBED_TIMEOUT_MS)', () => {
  it('returns the 120000ms default when unset or blank', () => {
    expect(parseKbEmbedTimeoutMs(undefined)).toBe(120_000);
    expect(parseKbEmbedTimeoutMs('')).toBe(120_000);
    expect(parseKbEmbedTimeoutMs('   ')).toBe(120_000);
  });

  it('honors positive values and floors fractional ones', () => {
    expect(parseKbEmbedTimeoutMs('5000')).toBe(5_000);
    expect(parseKbEmbedTimeoutMs('250.9')).toBe(250);
  });

  it('falls back to default for non-numeric / non-positive inputs (stays bounded)', () => {
    expect(parseKbEmbedTimeoutMs('not-a-number')).toBe(120_000);
    expect(parseKbEmbedTimeoutMs('0')).toBe(120_000);
    expect(parseKbEmbedTimeoutMs('-50')).toBe(120_000);
  });
});

describe('parseKbReadyTimeoutMs (#1121 — KB_READY_TIMEOUT_MS)', () => {
  it('returns the 5000ms default when unset or blank', () => {
    expect(parseKbReadyTimeoutMs(undefined)).toBe(5_000);
    expect(parseKbReadyTimeoutMs('')).toBe(5_000);
    expect(parseKbReadyTimeoutMs('   ')).toBe(5_000);
  });

  it('honors positive values and floors fractional ones', () => {
    expect(parseKbReadyTimeoutMs('2000')).toBe(2_000);
    expect(parseKbReadyTimeoutMs('750.9')).toBe(750);
  });

  it('falls back to default for non-numeric / non-positive inputs (stays bounded)', () => {
    expect(parseKbReadyTimeoutMs('not-a-number')).toBe(5_000);
    expect(parseKbReadyTimeoutMs('0')).toBe(5_000);
    expect(parseKbReadyTimeoutMs('-50')).toBe(5_000);
  });

  it('stays well under the embed timeout default so /ready fails fast', () => {
    expect(parseKbReadyTimeoutMs(undefined)).toBeLessThan(parseKbEmbedTimeoutMs(undefined));
  });
});

describe('parseEmbeddingTaskPrefixes (#567 — KB_EMBEDDING_TASK_PREFIXES)', () => {
  it('defaults to on when unset or blank', () => {
    expect(parseEmbeddingTaskPrefixes(undefined)).toBe(true);
    expect(parseEmbeddingTaskPrefixes('')).toBe(true);
    expect(parseEmbeddingTaskPrefixes('   ')).toBe(true);
  });

  it('recognizes the off spellings case-insensitively', () => {
    expect(parseEmbeddingTaskPrefixes('0')).toBe(false);
    expect(parseEmbeddingTaskPrefixes('false')).toBe(false);
    expect(parseEmbeddingTaskPrefixes('OFF')).toBe(false);
    expect(parseEmbeddingTaskPrefixes(' No ')).toBe(false);
  });

  it('treats any other value as on', () => {
    expect(parseEmbeddingTaskPrefixes('on')).toBe(true);
    expect(parseEmbeddingTaskPrefixes('1')).toBe(true);
    expect(parseEmbeddingTaskPrefixes('yes')).toBe(true);
  });
});

describe('32-bit setTimeout ceiling & fractional (0, 1) config parsers (#1352)', () => {
  it('clamps embed, ready, and gate LLM timeouts to the 32-bit setTimeout max and rejects (0, 1)', () => {
    expect(MAX_SETTIMEOUT_MS).toBe(2_147_483_647);
    expect(MAX_GATE_LLM_TIMEOUT_MS).toBe(2_147_483_647);

    expect(parseKbEmbedTimeoutMs('2147483648')).toBe(MAX_SETTIMEOUT_MS);
    expect(parseKbEmbedTimeoutMs('999999999999')).toBe(MAX_SETTIMEOUT_MS);
    expect(parseKbEmbedTimeoutMs('0.5')).toBe(120_000);

    expect(parseKbReadyTimeoutMs('2147483648')).toBe(MAX_SETTIMEOUT_MS);
    expect(parseKbReadyTimeoutMs('999999999999')).toBe(MAX_SETTIMEOUT_MS);
    expect(parseKbReadyTimeoutMs('0.5')).toBe(5_000);

    expect(resolveRelevanceGateConfig({ KB_GATE_LLM_TIMEOUT_MS: '2147483648' }).judgeTimeoutMs)
      .toBe(MAX_GATE_LLM_TIMEOUT_MS);
    expect(resolveRelevanceGateConfig({ KB_GATE_LLM_TIMEOUT_MS: '0.5' }).judgeTimeoutMs)
      .toBe(8_000);
  });

  it('shared clampTimeoutMs clamps into [0, MAX_SETTIMEOUT_MS] and falls back on non-finite', () => {
    expect(clampTimeoutMs(undefined, 5_000)).toBe(5_000);
    expect(clampTimeoutMs(Number.NaN, 5_000)).toBe(5_000);
    expect(clampTimeoutMs(Number.POSITIVE_INFINITY, 5_000)).toBe(5_000);
    expect(clampTimeoutMs(-10, 5_000)).toBe(0);
    expect(clampTimeoutMs(12.9, 5_000)).toBe(12);
    expect(clampTimeoutMs(MAX_SETTIMEOUT_MS + 100, 5_000)).toBe(MAX_SETTIMEOUT_MS);
  });

  it('rejects fractional values in (0, 1) instead of flooring to 0 across byte/ms config parsers', () => {
    expect(parseKBLogMaxBytes('0.5')).toBeUndefined();
    expect(parseKBLogMaxBytes('0.99')).toBeUndefined();
    expect(parseKBSlowQueryMs('0.4')).toBeUndefined();
    expect(resolveFlatSearchP95AdvisoryMs('0.5')).toBe(50);
    expect(parseKbMaxFileBytes('0.5')).toBe(100 * 1024 * 1024);
    expect(parseKbMaxExtractedTextBytes('0.5')).toBe(16 * 1024 * 1024);
    expect(resolveRerankCacheDiskMaxBytes('0.5')).toBe(DEFAULT_RERANK_CACHE_DISK_MAX_BYTES);
    expect(resolveQueryCacheDiskMaxBytes('1e-9')).toBe(64 * 1024 * 1024);
    expect(resolveAskCacheDiskMaxBytes('1e-9')).toBe(64 * 1024 * 1024);
  });

  it('ignores whitespace-only KB_CHUNK_OVERLAP and fractional (0, 1) KB_CHUNK_SIZE', () => {
    const prevSize = process.env.KB_CHUNK_SIZE;
    const prevOverlap = process.env.KB_CHUNK_OVERLAP;
    try {
      process.env.KB_CHUNK_SIZE = '0.5';
      process.env.KB_CHUNK_OVERLAP = '   ';
      expect(resolveChunkSize()).toEqual({ chunkSize: 1000, chunkOverlap: 200 });
    } finally {
      if (prevSize === undefined) delete process.env.KB_CHUNK_SIZE;
      else process.env.KB_CHUNK_SIZE = prevSize;
      if (prevOverlap === undefined) delete process.env.KB_CHUNK_OVERLAP;
      else process.env.KB_CHUNK_OVERLAP = prevOverlap;
    }
  });

  it('matches schema semantics for FRONTMATTER_EXTRAS_WIRE_VISIBLE', () => {
    expect(parseFrontmatterExtrasWireVisible('true')).toBe(true);
    expect(parseFrontmatterExtrasWireVisible(' TRUE ')).toBe(true);
    expect(parseFrontmatterExtrasWireVisible('false')).toBe(false);
    expect(parseFrontmatterExtrasWireVisible('1')).toBe(false);
    expect(parseFrontmatterExtrasWireVisible('on')).toBe(false);
    expect(parseFrontmatterExtrasWireVisible(undefined)).toBe(false);
  });
});
