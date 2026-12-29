import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { LexicalIndex } from './lexical-index.js';

const originalEnv = {
  KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function freshCache(faissDir: string): Promise<typeof import('./lexical-index-cache.js')> {
  process.env.KNOWLEDGE_BASES_ROOT_DIR = path.join(path.dirname(faissDir), 'kbs');
  process.env.FAISS_INDEX_PATH = faissDir;
  jest.resetModules();
  return import('./lexical-index-cache.js');
}

function fakeIndex(files = 1): LexicalIndex {
  return { numFiles: jest.fn(() => files) } as unknown as LexicalIndex;
}

async function writePersistedIndex(
  faissDir: string,
  kbName: string,
  body: string,
  mtime: Date,
): Promise<void> {
  const filePath = path.join(faissDir, 'lexical', kbName, 'index.json');
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, body, 'utf-8');
  await fsp.utimes(filePath, mtime, mtime);
}

describe('LexicalIndexCache', () => {
  it('reuses a parsed non-empty index while persisted metadata is unchanged', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-hit-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const index = fakeIndex(1);
    const loadIndex = jest.fn(async () => index);
    const cache = new LexicalIndexCache({ loadIndex });

    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(index);
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(index);

    expect(loadIndex).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      field: 'mtime',
      replacementBody: '{"files":{"a":1}}',
      replacementMtime: new Date('2026-01-02T00:00:00Z'),
    },
    {
      field: 'size',
      replacementBody: '{"files":{"a":1,"b":2}}',
      replacementMtime: new Date('2026-01-01T00:00:00Z'),
    },
  ])('reloads when the persisted lexical index $field changes', async ({
    replacementBody,
    replacementMtime,
  }) => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-reload-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const first = fakeIndex(1);
    const second = fakeIndex(2);
    const loadIndex = jest.fn<() => Promise<LexicalIndex>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const cache = new LexicalIndexCache({ loadIndex });

    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(first);
    await writePersistedIndex(
      faissDir,
      'alpha',
      replacementBody,
      replacementMtime,
    );
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(second);

    expect(loadIndex).toHaveBeenCalledTimes(2);
  });

  it('reloads after explicit invalidation even when persisted metadata is unchanged', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-invalidate-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const first = fakeIndex(1);
    const second = fakeIndex(2);
    const loadIndex = jest.fn<() => Promise<LexicalIndex>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const cache = new LexicalIndexCache({ loadIndex });

    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(first);
    cache.invalidate('alpha', '/kb/alpha');
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(second);

    expect(loadIndex).toHaveBeenCalledTimes(2);
  });

  it('NFR-SEARCH-910: keeps the warm snapshot stable until fresh refresh persistence', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-refresh-'));
    const faissDir = path.join(tempDir, 'faiss');
    const kbDir = path.join(tempDir, 'kbs', 'alpha');
    const sourcePath = path.join(kbDir, 'doc.md');
    await fsp.mkdir(kbDir, { recursive: true });
    await fsp.writeFile(sourcePath, 'ORIGINAL_CACHE_TOKEN');

    const { LexicalIndexCache } = await freshCache(faissDir);
    const { LexicalIndex } = await import('./lexical-index.js');
    const seed = await LexicalIndex.load('alpha', kbDir);
    await seed.refresh();
    await seed.save();

    const loadSpy = jest.spyOn(LexicalIndex, 'load');
    const cache = new LexicalIndexCache();
    const warm = await cache.load('alpha', kbDir);
    expect((await warm.query('ORIGINAL_CACHE_TOKEN', 5))[0].pageContent)
      .toContain('ORIGINAL_CACHE_TOKEN');

    await fsp.writeFile(sourcePath, 'REFRESHED_CACHE_TOKEN with a different persisted size');
    const refreshTarget = await cache.loadFresh('alpha', kbDir);
    expect(refreshTarget).not.toBe(warm);
    await refreshTarget.refresh();
    const concurrentReader = await cache.load('alpha', kbDir);
    expect(concurrentReader).toBe(warm);
    expect((await concurrentReader.query('ORIGINAL_CACHE_TOKEN', 5))[0].pageContent)
      .toContain('ORIGINAL_CACHE_TOKEN');
    await refreshTarget.save();
    cache.invalidate('alpha', kbDir);

    const reloaded = await cache.load('alpha', kbDir);
    expect(reloaded).not.toBe(warm);
    expect((await reloaded.query('REFRESHED_CACHE_TOKEN', 5))[0].pageContent)
      .toContain('REFRESHED_CACHE_TOKEN');
    expect(loadSpy).toHaveBeenCalledTimes(3);
  });

  it('does not cache missing persisted lexical index files', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-missing-'));
    const faissDir = path.join(tempDir, 'faiss');
    const { LexicalIndexCache } = await freshCache(faissDir);
    const loadIndex = jest.fn(async () => fakeIndex(0));
    const cache = new LexicalIndexCache({ loadIndex });

    await cache.load('alpha', '/kb/alpha');
    await cache.load('alpha', '/kb/alpha');

    expect(loadIndex).toHaveBeenCalledTimes(2);
  });

  it('does not cache empty parsed indexes even when an index file exists', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-empty-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const loadIndex = jest.fn(async () => fakeIndex(0));
    const cache = new LexicalIndexCache({ loadIndex });

    await cache.load('alpha', '/kb/alpha');
    await cache.load('alpha', '/kb/alpha');

    expect(loadIndex).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent loads for the same unchanged lexical index file', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-concurrent-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const index = fakeIndex(1);
    let releaseLoad!: () => void;
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => {
      markLoadStarted = resolve;
    });
    const loadIndex = jest.fn(async () => {
      markLoadStarted();
      await new Promise<void>((release) => {
        releaseLoad = release;
      });
      return index;
    });
    const cache = new LexicalIndexCache({ loadIndex });

    const first = cache.load('alpha', '/kb/alpha');
    const second = cache.load('alpha', '/kb/alpha');
    await loadStarted;
    expect(loadIndex).toHaveBeenCalledTimes(1);
    releaseLoad();
    const [a, b] = await Promise.all([first, second]);

    expect(a).toBe(index);
    expect(b).toBe(index);
    expect(loadIndex).toHaveBeenCalledTimes(1);
  });

  it('NFR-SEARCH-910: does not remember a parse that finishes after invalidation', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-stale-load-'));
    const faissDir = path.join(tempDir, 'faiss');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', new Date('2026-01-01T00:00:00Z'));
    const { LexicalIndexCache } = await freshCache(faissDir);
    const stale = fakeIndex(1);
    const current = fakeIndex(2);
    let releaseStaleLoad!: () => void;
    let markStaleLoadStarted!: () => void;
    const staleLoadStarted = new Promise<void>((resolve) => {
      markStaleLoadStarted = resolve;
    });
    const loadIndex = jest.fn<() => Promise<LexicalIndex>>()
      .mockImplementationOnce(async () => {
        markStaleLoadStarted();
        await new Promise<void>((resolve) => {
          releaseStaleLoad = resolve;
        });
        return stale;
      })
      .mockResolvedValue(current);
    const cache = new LexicalIndexCache({ loadIndex });

    const overlappingLoad = cache.load('alpha', '/kb/alpha');
    await staleLoadStarted;
    cache.invalidate('alpha', '/kb/alpha');
    releaseStaleLoad();

    await expect(overlappingLoad).resolves.toBe(current);
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(current);
    expect(loadIndex).toHaveBeenCalledTimes(2);
  });

  it('NFR-SEARCH-910: fences a displaced parse across metadata change and invalidation', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-displaced-load-'));
    const faissDir = path.join(tempDir, 'faiss');
    const originalMtime = new Date('2026-01-01T00:00:00Z');
    await writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', originalMtime);
    const { LexicalIndexCache } = await freshCache(faissDir);
    const stale = fakeIndex(1);
    const displaced = fakeIndex(2);
    const current = fakeIndex(3);
    let releaseStaleLoad!: () => void;
    let releaseDisplacedLoad!: () => void;
    let releaseCurrentLoad!: () => void;
    let markStaleLoadStarted!: () => void;
    let markDisplacedLoadStarted!: () => void;
    let markCurrentLoadStarted!: () => void;
    const staleLoadStarted = new Promise<void>((resolve) => {
      markStaleLoadStarted = resolve;
    });
    const displacedLoadStarted = new Promise<void>((resolve) => {
      markDisplacedLoadStarted = resolve;
    });
    const currentLoadStarted = new Promise<void>((resolve) => {
      markCurrentLoadStarted = resolve;
    });
    const loadIndex = jest.fn<() => Promise<LexicalIndex>>()
      .mockImplementationOnce(async () => {
        markStaleLoadStarted();
        await new Promise<void>((resolve) => {
          releaseStaleLoad = resolve;
        });
        return stale;
      })
      .mockImplementationOnce(async () => {
        markDisplacedLoadStarted();
        await new Promise<void>((resolve) => {
          releaseDisplacedLoad = resolve;
        });
        return displaced;
      })
      .mockImplementationOnce(async () => {
        markCurrentLoadStarted();
        await new Promise<void>((resolve) => {
          releaseCurrentLoad = resolve;
        });
        return current;
      })
      .mockResolvedValue(current);
    const cache = new LexicalIndexCache({ loadIndex });

    const firstLoad = cache.load('alpha', '/kb/alpha');
    await staleLoadStarted;
    await writePersistedIndex(
      faissDir,
      'alpha',
      '{"files":{"a":1,"b":2}}',
      new Date('2026-01-02T00:00:00Z'),
    );
    const replacementLoad = cache.load('alpha', '/kb/alpha');
    await displacedLoadStarted;
    cache.invalidate('alpha', '/kb/alpha');
    releaseDisplacedLoad();
    await currentLoadStarted;
    releaseStaleLoad();
    releaseCurrentLoad();

    await expect(firstLoad).resolves.toBe(current);
    await expect(replacementLoad).resolves.toBe(current);
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(current);
    expect(loadIndex).toHaveBeenCalledTimes(3);
  });

  it('NFR-SEARCH-910: evicts the least-recently-used parsed index at the configured bound', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-lru-'));
    const faissDir = path.join(tempDir, 'faiss');
    const stableMtime = new Date('2026-01-01T00:00:00Z');
    await Promise.all([
      writePersistedIndex(faissDir, 'alpha', '{"files":{"a":1}}', stableMtime),
      writePersistedIndex(faissDir, 'beta', '{"files":{"b":1}}', stableMtime),
      writePersistedIndex(faissDir, 'gamma', '{"files":{"c":1}}', stableMtime),
    ]);
    const { LexicalIndexCache } = await freshCache(faissDir);
    const loadIndex = jest.fn(async (_kbName: string, _kbPath: string) => fakeIndex(1));
    const cache = new LexicalIndexCache({ maxEntries: 2, loadIndex });

    await cache.load('alpha', '/kb/alpha');
    await cache.load('beta', '/kb/beta');
    await cache.load('alpha', '/kb/alpha');
    await cache.load('gamma', '/kb/gamma');
    await cache.load('beta', '/kb/beta');

    expect(loadIndex.mock.calls.map(([kbName]) => kbName)).toEqual([
      'alpha',
      'beta',
      'gamma',
      'beta',
    ]);
  });

  it('reloads when an index file is atomically replaced with identical size and mtime (#1511)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lexical-cache-inode-'));
    const faissDir = path.join(tempDir, 'faiss');
    const fixedMtime = new Date('2026-01-01T00:00:00Z');
    const indexPath = path.join(faissDir, 'lexical', 'alpha', 'index.json');
    const tempPath = `${indexPath}.replacement`;
    await writePersistedIndex(faissDir, 'alpha', '{"k":"AAAA"}', fixedMtime);
    const { LexicalIndexCache } = await freshCache(faissDir);
    const first = fakeIndex(1);
    const second = fakeIndex(1);
    const loadIndex = jest.fn<() => Promise<LexicalIndex>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const cache = new LexicalIndexCache({ loadIndex });

    const beforeStat = await fsp.stat(indexPath, { bigint: true });
    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(first);

    await fsp.writeFile(tempPath, '{"k":"BBBB"}', 'utf-8');
    await fsp.utimes(tempPath, fixedMtime, fixedMtime);
    await fsp.rename(tempPath, indexPath);
    const afterStat = await fsp.stat(indexPath, { bigint: true });
    expect(afterStat.ino).not.toBe(beforeStat.ino);
    expect(afterStat.size).toBe(beforeStat.size);
    expect(afterStat.mtimeNs).toBe(beforeStat.mtimeNs);

    await expect(cache.load('alpha', '/kb/alpha')).resolves.toBe(second);
    expect(loadIndex).toHaveBeenCalledTimes(2);
  });
});
