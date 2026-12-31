import type { Document } from '@langchain/core/documents';
import type { QueryCacheLookupStatus, QueryCacheTelemetry } from './query-cache.js';

export type ScoredIndexDocument = [Document, number];

export interface FaissSearchTimingSink {
  embed_query_ms?: number;
  query_cache?: QueryCacheLookupStatus | 'unavailable';
  query_cache_telemetry?: QueryCacheTelemetry;
  faiss_search_ms?: number;
  query_search_ms?: number;
}

export interface SimilaritySearchTiming extends FaissSearchTimingSink {
  post_filter_ms?: number;
  post_filter_kept?: number;
  total_ms?: number;
  fetch_k?: number;
  /**
   * Issue #283 — outcome of the metadata-sidecar predicate-pushdown
   * fast-path. `unused` means the active filter did not benefit from the
   * sidecar; `missing`/`stale` mean the sidecar did not exist or did not
   * match `ntotal` (post-filter ladder ran). `hit` means the fast-path
   * served the query without falling back. `miss_underflow` means we
   * tried the fast-path but the targeted fetchK did not yield enough
   * filtered hits and we fell through to the ladder.
   */
  sidecar_fast_path?: 'hit' | 'unused' | 'missing' | 'stale' | 'miss_underflow' | 'short_circuit';
  sidecar_candidates?: number;
}

export interface QueryEmbeddingLookup {
  embedding: number[];
  status: QueryCacheLookupStatus;
  telemetry: QueryCacheTelemetry;
}

export interface EmbeddedDocumentsBatch {
  documents: readonly Document[];
  vectors: number[][];
}

export interface SearchIndexAdapter {
  addEmbeddedDocuments(embedded: EmbeddedDocumentsBatch): Promise<void>;
  similaritySearchUsingBestPath(options: {
    query: string;
    k: number;
    timing?: FaissSearchTimingSink;
    getQueryEmbedding: () => Promise<QueryEmbeddingLookup>;
  }): Promise<ScoredIndexDocument[]>;
  totalVectors(): number;
  vectorDimension(): number;
  docstoreDocuments(): Document[];
  /**
   * Issue #882 — lazily scan docstore entries and short-circuit on the first
   * match, without materializing a full `Document[]` copy. Callers that only
   * need "does any document satisfy `predicate`?" must prefer this over
   * `docstoreDocuments().some(...)` so a warm daemon does not allocate (and GC)
   * a full corpus copy per query.
   */
  anyDocument(predicate: (doc: Document) => boolean): boolean;
  docstoreEntries(): Array<[string, Document]>;
  chunkCountsByKnowledgeBase(): Record<string, number>;
  /**
   * Count documents carrying a non-empty `metadata.contextual_preface` per KB.
   * Optional so minimal mock adapters in tests need not implement it.
   */
  contextualPrefaceCountsByKnowledgeBase?(): Record<string, number>;
  /**
   * Issue #1401 — remove every document matching `predicate` together with its
   * stored vector, WITHOUT re-embedding anything. Surviving vectors keep their
   * values and relative order. In-memory only; the caller persists afterwards.
   * Returns the number of documents removed.
   */
  removeDocuments(predicate: (doc: Document) => boolean): Promise<number>;
}
