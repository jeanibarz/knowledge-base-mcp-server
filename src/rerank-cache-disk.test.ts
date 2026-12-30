import { describe, expect, it, jest } from '@jest/globals';
import fs from 'fs';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  DiskTieredRerankScoreCache,
  normalizeRerankQuery,
  rerankScoreCacheKey,
  rerankScoreCacheRoot,
} from './rerank-cache-disk.js';
import { isRerankCacheEnabled, resolveRerankCacheDiskMaxBytes } from './config/reranker.js';

async function tempIndexPath(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  return path.join(dir, '.faiss');
}

const MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2';

function rescanRerankDiskSizeBytes(indexPath: string): number {
  const root = rerankScoreCacheRoot(indexPath);
  let total = 0;
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile() && entry.name.endsWith('.json')) {
        total += fs.statSync(child).size;
      }
    }
  };
  walk(root);
  return total;
}

describe('DiskTieredRerankScoreCache (#646)', () => {
  const itPosixNonRoot =
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
      ? it.skip
      : it;

  it('persists scores across cache instances via the disk tier', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-roundtrip-');
    try {
      const first = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      expect(first.get(MODEL, 'how do rollbacks work', 'candidate body')).toBeNull();
      expect(first.stats().corruptions).toBe(0);
      first.set(MODEL, 'how do rollbacks work', 'candidate body', 0.875);

      // A fresh instance has a cold L1 but must recover the score from disk.
      const second = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      const hit = second.get(MODEL, 'how do rollbacks work', 'candidate body');
      expect(hit).toBe(0.875);
      const stats = second.stats();
      expect(stats.disk_hits).toBe(1);
      expect(stats.l1_hits).toBe(0);

      // Promotes into L1 on the disk hit — a second read is a memory hit.
      expect(second.get(MODEL, 'how do rollbacks work', 'candidate body')).toBe(0.875);
      expect(second.stats().l1_hits).toBe(1);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('derives a stable, normalized key and isolates by model and candidate', () => {
    // Query normalization (trim, whitespace-collapse, lower-case, NFKC) makes
    // these the same key; model id and candidate text are part of the key.
    expect(rerankScoreCacheKey(MODEL, '  Query   Text ', 'body')).toBe(
      rerankScoreCacheKey(MODEL, 'query text', 'body'),
    );
    expect(rerankScoreCacheKey(MODEL, 'q', 'body-a')).not.toBe(
      rerankScoreCacheKey(MODEL, 'q', 'body-b'),
    );
    expect(rerankScoreCacheKey('model-a', 'q', 'body')).not.toBe(
      rerankScoreCacheKey('model-b', 'q', 'body'),
    );
    expect(rerankScoreCacheKey('a\x1fb', 'c', 'body')).not.toBe(
      rerankScoreCacheKey('a', 'b\x1fc', 'body'),
    );
    expect(normalizeRerankQuery('  A B\nC  ')).toBe('a b c');
  });

  it('does not collide across \\x1f field boundaries in L1 or disk (#1594)', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-framing-');
    try {
      const first = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      first.set('a\x1fb', 'c', 'body', 0.99);
      expect(first.get('a', 'b\x1fc', 'body')).toBeNull();

      const second = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      expect(second.get('a', 'b\x1fc', 'body')).toBeNull();
      expect(second.get('a\x1fb', 'c', 'body')).toBe(0.99);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('serves a normalized-query variant from cache without re-scoring', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-normalize-');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      cache.set(MODEL, '  Query   Text ', 'body', 0.5);
      expect(cache.get(MODEL, 'query text', 'body')).toBe(0.5);

      // Different model id is a distinct entry — a miss, not a stale hit.
      expect(cache.get('other-model', 'query text', 'body')).toBeNull();
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('does not rescan the disk tree for each hot-path write', () => {
    const indexPath = path.join(os.tmpdir(), `kb-rerank-cache-amortized-${process.pid}`);
    const readdirSpy = jest.spyOn(fs, 'readdirSync');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      // Construction is lazy — no eager directory scan at import/init time (#1354).
      expect(readdirSpy.mock.calls.length).toBe(0);

      // The first write performs the single lazy disk-size initialization scan.
      cache.set(MODEL, 'query-init', 'candidate-init', 0.5);
      const scansAfterFirstWrite = readdirSpy.mock.calls.length;
      expect(scansAfterFirstWrite).toBeGreaterThan(0);

      for (let index = 0; index < 40; index += 1) {
        cache.set(MODEL, `query-${index}`, `candidate-${index}`, index / 100);
      }

      expect(readdirSpy.mock.calls.length).toBe(scansAfterFirstWrite);
    } finally {
      readdirSpy.mockRestore();
      fs.rmSync(indexPath, { recursive: true, force: true });
    }
  });

  it('keeps incremental byte accounting aligned with a ground-truth rescan', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-accounting-');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      cache.set(MODEL, 'q1', 'first', 0.11);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));

      cache.set(MODEL, 'q1', 'first', 123456789.12345678);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));

      cache.set(MODEL, 'q2', 'second', 0.22);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));

      cache.set(MODEL, 'q3', 'third', 0.33);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('enforces the disk size bound by evicting oldest entries', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-evict-');
    try {
      // Probe one entry's on-disk footprint, then bound the disk tier to ~2.5
      // entries so writing a 3rd forces eviction of the oldest.
      const probe = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      probe.set(MODEL, 'probe', 'probe-body', 0.1);
      const entryBytes = probe.diskSizeBytes();
      expect(entryBytes).toBeGreaterThan(0);
      await fsp.rm(path.join(rerankScoreCacheRoot(indexPath)), { recursive: true, force: true });

      const cache = new DiskTieredRerankScoreCache({
        indexPath,
        enabled: true,
        l1Max: 0, // force every read to go to disk
        diskMaxBytes: Math.floor(entryBytes * 2.5),
      });

      cache.set(MODEL, 'q1', 'first', 0.11);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));
      cache.set(MODEL, 'q2', 'second', 0.22);
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));
      cache.set(MODEL, 'q3', 'third', 0.33);

      // Three entries exceed the ~2.5-entry bound, so the oldest (q1) is gone.
      expect(cache.diskSizeBytes()).toBeLessThanOrEqual(Math.floor(entryBytes * 2.5));
      expect(cache.diskSizeBytes()).toBe(rescanRerankDiskSizeBytes(indexPath));
      expect(cache.get(MODEL, 'q1', 'first')).toBeNull();
      expect(cache.get(MODEL, 'q3', 'third')).toBe(0.33);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('evicts the least-recently-read disk entry, not the oldest write (#894)', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-true-lru-');
    try {
      const probe = new DiskTieredRerankScoreCache({ indexPath, enabled: true });
      probe.set(MODEL, 'probe', 'probe-body', 0.1);
      const entryBytes = probe.diskSizeBytes();
      await fsp.rm(rerankScoreCacheRoot(indexPath), { recursive: true, force: true });

      const cache = new DiskTieredRerankScoreCache({
        indexPath,
        enabled: true,
        l1Max: 0,
        diskMaxBytes: Math.floor(entryBytes * 2.5),
      });

      cache.set(MODEL, 'q1', 'first', 0.11);
      const q1Key = rerankScoreCacheKey(MODEL, 'q1', 'first');
      const q1File = path.join(rerankScoreCacheRoot(indexPath), q1Key.slice(0, 2), `${q1Key}.json`);
      fs.utimesSync(q1File, new Date(1_000), new Date(1_000));
      cache.set(MODEL, 'q2', 'second', 0.22);
      const q2Key = rerankScoreCacheKey(MODEL, 'q2', 'second');
      const q2File = path.join(rerankScoreCacheRoot(indexPath), q2Key.slice(0, 2), `${q2Key}.json`);
      fs.utimesSync(q2File, new Date(2_000), new Date(2_000));

      // A hit must bump q1 ahead of q2 so the next overflow evicts q2.
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      cache.set(MODEL, 'q3', 'third', 0.33);

      expect(cache.diskSizeBytes()).toBeLessThanOrEqual(Math.floor(entryBytes * 2.5));
      expect(cache.get(MODEL, 'q2', 'second')).toBeNull();
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(cache.get(MODEL, 'q3', 'third')).toBe(0.33);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('bumps disk mtime at most once per touch window on read hits (#1026)', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-touch-window-');
    const spy = jest.spyOn(fs, 'utimesSync');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true, l1Max: 0 });
      cache.set(MODEL, 'q1', 'first', 0.11);

      // First read performs the LRU bump.
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(spy).toHaveBeenCalledTimes(1);

      // Repeated hits inside the window reuse the previous bump — no syscall.
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('touchWindowMs=0 restores a touch on every read hit', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-touch-zero-');
    const spy = jest.spyOn(fs, 'utimesSync');
    try {
      const cache = new DiskTieredRerankScoreCache({
        indexPath,
        enabled: true,
        l1Max: 0,
        touchWindowMs: 0,
      });
      cache.set(MODEL, 'q1', 'first', 0.11);

      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(cache.get(MODEL, 'q1', 'first')).toBe(0.11);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('treats a corrupt disk entry as a miss and removes it', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-corrupt-');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true, l1Max: 0 });
      const key = rerankScoreCacheKey(MODEL, 'broken', 'body');
      const file = path.join(rerankScoreCacheRoot(indexPath), key.slice(0, 2), `${key}.json`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'not json', 'utf-8');

      expect(cache.get(MODEL, 'broken', 'body')).toBeNull();
      expect(cache.stats().corruptions).toBe(1);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  itPosixNonRoot('TS-CACHE-830: treats transient disk read errors as misses without evicting the entry', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-transient-read-');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: true, l1Max: 0 });
      cache.set(MODEL, 'transient', 'body', 0.5);
      const key = rerankScoreCacheKey(MODEL, 'transient', 'body');
      const file = path.join(rerankScoreCacheRoot(indexPath), key.slice(0, 2), `${key}.json`);
      const original = fs.readFileSync(file);
      fs.chmodSync(file, 0o000);
      try {
        expect(cache.get(MODEL, 'transient', 'body')).toBeNull();
        expect(cache.stats().corruptions).toBe(0);
      } finally {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
      }
      expect(fs.readFileSync(file)).toEqual(original);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('is a no-op (no disk artifacts) when disabled', async () => {
    const indexPath = await tempIndexPath('kb-rerank-cache-disabled-');
    try {
      const cache = new DiskTieredRerankScoreCache({ indexPath, enabled: false });
      cache.set(MODEL, 'q', 'body', 0.9);
      expect(cache.get(MODEL, 'q', 'body')).toBeNull();
      expect(cache.diskSizeBytes()).toBe(0);
      expect(fs.existsSync(rerankScoreCacheRoot(indexPath))).toBe(false);
    } finally {
      await fsp.rm(path.dirname(indexPath), { recursive: true, force: true });
    }
  });

  it('parses KB_RERANK_CACHE as opt-in and the byte bound with a safe default', () => {
    expect(isRerankCacheEnabled('')).toBe(false);
    expect(isRerankCacheEnabled(undefined)).toBe(false);
    expect(isRerankCacheEnabled('off')).toBe(false);
    expect(isRerankCacheEnabled('on')).toBe(true);
    expect(isRerankCacheEnabled(' TRUE ')).toBe(true);
    expect(isRerankCacheEnabled('1')).toBe(true);

    expect(resolveRerankCacheDiskMaxBytes('1048576')).toBe(1048576);
    expect(resolveRerankCacheDiskMaxBytes('')).toBe(64 * 1024 * 1024);
    expect(resolveRerankCacheDiskMaxBytes('-5')).toBe(64 * 1024 * 1024);
    expect(resolveRerankCacheDiskMaxBytes('nonsense')).toBe(64 * 1024 * 1024);
  });
});
