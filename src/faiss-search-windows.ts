import {
  collapseRetrievalViewResults,
  shouldKeepForRetrievalViews,
  type RetrievalViewKind,
} from './retrieval-views.js';
import type { ScoredDocument } from './search-filters.js';
import type { SearchResultDocument } from './faiss-neighbor-context.js';

// Fetch-window sizing and result shaping for similarity search (issues #229, #882).

/**
 * Issue #229 — progressive overfetch sequence for filtered similarity search.
 *
 * The langchain FaissStore wrapper silently drops filter arguments (see PR #73
 * + #53), so KB scope, extension, path-glob, and tag filters all run as
 * post-filters after FAISS returns. Pre-#229 the manager defended against
 * filter starvation by fetching `ntotal` whenever any filter was active — a
 * full-index pass on every scoped query, even when the first 20 hits already
 * satisfied the request.
 *
 * Progressive overfetch swaps the single full pass for a short ladder of
 * increasing windows. The caller iterates `fetchK` values in order, applies
 * the post-filter after each FAISS call, and stops once at least `k` filtered
 * hits exist or FAISS has returned the whole docstore. Worst case still ends
 * at `ntotal` and preserves the #71/#73 correctness guarantee; the common
 * case terminates at the first or second rung.
 *
 * Ladder = `[max(k, 20), 4k, 16k, ntotal]` with duplicates and rungs that
 * meet or exceed `ntotal` collapsed. The floor of 20 keeps very small `k`
 * callers (e.g. `k = 1`) from probing FAISS one item at a time when a single
 * filter would otherwise reject the top hit. The geometric 4× growth caps
 * the number of attempts at four for any realistic `ntotal`.
 */
export function progressiveFetchSizes(k: number, ntotal: number): number[] {
  if (!Number.isSafeInteger(ntotal) || ntotal <= 0 || !Number.isSafeInteger(k) || k <= 0) {
    return [];
  }
  const sizes: number[] = [];
  const candidates = [Math.max(k, 20), k * 4, k * 16];
  let prev = 0;
  for (const candidate of candidates) {
    if (candidate <= prev) continue;
    if (candidate >= ntotal) break;
    sizes.push(candidate);
    prev = candidate;
  }
  sizes.push(ntotal);
  return sizes;
}

/** Over-fetch factor so retrieval-view rows do not crowd out document rows. */
export function retrievalViewFetchMultiplier(
  retrievalViews: readonly RetrievalViewKind[] | undefined,
  hasViewDocuments: boolean,
): number {
  return retrievalViews !== undefined && retrievalViews.length > 0
    ? Math.max(4, retrievalViews.length + 1)
    : (hasViewDocuments ? 4 : 1);
}

/** Applies retrieval-view filtering/collapsing to scored rows and keeps the top `k`. */
export function shapeSearchResults(
  rows: ScoredDocument[],
  k: number,
  retrievalViews: RetrievalViewKind[] | undefined,
): SearchResultDocument[] {
  const viewFiltered = rows
    .filter(([doc]) => shouldKeepForRetrievalViews(doc, retrievalViews))
    .map(([doc, score]) => ({ ...doc, score }));
  const shaped = retrievalViews !== undefined && retrievalViews.length > 0
    ? collapseRetrievalViewResults(viewFiltered)
    : viewFiltered;
  return shaped.slice(0, k);
}
