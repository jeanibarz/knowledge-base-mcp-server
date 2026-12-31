import { randomUUID } from 'node:crypto';
import { FaissStore, type FaissLibArgs } from '@langchain/community/vectorstores/faiss';
import type { EmbeddingsInterface } from '@langchain/core/embeddings';
import type { Document } from '@langchain/core/documents';
import { embeddingText } from './contextual-preface.js';
import { resolveFaissIndexType, type FaissIndexType } from './config/indexing.js';
import type {
  EmbeddedDocumentsBatch,
  FaissSearchTimingSink,
  QueryEmbeddingLookup,
  SearchIndexAdapter,
} from './search-index-adapter.js';

export type {
  EmbeddedDocumentsBatch,
  FaissSearchTimingSink,
  QueryEmbeddingLookup,
} from './search-index-adapter.js';

type ScoredFaissDocument = [Document, number];

type FaissStoreWithEmbeddings = FaissStore & {
  embeddings: EmbeddingsInterface;
};

type FaissStoreWithVectorSearch = FaissStore & {
  similaritySearchVectorWithScore: (
    queryEmbedding: number[],
    k: number,
  ) => Promise<ScoredFaissDocument[]>;
};

type FaissIndexHandle = {
  ntotal: () => number;
  getDimension: () => number;
  isTrained?: () => boolean;
  train?: (vectors: number[]) => void;
  add: (vectors: number[]) => void;
};

// `addVectorsToStore` replicates the bookkeeping of langchain's
// `FaissStore.addVectors` (label = ntotal before the add + row; `_mapping[label]`
// = fresh uuid; `docstore.add({ [uuid]: doc })`) as of @langchain/community
// 1.1.29. `src/faiss-store-adapter-parity.test.ts` runs both paths side by side
// and fails if langchain changes that bookkeeping; update both together.
type FaissStoreInternals = FaissStore & {
  _mapping: Record<number, string>;
  docstore: { add: (texts: Record<string, Document>) => void };
};

type FaissNodeModule = {
  Index: {
    fromFactory: (dims: number, descriptor: string, metric?: number) => FaissIndexHandle;
  };
  MetricType: {
    METRIC_L2: number;
  };
};

function describeShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function assertObject(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isObject(value)) {
    throw new Error(`${label} must be an object; got ${describeShape(value)}`);
  }
}

function assertEmbeddingsSlot(store: FaissStore): asserts store is FaissStoreWithEmbeddings {
  assertObject(store, 'FAISS store');
  const candidate = store as Record<string, unknown>;
  if (!isObject(candidate.embeddings)) {
    throw new Error('FAISS store is missing an embeddings client');
  }
}

function getIndexHandle(store: FaissStore): FaissIndexHandle {
  assertObject(store, 'FAISS store');
  const index = (store as Record<string, unknown>).index;
  assertObject(index, 'FAISS store index');
  if (typeof index.ntotal !== 'function') {
    throw new Error('FAISS store index is missing ntotal()');
  }
  if (typeof index.getDimension !== 'function') {
    throw new Error('FAISS store index is missing getDimension()');
  }
  return index as FaissIndexHandle;
}

async function importFaissNode(): Promise<FaissNodeModule> {
  const mod = await import('faiss-node') as unknown as { default: FaissNodeModule };
  return mod.default;
}

function flattenVectors(vectors: readonly number[][]): number[] {
  return vectors.flatMap((vector) => vector);
}

async function createIndexForVectors(
  vectors: readonly number[][],
  indexType: FaissIndexType,
  trainingVectors?: number[],
): Promise<FaissIndexHandle | undefined> {
  const dimension = vectors[0]?.length;
  if (dimension === undefined) return undefined;
  if (indexType === 'flat') return undefined;

  const faiss = await importFaissNode();
  const index = faiss.Index.fromFactory(dimension, 'SQ8', faiss.MetricType.METRIC_L2);
  if (index.isTrained?.() === false) {
    // SQ8 learns per-dimension min/max once, at creation. Later batches that
    // fall outside that range are clipped, so callers that know the whole corpus
    // pass a flat, row-major representative sample instead of just the first batch.
    index.train?.(trainingVectors ?? flattenVectors(vectors));
  }
  return index;
}

/**
 * Inserts a whole batch into the native index with ONE `index.add` call, then
 * records ids and documents exactly as `FaissStore.addVectors` does (same
 * sequential label -> uuid mapping, same docstore entries).
 *
 * Why not `store.addVectors`: it calls `index.add(vector)` once per row. For
 * an SQ8 index each native call fans out to every OpenMP thread, which costs
 * ~20 ms per call for a single row (issue #1408), so a 20k-chunk build spent
 * minutes in thread wake-ups instead of encoding. One call per batch pays that
 * once per 64 rows.
 */
export async function addVectorsToStore(
  store: FaissStore,
  vectors: readonly number[][],
  documents: readonly Document[],
): Promise<void> {
  let nativeIndex: { add?: unknown } | undefined;
  try {
    nativeIndex = (store as { index?: { add?: unknown } }).index;
  } catch {
    // langchain's `index` getter throws until the lazily created flat index exists.
    nativeIndex = undefined;
  }
  if (typeof nativeIndex?.add !== 'function') {
    // No native index yet (the very first flat batch: langchain creates its
    // IndexFlatL2 lazily) or a lightweight unit-test stand-in. Flat adds are
    // cheap per row, so langchain's own path is fine here.
    await store.addVectors(vectors as number[][], [...documents]);
    return;
  }
  if (vectors.length === 0) return;
  if (vectors.length !== documents.length) {
    throw new Error('Vectors and documents must have the same length');
  }
  const index = getIndexHandle(store);
  const dimension = index.getDimension();
  const flat = new Array<number>(vectors.length * dimension);
  for (let row = 0; row < vectors.length; row += 1) {
    const vector = vectors[row];
    if (vector.length !== dimension) {
      throw new Error(`Vectors must have the same length as the number of dimensions (${dimension})`);
    }
    for (let col = 0; col < dimension; col += 1) {
      flat[row * dimension + col] = vector[col];
    }
  }
  const firstLabel = index.ntotal();
  const ids = documents.map(() => randomUUID());
  index.add(flat);
  const internals = store as FaissStoreInternals;
  for (let row = 0; row < ids.length; row += 1) {
    internals._mapping[firstLabel + row] = ids[row];
    internals.docstore.add({ [ids[row]]: documents[row] });
  }
}

/**
 * RFC 017 §3 — invariant check after every `addVectors` call. The FAISS
 * native `index.add()` and the in-memory `docstore.add()` are NOT a single
 * atomic operation in @langchain/community: if `docstore.add` throws
 * mid-batch (OOM, key collision, etc.), the index has the vectors and the
 * docstore doesn't. This check catches the divergence so the caller can
 * refuse to persist the staging store.
 */
function assertIndexDocstoreParity(store: FaissStore, label: string): void {
  const ntotal = getIndexHandle(store).ntotal();
  const docstoreSize = getDocstoreMap(store).size;
  if (ntotal !== docstoreSize) {
    throw new Error(
      `${label}: FAISS index/docstore divergence after batch — ntotal=${ntotal}, docstore.size=${docstoreSize}. ` +
        'This indicates a partial addVectors failure; the staging index must not be persisted.',
    );
  }
}

function getDocstoreMap(store: FaissStore): Map<string, Document> {
  assertObject(store, 'FAISS store');
  const docstore = (store as Record<string, unknown>).docstore;
  assertObject(docstore, 'FAISS store docstore');
  const docs = docstore._docs;
  if (!(docs instanceof Map)) {
    throw new Error('FAISS store docstore is missing _docs Map');
  }
  return docs as Map<string, Document>;
}

function getVectorSearch(store: FaissStore): FaissStoreWithVectorSearch['similaritySearchVectorWithScore'] | null {
  assertObject(store, 'FAISS store');
  const vectorSearch = (store as Record<string, unknown>).similaritySearchVectorWithScore;
  return typeof vectorSearch === 'function'
    ? vectorSearch as FaissStoreWithVectorSearch['similaritySearchVectorWithScore']
    : null;
}

/**
 * Small boundary around @langchain/community's FaissStore.
 *
 * FaissStore exposes several public-looking fields that are effectively
 * runtime internals for this project: `embeddings`, `index`, `docstore._docs`,
 * and the optional vector-first search method. Keep those assumptions here so
 * FaissIndexManager remains the public orchestration facade.
 */
export class FaissStoreAdapter implements SearchIndexAdapter {
  private constructor(private readonly store: FaissStore) {}

  static fromStore(store: FaissStore): FaissStoreAdapter {
    return new FaissStoreAdapter(store);
  }

  static async fromDocuments(
    documents: readonly Document[],
    embeddings: EmbeddingsInterface,
    options: { indexType?: FaissIndexType; trainingVectors?: number[] } = {},
  ): Promise<FaissStoreAdapter> {
    // RFC 017 §3 — the embedding-input text MAY differ from the docstore
    // text. When `metadata.contextual_preface` is present, `embeddingText`
    // returns `"{preface}\n\n{chunk}"`; otherwise it returns the raw chunk.
    // We pre-compute embeddings against `embeddingText(doc)` and then store
    // the documents verbatim via `addVectors` — preserving caller-visible
    // pageContent byte-identical to today while enriching the vector.
    const embedded = await FaissStoreAdapter.embedDocumentsForIndexing(documents, embeddings);
    return FaissStoreAdapter.fromEmbeddedDocuments(embedded, embeddings, options);
  }

  static async embedDocumentsForIndexing(
    documents: readonly Document[],
    embeddings: EmbeddingsInterface,
  ): Promise<EmbeddedDocumentsBatch> {
    const texts = documents.map(embeddingText);
    const vectors = await embeddings.embedDocuments(texts);
    if (vectors.length !== documents.length) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vector(s) for ${documents.length} document(s)`,
      );
    }
    return { documents, vectors };
  }

  static async fromEmbeddedDocuments(
    embedded: EmbeddedDocumentsBatch,
    embeddings: EmbeddingsInterface,
    options: { indexType?: FaissIndexType; trainingVectors?: number[] } = {},
  ): Promise<FaissStoreAdapter> {
    const indexType = options.indexType ?? resolveFaissIndexType();
    const index = await createIndexForVectors(embedded.vectors, indexType, options.trainingVectors);
    const store = new FaissStore(embeddings, { ...(index ? { index } : {}) } as FaissLibArgs);
    await addVectorsToStore(store, embedded.vectors, embedded.documents);
    // Post-batch invariant: the FaissStore.addVectors call must produce a
    // 1:1 docstore-to-vector ratio. RFC 017 §3 mandates this check to catch
    // a partial-failure where `index.add()` succeeded but `docstore.add()`
    // threw mid-batch.
    assertIndexDocstoreParity(store, 'FaissStoreAdapter.fromEmbeddedDocuments');
    return new FaissStoreAdapter(store);
  }

  /**
   * Persistence is still implemented by faiss-store-layout.ts; this is the
   * only intentional raw-store handoff left outside the adapter.
   */
  getStoreForPersistence(): FaissStore {
    return this.store;
  }

  restoreEmbeddings(embeddings: EmbeddingsInterface): void {
    assertEmbeddingsSlot(this.store);
    this.store.embeddings = embeddings;
  }

  async addDocumentsWithEmbeddings(
    documents: readonly Document[],
    embeddings: EmbeddingsInterface,
  ): Promise<void> {
    // RFC 017 §3 — embed against `embeddingText(doc)` (preface-prepended
    // when present), then call `addVectors` with the original documents.
    // The `embeddings` argument here may be an `IndexingEmbeddingDeduper`
    // (see FaissIndexManager:1062); it normalizes strings before
    // delegating, so two chunks with identical text but different prefaces
    // are now correctly different inputs and produce different vectors.
    const embedded = await FaissStoreAdapter.embedDocumentsForIndexing(documents, embeddings);
    await this.addEmbeddedDocuments(embedded);
  }

  async addEmbeddedDocuments(embedded: EmbeddedDocumentsBatch): Promise<void> {
    assertEmbeddingsSlot(this.store);
    await addVectorsToStore(this.store, embedded.vectors, embedded.documents);
    assertIndexDocstoreParity(this.store, 'FaissStoreAdapter.addEmbeddedDocuments');
  }

  async similaritySearchUsingBestPath(options: {
    query: string;
    k: number;
    timing?: FaissSearchTimingSink;
    getQueryEmbedding: () => Promise<QueryEmbeddingLookup>;
  }): Promise<ScoredFaissDocument[]> {
    // Native faiss::IndexFlat::search aborts the process with SIGABRT when
    // k <= 0, non-finite (e.g. NaN/Infinity), non-integer, or ntotal === 0
    // (mirroring HnswIndexAdapter's guard). Check `store.index?.ntotal`
    // defensively so lightweight unit-test mocks without a native index handle
    // continue to exercise the adapter.
    if (!Number.isSafeInteger(options.k) || options.k <= 0) return [];
    const indexHandle = (this.store as unknown as { index?: { ntotal?: () => number } }).index;
    if (typeof indexHandle?.ntotal === 'function' && indexHandle.ntotal() === 0) return [];
    const vectorSearch = getVectorSearch(this.store);
    if (vectorSearch === null) {
      const queryStartedAt = Date.now();
      const out = await this.store.similaritySearchWithScore(options.query, options.k);
      if (options.timing) {
        options.timing.query_cache = 'unavailable';
        options.timing.query_search_ms =
          (options.timing.query_search_ms ?? 0) + (Date.now() - queryStartedAt);
      }
      return out;
    }

    const embedStartedAt = Date.now();
    const cached = await options.getQueryEmbedding();
    if (options.timing) {
      if (options.timing.embed_query_ms === undefined) {
        options.timing.embed_query_ms = Date.now() - embedStartedAt;
      }
      if (options.timing.query_cache === undefined) {
        options.timing.query_cache = cached.status;
      }
      if (options.timing.query_cache_telemetry === undefined) {
        options.timing.query_cache_telemetry = cached.telemetry;
      }
    }

    const faissStartedAt = Date.now();
    const out = await vectorSearch.call(this.store, cached.embedding, options.k);
    if (options.timing) {
      options.timing.faiss_search_ms =
        (options.timing.faiss_search_ms ?? 0) + (Date.now() - faissStartedAt);
    }
    return out;
  }

  totalVectors(): number {
    return getIndexHandle(this.store).ntotal();
  }

  vectorDimension(): number {
    return getIndexHandle(this.store).getDimension();
  }

  docstoreDocuments(): Document[] {
    return Array.from(getDocstoreMap(this.store).values());
  }

  /**
   * Issue #882 — iterate the docstore Map's values and return on the first
   * match. Unlike `docstoreDocuments().some(...)`, this never allocates the
   * intermediate `Document[]`, so a "does any view document exist?" probe on a
   * warm daemon is allocation-free and short-circuits.
   */
  anyDocument(predicate: (doc: Document) => boolean): boolean {
    for (const doc of getDocstoreMap(this.store).values()) {
      if (predicate(doc)) return true;
    }
    return false;
  }

  /**
   * Issue #283 — emit `[docstoreId, Document]` pairs in insertion order so
   * the metadata sidecar can persist a stable id keyed by exactly what the
   * langchain docstore uses internally.
   */
  docstoreEntries(): Array<[string, Document]> {
    return Array.from(getDocstoreMap(this.store).entries());
  }

  /**
   * Issue #1401 — delete matching documents in place. `FaissStore.delete`
   * calls the native `removeIds` (flat and SQ8 indexes compact the remaining
   * vectors in order, no re-embedding) and renumbers its id mapping to match.
   */
  async removeDocuments(predicate: (doc: Document) => boolean): Promise<number> {
    const ids: string[] = [];
    for (const [id, doc] of getDocstoreMap(this.store).entries()) {
      if (predicate(doc)) ids.push(id);
    }
    if (ids.length === 0) return 0;
    await this.store.delete({ ids });
    assertIndexDocstoreParity(this.store, 'FaissStoreAdapter.removeDocuments');
    return ids.length;
  }

  chunkCountsByKnowledgeBase(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const doc of getDocstoreMap(this.store).values()) {
      const kb = doc.metadata?.knowledgeBase;
      if (typeof kb === 'string') {
        counts[kb] = (counts[kb] ?? 0) + 1;
      }
    }
    return counts;
  }

  contextualPrefaceCountsByKnowledgeBase(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const doc of getDocstoreMap(this.store).values()) {
      const kb = doc.metadata?.knowledgeBase;
      const preface = (doc.metadata as { contextual_preface?: unknown } | undefined)?.contextual_preface;
      if (typeof kb === 'string' && typeof preface === 'string' && preface.length > 0) {
        counts[kb] = (counts[kb] ?? 0) + 1;
      }
    }
    return counts;
  }
}
