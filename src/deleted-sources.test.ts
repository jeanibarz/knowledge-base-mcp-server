// Issue #1401 — unit tests for the deleted-source helpers and adapter removal.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { Document } from '@langchain/core/documents';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  DeadSourceGuard,
  findMissingSources,
  isCheckableSource,
  removeOrphanSidecars,
} from './deleted-sources.js';
import { FaissStoreAdapter } from './faiss-store-adapter.js';
import { FakeEmbeddings } from './embedding-provider.js';
import { makeTempDir } from './test-support/tempdir.js';

let root: string;

beforeEach(async () => {
  root = await makeTempDir('kb-deleted-sources-unit-');
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe('isCheckableSource', () => {
  it('accepts only absolute paths inside the root', () => {
    expect(isCheckableSource(path.join(root, 'kb', 'a.md'), root)).toBe(true);
    expect(isCheckableSource(path.join(root, '..notes', 'a.md'), root)).toBe(true);
    expect(isCheckableSource(path.join(root, '..double-dot.md'), root)).toBe(true);
    expect(isCheckableSource(path.join(root, '..', 'outside.md'), root)).toBe(false);
    expect(isCheckableSource('relative/a.md', root)).toBe(false);
    expect(isCheckableSource('/elsewhere/a.md', root)).toBe(false);
    expect(isCheckableSource(root, root)).toBe(false);
    expect(isCheckableSource(undefined, root)).toBe(false);
  });
});

describe('DeadSourceGuard.invalidate', () => {
  it('drops only the invalidated source verdict immediately', async () => {
    const guard = new DeadSourceGuard({ rootDir: root, ttlMs: 60_000 });
    const a = path.join(root, 'kb', 'a.md');
    const b = path.join(root, 'kb', 'b.md');
    await fsp.mkdir(path.dirname(a), { recursive: true });
    await fsp.writeFile(a, 'x');
    await fsp.writeFile(b, 'y');

    const operation = guard.beginOperation();
    expect((await guard.check([a, b], undefined, operation)).dead.size).toBe(0);
    await fsp.rm(a);
    await fsp.rm(b);

    // Positive verdicts are reusable within one retrieval operation, but not after invalidation.
    expect((await guard.check([a, b], undefined, operation)).dead.size).toBe(0);

    guard.invalidate(a);
    const after = await guard.check([a, b], undefined, operation);
    expect([...after.dead]).toEqual([a]);
  });
});

describe('findMissingSources', () => {
  it('reports only vanished, checkable files', async () => {
    const live = path.join(root, 'kb', 'live.md');
    await fsp.mkdir(path.dirname(live), { recursive: true });
    await fsp.writeFile(live, 'x');
    const gone = path.join(root, 'kb', 'gone.md');
    const foreign = '/not/under/root.md';
    const missing = await findMissingSources([live, gone, foreign, gone], 4, root);
    expect([...missing]).toEqual([gone]);
  });
});

describe('findMissingSources source types', () => {
  it('treats a directory at the source path as a deleted source file (#1417)', async () => {
    const replacedByDirectory = path.join(root, 'kb', 'gone.md');
    await fsp.mkdir(replacedByDirectory, { recursive: true });

    const missing = await findMissingSources([replacedByDirectory], 4, root);

    expect([...missing]).toEqual([replacedByDirectory]);
  });
});

describe('findMissingSources KB health', () => {
  it('never reports sources of a missing, non-directory or excluded KB', async () => {
    await fsp.mkdir(path.join(root, 'ok'), { recursive: true });
    await fsp.writeFile(path.join(root, 'file-kb'), 'x');
    await fsp.mkdir(path.join(root, 'failed'), { recursive: true });
    const sources = [
      path.join(root, 'ok', 'gone.md'),
      path.join(root, 'absent-kb', 'a.md'),
      path.join(root, 'file-kb', 'a.md'),
      path.join(root, 'failed', 'a.md'),
    ];
    const missing = await findMissingSources(sources, 4, root, new Set(['failed']));
    expect([...missing]).toEqual([sources[0]]);
  });
});

describe('findMissingSources scan-time KB replacement', () => {
  it('does not report missing sources when the KB disappears during the scan (#1417)', async () => {
    const kb = path.join(root, 'kb');
    await fsp.mkdir(kb, { recursive: true });
    const gone = path.join(kb, 'gone.md');

    const missing = await findMissingSources([gone], 4, root, new Set(), {
      afterSourceScan: async () => {
        await fsp.rm(kb, { recursive: true, force: true });
      },
    });

    expect(missing.size).toBe(0);
  });

  it('does not report missing sources when the KB directory is replaced during the scan (#1417)', async () => {
    const kb = path.join(root, 'kb');
    await fsp.mkdir(kb, { recursive: true });
    const gone = path.join(kb, 'gone.md');

    const missing = await findMissingSources([gone], 4, root, new Set(), {
      afterSourceScan: async () => {
        await fsp.rm(kb, { recursive: true, force: true });
        await fsp.mkdir(kb);
      },
    });

    expect(missing.size).toBe(0);
  });
});

describe('DeadSourceGuard stat budget', () => {
  it('fails closed past the per-call budget and converges as verdicts are cached', async () => {
    const guard = new DeadSourceGuard({ rootDir: root, ttlMs: 60_000 });
    await fsp.mkdir(path.join(root, 'kb'), { recursive: true });
    const files = Array.from({ length: 700 }, (_, i) => path.join(root, 'kb', `g${i}.md`));
    const first = await guard.check(files);
    expect(first.dead.size).toBe(512);
    expect(first.unverified.size).toBe(188);
    expect((await guard.deadSources(files)).size).toBe(700); // unverified are dropped too
    const second = await guard.check(files);
    expect(second.dead.size).toBe(700);
    expect(second.unverified.size).toBe(0);
  });
});

describe('DeadSourceGuard.filterLiveRows', () => {
  it('stops statting once enough live rows are found and fails closed past the budget', async () => {
    const guard = new DeadSourceGuard({ rootDir: root, ttlMs: 60_000 });
    await fsp.mkdir(path.join(root, 'kb'), { recursive: true });
    const live = Array.from({ length: 100 }, (_, i) => path.join(root, 'kb', `l${i}.md`));
    await Promise.all(live.map((file) => fsp.writeFile(file, 'x')));
    const rows = live.map((source) => ({ metadata: { source } }));
    const got = await guard.filterLiveRows(rows, 5, (row) => row.metadata.source);
    expect(got.dropped).toBe(false);
    expect(got.rows.length).toBeGreaterThanOrEqual(5);
    // Only the first chunk was verified, not all 100 rows.
    expect((guard as unknown as { verdicts: Map<string, unknown> }).verdicts.size).toBeLessThan(100);

    const dead = Array.from({ length: 600 }, (_, i) => ({ metadata: { source: path.join(root, 'kb', `x${i}.md`) } }));
    const tail = await guard.filterLiveRows([...dead, ...rows], 5, (row) => row.metadata.source);
    expect(tail.dropped).toBe(true);
    // The live rows sit past the 512-stat budget, but they were cached above:
    // nothing unverified is ever returned.
    expect(tail.rows.every((row) => live.includes(row.metadata.source))).toBe(true);
  });
});

describe('DeadSourceGuard', () => {
  it('stops issuing source stats at the operation scan deadline (#1417)', async () => {
    // Freeze the injected clock so the test also exercises the libuv race where
    // setTimeout fires before wall-clock Date.now() reaches deadlineAt (#1450).
    const statFile = jest.fn(() => new Promise<{ isFile(): boolean }>(() => {}));
    const guard = new DeadSourceGuard({
      rootDir: root,
      now: () => 1000,
      statTimeoutMs: 1000,
      scanDeadlineMs: 100,
      statFile,
    });
    const files = Array.from({ length: 32 }, (_, i) => path.join(root, 'kb', `stalled-${i}.md`));
    await fsp.mkdir(path.join(root, 'kb'), { recursive: true });
    await Promise.all(files.map((file) => fsp.writeFile(file, 'x')));
    const startedAt = Date.now();

    const result = await guard.check(files);

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(result.dead.size).toBe(0);
    expect(result.unverified.size).toBe(files.length - 16);
    expect(statFile).toHaveBeenCalledTimes(16);
  });

  it('keeps its verdict cache hard-bounded, evicting the oldest first', async () => {
    const guard = new DeadSourceGuard({ maxEntries: 3, rootDir: root });
    await fsp.mkdir(path.join(root, 'kb'), { recursive: true });
    const files = ['a', 'b', 'c', 'd', 'e'].map((n) => path.join(root, 'kb', `${n}.md`));
    await guard.deadSources(files);
    expect((guard as unknown as { verdicts: Map<string, unknown> }).verdicts.size).toBe(3);
    expect([...(guard as unknown as { verdicts: Map<string, unknown> }).verdicts.keys()]).toEqual(files.slice(2));
  });

  it('revalidates a positive verdict in a new retrieval operation even within the TTL (#1417)', async () => {
    let clock = 1000;
    const guard = new DeadSourceGuard({ ttlMs: 500, now: () => clock, rootDir: root });
    const file = path.join(root, 'kb', 'a.md');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'x');

    expect((await guard.deadSources([file])).size).toBe(0);
    await fsp.rm(file);
    clock += 100;

    expect([...(await guard.deadSources([file]))]).toEqual([file]);
  });

  it('caches verdicts for the TTL and re-stats afterwards', async () => {
    let clock = 1000;
    const guard = new DeadSourceGuard({ ttlMs: 500, now: () => clock, rootDir: root });
    const file = path.join(root, 'kb', 'a.md');
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, 'x');
    const operation = guard.beginOperation();
    expect((await guard.check([file], undefined, operation)).dead.size).toBe(0);
    await fsp.rm(file);
    clock += 100;
    expect((await guard.check([file], undefined, operation)).dead.size).toBe(0); // cached "alive" within the operation
    clock += 500;
    expect((await guard.check([file], undefined, operation)).dead.size).toBe(1);
  });

  it('filters rows by metadata.source and leaves foreign sources alone', async () => {
    const guard = new DeadSourceGuard({ rootDir: root });
    const gone = path.join(root, 'kb', 'gone.md');
    const rows = [
      { metadata: { source: gone } },
      { metadata: { source: '/fixture/only.md' } },
      { metadata: {} },
    ];
    expect(await guard.filterLive(rows)).toEqual(rows.slice(1));
  });
});

describe('removeOrphanSidecars', () => {
  it('removes sidecars of missing sources and keeps everything else', async () => {
    const kb = path.join(root, 'kb');
    const idx = path.join(kb, '.index');
    await fsp.mkdir(path.join(idx, 'sub'), { recursive: true });
    await fsp.mkdir(path.join(kb, 'sub'), { recursive: true });
    await fsp.writeFile(path.join(kb, 'sub', 'live.md'), 'x');
    const hash = 'b'.repeat(64);
    await fsp.writeFile(path.join(idx, 'sub', 'live.md'), hash);
    await fsp.writeFile(path.join(idx, 'sub', 'live.md.chunks.json'), '{}');
    await fsp.writeFile(path.join(idx, 'sub', 'gone.md'), hash);
    await fsp.writeFile(path.join(idx, 'sub', 'gone.md.chunks.json'), '{}');
    // State files that are not sidecars.
    await fsp.writeFile(path.join(idx, 'relevance-feedback.jsonl'), '{}\n');
    await fsp.writeFile(path.join(idx, 'remember-suggest-heading-cache.json'), '{}');
    // Unknown file with non-hash content: never touched.
    await fsp.writeFile(path.join(idx, 'sub', 'notes.txt'), 'not a hash');

    // A source that still has vectors keeps its sidecars.
    expect(await removeOrphanSidecars(kb, () => true)).toEqual([]);
    const removed = await removeOrphanSidecars(kb);
    expect(removed.map((p) => path.relative(idx, p)).sort()).toEqual([
      path.join('sub', 'gone.md'),
      path.join('sub', 'gone.md.chunks.json'),
    ]);
    expect((await fsp.readdir(path.join(idx, 'sub'))).sort()).toEqual([
      'live.md', 'live.md.chunks.json', 'notes.txt',
    ]);
    expect(await fsp.readdir(idx)).toEqual(
      expect.arrayContaining(['relevance-feedback.jsonl', 'remember-suggest-heading-cache.json']),
    );
  });

  it('is a no-op without an .index directory', async () => {
    expect(await removeOrphanSidecars(path.join(root, 'nokb'))).toEqual([]);
  });

  it('does not follow a symlinked .index directory or delete external files (#1497)', async () => {
    const kb = path.join(root, 'kb');
    const external = path.join(root, 'external');
    await fsp.mkdir(kb, { recursive: true });
    await fsp.mkdir(external, { recursive: true });
    const hash = 'c'.repeat(64);
    const extHash = path.join(external, 'secret-note.md');
    const extManifest = path.join(external, 'data.chunks.json');
    await fsp.writeFile(extHash, hash);
    await fsp.writeFile(extManifest, '{}');
    await fsp.symlink(external, path.join(kb, '.index'), 'dir');

    expect(await removeOrphanSidecars(kb)).toEqual([]);
    await expect(fsp.stat(extHash)).resolves.toBeDefined();
    await expect(fsp.stat(extManifest)).resolves.toBeDefined();
  });
});

describe('FaissStoreAdapter.removeDocuments', () => {
  it.each(['flat', 'sq8'] as const)(
    'removes documents in place and keeps the survivors searchable (%s)',
    async (indexType) => {
      const embeddings = new FakeEmbeddings({ dim: 16 });
      const docs = ['one', 'two', 'three', 'four'].map(
        (name, i) => new Document({
          pageContent: `${name} sample text about ${name}`,
          metadata: { source: `/kb/${name}.md`, chunkIndex: i },
        }),
      );
      const adapter = await FaissStoreAdapter.fromDocuments(docs, embeddings, { indexType });
      const removed = await adapter.removeDocuments(
        (doc) => doc.metadata.source === '/kb/two.md' || doc.metadata.source === '/kb/three.md',
      );
      expect(removed).toBe(2);
      expect(adapter.totalVectors()).toBe(2);
      expect(adapter.docstoreDocuments().map((d) => d.metadata.source).sort()).toEqual([
        '/kb/four.md', '/kb/one.md',
      ]);
      for (const name of ['one', 'four']) {
        const hits = await adapter.similaritySearchUsingBestPath({
          query: `${name} sample text about ${name}`,
          k: 1,
          getQueryEmbedding: async () => ({
            embedding: await embeddings.embedQuery(`${name} sample text about ${name}`),
            status: 'miss',
            telemetry: {} as never,
          }),
        });
        expect(hits[0][0].metadata.source).toBe(`/kb/${name}.md`);
      }
      expect(await adapter.removeDocuments(() => false)).toBe(0);
    },
  );
});
