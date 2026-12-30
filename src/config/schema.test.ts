import { describe, expect, it } from '@jest/globals';

import { CONFIG_SCHEMA, isRegisteredConfigName, parseDotEnvText, showConfigEnv, validateConfigEnv } from './schema.js';
import {
  DAEMON_DRAIN_TIMEOUT_ENV,
  DAEMON_MAX_CONCURRENCY_ENV,
  DAEMON_QUEUE_MAX_ENV,
  DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
  DEFAULT_DAEMON_MAX_CONCURRENCY,
  DEFAULT_DAEMON_QUEUE_MAX,
  MAX_DAEMON_CONCURRENCY,
  MAX_DAEMON_DRAIN_TIMEOUT_MS,
  MAX_DAEMON_QUEUE_MAX,
} from '../daemon-admission.js';

describe('config schema validation (FR-OBS-470)', () => {
  it('emits ok findings and counts for valid known environment variables', () => {
    const report = validateConfigEnv({
      EMBEDDING_PROVIDER: 'fake',
      KB_FAKE_DIM: '512',
      KB_RERANK: 'on',
      KB_RERANK_MODEL: 'Xenova/ms-marco-MiniLM-L-6-v2',
      KB_RERANK_TOP_N: '12',
      KB_RERANK_BATCH_SIZE: '16',
      KB_RELEVANCE_GATE: 'on',
      KB_GATE_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions',
      KB_GATE_SCORE_FLOOR: '0.75',
      KB_FLAT_SEARCH_P95_ADVISORY_MS: '75',
      KB_DAEMON_CLIENT_TIMEOUT_MS: '1500',
      KB_DAEMON_HEALTH_TIMEOUT_MS: '500',
      KB_AGE_BUDGET_HOURS_ALPHA: '24',
      MCP_TRANSPORT: 'http',
      MCP_AUTH_TOKEN: 'x'.repeat(32),
      MCP_PORT: '8765',
    }, { source: 'process.env' });

    expect(report.schema_version).toBe('kb.config-validate.v1');
    expect(report.status).toBe('ok');
    expect(report.counts.error).toBe(0);
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'EMBEDDING_PROVIDER', status: 'ok', value: 'fake' }),
      expect.objectContaining({ name: 'KB_AGE_BUDGET_HOURS_ALPHA', status: 'ok', value: '24' }),
      expect.objectContaining({ name: 'KB_FLAT_SEARCH_P95_ADVISORY_MS', status: 'ok', value: '75' }),
      expect.objectContaining({ name: 'KB_DAEMON_CLIENT_TIMEOUT_MS', status: 'ok', value: '1500' }),
      expect.objectContaining({ name: 'KB_DAEMON_HEALTH_TIMEOUT_MS', status: 'ok', value: '500' }),
      expect.objectContaining({ name: 'KB_RERANK_TOP_N', status: 'ok', value: '12' }),
      expect.objectContaining({ name: 'KB_RERANK_BATCH_SIZE', status: 'ok', value: '16' }),
      expect.objectContaining({ name: 'MCP_AUTH_TOKEN', status: 'ok', value: '<redacted>' }),
    ]));
  });

  it('emits errors for invalid booleans, enums, numbers, ranges, and URLs', () => {
    const report = validateConfigEnv({
      EMBEDDING_PROVIDER: 'bogus',
      KB_RERANK: 'maybe',
      KB_RERANK_TOP_N: '1001',
      KB_GATE_SCORE_FLOOR: '0.95.0',
      KB_FLAT_SEARCH_P95_ADVISORY_MS: '0',
      KB_GATE_LLM_ENDPOINT: 'not a url',
      MCP_PORT: '70000',
      KB_DAEMON_CLIENT_TIMEOUT_MS: '0',
      KB_DAEMON_HEALTH_TIMEOUT_MS: '300001',
    }, { source: '/tmp/bad.env' });

    expect(report.status).toBe('error');
    expect(report.counts.error).toBeGreaterThanOrEqual(6);
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'EMBEDDING_PROVIDER', status: 'error', message: expect.stringContaining('expected one of') }),
      expect.objectContaining({ name: 'KB_RERANK', status: 'error', message: expect.stringContaining('expected boolean') }),
      expect.objectContaining({ name: 'KB_RERANK_TOP_N', status: 'error', message: expect.stringContaining('<= 1000') }),
      expect.objectContaining({ name: 'KB_GATE_SCORE_FLOOR', status: 'error', message: expect.stringContaining('number') }),
      expect.objectContaining({ name: 'KB_FLAT_SEARCH_P95_ADVISORY_MS', status: 'error', message: expect.stringContaining('>= 1') }),
      expect.objectContaining({ name: 'KB_GATE_LLM_ENDPOINT', status: 'error', message: expect.stringContaining('URL') }),
      expect.objectContaining({ name: 'MCP_PORT', status: 'error', message: expect.stringContaining('<= 65535') }),
      expect.objectContaining({ name: 'KB_DAEMON_CLIENT_TIMEOUT_MS', status: 'error', message: expect.stringContaining('>= 1') }),
      expect.objectContaining({ name: 'KB_DAEMON_HEALTH_TIMEOUT_MS', status: 'error', message: expect.stringContaining('<= 300000') }),
    ]));
    expect(report.findings.every((finding) => finding.source === '/tmp/bad.env')).toBe(true);
  });

  it.each([
    ['KB_CHUNK_SIZ', 'KB_CHUNK_SIZE'],
    ['KB_QUERY_CACHE_LURU_MAX', 'KB_QUERY_CACHE_LRU_MAX'],
    ['KB_CHUNK_SIEZ', 'KB_CHUNK_SIZE'],
  ])('suggests %s as a typo for %s', (name, expected) => {
    const report = validateConfigEnv({
      [name]: '1000',
    }, { source: '/tmp/typo.env' });

    expect(report.status).toBe('warn');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name,
        status: 'warn',
        kind: 'unknown',
        source: '/tmp/typo.env',
        message: expect.stringContaining(`Did you mean ${expected}?`),
      }),
    ]));
  });

  it.each([
    'KB_CACHE_SIZE',
    'HUGGINGFACE_TIMEOUT',
    'MCP_HOST',
    'KB_DAEMON_POST',
  ])('does not suggest a schema name for unrelated controlled variable %s', (name) => {
    const report = validateConfigEnv({
      [name]: 'enabled',
    });

    const unknown = report.findings.find(
      (finding) => finding.name === name,
    );
    expect(unknown).toEqual(expect.objectContaining({
      status: 'warn',
      kind: 'unknown',
    }));
    expect(unknown?.message).not.toContain('Did you mean');
  });

  it('matches strict runtime parsers for reranker booleans and digit-only integers', () => {
    const report = validateConfigEnv({
      KB_RERANK: 'yes',
      KB_RERANK_TOP_N: '1e2',
      KB_INDEX_VERSION_RETENTION: '0',
    });

    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_RERANK', status: 'error' }),
      expect.objectContaining({ name: 'KB_RERANK_TOP_N', status: 'error', message: expect.stringContaining('integer') }),
      expect.objectContaining({ name: 'KB_INDEX_VERSION_RETENTION', status: 'ok', value: '0' }),
    ]));
  });

  it('matches the runtime KB_INDEX_TYPE parser for case-insensitive values', () => {
    const validation = validateConfigEnv({
      KB_INDEX_TYPE: ' HNSW ',
      KB_HNSW_M: '32',
      KB_HNSW_EF_CONSTRUCTION: '200',
      KB_HNSW_EF_SEARCH: '100',
    });
    const show = showConfigEnv({
      KB_INDEX_TYPE: ' HNSW ',
    });

    expect(validation.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_INDEX_TYPE', status: 'ok', value: 'hnsw' }),
      expect.objectContaining({ name: 'KB_HNSW_M', status: 'ok', value: '32' }),
      expect.objectContaining({ name: 'KB_HNSW_EF_CONSTRUCTION', status: 'ok', value: '200' }),
      expect.objectContaining({ name: 'KB_HNSW_EF_SEARCH', status: 'ok', value: '100' }),
    ]));
    expect(show.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_INDEX_TYPE', value: 'hnsw', source: 'env' }),
      expect.objectContaining({ name: 'KB_HNSW_M', value: '32', source: 'default' }),
    ]));
  });

  it('emits static dependency findings without probing live endpoints', () => {
    const report = validateConfigEnv({
      KB_RELEVANCE_GATE: 'on',
      KB_CONTEXTUAL_RETRIEVAL: 'on',
      MCP_TRANSPORT: 'sse',
      MCP_AUTH_TOKEN: 'short',
    }, { source: 'process.env' });

    expect(report.status).toBe('error');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'KB_RELEVANCE_GATE',
        status: 'warn',
        message: expect.stringContaining('KB_GATE_LLM_ENDPOINT or KB_LLM_ENDPOINT'),
      }),
      expect.objectContaining({
        name: 'KB_CONTEXTUAL_RETRIEVAL',
        status: 'error',
        message: expect.stringContaining('KB_LLM_ENDPOINT'),
      }),
      expect.objectContaining({
        name: 'MCP_AUTH_TOKEN',
        status: 'error',
        message: expect.stringContaining('at least 32 characters'),
      }),
    ]));
  });

  it.each(['500', '600'])('rejects chunk overlap that is not smaller than chunk size (%s)', (overlap) => {
    const report = validateConfigEnv({
      KB_CHUNK_SIZE: '500',
      KB_CHUNK_OVERLAP: overlap,
    }, { source: '/tmp/chunking.env' });

    expect(report.status).toBe('error');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'KB_CHUNK_OVERLAP',
        status: 'error',
        kind: 'dependency',
        source: '/tmp/chunking.env',
        message: expect.stringContaining('KB_CHUNK_OVERLAP must be less than KB_CHUNK_SIZE'),
      }),
    ]));
  });

  it('accepts MCP_AUTH_TOKEN_FILE as the remote transport bearer source', () => {
    const report = validateConfigEnv({
      MCP_TRANSPORT: 'http',
      MCP_AUTH_TOKEN: 'short-env-fallback',
      MCP_AUTH_TOKEN_FILE: '/run/secrets/kb-mcp-token',
    });

    expect(report.status).toBe('ok');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'MCP_AUTH_TOKEN_FILE',
        status: 'ok',
        value: '/run/secrets/kb-mcp-token',
      }),
    ]));
    expect(report.findings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'MCP_AUTH_TOKEN',
        status: 'error',
      }),
    ]));
  });

  it('parses dotenv comments, export prefixes, quotes, escapes, and inline comments', () => {
    const parsed = parseDotEnvText(`
      # comment
      export KB_RERANK=on
      KB_RERANK_MODEL="local\\tmodel # not comment"
      KB_GATE_LLM_ENDPOINT='http://127.0.0.1:8080/v1/chat/completions'
      KB_GATE_JUDGE_INPUT=5 # inline comment
      EMPTY=
    `);

    expect(parsed.env).toMatchObject({
      KB_RERANK: 'on',
      KB_RERANK_MODEL: 'local\tmodel # not comment',
      KB_GATE_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions',
      KB_GATE_JUDGE_INPUT: '5',
      EMPTY: '',
    });
    expect(parsed.errors).toEqual([]);
  });

  it('emits effective config entries with env/default provenance', () => {
    const report = showConfigEnv({
      EMBEDDING_PROVIDER: 'ollama',
      KNOWLEDGE_BASES_ROOT_DIR: '/tmp/kbs',
      HUGGINGFACE_API_KEY: 'hf_secret',
    });

    expect(report.schema_version).toBe('kb.config-show.v1');
    expect(report.entries.map((entry) => entry.name)).toEqual(CONFIG_SCHEMA.map((spec) => spec.name));
    expect(report.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'KNOWLEDGE_BASES_ROOT_DIR',
        value: '/tmp/kbs',
        source: 'env',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'FAISS_INDEX_PATH',
        value: '/tmp/kbs/.faiss',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'INDEXING_BATCH_SIZE',
        value: '16',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'KB_INDEXING_CONCURRENCY',
        value: '1',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'HUGGINGFACE_API_KEY',
        value: '<redacted>',
        source: 'env',
        redacted: true,
      }),
      expect.objectContaining({
        name: 'KB_CONTEXTUAL_MAX_TOKENS',
        value: '500',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'KB_INGEST_SECRET_SCAN',
        value: 'off',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'KB_FLAT_SEARCH_P95_ADVISORY_MS',
        value: '50',
        source: 'default',
        redacted: false,
      }),
      expect.objectContaining({
        name: 'KB_DAEMON_CLIENT_TIMEOUT_MS',
        value: '1500',
        source: 'default',
      }),
      expect.objectContaining({
        name: 'KB_DAEMON_HEALTH_TIMEOUT_MS',
        value: '500',
        source: 'default',
      }),
    ]));
  });

  it('uses runtime defaults for empty string values that runtime treats as unset', () => {
    const report = showConfigEnv({
      HUGGINGFACE_MODEL_NAME: '',
    });

    expect(report.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'HUGGINGFACE_MODEL_NAME',
        value: 'BAAI/bge-small-en-v1.5',
        source: 'default',
      }),
      expect.objectContaining({
        name: 'HUGGINGFACE_ENDPOINT_URL',
        value: 'https://router.huggingface.co/hf-inference/models/BAAI/bge-small-en-v1.5/pipeline/feature-extraction',
        source: 'default',
      }),
    ]));
  });

  it('filters effective config entries to non-default values', () => {
    const report = showConfigEnv({
      KB_RELEVANCE_GATE: 'on',
      KB_QUERY_CACHE: '',
    }, { nonDefaultOnly: true });

    expect(report.entries).toEqual([
      {
        name: 'KB_RELEVANCE_GATE',
        kind: 'boolean',
        value: 'on',
        source: 'env',
        redacted: false,
      },
    ]);
  });

  it('keeps schema documentation metadata portable', () => {
    const names = CONFIG_SCHEMA.map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);

    const dynamicDefaultSpecs = CONFIG_SCHEMA.filter((spec) => spec.defaultValue !== undefined);
    expect(dynamicDefaultSpecs.length).toBeGreaterThan(0);
    for (const spec of dynamicDefaultSpecs) {
      expect(spec.docDefault).toEqual(expect.any(String));
      expect(spec.docDefault).not.toContain('/home/');
      expect(spec.docDefault).not.toContain('/Users/');
      expect(spec.docDefault).not.toMatch(/[A-Za-z]:\\Users\\/);
    }
  });

  it('documents every config variable with a non-empty description (#937)', () => {
    const missing = CONFIG_SCHEMA.filter(
      (spec) => spec.description === undefined || spec.description.trim() === '',
    ).map((spec) => spec.name);
    expect(missing).toEqual([]);
  });
});

describe('CONFIG_SCHEMA registrations for env-usage guard baseline (#776)', () => {
  const baselinedNames = [
    'KB_DECOMPOSE_LLM_ENDPOINT',
    'KB_DECOMPOSE_LLM_MODEL',
    'KB_DECOMPOSE_CACHE_ENABLED',
    'KB_DECOMPOSE_CACHE_LRU_MAX',
    'KB_DECOMPOSE_CACHE_DISK_MAX_BYTES',
    'KB_DENSE_DEGRADE_ON_PROVIDER_ERROR',
    'KB_EMBEDDING_TASK_PREFIXES',
    'KB_HYBRID_DENSE_WEIGHT',
    'KB_HYBRID_LEXICAL_WEIGHT',
    'KB_LOG_MAX_BYTES',
    'KB_LOG_MAX_FILES',
    'KB_MAX_FILTER_ITEMS',
    'KB_MAX_GLOB_CHARS',
    'KB_MAX_GLOB_WILDCARDS',
    'KB_MAX_QUERY_CHARS',
    'KB_MIN_FREE_DISK_BYTES',
    'KB_RERANK_CACHE',
    'KB_RERANK_CACHE_DISK_MAX_BYTES',
    'KB_RERANK_DEVICE',
    'KB_RERANK_DTYPE',
    'KB_SEARCH_SNIPPET',
    'KB_SHIELD',
  ] as const;

  it('registers every previously allowlisted production env read', () => {
    for (const name of baselinedNames) {
      expect(isRegisteredConfigName(name)).toBe(true);
    }
  });

  it('validates representative values for the registered knobs', () => {
    const report = validateConfigEnv({
      KB_DECOMPOSE_LLM_ENDPOINT: 'mock://decompose',
      KB_DECOMPOSE_LLM_MODEL: 'local-model',
      KB_DECOMPOSE_CACHE_ENABLED: 'on',
      KB_DECOMPOSE_CACHE_LRU_MAX: '128',
      KB_DECOMPOSE_CACHE_DISK_MAX_BYTES: '33554432',
      KB_DENSE_DEGRADE_ON_PROVIDER_ERROR: 'on',
      KB_EMBEDDING_TASK_PREFIXES: 'off',
      KB_LOG_MAX_BYTES: '1048576',
      KB_LOG_MAX_FILES: '3',
      KB_MAX_FILTER_ITEMS: '8',
      KB_MAX_GLOB_CHARS: '512',
      KB_MAX_GLOB_WILDCARDS: '12',
      KB_MAX_QUERY_CHARS: '4096',
      KB_MIN_FREE_DISK_BYTES: '0',
      KB_RERANK_CACHE: 'enabled',
      KB_RERANK_CACHE_DISK_MAX_BYTES: '33554432',
      KB_RERANK_DEVICE: 'cuda',
      KB_RERANK_DTYPE: 'fp32',
      KB_SEARCH_SNIPPET: '2',
      KB_SHIELD: 'off',
    });

    expect(report.status).toBe('ok');
    for (const name of baselinedNames) {
      expect(report.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ name, status: 'ok' }),
      ]));
    }
  });

  it('matches runtime parsing for registered free-form knobs', () => {
    const valid = validateConfigEnv({
      KB_SEARCH_SNIPPET: 'yes',
      KB_RERANK_CACHE: 'disabled',
      KB_SHIELD: 'off',
    });
    const invalid = validateConfigEnv({
      KB_SEARCH_SNIPPET: 'garbage',
      KB_RERANK_CACHE: 'yes',
      KB_SHIELD: 'OFF',
    });

    expect(valid.status).toBe('ok');
    expect(invalid.status).toBe('error');
    expect(invalid.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_SEARCH_SNIPPET', status: 'error', message: expect.stringContaining('positive integer') }),
      expect.objectContaining({ name: 'KB_RERANK_CACHE', status: 'error', message: expect.stringContaining('expected boolean') }),
      expect.objectContaining({ name: 'KB_SHIELD', status: 'error', message: expect.stringContaining('expected one of') }),
    ]));
  });

  it('surfaces the registered knobs in config show output', () => {
    const report = showConfigEnv({});
    const names = report.entries.map((entry) => entry.name);

    expect(names).toEqual(expect.arrayContaining([...baselinedNames]));
  });
});

describe('daemon concurrency knobs (#881)', () => {
  it('accepts KB_DAEMON_MAX_CONCURRENCY / KB_DAEMON_QUEUE_MAX without a spelling warning', () => {
    const report = validateConfigEnv({
      [DAEMON_MAX_CONCURRENCY_ENV]: '4',
      [DAEMON_QUEUE_MAX_ENV]: '0',
    });

    expect(report.status).toBe('ok');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: DAEMON_MAX_CONCURRENCY_ENV, status: 'ok', value: '4' }),
      expect.objectContaining({ name: DAEMON_QUEUE_MAX_ENV, status: 'ok', value: '0' }),
    ]));
    // Regression: the knobs must not surface as unknown "check spelling" warnings.
    expect(report.findings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ name: DAEMON_MAX_CONCURRENCY_ENV, kind: 'unknown' }),
      expect.objectContaining({ name: DAEMON_QUEUE_MAX_ENV, kind: 'unknown' }),
    ]));
  });

  it('rejects out-of-range and malformed daemon concurrency values', () => {
    const report = validateConfigEnv({
      [DAEMON_MAX_CONCURRENCY_ENV]: '0',
      [DAEMON_QUEUE_MAX_ENV]: String(MAX_DAEMON_QUEUE_MAX + 1),
    });

    expect(report.status).toBe('error');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: DAEMON_MAX_CONCURRENCY_ENV, status: 'error', message: expect.stringContaining('>= 1') }),
      expect.objectContaining({ name: DAEMON_QUEUE_MAX_ENV, status: 'error', message: expect.stringContaining(`<= ${MAX_DAEMON_QUEUE_MAX}`) }),
    ]));

    const malformed = validateConfigEnv({ [DAEMON_MAX_CONCURRENCY_ENV]: 'lots' });
    expect(malformed.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: DAEMON_MAX_CONCURRENCY_ENV, status: 'error', message: expect.stringContaining('integer') }),
    ]));
  });

  it('keeps schema defaults and bounds in sync with the daemon-admission constants', () => {
    const drainSpec = CONFIG_SCHEMA.find((spec) => spec.name === DAEMON_DRAIN_TIMEOUT_ENV);
    const maxSpec = CONFIG_SCHEMA.find((spec) => spec.name === DAEMON_MAX_CONCURRENCY_ENV);
    const queueSpec = CONFIG_SCHEMA.find((spec) => spec.name === DAEMON_QUEUE_MAX_ENV);

    expect(drainSpec).toEqual(expect.objectContaining({
      kind: 'duration',
      default: String(DEFAULT_DAEMON_DRAIN_TIMEOUT_MS),
      min: 0,
      max: MAX_DAEMON_DRAIN_TIMEOUT_MS,
    }));
    expect(maxSpec).toEqual(expect.objectContaining({
      default: String(DEFAULT_DAEMON_MAX_CONCURRENCY),
      min: 1,
      max: MAX_DAEMON_CONCURRENCY,
    }));
    expect(queueSpec).toEqual(expect.objectContaining({
      default: String(DEFAULT_DAEMON_QUEUE_MAX),
      min: 0,
      max: MAX_DAEMON_QUEUE_MAX,
    }));
  });

  it('bounds KB_DAEMON_DRAIN_TIMEOUT_MS to MAX_DAEMON_DRAIN_TIMEOUT_MS (#1368)', () => {
    const okZero = validateConfigEnv({ [DAEMON_DRAIN_TIMEOUT_ENV]: '0' });
    expect(okZero.status).toBe('ok');
    expect(okZero.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: DAEMON_DRAIN_TIMEOUT_ENV, status: 'ok', value: '0' }),
    ]));

    const okMax = validateConfigEnv({
      [DAEMON_DRAIN_TIMEOUT_ENV]: String(MAX_DAEMON_DRAIN_TIMEOUT_MS),
    });
    expect(okMax.status).toBe('ok');
    expect(okMax.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DAEMON_DRAIN_TIMEOUT_ENV,
        status: 'ok',
        value: String(MAX_DAEMON_DRAIN_TIMEOUT_MS),
      }),
    ]));

    const tooHigh = validateConfigEnv({
      [DAEMON_DRAIN_TIMEOUT_ENV]: String(MAX_DAEMON_DRAIN_TIMEOUT_MS + 1),
    });
    expect(tooHigh.status).toBe('error');
    expect(tooHigh.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DAEMON_DRAIN_TIMEOUT_ENV,
        status: 'error',
        message: expect.stringContaining(`<= ${MAX_DAEMON_DRAIN_TIMEOUT_MS}`),
      }),
    ]));

    const negative = validateConfigEnv({ [DAEMON_DRAIN_TIMEOUT_ENV]: '-1' });
    expect(negative.status).toBe('error');
    expect(negative.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: DAEMON_DRAIN_TIMEOUT_ENV,
        status: 'error',
        message: expect.stringContaining('>= 0'),
      }),
    ]));
  });

  it('surfaces the daemon concurrency knobs in config show output', () => {
    const report = showConfigEnv({});
    const byName = new Map(report.entries.map((entry) => [entry.name, entry]));

    expect(byName.get(DAEMON_MAX_CONCURRENCY_ENV)).toEqual(expect.objectContaining({
      value: String(DEFAULT_DAEMON_MAX_CONCURRENCY),
      source: 'default',
    }));
    expect(byName.get(DAEMON_QUEUE_MAX_ENV)).toEqual(expect.objectContaining({
      value: String(DEFAULT_DAEMON_QUEUE_MAX),
      source: 'default',
    }));
  });
});

describe('KB_ASK_LLM_TIMEOUT_MS ask-generation timeout knob (#889)', () => {
  it('is registered as a bounded duration with a 120000ms default', () => {
    expect(isRegisteredConfigName('KB_ASK_LLM_TIMEOUT_MS')).toBe(true);
    const spec = CONFIG_SCHEMA.find((entry) => entry.name === 'KB_ASK_LLM_TIMEOUT_MS');
    expect(spec).toEqual(expect.objectContaining({
      kind: 'duration',
      default: '120000',
      min: 1,
      // Above Node's 32-bit setTimeout ceiling the delay overflows to 1ms (#889).
      max: 2_147_483_647,
    }));
  });

  it('accepts a positive override and defaults in config show output', () => {
    const report = validateConfigEnv({ KB_ASK_LLM_TIMEOUT_MS: '4500' });
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_ASK_LLM_TIMEOUT_MS', status: 'ok', value: '4500' }),
    ]));

    const shown = new Map(showConfigEnv({}).entries.map((entry) => [entry.name, entry]));
    expect(shown.get('KB_ASK_LLM_TIMEOUT_MS')).toEqual(expect.objectContaining({
      value: '120000',
      source: 'default',
    }));
  });

  it('rejects out-of-range and malformed values', () => {
    const outOfRange = validateConfigEnv({ KB_ASK_LLM_TIMEOUT_MS: '0' });
    expect(outOfRange.status).toBe('error');
    expect(outOfRange.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_ASK_LLM_TIMEOUT_MS', status: 'error', message: expect.stringContaining('>= 1') }),
    ]));

    const malformed = validateConfigEnv({ KB_ASK_LLM_TIMEOUT_MS: 'soon' });
    expect(malformed.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_ASK_LLM_TIMEOUT_MS', status: 'error', message: expect.stringContaining('integer') }),
    ]));

    // Above the 32-bit setTimeout ceiling must be rejected, not silently accepted (#889).
    const overflow = validateConfigEnv({ KB_ASK_LLM_TIMEOUT_MS: '2147483648' });
    expect(overflow.status).toBe('error');
    expect(overflow.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KB_ASK_LLM_TIMEOUT_MS', status: 'error', message: expect.stringContaining('<= 2147483647') }),
    ]));
  });
});

describe('EXTRACTION_TEXT_CACHE_DIR (#1285)', () => {
  // `kb cache --help` advertises this override, so it must be registered:
  // that is what puts it in configuration.md, .env.example and `kb config`.
  it('is registered as a path knob', () => {
    expect(isRegisteredConfigName('EXTRACTION_TEXT_CACHE_DIR')).toBe(true);
    const spec = CONFIG_SCHEMA.find((entry) => entry.name === 'EXTRACTION_TEXT_CACHE_DIR');
    expect(spec).toEqual(expect.objectContaining({ kind: 'path', docDefault: '$FAISS_INDEX_PATH/extracted-text' }));
  });

  it('defaults to extracted-text under the effective FAISS_INDEX_PATH, like defaultExtractionCacheDir()', () => {
    const entry = (env: Record<string, string>) =>
      showConfigEnv(env).entries.find((e) => e.name === 'EXTRACTION_TEXT_CACHE_DIR');

    expect(entry({ FAISS_INDEX_PATH: '/tmp/idx' })).toEqual(
      expect.objectContaining({ value: '/tmp/idx/extracted-text', source: 'default' }),
    );
    expect(entry({ KNOWLEDGE_BASES_ROOT_DIR: '/tmp/kbs' })).toEqual(
      expect.objectContaining({ value: '/tmp/kbs/.faiss/extracted-text', source: 'default' }),
    );
    // The runtime ignores an empty override and falls back to the default.
    expect(entry({ FAISS_INDEX_PATH: '/tmp/idx', EXTRACTION_TEXT_CACHE_DIR: '' })).toEqual(
      expect.objectContaining({ value: '/tmp/idx/extracted-text', source: 'default' }),
    );
    expect(entry({ FAISS_INDEX_PATH: '/tmp/idx', EXTRACTION_TEXT_CACHE_DIR: '/var/cache/kb-text' })).toEqual(
      expect.objectContaining({ value: '/var/cache/kb-text', source: 'env' }),
    );
  });

  it('validates a set override as a path without warnings', () => {
    const report = validateConfigEnv({ EXTRACTION_TEXT_CACHE_DIR: '/var/cache/kb-text' });
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'EXTRACTION_TEXT_CACHE_DIR', status: 'ok', kind: 'path' }),
    ]));
  });
});

describe('CONFIG_SCHEMA alignment & bounds (#1352)', () => {
  it.each([
    'KB_EMBED_TIMEOUT_MS',
    'KB_READY_TIMEOUT_MS',
    'KB_GATE_LLM_TIMEOUT_MS',
  ])('enforces the 32-bit setTimeout ceiling on %s', (name) => {
    const overflow = validateConfigEnv({ [name]: '2147483648' });
    expect(overflow.status).toBe('error');
    expect(overflow.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name,
        status: 'error',
        message: expect.stringContaining('<= 2147483647'),
      }),
    ]));

    const atCeiling = validateConfigEnv({ [name]: '2147483647' });
    expect(atCeiling.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name, status: 'ok', value: '2147483647' }),
    ]));
  });

  it('aligns FRONTMATTER_EXTRAS_WIRE_VISIBLE and KB_LOG_VERBOSE with runtime booleans', () => {
    const valid = validateConfigEnv({
      FRONTMATTER_EXTRAS_WIRE_VISIBLE: 'true',
      KB_LOG_VERBOSE: '1',
    });
    expect(valid.status).toBe('ok');

    const invalid = validateConfigEnv({
      FRONTMATTER_EXTRAS_WIRE_VISIBLE: 'on',
      KB_LOG_VERBOSE: 'true',
    });
    expect(invalid.status).toBe('error');
    expect(invalid.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'FRONTMATTER_EXTRAS_WIRE_VISIBLE', status: 'error' }),
      expect.objectContaining({ name: 'KB_LOG_VERBOSE', status: 'error' }),
    ]));

    const shown = new Map(showConfigEnv({}).entries.map((entry) => [entry.name, entry]));
    expect(shown.get('KB_LOG_VERBOSE')).toEqual(expect.objectContaining({ value: '0', source: 'default' }));
  });

  it('rejects KB_HNSW_EF_CONSTRUCTION < KB_HNSW_M as a dependency error', () => {
    const explicit = validateConfigEnv({
      KB_HNSW_M: '64',
      KB_HNSW_EF_CONSTRUCTION: '32',
    });
    expect(explicit.status).toBe('error');
    expect(explicit.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'KB_HNSW_EF_CONSTRUCTION',
        status: 'error',
        kind: 'dependency',
        message: expect.stringContaining('KB_HNSW_EF_CONSTRUCTION must be >= KB_HNSW_M'),
      }),
    ]));

    const vsDefaultM = validateConfigEnv({ KB_HNSW_EF_CONSTRUCTION: '16' });
    expect(vsDefaultM.status).toBe('error');
    expect(vsDefaultM.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'KB_HNSW_EF_CONSTRUCTION',
        status: 'error',
        kind: 'dependency',
      }),
    ]));

    const equalBoundary = validateConfigEnv({
      KB_HNSW_M: '64',
      KB_HNSW_EF_CONSTRUCTION: '64',
    });
    expect(equalBoundary.status).toBe('ok');
  });

  it('warns on empty path variables that have no default while keeping defaulted paths ok', () => {
    const report = validateConfigEnv({
      LOG_FILE: '',
      KB_DAEMON_SOCKET: '   ',
      KNOWLEDGE_BASES_ROOT_DIR: '',
      EXTRACTION_TEXT_CACHE_DIR: '',
    });
    expect(report.status).toBe('warn');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'LOG_FILE', status: 'warn', message: 'empty path' }),
      expect.objectContaining({ name: 'KB_DAEMON_SOCKET', status: 'warn', message: 'empty path' }),
      expect.objectContaining({ name: 'KNOWLEDGE_BASES_ROOT_DIR', status: 'ok', message: 'empty; default applies' }),
      expect.objectContaining({ name: 'EXTRACTION_TEXT_CACHE_DIR', status: 'ok', message: 'empty; default applies' }),
    ]));
  });

  it('rejects wildcard * inside CSV MCP_ALLOWED_ORIGINS', () => {
    const report = validateConfigEnv({
      MCP_ALLOWED_ORIGINS: 'https://app.example.com, *',
    });
    expect(report.status).toBe('error');
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'MCP_ALLOWED_ORIGINS',
        status: 'error',
        message: expect.stringContaining('*'),
      }),
    ]));
  });
});

describe('KB_ASK_REDACT_OUTBOUND displayed default is endpoint-aware (#1384)', () => {
  const spec = CONFIG_SCHEMA.find((s) => s.name === 'KB_ASK_REDACT_OUTBOUND');

  it('defaults on when an env-configured LLM endpoint is remote, off otherwise', () => {
    expect(spec?.defaultValue?.({ KB_GATE_LLM_ENDPOINT: 'https://x.example/v1' })).toBe('on');
    expect(spec?.defaultValue?.({ KB_LLM_PROVIDER: 'openrouter' })).toBe('on');
    expect(spec?.defaultValue?.({ KB_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1' })).toBe('off');
    expect(spec?.defaultValue?.({})).toBe('off');
  });
});

describe('issue #1520 config drifts and edge cases', () => {
  it('warns on REINDEX_TRIGGER_POLL_MS values in 1..999 that runtime clamps to 1000ms', () => {
    const clamped = validateConfigEnv({ REINDEX_TRIGGER_POLL_MS: '500' }).findings
      .find((entry) => entry.name === 'REINDEX_TRIGGER_POLL_MS');
    expect(clamped?.status).toBe('warn');
    expect(clamped?.message).toContain('clamped to 1000ms');

    const disabled = validateConfigEnv({ REINDEX_TRIGGER_POLL_MS: '0' }).findings
      .find((entry) => entry.name === 'REINDEX_TRIGGER_POLL_MS');
    expect(disabled?.status).toBe('ok');

    const valid = validateConfigEnv({ REINDEX_TRIGGER_POLL_MS: '1000' }).findings
      .find((entry) => entry.name === 'REINDEX_TRIGGER_POLL_MS');
    expect(valid?.status).toBe('ok');
  });

  it('parses tab-separated export declarations in dotenv files', async () => {
    const { parseDotEnvText } = await import('./dotenv.js');
    const result = parseDotEnvText('export\tKB_QUERY_CACHE=off\n');
    expect(result.errors).toEqual([]);
    expect(result.env).toEqual({ KB_QUERY_CACHE: 'off' });
  });

  it('omits raw secret lines and delimiter-bearing keys from malformed dotenv errors (#1565)', async () => {
    const { parseDotEnvText } = await import('./dotenv.js');
    const result = parseDotEnvText([
      'OPENAI_API_KEY: sk-proj-SUPERSECRET1234567890abcdef', // pragma: allowlist secret gitleaks:allow
      'OPENAI-API-KEY=sk-proj-OTHERSECRET1234567890abcdef', // pragma: allowlist secret gitleaks:allow
      'OPENAI_API_KEY: sk-proj-DELIMSECRET=ignored', // pragma: allowlist secret gitleaks:allow
      'sk-proj-KEYPREFIXSECRET1234567890=ignored', // pragma: allowlist secret gitleaks:allow
    ].join('\n'), '/tmp/r.env');
    expect(result.errors).toEqual([
      {
        name: 'line 1',
        status: 'error',
        kind: 'unknown',
        source: '/tmp/r.env',
        value: null,
        message: 'expected KEY=VALUE dotenv assignment',
      },
      {
        name: 'line 2',
        status: 'error',
        kind: 'unknown',
        source: '/tmp/r.env',
        value: null,
        message: 'invalid dotenv key "OPENAI-API-KEY"',
      },
      {
        name: 'line 3',
        status: 'error',
        kind: 'unknown',
        source: '/tmp/r.env',
        value: null,
        message: 'invalid dotenv key',
      },
      {
        name: 'line 4',
        status: 'error',
        kind: 'unknown',
        source: '/tmp/r.env',
        value: null,
        message: 'invalid dotenv key',
      },
    ]);
    const serialized = JSON.stringify(result.errors);
    expect(serialized).not.toContain('SUPERSECRET');
    expect(serialized).not.toContain('OTHERSECRET');
    expect(serialized).not.toContain('DELIMSECRET');
    expect(serialized).not.toContain('KEYPREFIXSECRET');
  });

  it('returns null instead of throwing ENOTDIR when XDG_CONFIG_HOME/kb is a regular file', async () => {
    const fsp = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-project-config-enotdir-'));
    const prevXdg = process.env.XDG_CONFIG_HOME;
    try {
      const emptyCwd = path.join(tmp, 'cwd');
      await fsp.mkdir(emptyCwd, { recursive: true });
      await fsp.writeFile(path.join(tmp, 'kb'), 'regular-file', 'utf-8');
      process.env.XDG_CONFIG_HOME = tmp;
      const { findProjectConfig } = await import('./project-config.js');
      expect(findProjectConfig(emptyCwd)).toBeNull();
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('trims whitespace-only KNOWLEDGE_BASES_ROOT_DIR and FAISS_INDEX_PATH to defaults', async () => {
    const os = await import('node:os');
    const path = await import('node:path');
    const { resolveKnowledgeBasesRootDir } = await import('./paths.js');
    expect(resolveKnowledgeBasesRootDir('   ')).toBe(path.join(os.homedir(), 'knowledge_bases'));
    const prevRoot = process.env.KNOWLEDGE_BASES_ROOT_DIR;
    const prevFaiss = process.env.FAISS_INDEX_PATH;
    try {
      process.env.KNOWLEDGE_BASES_ROOT_DIR = '   ';
      process.env.FAISS_INDEX_PATH = '   ';
      const { jest: jestObj } = await import('@jest/globals');
      jestObj.resetModules();
      const paths = await import('./paths.js');
      expect(paths.KNOWLEDGE_BASES_ROOT_DIR).toBe(path.join(os.homedir(), 'knowledge_bases'));
      expect(paths.FAISS_INDEX_PATH).toBe(path.join(os.homedir(), 'knowledge_bases', '.faiss'));
    } finally {
      if (prevRoot === undefined) delete process.env.KNOWLEDGE_BASES_ROOT_DIR;
      else process.env.KNOWLEDGE_BASES_ROOT_DIR = prevRoot;
      if (prevFaiss === undefined) delete process.env.FAISS_INDEX_PATH;
      else process.env.FAISS_INDEX_PATH = prevFaiss;
    }
  });

  it('handles multiline quoted dotenv values and rejects unterminated, trailing, and prototype keys (#1609)', () => {
    const multiline = parseDotEnvText('FOO="line1\nBAR=injected\nline3"\nNEXT=ok\n');
    expect(multiline.errors).toEqual([]);
    expect(multiline.env.FOO).toBe('line1\nBAR=injected\nline3');
    expect(multiline.env.BAR).toBeUndefined();
    expect(multiline.env.NEXT).toBe('ok');
    expect(Object.getPrototypeOf(multiline.env)).toBeNull();

    const unterminated = parseDotEnvText('SECRET="no-end\n');
    expect(unterminated.errors).toHaveLength(1);
    expect(unterminated.errors[0].message).toContain('unterminated');
    expect(unterminated.env.SECRET).toBeUndefined();

    const trailing = parseDotEnvText('KEY="ok"garbage\n');
    expect(trailing.errors).toHaveLength(1);
    expect(trailing.errors[0].message).toContain('trailing');
    expect(trailing.env.KEY).toBeUndefined();

    const proto = parseDotEnvText('__proto__=evil\nconstructor=evil\nprototype=evil\n');
    expect(proto.errors).toHaveLength(3);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Trailing whitespace on the line must not shift rawEqOffset past `=` or into the value.
    const trailingWs = parseDotEnvText([
      'A="hello   ',
      'world"',
      'F="a"       ',
      '   IND="1  ',
      '2"',
      'KEY="a=b"    ',
      '  export  EXP="x=y"   ',
    ].join('\n'));
    expect(trailingWs.errors).toEqual([]);
    expect(trailingWs.env.A).toBe('hello   \nworld');
    expect(trailingWs.env.F).toBe('a');
    expect(trailingWs.env.IND).toBe('1  \n2');
    expect(trailingWs.env.KEY).toBe('a=b');
    expect(trailingWs.env.EXP).toBe('x=y');
  });

  it('rejects overflowing cache disk MB values in schema and runtime parsers (#1609)', async () => {
    const {
      resolveAskCacheDiskMaxBytes,
      resolveQueryCacheDiskMaxBytes,
    } = await import('./cache.js');
    for (const name of ['KB_QUERY_CACHE_DISK_MAX_MB', 'KB_ASK_CACHE_DISK_MAX_MB'] as const) {
      const finding = validateConfigEnv({ [name]: '1e308' }).findings.find((f) => f.name === name);
      expect(finding?.status).toBe('error');
    }
    expect(resolveQueryCacheDiskMaxBytes('1e308')).toBe(64 * 1024 * 1024);
    expect(resolveAskCacheDiskMaxBytes('1e308')).toBe(64 * 1024 * 1024);
    expect(Number.isSafeInteger(resolveQueryCacheDiskMaxBytes('1e308'))).toBe(true);
    expect(Number.isSafeInteger(resolveAskCacheDiskMaxBytes('1e308'))).toBe(true);
  });

  it('normalizes mixed-case enum values for KB_LLM_PROVIDER, KB_LARGE_FILE_POLICY, KB_EDITOR_URI, and KB_LOG_FORMAT (#1609)', () => {
    const report = validateConfigEnv({
      KB_LLM_PROVIDER: 'OpenRouter',
      KB_LARGE_FILE_POLICY: 'TRUNCATE',
      KB_EDITOR_URI: 'VSCode',
      KB_LOG_FORMAT: 'Canonical',
    });
    for (const name of ['KB_LLM_PROVIDER', 'KB_LARGE_FILE_POLICY', 'KB_EDITOR_URI', 'KB_LOG_FORMAT']) {
      const finding = report.findings.find((f) => f.name === name);
      expect(finding?.status).toBe('ok');
    }
  });
});
