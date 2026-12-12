// `kb search --mode=hybrid` runner and query-decomposition provider wiring.

import { EXIT } from './cli-exit-codes.js';
import {
  FaissIndexManager,
  type SimilaritySearchTiming,
} from './FaissIndexManager.js';
import {
  classifyKbSearchError,
} from './search-errors-core.js';
import {
  FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  KB_EDITOR_URI,
  resolveHybridRrfWeights,
} from './config/retrieval.js';
import {
  formatRetrievalAsJson,
  formatRetrievalAsCompactTable,
  formatDegradedStagesFooter,
  formatRetrievalAsMarkdown,
  formatRetrievalAsVimgrep,
  formatRetrievalGroupedBySourceAsMarkdown,
  groupRetrievalBySource,
  type ScoredDocument,
} from './formatter.js';
import {
  runPicker,
} from './cli-search-picker.js';
import {
  withWriteLock,
} from './write-lock.js';
import {
  compactTimingPayload,
  elapsedMs,
  formatTimingFooter,
  nowMs,
  type TimingPayload,
} from './timing-core.js';
import {
  type LexicalSearchResult,
} from './lexical-index.js';
import {
  HYBRID_RRF_C,
  fuseHybridResultsWithDiagnostics,
  hybridFetchK,
  listLexicalKbs,
  runLexicalLeg,
  type HybridChunk,
  type LexicalLegResult,
} from './hybrid-retrieval.js';
import {
  applyHighRecallCandidateFilters,
  highRecallDiagnosticsToJson,
  resolveCandidatePoolK,
  type HighRecallFilterDiagnostics,
} from './high-recall-candidates.js';
import {
  applyRelevanceGate,
  emitRelevanceGateDecision,
  formatGateDroppedList,
  formatGateVerdictFooter,
} from './relevance-gate.js';
import {
  type RelevanceGateVerdict,
} from './relevance-gate-schema.js';
import {
  applyRerankerIfEnabled,
  resolveRerankerConfig,
  type RerankerConfig,
} from './reranker.js';
import {
  formatAutoModeHeader,
  type AutoSearchModeDecision,
} from './search-core.js';
import {
  canonicalGateStageRecord,
  canonicalRerankStageRecord,
  degradationSummaryFields,
  hashQuery,
} from './canonical-log.js';
import {
  createLocalLlmQueryDecomposer,
  createRuleBasedQueryDecomposer,
  defaultQueryDecompositionBudget,
  queryDecompositionTraceToJson,
  runQueryDecomposition,
  type QueryDecompositionBudget,
  type QueryDecompositionProvider,
  type QueryDecompositionTrace,
} from './query-decomposition.js';
import {
  addTimingMs,
  setLastSearchCanonicalTelemetry,
  mergeDenseTiming,
  topSourcesForCanonicalLog,
} from './cli-search-telemetry.js';
import {
  SearchArgs,
  searchFiltersFromArgs,
} from './cli-search-args.js';
import {
  DEFAULT_RUN_SEARCH_DEPS,
  RunSearchDeps,
} from './cli-search-deps.js';
import {
  createRefreshProgressReporter,
  printRefreshPreflightIfLarge,
  refreshProgressWriter,
} from './cli-search-progress.js';
import {
  buildSearchHighlightOptions,
  buildSearchHyperlinkFlag,
  buildSearchSnippetOptions,
  reportFailure,
  shouldColorizePicker,
  shouldUsePicker,
  withRetrievalViewsForIngest,
  writeSearchOutput,
} from './cli-search-output.js';
import {
  compactGateMarker,
  formatHighRecallDiagnosticsFooter,
  formatQueryDecompositionFooter,
  requestIdField,
  retrievalViewsJson,
} from './cli-search-format.js';

function createQueryDecompositionProvider(
  parsed: SearchArgs,
  budget: QueryDecompositionBudget,
): QueryDecompositionProvider {
  const fallback = createRuleBasedQueryDecomposer();
  if (parsed.decomposeProvider === 'llm') {
    return createLocalLlmQueryDecomposer(fallback, { timeoutMs: budget.timeoutMs });
  }
  return fallback;
}

export async function runHybridSearch(
  parsed: SearchArgs,
  timing: TimingPayload | null = null,
  totalStartedAt: number = nowMs(),
  autoModeDecision: AutoSearchModeDecision | null = null,
  deps: RunSearchDeps = DEFAULT_RUN_SEARCH_DEPS,
): Promise<number> {
  if (parsed.thresholdAuto || parsed.threshold !== undefined) {
    process.stderr.write('kb search: --threshold/--threshold=auto are dense-only; ignored under --mode=hybrid\n');
  }
  const query = parsed.query as string;
  const candidatePoolK = resolveCandidatePoolK(parsed.k, parsed.candidatePoolK);
  const highRecallEnabled = candidatePoolK !== null;
  const fetchK = candidatePoolK ?? hybridFetchK(parsed.k);
  const filters = searchFiltersFromArgs(parsed);

  let activeModelId: string | null = null;
  try {
    let startedAt = nowMs();
    await deps.bootstrapLayout();
    if (timing) timing.bootstrap_ms = elapsedMs(startedAt);
    startedAt = nowMs();
    activeModelId = await deps.resolveActiveModel({ explicitOverride: parsed.model, registerFirstModel: parsed.refresh });
    if (timing) timing.model_resolution_ms = elapsedMs(startedAt);
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }
  let manager: FaissIndexManager;
  try {
    const startedAt = nowMs();
    manager = await deps.loadManagerForModel(activeModelId);
    if (timing) timing.manager_load_ms = elapsedMs(startedAt);
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }
  try {
    const startedAt = nowMs();
    if (parsed.refresh) {
      await withWriteLock(manager.modelDir, async () => {
        await printRefreshPreflightIfLarge(activeModelId, manager, parsed.kb, parsed.format);
        await manager.initialize();
        await withRetrievalViewsForIngest(parsed.retrievalViews, () =>
          manager.updateIndex(parsed.kb, {
            onProgress: createRefreshProgressReporter(timing, refreshProgressWriter(parsed.verbosity)),
            force: parsed.retrievalViews !== undefined,
          }),
        );
      });
    } else {
      await deps.loadWithJsonRetry(manager);
    }
    if (timing) timing.index_load_ms = elapsedMs(startedAt);
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }
  // -- lexical leg ---------------------------------------------------------
  let lexicalKbs: Array<{ kbName: string; kbPath: string }>;
  try {
    const startedAt = nowMs();
    lexicalKbs = await (deps.listLexicalKbs ?? listLexicalKbs)(parsed.kb);
    if (timing) timing.lexical_kb_list_ms = elapsedMs(startedAt);
  } catch (err) {
    process.stderr.write(`kb search (hybrid): could not list KBs: ${(err as Error).message}\n`);
    return EXIT.INTERNAL;
  }

  let rerankConfig: RerankerConfig | null = null;
  const getRerankConfig = (): RerankerConfig => {
    if (rerankConfig === null) {
      rerankConfig = resolveRerankerConfig(process.env, parsed.rerankOverride, parsed.kb ?? null);
    }
    return rerankConfig;
  };
  const retrieveHybridCandidates = async (subquery: string, outputK = parsed.k): Promise<{
    denseResults: HybridChunk[];
    lexicalResults: LexicalSearchResult[];
    lexicalResultsRow: LexicalLegResult;
    denseDistanceById: Map<string, number>;
    lexicalHitIds: Set<string>;
    ranked: HybridChunk[];
    highRecallDiagnostics: HighRecallFilterDiagnostics | null;
  }> => {
    const denseTiming: SimilaritySearchTiming = {};
    let denseError: Error | null = null;
    const denseStartedAt = nowMs();
    const densePromise = manager
      .similaritySearch(
        subquery,
        fetchK,
        Number.POSITIVE_INFINITY,
        parsed.kb,
        filters,
        denseTiming,
        { noCache: parsed.noCache, retrievalViews: parsed.retrievalViews },
      )
      .then((rs) => {
        if (timing) {
          addTimingMs(timing, 'dense_search_ms', elapsedMs(denseStartedAt));
          mergeDenseTiming(timing, denseTiming);
        }
        return rs.map((r) => ({ pageContent: r.pageContent, metadata: r.metadata, score: r.score }));
      })
      .catch((err) => {
        denseError = err as Error;
        return [];
      });

    const lexicalStartedAt = nowMs();
    const lexicalPromise = withRetrievalViewsForIngest(parsed.retrievalViews, () =>
      (deps.runLexicalLeg ?? runLexicalLeg)({
        kbs: lexicalKbs,
        query: subquery,
        fetchK,
        refresh: parsed.refresh ? 'always' : 'when-empty',
        rankingUnit: parsed.lexicalUnit,
        filters,
        retrievalViews: parsed.retrievalViews,
        loadIndex: deps.loadLexicalIndex,
        loadFreshIndex: deps.loadFreshLexicalIndex,
        invalidateIndex: deps.invalidateLexicalIndex,
        onError: (kbName, err) => {
          process.stderr.write(`kb search (hybrid lexical leg): ${kbName} — ${err.message}\n`);
        },
      }),
    ).then((row) => {
      if (timing) addTimingMs(timing, 'lexical_search_ms', elapsedMs(lexicalStartedAt));
      return row;
    });

    const [denseResults, lexicalResultsRow] = await Promise.all([densePromise, lexicalPromise]);
    if (denseError) {
      throw denseError;
    }
    const lexicalResults = lexicalResultsRow.hits;
    const resolvedRerankConfig = getRerankConfig();
    const fusionK = highRecallEnabled
      ? fetchK
      : resolvedRerankConfig.enabled ? Math.max(outputK, resolvedRerankConfig.topN) : outputK;
    const fusionStartedAt = nowMs();
    const environmentRrfWeights = resolveHybridRrfWeights();
    const fusion = fuseHybridResultsWithDiagnostics({
      denseResults,
      lexicalResults,
      k: fusionK,
      weights: {
        dense: parsed.rrfWeights.dense ?? environmentRrfWeights.dense,
        lexical: parsed.rrfWeights.lexical ?? environmentRrfWeights.lexical,
      },
    });
    let ranked = fusion.results;
    let highRecallDiagnostics: HighRecallFilterDiagnostics | null = null;
    if (highRecallEnabled) {
      const highRecallStartedAt = nowMs();
      const highRecall = applyHighRecallCandidateFilters({
        query: subquery,
        candidates: ranked,
        k: outputK,
        candidatePoolK: fetchK,
        denseDistanceById: fusion.denseDistanceById,
        lexicalHitIds: fusion.lexicalHitIds,
      });
      ranked = highRecall.results;
      highRecallDiagnostics = highRecall.diagnostics;
      if (timing) addTimingMs(timing, 'high_recall_filter_ms', elapsedMs(highRecallStartedAt));
    }
    if (timing) addTimingMs(timing, 'fusion_ms', elapsedMs(fusionStartedAt));
    return {
      denseResults,
      lexicalResults,
      lexicalResultsRow,
      denseDistanceById: fusion.denseDistanceById,
      lexicalHitIds: fusion.lexicalHitIds,
      ranked,
      highRecallDiagnostics,
    };
  };

  let denseResults: HybridChunk[];
  let lexicalResultsRow: LexicalLegResult;
  let lexicalResults: LexicalSearchResult[];
  let ranked: HybridChunk[];
  let denseDistanceById: Map<string, number>;
  let lexicalHitIds: Set<string>;
  let highRecallDiagnostics: HighRecallFilterDiagnostics | null = null;
  let decompositionTrace: QueryDecompositionTrace | null = null;

  try {
    if (parsed.decompose) {
      const aggregateDense: HybridChunk[] = [];
      const aggregateLexical: LexicalSearchResult[] = [];
      const aggregateDenseDistanceById = new Map<string, number>();
      const aggregateLexicalHitIds = new Set<string>();
      let refreshed = 0;
      let failed = 0;
      const budget = defaultQueryDecompositionBudget(parsed.decomposeBudget);
      const provider = createQueryDecompositionProvider(parsed, budget);
      const decomposition = await runQueryDecomposition({
        query,
        k: budget.maxTotalCandidates,
        budget,
        provider,
        retrieveSubquery: async (subquery, remainingCandidateBudget) => {
          const run = await retrieveHybridCandidates(subquery, remainingCandidateBudget);
          aggregateDense.push(...run.denseResults);
          aggregateLexical.push(...run.lexicalResults);
          refreshed += run.lexicalResultsRow.refreshed;
          failed += run.lexicalResultsRow.failed;
          for (const [id, distance] of run.denseDistanceById) aggregateDenseDistanceById.set(id, distance);
          for (const id of run.lexicalHitIds) aggregateLexicalHitIds.add(id);
          return run.ranked;
        },
      });
      denseResults = aggregateDense;
      lexicalResults = aggregateLexical;
      lexicalResultsRow = { hits: aggregateLexical, refreshed, failed };
      denseDistanceById = aggregateDenseDistanceById;
      lexicalHitIds = aggregateLexicalHitIds;
      ranked = decomposition.results;
      decompositionTrace = decomposition.trace;
    } else {
      const run = await retrieveHybridCandidates(query);
      denseResults = run.denseResults;
      lexicalResults = run.lexicalResults;
      lexicalResultsRow = run.lexicalResultsRow;
      denseDistanceById = run.denseDistanceById;
      lexicalHitIds = run.lexicalHitIds;
      ranked = run.ranked;
      highRecallDiagnostics = run.highRecallDiagnostics;
    }
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }

  let resolvedRerankConfig: RerankerConfig;
  try {
    resolvedRerankConfig = getRerankConfig();
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }
  const rerankResult = await applyRerankerIfEnabled({
    query,
    results: ranked,
    k: parsed.k,
    override: parsed.rerankOverride,
    config: resolvedRerankConfig,
    process: 'cli',
    searchMode: 'hybrid',
    kbScope: parsed.kb ?? null,
  });
  ranked = rerankResult.results;
  if (timing) {
    if (rerankResult.candidatesIn > 0) {
      timing.rerank_ms = rerankResult.tookMs;
      timing.rerank_cache_hits = rerankResult.cacheHits;
      timing.rerank_candidates = rerankResult.candidatesIn;
      if (rerankResult.degraded) timing.rerank_degraded = true;
    }
    timing.total_ms = elapsedMs(totalStartedAt);
  }

  let gateVerdict: RelevanceGateVerdict;
  try {
    const gateStartedAt = nowMs();
    const gate = await applyRelevanceGate({
      query,
      taskContext: parsed.taskContext,
      candidates: ranked,
      denseDistanceById,
      lexicalHitIds,
      gateOverride: parsed.gateOverride,
      process: 'cli',
    });
    if (timing) timing.gate_ms = elapsedMs(gateStartedAt);
    ranked = gate.results;
    gateVerdict = gate.verdict;
    emitRelevanceGateDecision({
      process: 'cli',
      query,
      kbScope: parsed.kb ?? null,
      searchMode: 'hybrid',
      verdict: gateVerdict,
      observability: gate.observability,
    });
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }
  ranked = ranked.slice(0, parsed.k);
  if (parsed.neighborContext) {
    // Expand after fusion + rerank + gate so context chunks never affect ranking.
    ranked = manager.expandWithNeighborContext(ranked as never, parsed.neighborContext) as never;
  }
  const rerankStage = canonicalRerankStageRecord(rerankResult);
  const gateStage = canonicalGateStageRecord(gateVerdict);
  const degradation = degradationSummaryFields({ rerank: rerankStage, gate: gateStage });
  setLastSearchCanonicalTelemetry({
    query_sha256: hashQuery(query),
    query_len_chars: query.length,
    model_id: activeModelId,
    kb_scope: parsed.kb ?? null,
    k: parsed.k,
    search_mode: 'hybrid',
    result_count: ranked.length,
    top_score: ranked[0]?.score,
    top_sources: topSourcesForCanonicalLog(ranked as never),
    rerank: rerankStage,
    gate: gateStage,
  });
  if (timing) timing.total_ms = elapsedMs(totalStartedAt);
  if (timing && deps.onSearchTiming !== undefined) {
    deps.onSearchTiming({
      mode: 'hybrid',
      status: 'success',
      totalMs: typeof timing.total_ms === 'number' ? timing.total_ms : elapsedMs(totalStartedAt),
      timing,
    });
  }

  if (shouldUsePicker(parsed)) {
    return runPicker({ results: ranked as ScoredDocument[], color: shouldColorizePicker(parsed) });
  }

  if (parsed.format === 'json') {
    const payload = {
      mode: 'hybrid' as const,
      ...(autoModeDecision
        ? { requested_mode: 'auto' as const, auto_mode: autoModeDecision }
        : {}),
      results: formatRetrievalAsJson(
        ranked as never,
        FRONTMATTER_EXTRAS_WIRE_VISIBLE,
        KB_EDITOR_URI,
        buildSearchSnippetOptions(parsed, query),
      ),
      ...(parsed.groupBySource
        ? {
            grouped_results: groupRetrievalBySource(
              ranked as never,
              FRONTMATTER_EXTRAS_WIRE_VISIBLE,
              KB_EDITOR_URI,
              buildSearchSnippetOptions(parsed, query),
              'similarity',
            ),
          }
        : {}),
      retrievers: {
        dense: { fetched: denseResults.length, model: activeModelId },
        lexical: {
          fetched: lexicalResults.length,
          refreshed: lexicalResultsRow.refreshed,
          failed: lexicalResultsRow.failed,
          unit: parsed.lexicalUnit,
        },
      },
      rrf: { c: HYBRID_RRF_C, fetch_k: fetchK },
      ...(highRecallDiagnostics !== null
        ? { high_recall: highRecallDiagnosticsToJson(highRecallDiagnostics) }
        : {}),
      ...(decompositionTrace !== null
        ? { query_decomposition: queryDecompositionTraceToJson(decompositionTrace) }
        : {}),
      ...(retrievalViewsJson(parsed.retrievalViews) !== null
        ? { retrieval_views: retrievalViewsJson(parsed.retrievalViews) }
        : {}),
      rerank: {
        enabled: rerankResult.candidatesIn > 0,
        model: rerankResult.model,
        candidates: rerankResult.candidatesIn,
        cache_hits: rerankResult.cacheHits,
        degraded: rerankResult.degraded,
        degrade_reason: rerankResult.degradeReason,
      },
      gate_verdict: gateVerdict,
      ...degradation,
      ...(parsed.timing && timing ? { timing: compactTimingPayload(timing) } : {}),
      ...(parsed.timing && timing ? requestIdField() : {}),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (parsed.format === 'vimgrep') {
    const out = formatRetrievalAsVimgrep(ranked as never);
    if (out !== '') process.stdout.write(`${out}\n`);
  } else if (parsed.format === 'compact') {
    let output = '';
    if (autoModeDecision) {
      output += `${formatAutoModeHeader(autoModeDecision)}\n\n`;
    }
    output += `${formatRetrievalAsCompactTable(ranked as never, {
      mode: 'hybrid',
      gate: compactGateMarker(gateVerdict),
      width: process.stdout.columns,
    })}\n`;
    output += `> _Hybrid status: dense ${denseResults.length}, lexical ${lexicalResults.length} (${parsed.lexicalUnit}), refreshed ${lexicalResultsRow.refreshed}, failed ${lexicalResultsRow.failed}, RRF c=${HYBRID_RRF_C}._\n`;
    if (highRecallDiagnostics !== null) {
      output += `${formatHighRecallDiagnosticsFooter(highRecallDiagnostics)}\n`;
    }
    if (decompositionTrace !== null) {
      output += `${formatQueryDecompositionFooter(decompositionTrace)}\n`;
    }
    if (rerankResult.candidatesIn > 0) {
      const degraded = rerankResult.degraded ? '; degraded to fused order' : '';
      output += `> _Rerank: ${rerankResult.model}; rescored ${rerankResult.candidatesIn} candidate(s), cache hits ${rerankResult.cacheHits}${degraded}._\n`;
    }
    if (gateVerdict.state !== 'bypassed') {
      output += `${formatGateVerdictFooter(gateVerdict)}\n`;
    }
    const degradedFooter = formatDegradedStagesFooter(degradation.degraded_stages);
    if (degradedFooter !== '') {
      output += `${degradedFooter}\n`;
    }
    if (parsed.explain) {
      output += `${formatGateDroppedList(gateVerdict)}\n`;
    }
    if (parsed.timing && timing) {
      output += `${formatTimingFooter('Timing', timing)}\n`;
    }
    await writeSearchOutput(parsed, deps, output);
  } else {
    let output = '';
    if (autoModeDecision) {
      output += `${formatAutoModeHeader(autoModeDecision)}\n\n`;
    }
    output += `> _Mode: hybrid (RRF c=${HYBRID_RRF_C}). Stage 2 - dense + lexical; see #206._\n\n`;
    if (ranked.length === 0) {
      output += `_No matches._\n\n`;
    } else {
      const hybridMarkdownArgs = [
        FRONTMATTER_EXTRAS_WIRE_VISIBLE,
        KB_EDITOR_URI,
        buildSearchHighlightOptions(parsed, query),
        buildSearchSnippetOptions(parsed, query),
        buildSearchHyperlinkFlag(parsed),
      ] as const;
      output += `${parsed.groupBySource
        ? formatRetrievalGroupedBySourceAsMarkdown(ranked as never, ...hybridMarkdownArgs, 'similarity')
        : formatRetrievalAsMarkdown(ranked as never, ...hybridMarkdownArgs)}\n\n`;
    }
    output += `> _Hybrid status: dense fetched ${denseResults.length}, lexical fetched ${lexicalResults.length} with unit=${parsed.lexicalUnit} (refreshed ${lexicalResultsRow.refreshed}, ${lexicalResultsRow.failed} failed); fused via RRF (c=${HYBRID_RRF_C}, fetch_k=${fetchK})._\n`;
    if (highRecallDiagnostics !== null) {
      output += `${formatHighRecallDiagnosticsFooter(highRecallDiagnostics)}\n`;
    }
    if (decompositionTrace !== null) {
      output += `${formatQueryDecompositionFooter(decompositionTrace)}\n`;
    }
    if (rerankResult.candidatesIn > 0) {
      const degraded = rerankResult.degraded ? '; degraded to fused order' : '';
      output += `> _Rerank: ${rerankResult.model}; rescored ${rerankResult.candidatesIn} candidate(s), cache hits ${rerankResult.cacheHits}${degraded}._\n`;
    }
    if (gateVerdict.state !== 'bypassed') {
      output += `${formatGateVerdictFooter(gateVerdict)}\n`;
    }
    const degradedFooter = formatDegradedStagesFooter(degradation.degraded_stages);
    if (degradedFooter !== '') {
      output += `${degradedFooter}\n`;
    }
    if (parsed.explain) {
      output += `${formatGateDroppedList(gateVerdict)}\n`;
    }
    if (parsed.timing && timing) {
      output += `${formatTimingFooter('Timing', timing)}\n`;
    }
    await writeSearchOutput(parsed, deps, output);
  }

  return EXIT.OK;
}
