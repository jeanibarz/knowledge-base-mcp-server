// Issue #1356 — SQ8 learns its per-dimension value range once, when the index
// is created. Training on only the first insert batch clips every later batch
// that falls outside that range, so training must use a sample of the whole
// corpus. Real faiss-node, deterministic vectors.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import { FaissStoreAdapter } from './faiss-store-adapter.js';
import { buildTrainingVectors } from './faiss-indexing-embeddings.js';
import { makeTempDir } from './test-support/tempdir.js';

describe('buildTrainingVectors', () => {
  it('keeps every row, row-major, when the list fits under the cap', () => {
    expect(buildTrainingVectors([[1, 2], [3, 4]], 5)).toEqual([1, 2, 3, 4]);
  });

  it('strides across the whole list instead of taking a prefix', () => {
    const rows = Array.from({ length: 100 }, (_, i) => [i, -i]);
    const out = buildTrainingVectors(rows, 10);
    expect(out).toHaveLength(20);
    expect(out[0]).toBe(0);
    expect(out[out.length - 2]).toBeGreaterThanOrEqual(90);
  });

  it('returns an empty matrix for no rows', () => {
    expect(buildTrainingVectors([], 5)).toHaveLength(0);
  });
});

describe('FaissStoreAdapter SQ8 training vectors', () => {
  const embeddings = { embedDocuments: jest.fn(), embedQuery: jest.fn() };
  const doc = (name: string) => new Document({ pageContent: name, metadata: { source: `/kb/${name}.md` } });

  async function exactMatchScore(trainingVectors: number[] | undefined): Promise<number> {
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
    const sample = buildTrainingVectors([[0.05, 0.05, 0.05, 0.05], [1, 0.9, 0.8, 1], [0, 0, 0, 0]], 10);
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

  async function buildWith(concurrency: string): Promise<{
    trainingRows: number;
    firstBatch: number;
    embedCalls: number;
    progress: number[];
    total: number;
  }> {
    process.env.KB_INDEXING_CONCURRENCY = concurrency;
    jest.resetModules();
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    const { FaissStoreAdapter: Adapter } = await import('./faiss-store-adapter.js');
    const create = jest.spyOn(Adapter, 'fromEmbeddedDocuments');
    const manager = new FaissIndexManager({
      provider: 'fake',
      modelName: `sq8-training-${concurrency}`,
      indexType: 'sq8',
    } as never);
    await manager.initialize();
    const embed = jest.spyOn(
      (manager as unknown as { embeddings: { embedDocuments: (t: string[]) => Promise<number[][]> } }).embeddings,
      'embedDocuments',
    );
    const progress: number[] = [];
    await manager.updateIndex(undefined, {
      onProgress: (p) => {
        if (p.phase === 'embed' && p.processedChunks !== undefined) progress.push(p.processedChunks);
      },
    });
    const [firstBatch, , options] = create.mock.calls[0];
    const result = {
      trainingRows: (options?.trainingVectors?.length ?? 0) / 16,
      firstBatch: firstBatch.vectors.length,
      embedCalls: embed.mock.calls.filter(([texts]) => texts.length > 1).length,
      progress,
      total: manager.getStats().totalChunks,
    };
    create.mockRestore();
    return result;
  }

  it.each(['1', '3'])('trains on vectors from every batch at concurrency %s, with progress and no re-embedding', async (c) => {
    const r = await buildWith(c);
    expect(r.total).toBe(6);
    expect(r.firstBatch).toBe(2);
    // Sample is drawn from all 6 already-embedded chunks (cap not reached).
    expect(r.trainingRows).toBe(6);
    // 3 batches of 2, each embedded exactly once.
    expect(r.embedCalls).toBe(3);
    // One event per batch embedded and one per batch inserted; the bar counts both phases.
    expect(r.progress).toHaveLength(6);
    expect(Math.max(...r.progress)).toBe(6);
  });

  it('reports 100% progress only after the last insert', async () => {
    process.env.KB_INDEXING_CONCURRENCY = '3';
    jest.resetModules();
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    const { FaissStoreAdapter: Adapter } = await import('./faiss-store-adapter.js');
    const events: string[] = [];
    const origCreate = Adapter.fromEmbeddedDocuments.bind(Adapter);
    const create = jest.spyOn(Adapter, 'fromEmbeddedDocuments').mockImplementation(async (...args) => {
      const adapter = await origCreate(...args);
      events.push('insert');
      return adapter;
    });
    const origAdd = Adapter.prototype.addEmbeddedDocuments;
    const add = jest.spyOn(Adapter.prototype, 'addEmbeddedDocuments').mockImplementation(async function (
      this: never,
      ...args
    ) {
      await origAdd.apply(this, args);
      events.push('insert');
    });
    const manager = new FaissIndexManager({ provider: 'fake', modelName: 'sq8-progress', indexType: 'sq8' } as never);
    await manager.initialize();
    await manager.updateIndex(undefined, {
      onProgress: (p) => {
        if (p.phase === 'embed' && p.processedChunks !== undefined) {
          events.push(p.processedChunks >= (p.totalChunks ?? Infinity) ? 'progress:done' : 'progress');
        }
      },
    });
    create.mockRestore();
    add.mockRestore();

    expect(events.filter((e) => e === 'insert')).toHaveLength(3);
    const lastInsert = events.lastIndexOf('insert');
    expect(events.indexOf('progress:done')).toBeGreaterThan(lastInsert - 1);
    expect(events[events.length - 1]).toBe('progress:done');
    expect(events.filter((e) => e === 'progress:done')).toHaveLength(1);
  });
});
