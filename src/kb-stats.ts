// kb-stats.ts — read-only observability surface for the kb_stats MCP tool
// (#54) and a future `kb stats` CLI (#157).
//
// Pure data computation: takes a `FaissIndexManager` and the on-disk KB
// layout, returns a structured payload. Knows nothing about MCP wire
// shape — the caller wraps the result. The MCP handler in
// `KnowledgeBaseServer.handleKbStats` and a future CLI subcommand both
// consume `computeKbStats`.

import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  aggregateContextualSidecarStats,
  GENERATOR_VERSION as CONTEXTUAL_PREFACE_GENERATOR,
} from './contextual-preface.js';
import {
  isContextualRetrievalEnabled,
  type ContextualErrorCode,
} from './config/contextual-preface.js';
import { FaissIndexManager, type IndexUpdateSummary } from './FaissIndexManager.js';
import {
  FAISS_INDEX_PATH,
  KNOWLEDGE_BASES_ROOT_DIR,
} from './config/paths.js';
import {
  INGEST_EXCLUDE_PATHS,
  INGEST_EXTRA_EXTENSIONS,
} from './config/ingest.js';
import { mapBounded, resolveFsConcurrency } from './bounded-concurrency.js';
import { KBError } from './errors.js';
import {
  aggregateEnumerationDiagnostics,
  enumerateIngestableKbFiles,
  listKnowledgeBases,
  type KbFilesystemEnumerationDiagnostics,
} from './kb-fs.js';
import { logger } from './logger.js';
import {
  llmCallMetrics,
  providerCallMetrics,
  quantileFromBuckets,
  rerankMetrics,
  writeLockMetrics,
  type ProviderCallMetrics,
  type ProviderCallSnapshot,
  type LlmCallMetrics,
  type LlmCallMetricsSnapshot,
  type RerankMetrics,
  type RerankMetricsSnapshot,
  type WriteLockMetrics,
  type WriteLockMetricsSnapshot,
} from './metrics-recording.js';
import {
  searchLatencyMetrics,
  type SearchLatencyMetrics,
  type SearchLatencyMetricsSnapshot,
} from './search-latency-metrics.js';
import { countIngestQuarantine } from './ingest-quarantine.js';
import {
  providerBreakerRegistry,
  type ProviderBreakerRegistry,
  type ProviderCircuitSnapshot,
} from './provider-breaker.js';
import { queryEmbeddingCache, type QueryCacheStats } from './query-cache.js';
import { defaultAnswerCache, type AnswerCache, type AnswerCacheStats } from './ask-answer-cache.js';
import {
  relevanceGateMetrics,
  type RelevanceGateMetricsSnapshot,
} from './relevance-gate-metrics.js';
import type { TransportRuntimeStatsSnapshot } from './transport-runtime-stats.js';
import {
  resolveFlatSearchP95AdvisoryMs,
  type SearchIndexType,
} from './config/indexing.js';

export interface KbStatsRow {
  file_count: number;
  chunk_count: number;
  total_bytes_indexed: number;
  last_updated_at: string | null;
  /**
   * RFC 017 — contextual-retrieval observability. Present (with
   * `enabled: false`) when KB_CONTEXTUAL_RETRIEVAL is off; populated with
   * coverage counts when it's on. Additive on the wire: clients that
   * predate RFC 017 ignore the field; clients that know about it can
   * report coverage_pct, null_preface_chunks, and the reindex state.
   */
  contextual_preface?: KbStatsContextualPrefaceBlock;
}

export interface KbStatsContextualPrefaceBlock {
  enabled: boolean;
  reindex_state: 'never' | 'in_progress' | 'completed' | 'partial' | 'failed' | 'stale';
  last_completed_at: string | null;
  covered_chunks: number;
  null_preface_chunks: number;
  coverage_pct: number;
  indexed_covered_chunks: number;
  indexed_coverage_pct: number;
  cache_bytes: number;
  model: string | null;
  generator: string | null;
  /**
   * #409 — failure diagnostics that break `null_preface_chunks` down so an
   * operator can act on it instead of guessing. `retry_pending` counts the
   * failed chunks whose `next_retry_after` has not elapsed — the next
   * reindex skips them, keeping the chunk embedded verbatim. `by_error_code`
   * keys are `ContextualErrorCode` values (`llm_unreachable`, `llm_malformed`,
   * `llm_refusal`, `llm_truncated`, `llm_throttled`, `truncated_doc`). Additive on the wire.
   */
  failures: KbStatsContextualFailureBlock;
}

export interface KbStatsContextualFailureBlock {
  retry_pending: number;
  by_error_code: Partial<Record<ContextualErrorCode, number>>;
}

export interface KbStatsPayload {
  knowledge_bases: Record<string, KbStatsRow>;
  quarantined: Record<string, number>;
  filesystem: {
    enumeration_failures: KbFilesystemEnumerationDiagnostics;
  };
  embedding: {
    provider: string;
    model: string;
    dim: number | null;
    index_type?: SearchIndexType;
    index_factory?: string;
  };
  index_path: string;
  dense_search_latency?: KbStatsDenseSearchLatencySummary;
  last_index_update: IndexUpdateSummary;
  server: { version: string; commit?: string; uptime_ms: number };
  /**
   * Issue #210 — per-`model_id` runtime histograms for the active
   * embedding provider's `embedQuery` / `embedDocuments` calls. Empty
   * `{}` until the active provider has served at least one call;
   * additive on the wire, so older clients that do not know about
   * `provider_calls` keep working.
   */
  provider_calls: Record<string, ProviderCallSnapshot>;
  /**
   * Issue #831 — process-lifetime chat-completion counters and latency
   * histograms keyed only by the bounded ask/gate/preface operation enum.
   * Optional for consumers that construct older payload fixtures by hand;
   * `computeKbStats` always emits the field.
   */
  llm_calls?: LlmCallMetricsSnapshot;
  /** Issue #859 — process-lifetime answer-cache counters and coarse outcomes. */
  answer_cache?: AnswerCacheStats;
  /**
   * Issue #597 — process-lifetime latency histograms for daemon-served
   * search requests and their bounded per-stage timings. Empty until this
   * serving process handles a search request.
   */
  search_latency: SearchLatencyMetricsSnapshot;
  query_cache: QueryCacheStats;
  relevance_gate: RelevanceGateMetricsSnapshot;
  /** Issue #689 — process-lifetime reranker-stage counters and latency histograms. */
  rerank?: RerankMetricsSnapshot;
  /**
   * Issue #747 — per-key snapshot of the shared provider circuit breaker
   * (embedding + LLM paths). Empty `[]` until a breaker has admitted at
   * least one call in this process, so a one-shot `kb stats` on a
   * freshly-spawned process typically sees nothing — the signal is most
   * meaningful from the long-lived `kb serve` daemon. Additive on the
   * wire; older clients ignore it.
   */
  provider_circuits?: ProviderCircuitSnapshot[];
  /**
   * Issue #714 — process-lifetime write-lock wait and hold histograms by
   * coarse resource kind. No filesystem paths or model ids are used as labels.
   */
  write_locks: WriteLockMetricsSnapshot;
  /**
   * Issue #430 — live counters for the optional HTTP/SSE MCP transport.
   * Omitted for stdio-only processes and for local `kb stats` invocations
   * that are not serving a remote transport.
   */
  remote_transport?: TransportRuntimeStatsSnapshot;
}

export interface KbStatsDenseSearchLatencySummary {
  mode: 'dense';
  stage: 'faiss_search';
  status: 'success';
  active_index: {
    type: SearchIndexType;
    factory: string;
  };
  sample_count: number;
  p50_ms: number;
  p95_ms: number;
  threshold_ms: number;
  since_started_at: string;
  advisory: KbStatsDenseSearchLatencyAdvisory | null;
}

export interface KbStatsDenseSearchLatencyAdvisory {
  code: 'FLAT_SCAN_P95_ABOVE_THRESHOLD';
  message: string;
  docs: string[];
}

export interface ComputeKbStatsOptions {
  /** Restrict to a single KB. Throws `KBError('KB_NOT_FOUND')` if unregistered. */
  knowledgeBaseName?: string;
  /** Server version string surfaced under `server.version`. */
  serverVersion: string;
  /** Build or source commit surfaced under `server.commit`. */
  serverCommit?: string;
  /** `Date.now()` baseline used to derive `server.uptime_ms`. */
  startedAt: number;
  /**
   * Issue #210 — test seam for the provider-call telemetry registry.
   * Production callers leave this undefined so the process-wide
   * singleton is read.
   */
  metrics?: ProviderCallMetrics;
  /** Issue #831 — test seam for chat-completion telemetry. */
  llmMetrics?: LlmCallMetrics;
  /** Issue #859 — test seam for answer-cache telemetry. */
  answerCache?: AnswerCache;
  /** Issue #597 — test seam for daemon-served search latency telemetry. */
  searchMetrics?: SearchLatencyMetrics;
  /** Issue #689 — test seam for reranker-stage telemetry. */
  rerankMetrics?: RerankMetrics;
  /** Issue #747 — test seam for the shared provider circuit breaker registry. */
  breaker?: ProviderBreakerRegistry;
  /** Issue #714 — test seam for write-lock wait/hold telemetry. */
  writeLockMetrics?: WriteLockMetrics;
  /** Process-local HTTP/SSE counters, supplied by KnowledgeBaseServer when active. */
  remoteTransportStats?: TransportRuntimeStatsSnapshot;
  /**
   * Issue #878 — seam for the corpus-size enumeration (per-KB file counts +
   * `total_bytes_indexed`). Walking every ingestable file and `fs.stat`-ing it
   * dominates the cost of a stats call, so `kb serve` injects a cached loader
   * (see `CorpusSizeCache`) to avoid ~10k stat syscalls per `/metrics` scrape.
   * Left undefined, the uncached {@link computeCorpusSizes} runs per call.
   */
  computeCorpusSizes?: ComputeCorpusSizes;
}

/** Per-KB corpus-size counts derived purely from the on-disk source tree. */
export interface CorpusSizeRow {
  file_count: number;
  total_bytes_indexed: number;
}

/**
 * Result of the corpus-size enumeration: per-KB file/byte counts plus the
 * walk's enumeration diagnostics. Everything here depends only on the KB
 * source files (not the loaded index), so it is safe to cache behind an
 * index-mutation signature.
 */
export interface CorpusEnumerationResult {
  sizes: Record<string, CorpusSizeRow>;
  enumerationFailures: KbFilesystemEnumerationDiagnostics;
}

export type ComputeCorpusSizes = (
  kbNames: readonly string[],
) => Promise<CorpusEnumerationResult>;

/**
 * Issue #878 — walk each KB's ingestable files and sum their byte sizes.
 * Applies the SAME ingest filter the indexer uses so `file_count` and
 * `total_bytes_indexed` reflect what would actually be embedded — not the raw
 * file walk (which still includes excluded extensions and excluded subtrees).
 *
 * This is the expensive part of `computeKbStats` (a full recursive walk plus
 * one `fs.stat` per file). It reads only the source tree, so callers that scrape
 * repeatedly (e.g. `kb serve` `/metrics`) can cache the result.
 */
export async function computeCorpusSizes(
  kbNames: readonly string[],
): Promise<CorpusEnumerationResult> {
  const enumerations = await enumerateIngestableKbFiles(
    KNOWLEDGE_BASES_ROOT_DIR,
    kbNames,
    {
      extraExtensions: INGEST_EXTRA_EXTENSIONS,
      excludePaths: INGEST_EXCLUDE_PATHS,
    },
  );
  const enumerationFailures = aggregateEnumerationDiagnostics(enumerations);
  const fsConcurrency = resolveFsConcurrency();
  const sizes: Record<string, CorpusSizeRow> = {};
  for (const { kbName, filePaths } of enumerations) {
    const byteCounts = await mapBounded(filePaths, fsConcurrency, async (filePath) => {
      try {
        const st = await fsp.stat(filePath);
        return st.size;
      } catch (err) {
        // Best-effort: a TOCTOU between the walker and stat (e.g. concurrent
        // edit) shouldn't fail the whole stats call.
        logger.debug(`kb_stats: could not stat ${filePath}: ${(err as Error).message}`);
        return 0;
      }
    });
    sizes[kbName] = {
      file_count: filePaths.length,
      total_bytes_indexed: byteCounts.reduce((sum, value) => sum + value, 0),
    };
  }
  return { sizes, enumerationFailures };
}

/**
 * Issue #878 — memoizes {@link computeCorpusSizes} behind a caller-supplied
 * signature so a warm `kb serve` daemon does not re-walk + re-`stat` the whole
 * corpus on every `/metrics` scrape. The signature is the daemon's dense-index
 * metadata (path/mtime/size): a reindex changes the index file, which changes
 * the signature and forces a recompute, satisfying "refresh on reindex". A
 * stale byte total between reindexes is acceptable. The KB set is folded into
 * the key so a `--kb`-scoped call never returns another scope's counts.
 */
export class CorpusSizeCache {
  private entry: { key: string; result: CorpusEnumerationResult } | null = null;

  async load(
    kbNames: readonly string[],
    signature: string,
    compute: ComputeCorpusSizes = computeCorpusSizes,
  ): Promise<CorpusEnumerationResult> {
    // JSON encodes the array boundaries unambiguously, so a KB named
    // "a b" can never collide with the set ["a", "b"].
    const key = JSON.stringify([signature, [...kbNames]]);
    const cached = this.entry;
    if (cached !== null && cached.key === key) return cached.result;
    const result = await compute(kbNames);
    this.entry = { key, result };
    return result;
  }
}

/**
 * Issue #54 + #157 — compute the kb_stats payload from a manager + the
 * registered KB list on disk. Returns plain data; the MCP handler wraps
 * it as `CallToolResult` and a future `kb stats` CLI prints it directly.
 *
 * Counts reflect whatever is on disk + in the loaded FAISS docstore RIGHT
 * NOW. Read-only — does not acquire the write lock and does not trigger
 * an `updateIndex`.
 *
 * Throws `KBError('KB_NOT_FOUND')` when `options.knowledgeBaseName` is
 * set but the KB is not registered under `KNOWLEDGE_BASES_ROOT_DIR`.
 */
export async function computeKbStats(
  manager: FaissIndexManager,
  options: ComputeKbStatsOptions,
): Promise<KbStatsPayload> {
  const allKbs = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  let kbsToReport: string[];
  if (options.knowledgeBaseName !== undefined) {
    if (!allKbs.includes(options.knowledgeBaseName)) {
      throw new KBError(
        'KB_NOT_FOUND',
        `Knowledge base "${options.knowledgeBaseName}" not found under ${KNOWLEDGE_BASES_ROOT_DIR}.`,
      );
    }
    kbsToReport = [options.knowledgeBaseName];
  } else {
    kbsToReport = allKbs;
  }

  const indexStats = manager.getStats();

  // Corpus-size enumeration (per-KB file_count + total_bytes_indexed) — the
  // expensive full walk + per-file stat. Injectable so `kb serve` can serve it
  // from a cache (issue #878); left undefined it runs uncached per call.
  const computeCorpusSizesImpl = options.computeCorpusSizes ?? computeCorpusSizes;
  const { sizes: corpusSizes, enumerationFailures } = await computeCorpusSizesImpl(kbsToReport);

  const knowledge_bases: Record<string, KbStatsRow> = {};
  const quarantined: Record<string, number> = {};
  for (const kbName of kbsToReport) {
    const kbPath = path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName);
    const size = corpusSizes[kbName] ?? { file_count: 0, total_bytes_indexed: 0 };
    // last_updated_at, chunk_count, and quarantine reflect live index/disk
    // state, so they stay uncached even when corpus sizes are served warm.
    const lastUpdatedAt = await maxMtimeIso(path.join(kbPath, '.index'));
    const chunkCount = indexStats.chunkCountsByKb[kbName] ?? 0;
    const indexedCovered = indexStats.contextualChunkCountsByKb?.[kbName] ?? 0;
    const contextualPreface = await computeContextualPrefaceBlock(kbName, chunkCount, indexedCovered);
    knowledge_bases[kbName] = {
      file_count: size.file_count,
      chunk_count: chunkCount,
      total_bytes_indexed: size.total_bytes_indexed,
      last_updated_at: lastUpdatedAt,
      contextual_preface: contextualPreface,
    };
    quarantined[kbName] = await countIngestQuarantine(kbPath);
  }

  const metricsSource = options.metrics ?? providerCallMetrics;
  const llmMetricsSource = options.llmMetrics ?? llmCallMetrics;
  const answerCacheSource = options.answerCache ?? defaultAnswerCache;
  const searchMetricsSource = options.searchMetrics ?? searchLatencyMetrics;
  const rerankMetricsSource = options.rerankMetrics ?? rerankMetrics;
  const writeLockMetricsSource = options.writeLockMetrics ?? writeLockMetrics;
  const searchMetricsSnapshot = searchMetricsSource.snapshot();
  const activeIndexType = indexStats.indexType ?? 'flat';
  const activeIndexFactory = indexFactoryForType(activeIndexType);
  const denseSearchLatency = summarizeDenseSearchLatency(
    searchMetricsSnapshot,
    activeIndexType,
    resolveFlatSearchP95AdvisoryMs(),
  );
  const managerSummary = manager.getLastIndexUpdateSummary();
  const readPersistedSummary = FaissIndexManager.readPersistedIndexUpdateSummary;
  const lastIndexUpdate = managerSummary.status === 'never_run'
    ? (
        typeof readPersistedSummary === 'function'
          ? await readPersistedSummary(manager.modelId)
          : null
      ) ?? managerSummary
    : managerSummary;
  return {
    knowledge_bases,
    quarantined,
    filesystem: {
      enumeration_failures: enumerationFailures,
    },
    embedding: {
      provider: manager.embeddingProvider,
      model: manager.modelName,
      dim: indexStats.dim,
      index_type: activeIndexType,
      index_factory: activeIndexFactory,
    },
    index_path: FAISS_INDEX_PATH,
    ...(denseSearchLatency === null ? {} : { dense_search_latency: denseSearchLatency }),
    last_index_update: lastIndexUpdate,
    server: {
      version: options.serverVersion,
      commit: options.serverCommit ?? 'unknown',
      uptime_ms: Date.now() - options.startedAt,
    },
    provider_calls: metricsSource.snapshot(),
    llm_calls: llmMetricsSource.snapshot(),
    answer_cache: await answerCacheSource.stats(),
    search_latency: searchMetricsSnapshot,
    query_cache: await queryEmbeddingCache.stats(),
    relevance_gate: relevanceGateMetrics.snapshot(),
    rerank: rerankMetricsSource.snapshot(),
    write_locks: writeLockMetricsSource.snapshot(),
    provider_circuits: (options.breaker ?? providerBreakerRegistry).snapshot(),
    ...(options.remoteTransportStats !== undefined
      ? { remote_transport: options.remoteTransportStats }
      : {}),
  };
}

export function indexFactoryForType(indexType: SearchIndexType): string {
  if (indexType === 'hnsw') return 'HNSW';
  return indexType === 'sq8' ? 'SQ8' : 'Flat';
}

export function summarizeDenseSearchLatency(
  snapshot: SearchLatencyMetricsSnapshot,
  indexType: SearchIndexType,
  thresholdMs: number = resolveFlatSearchP95AdvisoryMs(),
): KbStatsDenseSearchLatencySummary | null {
  const histogram = snapshot.stages.dense?.faiss_search?.success;
  if (histogram === undefined || histogram.count === 0) return null;
  const p50 = roundLatency(quantileFromBuckets(histogram.buckets, histogram.count, 0.5));
  const p95 = roundLatency(quantileFromBuckets(histogram.buckets, histogram.count, 0.95));
  const activeIndexFactory = indexFactoryForType(indexType);
  return {
    mode: 'dense',
    stage: 'faiss_search',
    status: 'success',
    active_index: {
      type: indexType,
      factory: activeIndexFactory,
    },
    sample_count: histogram.count,
    p50_ms: p50,
    p95_ms: p95,
    threshold_ms: thresholdMs,
    since_started_at: histogram.since_started_at,
    advisory: indexType === 'flat' && p95 > thresholdMs
      ? buildFlatSearchLatencyAdvisory(p95, thresholdMs)
      : null,
  };
}

function buildFlatSearchLatencyAdvisory(
  p95Ms: number,
  thresholdMs: number,
): KbStatsDenseSearchLatencyAdvisory {
  return {
    code: 'FLAT_SCAN_P95_ABOVE_THRESHOLD',
    message:
      `Dense flat-search p95 is ${p95Ms}ms, above the ${thresholdMs}ms advisory threshold. ` +
      'Approximate/ANN indexing is not auto-enabled and is not currently a supported switch; ' +
      'issue #596 is blocked until a viable tunable backend lands.',
    docs: [
      'docs/operations/index-quantization.md#hnsw--ann-status',
      'docs/architecture/adr/0011-hnsw-binding-evaluation.md',
      'https://github.com/jeanibarz/knowledge-base-mcp-server/issues/596',
    ],
  };
}

function roundLatency(latencyMs: number): number {
  return Math.round(latencyMs * 10) / 10;
}

/**
 * Issue #54 — recursively walk `dir` for the latest mtime of any file
 * under it. Used by `computeKbStats` to derive `last_updated_at` per KB
 * from sidecar hash files at `<kb>/.index/`: the most recent sidecar
 * mtime is the last time any file in this KB was (re)embedded by the
 * active model. Returns an ISO string with millisecond precision, or
 * null when the directory is missing (KB never indexed) or contains no
 * files.
 */
export async function maxMtimeIso(dir: string): Promise<string | null> {
  let latest = 0;
  async function walk(target: string): Promise<void> {
    let entries: Array<import('fs').Dirent>;
    try {
      entries = await fsp.readdir(target, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw err;
    }
    const mtimes = await mapBounded(entries, resolveFsConcurrency(), async (entry) => {
      const child = path.join(target, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        return 0;
      }
      if (!entry.isFile()) return 0;
      try {
        const st = await fsp.stat(child);
        return st.mtimeMs;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return 0;
        throw err;
      }
    });
    for (const mtime of mtimes) {
      if (mtime > latest) latest = mtime;
    }
  }
  await walk(dir);
  return latest === 0 ? null : new Date(latest).toISOString();
}

/**
 * RFC 017 — compute the `contextual_preface` sub-block for a single KB.
 *
 * M0a scope: no run-level CLI exists yet, so `reindex_state` combines
 * sidecar presence (`aggregateContextualSidecarStats`) with active-docstore
 * counts (`indexedCovered`). The M0b CLI will write a `.reindex.run.json` file
 * under the FAISS index root that distinguishes `in_progress` / `failed`.
 *
 * The on-disk scan (covered / null / failure-by-error-code counts, cache
 * bytes, latest mtime) is delegated to `aggregateContextualSidecarStats`
 * so `kb stats` and `kb reindex` share one sidecar reader (#409). Cheap
 * when no sidecars exist for the KB — the helper returns all-zeros.
 */
async function computeContextualPrefaceBlock(
  kbName: string,
  totalChunks: number,
  indexedCovered: number,
): Promise<KbStatsContextualPrefaceBlock> {
  const enabled = isContextualRetrievalEnabled();
  const stats = await aggregateContextualSidecarStats(kbName);

  const covered = stats.covered_chunks;
  const nulls = stats.null_preface_chunks;
  const coveragePct = totalChunks > 0 ? Math.round((covered / totalChunks) * 1000) / 10 : 0;
  const indexedCoveragePct = totalChunks > 0 ? Math.round((indexedCovered / totalChunks) * 1000) / 10 : 0;
  // Distinguish sidecar cache state from what is actually embedded in the active
  // docstore: sidecars on disk with 0 indexed prefaces surface as `stale`.
  let reindexState: KbStatsContextualPrefaceBlock['reindex_state'];
  if (covered + nulls === 0 && indexedCovered === 0) {
    reindexState = 'never';
  } else if (totalChunks > 0 && indexedCovered === totalChunks) {
    reindexState = 'completed';
  } else if (indexedCovered === 0 && covered > 0) {
    reindexState = 'stale';
  } else {
    reindexState = 'partial';
  }

  return {
    enabled,
    reindex_state: reindexState,
    last_completed_at: stats.latest_sidecar_at,
    covered_chunks: covered,
    null_preface_chunks: nulls,
    coverage_pct: coveragePct,
    indexed_covered_chunks: indexedCovered,
    indexed_coverage_pct: indexedCoveragePct,
    cache_bytes: stats.cache_bytes,
    model: stats.model,
    // Report the generator when sidecars exist, or when the feature is on
    // (the generator that *would* run) — matches the pre-#409 behavior.
    generator: stats.sidecar_count > 0 || enabled ? CONTEXTUAL_PREFACE_GENERATOR : null,
    failures: {
      retry_pending: stats.retry_pending_chunks,
      by_error_code: stats.failures_by_error_code,
    },
  };
}
