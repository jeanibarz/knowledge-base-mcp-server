// Issue #1408 — SQ8 inserts must cost one native `index.add` call per batch,
// not one per row: every single-row SQ8 add wakes all OpenMP threads (~20 ms
// each at dim 1024), which made a 20k-chunk SQ8 build ~8x slower than flat.
// The guard counts native calls (deterministic) instead of timing them.

import { describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import { FaissStoreAdapter } from './faiss-store-adapter.js';

const DIM = 8;
const embeddings = { embedDocuments: jest.fn(), embedQuery: jest.fn() };

function vectorFor(i: number): number[] {
  return Array.from({ length: DIM }, (_, d) => Math.sin(i * 7.31 + d * 1.7));
}

function batch(start: number, size: number) {
  const ids = Array.from({ length: size }, (_, i) => start + i);
  return {
    documents: ids.map((i) => new Document({ pageContent: `doc ${i}`, metadata: { source: `/kb/${i}.md` } })),
    vectors: ids.map(vectorFor),
  };
}

type NativeIndex = { add: (v: number[]) => void; ntotal: () => number };
const nativeIndexOf = (adapter: FaissStoreAdapter): NativeIndex =>
  (adapter.getStoreForPersistence() as unknown as { index: NativeIndex }).index;

describe('FaissStoreAdapter SQ8 insert cost (#1408)', () => {
  it('issues one native add per batch regardless of batch size', async () => {
    const training = Array.from({ length: 50 }, (_, i) => vectorFor(i)).flat();
    const first = batch(0, 10);
    const adapter = await FaissStoreAdapter.fromEmbeddedDocuments(first, embeddings as never, {
      indexType: 'sq8',
      trainingVectors: training,
    });
    const index = nativeIndexOf(adapter);
    const rowsPerCall: number[] = [];
    const realAdd = index.add.bind(index);
    Object.defineProperty(index, 'add', {
      configurable: true,
      value: (v: number[]) => {
        rowsPerCall.push(v.length / DIM);
        realAdd(v);
      },
    });

    for (const size of [1, 7, 64]) {
      await adapter.addEmbeddedDocuments(batch(1000 + rowsPerCall.length * 100, size));
    }

    expect(rowsPerCall).toEqual([1, 7, 64]);
    expect(adapter.totalVectors()).toBe(10 + 1 + 7 + 64);
  });

  it('keeps sequential labels, unique ids, and docstore/mapping in insertion order', async () => {
    const first = batch(0, 3);
    const adapter = await FaissStoreAdapter.fromEmbeddedDocuments(first, embeddings as never, {
      indexType: 'sq8',
    });
    await adapter.addEmbeddedDocuments(batch(3, 4));

    const store = adapter.getStoreForPersistence() as unknown as { _mapping: Record<number, string> };
    const entries = adapter.docstoreEntries();
    expect(entries.map(([, doc]) => doc.pageContent)).toEqual(
      Array.from({ length: 7 }, (_, i) => `doc ${i}`),
    );
    expect(new Set(entries.map(([id]) => id)).size).toBe(7);
    expect(Object.keys(store._mapping).map(Number)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(Object.values(store._mapping)).toEqual(entries.map(([id]) => id));
  });

  it('rejects a vector with the wrong dimension without touching the index', async () => {
    const adapter = await FaissStoreAdapter.fromEmbeddedDocuments(batch(0, 2), embeddings as never, {
      indexType: 'sq8',
    });
    const bad = batch(2, 2);
    bad.vectors[1] = [1, 2, 3];
    await expect(adapter.addEmbeddedDocuments(bad)).rejects.toThrow(/same length as the number of dimensions/);
    expect(adapter.totalVectors()).toBe(2);
  });

  it('still builds a flat index across several batches', async () => {
    const adapter = await FaissStoreAdapter.fromEmbeddedDocuments(batch(0, 3), embeddings as never, {
      indexType: 'flat',
    });
    await adapter.addEmbeddedDocuments(batch(3, 4));
    expect(adapter.totalVectors()).toBe(7);
    expect(adapter.docstoreEntries().map(([, doc]) => doc.pageContent)).toEqual(
      Array.from({ length: 7 }, (_, i) => `doc ${i}`),
    );
  });
});
