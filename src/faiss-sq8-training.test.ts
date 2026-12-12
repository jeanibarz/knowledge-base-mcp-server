// Issue #1356 — SQ8 learns its per-dimension value range once, when the index
// is created. Training on only the first insert batch clips every later batch
// that falls outside that range, so training must use a sample of the whole
// corpus. Real faiss-node, deterministic vectors.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import { FaissStoreAdapter } from './faiss-store-adapter.js';
import { selectTrainingSample } from './faiss-indexing-embeddings.js';
import { makeTempDir } from './test-support/tempdir.js';

describe('selectTrainingSample', () => {
  it('returns every item when the list fits under the cap', () => {
    expect(selectTrainingSample([1, 2, 3], 5)).toEqual([1, 2, 3]);
  });

  it('strides across the whole list instead of taking a prefix', () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const sample = selectTrainingSample(items, 10);
    expect(sample).toHaveLength(10);
    expect(sample[0]).toBe(0);
    expect(sample[sample.length - 1]).toBeGreaterThanOrEqual(90);
    expect(new Set(sample).size).toBe(10);
  });
});

describe('FaissStoreAdapter SQ8 training vectors', () => {
  const embeddings = { embedDocuments: jest.fn(), embedQuery: jest.fn() };
  const doc = (name: string) => new Document({ pageContent: name, metadata: { source: `/kb/${name}.md` } });

  async function exactMatchScore(trainingVectors: number[][] | undefined): Promise<number> {
    // First batch lives in [0, 0.1]; the later batch spans [0, 1].
    const narrow = { documents: [doc('narrow')], vectors: [[0.05, 0.05, 0.05, 0.05]] };
    const wide = { documents: [doc('wide')], vectors: [[1, 0.9, 0.8, 1]] };
    const adapter = await FaissStoreAdapter.fromEmbeddedDocuments(narrow, embeddings as never, {
      indexType: 'sq8',
      trainingVectors,
    });
    await adapter.addEmbeddedDocuments(wide);
    const rows = await adapter.similaritySearchUsingBestPath({
      query: 'wide',
      k: 2,
      getQueryEmbedding: async () => ({ embedding: wide.vectors[0], status: 'miss', telemetry: {} as never }),
    });
    const wideRow = rows.find(([hit]) => hit.metadata.source === '/kb/wide.md');
    expect(wideRow).toBeDefined();
    return wideRow![1];
  }

  it('clips later batches when trained on the first batch only', async () => {
    expect(await exactMatchScore(undefined)).toBeGreaterThan(0.5);
  });

  it('stores later batches accurately when trained on a corpus-wide sample', async () => {
    const sample = [[0.05, 0.05, 0.05, 0.05], [1, 0.9, 0.8, 1], [0, 0, 0, 0]];
    expect(await exactMatchScore(sample)).toBeLessThan(0.01);
  });
});

describe('FaissIndexManager SQ8 index creation', () => {
  let tmpRoot: string;
  const envBackup = { ...process.env };

  beforeAll(async () => {
    tmpRoot = await makeTempDir('kb-sq8-training-');
    const kbDir = path.join(tmpRoot, 'kbs', 'notes');
    await fsp.mkdir(kbDir, { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      await fsp.writeFile(path.join(kbDir, `n${i}.md`), `# Note ${i}\n\nunique body number ${i} about topic ${i}\n`);
    }
    process.env.KNOWLEDGE_BASES_ROOT_DIR = path.join(tmpRoot, 'kbs');
    process.env.FAISS_INDEX_PATH = path.join(tmpRoot, 'faiss');
    process.env.EMBEDDING_PROVIDER = 'fake';
    process.env.KB_FAKE_DIM = '16';
    process.env.KB_REFRESH_QUIESCE_MS = '0';
    process.env.INDEXING_BATCH_SIZE = '2';
  });

  afterAll(async () => {
    process.env = envBackup;
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('trains on vectors from every batch, not just the first', async () => {
    jest.resetModules();
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    const { FaissStoreAdapter: Adapter } = await import('./faiss-store-adapter.js');
    const create = jest.spyOn(Adapter, 'fromEmbeddedDocuments');
    const manager = new FaissIndexManager({
      provider: 'fake',
      modelName: 'sq8-training',
      indexType: 'sq8',
    } as never);
    await manager.initialize();
    await manager.updateIndex();

    expect(create).toHaveBeenCalledTimes(1);
    const [firstBatch, , options] = create.mock.calls[0];
    expect(firstBatch.vectors).toHaveLength(2);
    // First batch (2) plus the strided sample, which here is all 6 chunks.
    expect(options?.trainingVectors).toHaveLength(2 + 6);
    expect(manager.getStats().totalChunks).toBe(6);
    create.mockRestore();
  });
});
