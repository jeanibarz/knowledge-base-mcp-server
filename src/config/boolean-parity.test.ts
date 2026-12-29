import { isAskCacheEnabled, isQueryCacheEnabled, isQueryCacheSingleFlightEnabled } from './cache.js';
import { isContextualRetrievalEnabled } from './contextual-preface.js';
import { resolveIngestSecretScanOptions } from './ingest.js';
import { isMetricsExportEnabled } from './metrics-export.js';
import { parseEmbeddingTaskPrefixes } from './provider.js';
import { resolveRelevanceGateConfig } from './relevance-gate.js';
import { isRerankCacheEnabled, parseRerankFlag, RerankerConfigError } from './reranker.js';
import {
  parseDenseDegradeOnProviderError,
  parseFrontmatterExtrasWireVisible,
} from './retrieval.js';
import { CONFIG_SCHEMA, validateConfigEnv } from './schema.js';
import { parseKbFsWatchFlag } from './watchers.js';
import { isDecompositionCacheEnabled } from '../decomposition-cache.js';
import { isFakeLlmEnabled } from '../llm-fake-stub.js';
import { mcpPromptsEnabled } from '../mcp-prompts.js';
import { isOtelTracesEnabled } from '../otel-trace.js';
import { resolveLlmOutboundRedactionEnabled } from '../outbound-redaction.js';
import { parseProviderBreakerEnabled } from '../provider-breaker.js';

const MATRIX_INPUTS = [
  'on',
  'off',
  'true',
  'false',
  '1',
  '0',
  'yes',
  'no',
  'enabled',
  'disabled',
  '',
  '   ',
  'maybe',
] as const;

interface BooleanParserCase {
  parse: (raw: string | undefined) => boolean;
  /** Value returned when `raw` is empty/whitespace/undefined. */
  defaultValue: boolean;
  /** Value returned when `raw` is non-empty and rejected by CONFIG_SCHEMA (or `'throws'`). */
  onUnknown: boolean | 'throws';
}

const EXPORTED_BOOLEAN_PARSERS: Record<string, BooleanParserCase> = {
  KB_EMBEDDING_TASK_PREFIXES: {
    parse: (raw) => parseEmbeddingTaskPrefixes(raw),
    defaultValue: true,
    onUnknown: true,
  },
  KB_PROVIDER_BREAKER: {
    parse: (raw) => parseProviderBreakerEnabled(raw),
    defaultValue: true,
    onUnknown: true,
  },
  KB_INGEST_SECRET_SCAN: {
    parse: (raw) => resolveIngestSecretScanOptions({ KB_INGEST_SECRET_SCAN: raw }).enabled,
    defaultValue: false,
    onUnknown: false,
  },
  KB_QUERY_CACHE: {
    parse: (raw) => isQueryCacheEnabled(raw),
    defaultValue: true,
    onUnknown: false,
  },
  KB_QUERY_CACHE_SINGLE_FLIGHT: {
    parse: (raw) => isQueryCacheSingleFlightEnabled(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_CONTEXTUAL_RETRIEVAL: {
    parse: (raw) => {
      const prev = process.env.KB_CONTEXTUAL_RETRIEVAL;
      if (raw === undefined) delete process.env.KB_CONTEXTUAL_RETRIEVAL;
      else process.env.KB_CONTEXTUAL_RETRIEVAL = raw;
      try {
        return isContextualRetrievalEnabled();
      } finally {
        if (prev === undefined) delete process.env.KB_CONTEXTUAL_RETRIEVAL;
        else process.env.KB_CONTEXTUAL_RETRIEVAL = prev;
      }
    },
    defaultValue: false,
    onUnknown: false,
  },
  KB_LLM_FAKE: {
    parse: (raw) => isFakeLlmEnabled({ KB_LLM_FAKE: raw }),
    defaultValue: false,
    onUnknown: false,
  },
  KB_DECOMPOSE_CACHE_ENABLED: {
    parse: (raw) => isDecompositionCacheEnabled(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_RELEVANCE_GATE: {
    parse: (raw) => resolveRelevanceGateConfig({ KB_RELEVANCE_GATE: raw }).enabled,
    defaultValue: false,
    onUnknown: false,
  },
  KB_DENSE_DEGRADE_ON_PROVIDER_ERROR: {
    parse: (raw) => parseDenseDegradeOnProviderError(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_GATE_EMPTY_VERDICT: {
    parse: (raw) => resolveRelevanceGateConfig({ KB_GATE_EMPTY_VERDICT: raw }).emptyVerdictEnabled,
    defaultValue: false,
    onUnknown: false,
  },
  KB_RERANK: {
    parse: (raw) => parseRerankFlag(raw),
    defaultValue: false,
    onUnknown: 'throws',
  },
  KB_RERANK_CACHE: {
    parse: (raw) => isRerankCacheEnabled(raw),
    defaultValue: false,
    onUnknown: false,
  },
  FRONTMATTER_EXTRAS_WIRE_VISIBLE: {
    parse: (raw) => parseFrontmatterExtrasWireVisible(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_METRICS_EXPORT: {
    parse: (raw) => isMetricsExportEnabled(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_FS_WATCH: {
    parse: (raw) => parseKbFsWatchFlag(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_MCP_PROMPTS: {
    parse: (raw) => mcpPromptsEnabled({ KB_MCP_PROMPTS: raw }),
    defaultValue: false,
    onUnknown: false,
  },
  KB_ASK_REDACT_OUTBOUND: {
    parse: (raw) => resolveLlmOutboundRedactionEnabled({ KB_ASK_REDACT_OUTBOUND: raw }, 'http://127.0.0.1:8080/v1'),
    defaultValue: false,
    onUnknown: false,
  },
  KB_ASK_CACHE: {
    parse: (raw) => isAskCacheEnabled(raw),
    defaultValue: false,
    onUnknown: false,
  },
  KB_OTEL_TRACES: {
    parse: (raw) => isOtelTracesEnabled({ KB_OTEL_TRACES: raw }),
    defaultValue: false,
    onUnknown: false,
  },
};

// Flags parsed at module-load or in unexported internal helpers (KB_INGEST_ENABLED
// is evaluated at import time; the remaining three are private/inline checks).
const NON_EXPORTED_BOOLEAN_FLAGS = [
  'KB_DAEMON_AUTOSTART',
  'KB_DAEMON_PREWARM',
  'KB_INGEST_ENABLED',
  'KB_LOG_VERBOSE',
] as const;

describe('CONFIG_SCHEMA boolean parity matrix (24 boolean entries)', () => {
  const boolSpecs = CONFIG_SCHEMA.filter((spec) => spec.kind === 'boolean');

  it('accounts for every boolean flag in CONFIG_SCHEMA', () => {
    const schemaNames = boolSpecs.map((spec) => spec.name).sort();
    const coveredNames = [
      ...Object.keys(EXPORTED_BOOLEAN_PARSERS),
      ...NON_EXPORTED_BOOLEAN_FLAGS,
    ].sort();
    expect(schemaNames).toHaveLength(24);
    expect(coveredNames).toEqual(schemaNames);
  });

  it('evaluates KB_INGEST_ENABLED as default-on and fail-closed on unknown values', async () => {
    const truthy = new Set(['on', 'true', '1', 'yes']);
    for (const input of MATRIX_INPUTS) {
      const prev = process.env.KB_INGEST_ENABLED;
      if (input === '') delete process.env.KB_INGEST_ENABLED;
      else process.env.KB_INGEST_ENABLED = input;
      try {
        jest.resetModules();
        const mod = await import('./ingest.js');
        const trimmed = input.trim().toLowerCase();
        const expected = trimmed === '' ? true : truthy.has(trimmed);
        expect(mod.KB_INGEST_ENABLED).toBe(expected);
      } finally {
        if (prev === undefined) delete process.env.KB_INGEST_ENABLED;
        else process.env.KB_INGEST_ENABLED = prev;
      }
    }
  });

  it.each(Object.entries(EXPORTED_BOOLEAN_PARSERS))(
    '%s matches CONFIG_SCHEMA across boolean matrix inputs',
    (name, entry) => {
      const spec = boolSpecs.find((candidate) => candidate.name === name);
      expect(spec).toBeDefined();
      const accepted = new Set(spec?.booleanValues ?? ['on', 'off', 'true', 'false', '1', '0']);
      const truthy = new Set(spec?.truthyValues ?? ['on', 'true', '1']);

      expect(entry.parse(undefined)).toBe(entry.defaultValue);

      for (const input of MATRIX_INPUTS) {
        const trimmed = input.trim().toLowerCase();
        if (trimmed === '') {
          expect(entry.parse(input)).toBe(entry.defaultValue);
          continue;
        }
        const finding = validateConfigEnv({ [name]: input }).findings.find((f) => f.name === name);
        if (accepted.has(trimmed)) {
          expect(finding?.status).toBe('ok');
          expect(entry.parse(input)).toBe(truthy.has(trimmed));
          expect(entry.parse(`  ${input.toUpperCase()}  `)).toBe(truthy.has(trimmed));
        } else {
          expect(finding?.status).toBe('error');
          if (entry.onUnknown === 'throws') {
            expect(() => entry.parse(input)).toThrow(RerankerConfigError);
          } else {
            expect(entry.parse(input)).toBe(entry.onUnknown);
          }
        }
      }
    },
  );
});
