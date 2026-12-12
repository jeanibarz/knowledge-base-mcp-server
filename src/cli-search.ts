import * as fsp from 'fs/promises';
import { EXIT } from './cli-exit-codes.js';
import * as path from 'path';
import {
  FaissIndexManager,
  MAX_NEIGHBOR_CONTEXT_WINDOW,
  type SearchResultDocument,
  type SimilaritySearchTiming,
} from './FaissIndexManager.js';
import {
  classifyKbSearchError,
} from './search-errors-core.js';
import {
  formatRetrievalAsVimgrep,
  type ScoredDocument,
} from './formatter.js';
import {
  helpBodyLines,
  runPicker,
} from './cli-search-picker.js';
import {
  withWriteLock,
} from './write-lock.js';
import {
  type Verbosity,
} from './cli-shared.js';
import {
  elapsedMs,
  nowMs,
  type TimingPayload,
} from './timing-core.js';
import {
  resolveCandidatePoolK,
} from './high-recall-candidates.js';
import {
  applyAdvancedRetrieval,
  computeAdvancedCandidateK,
  filterAdvancedRetrievalMetadata,
  hasAdvancedRetrieval,
  type AdvancedRetrievalMetadata,
  type AdvancedRetrievalPool,
} from './advanced-retrieval.js';
import {
  applyRelevanceGate,
  emitRelevanceGateDecision,
} from './relevance-gate.js';
import {
  type RelevanceGateVerdict,
} from './relevance-gate-schema.js';
import {
  inspectTaskContext,
  resolveTaskContextArgvMax,
  resolveTaskContextPolicyMode,
  type TaskContextSource,
} from './task-context-guard.js';
import {
  chunkIdFromMetadata,
} from './rrf.js';
import {
  computeAutoThreshold,
  resolveAutoSearchMode,
  type AutoThresholdDecision,
  type EffectiveSearchMode,
} from './search-core.js';
import {
  computeStalenessWithTiming,
  setLastSearchCanonicalTelemetry,
  mergeDenseTiming,
  recordDenseSearchCanonicalTelemetry,
} from './cli-search-telemetry.js';
import {
  SearchArgs,
  hasMetadataFilter,
  hasNeighborContext,
  hasRecencyFilter,
  parseSearchArgs,
  readAllStdin,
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
  warnIfRerankIgnored,
  withRetrievalViewsForIngest,
  writeSearchOutput,
} from './cli-search-output.js';
import {
  gatherExplainEmptyDiagnostics,
} from './cli-search-explain.js';
import {
  buildDenseSearchJsonPayload,
  buildFilterSelectivityDiagnostics,
  formatDenseSearchCompactOutput,
  formatDenseSearchMarkdownOutput,
} from './cli-search-format.js';
import {
  runBatchJsonlSearch,
  validateDenseKnowledgeBase,
} from './cli-search-batch.js';
import {
  runLexicalSearch,
} from './cli-search-lexical.js';
import {
  runHybridSearch,
} from './cli-search-hybrid.js';

export {
  type SearchFormat,
  type SearchHighlightMode,
  parseSearchArgs,
  searchFiltersFromArgs,
} from './cli-search-args.js';
export {
  takeLastSearchCanonicalTelemetry,
} from './cli-search-telemetry.js';
export {
  type RunSearchDeps,
  createRunSearchDeps,
} from './cli-search-deps.js';
export {
  createRefreshProgressReporter,
  formatRefreshProgressLine,
  refreshProgressWriter,
} from './cli-search-progress.js';
export {
  extractSearchHighlightTerms,
  shouldColorizePicker,
  shouldHighlightSearchOutput,
  shouldHyperlinkSearchOutput,
  shouldUsePicker,
} from './cli-search-output.js';
export {
  type DenseSearchJsonPayloadInput,
  type DenseSearchMarkdownOutputInput,
  type FilterSelectivityDiagnostics,
  buildDenseSearchJsonPayload,
  formatDenseSearchCompactOutput,
  formatDenseSearchMarkdownOutput,
} from './cli-search-format.js';

// Keep the interactive-picker key list in the help text — and therefore in the
// generated CLI reference (docs/reference/cli.md) — sourced from the picker's
// own helpBodyLines() so the two can never drift. helpBodyLines()[0] is the
// 'Keys:' label, which the help section heading below replaces.
const SEARCH_PICKER_KEYS_HELP = helpBodyLines().slice(1).join('\n');

export const SEARCH_HELP = `kb search — semantic search across knowledge bases

Usage:
  kb search <query> [options]
  kb search --stdin [options]
  kb search --batch-jsonl [options]
  kb search <query> --refresh [options]

Default is dense (FAISS) similarity search, read-only. \`--refresh\` re-scans
KB files under a per-model write lock before searching. \`--mode=lexical\`
runs a BM25 debug surface; \`--mode=hybrid\` fuses dense + lexical via RRF.
\`--mode=auto\` currently keeps dense for prose queries and chooses hybrid for
code/path/error-token-shaped queries.

Output normally ends with a freshness footer (markdown) or staleness fields
(JSON) indicating whether the index is up-to-date relative to KB file mtimes.

Scope:
  --kb=<name>           Scope to one knowledge base. Omit to search ALL KBs.
  --model=<id>          Override the active model for this call (RFC 013).
  --since=<time>        Dense/hybrid: keep chunks whose current source-file
                        mtime is at or after this bound. Accepts durations
                        like 30d/24h or ISO dates/timestamps.
  --until=<time>        Dense/hybrid: keep chunks whose current source-file
                        mtime is at or before this bound. File mtime can
                        differ from indexed-content time on stale indexes.
  --tag=<name>          Dense/hybrid: keep only chunks whose source file has
                        the given tag in its YAML frontmatter. Repeatable;
                        multiple tags are ANDed (a chunk must carry ALL of
                        them), mirroring retrieve_knowledge.
  --extension=<ext>     Dense/hybrid: keep only chunks whose source file has
                        one of these extensions (e.g. .md, .pdf).
                        Case-insensitive; leading dot optional. Repeatable.
  --path-glob=<glob>    Dense/hybrid: keep only chunks whose KB-internal
                        relative path matches this glob (e.g. "runbooks/**").
                        The KB-name segment is stripped before matching.

Result tuning:
  --threshold=<float>   Max similarity score; lower = closer match (default 2).
  --threshold=auto      Pick a knee-based cutoff from the top-K score curve.
  --k=<int>             Top-K results (default 10).
  --candidate-pool-k=<int>
                        Hybrid-only opt-in: fetch and fuse this many dense and
                        lexical candidates before cheap duplicate/anchor/source
                        filters and final top-k/rerank.
  --decompose           Hybrid-only opt-in: decompose a multi-hop query into
                        bounded subqueries, retrieve evidence per subquery,
                        and emit a query_decomposition trace in JSON.
  --decompose-provider=rule|llm
                        Decomposition provider (default: rule). llm uses
                        KB_DECOMPOSE_LLM_ENDPOINT or KB_LLM_ENDPOINT and
                        falls back to rule on provider failure.
  --decompose-max-subqueries=<int>
  --decompose-max-iterations=<int>
  --decompose-max-candidates=<int>
  --decompose-timeout-ms=<int>
                        Explicit budgets for --decompose.
  --mode=dense|lexical|hybrid|auto
                        Retrieval mode (default: dense). \`hybrid\` fuses
                        dense + BM25 via reciprocal rank fusion (#206).
  --dense-weight=<float>
                        Hybrid RRF dense weight (default: KB_HYBRID_DENSE_WEIGHT or 1).
  --lexical-weight=<float>
                        Hybrid RRF lexical weight (default: KB_HYBRID_LEXICAL_WEIGHT or 1).
  --lexical-unit=chunk|source
                        BM25 ranking unit for lexical and hybrid modes.
                        chunk ranks each chunk; source ranks each source file
                        and returns its best matching chunk (default: chunk).
  --retrieval-views=<csv>
                        Opt in to multi-view retrieval over a view-enriched
                        index. Values: passage,section,metadata,summary,all.
                        Requires --refresh or KB_RETRIEVAL_VIEWS at ingest time
                        to create section/metadata/summary view records.
  --context-before=<n>  Include up to n preceding chunks from the same source
                        around each dense or hybrid match (0-${MAX_NEIGHBOR_CONTEXT_WINDOW}).
  --context-after=<n>   Include up to n following chunks from the same source
                        around each dense or hybrid match (0-${MAX_NEIGHBOR_CONTEXT_WINDOW}).
  --context-window=<n>  Shorthand for --context-before=n --context-after=n.
  --no-cache            Bypass the query-embedding cache for this search.
  --gate                Run the relevance gate for this call even when
                        KB_RELEVANCE_GATE is off.
  --no-gate             Bypass the relevance gate for this call.
  --rerank              Run the RFC 019 cross-encoder reranker for this call
                        (currently applies to hybrid retrieval).
  --no-rerank           Bypass the reranker for this call.
  --diverse             Rerank a bounded dense candidate pool for
                        source-aware, non-duplicative coverage.
  --anti-query=<str>    Penalize candidates close to this negative query while
                        keeping only positive-query-supported candidates.
                        May be repeated.
  --plus=<str>          Add another positive query component for exploratory
                        vector-composition-style retrieval. May be repeated.
  --minus=<str>         Add another negative query component. May be repeated.
  --task-context=<str>  Task context used by the relevance judge. Prefer
                        --task-context-file for long or prompt-like text:
                        argv is exposed in 'ps', shell history, and hooks.
  --task-context-file=<path>
                        Read task context from a UTF-8 file.
                        KB_GATE_TASK_CONTEXT_MODE=off|warn|strict controls the
                        policy (default warn): warn advises on argv exposure
                        and prompt-injection signals; strict refuses task
                        context carrying injection signals.

Output:
  --format=md|json|vimgrep|compact
                        Output format (default: md). compact prints a
                        fixed-width scan table; vimgrep prints
                        path:line:col:preview for editor quickfix flows.
  --view=compact        Alias for --format=compact.
  --format=table        Alias for --format=compact.
  --batch-jsonl         Read JSONL rows from stdin and emit one compact JSON
                        result envelope per row. Each row accepts query plus
                        optional per-row search option fields such as kb, k,
                        mode, model, threshold, no_cache, freshness,
                        group_by_source, task_context, gate, refresh, since,
                        until, and context_window.
  --group-by-source     Collapse repeated chunks from the same source file
                        in markdown output (dense and hybrid modes). With
                        \`--format=json\`, adds a \`grouped_results\`
                        field alongside raw results.
  --timing              Include elapsed milliseconds for retrieval stages.
                        For non-empty filtered dense searches, also surfaces
                        aggregate filter selectivity counters.
  --pager               Page markdown/compact output through KB_PAGER, PAGER,
                        or less -R when stdout is a TTY. On Windows, falls back
                        to more when less is not installed.
  --no-pager            Disable KB_PAGER for this search.
  --highlight=auto|always|never
                        Highlight query terms in markdown snippets with ANSI
                        emphasis. auto uses ANSI only on a TTY (default);
                        always also works through pipes; never disables it.
  --no-highlight        Alias for --highlight=never.
  --snippet[=N]         Markdown/JSON: show an N-line focused excerpt centered
                        on the densest query-term match. Default N is 5.
                        Also set via KB_SEARCH_SNIPPET=true|N.
  --full                Disable snippet mode and render full result bodies.
  --color=auto|always|never
                        Unified control for all ANSI color/emphasis output.
                        auto colorizes only on a TTY with NO_COLOR unset
                        (default); always forces color (even through a pipe and
                        over NO_COLOR); never disables it. Also set via KB_COLOR.
                        Honors the NO_COLOR standard (https://no-color.org).
                        Precedence: --color > NO_COLOR > KB_COLOR > TTY.
  --daemon              Use the local read-only daemon when available; falls
                        back to direct search when unreachable.
  --no-freshness        Skip the staleness scan and omit freshness output.
  --explain-empty       Opt-in deep diagnostics for empty results: pre/post
                        filter candidate counts, per-filter drops, scope,
                        index freshness, and the nearest non-matching
                        candidates. Has no effect when results are non-empty.
  --explain             Include relevance-gate dropped-candidate details in
                        markdown output. JSON always includes gate_verdict.

Indexing:
  --refresh             Re-scan KB files; acquires the per-model write lock.
                        If the stale delta is larger than 100 files or
                        100 MiB, prints a nonblocking refresh preflight to
                        stderr before embedding starts.

Verbosity:
  --quiet, -q           Suppress the freshness footer and refresh progress,
                        leaving only results and errors (ideal for \`| jq\`).
                        Combines with --format=json.
  --verbose, -v         Surface extra diagnostics (equivalent to --timing).

Input:
  --stdin               Read query from stdin (multi-line safe).
  -i, --interactive     Open an interactive results picker (TTY only; ignored
                        when a structured or compact format is set). See the
                        key list below; press ? inside the picker for the same.
  --help, -h            Show this help.

Interactive picker keys (-i, markdown output on a TTY):
${SEARCH_PICKER_KEYS_HELP}

Examples:
  kb search "rollback procedure"
  kb search "deploy" --kb=work --k=5
  kb search "INDEX_NOT_INITIALIZED" --mode=lexical --refresh
  kb search "retrieval benchmarks" --mode=lexical --lexical-unit=source
  kb search "INDEX_NOT_INITIALIZED" --mode=hybrid
  kb search "src/cli.ts" --mode=auto --timing
  kb search "retrieval safety" --diverse --format=json
  kb search "agent evidence" --anti-query="UI styling" --format=json
  kb search "queue triage" --plus="slow loop" --minus="frontend layout"
  kb search "rollback" --view=compact --k=20
  kb search --stdin --format=json < query.txt
  printf '%s\n' '{"query":"rollback","kb":"ops"}' | kb search --batch-jsonl
`;

/**
 * Issue #739 — fold the resolved verbosity level into the concrete output
 * knobs `runSearch` already understands. `--quiet` reuses the existing
 * `--no-freshness` lever (dropping the freshness footer / JSON staleness) and
 * silences refresh progress; `--verbose` turns on the same per-stage timing
 * diagnostics as `--timing`. An explicit `--timing`/`--no-freshness` a user
 * also passed still holds — this only tightens the defaults.
 */
function applySearchVerbosity(parsed: SearchArgs): void {
  if (parsed.verbosity === 'quiet') {
    parsed.freshness = false;
  } else if (parsed.verbosity === 'verbose') {
    parsed.timing = true;
  }
}

export async function runSearch(
  rest: string[],
  deps: RunSearchDeps = DEFAULT_RUN_SEARCH_DEPS,
): Promise<number> {
  setLastSearchCanonicalTelemetry(null);
  const totalStartedAt = nowMs();
  let parsed: SearchArgs;
  try {
    parsed = parseSearchArgs(rest);
  } catch (err) {
    process.stderr.write(`kb search: ${(err as Error).message}\n`);
    return EXIT.USAGE;
  }
  applySearchVerbosity(parsed);

  if (parsed.stdin && parsed.query === null) {
    if (parsed.batchJsonl) {
      process.stderr.write('kb search: --stdin cannot be combined with --batch-jsonl\n');
      return EXIT.USAGE;
    }
    parsed.query = await readAllStdin();
    if (parsed.query.trim() === '') {
      process.stderr.write('kb search: empty query from stdin\n');
      return EXIT.USAGE;
    }
  } else if (parsed.batchJsonl) {
    if (parsed.query !== null) {
      process.stderr.write('kb search: --batch-jsonl reads queries from stdin; do not pass <query>\n');
      return EXIT.USAGE;
    }
    if (hasAdvancedRetrieval(parsed)) {
      process.stderr.write('kb search: advanced retrieval operators are not supported with --batch-jsonl\n');
      return EXIT.USAGE;
    }
    if (parsed.interactive) {
      process.stderr.write('kb search: --interactive cannot be combined with --batch-jsonl\n');
      return EXIT.USAGE;
    }
    if (parsed.rrfWeightsExplicit) {
      process.stderr.write('kb search: --dense-weight/--lexical-weight are only supported with --mode=hybrid\n');
      return EXIT.USAGE;
    }
    return runBatchJsonlSearch(parsed, deps, totalStartedAt);
  } else if (parsed.query === null) {
    process.stderr.write('kb search: missing <query> (or use --stdin)\n');
    return EXIT.USAGE;
  }

  let taskContextSource: TaskContextSource | null = null;
  if (parsed.taskContextFile !== undefined) {
    try {
      parsed.taskContext = await fsp.readFile(parsed.taskContextFile, 'utf-8');
      taskContextSource = 'file';
    } catch (err) {
      process.stderr.write(`kb search: could not read --task-context-file: ${(err as Error).message}\n`);
      return EXIT.USAGE;
    }
  } else if (parsed.taskContext !== undefined) {
    taskContextSource = 'argv';
  }

  // Issue #412 — apply the strict/warn task-context policy before the gate
  // sees the text. Warnings are stderr-only (stdout/JSON unchanged); strict
  // mode refuses injection-signal-bearing task context with exit 2.
  if (parsed.taskContext !== undefined && taskContextSource !== null) {
    const inspection = inspectTaskContext({
      text: parsed.taskContext,
      source: taskContextSource,
      mode: resolveTaskContextPolicyMode(),
      argvMax: resolveTaskContextArgvMax(),
    });
    for (const warning of inspection.warnings) {
      process.stderr.write(`kb search: ${warning}\n`);
    }
    if (inspection.refused) {
      process.stderr.write(`kb search: ${inspection.refuseReason}\n`);
      return EXIT.USAGE;
    }
  }
  const query = parsed.query;

  if (shouldUsePicker(parsed) && !process.stdout.isTTY) {
    process.stderr.write('kb search: --interactive requires a TTY\n');
    return EXIT.USAGE;
  }

  const autoModeDecision = parsed.mode === 'auto'
    ? resolveAutoSearchMode(parsed.query)
    : null;
  const effectiveMode: EffectiveSearchMode = autoModeDecision
    ? autoModeDecision.mode
    : (parsed.mode as EffectiveSearchMode);
  const collectTiming = parsed.timing || deps.onSearchTiming !== undefined;
  const timing: TimingPayload | null = collectTiming
    ? {
        requested_mode: parsed.mode,
        effective_mode: effectiveMode,
      }
    : null;
  const effectiveParsed: SearchArgs = { ...parsed, mode: effectiveMode };
  if (effectiveMode === 'dense') {
    try {
      await validateDenseKnowledgeBase(parsed.kb, deps);
    } catch (err) {
      return reportFailure(classifyKbSearchError(err), parsed.format);
    }
  }
  if (hasNeighborContext(parsed) && effectiveMode !== 'dense' && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: neighbor context expansion is only supported with --mode=dense or --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (hasRecencyFilter(parsed) && effectiveMode !== 'dense' && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: --since/--until are only supported with --mode=dense or --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (hasMetadataFilter(parsed) && effectiveMode !== 'dense' && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: --tag/--extension/--path-glob are only supported with --mode=dense or --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (parsed.candidatePoolK !== undefined && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: --candidate-pool-k is only supported with --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (parsed.rrfWeightsExplicit && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: --dense-weight/--lexical-weight are only supported with --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (parsed.decompose && effectiveMode !== 'hybrid') {
    process.stderr.write('kb search: --decompose is only supported with --mode=hybrid\n');
    return EXIT.USAGE;
  }
  if (parsed.candidatePoolK !== undefined) {
    try {
      resolveCandidatePoolK(parsed.k, parsed.candidatePoolK);
    } catch (err) {
      process.stderr.write(`kb search: ${(err as Error).message}\n`);
      return EXIT.USAGE;
    }
  }
  if (hasAdvancedRetrieval(parsed) && effectiveMode !== 'dense') {
    process.stderr.write('kb search: advanced retrieval operators are only supported with --mode=dense\n');
    return EXIT.USAGE;
  }
  if (hasAdvancedRetrieval(parsed) && parsed.thresholdAuto) {
    process.stderr.write('kb search: --threshold=auto cannot be combined with advanced retrieval operators\n');
    return EXIT.USAGE;
  }
  if (hasAdvancedRetrieval(parsed) && parsed.interactive) {
    process.stderr.write('kb search: --interactive cannot be combined with advanced retrieval operators\n');
    return EXIT.USAGE;
  }

  if (parsed.explainEmpty && effectiveMode !== 'dense') {
    process.stderr.write(
      `kb search: --explain-empty is dense-only; ignored under --mode=${effectiveMode}\n`,
    );
  }

  if (effectiveMode === 'lexical') {
    warnIfRerankIgnored(parsed, effectiveMode);
    return runLexicalSearch(effectiveParsed, timing, totalStartedAt, autoModeDecision, deps);
  }
  if (effectiveMode === 'hybrid') {
    return runHybridSearch(effectiveParsed, timing, totalStartedAt, autoModeDecision, deps);
  }
  warnIfRerankIgnored(parsed, effectiveMode);

  try {
    const startedAt = nowMs();
    await deps.bootstrapLayout();
    if (timing) timing.bootstrap_ms = elapsedMs(startedAt);
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }

  let activeModelId: string;
  try {
    const startedAt = nowMs();
    activeModelId = await deps.resolveActiveModel({
      explicitOverride: parsed.model,
      registerFirstModel: parsed.refresh,
    });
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

  let results;
  let autoThresholdDecision: AutoThresholdDecision | null = null;
  let advancedRetrieval: AdvancedRetrievalMetadata | null = null;
  const denseTiming: SimilaritySearchTiming = {};
  const filters = searchFiltersFromArgs(parsed);
  try {
    const startedAt = nowMs();
    if (hasAdvancedRetrieval(parsed)) {
      const advanced = await runAdvancedDenseSearch({
        manager,
        query,
        parsed,
        denseTiming,
      });
      results = advanced.results;
      advancedRetrieval = advanced.metadata;
    } else if (parsed.thresholdAuto) {
      const rawResults = await manager.similaritySearch(
        query,
        parsed.k,
        Number.POSITIVE_INFINITY,
        parsed.kb,
        filters,
        denseTiming,
        { noCache: parsed.noCache, retrievalViews: parsed.retrievalViews },
      );
      autoThresholdDecision = computeAutoThreshold(rawResults.map((r) => r.score));
      results = rawResults.slice(0, autoThresholdDecision.kept);
    } else {
      results = await manager.similaritySearch(
        query,
        parsed.k,
        parsed.threshold,
        parsed.kb,
        filters,
        denseTiming,
        { noCache: parsed.noCache, retrievalViews: parsed.retrievalViews },
      );
    }
    if (parsed.neighborContext) {
      results = manager.expandWithNeighborContext(results, parsed.neighborContext);
    }
    if (timing) {
      timing.dense_search_ms = elapsedMs(startedAt);
      mergeDenseTiming(timing, denseTiming);
    }
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }

  const denseDistanceById = new Map<string, number>();
  for (const result of results) {
    denseDistanceById.set(chunkIdFromMetadata(result.metadata as Record<string, unknown>), result.score);
  }
  let gateVerdict: RelevanceGateVerdict;
  try {
    const gateStartedAt = nowMs();
    const gate = await applyRelevanceGate({
      query,
      taskContext: parsed.taskContext,
      candidates: results,
      denseDistanceById,
      gateOverride: parsed.gateOverride,
      process: 'cli',
    });
    if (timing) timing.gate_ms = elapsedMs(gateStartedAt);
    results = gate.results;
    if (advancedRetrieval !== null) {
      advancedRetrieval = filterAdvancedRetrievalMetadata(advancedRetrieval, results);
    }
    gateVerdict = gate.verdict;
    emitRelevanceGateDecision({
      process: 'cli',
      query,
      kbScope: parsed.kb ?? null,
      searchMode: effectiveMode,
      verdict: gateVerdict,
      observability: gate.observability,
    });
  } catch (err) {
    return reportFailure(classifyKbSearchError(err), parsed.format);
  }

  const filterDiagnostics =
    timing && results.length > 0
      ? buildFilterSelectivityDiagnostics({
          parsed,
          denseTiming,
        })
      : null;

  const staleness = parsed.freshness
    ? await computeStalenessWithTiming(activeModelId, parsed.kb, timing)
    : null;

  const explainEmptyDiagnostics =
    parsed.explainEmpty && results.length === 0
      ? await gatherExplainEmptyDiagnostics({
          manager,
          query,
          threshold: parsed.thresholdAuto
            ? Number.POSITIVE_INFINITY
            : parsed.threshold ?? 2,
          scopedKb: parsed.kb,
          filters: searchFiltersFromArgs(parsed),
          noCache: parsed.noCache,
          staleness,
        })
      : null;

  if (timing) timing.total_ms = elapsedMs(totalStartedAt);
  if (timing && deps.onSearchTiming !== undefined) {
    deps.onSearchTiming({
      mode: effectiveMode,
      status: 'success',
      totalMs: typeof timing.total_ms === 'number' ? timing.total_ms : elapsedMs(totalStartedAt),
      timing,
    });
  }
  recordDenseSearchCanonicalTelemetry({
    query,
    activeModelId,
    scopedKb: parsed.kb,
    k: parsed.k,
    threshold: parsed.thresholdAuto ? autoThresholdDecision?.threshold : parsed.threshold,
    searchMode: effectiveMode,
    results,
    denseTiming,
    gateVerdict,
  });

  if (shouldUsePicker(parsed)) {
    return runPicker({ results: results as ScoredDocument[], color: shouldColorizePicker(parsed) });
  }

  const outputTiming = parsed.timing ? timing : null;
  const outputFilterDiagnostics = parsed.timing ? filterDiagnostics : null;
  if (parsed.format === 'json') {
    const payload = buildDenseSearchJsonPayload({
      results,
      requestedMode: parsed.mode,
      effectiveMode,
      autoModeDecision,
      groupBySource: parsed.groupBySource,
      refreshed: parsed.refresh,
      scopedKb: parsed.kb,
      query,
      staleness,
      autoThresholdDecision,
      timing: outputTiming,
      filterDiagnostics: outputFilterDiagnostics,
      explainEmptyDiagnostics,
      gateVerdict,
      advancedRetrieval,
      queryCache: denseTiming.query_cache_telemetry,
      retrievalViews: parsed.retrievalViews,
      snippet: buildSearchSnippetOptions(parsed, query),
    });
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (parsed.format === 'vimgrep') {
    const out = formatRetrievalAsVimgrep(results);
    if (out !== '') process.stdout.write(`${out}\n`);
  } else if (parsed.format === 'compact') {
    await writeSearchOutput(parsed, deps, formatDenseSearchCompactOutput({
      results,
      mode: effectiveMode,
      staleness,
      refreshed: parsed.refresh,
      gateVerdict,
      timing: outputTiming,
      filterDiagnostics: outputFilterDiagnostics,
    }));
  } else {
    await writeSearchOutput(parsed, deps, formatDenseSearchMarkdownOutput({
      results,
      groupBySource: parsed.groupBySource,
      staleness,
      refreshed: parsed.refresh,
      scopedKb: parsed.kb,
      query,
      autoModeDecision,
      autoThresholdDecision,
      timing: outputTiming,
      filterDiagnostics: outputFilterDiagnostics,
      explainEmptyDiagnostics,
      gateVerdict,
      explain: parsed.explain,
      advancedRetrieval,
      highlight: buildSearchHighlightOptions(parsed, query),
      snippet: buildSearchSnippetOptions(parsed, query),
      hyperlink: buildSearchHyperlinkFlag(parsed),
    }));
  }

  return EXIT.OK;
}

async function runAdvancedDenseSearch(input: {
  manager: FaissIndexManager;
  query: string;
  parsed: SearchArgs;
  denseTiming: SimilaritySearchTiming;
}): Promise<{ results: SearchResultDocument[]; metadata: AdvancedRetrievalMetadata }> {
  const candidateK = computeAdvancedCandidateK(input.parsed.k);
  const pools: AdvancedRetrievalPool[] = [];
  const searchComponent = async (role: AdvancedRetrievalPool['role'], query: string): Promise<void> => {
    const results = await input.manager.similaritySearch(
      query,
      candidateK,
      input.parsed.threshold,
      input.parsed.kb,
      searchFiltersFromArgs(input.parsed),
      input.denseTiming,
      { noCache: input.parsed.noCache, retrievalViews: input.parsed.retrievalViews },
    );
    pools.push({ role, query, results });
  };

  await searchComponent('primary', input.query);
  for (const query of input.parsed.plusQueries) {
    await searchComponent('plus', query);
  }
  for (const query of input.parsed.antiQueries) {
    await searchComponent('anti_query', query);
  }
  for (const query of input.parsed.minusQueries) {
    await searchComponent('minus', query);
  }

  return applyAdvancedRetrieval(pools, {
    k: input.parsed.k,
    candidateK,
    diverse: input.parsed.diverse,
    plusQueries: input.parsed.plusQueries,
    antiQueries: input.parsed.antiQueries,
    minusQueries: input.parsed.minusQueries,
    scopedKb: input.parsed.kb,
    threshold: input.parsed.threshold,
  });
}