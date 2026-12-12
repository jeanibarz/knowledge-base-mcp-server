import { FaissStoreAdapter } from './faiss-store-adapter.js';
import { HnswIndexAdapter } from './hnsw-index-adapter.js';

// Save-path helper: narrows the manager's search adapter to the raw FAISS
// store `saveFaissStoreAtomic` persists.

export function resolveFaissStoreForPersistence(
  faissIndex: unknown,
): ReturnType<FaissStoreAdapter['getStoreForPersistence']> {
  const candidate = faissIndex as
    | FaissStoreAdapter
    | HnswIndexAdapter
    | ReturnType<FaissStoreAdapter['getStoreForPersistence']>
    | null;
  if (candidate instanceof HnswIndexAdapter) {
    throw new Error('atomicSave called with a HNSW adapter for FAISS index type');
  }
  if (candidate instanceof FaissStoreAdapter) {
    return candidate.getStoreForPersistence();
  }
  if (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as { save?: unknown }).save === 'function'
  ) {
    return candidate as ReturnType<FaissStoreAdapter['getStoreForPersistence']>;
  }
  throw new Error('atomicSave called with a non-FAISS adapter for FAISS index type');
}
