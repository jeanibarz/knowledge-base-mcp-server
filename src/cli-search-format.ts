// Dense-search result formatters: JSON payload, markdown, compact table and diagnostic footers.

import {
  type SimilaritySearchTiming,
} from './search-index-adapter.js';
import {
  FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  KB_EDITOR_URI,
} from './config/retrieval.js';
import {
  formatRetrievalAsJson,
  formatRetrievalAsCompactTable,
  formatDegradedStagesFooter,
  formatRetrievalAsMarkdown,
  formatRetrievalEmptyAsMarkdown,
  formatRetrievalGroupedBySourceAsMarkdown,
  groupRetrievalBySource,
  type RetrievalHighlightOptions,
  type RetrievalSnippetOptions,
  type ScoredDocument,
} from './formatter.js';
import {
  compactTimingPayload,
  formatTimingFooter,
  type TimingPayload,
} from './timing-core.js';
import {
  type HighRecallFilterDiagnostics,
} from './high-recall-candidates.js';
import {
  hasAdvancedRetrieval,
  type AdvancedRetrievalMetadata,
} from './advanced-retrieval.js';
import {
  formatGateDroppedList,
  formatGateVerdictFooter,
} from './relevance-gate.js';
import {
  RELEVANCE_GATE_SCHEMA_VERSION,
  type RelevanceGateVerdict,
} from './relevance-gate-schema.js';
import {
  buildEmptyResultGuidance,
  type EmptyResultGuidance,
} from './cli-search-staleness.js';
import {
  explainEmptyDiagnosticsToJson,
  formatAutoModeHeader,
  formatAutoThresholdHeader,
  formatExplainEmptyDiagnosticsMarkdown,
  formatFreshnessFooter,
  hasStaleCounts,
  type AutoSearchModeDecision,
  type AutoThresholdDecision,
  type EffectiveSearchMode,
  type ExplainEmptyDiagnostics,
  type SearchMode,
  type Staleness,
} from './search-core.js';
import {
  canonicalGateStageRecord,
  currentCliRequestIdForOutput,
  degradationSummaryFields,
} from './canonical-log.js';
import type {
  QueryCacheTelemetry,
} from './query-cache.js';
import {
  type RetrievalViewKind,
} from './retrieval-views.js';
import {
  type QueryDecompositionTrace,
} from './query-decomposition.js';
import {
  SearchArgs,
  hasRecencyFilter,
} from './cli-search-args.js';

export function retrievalViewsJson(views: readonly RetrievalViewKind[] | undefined): Record<string, unknown> | null {
  return views !== undefined && views.length > 0
    ? { enabled: true, views, collapsed: true }
    : null;
}

export interface FilterSelectivityDiagnostics {
  schemaVersion: 'kb.search.filter-diagnostics.v1';
  fetchK: number | null;
  sidecarCandidates: number | null;
  sidecarFastPath: SimilaritySearchTiming['sidecar_fast_path'] | null;
  postFilterKept: number | null;
  postFilterMs: number | null;
}

export function buildFilterSelectivityDiagnostics(input: {
  parsed: SearchArgs;
  denseTiming: SimilaritySearchTiming;
}): FilterSelectivityDiagnostics | null {
  if (!input.parsed.timing) return null;
  if (hasAdvancedRetrieval(input.parsed)) return null;
  if (!hasFilterSelectivitySurface(input.parsed, input.denseTiming)) return null;
  return {
    schemaVersion: 'kb.search.filter-diagnostics.v1',
    fetchK: input.denseTiming.fetch_k ?? null,
    sidecarCandidates: input.denseTiming.sidecar_candidates ?? null,
    sidecarFastPath: input.denseTiming.sidecar_fast_path ?? null,
    postFilterKept: input.denseTiming.post_filter_kept ?? null,
    postFilterMs: input.denseTiming.post_filter_ms ?? null,
  };
}

function hasFilterSelectivitySurface(
  parsed: SearchArgs,
  denseTiming: SimilaritySearchTiming,
): boolean {
  return (
    typeof parsed.kb === 'string' && parsed.kb.length > 0
  ) || hasRecencyFilter(parsed)
    || denseTiming.sidecar_candidates !== undefined
    || denseTiming.sidecar_fast_path !== undefined
    || denseTiming.post_filter_kept !== undefined;
}

export interface DenseSearchJsonPayloadInput {
  results: ScoredDocument[];
  requestedMode: SearchMode;
  effectiveMode: EffectiveSearchMode;
  autoModeDecision: AutoSearchModeDecision | null;
  groupBySource: boolean;
  refreshed: boolean;
  scopedKb: string | undefined;
  /** Original user query; embedded in the issue #335 empty-result refresh-command suggestion. */
  query?: string;
  staleness: Staleness | null;
  autoThresholdDecision: AutoThresholdDecision | null;
  timing: TimingPayload | null;
  filterDiagnostics?: FilterSelectivityDiagnostics | null;
  /** Issue #328 — opt-in deep diagnostics for an empty result set. Ignored when results is non-empty. */
  explainEmptyDiagnostics?: ExplainEmptyDiagnostics | null;
  gateVerdict?: RelevanceGateVerdict;
  advancedRetrieval?: AdvancedRetrievalMetadata | null;
  queryCache?: QueryCacheTelemetry;
  retrievalViews?: RetrievalViewKind[];
  snippet?: RetrievalSnippetOptions;
}

export function buildDenseSearchJsonPayload(input: DenseSearchJsonPayloadInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    results: formatRetrievalAsJson(
      input.results,
      FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      KB_EDITOR_URI,
      input.snippet,
    ),
  };
  if (input.requestedMode === 'auto') {
    payload.mode = input.effectiveMode;
    payload.requested_mode = 'auto';
    payload.auto_mode = input.autoModeDecision;
  }
  if (input.groupBySource) {
    payload.grouped_results = groupRetrievalBySource(
      input.results,
      FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      KB_EDITOR_URI,
      input.snippet,
    );
  }
  Object.assign(payload, buildFreshnessJsonFields(input));
  const emptyGuidance = computeEmptyResultGuidance(input);
  if (emptyGuidance?.json) {
    payload.empty_result_guidance = emptyGuidance.json;
  }
  if (input.results.length === 0 && input.explainEmptyDiagnostics) {
    payload.empty_result_diagnostics = explainEmptyDiagnosticsToJson(input.explainEmptyDiagnostics);
  }
  if (input.results.length > 0 && input.filterDiagnostics) {
    payload.filter_diagnostics = filterSelectivityDiagnosticsToJson(input.filterDiagnostics);
  }
  if (input.autoThresholdDecision !== null) {
    payload.auto_threshold = {
      threshold: input.autoThresholdDecision.threshold,
      knee_index: input.autoThresholdDecision.kneeIndex,
      kept: input.autoThresholdDecision.kept,
    };
  }
  const gateVerdict = input.gateVerdict ?? defaultBypassedGateVerdict(input.results.length);
  payload.gate_verdict = gateVerdict;
  Object.assign(payload, degradationSummaryFields({ gate: canonicalGateStageRecord(gateVerdict) }));
  if (input.advancedRetrieval !== undefined && input.advancedRetrieval !== null) {
    payload.advanced_retrieval = input.advancedRetrieval;
  }
  if (input.queryCache !== undefined) {
    payload.query_cache = input.queryCache;
  }
  const retrievalViews = retrievalViewsJson(input.retrievalViews);
  if (retrievalViews !== null) payload.retrieval_views = retrievalViews;
  if (input.timing) {
    payload.timing = compactTimingPayload(input.timing);
    const requestId = currentCliRequestIdForOutput();
    if (requestId !== undefined) payload.request_id = requestId;
  }
  return payload;
}

function computeEmptyResultGuidance(input: {
  results: ScoredDocument[];
  refreshed: boolean;
  scopedKb: string | undefined;
  query?: string;
  staleness: Staleness | null;
}): EmptyResultGuidance | null {
  if (input.results.length > 0) return null;
  if (input.staleness === null) return null;
  return buildEmptyResultGuidance({
    query: input.query ?? '',
    scopedKb: input.scopedKb,
    refreshed: input.refreshed,
    staleness: {
      indexMtime: input.staleness.indexMtime,
      scoped: {
        modifiedFiles: input.staleness.scope?.modifiedFiles ?? input.staleness.modifiedFiles,
        newFiles: input.staleness.scope?.newFiles ?? input.staleness.newFiles,
      },
      global: input.staleness.scope
        ? {
            modifiedFiles: input.staleness.global?.modifiedFiles ?? 0,
            newFiles: input.staleness.global?.newFiles ?? 0,
          }
        : null,
    },
  });
}

function buildFreshnessJsonFields(input: DenseSearchJsonPayloadInput): Record<string, unknown> {
  const { refreshed, scopedKb, staleness } = input;
  if (staleness === null) return { freshness_omitted: true };

  const effectiveCounts = refreshed
    ? { modifiedFiles: 0, newFiles: 0 }
    : { modifiedFiles: staleness.modifiedFiles, newFiles: staleness.newFiles };
  const globalCounts = staleness.global ?? {
    modifiedFiles: staleness.modifiedFiles,
    newFiles: staleness.newFiles,
  };
  const scopedCounts = staleness.scope
    ? {
        modifiedFiles: refreshed ? 0 : staleness.scope.modifiedFiles,
        newFiles: refreshed ? 0 : staleness.scope.newFiles,
      }
    : null;
  const globalCountsForPayload = refreshed && !scopedKb
    ? { modifiedFiles: 0, newFiles: 0 }
    : globalCounts;

  return {
    index_mtime: staleness.indexMtime,
    stale: hasStaleCounts(effectiveCounts),
    modified_files: effectiveCounts.modifiedFiles,
    new_files: effectiveCounts.newFiles,
    global_stale: hasStaleCounts(globalCountsForPayload),
    global_modified_files: globalCountsForPayload.modifiedFiles,
    global_new_files: globalCountsForPayload.newFiles,
    ...(staleness.scope && scopedCounts
      ? {
          scope: {
            kb: staleness.scope.kb,
            stale: hasStaleCounts(scopedCounts),
            modified_files: scopedCounts.modifiedFiles,
            new_files: scopedCounts.newFiles,
          },
        }
      : {}),
  };
}

export interface DenseSearchMarkdownOutputInput {
  results: ScoredDocument[];
  groupBySource: boolean;
  staleness: Staleness | null;
  refreshed: boolean;
  scopedKb?: string;
  /** Original user query; embedded in the issue #335 empty-result refresh-command suggestion. */
  query?: string;
  autoModeDecision: AutoSearchModeDecision | null;
  autoThresholdDecision: AutoThresholdDecision | null;
  timing: TimingPayload | null;
  filterDiagnostics?: FilterSelectivityDiagnostics | null;
  /** Issue #328 — opt-in deep diagnostics block, rendered only when results is empty. */
  explainEmptyDiagnostics?: ExplainEmptyDiagnostics | null;
  gateVerdict?: RelevanceGateVerdict;
  explain?: boolean;
  advancedRetrieval?: AdvancedRetrievalMetadata | null;
  highlight?: RetrievalHighlightOptions;
  snippet?: RetrievalSnippetOptions;
  /** Issue #976 — OSC-8 hyperlinks around markdown source paths; TTY/NO_COLOR-gated. */
  hyperlink?: boolean;
}

export function formatDenseSearchMarkdownOutput(input: DenseSearchMarkdownOutputInput): string {
  let output = '';
  if (input.autoModeDecision !== null) {
    output += `${formatAutoModeHeader(input.autoModeDecision)}\n\n`;
  }
  if (input.autoThresholdDecision !== null) {
    output += `${formatAutoThresholdHeader(input.autoThresholdDecision)}\n\n`;
  }
  const emptyGuidance = computeEmptyResultGuidance({
    results: input.results,
    refreshed: input.refreshed,
    scopedKb: input.scopedKb,
    query: input.query,
    staleness: input.staleness,
  });
  const inlineEmptyGuidance = emptyGuidance?.markdown ?? null;
  let md: string;
  if (input.results.length === 0 && inlineEmptyGuidance !== null) {
    md = formatRetrievalEmptyAsMarkdown(inlineEmptyGuidance);
  } else if (input.groupBySource) {
    md = formatRetrievalGroupedBySourceAsMarkdown(
      input.results,
      FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      KB_EDITOR_URI,
      input.highlight,
      input.snippet,
      input.hyperlink,
    );
  } else {
    md = formatRetrievalAsMarkdown(
      input.results,
      FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      KB_EDITOR_URI,
      input.highlight,
      input.snippet,
      input.hyperlink,
    );
  }
  output += `${md}\n\n`;
  if (input.results.length === 0 && input.explainEmptyDiagnostics) {
    output += `${formatExplainEmptyDiagnosticsMarkdown(input.explainEmptyDiagnostics)}\n\n`;
  }
  if (input.staleness !== null && inlineEmptyGuidance === null) {
    // Suppress the trailing footer when the inline empty-result block already
    // includes the refresh command + stale counts — operators shouldn't see
    // the same suggestion twice (issue #335).
    output += `${formatFreshnessFooter(input.staleness, input.refreshed)}\n`;
  }
  if (input.advancedRetrieval !== undefined && input.advancedRetrieval !== null) {
    output += `${formatAdvancedRetrievalFooter(input.advancedRetrieval)}\n`;
  }
  if (input.results.length > 0 && input.filterDiagnostics) {
    output += `${formatFilterSelectivityDiagnosticsFooter(input.filterDiagnostics)}\n`;
  }
  const gateVerdict = input.gateVerdict ?? defaultBypassedGateVerdict(input.results.length);
  if (gateVerdict.state !== 'bypassed') {
    output += `${formatGateVerdictFooter(gateVerdict)}\n`;
  }
  const degradedFooter = formatDegradedStagesFooter(
    degradationSummaryFields({ gate: canonicalGateStageRecord(gateVerdict) }).degraded_stages,
  );
  if (degradedFooter !== '') {
    output += `${degradedFooter}\n`;
  }
  if (input.explain) {
    output += `${formatGateDroppedList(gateVerdict)}\n`;
  }
  if (input.timing) {
    output += `${formatTimingFooter('Timing', input.timing)}\n`;
  }
  return output;
}

function formatAdvancedRetrievalFooter(metadata: AdvancedRetrievalMetadata): string {
  const positives = metadata.query_components
    .filter((component) => component.role === 'primary' || component.role === 'plus')
    .length;
  const negatives = metadata.query_components.length - positives;
  const scope = metadata.constraints.kb ? `, kb=${metadata.constraints.kb}` : '';
  return `> _Advanced retrieval: ${metadata.mode}; candidates ${metadata.candidate_pool_k}; ` +
    `${positives} positive component(s), ${negatives} negative component(s)${scope}; ` +
    'positive-support constrained._';
}

export function formatDenseSearchCompactOutput(input: {
  results: ScoredDocument[];
  mode: EffectiveSearchMode;
  staleness: Staleness | null;
  refreshed: boolean;
  gateVerdict?: RelevanceGateVerdict;
  timing: TimingPayload | null;
  filterDiagnostics?: FilterSelectivityDiagnostics | null;
  width?: number;
}): string {
  let output = `${formatRetrievalAsCompactTable(input.results, {
    mode: input.mode,
    gate: compactGateMarker(input.gateVerdict),
    width: input.width ?? process.stdout.columns,
  })}\n`;
  if (input.staleness !== null) {
    output += `${formatFreshnessFooter(input.staleness, input.refreshed)}\n`;
  }
  const gateVerdict = input.gateVerdict ?? defaultBypassedGateVerdict(input.results.length);
  if (gateVerdict.state !== 'bypassed') {
    output += `${formatGateVerdictFooter(gateVerdict)}\n`;
  }
  const degradedFooter = formatDegradedStagesFooter(
    degradationSummaryFields({ gate: canonicalGateStageRecord(gateVerdict) }).degraded_stages,
  );
  if (degradedFooter !== '') {
    output += `${degradedFooter}\n`;
  }
  if (input.results.length > 0 && input.filterDiagnostics) {
    output += `${formatFilterSelectivityDiagnosticsFooter(input.filterDiagnostics)}\n`;
  }
  if (input.timing) {
    output += `${formatTimingFooter('Timing', input.timing)}\n`;
  }
  return output;
}

export function compactGateMarker(gateVerdict: RelevanceGateVerdict | undefined): 'bypassed' | 'kept' {
  if (gateVerdict === undefined || gateVerdict.state === 'bypassed') return 'bypassed';
  return 'kept';
}

function filterSelectivityDiagnosticsToJson(
  diagnostics: FilterSelectivityDiagnostics,
): Record<string, unknown> {
  return {
    schema_version: diagnostics.schemaVersion,
    fetch_k: diagnostics.fetchK,
    sidecar_candidates: diagnostics.sidecarCandidates,
    sidecar_fast_path: diagnostics.sidecarFastPath,
    post_filter_kept: diagnostics.postFilterKept,
    post_filter_ms: diagnostics.postFilterMs,
  };
}

function formatFilterSelectivityDiagnosticsFooter(
  diagnostics: FilterSelectivityDiagnostics,
): string {
  const fields = [
    ['fetch_k', diagnostics.fetchK],
    ['sidecar_candidates', diagnostics.sidecarCandidates],
    ['sidecar_fast_path', diagnostics.sidecarFastPath],
    ['post_filter_kept', diagnostics.postFilterKept],
    ['post_filter_ms', diagnostics.postFilterMs],
  ]
    .filter((entry): entry is [string, string | number] => entry[1] !== null)
    .map(([key, value]) => `${key}=${formatFilterDiagnosticValue(key, value)}`);
  const body = fields.length > 0 ? fields.join(', ') : 'no aggregate counters';
  return `> _Filter diagnostics: ${body}._`;
}

function formatFilterDiagnosticValue(key: string, value: string | number): string {
  if (typeof value === 'number' && key.endsWith('_ms')) return `${Math.round(value)}ms`;
  return String(value);
}

export function formatHighRecallDiagnosticsFooter(diagnostics: HighRecallFilterDiagnostics): string {
  const removed = Object.entries(diagnostics.reasonCounts)
    .filter(([, count]) => count > 0)
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
  const removedText = removed === '' ? 'no removals' : removed;
  const relaxed = diagnostics.anchorFilterRelaxed ? '; anchor filter relaxed' : '';
  return `> _High-recall candidates: pool=${diagnostics.candidatePoolK}, ` +
    `pre=${diagnostics.preFilterCount}, post=${diagnostics.postFilterCount}, ` +
    `${removedText}, neighbor_matches=${diagnostics.neighborExpansionMatches}${relaxed}._`;
}

export function formatQueryDecompositionFooter(trace: QueryDecompositionTrace): string {
  const missing = trace.missingAspects.length === 0
    ? ''
    : `, missing=${trace.missingAspects.length}`;
  return `> _Query decomposition: provider=${trace.provider}, ` +
    `calls=${trace.retrievalCalls}, evidence=${trace.evidence.length}, ` +
    `stop=${trace.stopReason}${missing}._`;
}

/** `{ request_id }` when this invocation has a canonical id to show, else `{}`. */
export function requestIdField(): { request_id?: string } {
  const requestId = currentCliRequestIdForOutput();
  return requestId === undefined ? {} : { request_id: requestId };
}

function defaultBypassedGateVerdict(count: number): RelevanceGateVerdict {
  return {
    schema_version: RELEVANCE_GATE_SCHEMA_VERSION,
    state: 'bypassed',
    low_confidence: false,
    input_count: count,
    output_count: count,
    dropped: [],
    judge: { status: 'not-run', reason: 'gate disabled' },
    empty_verdict_enabled: false,
  };
}
