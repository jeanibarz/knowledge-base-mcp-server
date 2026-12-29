import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as crypto from 'crypto';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  QueryEmbeddingCache,
  normalizeQueryForCache,
  queryCachePaths,
  queryCacheDiskSizeBytes,
} from './query-cache.js';
import { isQueryCacheEnabled, isQueryCacheSingleFlightEnabled } from './config/cache.js';

async function tempIndexPath(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  return path.join(dir, '.faiss');
}

function vectorBuffer(values: readonly number[]): Buffer {
  const buffer = Buffer.allocUnsafe(values.length * 4);
  values.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
}

function sha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

describe('query embedding cache (#214)', () => {
  const itPosixNonRoot =
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
      ? it.skip
      : it;

  it('coalesces concurrent identical misses when single-flight is enabled', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-single-flight-');
    try {
      let calls = 0;
      let release!: (embedding: number[]) => void;
      const pending = new Promise<number[]>((resolve) => {
        release = resolve;
      });
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8, singleFlight: true });
      const embed = async (): Promise<number[]> => {
        calls += 1;
        return pending;
      };

      const first = cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      const second = cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      const third = cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      await new Promise((resolve) => setImmediate(resolve));
      release([1.25, 2.5]);

      const results = await Promise.all([first, second, third]);
      expect(calls).toBe(1);
      expect(results.map((result) => result.embedding)).toEqual([[1.25, 2.5], [1.25, 2.5], [1.25, 2.5]]);
      // The two later concurrent misses each coalesced onto the first's in-flight
      // embed: both non-owning callers are counted, the owner never is. Pinning
      // the count at 2 (not 1) keeps the counter accumulating per coalesced call.
      expect((await cache.stats()).coalesced).toBe(2);

      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'same query' });
      const meta = JSON.parse(await fsp.readFile(paths.metaPath, 'utf-8')) as { vector_file: string };
      cache.clearMemory();
      await Promise.all([
        fsp.unlink(paths.metaPath),
        fsp.unlink(path.join(paths.modelCacheDir, meta.vector_file)),
      ]);
      await cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      expect(calls).toBe(2);
      // The sequential retry owned its flight, so no further coalescing occurred.
      expect((await cache.stats()).coalesced).toBe(2);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('keys on the applied query prefix so a prompt change never serves stale vectors (#1047)', async () => {
    const base = { indexPath: '/tmp/kb-idx', modelId: 'fake__one', query: 'q' };
    const none = queryCachePaths(base);
    const withPrompt = queryCachePaths({ ...base, queryPrefix: 'Instruct: x\nQuery:' });
    const other = queryCachePaths({ ...base, queryPrefix: 'search_query: ' });
    expect(queryCachePaths({ ...base, queryPrefix: '' }).cacheKey).toBe(none.cacheKey);
    expect(withPrompt.cacheKey).not.toBe(none.cacheKey);
    expect(withPrompt.cacheKey).not.toBe(other.cacheKey);

    const indexPath = await tempIndexPath('kb-query-cache-prefix-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, enabled: true, lruMax: 8 });
      let calls = 0;
      const embed = async () => [++calls];
      await cache.getOrCompute({ modelId: 'fake__one', query: 'q', embed });
      cache.clearMemory();
      const prompted = await cache.getOrCompute({
        modelId: 'fake__one', query: 'q', queryPrefix: 'Instruct: x\nQuery:', embed,
      });
      expect(prompted.status).toBe('miss');
      expect(calls).toBe(2);
      cache.clearMemory();
      const again = await cache.getOrCompute({
        modelId: 'fake__one', query: 'q', queryPrefix: 'Instruct: x\nQuery:', embed,
      });
      expect(again.status).toBe('hit_disk');
      expect(calls).toBe(2);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('leaves concurrent identical misses independent by default', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-single-flight-off-');
    try {
      let calls = 0;
      let release!: (embedding: number[]) => void;
      let markBothStarted!: () => void;
      const pending = new Promise<number[]>((resolve) => {
        release = resolve;
      });
      const bothStarted = new Promise<void>((resolve) => {
        markBothStarted = resolve;
      });
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const embed = async (): Promise<number[]> => {
        calls += 1;
        if (calls === 2) markBothStarted();
        return pending;
      };

      const first = cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      const second = cache.getOrCompute({ modelId: 'fake__one', query: 'same query', embed });
      await bothStarted;
      release([1, 2]);
      await Promise.all([first, second]);
      expect(calls).toBe(2);
      // Single-flight off: each miss owns its own embed, so nothing coalesced.
      expect((await cache.stats()).coalesced).toBe(0);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('clears a rejected single-flight so the next call can retry', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-single-flight-reject-');
    try {
      let calls = 0;
      let reject!: (error: Error) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise<number[]>((_resolve, rejectPromise) => {
        reject = rejectPromise;
      });
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8, singleFlight: true });
      const embed = async (): Promise<number[]> => {
        calls += 1;
        if (calls === 1) {
          markStarted();
          return pending;
        }
        return [3, 4];
      };

      const first = cache.getOrCompute({ modelId: 'fake__one', query: 'retry me', embed });
      const second = cache.getOrCompute({ modelId: 'fake__one', query: 'retry me', embed });
      await started;
      await new Promise((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);
      reject(new Error('transient failure'));
      await expect(Promise.all([first, second])).rejects.toThrow('transient failure');
      await expect(cache.getOrCompute({ modelId: 'fake__one', query: 'retry me', embed }))
        .resolves.toMatchObject({ embedding: [3, 4], status: 'miss' });
      expect(calls).toBe(2);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('does not coalesce bypassed or disabled lookups', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-single-flight-exclusions-');
    try {
      for (const options of [
        { singleFlight: true },
        { singleFlight: true, enabled: false },
      ]) {
        let calls = 0;
        const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8, ...options });
        const embed = async (): Promise<number[]> => {
          calls += 1;
          await new Promise((resolve) => setImmediate(resolve));
          return [calls];
        };
        await Promise.all([
          cache.getOrCompute({ modelId: 'fake__one', query: 'excluded', bypass: true, embed }),
          cache.getOrCompute({ modelId: 'fake__one', query: 'excluded', bypass: true, embed }),
        ]);
        expect(calls).toBe(2);
      }
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('round-trips a query embedding through the disk tier across cache instances', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-roundtrip-');
    try {
      let calls = 0;
      const first = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const miss = await first.getOrCompute({
        modelId: 'fake__one',
        query: '  hello   world  ',
        embed: async () => {
          calls += 1;
          return [1.25, 2.5, 3.75];
        },
      });
      expect(miss.status).toBe('miss');
      expect((await first.stats()).corruptions).toBe(0);
      expect(miss.telemetry).toMatchObject({
        enabled: true,
        outcome: 'miss',
        model_id: 'fake__one',
      });
      expect(typeof miss.telemetry.elapsed_ms).toBe('number');
      expect(calls).toBe(1);

      const memoryHit = await first.getOrCompute({
        modelId: 'fake__one',
        query: 'hello world',
        embed: async () => {
          calls += 1;
          return [8, 8, 8];
        },
      });
      expect(memoryHit.status).toBe('hit_l1');
      expect(memoryHit.telemetry).toMatchObject({
        enabled: true,
        outcome: 'memory_hit',
        model_id: 'fake__one',
      });
      expect(memoryHit.embedding).toEqual([1.25, 2.5, 3.75]);
      expect(calls).toBe(1);
      expect((await first.stats()).outcomes).toEqual({ hit: 1, miss: 1, not_applicable: 0 });

      const second = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const hit = await second.getOrCompute({
        modelId: 'fake__one',
        query: 'hello world',
        embed: async () => {
          calls += 1;
          return [9, 9, 9];
        },
      });
      expect(hit.status).toBe('hit_disk');
      expect(hit.telemetry.outcome).toBe('disk_hit');
      expect(hit.embedding).toEqual([1.25, 2.5, 3.75]);
      expect(calls).toBe(1);
      expect((await second.stats()).outcomes).toEqual({ hit: 1, miss: 0, not_applicable: 0 });

      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'hello world' });
      const meta = JSON.parse(await fsp.readFile(paths.metaPath, 'utf-8')) as {
        vector_sha256?: string;
        vector_file: string;
      };
      expect(meta.vector_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(meta.vector_file).toBe(`${paths.cacheKey}.${meta.vector_sha256}.f32`);
      expect(meta.vector_sha256).toBe(
        sha256(await fsp.readFile(path.join(paths.modelCacheDir, meta.vector_file))),
      );
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('does not rescan the disk tree for each hot-path miss write', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-amortized-');
    const readdirSpy = jest.spyOn(fsp, 'readdir');
    try {
      await fsp.mkdir(path.join(indexPath, 'cache', 'queries', 'fake__one'), { recursive: true });
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 0 });

      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'first',
        embed: async () => [1, 2],
      });
      const scansAfterFirstWrite = readdirSpy.mock.calls.length;

      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'second',
        embed: async () => [3, 4],
      });

      expect(readdirSpy.mock.calls.length).toBe(scansAfterFirstWrite);
    } finally {
      readdirSpy.mockRestore();
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('keeps incremental byte accounting aligned with a ground-truth rescan', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-accounting-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 0 });
      for (const [query, embedding] of [
        ['first', [1, 2]],
        ['second', [3, 4, 5]],
        ['third', [6]],
      ] as const) {
        await cache.getOrCompute({
          modelId: 'fake__one',
          query,
          embed: async () => Array.from(embedding),
        });
        expect((await cache.stats()).disk_size_bytes).toBe(await queryCacheDiskSizeBytes(indexPath));
      }
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('enforces the disk byte cap while maintaining incremental accounting', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-evict-');
    try {
      const probe = new QueryEmbeddingCache({ indexPath, lruMax: 0 });
      await probe.getOrCompute({
        modelId: 'fake__one',
        query: 'probe',
        embed: async () => [0.1, 0.2, 0.3],
      });
      const entryBytes = await queryCacheDiskSizeBytes(indexPath);
      expect(entryBytes).toBeGreaterThan(0);
      await fsp.rm(path.join(indexPath, 'cache', 'queries'), { recursive: true, force: true });

      const cache = new QueryEmbeddingCache({
        indexPath,
        lruMax: 0,
        diskMaxBytes: Math.floor(entryBytes * 2.5),
      });
      let q1VectorPath = '';
      for (const [query, embedding] of [
        ['q1', [0.11, 0.12, 0.13]],
        ['q2', [0.21, 0.22, 0.23]],
        ['q3', [0.31, 0.32, 0.33]],
      ] as const) {
        await cache.getOrCompute({
          modelId: 'fake__one',
          query,
          embed: async () => Array.from(embedding),
        });
        if (query === 'q1') {
          const q1MetaPaths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'q1' });
          const q1Meta = JSON.parse(await fsp.readFile(q1MetaPaths.metaPath, 'utf-8')) as { vector_file: string };
          q1VectorPath = path.join(q1MetaPaths.modelCacheDir, q1Meta.vector_file);
        }
        expect((await cache.stats()).disk_size_bytes).toBe(await queryCacheDiskSizeBytes(indexPath));
      }

      expect((await cache.stats()).disk_size_bytes).toBeLessThanOrEqual(Math.floor(entryBytes * 2.5));
      const q1Paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'q1' });
      await expect(fsp.access(q1VectorPath)).rejects.toThrow();
      await expect(fsp.access(q1Paths.metaPath)).rejects.toThrow();
      await expect(cache.getOrCompute({
        modelId: 'fake__one',
        query: 'q1',
        embed: async () => [9, 9, 9],
      })).resolves.toMatchObject({ status: 'miss' });
      await expect(cache.getOrCompute({
        modelId: 'fake__one',
        query: 'q3',
        embed: async () => {
          throw new Error('q3 should remain cached');
        },
      })).resolves.toMatchObject({ status: 'hit_disk' });
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('isolates entries by model id', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-model-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'same query',
        embed: async () => [1, 1],
      });
      const second = await cache.getOrCompute({
        modelId: 'fake__two',
        query: 'same query',
        embed: async () => [2, 2],
      });
      expect(second.status).toBe('miss');
      expect(second.embedding).toEqual([2, 2]);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('evicts the least-recently-used in-memory entry and falls back to disk', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-lru-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 1 });
      await cache.getOrCompute({ modelId: 'fake__one', query: 'a', embed: async () => [1] });
      await cache.getOrCompute({ modelId: 'fake__one', query: 'b', embed: async () => [2] });
      const again = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'a',
        embed: async () => [9],
      });
      expect(again.status).toBe('hit_disk');
      expect(again.telemetry.outcome).toBe('disk_hit');
      expect(again.embedding).toEqual([1]);
      const stats = await cache.stats();
      expect(stats.l1_size).toBe(1);
      expect(stats.disk_hits).toBe(1);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('treats corrupt disk entries as misses and overwrites them', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-corrupt-');
    try {
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'broken' });
      await fsp.mkdir(paths.modelCacheDir, { recursive: true });
      await fsp.writeFile(paths.vectorPath, Buffer.from([1, 2, 3]));
      await fsp.writeFile(paths.metaPath, JSON.stringify({
        schema_version: 'kb-query-cache.v1',
        model_id: 'fake__one',
        dim: 1,
        created_at: new Date().toISOString(),
      }));

      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const result = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'broken',
        embed: async () => [4],
      });

      expect(result.status).toBe('miss');
      expect(result.embedding).toEqual([4]);
      const stats = await cache.stats();
      expect(stats.corruptions).toBe(1);
      const updatedMeta = JSON.parse(await fsp.readFile(paths.metaPath, 'utf-8')) as { vector_file: string };
      expect(await fsp.readFile(path.join(paths.modelCacheDir, updatedMeta.vector_file))).toHaveLength(4);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  itPosixNonRoot('TS-CACHE-830: treats transient metadata read errors as misses without evicting the entry', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-transient-read-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'transient',
        embed: async () => [1, 2],
      });
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'transient' });
      const originalMeta = await fsp.readFile(paths.metaPath);
      const metaObj = JSON.parse(originalMeta.toString('utf-8')) as { vector_file: string };
      const vectorPath = path.join(paths.modelCacheDir, metaObj.vector_file);
      const originalVector = await fsp.readFile(vectorPath);
      cache.clearMemory();
      await fsp.chmod(paths.metaPath, 0o000);
      try {
        let embedCalls = 0;
        await expect(cache.getOrCompute({
          modelId: 'fake__one',
          query: 'transient',
          embed: async () => {
            embedCalls += 1;
            throw new Error('embedding unavailable');
          },
        })).rejects.toThrow('embedding unavailable');
        expect(embedCalls).toBe(1);
        expect((await cache.stats()).corruptions).toBe(0);
      } finally {
        if (await fsp.access(paths.metaPath).then(() => true).catch(() => false)) {
          await fsp.chmod(paths.metaPath, 0o600);
        }
      }
      expect(await fsp.readFile(paths.metaPath)).toEqual(originalMeta);
      expect(await fsp.readFile(vectorPath)).toEqual(originalVector);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  itPosixNonRoot('TS-CACHE-830: treats transient vector read errors as misses without evicting the entry', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-transient-vector-read-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'transient vector',
        embed: async () => [1, 2],
      });
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'transient vector' });
      const originalMeta = await fsp.readFile(paths.metaPath);
      const metaObj = JSON.parse(originalMeta.toString('utf-8')) as { vector_file: string };
      const vectorPath = path.join(paths.modelCacheDir, metaObj.vector_file);
      const originalVector = await fsp.readFile(vectorPath);
      cache.clearMemory();
      await fsp.chmod(vectorPath, 0o000);
      try {
        let embedCalls = 0;
        await expect(cache.getOrCompute({
          modelId: 'fake__one',
          query: 'transient vector',
          embed: async () => {
            embedCalls += 1;
            throw new Error('embedding unavailable');
          },
        })).rejects.toThrow('embedding unavailable');
        expect(embedCalls).toBe(1);
        expect((await cache.stats()).corruptions).toBe(0);
      } finally {
        if (await fsp.access(vectorPath).then(() => true).catch(() => false)) {
          await fsp.chmod(vectorPath, 0o600);
        }
      }
      expect(await fsp.readFile(paths.metaPath)).toEqual(originalMeta);
      expect(await fsp.readFile(vectorPath)).toEqual(originalVector);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('treats checksum mismatches as corrupt disk entries', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-checksum-');
    try {
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'tampered' });
      const buffer = vectorBuffer([1, 2]);
      await fsp.mkdir(paths.modelCacheDir, { recursive: true });
      await fsp.writeFile(paths.vectorPath, buffer);
      await fsp.writeFile(paths.metaPath, JSON.stringify({
        schema_version: 'kb-query-cache.v1',
        model_id: 'fake__one',
        dim: 2,
        created_at: new Date().toISOString(),
        vector_sha256: sha256(vectorBuffer([9, 9])),
      }));

      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const result = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'tampered',
        embed: async () => [7, 8],
      });

      expect(result.status).toBe('miss');
      expect(result.embedding).toEqual([7, 8]);
      expect((await cache.stats()).corruptions).toBe(1);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('treats non-finite vector bytes as corrupt disk entries', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-non-finite-');
    try {
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'nan' });
      const buffer = vectorBuffer([1, Number.NaN]);
      await fsp.mkdir(paths.modelCacheDir, { recursive: true });
      await fsp.writeFile(paths.vectorPath, buffer);
      await fsp.writeFile(paths.metaPath, JSON.stringify({
        schema_version: 'kb-query-cache.v1',
        model_id: 'fake__one',
        dim: 2,
        created_at: new Date().toISOString(),
        vector_sha256: sha256(buffer),
      }));

      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const result = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'nan',
        embed: async () => [3, 4],
      });

      expect(result.status).toBe('miss');
      expect(result.embedding).toEqual([3, 4]);
      expect((await cache.stats()).corruptions).toBe(1);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('keeps reading valid old disk records that do not have checksums', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-old-meta-');
    try {
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'legacy' });
      await fsp.mkdir(paths.modelCacheDir, { recursive: true });
      await fsp.writeFile(paths.vectorPath, vectorBuffer([5, 6]));
      await fsp.writeFile(paths.metaPath, JSON.stringify({
        schema_version: 'kb-query-cache.v1',
        model_id: 'fake__one',
        dim: 2,
        created_at: new Date().toISOString(),
      }));

      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      const result = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'legacy',
        embed: async () => [9, 9],
      });

      expect(result.status).toBe('hit_disk');
      expect(result.embedding).toEqual([5, 6]);
      const stats = await cache.stats();
      expect(stats.disk_hits).toBe(1);
      expect(stats.corruptions).toBe(0);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('bypasses both tiers when disabled for a lookup', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-bypass-');
    try {
      let calls = 0;
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 8 });
      await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'bypass me',
        embed: async () => [1],
      });
      const bypassed = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'bypass me',
        bypass: true,
        embed: async () => {
          calls += 1;
          return [7];
        },
      });
      expect(bypassed.status).toBe('bypass');
      expect(bypassed.telemetry).toMatchObject({
        enabled: true,
        outcome: 'bypass',
        model_id: 'fake__one',
      });
      expect(bypassed.embedding).toEqual([7]);
      expect(calls).toBe(1);
      expect((await cache.stats()).bypasses).toBe(1);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('parses KB_QUERY_CACHE=off aliases as disabled', () => {
    expect(isQueryCacheEnabled('')).toBe(true);
    expect(isQueryCacheEnabled('off')).toBe(false);
    expect(isQueryCacheEnabled(' FALSE ')).toBe(false);
    expect(isQueryCacheEnabled('0')).toBe(false);
    expect(isQueryCacheEnabled('no')).toBe(false);
    expect(isQueryCacheEnabled('NO')).toBe(false);
    expect(isQueryCacheEnabled('disabled')).toBe(false);
    expect(isQueryCacheEnabled('on')).toBe(true);
  });

  it('matches CONFIG_SCHEMA KB_QUERY_CACHE boolean values (#1506)', async () => {
    const { CONFIG_SCHEMA, validateConfigEnv } = await import('./config/schema.js');
    const spec = CONFIG_SCHEMA.find((entry) => entry.name === 'KB_QUERY_CACHE');
    expect(spec?.kind).toBe('boolean');
    const accepted = spec?.booleanValues ?? [];
    const truthy = new Set(spec?.truthyValues ?? []);
    expect(accepted.length).toBeGreaterThan(0);
    for (const value of accepted) {
      const finding = validateConfigEnv({ KB_QUERY_CACHE: value }).findings
        .find((entry) => entry.name === 'KB_QUERY_CACHE');
      expect(finding?.status).toBe('ok');
      expect(isQueryCacheEnabled(value)).toBe(truthy.has(value));
      expect(isQueryCacheEnabled(value.toUpperCase())).toBe(truthy.has(value));
    }
  });

  it('treats a disabled cache instance like KB_QUERY_CACHE=off', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-env-off-');
    try {
      let calls = 0;
      const cache = new QueryEmbeddingCache({ indexPath, enabled: false, lruMax: 8 });
      const first = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'env off',
        embed: async () => {
          calls += 1;
          return [1];
        },
      });
      const second = await cache.getOrCompute({
        modelId: 'fake__one',
        query: 'env off',
        embed: async () => {
          calls += 1;
          return [2];
        },
      });
      expect(first.status).toBe('disabled');
      expect(second.telemetry).toMatchObject({
        enabled: false,
        outcome: 'disabled',
        model_id: 'fake__one',
      });
      expect(calls).toBe(2);
      const stats = await cache.stats();
      expect(stats.bypasses).toBe(2);
      expect(stats.hits).toBe(0);
      expect(stats.disk_size_bytes).toBe(0);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('normalizes queries with NFKC trim and whitespace collapse but preserves case', () => {
    expect(normalizeQueryForCache('  A\u00a0B\nC  ')).toBe('A B C');
    expect(normalizeQueryForCache('Case')).not.toBe(normalizeQueryForCache('case'));
  });

  it('length-prefixes cache key fields so embedded \\x1f cannot collide (#1569)', () => {
    const a = queryCachePaths({ indexPath: '/tmp/idx', modelId: 'fake__one', query: 'a\x1fb', queryPrefix: 'c' });
    const b = queryCachePaths({ indexPath: '/tmp/idx', modelId: 'fake__one', query: 'a', queryPrefix: 'b\x1fc' });
    expect(a.cacheKey).not.toBe(b.cacheKey);
  });

  it('keeps overwritten entries readable without false corruption via content-versioned vector files (#1569)', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-versioned-overwrite-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, lruMax: 0 });
      const paths = queryCachePaths({ indexPath, modelId: 'fake__one', query: 'q' });
      const writeDisk = (cache as unknown as {
        writeDisk(p: typeof paths, embedding: readonly number[]): Promise<unknown>;
      }).writeDisk.bind(cache);

      await writeDisk(paths, [1, 2]);
      const oldMetaRaw = await fsp.readFile(paths.metaPath, 'utf-8');
      const oldMeta = JSON.parse(oldMetaRaw) as { vector_file: string };

      await writeDisk(paths, [3, 4, 5]);
      const newMetaRaw = await fsp.readFile(paths.metaPath, 'utf-8');
      const newMeta = JSON.parse(newMetaRaw) as { vector_file: string };
      expect(newMeta.vector_file).not.toBe(oldMeta.vector_file);
      await expect(fsp.access(path.join(paths.modelCacheDir, oldMeta.vector_file))).rejects.toThrow();

      // Simulate a lockless reader that captured oldMetaRaw before the swap:
      // reading the superseded file must return null without deleting the new entry.
      const readFileSpy = jest.spyOn(fsp, 'readFile');
      readFileSpy.mockImplementationOnce(async () => oldMetaRaw);
      try {
        const missed = await cache.getOrCompute({ modelId: 'fake__one', query: 'q', embed: async () => [6, 7] });
        expect(missed.status).toBe('miss');
      } finally {
        readFileSpy.mockRestore();
      }
      expect((await cache.stats()).corruptions).toBe(0);
      expect(await fsp.access(paths.metaPath).then(() => true).catch(() => false)).toBe(true);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });
});

describe('KB_QUERY_CACHE_SINGLE_FLIGHT config resolver (#1027)', () => {
  it('defaults off when unset or empty', () => {
    expect(isQueryCacheSingleFlightEnabled(undefined)).toBe(false);
    expect(isQueryCacheSingleFlightEnabled('')).toBe(false);
    expect(isQueryCacheSingleFlightEnabled('  ')).toBe(false);
  });

  it('stays off for falsy / unrecognized values', () => {
    for (const raw of ['off', 'false', '0', 'no', 'disabled', 'nope']) {
      expect(isQueryCacheSingleFlightEnabled(raw)).toBe(false);
    }
  });

  it('enables for truthy values regardless of case or surrounding whitespace', () => {
    for (const raw of ['on', 'true', '1', 'yes', 'enabled', ' ON ', 'True']) {
      expect(isQueryCacheSingleFlightEnabled(raw)).toBe(true);
    }
  });
});

describe('global queryEmbeddingCache single-flight wiring (#1027)', () => {
  const originalEnv = {
    KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
    FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
    KB_QUERY_CACHE_SINGLE_FLIGHT: process.env.KB_QUERY_CACHE_SINGLE_FLIGHT,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.resetModules();
  });

  async function freshGlobalCache(
    faissDir: string,
    singleFlight: string | undefined,
  ): Promise<typeof import('./query-cache.js')> {
    process.env.KNOWLEDGE_BASES_ROOT_DIR = path.join(path.dirname(faissDir), 'kbs');
    process.env.FAISS_INDEX_PATH = faissDir;
    if (singleFlight === undefined) delete process.env.KB_QUERY_CACHE_SINGLE_FLIGHT;
    else process.env.KB_QUERY_CACHE_SINGLE_FLIGHT = singleFlight;
    jest.resetModules();
    return import('./query-cache.js');
  }

  it('coalesces concurrent identical misses on the process-global instance when KB_QUERY_CACHE_SINGLE_FLIGHT is on', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-global-single-flight-');
    try {
      const { queryEmbeddingCache } = await freshGlobalCache(indexPath, 'on');
      let calls = 0;
      let release!: (embedding: number[]) => void;
      const pending = new Promise<number[]>((resolve) => {
        release = resolve;
      });
      const embed = async (): Promise<number[]> => {
        calls += 1;
        return pending;
      };

      const first = queryEmbeddingCache.getOrCompute({ modelId: 'fake__one', query: 'herd query', embed });
      const second = queryEmbeddingCache.getOrCompute({ modelId: 'fake__one', query: 'herd query', embed });
      await new Promise((resolve) => setImmediate(resolve));
      release([3.5, 4.5]);

      const results = await Promise.all([first, second]);
      expect(calls).toBe(1);
      expect(results.map((result) => result.embedding)).toEqual([[3.5, 4.5], [3.5, 4.5]]);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('leaves the process-global instance independent per-miss when the knob is unset (default-off)', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-global-single-flight-off-');
    try {
      const { queryEmbeddingCache } = await freshGlobalCache(indexPath, undefined);
      let calls = 0;
      let release!: (embedding: number[]) => void;
      let markBothStarted!: () => void;
      const pending = new Promise<number[]>((resolve) => {
        release = resolve;
      });
      const bothStarted = new Promise<void>((resolve) => {
        markBothStarted = resolve;
      });
      const embed = async (): Promise<number[]> => {
        calls += 1;
        if (calls === 2) markBothStarted();
        return pending;
      };

      const first = queryEmbeddingCache.getOrCompute({ modelId: 'fake__one', query: 'herd query', embed });
      const second = queryEmbeddingCache.getOrCompute({ modelId: 'fake__one', query: 'herd query', embed });
      await bothStarted;
      release([1, 2]);
      await Promise.all([first, second]);
      expect(calls).toBe(2);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('returns distinct array copies across singleFlight callers and does not cache empty/NaN vectors (#1511)', async () => {
    const indexPath = await tempIndexPath('kb-query-cache-sf-nan-');
    try {
      const cache = new QueryEmbeddingCache({ indexPath, enabled: true, singleFlight: true });
      let release!: (embedding: number[]) => void;
      const pending = new Promise<number[]>((resolve) => { release = resolve; });
      const embedValid = jest.fn(async () => pending);

      const firstP = cache.getOrCompute({ modelId: 'fake__one', query: 'shared', embed: embedValid });
      const secondP = cache.getOrCompute({ modelId: 'fake__one', query: 'shared', embed: embedValid });
      release([1, 2, 3]);
      const [first, second] = await Promise.all([firstP, secondP]);
      expect(embedValid).toHaveBeenCalledTimes(1);
      expect(first.embedding).not.toBe(second.embedding);
      first.embedding[0] = 999;
      expect(second.embedding[0]).toBe(1);

      const nanEmbed = jest.fn(async () => [NaN, 1]);
      const nanFirst = await cache.getOrCompute({ modelId: 'fake__one', query: 'nan-vec', embed: nanEmbed });
      const nanSecond = await cache.getOrCompute({ modelId: 'fake__one', query: 'nan-vec', embed: nanEmbed });
      expect(nanFirst.status).toBe('miss');
      expect(nanSecond.status).toBe('miss');
      expect(nanEmbed).toHaveBeenCalledTimes(2);

      const emptyEmbed = jest.fn(async () => []);
      const emptyFirst = await cache.getOrCompute({ modelId: 'fake__one', query: 'empty-vec', embed: emptyEmbed });
      const emptySecond = await cache.getOrCompute({ modelId: 'fake__one', query: 'empty-vec', embed: emptyEmbed });
      expect(emptyFirst.status).toBe('miss');
      expect(emptySecond.status).toBe('miss');
      expect(emptyEmbed).toHaveBeenCalledTimes(2);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });
});
