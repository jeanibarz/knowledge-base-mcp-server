import type { KbStatsPayload } from './kb-stats.js';
import {
  parseProviderCircuitKey,
  type ProviderCircuitSnapshot,
  type ProviderCircuitState,
} from './provider-breaker.js';
import {
  LATENCY_BUCKET_BOUNDS_MS,
  kbSearchFailureMetrics,
  type KbSearchFailureSnapshot,
  type LatencyHistogramSnapshot,
  type LlmCallAttributionSnapshot,
  type LlmCallMetricsSnapshot,
  type RerankMetricsSnapshot,
  type WriteLockMetricsSnapshot,
} from './metrics-recording.js';
import {
  LLM_MODELS,
  LLM_PROVIDERS,
  isLlmAnswerImpact,
  isLlmCacheOutcome,
  isLlmCallOperation,
} from './llm-taxonomy.js';
import type { SearchLatencyMetricsSnapshot, SearchLatencyMode, SearchLatencyStatus } from './search-latency-metrics.js';

interface MetricSample {
  name: string;
  value: number;
  labels?: Record<string, string>;
}

interface MetricDefinition {
  name: string;
  help: string;
  type: OpenMetricsMetricType;
  samples: MetricSample[];
}

export type OpenMetricsMetricType = 'counter' | 'gauge' | 'histogram';

export interface OpenMetricsMetricReference {
  name: string;
  type: OpenMetricsMetricType;
  help: string;
  labels: readonly string[];
  emittedWhen: string;
}

export const OPEN_METRICS_REFERENCE: readonly OpenMetricsMetricReference[] = [
  {
    name: 'kb_build_info',
    type: 'gauge',
    help: 'Build identity for the serving process.',
    labels: ['commit', 'version'],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_knowledge_base_files',
    type: 'gauge',
    help: 'Number of ingestable source files by knowledge base.',
    labels: ['kb'],
    emittedWhen: 'Emitted once per registered knowledge base.',
  },
  {
    name: 'kb_knowledge_base_chunks',
    type: 'gauge',
    help: 'Number of dense index chunks by knowledge base.',
    labels: ['kb'],
    emittedWhen: 'Emitted once per registered knowledge base.',
  },
  {
    name: 'kb_knowledge_base_indexed_bytes',
    type: 'gauge',
    help: 'Total bytes from ingestable files by knowledge base.',
    labels: ['kb'],
    emittedWhen: 'Emitted once per registered knowledge base.',
  },
  {
    name: 'kb_knowledge_base_quarantined_chunks',
    type: 'gauge',
    help: 'Number of quarantined chunks by knowledge base.',
    labels: ['kb'],
    emittedWhen: 'Emitted once per knowledge base with quarantined chunks.',
  },
  {
    name: 'kb_server_uptime_ms',
    type: 'gauge',
    help: 'Process uptime in milliseconds for the serving process.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_index_embedding_dimensions',
    type: 'gauge',
    help: 'Embedding dimension of the active FAISS index, or 0 when unknown.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_index_last_update_timestamp_seconds',
    type: 'gauge',
    help: 'Unix timestamp of the latest completed index update, or 0 when no update has completed.',
    labels: [],
    emittedWhen: 'Always emitted from the latest index update summary.',
  },
  {
    name: 'kb_index_update_status',
    type: 'gauge',
    help: 'One-hot status of the latest index update (1 for the current status, 0 otherwise).',
    labels: ['status'],
    emittedWhen: 'Always emitted once per bounded index update status.',
  },
  {
    name: 'kb_index_update_failures',
    type: 'gauge',
    help: 'Failure count recorded by the latest index update; this is a snapshot, not a cumulative counter.',
    labels: [],
    emittedWhen: 'Always emitted from the latest index update summary.',
  },
  {
    name: 'kb_index_update_duration_seconds',
    type: 'gauge',
    help: 'Duration of the latest completed index update in seconds, or 0 when unavailable.',
    labels: [],
    emittedWhen: 'Always emitted from the latest index update summary.',
  },
  {
    name: 'kb_provider_calls_total',
    type: 'counter',
    help: 'Embedding provider calls by model id.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per embedding model observed by the process.',
  },
  {
    name: 'kb_provider_call_errors_total',
    type: 'counter',
    help: 'Embedding provider call errors by model id.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per embedding model observed by the process.',
  },
  {
    name: 'kb_provider_tokens_in_total',
    type: 'counter',
    help: 'Reported input tokens consumed by embedding provider calls.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per model after the provider reports token usage.',
  },
  {
    name: 'kb_provider_call_latency_p50_ms',
    type: 'gauge',
    help: 'Embedding provider call latency p50 by model id, in milliseconds.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per embedding model observed by the process.',
  },
  {
    name: 'kb_provider_call_latency_p95_ms',
    type: 'gauge',
    help: 'Embedding provider call latency p95 by model id, in milliseconds.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per embedding model observed by the process.',
  },
  {
    name: 'kb_provider_call_latency_p99_ms',
    type: 'gauge',
    help: 'Embedding provider call latency p99 by model id, in milliseconds.',
    labels: ['model_id'],
    emittedWhen: 'Emitted once per embedding model observed by the process.',
  },
  {
    name: 'kb_llm_calls_total',
    type: 'counter',
    help: 'Chat-completion calls by bounded operation.',
    labels: ['operation'],
    emittedWhen: 'Emitted once per chat operation observed by the process.',
  },
  {
    name: 'kb_llm_call_errors_total',
    type: 'counter',
    help: 'Chat-completion call errors by bounded operation.',
    labels: ['operation'],
    emittedWhen: 'Emitted once per chat operation observed by the process.',
  },
  {
    name: 'kb_llm_tokens_total',
    type: 'counter',
    help: 'Reported prompt and completion tokens consumed by chat-completion calls.',
    labels: ['operation', 'token_type'],
    emittedWhen: 'Emitted once per operation and token type after the provider reports usage.',
  },
  {
    name: 'kb_llm_attempts_total',
    type: 'counter',
    help: 'Provider attempts made by bounded chat-completion operation.',
    labels: ['operation'],
    emittedWhen: 'Emitted once per chat operation observed by the process.',
  },
  {
    name: 'kb_llm_retries_total',
    type: 'counter',
    help: 'Provider retries after the first attempt by bounded chat-completion operation.',
    labels: ['operation'],
    emittedWhen: 'Emitted once per chat operation observed by the process.',
  },
  {
    name: 'kb_llm_cache_outcomes_total',
    type: 'counter',
    help: 'Workflow-boundary cache outcomes for chat-completion paths.',
    labels: ['operation', 'outcome'],
    emittedWhen: 'Emitted after a chat workflow records a bounded cache outcome.',
  },
  {
    name: 'kb_llm_answer_impact_total',
    type: 'counter',
    help: 'Workflow-declared impact of chat-completion results on the answer path.',
    labels: ['operation', 'impact'],
    emittedWhen: 'Emitted after a chat workflow records bounded answer impact.',
  },
  {
    name: 'kb_llm_attributed_calls_total',
    type: 'counter',
    help: 'Logical chat-completion calls by operation, bounded provider, and coarse model family.',
    labels: ['operation', 'provider', 'model'],
    emittedWhen: 'Emitted once per observed operation/provider/coarse-model combination.',
  },
  {
    name: 'kb_llm_attributed_call_errors_total',
    type: 'counter',
    help: 'Chat-completion logical call errors by operation, bounded provider, and coarse model family.',
    labels: ['operation', 'provider', 'model'],
    emittedWhen: 'Emitted once per observed operation/provider/coarse-model combination.',
  },
  {
    name: 'kb_llm_attributed_attempts_total',
    type: 'counter',
    help: 'Provider attempts by operation, bounded provider, and coarse model family.',
    labels: ['operation', 'provider', 'model'],
    emittedWhen: 'Emitted once per observed operation/provider/coarse-model combination.',
  },
  {
    name: 'kb_llm_attributed_retries_total',
    type: 'counter',
    help: 'Provider retries by operation, bounded provider, and coarse model family.',
    labels: ['operation', 'provider', 'model'],
    emittedWhen: 'Emitted once per observed operation/provider/coarse-model combination.',
  },
  {
    name: 'kb_llm_attributed_tokens_total',
    type: 'counter',
    help: 'Reported chat-completion tokens by operation, bounded provider, coarse model family, and token type.',
    labels: ['operation', 'provider', 'model', 'token_type'],
    emittedWhen: 'Emitted after a provider reports usage for an attributed call.',
  },
  {
    name: 'kb_provider_circuit_state',
    type: 'gauge',
    help: 'Provider circuit-breaker state (0=closed, 1=half-open, 2=open) by provider and kind; the worst state is reported when several keys share a provider/kind.',
    labels: ['kind', 'provider'],
    emittedWhen: 'Emitted once per provider/kind after a breaker has tracked at least one call in this process.',
  },
  {
    name: 'kb_provider_circuit_open_total',
    type: 'counter',
    help: 'Cumulative provider circuit-breaker open transitions by provider and kind.',
    labels: ['kind', 'provider'],
    emittedWhen: 'Emitted once per provider/kind after a breaker has tracked at least one call in this process.',
  },
  {
    name: 'kb_search_requests_total',
    type: 'counter',
    help: 'Daemon-served search requests by effective mode and status.',
    labels: ['mode', 'status'],
    emittedWhen: 'Emitted after daemon-served search requests are observed.',
  },
  {
    name: 'kb_search_degraded_total',
    type: 'counter',
    help: 'Search requests degraded from dense-provider retrieval to lexical-only output by bounded reason.',
    labels: ['mode', 'reason'],
    emittedWhen: 'Emitted after degraded daemon-served search requests are observed.',
  },
  {
    name: 'kb_search_kb_failures_total',
    type: 'counter',
    help: 'Per-KB fan-out failures in the multi-KB search leg (load/refresh/query errors that yielded partial results) by knowledge base.',
    labels: ['kb'],
    emittedWhen: 'Emitted once per knowledge base that has failed at least one fan-out during the process lifetime.',
  },
  {
    name: 'kb_rerank_invocations_total',
    type: 'counter',
    help: 'Reranker-stage invocations.',
    labels: [],
    emittedWhen: 'Emitted when reranker telemetry is available.',
  },
  {
    name: 'kb_rerank_skipped_total',
    type: 'counter',
    help: 'Reranker-stage skips by bounded reason.',
    labels: ['reason'],
    emittedWhen: 'Emitted when reranker telemetry is available and skip reasons have been observed.',
  },
  {
    name: 'kb_rerank_candidates_total',
    type: 'counter',
    help: 'Reranker-stage candidates by scoring source.',
    labels: ['source'],
    emittedWhen: 'Emitted when reranker telemetry is available and candidate sources have been observed.',
  },
  {
    name: 'kb_rerank_degraded_total',
    type: 'counter',
    help: 'Reranker-stage degradations where the cross-encoder threw at runtime and the stage fell back to the fused order.',
    labels: [],
    emittedWhen: 'Emitted when reranker telemetry is available.',
  },
  {
    name: 'kb_query_cache_hits_total',
    type: 'counter',
    help: 'Query embedding cache hits.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_query_cache_misses_total',
    type: 'counter',
    help: 'Query embedding cache misses.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_query_cache_bypasses_total',
    type: 'counter',
    help: 'Query embedding cache bypasses.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_query_cache_disk_size_bytes',
    type: 'gauge',
    help: 'Query embedding cache disk usage in bytes.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_query_cache_outcomes_total',
    type: 'counter',
    help: 'Coarse query embedding cache workflow outcomes.',
    labels: ['outcome'],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_query_cache_coalesced_total',
    type: 'counter',
    help: 'Query embedding cache single-flight coalesced hits: concurrent identical misses deduplicated onto one in-flight embed, each a saved provider embed call.',
    labels: [],
    emittedWhen: 'Always emitted (0 unless single-flight coalescing is enabled and a concurrent identical miss coalesced).',
  },
  {
    name: 'kb_answer_cache_hits_total',
    type: 'counter',
    help: 'Answer cache hits.',
    labels: [],
    emittedWhen: 'Emitted when answer-cache stats are available.',
  },
  {
    name: 'kb_answer_cache_misses_total',
    type: 'counter',
    help: 'Answer cache misses.',
    labels: [],
    emittedWhen: 'Emitted when answer-cache stats are available.',
  },
  {
    name: 'kb_answer_cache_outcomes_total',
    type: 'counter',
    help: 'Coarse answer-cache workflow outcomes.',
    labels: ['outcome'],
    emittedWhen: 'Emitted when answer-cache stats are available.',
  },
  {
    name: 'kb_answer_cache_disk_size_bytes',
    type: 'gauge',
    help: 'Answer cache disk usage in bytes.',
    labels: [],
    emittedWhen: 'Emitted when answer-cache stats are available.',
  },
  {
    name: 'kb_relevance_gate_queries_total',
    type: 'counter',
    help: 'Relevance-gated retrieval queries.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_relevance_gate_verdict_injected_total',
    type: 'counter',
    help: 'Relevance gate injected-context verdict count.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_relevance_gate_verdict_no_relevant_context_total',
    type: 'counter',
    help: 'Relevance gate no-relevant-context verdict count.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_relevance_gate_verdict_empty_index_total',
    type: 'counter',
    help: 'Relevance gate empty-index verdict count.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_relevance_gate_judge_degraded_total',
    type: 'counter',
    help: 'Relevance-gate LLM judge degradations where the judge failed and the gate fell back to the statistical path.',
    labels: [],
    emittedWhen: 'Always emitted.',
  },
  {
    name: 'kb_remote_transport_requests_total',
    type: 'counter',
    help: 'Remote HTTP/SSE transport requests.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_sessions_opened_total',
    type: 'counter',
    help: 'Remote HTTP/SSE transport sessions opened.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_sessions_closed_total',
    type: 'counter',
    help: 'Remote HTTP/SSE transport sessions closed.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_current_sessions',
    type: 'gauge',
    help: 'Current remote HTTP/SSE transport sessions.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_in_flight_requests',
    type: 'gauge',
    help: 'Current in-flight remote HTTP/SSE transport requests.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_auth_failures_total',
    type: 'counter',
    help: 'Remote HTTP/SSE transport authentication failures.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  {
    name: 'kb_remote_transport_origin_denials_total',
    type: 'counter',
    help: 'Remote HTTP/SSE transport CORS origin denials.',
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  },
  ...(['1xx', '2xx', '3xx', '4xx', '5xx'] as const).map((bucket) => ({
    name: `kb_remote_transport_responses_${bucket}_total`,
    type: 'counter' as const,
    help: `Remote HTTP/SSE transport ${bucket} responses.`,
    labels: [],
    emittedWhen: 'Emitted when HTTP or SSE transport stats are available.',
  })),
  {
    name: 'kb_search_request_duration_ms',
    type: 'histogram',
    help: 'End-to-end daemon-served search request latency in milliseconds.',
    labels: ['le', 'mode', 'status'],
    emittedWhen: 'Emitted after daemon-served search requests are observed.',
  },
  {
    name: 'kb_llm_call_latency_ms',
    type: 'histogram',
    help: 'Chat-completion call latency in milliseconds by bounded operation.',
    labels: ['le', 'operation'],
    emittedWhen: 'Emitted after chat-completion calls are observed.',
  },
  {
    name: 'kb_llm_attributed_call_latency_ms',
    type: 'histogram',
    help: 'Chat-completion logical call latency in milliseconds by operation, bounded provider, and coarse model family.',
    labels: ['le', 'operation', 'provider', 'model'],
    emittedWhen: 'Emitted after attributed chat-completion calls are observed.',
  },
  {
    name: 'kb_search_stage_duration_ms',
    type: 'histogram',
    help: 'Daemon-served search stage latency in milliseconds.',
    labels: ['le', 'mode', 'stage', 'status'],
    emittedWhen: 'Emitted after daemon-served search stage timings are observed.',
  },
  {
    name: 'kb_rerank_latency_ms',
    type: 'histogram',
    help: 'Reranker-stage latency in milliseconds, split by bounded scoring source.',
    labels: ['le', 'source'],
    emittedWhen: 'Emitted when reranker latency telemetry is available.',
  },
  {
    name: 'kb_write_lock_wait_duration_ms',
    type: 'histogram',
    help: 'Write-lock acquisition wait time in milliseconds, split by bounded resource kind.',
    labels: ['le', 'resource_kind'],
    emittedWhen: 'Emitted after write-lock wait telemetry is observed.',
  },
  {
    name: 'kb_write_lock_hold_duration_ms',
    type: 'histogram',
    help: 'Write-lock function hold time in milliseconds, split by bounded resource kind.',
    labels: ['le', 'resource_kind'],
    emittedWhen: 'Emitted after write-lock hold telemetry is observed.',
  },
  {
    name: 'kb_remote_transport_request_duration_ms',
    type: 'histogram',
    help: 'Remote HTTP/SSE transport request latency in milliseconds, split by bounded response status class.',
    labels: ['le', 'status'],
    emittedWhen: 'Emitted after HTTP or SSE transport requests are observed.',
  },
  {
    name: 'kb_daemon_inflight',
    type: 'gauge',
    help: 'Admitted-but-incomplete kb serve daemon requests (running + queued).',
    labels: [],
    emittedWhen: 'Emitted only by local kb serve metrics export.',
  },
  {
    name: 'kb_daemon_rejected_total',
    type: 'counter',
    help: 'Total kb serve daemon requests rejected by admission control.',
    labels: [],
    emittedWhen: 'Emitted only by local kb serve metrics export.',
  },
];

const OPEN_METRICS_REFERENCE_BY_NAME = new Map(
  OPEN_METRICS_REFERENCE.map((metric) => [metric.name, metric]),
);

export function openMetricsReference(name: string): OpenMetricsMetricReference {
  const metric = OPEN_METRICS_REFERENCE_BY_NAME.get(name);
  if (metric === undefined) throw new Error(`Unknown OpenMetrics metric reference: ${name}`);
  return metric;
}

export function openMetricsFamilyName(name: string): string {
  const metric = openMetricsReference(name);
  if (metric.type !== 'counter') return metric.name;
  return metric.name.endsWith('_total') ? metric.name.slice(0, -'_total'.length) : metric.name;
}

function defineMetric(name: string, samples: MetricSample[]): MetricDefinition {
  const reference = openMetricsReference(name);
  if (reference.type === 'histogram') throw new Error(`Histogram metric ${name} cannot be rendered as a scalar metric`);
  return {
    name: reference.name,
    help: reference.help,
    type: reference.type,
    samples,
  };
}

export function formatKbStatsOpenMetrics(
  payload: KbStatsPayload,
  options: { kbSearchFailures?: KbSearchFailureSnapshot } = {},
): string {
  const kbSearchFailures = options.kbSearchFailures ?? kbSearchFailureMetrics.snapshot();
  const metrics: MetricDefinition[] = [
    defineMetric('kb_build_info', [{
        name: 'kb_build_info',
        labels: {
          version: payload.server.version,
          commit: payload.server.commit ?? 'unknown',
        },
        value: 1,
      }]),
    defineMetric('kb_knowledge_base_files', Object.entries(payload.knowledge_bases).map(([kb, row]) => ({
        name: 'kb_knowledge_base_files',
        labels: { kb },
        value: row.file_count,
      }))),
    defineMetric('kb_knowledge_base_chunks', Object.entries(payload.knowledge_bases).map(([kb, row]) => ({
        name: 'kb_knowledge_base_chunks',
        labels: { kb },
        value: row.chunk_count,
      }))),
    defineMetric('kb_knowledge_base_indexed_bytes', Object.entries(payload.knowledge_bases).map(([kb, row]) => ({
        name: 'kb_knowledge_base_indexed_bytes',
        labels: { kb },
        value: row.total_bytes_indexed,
      }))),
    defineMetric('kb_knowledge_base_quarantined_chunks', Object.entries(payload.quarantined).map(([kb, count]) => ({
        name: 'kb_knowledge_base_quarantined_chunks',
        labels: { kb },
        value: count,
      }))),
    defineMetric('kb_server_uptime_ms', [{ name: 'kb_server_uptime_ms', value: payload.server.uptime_ms }]),
    defineMetric('kb_index_embedding_dimensions', [{
        name: 'kb_index_embedding_dimensions',
        value: payload.embedding.dim ?? 0,
      }]),
    ...indexUpdateMetrics(payload.last_index_update),
    defineMetric('kb_provider_calls_total', Object.entries(payload.provider_calls).map(([modelId, snapshot]) => ({
        name: 'kb_provider_calls_total',
        labels: { model_id: modelId },
        value: snapshot.count,
      }))),
    defineMetric('kb_provider_call_errors_total', Object.entries(payload.provider_calls).map(([modelId, snapshot]) => ({
        name: 'kb_provider_call_errors_total',
        labels: { model_id: modelId },
        value: snapshot.errors,
      }))),
    defineMetric('kb_provider_tokens_in_total', Object.entries(payload.provider_calls)
        .filter(([, snapshot]) => snapshot.tokens_in !== null)
        .map(([modelId, snapshot]) => ({
          name: 'kb_provider_tokens_in_total',
          labels: { model_id: modelId },
          value: snapshot.tokens_in ?? 0,
        }))),
    ...providerLatencyMetrics(payload),
    ...llmCallCounterMetrics(payload.llm_calls),
    ...searchLatencyCounterMetrics(payload.search_latency),
    ...searchDegradedCounterMetrics(payload.search_latency),
    ...kbSearchFailureCounterMetrics(kbSearchFailures),
    ...rerankCounterMetrics(payload.rerank),
    defineMetric('kb_query_cache_hits_total', [{ name: 'kb_query_cache_hits_total', value: payload.query_cache.hits }]),
    defineMetric('kb_query_cache_misses_total', [{ name: 'kb_query_cache_misses_total', value: payload.query_cache.misses }]),
    defineMetric('kb_query_cache_bypasses_total', [{ name: 'kb_query_cache_bypasses_total', value: payload.query_cache.bypasses }]),
    defineMetric('kb_query_cache_outcomes_total', queryCacheOutcomeSamples(payload.query_cache)),
    defineMetric('kb_query_cache_coalesced_total', [{ name: 'kb_query_cache_coalesced_total', value: payload.query_cache.coalesced ?? 0 }]),
    defineMetric('kb_query_cache_disk_size_bytes', [{ name: 'kb_query_cache_disk_size_bytes', value: payload.query_cache.disk_size_bytes }]),
    ...answerCacheMetrics(payload.answer_cache),
    defineMetric('kb_relevance_gate_queries_total', [{ name: 'kb_relevance_gate_queries_total', value: payload.relevance_gate.gated_queries }]),
    defineMetric('kb_relevance_gate_verdict_injected_total', [{
        name: 'kb_relevance_gate_verdict_injected_total',
        value: payload.relevance_gate.verdict_injected,
      }]),
    defineMetric('kb_relevance_gate_verdict_no_relevant_context_total', [{
        name: 'kb_relevance_gate_verdict_no_relevant_context_total',
        value: payload.relevance_gate.verdict_no_relevant_context,
      }]),
    defineMetric('kb_relevance_gate_verdict_empty_index_total', [{
        name: 'kb_relevance_gate_verdict_empty_index_total',
        value: payload.relevance_gate.verdict_empty_index,
      }]),
    defineMetric('kb_relevance_gate_judge_degraded_total', [{
        name: 'kb_relevance_gate_judge_degraded_total',
        value: payload.relevance_gate.judge_degraded_total,
      }]),
    ...providerCircuitMetrics(payload.provider_circuits),
    ...remoteTransportMetrics(payload),
  ];

  const lines: string[] = [];
  for (const metric of metrics) {
    if (metric.samples.length === 0) continue;
    const familyName = metricFamilyName(metric);
    lines.push(`# HELP ${familyName} ${metric.help}`);
    lines.push(`# TYPE ${familyName} ${metric.type}`);
    for (const sample of metric.samples) {
      lines.push(`${sample.name}${formatLabels(sample.labels)} ${formatNumber(sample.value)}`);
    }
  }
  lines.push(...searchLatencyHistogramLines(payload.search_latency));
  lines.push(...llmCallLatencyHistogramLines(payload.llm_calls));
  lines.push(...rerankLatencyHistogramLines(payload.rerank));
  lines.push(...writeLockHistogramLines(payload.write_locks));
  lines.push(...remoteTransportHistogramLines(payload.remote_transport));
  lines.push('# EOF');
  return `${lines.join('\n')}\n`;
}

function metricFamilyName(metric: MetricDefinition): string {
  return openMetricsFamilyName(metric.name);
}

function providerLatencyMetrics(payload: KbStatsPayload): MetricDefinition[] {
  const quantiles = [
    ['p50', 'p50'] as const,
    ['p95', 'p95'] as const,
    ['p99', 'p99'] as const,
  ];
  return quantiles.map(([suffix, field]) => defineMetric(`kb_provider_call_latency_${suffix}_ms`, Object.entries(payload.provider_calls).map(([modelId, snapshot]) => ({
      name: `kb_provider_call_latency_${suffix}_ms`,
      labels: { model_id: modelId },
      value: snapshot.latency_ms[field],
    }))));
}

const INDEX_UPDATE_STATUS_VALUES = {
  success: true,
  partial: true,
  failed: true,
  never_run: true,
} satisfies Record<KbStatsPayload['last_index_update']['status'], true>;
const INDEX_UPDATE_STATUSES = Object.keys(INDEX_UPDATE_STATUS_VALUES) as Array<
  KbStatsPayload['last_index_update']['status']
>;

function indexUpdateMetrics(
  summary: KbStatsPayload['last_index_update'],
): MetricDefinition[] {
  const finishedAtMs = summary.finished_at === null ? Number.NaN : Date.parse(summary.finished_at);
  const timestampSeconds = Number.isFinite(finishedAtMs)
    ? Math.max(0, finishedAtMs / 1000)
    : 0;
  const durationSeconds = summary.duration_ms === null
    ? 0
    : Math.max(0, summary.duration_ms / 1000);

  return [
    defineMetric('kb_index_last_update_timestamp_seconds', [{
      name: 'kb_index_last_update_timestamp_seconds',
      value: timestampSeconds,
    }]),
    defineMetric('kb_index_update_status', INDEX_UPDATE_STATUSES.map((status) => ({
      name: 'kb_index_update_status',
      labels: { status },
      value: summary.status === status ? 1 : 0,
    }))),
    defineMetric('kb_index_update_failures', [{
      name: 'kb_index_update_failures',
      value: Math.max(0, summary.failure_count),
    }]),
    defineMetric('kb_index_update_duration_seconds', [{
      name: 'kb_index_update_duration_seconds',
      value: durationSeconds,
    }]),
  ];
}

function llmCallCounterMetrics(snapshot: LlmCallMetricsSnapshot | undefined): MetricDefinition[] {
  const callSamples: MetricSample[] = [];
  const errorSamples: MetricSample[] = [];
  const tokenSamples: MetricSample[] = [];
  const attemptSamples: MetricSample[] = [];
  const retrySamples: MetricSample[] = [];
  const cacheOutcomeSamples: MetricSample[] = [];
  const answerImpactSamples: MetricSample[] = [];
  for (const [operation, row] of Object.entries(snapshot ?? {})) {
    if (!isLlmCallOperation(operation) || row === undefined) continue;
    const labels = { operation };
    callSamples.push({ name: 'kb_llm_calls_total', labels, value: row.count });
    errorSamples.push({ name: 'kb_llm_call_errors_total', labels, value: row.errors });
    const attempts = row.attempts ?? row.count;
    attemptSamples.push({ name: 'kb_llm_attempts_total', labels, value: attempts });
    retrySamples.push({
      name: 'kb_llm_retries_total',
      labels,
      value: row.retries ?? Math.max(0, attempts - row.count),
    });
    for (const [outcome, count] of Object.entries(row.cache_outcomes ?? {})) {
      if (!isLlmCacheOutcome(outcome) || count === undefined) continue;
      cacheOutcomeSamples.push({
        name: 'kb_llm_cache_outcomes_total',
        labels: { ...labels, outcome },
        value: count,
      });
    }
    for (const [impact, count] of Object.entries(row.answer_impact ?? {})) {
      if (!isLlmAnswerImpact(impact) || count === undefined) continue;
      answerImpactSamples.push({
        name: 'kb_llm_answer_impact_total',
        labels: { ...labels, impact },
        value: count,
      });
    }
    if (row.prompt_tokens !== null) {
      tokenSamples.push({
        name: 'kb_llm_tokens_total',
        labels: { ...labels, token_type: 'prompt' },
        value: row.prompt_tokens,
      });
    }
    if (row.completion_tokens !== null) {
      tokenSamples.push({
        name: 'kb_llm_tokens_total',
        labels: { ...labels, token_type: 'completion' },
        value: row.completion_tokens,
      });
    }
  }
  return [
    defineMetric('kb_llm_calls_total', callSamples),
    defineMetric('kb_llm_call_errors_total', errorSamples),
    defineMetric('kb_llm_tokens_total', tokenSamples),
    defineMetric('kb_llm_attempts_total', attemptSamples),
    defineMetric('kb_llm_retries_total', retrySamples),
    defineMetric('kb_llm_cache_outcomes_total', cacheOutcomeSamples),
    defineMetric('kb_llm_answer_impact_total', answerImpactSamples),
    ...llmAttributedCounterMetrics(snapshot),
  ];
}

function llmAttributedCounterMetrics(snapshot: LlmCallMetricsSnapshot | undefined): MetricDefinition[] {
  const callSamples: MetricSample[] = [];
  const errorSamples: MetricSample[] = [];
  const attemptSamples: MetricSample[] = [];
  const retrySamples: MetricSample[] = [];
  const tokenSamples: MetricSample[] = [];
  for (const [operation, row] of Object.entries(snapshot ?? {})) {
    if (!isLlmCallOperation(operation) || row === undefined) continue;
    for (const attribution of row.attribution ?? []) {
      const labels = attributedLabels(operation, attribution);
      callSamples.push({ name: 'kb_llm_attributed_calls_total', labels, value: attribution.count });
      errorSamples.push({ name: 'kb_llm_attributed_call_errors_total', labels, value: attribution.errors });
      attemptSamples.push({ name: 'kb_llm_attributed_attempts_total', labels, value: attribution.attempts });
      retrySamples.push({ name: 'kb_llm_attributed_retries_total', labels, value: attribution.retries });
      if (attribution.prompt_tokens !== null) {
        tokenSamples.push({
          name: 'kb_llm_attributed_tokens_total',
          labels: { ...labels, token_type: 'prompt' },
          value: attribution.prompt_tokens,
        });
      }
      if (attribution.completion_tokens !== null) {
        tokenSamples.push({
          name: 'kb_llm_attributed_tokens_total',
          labels: { ...labels, token_type: 'completion' },
          value: attribution.completion_tokens,
        });
      }
    }
  }
  return [
    defineMetric('kb_llm_attributed_calls_total', callSamples),
    defineMetric('kb_llm_attributed_call_errors_total', errorSamples),
    defineMetric('kb_llm_attributed_attempts_total', attemptSamples),
    defineMetric('kb_llm_attributed_retries_total', retrySamples),
    defineMetric('kb_llm_attributed_tokens_total', tokenSamples),
  ];
}

function llmCallLatencyHistogramLines(snapshot: LlmCallMetricsSnapshot | undefined): string[] {
  const rows: HistogramRow[] = [];
  const attributedRows: HistogramRow[] = [];
  for (const [operation, row] of Object.entries(snapshot ?? {})) {
    if (!isLlmCallOperation(operation) || row === undefined) continue;
    rows.push({ labels: { operation }, histogram: row.latency_ms });
    for (const attribution of row.attribution ?? []) {
      attributedRows.push({ labels: attributedLabels(operation, attribution), histogram: attribution.latency_ms });
    }
  }
  return [
    ...renderHistogramFamily({ name: 'kb_llm_call_latency_ms', rows }),
    ...renderHistogramFamily({ name: 'kb_llm_attributed_call_latency_ms', rows: attributedRows }),
  ];
}

function attributedLabels(
  operation: string,
  attribution: LlmCallAttributionSnapshot,
): Record<string, string> {
  const provider = LLM_PROVIDERS.includes(attribution.provider) ? attribution.provider : 'unknown';
  const model = LLM_MODELS.includes(attribution.model) ? attribution.model : 'unknown';
  return { operation, provider, model };
}

function queryCacheOutcomeSamples(payload: KbStatsPayload['query_cache']): MetricSample[] {
  const outcomes = payload.outcomes ?? {
    hit: payload.hits,
    miss: payload.misses,
    not_applicable: payload.bypasses,
  };
  return Object.entries(outcomes).map(([outcome, value]) => ({
    name: 'kb_query_cache_outcomes_total',
    labels: { outcome },
    value: value ?? 0,
  }));
}

function answerCacheMetrics(stats: KbStatsPayload['answer_cache']): MetricDefinition[] {
  if (stats === undefined) return [];
  return [
    defineMetric('kb_answer_cache_hits_total', [{ name: 'kb_answer_cache_hits_total', value: stats.hits }]),
    defineMetric('kb_answer_cache_misses_total', [{ name: 'kb_answer_cache_misses_total', value: stats.misses }]),
    defineMetric('kb_answer_cache_outcomes_total', Object.entries(stats.outcomes).map(([outcome, value]) => ({
      name: 'kb_answer_cache_outcomes_total',
      labels: { outcome },
      value,
    }))),
    defineMetric('kb_answer_cache_disk_size_bytes', [{ name: 'kb_answer_cache_disk_size_bytes', value: stats.disk_size_bytes }]),
  ];
}

const PROVIDER_CIRCUIT_STATE_VALUE: Record<ProviderCircuitState, number> = {
  closed: 0,
  'half-open': 1,
  open: 2,
};

/**
 * Issue #747 — render the provider circuit-breaker snapshot as a bounded
 * `{kind, provider}` gauge plus an open-transition counter. Several breaker
 * keys can share a provider/kind (e.g. two embedding models on the same
 * provider); the state gauge reports the worst (highest-value) state and
 * the counter sums the open transitions, so the label set stays bounded
 * and the emitted signal is "how bad is this provider right now / how
 * often has it tripped". Returns no samples for an empty snapshot, so the
 * families are omitted on a process that has not exercised any breaker.
 */
function providerCircuitMetrics(
  snapshots: ProviderCircuitSnapshot[] | undefined,
): MetricDefinition[] {
  const stateByLabel = new Map<string, { labels: Record<string, string>; value: number }>();
  const openByLabel = new Map<string, { labels: Record<string, string>; value: number }>();
  for (const snapshot of snapshots ?? []) {
    const { kind, provider } = parseProviderCircuitKey(snapshot.key);
    const labelKey = `${kind}\u0000${provider}`;
    const labels = { kind, provider };

    const stateValue = PROVIDER_CIRCUIT_STATE_VALUE[snapshot.state];
    const existingState = stateByLabel.get(labelKey);
    if (existingState === undefined || stateValue > existingState.value) {
      stateByLabel.set(labelKey, { labels, value: stateValue });
    }

    const existingOpen = openByLabel.get(labelKey);
    openByLabel.set(labelKey, {
      labels,
      value: (existingOpen?.value ?? 0) + snapshot.opened_total,
    });
  }

  return [
    defineMetric(
      'kb_provider_circuit_state',
      [...stateByLabel.values()].map(({ labels, value }) => ({
        name: 'kb_provider_circuit_state',
        labels,
        value,
      })),
    ),
    defineMetric(
      'kb_provider_circuit_open_total',
      [...openByLabel.values()].map(({ labels, value }) => ({
        name: 'kb_provider_circuit_open_total',
        labels,
        value,
      })),
    ),
  ];
}

function remoteTransportMetrics(payload: KbStatsPayload): MetricDefinition[] {
  const stats = payload.remote_transport;
  if (stats === undefined) return [];
  return [
    defineMetric('kb_remote_transport_requests_total', [{ name: 'kb_remote_transport_requests_total', value: stats.requests_total }]),
    defineMetric('kb_remote_transport_sessions_opened_total', [{
        name: 'kb_remote_transport_sessions_opened_total',
        value: stats.sessions_opened,
      }]),
    defineMetric('kb_remote_transport_sessions_closed_total', [{
        name: 'kb_remote_transport_sessions_closed_total',
        value: stats.sessions_closed,
      }]),
    defineMetric('kb_remote_transport_current_sessions', [{
        name: 'kb_remote_transport_current_sessions',
        value: stats.current_sessions,
      }]),
    defineMetric('kb_remote_transport_in_flight_requests', [{
        name: 'kb_remote_transport_in_flight_requests',
        value: stats.in_flight_requests,
      }]),
    defineMetric('kb_remote_transport_auth_failures_total', [{
        name: 'kb_remote_transport_auth_failures_total',
        value: stats.auth_failures,
      }]),
    defineMetric('kb_remote_transport_origin_denials_total', [{
        name: 'kb_remote_transport_origin_denials_total',
        value: stats.origin_denials,
      }]),
    ...Object.entries(stats.response_status_buckets).map(([bucket, count]) => defineMetric(`kb_remote_transport_responses_${bucket}_total`, [{
        name: `kb_remote_transport_responses_${bucket}_total`,
        value: count,
      }])),
  ];
}

function searchLatencyCounterMetrics(snapshot: SearchLatencyMetricsSnapshot): MetricDefinition[] {
  const samples: MetricSample[] = [];
  for (const [mode, byStatus] of Object.entries(snapshot.requests)) {
    for (const [status, histogram] of Object.entries(byStatus)) {
      if (histogram === undefined) continue;
      samples.push({
        name: 'kb_search_requests_total',
        labels: { mode, status },
        value: histogram.count,
      });
    }
  }
  return [defineMetric('kb_search_requests_total', samples)];
}

function searchDegradedCounterMetrics(snapshot: SearchLatencyMetricsSnapshot): MetricDefinition[] {
  const samples: MetricSample[] = [];
  for (const [mode, byReason] of Object.entries(snapshot.degraded)) {
    for (const [reason, count] of Object.entries(byReason ?? {})) {
      samples.push({
        name: 'kb_search_degraded_total',
        labels: { mode, reason },
        value: count,
      });
    }
  }
  return [defineMetric('kb_search_degraded_total', samples)];
}

function kbSearchFailureCounterMetrics(snapshot: KbSearchFailureSnapshot): MetricDefinition[] {
  const samples: MetricSample[] = Object.entries(snapshot.by_kb).map(([kb, count]) => ({
    name: 'kb_search_kb_failures_total',
    labels: { kb },
    value: count,
  }));
  return [defineMetric('kb_search_kb_failures_total', samples)];
}

function rerankCounterMetrics(snapshot: RerankMetricsSnapshot | undefined): MetricDefinition[] {
  if (snapshot === undefined) return [];
  const skippedSamples: MetricSample[] = [];
  for (const [reason, count] of Object.entries(snapshot.skipped)) {
    skippedSamples.push({
      name: 'kb_rerank_skipped_total',
      labels: { reason },
      value: count ?? 0,
    });
  }

  const candidateSamples: MetricSample[] = [];
  for (const [source, count] of Object.entries(snapshot.candidates)) {
    candidateSamples.push({
      name: 'kb_rerank_candidates_total',
      labels: { source },
      value: count ?? 0,
    });
  }

  return [
    defineMetric('kb_rerank_invocations_total', [{ name: 'kb_rerank_invocations_total', value: snapshot.invocations }]),
    defineMetric('kb_rerank_degraded_total', [{ name: 'kb_rerank_degraded_total', value: snapshot.degraded }]),
    defineMetric('kb_rerank_skipped_total', skippedSamples),
    defineMetric('kb_rerank_candidates_total', candidateSamples),
  ];
}

function searchLatencyHistogramLines(snapshot: SearchLatencyMetricsSnapshot): string[] {
  const lines: string[] = [];
  lines.push(...renderHistogramFamily({
    name: 'kb_search_request_duration_ms',
    rows: requestHistogramRows(snapshot),
  }));
  lines.push(...renderHistogramFamily({
    name: 'kb_search_stage_duration_ms',
    rows: stageHistogramRows(snapshot),
  }));
  return lines;
}

function rerankLatencyHistogramLines(snapshot: RerankMetricsSnapshot | undefined): string[] {
  if (snapshot === undefined) return [];
  const rows: HistogramRow[] = [];
  for (const [source, histogram] of Object.entries(snapshot.latency)) {
    if (histogram === undefined) continue;
    rows.push({ labels: { source }, histogram });
  }
  return renderHistogramFamily({
    name: 'kb_rerank_latency_ms',
    rows,
  });
}

function writeLockHistogramLines(snapshot: WriteLockMetricsSnapshot): string[] {
  return [
    ...renderHistogramFamily({
      name: 'kb_write_lock_wait_duration_ms',
      rows: writeLockHistogramRows(snapshot.wait),
    }),
    ...renderHistogramFamily({
      name: 'kb_write_lock_hold_duration_ms',
      rows: writeLockHistogramRows(snapshot.hold),
    }),
  ];
}

function writeLockHistogramRows(
  snapshots: WriteLockMetricsSnapshot['wait'],
): HistogramRow[] {
  const rows: HistogramRow[] = [];
  for (const [resourceKind, histogram] of Object.entries(snapshots)) {
    if (histogram === undefined) continue;
    rows.push({ labels: { resource_kind: resourceKind }, histogram });
  }
  return rows;
}

function remoteTransportHistogramLines(
  stats: KbStatsPayload['remote_transport'],
): string[] {
  const durations = stats?.request_duration_ms;
  if (durations === undefined) return [];
  const rows: HistogramRow[] = [];
  for (const [status, histogram] of Object.entries(durations)) {
    if (histogram === undefined) continue;
    rows.push({ labels: { status }, histogram });
  }
  return renderHistogramFamily({
    name: 'kb_remote_transport_request_duration_ms',
    rows,
  });
}

function requestHistogramRows(snapshot: SearchLatencyMetricsSnapshot): HistogramRow[] {
  const rows: HistogramRow[] = [];
  for (const [mode, byStatus] of Object.entries(snapshot.requests)) {
    for (const [status, histogram] of Object.entries(byStatus)) {
      if (histogram === undefined) continue;
      rows.push({
        labels: {
          mode: mode as SearchLatencyMode,
          status: status as SearchLatencyStatus,
        },
        histogram,
      });
    }
  }
  return rows;
}

function stageHistogramRows(snapshot: SearchLatencyMetricsSnapshot): HistogramRow[] {
  const rows: HistogramRow[] = [];
  for (const [mode, byStage] of Object.entries(snapshot.stages)) {
    for (const [stage, byStatus] of Object.entries(byStage)) {
      if (byStatus === undefined) continue;
      for (const [status, histogram] of Object.entries(byStatus)) {
        if (histogram === undefined) continue;
        rows.push({
          labels: {
            mode,
            stage,
            status,
          },
          histogram,
        });
      }
    }
  }
  return rows;
}

interface HistogramRow {
  labels: Record<string, string>;
  histogram: LatencyHistogramSnapshot;
}

function renderHistogramFamily(input: {
  name: string;
  rows: HistogramRow[];
}): string[] {
  if (input.rows.length === 0) return [];
  const reference = openMetricsReference(input.name);
  if (reference.type !== 'histogram') throw new Error(`Metric ${input.name} is not a histogram reference`);
  const lines: string[] = [
    `# HELP ${input.name} ${reference.help}`,
    `# TYPE ${input.name} histogram`,
  ];
  for (const row of input.rows) {
    let cumulative = 0;
    for (let index = 0; index < LATENCY_BUCKET_BOUNDS_MS.length; index += 1) {
      cumulative += row.histogram.buckets[index] ?? 0;
      lines.push(
        `${input.name}_bucket${formatLabels({ ...row.labels, le: String(LATENCY_BUCKET_BOUNDS_MS[index]) })} ${formatNumber(cumulative)}`,
      );
    }
    lines.push(
      `${input.name}_bucket${formatLabels({ ...row.labels, le: '+Inf' })} ${formatNumber(row.histogram.count)}`,
    );
    lines.push(`${input.name}_sum${formatLabels(row.labels)} ${formatNumber(row.histogram.sum_ms)}`);
    lines.push(`${input.name}_count${formatLabels(row.labels)} ${formatNumber(row.histogram.count)}`);
  }
  return lines;
}

function formatLabels(labels: Record<string, string> | undefined): string {
  if (labels === undefined || Object.keys(labels).length === 0) return '';
  const body = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(',');
  return `{${body}}`;
}

function escapeLabelValue(value: string): string {
  // Prometheus / OpenMetrics text exposition only defines `\\`, `\n`, and `\"`
  // escapes (`\r` is invalid and rejected by parsers). Normalize CR/CRLF to
  // LF first so no raw carriage return or invalid escape sequence is emitted.
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function formatNumber(value: number): string {
  if (Number.isNaN(value)) return '0';
  if (value === Infinity) return '+Inf';
  if (value === -Infinity) return '-Inf';
  return String(value);
}
