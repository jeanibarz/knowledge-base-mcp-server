import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const execFileAsync = promisify(execFile);
import type { Document } from '@langchain/core/documents';
import {
  HNSW_DOCSTORE_FILENAME,
  HNSW_INDEX_FILENAME,
  HnswIndexAdapter,
} from './hnsw-index-adapter.js';
import type { HnswIndexConfig } from './config/indexing.js';

const config: HnswIndexConfig = {
  m: 8,
  efConstruction: 40,
  efSearch: 20,
  metric: 'l2',
  capacityPolicy: 'resize_to_fit',
  randomSeed: 100,
};

function docs(): Document[] {
  return [
    { pageContent: 'alpha', metadata: { knowledgeBase: 'kb-a' } } as Document,
    { pageContent: 'beta', metadata: { knowledgeBase: 'kb-a' } } as Document,
    { pageContent: 'gamma', metadata: { knowledgeBase: 'kb-b' } } as Document,
  ];
}

describe('HnswIndexAdapter', () => {
  it('builds, queries, persists, and reloads a tuned HNSW index', async () => {
    const documents = docs();
    const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
      documents,
      vectors: [
        [0, 0],
        [10, 0],
        [0, 10],
      ],
    }, config);

    expect(adapter.totalVectors()).toBe(3);
    expect(adapter.vectorDimension()).toBe(2);
    expect(adapter.chunkCountsByKnowledgeBase()).toEqual({ 'kb-a': 2, 'kb-b': 1 });

    const beforeSave = await adapter.similaritySearchUsingBestPath({
      query: 'ignored',
      k: 2,
      getQueryEmbedding: async () => ({
        embedding: [0, 0],
        status: 'miss',
        telemetry: { enabled: true, outcome: 'miss', model_id: 'm', elapsed_ms: 0 },
      }),
    });
    expect(beforeSave.map(([doc]) => doc.pageContent)).toContain('alpha');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-hnsw-adapter-'));
    await adapter.save(dir);
    await expect(fsp.stat(path.join(dir, HNSW_INDEX_FILENAME))).resolves.toBeTruthy();
    await expect(fsp.stat(path.join(dir, HNSW_DOCSTORE_FILENAME))).resolves.toBeTruthy();

    const loaded = await HnswIndexAdapter.load(dir, { ...config, efSearch: 30 }, 2);
    const afterLoad = await loaded.similaritySearchUsingBestPath({
      query: 'ignored',
      k: 1,
      getQueryEmbedding: async () => ({
        embedding: [10, 0],
        status: 'miss',
        telemetry: { enabled: true, outcome: 'miss', model_id: 'm', elapsed_ms: 0 },
      }),
    });

    expect(afterLoad).toHaveLength(1);
    expect(afterLoad[0][0].pageContent).toBe('beta');
  });

  it('short-circuits anyDocument on the first match (#882)', async () => {
    const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
      documents: docs(),
      vectors: [
        [0, 0],
        [10, 0],
        [0, 10],
      ],
    }, config);

    const seen: string[] = [];
    const found = adapter.anyDocument((doc) => {
      seen.push(doc.pageContent);
      return doc.metadata?.knowledgeBase === 'kb-a';
    });

    expect(found).toBe(true);
    expect(seen).toEqual(['alpha']);
    expect(adapter.anyDocument((doc) => doc.metadata?.knowledgeBase === 'kb-missing')).toBe(false);
  });

  it('rejects dimension mismatches before mutating the index', async () => {
    const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
      documents: [docs()[0]],
      vectors: [[0, 0]],
    }, config);

    await expect(adapter.addEmbeddedDocuments({
      documents: [docs()[1]],
      vectors: [[1, 2, 3]],
    })).rejects.toThrow(/dimension mismatch/);
    expect(adapter.totalVectors()).toBe(1);
  });

  it('removes documents by rebuilding from the stored vectors, without re-embedding (#1401)', async () => {
    const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
      documents: docs(),
      vectors: [
        [0, 0],
        [10, 0],
        [0, 10],
      ],
    }, config);

    const removed = await adapter.removeDocuments((doc) => doc.pageContent === 'alpha');
    expect(removed).toBe(1);
    expect(adapter.totalVectors()).toBe(2);
    expect(adapter.docstoreDocuments().map((doc) => doc.pageContent)).toEqual(['beta', 'gamma']);

    const hits = await adapter.similaritySearchUsingBestPath({
      query: 'ignored',
      k: 1,
      getQueryEmbedding: async () => ({
        embedding: [0, 9],
        status: 'miss',
        telemetry: { enabled: true, outcome: 'miss', model_id: 'm', elapsed_ms: 0 },
      }),
    });
    expect(hits[0][0].pageContent).toBe('gamma');
    expect(await adapter.removeDocuments(() => false)).toBe(0);
  });

  it('loads hnswlib-node under unmocked Node ESM for create, load, and removeDocuments (#1557)', async () => {
    const moduleUrl = pathToFileURL(path.resolve('build/hnsw-index-adapter.js')).href;
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-hnsw-esm-'));
    try {
      const script = `
        import { HnswIndexAdapter } from ${JSON.stringify(moduleUrl)};
        const cfg = ${JSON.stringify(config)};
        const docs = [
          { pageContent: 'alpha', metadata: { knowledgeBase: 'kb-a' } },
          { pageContent: 'beta', metadata: { knowledgeBase: 'kb-a' } },
        ];
        const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
          documents: docs,
          vectors: [[0, 0], [10, 0]],
        }, cfg);
        await adapter.save(${JSON.stringify(dir)});
        const loaded = await HnswIndexAdapter.load(${JSON.stringify(dir)}, cfg, 2);
        const removed = await loaded.removeDocuments((doc) => doc.pageContent === 'alpha');
        if (removed !== 1 || loaded.totalVectors() !== 1) {
          throw new Error('Unexpected removeDocuments result: removed=' + removed + ', total=' + loaded.totalVectors());
        }
        console.log('ESM_OK');
      `;
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
      expect(stdout.trim()).toBe('ESM_OK');
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, 0, -2])(
    'returns [] without embedding or searching when k=%s (#1558)',
    async (k) => {
      const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
        documents: docs(),
        vectors: [
          [0, 0],
          [10, 0],
          [0, 10],
        ],
      }, config);
      const getQueryEmbedding = jest.fn();

      const results = await adapter.similaritySearchUsingBestPath({
        query: 'ignored',
        k,
        getQueryEmbedding,
      });

      expect(results).toEqual([]);
      expect(getQueryEmbedding).not.toHaveBeenCalled();
    },
  );

  it('counts only non-empty contextual_preface metadata per knowledge base', async () => {
    const adapter = await HnswIndexAdapter.fromEmbeddedDocuments({
      documents: [
        { pageContent: 'a', metadata: { knowledgeBase: 'alpha', contextual_preface: 'ctx' } },
        { pageContent: 'b', metadata: { knowledgeBase: 'alpha', contextual_preface: '' } },
        { pageContent: 'c', metadata: { knowledgeBase: 'beta', contextual_preface: 'ctx 2' } },
      ] as never,
      vectors: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
    }, config);

    expect(adapter.contextualPrefaceCountsByKnowledgeBase()).toEqual({
      alpha: 1,
      beta: 1,
    });
  });
});
