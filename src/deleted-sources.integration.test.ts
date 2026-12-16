// Issue #1401 — a deleted source file must stop surfacing in retrieval, and its
// vectors, sidecars and lexical entry must be purged by the next refresh
// without re-embedding the surviving documents.
//
// These tests drive the real FaissIndexManager (real faiss-node store, fake
// deterministic embeddings) against a temp knowledge-base root. Paths are
// module-load-time constants, so the env is set before a dynamic import.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { makeTempDir } from './test-support/tempdir.js';

type ManagerModule = typeof import('./FaissIndexManager.js');
type LexicalModule = typeof import('./lexical-index.js');
type GuardModule = typeof import('./deleted-sources.js');

let tmpRoot: string;
let kbRoot: string;
let FaissIndexManager: ManagerModule['FaissIndexManager'];
let LexicalIndex: LexicalModule['LexicalIndex'];
let guard: GuardModule['deadSourceGuard'];
const envBackup = { ...process.env };

// 'fake' is accepted at runtime (issue #204) but is not in the public provider union.
const FAKE_OPTIONS = { provider: 'fake', modelName: 'purge-test' } as unknown as ConstructorParameters<
  ManagerModule['FaissIndexManager']
>[0];
const KB = 'notes';
const ALPHA = 'alpha document about quantum entanglement and photons';
const BETA = 'beta document about sourdough baking and wild yeast';
const GAMMA = 'gamma document about glacier retreat and meltwater';

beforeAll(async () => {
  tmpRoot = await makeTempDir('kb-deleted-sources-');
  kbRoot = path.join(tmpRoot, 'kbs');
  await fsp.mkdir(kbRoot, { recursive: true });
  process.env.KNOWLEDGE_BASES_ROOT_DIR = kbRoot;
  process.env.FAISS_INDEX_PATH = path.join(tmpRoot, 'faiss');
  process.env.EMBEDDING_PROVIDER = 'fake';
  process.env.KB_FAKE_DIM = '16';
  process.env.KB_REFRESH_QUIESCE_MS = '0';
  jest.resetModules();
  ({ FaissIndexManager } = await import('./FaissIndexManager.js'));
  ({ LexicalIndex } = await import('./lexical-index.js'));
  ({ deadSourceGuard: guard } = await import('./deleted-sources.js'));
});

afterAll(async () => {
  process.env = envBackup;
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

async function writeDoc(name: string, body: string): Promise<string> {
  const file = path.join(kbRoot, KB, name);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `# ${name}\n\n${body}\n`);
  return file;
}

async function newManager(): Promise<InstanceType<ManagerModule['FaissIndexManager']>> {
  const manager = new FaissIndexManager(FAKE_OPTIONS);
  await manager.initialize();
  return manager;
}

async function sourcesOf(
  manager: InstanceType<ManagerModule['FaissIndexManager']>,
  query: string,
): Promise<string[]> {
  const hits = await manager.similaritySearch(query, 10, 100, KB);
  return [...new Set(hits.map((hit) => path.basename(String(hit.metadata.source))))].sort();
}

/** Texts embedded for documents, excluding the save-time canary probe. */
type EmbedSpy = jest.SpiedFunction<(texts: string[]) => Promise<number[][]>>;
function spyOnEmbeddings(manager: object): EmbedSpy {
  const client = (manager as { embeddings: { embedDocuments: (texts: string[]) => Promise<number[][]> } })
    .embeddings;
  return jest.spyOn(client, 'embedDocuments');
}

function chunkEmbedCalls(spy: EmbedSpy): string[] {
  return spy.mock.calls.flatMap(([texts]) => texts).filter((text) => text.includes('document about'));
}

describe('deleted source purge (#1401)', () => {
  beforeEach(async () => {
    await fsp.rm(path.join(kbRoot, KB), { recursive: true, force: true });
    await fsp.rm(path.join(kbRoot, 'other'), { recursive: true, force: true });
    await fsp.rm(path.join(kbRoot, `${KB}.aside`), { recursive: true, force: true });
    await fsp.rm(process.env.FAISS_INDEX_PATH as string, { recursive: true, force: true });
    guard.clear();
  });

  it('refresh removes vectors of a deleted file, keeps the others, and does not re-embed', async () => {
    await writeDoc('alpha.md', ALPHA);
    await writeDoc('beta.md', BETA);
    const gammaFile = await writeDoc('gamma.md', GAMMA);
    const manager = await newManager();
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(3);

    await fsp.rm(gammaFile);
    const embedSpy = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(embedSpy)).toEqual([]);
    } finally {
      embedSpy.mockRestore();
    }

    expect(manager.getStats().totalChunks).toBe(2);
    expect(await sourcesOf(manager, GAMMA)).toEqual(['alpha.md', 'beta.md']);
    // Control: the spy does see chunk embeddings when a new file is indexed.
    await writeDoc('delta.md', 'delta document about volcanic basalt columns');
    const controlSpy = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(controlSpy)).toHaveLength(1);
    } finally {
      controlSpy.mockRestore();
    }
    expect(manager.getStats().totalChunks).toBe(3);
    await fsp.rm(path.join(kbRoot, KB, 'delta.md'));
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(2);
    // The survivors still rank correctly after the id renumbering.
    const best = await manager.similaritySearch(BETA, 1, 100, KB);
    expect(path.basename(String(best[0].metadata.source))).toBe('beta.md');

    // The purge is persisted: a fresh manager sees the same index.
    const reloaded = await newManager();
    expect(reloaded.getStats().totalChunks).toBe(2);
    expect(await sourcesOf(reloaded, GAMMA)).toEqual(['alpha.md', 'beta.md']);
  });

  it('removes the hash sidecar and chunk manifest of the deleted file only', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    const indexDir = path.join(kbRoot, KB, '.index');
    expect((await fsp.readdir(indexDir)).sort()).toEqual([
      'alpha.md', 'alpha.md.chunks.json', 'beta.md', 'beta.md.chunks.json',
    ]);
    // A ledger-like file at the top of .index must survive the cleanup.
    await fsp.writeFile(path.join(indexDir, 'relevance-feedback.jsonl'), '{}\n');

    await fsp.rm(betaFile);
    await manager.updateIndex();
    expect((await fsp.readdir(indexDir)).sort()).toEqual([
      'alpha.md', 'alpha.md.chunks.json', 'relevance-feedback.jsonl',
    ]);
  });

  it('hides a deleted file from dense retrieval immediately, before any refresh', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    expect(await sourcesOf(manager, BETA)).toEqual(['alpha.md', 'beta.md']);

    await fsp.rm(betaFile);
    // No cache clear: an out-of-band editor delete after an earlier query must
    // be revalidated even while the old positive verdict is still inside its TTL (#1417).
    expect(await sourcesOf(manager, BETA)).toEqual(['alpha.md']);
    // The vector is still there until the refresh purges it.
    expect(manager.getStats().totalChunks).toBe(2);
    // A small k still fills from live documents (dead rows widen the window).
    const top1 = await manager.similaritySearch(BETA, 1, 100, KB);
    expect(top1).toHaveLength(1);
    expect(path.basename(String(top1[0].metadata.source))).toBe('alpha.md');
  });

  it('keeps lexical (and so hybrid) retrieval consistent with a deletion', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const kbPath = path.join(kbRoot, KB);
    const lexical = await LexicalIndex.load(KB, kbPath);
    await lexical.refresh();
    await lexical.save();
    const before = await lexical.query('sourdough', 5);
    expect(before.map((hit) => path.basename(String(hit.metadata.source)))).toEqual(['beta.md']);

    await fsp.rm(betaFile);
    // No cache clear: lexical retrieval must not reuse the earlier positive
    // liveness verdict across this new query (#1417).
    // Stale persisted index, no refresh: the deleted file is still filtered.
    const stale = await (await LexicalIndex.load(KB, kbPath)).query('sourdough', 5);
    expect(stale).toEqual([]);
    const sourceUnit = await (await LexicalIndex.load(KB, kbPath)).query('sourdough', 5, { unit: 'source' });
    expect(sourceUnit).toEqual([]);

    // A refresh drops the entry for good.
    const refreshed = await LexicalIndex.load(KB, kbPath);
    expect((await refreshed.refresh()).removed).toBe(1);
    expect(await refreshed.query('sourdough', 5)).toEqual([]);
    const alpha = await refreshed.query('entanglement', 5);
    expect(alpha.map((hit) => path.basename(String(hit.metadata.source)))).toEqual(['alpha.md']);
  });

  it('converges on the next refresh after a crash between the delete and the purge', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();

    // The file is deleted and the process "crashes" before any refresh ran.
    await fsp.rm(betaFile);
    const afterCrash = await newManager();
    expect(afterCrash.getStats().totalChunks).toBe(2);
    expect(await sourcesOf(afterCrash, BETA)).toEqual(['alpha.md']);

    await afterCrash.updateIndex();
    expect(afterCrash.getStats().totalChunks).toBe(1);

    // Crash after the index was saved but before sidecars were removed:
    // restore the orphan sidecars and confirm the next refresh clears them.
    const indexDir = path.join(kbRoot, KB, '.index');
    await fsp.writeFile(path.join(indexDir, 'beta.md'), 'a'.repeat(64));
    await fsp.writeFile(path.join(indexDir, 'beta.md.chunks.json'), '{}');
    await afterCrash.updateIndex();
    expect((await fsp.readdir(indexDir)).sort()).toEqual(['alpha.md', 'alpha.md.chunks.json']);
    expect(afterCrash.getStats().totalChunks).toBe(1);
  });

  it('drops the persisted index when every document is deleted', async () => {
    const alphaFile = await writeDoc('alpha.md', ALPHA);
    const manager = await newManager();
    await manager.updateIndex();
    await fsp.rm(alphaFile);
    await manager.updateIndex();
    expect(manager.hasLoadedIndex).toBe(false);
    const reloaded = new FaissIndexManager(FAKE_OPTIONS);
    await reloaded.initialize();
    expect(reloaded.hasLoadedIndex).toBe(false);
  });

  it('a scoped refresh purges only that knowledge base', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const otherFile = path.join(kbRoot, 'other', 'gamma.md');
    await fsp.mkdir(path.dirname(otherFile), { recursive: true });
    await fsp.writeFile(otherFile, `# gamma\n\n${GAMMA}\n`);
    const manager = await newManager();
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(3);

    await fsp.rm(betaFile);
    await fsp.rm(otherFile);
    await manager.updateIndex('other');
    expect(manager.getStats().chunkCountsByKb).toEqual({ [KB]: 2 });
    await manager.updateIndex(KB);
    expect(manager.getStats().chunkCountsByKb).toEqual({ [KB]: 1 });
  });

  it('keeps vectors while a KB directory is temporarily missing and serves them once it returns', async () => {
    await writeDoc('alpha.md', ALPHA);
    await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    const kbDir = path.join(kbRoot, KB);
    const aside = path.join(tmpRoot, 'aside');

    // Renamed away (unmounted / moved).
    await fsp.rename(kbDir, aside);
    await manager.updateIndex();
    await manager.updateIndex(KB).catch(() => undefined);
    expect(manager.getStats().totalChunks).toBe(2);
    // Replaced by a plain file.
    await fsp.writeFile(kbDir, 'not a directory');
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(2);
    await fsp.rm(kbDir);
    // Dangling symlink to an unmounted drive.
    await fsp.symlink(path.join(tmpRoot, 'unmounted'), kbDir);
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(2);
    await fsp.rm(kbDir);

    await fsp.rename(aside, kbDir);
    guard.clear();
    const embedSpy = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(embedSpy)).toEqual([]);
    } finally {
      embedSpy.mockRestore();
    }
    expect(manager.getStats().totalChunks).toBe(2);
    expect(await sourcesOf(manager, BETA)).toEqual(['alpha.md', 'beta.md']);
    const reloaded = await newManager();
    expect(await sourcesOf(reloaded, BETA)).toEqual(['alpha.md', 'beta.md']);
  });

  it('re-embeds an unchanged file whose sidecars survived but whose vectors are gone', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    const indexDir = path.join(kbRoot, KB, '.index');
    const savedHash = await fsp.readFile(path.join(indexDir, 'beta.md'));
    const savedManifest = await fsp.readFile(path.join(indexDir, 'beta.md.chunks.json'));

    await fsp.rm(betaFile);
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(1);

    // The file comes back with the old sidecars (race / crash between the
    // purge stat and the sidecar removal).
    await writeDoc('beta.md', BETA);
    await fsp.writeFile(path.join(indexDir, 'beta.md'), savedHash);
    await fsp.writeFile(path.join(indexDir, 'beta.md.chunks.json'), savedManifest);
    guard.clear();
    const embedSpy = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(embedSpy)).toHaveLength(1);
    } finally {
      embedSpy.mockRestore();
    }
    expect(manager.getStats().totalChunks).toBe(2);
    expect(await sourcesOf(manager, BETA)).toEqual(['alpha.md', 'beta.md']);
    // Converged: a further refresh embeds nothing.
    const again = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(again)).toEqual([]);
    } finally {
      again.mockRestore();
    }
  });

  it('leaves sidecars alone for a source that still has vectors', async () => {
    await writeDoc('alpha.md', ALPHA);
    const betaFile = await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    // Vectors untagged for a scoped refresh: purge by scope skips them.
    const adapter = (manager as unknown as { faissIndex: { docstoreDocuments(): Array<{ metadata: Record<string, unknown> }> } }).faissIndex;
    for (const doc of adapter.docstoreDocuments()) {
      if (String(doc.metadata.source).endsWith('beta.md')) delete doc.metadata.knowledgeBase;
    }
    await fsp.rm(betaFile);
    await manager.updateIndex(KB);
    expect(manager.getStats().totalChunks).toBe(2);
    const indexDir = path.join(kbRoot, KB, '.index');
    expect(await fsp.readdir(indexDir)).toEqual(expect.arrayContaining(['beta.md', 'beta.md.chunks.json']));
  });

  it('lexical query terminates when a dead hit maps to no entry key', async () => {
    const kbPath = path.join(kbRoot, KB);
    await fsp.mkdir(kbPath, { recursive: true });
    const lexical = await LexicalIndex.load(KB, kbPath);
    const controlled = lexical as unknown as { entries: Map<string, unknown> };
    controlled.entries.set('stored-under-another-key.md', {
      sha256: 'sha',
      chunks: [{
        pageContent: 'phantom marker text',
        metadata: { source: path.join(kbPath, 'ghost.md'), relativePath: `${KB}/ghost.md`, chunkIndex: 0 },
      }],
    });
    expect(await lexical.query('phantom marker', 3)).toEqual([]);
  });

  it('keeps vectors of a KB that is an empty directory (mountpoint) and serves them when it is restored', async () => {
    await writeDoc('alpha.md', ALPHA);
    await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    const kbDir = path.join(kbRoot, KB);
    const aside = path.join(tmpRoot, 'aside-mount');
    await fsp.rename(kbDir, aside);
    await fsp.mkdir(kbDir);
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(2);
    await fsp.rm(kbDir, { recursive: true });
    await fsp.rename(aside, kbDir);
    guard.clear();
    const embedSpy = spyOnEmbeddings(manager);
    try {
      await manager.updateIndex();
      expect(chunkEmbedCalls(embedSpy)).toEqual([]);
    } finally {
      embedSpy.mockRestore();
    }
    expect(await sourcesOf(manager, BETA)).toEqual(['alpha.md', 'beta.md']);
  });

  it('still purges a KB whose files were all deleted (its .index remains)', async () => {
    const only = await writeDoc('alpha.md', ALPHA);
    await writeDoc('keep.md', BETA);
    const other = path.join(kbRoot, 'other', 'gamma.md');
    await fsp.mkdir(path.dirname(other), { recursive: true });
    await fsp.writeFile(other, `# gamma\n\n${GAMMA}\n`);
    const manager = await newManager();
    await manager.updateIndex();
    await fsp.rm(other);
    await fsp.rm(only);
    await fsp.rm(path.join(kbRoot, KB, 'keep.md'));
    await manager.updateIndex();
    expect(manager.hasLoadedIndex).toBe(false);
  });

  it('does not duplicate the corpus when a legacy index points at a relocated root', async () => {
    await writeDoc('alpha.md', ALPHA);
    await writeDoc('beta.md', BETA);
    const manager = await newManager();
    await manager.updateIndex();
    // Simulate a legacy docstore from another root: no relativePath/knowledgeBase.
    const adapter = (manager as unknown as { faissIndex: { docstoreDocuments(): Array<{ metadata: Record<string, unknown> }> } }).faissIndex;
    for (const doc of adapter.docstoreDocuments()) {
      doc.metadata.source = String(doc.metadata.source).replace(kbRoot, '/old/root');
      delete doc.metadata.relativePath;
      delete doc.metadata.knowledgeBase;
    }
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(2);
  });

  it('never returns a deleted document after a bulk delete (fails closed past the stat budget)', async () => {
    const total = 700;
    for (let i = 0; i < total; i += 1) {
      await writeDoc(`d${i}.md`, `unique note ${i} token${(i * 7919) % 10007}`);
    }
    const manager = await newManager();
    await manager.updateIndex();
    for (let i = 0; i < total; i += 1) {
      if (i % 350 !== 0) await fsp.rm(path.join(kbRoot, KB, `d${i}.md`));
    }
    guard.clear();
    for (const scope of [undefined, KB]) {
      const hits = await manager.similaritySearch('unique note 5 token', 5, 100, scope);
      for (const hit of hits) {
        const n = Number(path.basename(String(hit.metadata.source)).slice(1, -3));
        expect(n % 350).toBe(0);
      }
    }
  }, 120_000);

  it('a scoped search in a multi-KB index returns k results when nothing was deleted', async () => {
    for (let i = 0; i < 1200; i += 1) {
      await writeDoc(`b${i}.md`, `big note ${i} alpha${i % 97}`);
    }
    for (let i = 0; i < 20; i += 1) {
      const file = path.join(kbRoot, 'other', `s${i}.md`);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, `# s${i}\n\nsmall memo ${i} zeta${i}\n`);
    }
    const manager = await newManager();
    await manager.updateIndex();
    guard.clear();
    // The query matches the big KB, so out-of-scope rows dominate the raw window;
    // they must not consume the guard's stat budget.
    for (const query of ['big note 5 alpha5', 'big note 77 alpha77', 'unrelated words']) {
      guard.clear();
      const hits = await manager.similaritySearch(query, 10, 1e9, 'other');
      expect(hits).toHaveLength(10);
      for (const hit of hits) expect(String(hit.metadata.source)).toContain(`${path.sep}other${path.sep}`);
    }
  }, 120_000);

  it('reloads a newer persisted generation before incremental update so a foreign reindex is not rolled back', async () => {
    const sharedFile = await writeDoc('shared.md', 'version one original zebra content');
    const warmManager = await newManager();
    await warmManager.updateIndex();
    expect(await sourcesOf(warmManager, 'zebra')).toContain('shared.md');

    // Simulate a foreign process (`kb reindex`) updating an existing file and
    // committing a new index generation + matching hash sidecars while
    // `warmManager` stays loaded with v1 in memory.
    await fsp.writeFile(sharedFile, '# shared\n\nversion two rebuilt giraffe content\n');
    const foreignManager = await newManager();
    await foreignManager.updateIndex(undefined, { force: true });

    // Meanwhile an accepted lock-free add writes a new document, and the warm
    // server runs an incremental `updateIndex()` once the foreign lock frees.
    await writeDoc('added.md', 'freshly added flamingo note');
    await warmManager.updateIndex();

    // Fresh reader from disk must see BOTH the foreign reindex's v2 content
    // AND the newly added file — never rolled back to warmManager's stale v1.
    const verifyManager = await newManager();
    const adapter = (verifyManager as unknown as {
      faissIndex: { docstoreDocuments(): Array<{ pageContent: string }> };
    }).faissIndex;
    const docs = adapter.docstoreDocuments().map((d) => d.pageContent);
    expect(docs.some((text) => text.includes('giraffe'))).toBe(true);
    expect(docs.some((text) => text.includes('flamingo'))).toBe(true);
    expect(docs.some((text) => text.includes('zebra'))).toBe(false);
  });

  it('invalidates neighborIdentityCache when a delete and add leave ntotal unchanged', async () => {
    const oldFile = await writeDoc('old.md', `${'alpha '.repeat(220)}\n\n${'beta '.repeat(220)}`);
    const manager = await newManager();
    await manager.updateIndex();
    const initialCount = manager.getStats().totalChunks;
    expect(initialCount).toBeGreaterThanOrEqual(2);

    // Populate neighborIdentityCache on the current (adapter, ntotal) pair.
    const beforeHits = await manager.similaritySearch('alpha', 1, 1e9);
    const beforeExpanded = manager.expandWithNeighborContext(beforeHits, { before: 1, after: 1 });
    expect((beforeExpanded[0].contextChunks ?? []).length).toBeGreaterThan(0);

    // Replace old.md with replacement.md having the exact same chunk count in one refresh.
    await fsp.rm(oldFile);
    await writeDoc('replacement.md', `${'gamma '.repeat(220)}\n\n${'delta '.repeat(220)}`);
    await manager.updateIndex();
    expect(manager.getStats().totalChunks).toBe(initialCount);

    guard.clear();
    const afterHits = await manager.similaritySearch('gamma', 1, 1e9);
    expect(path.basename(String(afterHits[0].metadata.source))).toBe('replacement.md');
    const afterExpanded = manager.expandWithNeighborContext(afterHits, { before: 1, after: 1 });
    const afterNeighbors = afterExpanded[0].contextChunks ?? [];
    expect(afterNeighbors.length).toBeGreaterThan(0);
    expect(afterNeighbors.every((doc) => path.basename(String(doc.metadata.source)) === 'replacement.md')).toBe(true);
  });
});
