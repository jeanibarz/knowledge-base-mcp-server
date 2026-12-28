// mcp-retrieve-hybrid.ts
import { type CallToolResult, type TextContent } from '@modelcontextprotocol/sdk/types.js';
import type { NeighborContextOptions } from './faiss-neighbor-context.js';
import type { SimilaritySearchTiming } from './search-index-adapter.js';
import { ActiveModelResolutionError, resolveActiveModel } from './model-resolution.js';
import {
  FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  KB_DENSE_DEGRADE_ON_PROVIDER_ERROR,
  resolveHybridRrfWeights,
} from './config/retrieval.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { formatDegradedStagesFooter, formatRetrievalAsMarkdown } from './formatter.js';
import { listKnowledgeBases } from './kb-fs.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';
import * as path from 'path';
import { activeModelResolutionErrorResult, mcpErrorContent } from './mcp-error-content.js';
import {
  HYBRID_RRF_C,
  fuseHybridResultsWithDiagnostics,
  hybridFetchK,
  runLexicalLeg,
} from './hybrid-retrieval.js';
import {
  canonicalGateStageRecord,
  canonicalRerankStageRecord,
  degradationSummaryFields,
  type CanonicalLogInput,
} from './canonical-log.js';
import { searchLatencyMetrics } from './search-latency-metrics.js';
import { searchStageDurationsFromTiming, type TimingPayload } from './timing-core.js';
import { classifyDenseDegradationReason, type DenseDegradationReason } from './search-core.js';
import { withSpan } from './otel-trace.js';
import {
  applyRelevanceGate,
  emitRelevanceGateDecision,
  formatGateVerdictFooter,
  type RelevanceGateOverride,
} from './relevance-gate.js';
import { chunkIdFromMetadata } from './rrf.js';
import {
  applyRerankerIfEnabled,
  resolveRerankerConfig,
  type RerankOverride,
} from './reranker.js';
import type { McpRetrieveDeps } from './mcp-retrieve-deps.js';
import {
  withGateVerdict,
  withDegradationMetadata,
  withDegradationSummary,
  withIndexStatus,
  withLexicalCoverage,
  type LexicalCoverage,
  hasNeighborContext,
  hasRetrievalFilters,
  topSourcesForCanonicalLog,
  selectScopedKbNames,
} from './mcp-retrieve-results.js';

function getPartialLexicalCoverage(scoped: number, failed: number): LexicalCoverage | undefined {
  return scoped > 0 && failed > 0 && failed < scoped
    ? { scoped, failed }
    : undefined;
}

function formatPartialLexicalCoverageFooter(coverage: LexicalCoverage): string {
  return `> _Partial lexical coverage: ${coverage.failed} of ${coverage.scoped} scoped knowledge bases failed to search._`;
}

/**
 * #206 stage 2 — hybrid retrieval handler. Runs the dense leg (FAISS via
 * the active model) and the lexical leg (per-KB BM25) concurrently, fuses
 * the two ranked lists with Reciprocal Rank Fusion (c=60, see ADR 0006),
 * and returns the fused top-10 in the same `formatRetrievalAsMarkdown`
 * shape as the dense path.
 *
 * Notes:
 * - Hybrid overfetches both legs for fusion, so the similarity threshold is
 *   not applied in hybrid mode because fused scores are not dense scores.
 *   Metadata POST-filters are applied to both legs before fusion, so hybrid
 *   cannot return a lexical-only chunk outside the requested boundary.
 * - Unfiltered lexical retrieval is auto-refreshed on first use per KB
 *   (when empty). Filtered hybrid retrieval refreshes every KB so persisted
 *   tags, extensions, and paths reflect current source files; `kb search
 *   --refresh` (CLI) remains the explicit unfiltered refresh path.
 * - Returns the same wire envelope as the dense handler with one added
 *   markdown header line `> _Mode: hybrid (RRF c=60)_` so an inspecting
 *   agent can attribute the ranking. JSON-shaped output is unchanged since
 *   the `retrieve_knowledge` tool returns markdown text content.
 */
export async function handleRetrieveKnowledgeHybrid(deps: McpRetrieveDeps, input: {
  query: string;
  knowledgeBaseName?: string;
  /** Issue #975 — named subset scope (mutually exclusive with the scalar name). */
  knowledgeBaseNames?: readonly string[];
  modelNameOverride?: string;
  filters?: { extensions?: string[]; pathGlob?: string; tags?: string[]; since?: string; until?: string };
  canonical?: Partial<CanonicalLogInput>;
  taskContext?: string;
  gateOverride?: RelevanceGateOverride;
  rerankOverride?: RerankOverride;
  /** Issue #973 — retrieval top-K before fusion/rerank. Default 10. */
  k?: number;
  /** Opt-in neighbour windows, applied after fusion + rerank + gate. */
  neighborContext?: NeighborContextOptions;
}): Promise<CallToolResult> {
  const { query, knowledgeBaseName, knowledgeBaseNames, modelNameOverride, filters, canonical, taskContext, gateOverride, rerankOverride } = input;
  const kbScope: string | null = knowledgeBaseName && knowledgeBaseName.length > 0
    ? knowledgeBaseName
    : (knowledgeBaseNames !== undefined && knowledgeBaseNames.length > 0 ? knowledgeBaseNames.join(',') : null);
  const HYBRID_TOP_K = input.k ?? 10;
  const fetchK = hybridFetchK(HYBRID_TOP_K);
  const requestStartedAt = Date.now();

  try {
    let activeModelId: string;
    try {
      activeModelId = await resolveActiveModel({ explicitOverride: modelNameOverride, registerFirstModel: true });
    } catch (err) {
      if (err instanceof ActiveModelResolutionError) {
        searchLatencyMetrics.record({
          mode: 'hybrid',
          status: 'error',
          totalMs: Date.now() - requestStartedAt,
        });
        return activeModelResolutionErrorResult(err);
      }
      throw err;
    }
    if (canonical) canonical.model_id = activeModelId;
    const manager = await deps.managers.getOrCreate(activeModelId);
    // Issue #975 — a subset refreshes each named KB under the one lock.
    const { searchManager, indexStatus } = await deps.refreshForRetrieve(
      manager,
      knowledgeBaseName,
      knowledgeBaseNames !== undefined && knowledgeBaseNames.length > 0 ? knowledgeBaseNames : undefined,
    );

    // Dense leg — over-fetch to give RRF room.
    const denseTiming: SimilaritySearchTiming = {};
    let denseError: unknown = null;
    const densePromise = withSpan('kb.retrieve.dense', {
      'kb.k': fetchK,
      'kb.scope': kbScope,
    }, () => searchManager
      .similaritySearch(query, fetchK, Number.POSITIVE_INFINITY, knowledgeBaseName, filters, denseTiming, ...(knowledgeBaseNames && knowledgeBaseNames.length > 0 ? [{ knowledgeBaseNames }] as const : [] as const)))
      .then((rs) => rs.map((r) => ({ pageContent: r.pageContent, metadata: r.metadata, score: r.score })))
      .catch((err) => {
        denseError = err;
        return [];
      });

    // Lexical leg — BM25 over the same chunks the FAISS path embeds, but
    // managed independently (the lexical index is model-agnostic and lives
    // under `${FAISS_INDEX_PATH}/lexical/<kb>/`). Unfiltered calls refresh
    // on first use per KB; filtered calls refresh every KB so persisted
    // metadata is current. Explicit unfiltered refresh is the CLI's job
    // (`kb search --refresh`).
    const allKbNames = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
    const kbNames = selectScopedKbNames(allKbNames, knowledgeBaseName, knowledgeBaseNames);
    const kbs = kbNames.map((kbName) => ({ kbName, kbPath: path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName) }));
    let lexicalSearchMs = 0;
    const lexicalStartedAt = Date.now();
    const lexicalPromise = withSpan('kb.retrieve.lexical', {
      'kb.k': fetchK,
      'kb.kb_count': kbs.length,
    }, () => runLexicalLeg({
      kbs,
      query,
      fetchK,
      refresh: 'when-empty',
      filters,
      loadIndex: deps.loadLexicalIndex,
      loadFreshIndex: deps.loadFreshLexicalIndex,
      invalidateIndex: deps.invalidateLexicalIndex,
      onError: (kbName, err) => {
        logger.warn(`hybrid: lexical leg failed for KB "${kbName}": ${err.message}`);
      },
    })).then((res) => {
      lexicalSearchMs = Date.now() - lexicalStartedAt;
      return res;
    });

    const [denseResults, lexicalLegResult] = await Promise.all([densePromise, lexicalPromise]);
    const lexicalResults = lexicalLegResult.hits;
    const partialLexicalCoverage = getPartialLexicalCoverage(kbs.length, lexicalLegResult.failed);
    if (canonical) {
      canonical.embed_ms = denseTiming.embed_query_ms;
      canonical.faiss_ms = denseTiming.faiss_search_ms ?? denseTiming.query_search_ms;
    }
    let degradedReason: DenseDegradationReason | null = null;
    if (denseError !== null) {
      const reason = classifyDenseDegradationReason(denseError);
      if (
        !KB_DENSE_DEGRADE_ON_PROVIDER_ERROR ||
        reason === null ||
        hasRetrievalFilters(filters) ||
        kbs.length === 0 ||
        lexicalLegResult.failed >= kbs.length
      ) {
        throw denseError;
      }
      degradedReason = reason;
      searchLatencyMetrics.recordDegraded('hybrid', reason);
      if (canonical) {
        canonical.degraded = true;
        canonical.degrade_reason = reason;
      }
      logger.warn(`retrieve_knowledge hybrid degraded to lexical-only: ${reason}`);
    }

    const rerankConfig = resolveRerankerConfig(process.env, rerankOverride, kbScope);
    const fusionStartedAt = Date.now();
    const fusion = await withSpan('kb.retrieve.fusion', {
      'kb.dense_in': denseResults.length,
      'kb.lexical_in': lexicalResults.length,
    }, async () => (degradedReason === null
      ? fuseHybridResultsWithDiagnostics({
          denseResults,
          lexicalResults,
          k: rerankConfig.enabled ? Math.max(HYBRID_TOP_K, rerankConfig.topN) : HYBRID_TOP_K,
          weights: resolveHybridRrfWeights(),
        })
      : {
          results: lexicalResults.slice(0, rerankConfig.enabled ? Math.max(HYBRID_TOP_K, rerankConfig.topN) : HYBRID_TOP_K),
          denseDistanceById: new Map<string, number>(),
          lexicalHitIds: new Set(lexicalResults.map((r) => chunkIdFromMetadata(r.metadata))),
        }));
    const fusionMs = Date.now() - fusionStartedAt;
    let ranked = fusion.results;
    const rerankStartedAt = Date.now();
    const rerankResult = await withSpan('kb.retrieve.rerank', {
      'kb.candidates_in': ranked.length,
      'kb.rerank_enabled': rerankConfig.enabled,
    }, () => applyRerankerIfEnabled({
      query,
      results: ranked,
      k: HYBRID_TOP_K,
      override: rerankOverride,
      config: rerankConfig,
      process: 'mcp',
      searchMode: 'hybrid',
      kbScope,
    }));
    const rerankMs = rerankResult.tookMs ?? Date.now() - rerankStartedAt;
    ranked = rerankResult.results;
    if (canonical) {
      canonical.rerank = canonicalRerankStageRecord(rerankResult);
    }
    const gateStartedAt = Date.now();
    const gate = await withSpan('kb.retrieve.gate', {
      'kb.candidates_in': ranked.length,
    }, async (gateSpan) => {
      const decision = await applyRelevanceGate({
        query,
        taskContext,
        candidates: ranked,
        denseDistanceById: fusion.denseDistanceById,
        lexicalHitIds: fusion.lexicalHitIds,
        gateOverride,
        process: 'mcp',
      });
      gateSpan.setAttribute('kb.gate_state', decision.verdict.state);
      gateSpan.setAttribute('kb.candidates_out', decision.results.length);
      return decision;
    });
    const gateMs = Date.now() - gateStartedAt;
    ranked = gate.results;
    if (input.neighborContext && hasNeighborContext(input.neighborContext) && degradedReason === null) {
      // Expand after fusion + rerank + gate so context chunks never affect
      // ranking. Skipped when the dense leg degraded (no FAISS docstore).
      ranked = searchManager.expandWithNeighborContext(ranked as never, input.neighborContext) as never;
    }
    emitRelevanceGateDecision({
      process: 'mcp',
      query,
      kbScope,
      searchMode: 'hybrid',
      verdict: gate.verdict,
      taskContext,
      observability: gate.observability,
    });
    if (canonical) {
      canonical.gate = canonicalGateStageRecord(gate.verdict);
    }

    const formatStartedAt = Date.now();
    let responseText = await withSpan('kb.retrieve.format', {
      'kb.result_count': ranked.length,
    }, async () => formatRetrievalAsMarkdown(ranked as never, FRONTMATTER_EXTRAS_WIRE_VISIBLE));
    if (gate.verdict.state !== 'bypassed') {
      responseText = `${responseText}\n\n${formatGateVerdictFooter(gate.verdict)}`;
    }
    if (canonical) {
      canonical.result_count = ranked.length;
      canonical.top_score = ranked[0]?.score;
      canonical.top_sources = topSourcesForCanonicalLog(ranked);
      canonical.format_ms = Date.now() - formatStartedAt;
    }
    const stageTiming: TimingPayload = {
      dense_search_ms: denseTiming.total_ms,
      embed_query_ms: denseTiming.embed_query_ms,
      faiss_search_ms: denseTiming.faiss_search_ms,
      query_search_ms: denseTiming.query_search_ms,
      post_filter_ms: denseTiming.post_filter_ms,
      lexical_search_ms: lexicalSearchMs,
      fusion_ms: fusionMs,
      rerank_ms: rerankMs,
      gate_ms: gateMs,
      format_ms: canonical?.format_ms,
    };
    searchLatencyMetrics.record({
      mode: 'hybrid',
      status: 'success',
      totalMs: Date.now() - requestStartedAt,
      stageDurationsMs: searchStageDurationsFromTiming(stageTiming),
    });
    const rerankHeader = rerankResult.candidatesIn > 0
      ? `; rerank ${rerankResult.model}${rerankResult.degraded ? ' degraded' : ''}`
      : '';
    const modeHeader = degradedReason === null
      ? `hybrid (RRF c=${HYBRID_RRF_C})`
      : `degraded lexical-only (reason: ${degradedReason}; original mode hybrid)`;
    const header = `> _Mode: ${modeHeader}; dense fetched ${denseResults.length}, lexical fetched ${lexicalResults.length}${rerankHeader} (#206 stage 2)._`;
    responseText = modelNameOverride !== undefined
      ? `> _Model: ${activeModelId}_\n${header}\n\n${responseText}`
      : `${header}\n\n${responseText}`;
    if (partialLexicalCoverage !== undefined) {
      responseText = `${responseText}\n\n${formatPartialLexicalCoverageFooter(partialLexicalCoverage)}`;
    }
    const degradation = degradationSummaryFields({
      degraded: degradedReason === null ? undefined : true,
      degrade_reason: degradedReason ?? undefined,
      rerank: canonical?.rerank,
      gate: canonical?.gate,
    });
    const degradedFooter = formatDegradedStagesFooter(degradation.degraded_stages);
    if (degradedFooter !== '') {
      responseText = `${responseText}\n\n${degradedFooter}`;
    }

    const content: TextContent = { type: 'text', text: responseText };
    const response = withGateVerdict({ content: [content] }, gate.verdict);
    const responseWithSummary = withDegradationSummary(response, degradation.degraded_stages);
    return withLexicalCoverage(
      withIndexStatus(degradedReason === null
        ? responseWithSummary
        : withDegradationMetadata(responseWithSummary, degradedReason), indexStatus),
      partialLexicalCoverage,
    );
  } catch (error: unknown) {
    const err = toError(error);
    searchLatencyMetrics.record({
      mode: 'hybrid',
      status: 'error',
      totalMs: Date.now() - requestStartedAt,
    });
    logger.error('Error retrieving knowledge (hybrid):', err);
    if (err.stack) logger.error(err.stack);
    return { content: [mcpErrorContent(err)], isError: true };
  }
}

/**
 * Issue #973 — BM25-only retrieval path for `retrieve_knowledge`, mirroring
 * `ask_knowledge`'s lexical leg (ask-core.ts `retrieveHybridOrLexical`).
 * Runs only the per-KB lexical leg (no FAISS leg, no fusion, no reranker —
 * the reranker is opt-in for hybrid only), applies the same relevance gate
 * as the dense/hybrid paths, and returns the same wire envelope.
 */
export async function handleRetrieveKnowledgeLexical(deps: McpRetrieveDeps, input: {
  query: string;
  knowledgeBaseName?: string;
  /** Issue #975 — named subset scope (mutually exclusive with the scalar name). */
  knowledgeBaseNames?: readonly string[];
  filters?: { extensions?: string[]; pathGlob?: string; tags?: string[]; since?: string; until?: string };
  canonical?: Partial<CanonicalLogInput>;
  taskContext?: string;
  gateOverride?: RelevanceGateOverride;
  /** Retrieval top-K. Default 10. */
  k?: number;
  requestStartedAt: number;
}): Promise<CallToolResult> {
  const { query, knowledgeBaseName, knowledgeBaseNames, filters, canonical, taskContext, gateOverride, requestStartedAt } = input;
  const kbScope: string | null = knowledgeBaseName && knowledgeBaseName.length > 0
    ? knowledgeBaseName
    : (knowledgeBaseNames !== undefined && knowledgeBaseNames.length > 0 ? knowledgeBaseNames.join(',') : null);
  const topK = input.k ?? 10;
  const fetchK = hybridFetchK(topK);

  try {
    const allKbNames = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
    const kbNames = selectScopedKbNames(allKbNames, knowledgeBaseName, knowledgeBaseNames);
    const kbs = kbNames.map((kbName) => ({ kbName, kbPath: path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName) }));

    let lexicalSearchMs = 0;
    const lexicalStartedAt = Date.now();
    const lexicalLegResult = await withSpan('kb.retrieve.lexical', {
      'kb.k': fetchK,
      'kb.kb_count': kbs.length,
    }, () => runLexicalLeg({
      kbs,
      query,
      fetchK,
      refresh: 'when-empty',
      filters,
      loadIndex: deps.loadLexicalIndex,
      loadFreshIndex: deps.loadFreshLexicalIndex,
      invalidateIndex: deps.invalidateLexicalIndex,
      onError: (kbName, err) => {
        logger.warn(`retrieve_knowledge lexical: lexical leg failed for KB "${kbName}": ${err.message}`);
      },
    }));
    lexicalSearchMs = Date.now() - lexicalStartedAt;
    if (kbs.length > 0 && lexicalLegResult.failed >= kbs.length) {
      const failedNames = lexicalLegResult.failedKbs?.join(', ');
      const suffix = failedNames !== undefined && failedNames.length > 0 ? `: ${failedNames}` : '';
      throw new Error(`lexical retrieval failed for every scoped knowledge base${suffix}`);
    }
    const partialLexicalCoverage = getPartialLexicalCoverage(kbs.length, lexicalLegResult.failed);
    let ranked = lexicalLegResult.hits.slice(0, topK);
    const lexicalHitIds = new Set(ranked.map((r) => chunkIdFromMetadata(r.metadata)));

    const gateStartedAt = Date.now();
    const gate = await withSpan('kb.retrieve.gate', {
      'kb.candidates_in': ranked.length,
    }, async (gateSpan) => {
      const decision = await applyRelevanceGate({
        query,
        taskContext,
        candidates: ranked,
        denseDistanceById: new Map<string, number>(),
        lexicalHitIds,
        gateOverride,
        process: 'mcp',
      });
      gateSpan.setAttribute('kb.gate_state', decision.verdict.state);
      gateSpan.setAttribute('kb.candidates_out', decision.results.length);
      return decision;
    });
    const gateMs = Date.now() - gateStartedAt;
    ranked = gate.results;
    emitRelevanceGateDecision({
      process: 'mcp',
      query,
      kbScope,
      searchMode: 'lexical',
      verdict: gate.verdict,
      taskContext,
      observability: gate.observability,
    });
    if (canonical) {
      canonical.gate = canonicalGateStageRecord(gate.verdict);
    }

    const formatStartedAt = Date.now();
    let responseText = await withSpan('kb.retrieve.format', {
      'kb.result_count': ranked.length,
    }, async () => formatRetrievalAsMarkdown(ranked as never, FRONTMATTER_EXTRAS_WIRE_VISIBLE));
    if (gate.verdict.state !== 'bypassed') {
      responseText = `${responseText}\n\n${formatGateVerdictFooter(gate.verdict)}`;
    }
    const formatMs = Date.now() - formatStartedAt;
    if (canonical) {
      canonical.result_count = ranked.length;
      canonical.top_score = ranked[0]?.score;
      canonical.top_sources = topSourcesForCanonicalLog(ranked);
      canonical.format_ms = formatMs;
    }
    searchLatencyMetrics.record({
      mode: 'lexical',
      status: 'success',
      totalMs: Date.now() - requestStartedAt,
      stageDurationsMs: searchStageDurationsFromTiming({
        lexical_search_ms: lexicalSearchMs,
        gate_ms: gateMs,
        format_ms: formatMs,
      }),
    });
    const header = `> _Mode: lexical (BM25); fetched ${lexicalLegResult.hits.length} (#973)._`;
    responseText = `${header}\n\n${responseText}`;
    if (partialLexicalCoverage !== undefined) {
      responseText = `${responseText}\n\n${formatPartialLexicalCoverageFooter(partialLexicalCoverage)}`;
    }
    const degradation = degradationSummaryFields({
      gate: canonical?.gate,
    });
    const degradedFooter = formatDegradedStagesFooter(degradation.degraded_stages);
    if (degradedFooter !== '') {
      responseText = `${responseText}\n\n${degradedFooter}`;
    }

    const content: TextContent = { type: 'text', text: responseText };
    const response = withGateVerdict({ content: [content] }, gate.verdict);
    return withLexicalCoverage(
      withDegradationSummary(response, degradation.degraded_stages),
      partialLexicalCoverage,
    );
  } catch (error: unknown) {
    const err = toError(error);
    searchLatencyMetrics.record({
      mode: 'lexical',
      status: 'error',
      totalMs: Date.now() - requestStartedAt,
    });
    logger.error('Error retrieving knowledge (lexical):', err);
    if (err.stack) logger.error(err.stack);
    return { content: [mcpErrorContent(err)], isError: true };
  }
}

export async function runDegradedLexicalOnly(deps: McpRetrieveDeps, input: {
  query: string;
  knowledgeBaseName?: string;
  /** Issue #975 — named subset scope (mutually exclusive with the scalar name). */
  knowledgeBaseNames?: readonly string[];
  fetchK: number;
}): Promise<{ results: Array<{ pageContent: string; metadata: Record<string, unknown>; score: number }> } | null> {
  const allKbNames = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  const kbNames = selectScopedKbNames(allKbNames, input.knowledgeBaseName, input.knowledgeBaseNames);
  if (kbNames.length === 0) return null;
  const kbs = kbNames.map((kbName) => ({
    kbName,
    kbPath: path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName),
  }));
  const row = await runLexicalLeg({
    kbs,
    query: input.query,
    fetchK: input.fetchK,
    refresh: 'when-empty',
    loadIndex: deps.loadLexicalIndex,
    loadFreshIndex: deps.loadFreshLexicalIndex,
    invalidateIndex: deps.invalidateLexicalIndex,
    onError: (kbName, err) => {
      logger.warn(`degraded lexical-only: lexical leg failed for KB "${kbName}": ${err.message}`);
    },
  });
  if (row.failed >= kbs.length) return null;
  return { results: row.hits };
}
