// Guards the copy of langchain's `FaissStore.addVectors` bookkeeping inside
// `addVectorsToStore` (@langchain/community 1.1.29). Both paths get identical
// batches (two, then one after a save/load round trip); uuids are random, so
// ids are compared through the documents they point at.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import { FaissStore } from '@langchain/community/vectorstores/faiss';
import faiss from 'faiss-node';
import { addVectorsToStore } from './faiss-store-adapter.js';
import { makeTempDir } from './test-support/tempdir.js';

const DIM = 8;
const embeddings = { embedDocuments: async () => [], embedQuery: async () => [] } as never;

const vec = (i: number): number[] => Array.from({ length: DIM }, (_, d) => Math.sin(i * 3.17 + d * 0.9) + (i % 5) * 0.1);
const batch = (start: number, size: number) => {
  const ids = Array.from({ length: size }, (_, i) => start + i);
  return {
    vectors: ids.map(vec),
    docs: ids.map((i) => new Document({ pageContent: `doc ${i}`, metadata: { source: `/kb/${i}.md`, n: i } })),
  };
};

type Internals = {
  _mapping: Record<number, string>;
  docstore: { _docs: Map<string, Document> };
  index: { ntotal: () => number };
};

function newStore(kind: 'flat' | 'sq8'): FaissStore {
  if (kind === 'flat') return new FaissStore(embeddings, {});
  const index = faiss.Index.fromFactory(DIM, 'SQ8', faiss.MetricType.METRIC_L2);
  index.train(Array.from({ length: 40 }, (_, i) => vec(i)).flat());
  return new FaissStore(embeddings, { index } as never);
}

async function reload(store: FaissStore, dir: string): Promise<FaissStore> {
  await store.save(dir);
  const [entries, mapping] = JSON.parse(await fsp.readFile(path.join(dir, 'docstore.json'), 'utf8'));
  const { SynchronousInMemoryDocstore } = await import('@langchain/community/stores/doc/in_memory');
  return new FaissStore(embeddings, {
    index: faiss.Index.read(path.join(dir, 'faiss.index')),
    docstore: new SynchronousInMemoryDocstore(new Map(entries)),
    mapping,
  } as never);
}

// Label-ordered view that does not depend on the random uuids.
function snapshot(store: FaissStore) {
  const s = store as unknown as Internals;
  const labels = Object.keys(s._mapping).map(Number).sort((a, b) => a - b);
  return {
    ntotal: s.index.ntotal(),
    labels,
    docs: labels.map((l) => {
      const d = s.docstore._docs.get(s._mapping[l])!;
      return { pageContent: d.pageContent, metadata: d.metadata };
    }),
    docstoreSize: s.docstore._docs.size,
  };
}

async function search(store: FaissStore, q: number) {
  const s = store as unknown as Internals;
  const hits = await (store as unknown as {
    similaritySearchVectorWithScore: (v: number[], k: number) => Promise<Array<[Document, number]>>;
  }).similaritySearchVectorWithScore(vec(q), 5);
  return hits.map(([d, score]) => [d.pageContent, score] as const).concat(
    [['size', s.index.ntotal()] as never],
  );
}

describe('addVectorsToStore matches langchain FaissStore.addVectors', () => {
  let tmp: string;
  beforeAll(async () => {
    tmp = await makeTempDir('kb-parity-');
  });
  afterAll(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it.each(['flat', 'sq8'] as const)('%s: same mapping, docstore, ntotal and search results', async (kind) => {
    let ref = newStore(kind);
    let ours = newStore(kind);
    // Flat stores have no native index until the first add; seed both through langchain.
    const first = batch(0, 5);
    await ref.addVectors(first.vectors, first.docs);
    await ours.addVectors(first.vectors, first.docs);

    const second = batch(5, 7);
    await ref.addVectors(second.vectors, second.docs);
    await addVectorsToStore(ours, second.vectors, second.docs);

    ref = await reload(ref, path.join(tmp, `${kind}-ref`));
    ours = await reload(ours, path.join(tmp, `${kind}-ours`));

    const third = batch(12, 9);
    await ref.addVectors(third.vectors, third.docs);
    await addVectorsToStore(ours, third.vectors, third.docs);

    const expected = snapshot(ref);
    expect(expected.ntotal).toBe(21);
    expect(snapshot(ours)).toEqual(expected);
    const oursMapping = (ours as unknown as Internals)._mapping;
    const refMapping = (ref as unknown as Internals)._mapping;
    expect(new Set(Object.values(oursMapping)).size).toBe(21);
    expect(Object.keys(oursMapping)).toEqual(Object.keys(refMapping));
    for (const q of [0, 8, 20, 33]) {
      expect(await search(ours, q)).toEqual(await search(ref, q));
    }
  });
});
