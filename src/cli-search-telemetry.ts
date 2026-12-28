// Canonical-log telemetry hand-off and timing helpers for `kb search`.

import {
  type SimilaritySearchTiming,
} from './search-index-adapter.js';
import {
  type ScoredDocument,
} from './formatter.js';
import {
  elapsedMs,
  nowMs,
  recordFreshnessScanTiming,
  type TimingPayload,
} from './timing-core.js';
import {
  type RelevanceGateVerdict,
} from './relevance-gate-schema.js';
import {
  computeStaleness,
  type EffectiveSearchMode,
  type Staleness,
} from './search-core.js';
import {
  canonicalGateStageRecord,
  hashQuery,
  type CanonicalLogInput,
} from './canonical-log.js';

let lastSearchCanonicalTelemetry: Partial<CanonicalLogInput> | null = null;

// Module-private state: importers cannot assign to an imported binding.
export function setLastSearchCanonicalTelemetry(value: Partial<CanonicalLogInput> | null): void {
  lastSearchCanonicalTelemetry = value;
}

// `cli.ts` wraps `runSearch()` with canonical logging and drains this after
// the command returns. Keep only redacted query fields here because daemon
// handlers can call `runSearch()` directly without that wrapper.
export function takeLastSearchCanonicalTelemetry(): Partial<CanonicalLogInput> | null {
  const out = lastSearchCanonicalTelemetry;
  lastSearchCanonicalTelemetry = null;
  return out;
}

export function mergeDenseTiming(target: TimingPayload, source: SimilaritySearchTiming): void {
  if (source.embed_query_ms !== undefined) target.embed_query_ms = source.embed_query_ms;
  if (source.faiss_search_ms !== undefined) target.faiss_search_ms = source.faiss_search_ms;
  if (source.query_search_ms !== undefined) target.query_search_ms = source.query_search_ms;
  if (source.post_filter_ms !== undefined) target.post_filter_ms = source.post_filter_ms;
  if (source.post_filter_kept !== undefined) target.post_filter_kept = source.post_filter_kept;
  if (source.total_ms !== undefined) target.dense_total_ms = source.total_ms;
  if (source.fetch_k !== undefined) target.fetch_k = source.fetch_k;
  if (source.sidecar_candidates !== undefined) target.sidecar_candidates = source.sidecar_candidates;
  if (source.sidecar_fast_path !== undefined) target.sidecar_fast_path = source.sidecar_fast_path;
  if (source.query_cache_telemetry !== undefined) {
    target.query_cache = source.query_cache_telemetry.outcome;
    target.query_cache_enabled = source.query_cache_telemetry.enabled;
    target.query_cache_model_id = source.query_cache_telemetry.model_id;
    target.query_cache_elapsed_ms = source.query_cache_telemetry.elapsed_ms;
  } else if (source.query_cache !== undefined) {
    target.query_cache = source.query_cache;
  }
}

export function recordDenseSearchCanonicalTelemetry(input: {
  query: string;
  activeModelId: string;
  scopedKb: string | undefined;
  k: number;
  threshold: number | undefined;
  searchMode: EffectiveSearchMode;
  results: ScoredDocument[];
  denseTiming: SimilaritySearchTiming;
  gateVerdict?: RelevanceGateVerdict;
}): void {
  const queryCache = input.denseTiming.query_cache_telemetry;
  lastSearchCanonicalTelemetry = {
    query_sha256: hashQuery(input.query),
    query_len_chars: input.query.length,
    model_id: input.activeModelId,
    kb_scope: input.scopedKb ?? null,
    k: input.k,
    threshold: input.threshold,
    search_mode: input.searchMode,
    result_count: input.results.length,
    top_score: input.results[0]?.score,
    top_sources: topSourcesForCanonicalLog(input.results),
    embed_ms: input.denseTiming.embed_query_ms,
    faiss_ms: input.denseTiming.faiss_search_ms ?? input.denseTiming.query_search_ms,
    cache: queryCache?.outcome,
    query_cache: queryCache,
    gate: input.gateVerdict === undefined ? undefined : canonicalGateStageRecord(input.gateVerdict),
  };
}

export function topSourcesForCanonicalLog(results: readonly ScoredDocument[]): string[] {
  const out: string[] = [];
  for (const result of results) {
    const source = (result.metadata as Record<string, unknown>).source;
    if (typeof source !== 'string') continue;
    out.push(source);
    if (out.length >= 3) break;
  }
  return out;
}

export async function computeStalenessWithTiming(
  activeModelId: string,
  scopedKb: string | undefined,
  timing: TimingPayload | null,
  compute: typeof computeStaleness = computeStaleness,
): Promise<Staleness> {
  const stalenessStartedAt = nowMs();
  const staleness = await compute(activeModelId, scopedKb);
  if (timing) {
    recordFreshnessScanTiming(timing, {
      elapsedMs: elapsedMs(stalenessStartedAt),
      ...(staleness.scan ?? {
        scope: scopedKb ? 'scoped' as const : 'global' as const,
        source: 'none' as const,
        filesScanned: 0,
        globalFiles: 0,
        ...(scopedKb ? { scopedFiles: 0 } : {}),
        kbsScanned: 0,
      }),
    });
  }
  return staleness;
}

export function addTimingMs(timing: TimingPayload, key: string, elapsed: number): void {
  const previous = timing[key];
  timing[key] = (typeof previous === 'number' ? previous : 0) + elapsed;
}
