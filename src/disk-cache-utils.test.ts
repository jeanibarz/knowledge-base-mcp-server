import fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, jest } from '@jest/globals';
import {
  DiskTieredJsonCache,
  LruMap,
  isPlainJsonObject,
} from './disk-cache-utils.js';
import {
  DiskTieredDecompositionCache,
  decompositionCacheKey,
  decompositionCacheRoot,
} from './decomposition-cache.js';
import { DiskTieredRerankScoreCache } from './rerank-cache-disk.js';
import { QueryEmbeddingCache, queryCachePaths } from './query-cache.js';
import { AnswerCache, answerCacheDir } from './ask-answer-cache.js';
import { LexicalIndex, lexicalIndexFilePath } from './lexical-index.js';
import { KBError } from './errors.js';
import { rerankCacheModelId } from './reranker.js';

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-disk-cache-utils-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

describe('LruMap', () => {
  it('promotes accessed keys and evicts the least-recently-used entry', () => {
    const lru = new LruMap<string, number>(2);
    lru.set('a', 1);
    lru.set('b', 2);
    expect(lru.get('a')).toBe(1); // 'a' becomes MRU; 'b' is now LRU
    lru.set('c', 3);
    expect(lru.has('b')).toBe(false);
    expect(lru.get('a')).toBe(1);
    expect(lru.get('c')).toBe(3);
    expect(lru.size).toBe(2);
  });

  it('acts as a no-op when capacity is zero or negative', () => {
    const lru = new LruMap<string, number>(0);
    lru.set('a', 1);
    expect(lru.size).toBe(0);
    expect(lru.get('a')).toBeUndefined();
  });
});

describe('isPlainJsonObject', () => {
  it('accepts plain objects and rejects null, arrays, and primitives', () => {
    expect(isPlainJsonObject({})).toBe(true);
    expect(isPlainJsonObject({ a: 1 })).toBe(true);
    expect(isPlainJsonObject(null)).toBe(false);
    expect(isPlainJsonObject([])).toBe(false);
    expect(isPlainJsonObject('text')).toBe(false);
    expect(isPlainJsonObject(42)).toBe(false);
  });
});

describe('DiskTieredJsonCache and consolidated cache hardening (#1354)', () => {
  it('does not scan the filesystem eagerly in DiskTieredRerankScoreCache constructor', async () => {
    await withTempDir(async (indexPath) => {
      const readdirSpy = jest.spyOn(fs, 'readdirSync');
      try {
        const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
        expect(readdirSpy).not.toHaveBeenCalled();
        // Lazy reconciliation happens only when diskSizeBytes() or stats() is queried.
        expect(cache.diskSizeBytes()).toBe(0);
      } finally {
        readdirSpy.mockRestore();
      }
    });
  });

  it('preserves valid decomposition cache entries on transient read errors', async () => {
    await withTempDir(async (indexPath) => {
      const cache = new DiskTieredDecompositionCache({ indexPath, enabled: true, lruMax: 0 });
      cache.set('model-a', 'deploy checklist', ['deploy', 'checklist']);
      const key = decompositionCacheKey('model-a', 'deploy checklist');
      const entryFile = path.join(decompositionCacheRoot(indexPath), key.slice(0, 2), `${key}.json`);
      expect(fs.existsSync(entryFile)).toBe(true);

      const originalReadFileSync = fs.readFileSync;
      const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...rest) => {
        if (String(target) === entryFile) {
          const err = new Error('transient EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return (originalReadFileSync as (...args: unknown[]) => unknown)(target, ...rest) as never;
      });
      try {
        expect(cache.get('model-a', 'deploy checklist')).toBeNull();
      } finally {
        readSpy.mockRestore();
      }

      // Entry must NOT have been deleted or counted as corrupt.
      expect(fs.existsSync(entryFile)).toBe(true);
      expect(cache.stats().corruptions).toBe(0);
      // Subsequent read succeeds once transient error clears.
      expect(cache.get('model-a', 'deploy checklist')).toEqual(['deploy', 'checklist']);
    });
  });

  it('treats JSON null in DiskTieredJsonCache as corrupt without throwing', async () => {
    await withTempDir(async (cacheRoot) => {
      const disk = new DiskTieredJsonCache<{ value: string }>({
        cacheRoot,
        diskMaxBytes: 1024 * 1024,
        label: 'test cache',
      });
      const key = 'a'.repeat(64);
      const file = disk.entryPath(key);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, 'null\n', 'utf-8');

      const result = disk.readEntry(key, (parsed) => (
        typeof parsed.value === 'string' ? parsed.value : null
      ));
      expect(result).toBeNull();
      expect(disk.corruptions).toBe(1);
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  it('treats JSON null metadata in QueryEmbeddingCache as corrupt instead of crashing', async () => {
    await withTempDir(async (indexPath) => {
      const modelId = 'ollama__nomic-embed-text';
      const paths = queryCachePaths({ indexPath, modelId, query: 'hello world' });
      await fsp.mkdir(paths.modelCacheDir, { recursive: true });
      await fsp.writeFile(paths.metaPath, 'null\n', 'utf-8');

      const cache = new QueryEmbeddingCache({ indexPath, enabled: true, lruMax: 0 });
      const res = await cache.getOrCompute({
        modelId,
        query: 'hello world',
        embed: async () => [1, 2, 3],
      });
      expect(res.status).toBe('miss');
      expect((await cache.stats()).corruptions).toBe(1);
    });
  });

  it('treats JSON null entry in AnswerCache as corrupt instead of crashing', async () => {
    await withTempDir(async (indexPath) => {
      const key = 'b'.repeat(64);
      const dir = answerCacheDir(indexPath);
      await fsp.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${key}.json`);
      await fsp.writeFile(file, 'null\n', 'utf-8');

      const cache = new AnswerCache({ indexPath, enabled: true });
      expect(await cache.get(key)).toBeNull();
      expect((await cache.stats()).corruptions).toBe(1);
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  it('throws CORRUPT_INDEX (not TypeError) when lexical index JSON is null', async () => {
    await withTempDir(async (kbPath) => {
      const kbName = `test-null-lexical-${process.pid}-${Date.now()}`;
      const lexicalFile = lexicalIndexFilePath(kbName);
      await fsp.mkdir(path.dirname(lexicalFile), { recursive: true });
      await fsp.writeFile(lexicalFile, 'null\n', 'utf-8');

      try {
        let caught: unknown;
        try {
          await LexicalIndex.load(kbName, kbPath);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(KBError);
        expect((caught as KBError).code).toBe('CORRUPT_INDEX');
      } finally {
        await fsp.rm(lexicalFile, { force: true });
      }
    });
  });

  it('includes device and dtype/quantization in rerankCacheModelId', () => {
    const quantized = rerankCacheModelId('Xenova/bge-reranker-base', {});
    const cudaFp32 = rerankCacheModelId('Xenova/bge-reranker-base', {
      KB_RERANK_DEVICE: 'cuda',
      KB_RERANK_DTYPE: 'fp32',
    });
    const cudaFp16 = rerankCacheModelId('Xenova/bge-reranker-base', {
      KB_RERANK_DEVICE: 'cuda',
      KB_RERANK_DTYPE: 'fp16',
    });
    expect(quantized).toBe('Xenova/bge-reranker-base@quantized');
    expect(cudaFp32).toBe('Xenova/bge-reranker-base@cuda:fp32');
    expect(cudaFp16).toBe('Xenova/bge-reranker-base@cuda:fp16');
    expect(new Set([quantized, cudaFp32, cudaFp16]).size).toBe(3);
  });
});
