// mcp-retrieve-knowledge.ts
import { type CallToolResult, type TextContent } from '@modelcontextprotocol/sdk/types.js';
import type { SearchResultDocument } from './faiss-neighbor-context.js';
import type { SimilaritySearchTiming } from './search-index-adapter.js';
import { ActiveModelResolutionError, resolveActiveModel } from './model-resolution.js';
import {
  FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  KB_DENSE_DEGRADE_ON_PROVIDER_ERROR,
} from './config/retrieval.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { formatDegradedStagesFooter, formatRetrievalAsMarkdown } from './formatter.js';
import { listKnowledgeBases } from './kb-fs.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';
import * as path from 'path';
import { KBError } from './errors.js';
import { activeModelResolutionErrorResult, mcpErrorContent } from './mcp-error-content.js';
import {
  canonicalGateStageRecord,
  createCanonicalRequestId,
  degradationSummaryFields,
  type CanonicalLogInput,
} from './canonical-log.js';
import { searchLatencyMetrics } from './search-latency-metrics.js';
import { searchStageDurationsFromTiming, type TimingPayload } from './timing-core.js';
import {
  classifyDenseDegradationReason,
  resolveAutoSearchMode,
  type DenseDegradationReason,
  type EffectiveSearchMode,
} from './search-core.js';
import { parseRecencyFilterRange } from './search-filters.js';
import { withSpan } from './otel-trace.js';
import {
  applyRelevanceGate,
  emitRelevanceGateDecision,
  formatGateVerdictFooter,
  type RelevanceGateOverride,
} from './relevance-gate.js';
import { chunkIdFromMetadata } from './rrf.js';
import { type RerankOverride } from './reranker.js';
import type { McpRetrieveDeps } from './mcp-retrieve-deps.js';
import { withCanonicalTool } from './mcp-canonical-tool.js';
import { createProgressReporter, type ToolExtra } from './mcp-progress-reporter.js';
import {
  handleRetrieveKnowledgeHybrid,
  handleRetrieveKnowledgeLexical,
  runDegradedLexicalOnly,
} from './mcp-retrieve-hybrid.js';
import {
  withGateVerdict,
  withDegradationMetadata,
  withDegradationSummary,
  withIndexStatus,
  withLexicalCoverage,
  formatLexicalCoverageFooter,
  type LexicalCoverage,
  resolveNeighborContextOptions,
  hasNeighborContext,
  hasRetrievalFilters,
  topSourcesForCanonicalLog,
} from './mcp-retrieve-results.js';

/**
 * Issue #975 — validate and resolve the `knowledge_base_name` /
 * `knowledge_base_names` scope pair shared by retrieve_knowledge and
 * ask_knowledge. Returns either the validated subset (`names`, or `undefined`
 * when no subset was requested) or an error `CallToolResult`:
 *   - both the scalar name and a non-empty array set → VALIDATION
 *   - any name in the array that is not a registered KB → KB_NOT_FOUND
 * An empty/whitespace-only array is treated as "no subset" (same as omitting
 * it), so omitting the argument preserves the exact single-or-all scope.
 */
export async function resolveKbSubsetScope(
  knowledgeBaseName: string | undefined,
  knowledgeBaseNames: readonly string[] | undefined,
): Promise<{ names?: string[] } | { error: CallToolResult }> {
  const requested = (knowledgeBaseNames ?? []).filter(
    (name): name is string => typeof name === 'string' && name.trim().length > 0,
  );
  if (requested.length === 0) return { names: undefined };
  if (typeof knowledgeBaseName === 'string' && knowledgeBaseName.length > 0) {
    return {
      error: {
        content: [mcpErrorContent(new KBError(
          'VALIDATION',
          'Pass either knowledge_base_name (one base) or knowledge_base_names (a subset), not both.',
        ))],
        isError: true,
      },
    };
  }
  const available = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  const availableSet = new Set(available);
  const deduped = [...new Set(requested)];
  const unknown = deduped.filter((name) => !availableSet.has(name));
  if (unknown.length > 0) {
    const known = [...available].sort((a, b) => a.localeCompare(b)).join(', ') || '(none)';
    return {
      error: {
        content: [mcpErrorContent(new KBError(
          'KB_NOT_FOUND',
          `Unknown knowledge base(s) in knowledge_base_names: ${unknown.join(', ')}. Known: ${known}.`,
        ))],
        isError: true,
      },
    };
  }
  return { names: deduped };
}

export async function handleRetrieveKnowledge(deps: McpRetrieveDeps, args: {
  query: string;
  knowledge_base_name?: string;
  knowledge_base_names?: string[];
  threshold?: number;
  model_name?: string;
  extensions?: string[];
  path_glob?: string;
  tags?: string[];
  since?: string;
  until?: string;
  context_before?: number;
  context_after?: number;
  context_window?: number;
  k?: number;
  search_mode?: 'dense' | 'hybrid' | 'lexical' | 'auto';
  task_context?: string;
  gate?: 'on' | 'off';
  rerank?: 'on' | 'off';
}, extra?: ToolExtra): Promise<CallToolResult> {
  // Issue #795 — coarse stage progress for the dense retrieval path. Hybrid
  // delegates to handleRetrieveKnowledgeHybrid which is left as a no-op for
  // now (the reporter is a no-op unless the client opted in either way).
  const report = createProgressReporter(extra);
  const RETRIEVE_STAGES = 4;
  const canonical: Partial<CanonicalLogInput> = {};
  const requestStartedAt = Date.now();
  const query: string = args.query;
  const knowledgeBaseName: string | undefined = args.knowledge_base_name;
  // Issue #975 — resolve the optional named-subset scope. Validation errors
  // (both scope args set → VALIDATION; unknown name → KB_NOT_FOUND) short out
  // before any retrieval work and before the canonical span opens.
  const scope = await resolveKbSubsetScope(args.knowledge_base_name, args.knowledge_base_names);
  if ('error' in scope) return scope.error;
  const knowledgeBaseNames: string[] | undefined = scope.names;
  // A single scope label for spans, canonical logs, and the relevance gate:
  // the scalar name, else the comma-joined subset, else null (all KBs). When
  // no subset is requested this is identical to the pre-#975 `name ?? null`.
  const kbScope: string | null = knowledgeBaseName && knowledgeBaseName.length > 0
    ? knowledgeBaseName
    : (knowledgeBaseNames !== undefined ? knowledgeBaseNames.join(',') : null);
  const threshold: number | undefined = args.threshold;
  const modelNameOverride: string | undefined = args.model_name;
  const candidateFilters = {
    extensions: args.extensions,
    pathGlob: args.path_glob,
    tags: args.tags,
    since: args.since,
    until: args.until,
  };
  const filters = hasRetrievalFilters(candidateFilters) ? candidateFilters : undefined;
  // Issue #973 — effectiveK replaces the hardcoded top-K of 10; omitting
  // `k` preserves the previous behavior exactly. `auto` (same heuristic as
  // ask_knowledge, #732) resolves to dense or hybrid before any retrieval
  // work starts; omitting `search_mode` still defaults to 'dense'.
  const effectiveK = args.k ?? 10;
  const requestedSearchMode: 'dense' | 'hybrid' | 'lexical' | 'auto' = args.search_mode ?? 'dense';
  const searchMode: EffectiveSearchMode = requestedSearchMode === 'auto'
    ? resolveAutoSearchMode(query).mode
    : requestedSearchMode;
  const taskContext = args.task_context;
  const gateOverride: RelevanceGateOverride = args.gate;
  const rerankOverride: RerankOverride = args.rerank;
  const neighborContext = resolveNeighborContextOptions(args);
  // Mint before the span so the trace and the canonical log share one id
  // (issue #900). withCanonicalTool would otherwise mint later, after the
  // span is already open, leaving two unlinkable identifiers.
  const requestId = createCanonicalRequestId();

  return withSpan('kb.retrieve_knowledge', {
    'kb.scope': kbScope,
    'kb.search_mode': searchMode,
    'kb.k': effectiveK,
    'kb.request_id': requestId,
  }, () => withCanonicalTool({
    tool: 'retrieve_knowledge',
    request_id: requestId,
    query,
    kb_scope: kbScope,
    k: effectiveK,
    threshold: threshold ?? 2,
    search_mode: searchMode,
  }, async () => {
    try {
      parseRecencyFilterRange({ since: args.since, until: args.until });
    } catch (err) {
      searchLatencyMetrics.record({
        mode: searchMode,
        status: 'error',
        totalMs: Date.now() - requestStartedAt,
      });
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: {
              code: 'VALIDATION',
              message: (err as Error).message,
            },
          }),
        }],
        isError: true,
      };
    }
    if (searchMode === 'hybrid' || searchMode === 'lexical') {
      // Neighbour expansion needs the dense FAISS docstore, so it works for
      // dense and hybrid; BM25-only (lexical) has no docstore to widen from.
      if (searchMode === 'lexical' && hasNeighborContext(neighborContext)) {
        searchLatencyMetrics.record({
          mode: searchMode,
          status: 'error',
          totalMs: Date.now() - requestStartedAt,
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              error: {
                code: 'VALIDATION',
                message: 'neighbor context expansion is only supported with dense or hybrid retrieve_knowledge',
              },
            }),
          }],
          isError: true,
        };
      }
      if (searchMode === 'lexical') {
        return handleRetrieveKnowledgeLexical(deps, {
          query,
          knowledgeBaseName,
          knowledgeBaseNames,
          filters,
          canonical,
          taskContext,
          gateOverride,
          k: effectiveK,
          requestStartedAt,
        });
      }
      return handleRetrieveKnowledgeHybrid(deps, {
        query,
        knowledgeBaseName,
        knowledgeBaseNames,
        modelNameOverride,
        filters,
        canonical,
        taskContext,
        gateOverride,
        rerankOverride,
        k: effectiveK,
        ...(neighborContext !== undefined ? { neighborContext } : {}),
      });
    }

  try {
    const startTime = Date.now();
    if (process.env.KB_LOG_VERBOSE?.trim() === '1') {
      logger.debug(`[${startTime}] handleRetrieveKnowledge started`);
    }

    // RFC 013 §4.7 — resolve active model per call. M3 honors args.model_name
    // as the explicit per-call override (resolveActiveModel validates it +
    // hard-fails with a registered-list hint if not on disk).
    let activeModelId: string;
    try {
      activeModelId = await resolveActiveModel({ explicitOverride: modelNameOverride, registerFirstModel: true });
    } catch (err) {
      if (err instanceof ActiveModelResolutionError) {
        searchLatencyMetrics.record({
          mode: 'dense',
          status: 'error',
          totalMs: Date.now() - requestStartedAt,
        });
        return activeModelResolutionErrorResult(err);
      }
      throw err;
    }
    canonical.model_id = activeModelId;
    const manager = await deps.managers.getOrCreate(activeModelId);

    // RFC 013 §4.6 — write lock is per-model (resource = `models/<id>/`).
    // A `kb models add B` against another model never blocks retrievals on A.
    // Issue #975 — a subset refreshes each named KB under the one lock.
    const { searchManager, indexStatus } = await deps.refreshForRetrieve(
      manager,
      knowledgeBaseName,
      knowledgeBaseNames,
    );
    if (process.env.KB_LOG_VERBOSE?.trim() === '1') {
      logger.debug(`[${Date.now()}] FAISS index update completed`);
    }
    await report({ progress: 1, total: RETRIEVE_STAGES, message: 'index ready' });

    // Perform similarity search using the provided query.
    const timing: SimilaritySearchTiming = {};
    let degradedReason: DenseDegradationReason | null = null;
    let lexicalCoverage: LexicalCoverage | undefined;
    let similaritySearchResults: SearchResultDocument[];
    try {
      // `kb.retrieve.dense` covers query embedding + FAISS search.
      similaritySearchResults = await withSpan('kb.retrieve.dense', {
        'kb.k': effectiveK,
        'kb.scope': kbScope,
      }, () => searchManager.similaritySearch(
        query,
        effectiveK,
        threshold,
        knowledgeBaseName,
        filters,
        timing,
        // Pass opts only for a subset so the single/all path keeps its exact
        // pre-#975 call shape.
        ...(knowledgeBaseNames ? [{ knowledgeBaseNames }] as const : [] as const),
      ));
    } catch (error: unknown) {
      const reason = classifyDenseDegradationReason(error);
      if (
        !KB_DENSE_DEGRADE_ON_PROVIDER_ERROR ||
        reason === null ||
        hasRetrievalFilters(filters) ||
        hasNeighborContext(neighborContext)
      ) {
        throw error;
      }
      const degraded = await runDegradedLexicalOnly(deps, {
        query,
        knowledgeBaseName,
        knowledgeBaseNames,
        fetchK: effectiveK,
      });
      if (degraded === null) throw error;
      degradedReason = reason;
      lexicalCoverage = degraded.lexicalCoverage;
      similaritySearchResults = degraded.results;
      searchLatencyMetrics.recordDegraded('dense', reason);
      if (canonical) {
        canonical.degraded = true;
        canonical.degrade_reason = reason;
      }
      logger.warn(`retrieve_knowledge dense degraded to lexical-only: ${reason}`);
    }
    if (neighborContext && degradedReason === null) {
      similaritySearchResults = searchManager.expandWithNeighborContext(
        similaritySearchResults,
        neighborContext,
      );
    }
    const denseDistanceById = new Map<string, number>();
    const lexicalHitIds = degradedReason === null ? undefined : new Set<string>();
    for (const result of similaritySearchResults) {
      const id = chunkIdFromMetadata(result.metadata as Record<string, unknown>);
      if (degradedReason === null) {
        denseDistanceById.set(id, result.score);
      } else {
        lexicalHitIds?.add(id);
      }
    }
    await report({ progress: 2, total: RETRIEVE_STAGES, message: 'search complete' });
    const gateStartedAt = Date.now();
    const gate = await withSpan('kb.retrieve.gate', {
      'kb.candidates_in': similaritySearchResults.length,
    }, async (gateSpan) => {
      const decision = await applyRelevanceGate({
        query,
        taskContext,
        candidates: similaritySearchResults,
        denseDistanceById,
        lexicalHitIds,
        gateOverride,
        process: 'mcp',
      });
      gateSpan.setAttribute('kb.gate_state', decision.verdict.state);
      gateSpan.setAttribute('kb.candidates_out', decision.results.length);
      return decision;
    });
    const gateMs = Date.now() - gateStartedAt;
    similaritySearchResults = gate.results;
    await report({ progress: 3, total: RETRIEVE_STAGES, message: 'relevance gate complete' });
    emitRelevanceGateDecision({
      process: 'mcp',
      query,
      kbScope,
      searchMode,
      verdict: gate.verdict,
      taskContext,
      observability: gate.observability,
    });
    canonical.gate = canonicalGateStageRecord(gate.verdict);
    if (process.env.KB_LOG_VERBOSE?.trim() === '1') {
      logger.debug(`[${Date.now()}] Similarity search completed`);
    }
    canonical.result_count = similaritySearchResults.length;
    canonical.top_score = similaritySearchResults[0]?.score;
    canonical.top_sources = topSourcesForCanonicalLog(similaritySearchResults);
    canonical.embed_ms = timing.embed_query_ms;
    canonical.faiss_ms = timing.faiss_search_ms ?? timing.query_search_ms;
    canonical.cache = timing.query_cache_telemetry?.outcome;
    canonical.query_cache = timing.query_cache_telemetry;

    // Build a nicely formatted markdown response including the similarity score.
    const formatStartedAt = Date.now();
    let responseText = await withSpan('kb.retrieve.format', {
      'kb.result_count': similaritySearchResults.length,
    }, async () => formatRetrievalAsMarkdown(
      similaritySearchResults,
      FRONTMATTER_EXTRAS_WIRE_VISIBLE,
    ));
    if (gate.verdict.state !== 'bypassed') {
      responseText = `${responseText}\n\n${formatGateVerdictFooter(gate.verdict)}`;
    }
    if (degradedReason !== null) {
      responseText = `> _Mode: degraded lexical-only (reason: ${degradedReason}; original mode dense)._` +
        `\n\n${responseText}`;
    }
    if (lexicalCoverage !== undefined) {
      responseText = `${responseText}\n\n${formatLexicalCoverageFooter(lexicalCoverage)}`;
    }
    const degradation = degradationSummaryFields({
      degraded: degradedReason === null ? undefined : true,
      degrade_reason: degradedReason ?? undefined,
      gate: canonical.gate,
    });
    const degradedFooter = formatDegradedStagesFooter(degradation.degraded_stages);
    if (degradedFooter !== '') {
      responseText = `${responseText}\n\n${degradedFooter}`;
    }
    canonical.format_ms = Date.now() - formatStartedAt;
    const stageTiming: TimingPayload = {
      embed_query_ms: timing.embed_query_ms,
      faiss_search_ms: timing.faiss_search_ms,
      query_search_ms: timing.query_search_ms,
      post_filter_ms: timing.post_filter_ms,
      gate_ms: gateMs,
      format_ms: canonical.format_ms,
    };
    searchLatencyMetrics.record({
      mode: 'dense',
      status: 'success',
      totalMs: Date.now() - requestStartedAt,
      stageDurationsMs: searchStageDurationsFromTiming(stageTiming),
    });

    // RFC 013 M3 §4.5 + round-1 minimalist F5 — emit `model_id` on the
    // response envelope (NOT per-chunk) so an agent comparing two models
    // can attribute results when explicit model_name was passed. When
    // model_name was NOT passed, the wire format is byte-equal to 0.2.x
    // (no envelope field, no per-chunk metadata change) for back-compat.
    if (modelNameOverride !== undefined) {
      responseText = `> _Model: ${activeModelId}_\n\n${responseText}`;
    }

    const endTime = Date.now();
    if (process.env.KB_LOG_VERBOSE?.trim() === '1') {
      logger.debug(`[${endTime}] handleRetrieveKnowledge completed in ${endTime - startTime}ms`);
    }

    await report({ progress: 4, total: RETRIEVE_STAGES, message: 'response ready' });
    const content: TextContent = { type: 'text', text: responseText };
    const response = withGateVerdict({ content: [content] }, gate.verdict);
    const responseWithSummary = withDegradationSummary(response, degradation.degraded_stages);
    return withLexicalCoverage(
      withIndexStatus(degradedReason === null
        ? responseWithSummary
        : withDegradationMetadata(responseWithSummary, degradedReason), indexStatus),
      lexicalCoverage,
    );
  } catch (error: unknown) {
    const err = toError(error);
    searchLatencyMetrics.record({
      mode: 'dense',
      status: 'error',
      totalMs: Date.now() - requestStartedAt,
    });
    logger.error('Error retrieving knowledge:', err);
    if (err.stack) {
      logger.error(err.stack);
    }
    return { content: [mcpErrorContent(err)], isError: true };
  }
  }, () => canonical));
}
