// Issue #339 — unit tests for src/hybrid-retrieval.ts.
//
// Coverage targets called out in the issue:
//
//   - Fetch sizing across small/medium/large k.
//   - RRF fusion with overlapping and disjoint dense/lexical inputs.
//   - Identity mapping when the same id appears in both lists.
//   - Result assembly preserving the documented (fused) order.
//
// We also cover the lexical-leg orchestrator's policy knobs (refresh
// always vs when-empty) and its per-KB error semantics, since those are
// the only behaviours the adapters had to reimplement consistently.

import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

// Issue #958 — `runLexicalLeg`'s refresh path acquires the real write lock at
// `${FAISS_INDEX_PATH}/lexical/<kbName>/`. With the default FAISS_INDEX_PATH
// (`~/knowledge_bases/.faiss`) and the shared test names ('kb-a', …), the
// suite locked and littered the operator's LIVE lexical index; a timed-out
// concurrent-refresh test could even leave a `.kb-write.lock` behind, breaking
// later runs with "Refresh lock is already held for this model". Redirect the
// whole FAISS tree to a per-run temp dir by mocking the module-load-time const
// so every derived lock/index path lands under `mkdtemp`, never the live index.
//
// This prefix is the sole authority for what the redirect guards trust as
// "temp": the pre-run assertion (beforeAll) refuses to run any refresh test
// unless FAISS_INDEX_PATH resolves under it, and the cleanup (afterAll) refuses
// to delete anything that is not under it. So even if the mock ever failed to
// apply, the suite fails loudly instead of locking — or deleting — the live
// index. The literal is repeated inside the hoisted mock factory below because
// a `jest.mock` factory may not close over module-scope bindings.
const FAISS_TEMP_PREFIX = 'kb-hybrid-faiss-';
jest.mock('./config/paths.js', () => {
  const actual = jest.requireActual<typeof import('./config/paths.js')>('./config/paths.js');
  const nodeOs = jest.requireActual<typeof import('os')>('os');
  const nodePath = jest.requireActual<typeof import('path')>('path');
  const nodeFs = jest.requireActual<typeof import('fs')>('fs');
  const faissRoot = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'kb-hybrid-faiss-'));
  return { ...actual, FAISS_INDEX_PATH: faissRoot };
});

import { DEFAULT_FAISS_INDEX_PATH, FAISS_INDEX_PATH as TEST_FAISS_INDEX_PATH } from './config/paths.js';
import { lexicalIndexFilePath } from './lexical-index.js';
import {
  HYBRID_FETCH_CAP,
  HYBRID_FETCH_MULTIPLIER,
  HYBRID_RRF_C,
  fuseHybridResults,
  fuseHybridResultsWithDiagnostics,
  hybridFetchK,
  runLexicalLeg,
  type HybridChunk,
  type LexicalKb,
} from './hybrid-retrieval.js';
import type { LexicalIndex, LexicalQueryOptions, LexicalSearchResult } from './lexical-index.js';
import { kbSearchFailureMetrics } from './metrics-recording.js';
import { logger } from './logger.js';
import { DEFAULT_C } from './rrf.js';

/** True only for a path the config/paths mock created under `os.tmpdir()`. */
function isRedirectedFaissTempDir(candidate: string): boolean {
  return (
    candidate.startsWith(os.tmpdir()) &&
    path.basename(candidate).startsWith(FAISS_TEMP_PREFIX)
  );
}

function chunk(source: string, chunkIndex: number, score: number, body = `c${chunkIndex}`): HybridChunk {
  return {
    pageContent: `${source}::${body}`,
    metadata: { source, chunkIndex },
    score,
  };
}

describe('hybridFetchK', () => {
  it('returns k * HYBRID_FETCH_MULTIPLIER for small k (matches the prior CLI/eval formula)', () => {
    expect(hybridFetchK(1)).toBe(1 * HYBRID_FETCH_MULTIPLIER);
    expect(hybridFetchK(5)).toBe(5 * HYBRID_FETCH_MULTIPLIER);
    expect(hybridFetchK(10)).toBe(40); // pinned: matches the prior MCP HYBRID_FETCH_K
    expect(hybridFetchK(25)).toBe(25 * HYBRID_FETCH_MULTIPLIER);
  });

  it('clamps fetch to HYBRID_FETCH_CAP for medium k', () => {
    // The cap kicks in once k * 4 > 200, i.e. k > 50.
    expect(hybridFetchK(50)).toBe(200);
    expect(hybridFetchK(51)).toBe(HYBRID_FETCH_CAP);
    expect(hybridFetchK(100)).toBe(HYBRID_FETCH_CAP);
  });

  it('falls back to k itself for very large k so we never fetch fewer than the requested top-k', () => {
    // For k > HYBRID_FETCH_CAP the cap would otherwise lower us below k. The
    // `Math.max(..., k)` guard prevents that.
    expect(hybridFetchK(HYBRID_FETCH_CAP)).toBe(HYBRID_FETCH_CAP);
    expect(hybridFetchK(HYBRID_FETCH_CAP + 1)).toBe(HYBRID_FETCH_CAP + 1);
    expect(hybridFetchK(1000)).toBe(1000);
  });

  it('rejects non-positive, non-integer, and non-finite k', () => {
    expect(() => hybridFetchK(0)).toThrow(/positive integer/);
    expect(() => hybridFetchK(-3)).toThrow(/positive integer/);
    expect(() => hybridFetchK(1.5)).toThrow(/positive integer/);
    expect(() => hybridFetchK(Number.NaN)).toThrow(/positive integer/);
    expect(() => hybridFetchK(Number.POSITIVE_INFINITY)).toThrow(/positive integer/);
  });
});

describe('fuseHybridResults', () => {
  it('returns disjoint lists in fused-score order, preserving rank within each leg', () => {
    // Dense: A (rank 1), B (rank 2). Lexical: C (rank 1), D (rank 2).
    // No overlap, so fused score for each id is exactly the single-leg
    // contribution. With c=60: A,C tie at 1/61, B,D tie at 1/62. The tie
    // breaks on insertion order across lists (dense first, then lexical),
    // so the fused order is [A, C, B, D].
    const dense = [chunk('a.md', 0, 0.9), chunk('b.md', 0, 0.8)];
    const lexical = [chunk('c.md', 0, 0.7), chunk('d.md', 0, 0.6)];
    const out = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 4 });
    expect(out.map((r) => r.metadata.source)).toEqual(['a.md', 'c.md', 'b.md', 'd.md']);
    // The first two are tied at 1/(60+1).
    expect(out[0].score).toBeCloseTo(1 / (DEFAULT_C + 1), 12);
    expect(out[1].score).toBeCloseTo(1 / (DEFAULT_C + 1), 12);
    expect(out[2].score).toBeCloseTo(1 / (DEFAULT_C + 2), 12);
    expect(out[3].score).toBeCloseTo(1 / (DEFAULT_C + 2), 12);
  });

  it('sums contributions when the same chunk appears in both legs (overlapping inputs)', () => {
    // Y appears at rank 2 dense and rank 1 lexical → wins.
    // X appears at rank 1 dense and rank 5 lexical → strong dense, weak lexical.
    const dense = [chunk('x.md', 0, 0.9), chunk('y.md', 0, 0.85)];
    const lexical = [
      chunk('y.md', 0, 0.7),
      chunk('w.md', 0, 0.6),
      chunk('v.md', 0, 0.55),
      chunk('u.md', 0, 0.5),
      chunk('x.md', 0, 0.45),
    ];
    const out = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 5 });

    const yScore = 1 / (DEFAULT_C + 2) + 1 / (DEFAULT_C + 1);
    const xScore = 1 / (DEFAULT_C + 1) + 1 / (DEFAULT_C + 5);
    expect(out[0].metadata.source).toBe('y.md');
    expect(out[0].score).toBeCloseTo(yScore, 12);
    expect(out[1].metadata.source).toBe('x.md');
    expect(out[1].score).toBeCloseTo(xScore, 12);

    // The remaining lexical-only ids fill the rest in their lexical-rank order.
    expect(out.slice(2).map((r) => r.metadata.source)).toEqual(['w.md', 'v.md', 'u.md']);
  });

  it('prefers the dense entry when both legs return the same chunk id (identity mapping)', () => {
    // The two legs return the SAME chunk id but with different pageContent.
    // The dense pageContent should win (writes happen lexical-first then dense).
    const dense = [chunk('shared.md', 7, 0.9, 'DENSE-BODY')];
    const lexical = [chunk('shared.md', 7, 0.6, 'LEXICAL-BODY')];
    const out = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 1 });
    expect(out).toHaveLength(1);
    expect(out[0].pageContent).toBe('shared.md::DENSE-BODY');
    // Score is replaced by the fused score, NOT carried from either leg.
    const expected = 1 / (DEFAULT_C + 1) + 1 / (DEFAULT_C + 1);
    expect(out[0].score).toBeCloseTo(expected, 12);
  });

  it('clips to k while preserving fused order', () => {
    const dense = [chunk('a.md', 0, 0.9), chunk('b.md', 0, 0.8), chunk('c.md', 0, 0.7)];
    const lexical = [chunk('a.md', 0, 0.5), chunk('d.md', 0, 0.4)];
    const top1 = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 1 });
    expect(top1).toHaveLength(1);
    expect(top1[0].metadata.source).toBe('a.md');
    const top3 = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 3 });
    expect(top3.map((r) => r.metadata.source)).toEqual(['a.md', 'b.md', 'd.md']);
  });

  it('returns [] when both legs are empty', () => {
    expect(fuseHybridResults({ denseResults: [], lexicalResults: [], k: 10 })).toEqual([]);
  });

  it('handles a single-leg-only query (the other leg returned nothing)', () => {
    const dense = [chunk('a.md', 0, 0.9), chunk('b.md', 0, 0.8)];
    const out = fuseHybridResults({ denseResults: dense, lexicalResults: [], k: 5 });
    expect(out.map((r) => r.metadata.source)).toEqual(['a.md', 'b.md']);
    expect(out[0].score).toBeCloseTo(1 / (DEFAULT_C + 1), 12);
  });

  it('returns dense-distance and lexical-hit side channels for the relevance gate', () => {
    const dense = [chunk('a.md', 0, 0.42), chunk('b.md', 0, 0.73)];
    const lexical = [chunk('b.md', 0, 4.0), chunk('c.md', 0, 3.0)];
    const out = fuseHybridResultsWithDiagnostics({ denseResults: dense, lexicalResults: lexical, k: 3 });

    expect(out.results.map((r) => r.metadata.source)).toEqual(['b.md', 'a.md', 'c.md']);
    expect(out.denseDistanceById.get('a.md#0')).toBe(0.42);
    expect(out.denseDistanceById.get('b.md#0')).toBe(0.73);
    expect(out.lexicalHitIds.has('b.md#0')).toBe(true);
    expect(out.lexicalHitIds.has('c.md#0')).toBe(true);
  });

  it('keeps best-ranked chunk and minimum dense distance on duplicate chunk IDs', () => {
    const dense = [
      chunk('a.md', 0, 0.25, 'dense-best-rank'),
      chunk('a.md', 0, 0.85, 'dense-worse-rank'),
      chunk('b.md', 0, 0.6, 'dense-b-first'),
      chunk('b.md', 0, 0.15, 'dense-b-lower-dist'),
    ];
    const lexical = [
      chunk('c.md', 0, 9.0, 'lexical-best-rank'),
      chunk('c.md', 0, 2.0, 'lexical-worse-rank'),
    ];
    const out = fuseHybridResultsWithDiagnostics({
      denseResults: dense,
      lexicalResults: lexical,
      k: 5,
    });

    const bySource = new Map(out.results.map((r) => [r.metadata.source, r]));
    expect(bySource.get('a.md')?.pageContent).toBe('a.md::dense-best-rank');
    expect(bySource.get('b.md')?.pageContent).toBe('b.md::dense-b-first');
    expect(bySource.get('c.md')?.pageContent).toBe('c.md::lexical-best-rank');
    expect(out.denseDistanceById.get('a.md#0')).toBe(0.25);
    expect(out.denseDistanceById.get('b.md#0')).toBe(0.15);
  });

  it('uses HYBRID_RRF_C by default and accepts an override', () => {
    // Sanity: HYBRID_RRF_C is the rrf module's DEFAULT_C.
    expect(HYBRID_RRF_C).toBe(DEFAULT_C);
    const dense = [chunk('a.md', 0, 0.9)];
    const out = fuseHybridResults({ denseResults: dense, lexicalResults: [], k: 1, c: 1 });
    expect(out[0].score).toBeCloseTo(1 / (1 + 1), 12);
  });

  it('FR-SEARCH-912: changes fused order with per-retriever weights', () => {
    const dense = [chunk('dense-a.md', 0, 0.1), chunk('dense-b.md', 0, 0.2)];
    const lexical = [chunk('lexical-a.md', 0, 10), chunk('lexical-b.md', 0, 9)];

    const out = fuseHybridResults({
      denseResults: dense,
      lexicalResults: lexical,
      k: 4,
      weights: { dense: 0.5, lexical: 2 },
    });

    expect(out.map((result) => result.metadata.source)).toEqual([
      'lexical-a.md',
      'lexical-b.md',
      'dense-a.md',
      'dense-b.md',
    ]);
    expect(out.map((result) => result.score)).toEqual([
      2 / (DEFAULT_C + 1),
      2 / (DEFAULT_C + 2),
      0.5 / (DEFAULT_C + 1),
      0.5 / (DEFAULT_C + 2),
    ]);
  });

  it('FR-SEARCH-912: excludes zero-weight legs from downstream diagnostics', () => {
    const sharedDense = chunk('shared.md', 0, 0.42, 'DENSE');
    const sharedLexical = chunk('shared.md', 0, 8, 'LEXICAL');

    const lexicalDisabled = fuseHybridResultsWithDiagnostics({
      denseResults: [sharedDense],
      lexicalResults: [sharedLexical, chunk('lexical-only.md', 0, 7)],
      k: 2,
      weights: { dense: 1, lexical: 0 },
    });
    expect(lexicalDisabled.results.map((result) => result.metadata.source)).toEqual(['shared.md']);
    expect(lexicalDisabled.lexicalHitIds).toEqual(new Set());
    expect(lexicalDisabled.denseDistanceById.get('shared.md#0')).toBe(0.42);

    const denseDisabled = fuseHybridResultsWithDiagnostics({
      denseResults: [sharedDense, chunk('dense-only.md', 0, 0.5)],
      lexicalResults: [sharedLexical],
      k: 2,
      weights: { dense: 0, lexical: 1 },
    });
    expect(denseDisabled.results.map((result) => result.metadata.source)).toEqual(['shared.md']);
    expect(denseDisabled.denseDistanceById).toEqual(new Map());
    expect(denseDisabled.lexicalHitIds).toEqual(new Set(['shared.md#0']));
  });

  it('FR-SEARCH-912: keeps the default output byte-equal to explicit 1:1 weights', () => {
    const dense = [chunk('a.md', 0, 0.9), chunk('b.md', 0, 0.8)];
    const lexical = [chunk('b.md', 0, 0.7), chunk('c.md', 0, 0.6)];

    const defaultOutput = fuseHybridResults({ denseResults: dense, lexicalResults: lexical, k: 3 });
    const explicitOutput = fuseHybridResults({
      denseResults: dense,
      lexicalResults: lexical,
      k: 3,
      weights: { dense: 1, lexical: 1 },
    });

    expect(JSON.stringify(defaultOutput)).toBe(JSON.stringify(explicitOutput));
  });

  it('rejects non-positive k', () => {
    expect(() =>
      fuseHybridResults({ denseResults: [], lexicalResults: [], k: 0 }),
    ).toThrow(/positive integer/);
  });
});

// -- runLexicalLeg --------------------------------------------------------

interface FakeIndexOptions {
  numFiles: number;
  hits: LexicalSearchResult[];
  /** Return only the requested top-k, as a real lexical index does. */
  limitHits?: boolean;
  /** When set, the next `query` rejects with this error. */
  failQuery?: Error;
  /** When set, the next `refresh` rejects with this error. */
  failRefresh?: Error;
}

function makeFakeIndex(opts: FakeIndexOptions) {
  let files = opts.numFiles;
  const refresh = jest.fn(async () => {
    if (opts.failRefresh) throw opts.failRefresh;
    files = Math.max(files, 1);
    return { added: 1, updated: 0, removed: 0, failed: 0, totalFiles: files, totalChunks: 1 };
  });
  const save = jest.fn(async () => {});
  const query = jest.fn(async (_q: string, k: number, _options?: LexicalQueryOptions) => {
    if (opts.failQuery) throw opts.failQuery;
    return opts.limitHits ? opts.hits.slice(0, k) : opts.hits;
  });
  const numFiles = jest.fn(() => files);
  const idx = { refresh, save, query, numFiles } as unknown as LexicalIndex;
  return { idx, refresh, save, query, numFiles };
}

const KB_LIST: LexicalKb[] = [
  { kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' },
  { kbName: 'kb-b', kbPath: '/tmp/fake/kb-b' },
];

function lexicalHit(source: string, score: number): LexicalSearchResult {
  return { pageContent: `${source}::body`, metadata: { source, chunkIndex: 0 }, score };
}

const filterTempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(filterTempDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
  filterTempDirs.length = 0;
});

// Issue #958 — remove the redirected FAISS tree (write locks + any persisted
// index) created under `os.tmpdir()` by the mocked config/paths module. The
// guard is load-bearing: `recursive`/`force` rm of a mis-resolved path could
// otherwise wipe the operator's live index, so refuse to delete anything that
// is not a temp dir we minted.
afterAll(async () => {
  if (isRedirectedFaissTempDir(TEST_FAISS_INDEX_PATH)) {
    await fsp.rm(TEST_FAISS_INDEX_PATH, { recursive: true, force: true });
  }
});

describe('runLexicalLeg', () => {
  // Issue #958 — refuse to run ANY refresh test unless FAISS_INDEX_PATH was
  // redirected under a temp dir. If the config/paths mock ever failed to apply,
  // this aborts the suite loudly instead of letting the refresh tests silently
  // acquire the write lock on (and persist into) the operator's live index.
  beforeAll(() => {
    if (!isRedirectedFaissTempDir(TEST_FAISS_INDEX_PATH)) {
      throw new Error(
        `Issue #958: FAISS_INDEX_PATH was not redirected to a temp dir (got "${TEST_FAISS_INDEX_PATH}"); ` +
          'refusing to run refresh tests against a real index path.',
      );
    }
  });

  // Issue #958 — the refresh write lock must land under a temp FAISS tree, not
  // the operator's live `~/knowledge_bases/.faiss`. A unique KB name that could
  // never pre-exist proves this run created the lock dir under the temp root
  // and never touched the default (live) index path.
  it('issue #958: acquires the refresh write lock under a temp FAISS tree, not the live index', async () => {
    expect(TEST_FAISS_INDEX_PATH).not.toBe(DEFAULT_FAISS_INDEX_PATH);
    expect(isRedirectedFaissTempDir(TEST_FAISS_INDEX_PATH)).toBe(true);

    const kbName = `kb-issue-958-${process.pid}`;
    const liveLockDir = path.dirname(path.join(DEFAULT_FAISS_INDEX_PATH, 'lexical', kbName, 'index.json'));
    const tempLockDir = path.dirname(lexicalIndexFilePath(kbName));
    expect(tempLockDir.startsWith(TEST_FAISS_INDEX_PATH)).toBe(true);

    const empty = makeFakeIndex({ numFiles: 0, hits: [lexicalHit('a.md', 0.9)] });
    const result = await runLexicalLeg({
      kbs: [{ kbName, kbPath: `/tmp/fake/${kbName}` }],
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
      loadIndex: async () => empty.idx,
      loadFreshIndex: async () => empty.idx,
    });

    expect(result.refreshed).toBe(1);
    // The write lock mkdir-p'd the resource dir under the temp tree...
    await expect(fsp.stat(tempLockDir)).resolves.toBeDefined();
    // ...and never created it under the live index path.
    await expect(fsp.stat(liveLockDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('TS-SEARCH-853: applies metadata filters to lexical hits before fusion', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-hybrid-filter-'));
    filterTempDirs.push(root);

    const makeSource = async (relativePath: string, mtimeIso: string): Promise<string> => {
      const source = path.join(root, relativePath);
      await fsp.mkdir(path.dirname(source), { recursive: true });
      await fsp.writeFile(source, 'content', 'utf-8');
      const mtime = new Date(mtimeIso);
      await fsp.utimes(source, mtime, mtime);
      return source;
    };
    const validSource = await makeSource('runbooks/valid.md', '2026-07-10T00:00:00Z');
    const validSecondSource = await makeSource('runbooks/valid-second.md', '2026-07-10T00:00:00Z');
    const validThirdSource = await makeSource('runbooks/valid-third.md', '2026-07-10T00:00:00Z');
    const wrongTagSource = await makeSource('runbooks/wrong-tag.md', '2026-07-10T00:00:00Z');
    const wrongExtensionSource = await makeSource('runbooks/wrong-extension.txt', '2026-07-10T00:00:00Z');
    const wrongPathSource = await makeSource('notes/wrong-path.md', '2026-07-10T00:00:00Z');
    const tooOldSource = await makeSource('runbooks/too-old.md', '2026-06-01T00:00:00Z');
    const tooNewSource = await makeSource('runbooks/too-new.md', '2026-08-01T00:00:00Z');

    const hit = (
      source: string,
      relativePath: string,
      extension: string,
      tags: string[],
      score: number,
    ): LexicalSearchResult => ({
      pageContent: `${relativePath}::body`,
      metadata: { source, relativePath: `kb/${relativePath}`, extension, tags, chunkIndex: 0 },
      score,
    });
    const hits = [
      hit(wrongTagSource, 'runbooks/wrong-tag.md', '.md', ['other'], 100),
      hit(wrongExtensionSource, 'runbooks/wrong-extension.txt', '.txt', ['adr'], 90),
      hit(wrongPathSource, 'notes/wrong-path.md', '.md', ['adr'], 80),
      hit(tooOldSource, 'runbooks/too-old.md', '.md', ['adr'], 70),
      hit(tooNewSource, 'runbooks/too-new.md', '.md', ['adr'], 60),
      hit(validSource, 'runbooks/valid.md', '.md', ['adr'], 3),
      hit(validSecondSource, 'runbooks/valid-second.md', '.md', ['adr'], 2.5),
      hit(validThirdSource, 'runbooks/valid-third.md', '.md', ['adr'], 2),
    ];
    let metadataFresh = false;
    const refresh = jest.fn(async () => {
      metadataFresh = true;
      return { added: 0, updated: 1, removed: 0, failed: 0, totalFiles: 1, totalChunks: hits.length };
    });
    const save = jest.fn(async () => {});
    const query = jest.fn(async (_q: string, k: number, _options?: LexicalQueryOptions) => {
      const candidates = metadataFresh
        ? hits
        : hits.map((candidate) => ({
            ...candidate,
            metadata: { ...candidate.metadata, tags: ['stale'] },
          }));
      return candidates.slice(0, k);
    });
    const index = {
      idx: {
        refresh,
        save,
        query,
        numFiles: jest.fn(() => 1),
      } as unknown as LexicalIndex,
      refresh,
      save,
      query,
    };

    const result = await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: path.join(root, 'kb-a') }],
      query: 'q',
      fetchK: 2,
      refresh: 'when-empty',
      filters: {
        extensions: ['md'],
        pathGlob: 'runbooks/**',
        tags: ['adr'],
        since: '2026-07-01',
        until: '2026-07-31',
      },
      loadIndex: async () => index.idx,
      loadFreshIndex: async () => index.idx,
    });

    expect(index.refresh).toHaveBeenCalledTimes(1);
    expect(index.save).toHaveBeenCalledTimes(1);
    expect(metadataFresh).toBe(true);
    expect(result.refreshed).toBe(1);
    expect(index.query).toHaveBeenCalledWith('q', 8, expect.objectContaining({ unit: 'chunk' }));
    expect(result.hits.map((h) => h.metadata.relativePath)).toEqual([
      'kb/runbooks/valid.md',
      'kb/runbooks/valid-second.md',
    ]);

    expect(result.hits.map((h) => h.score)).toEqual([3, 2.5]);
    const fused = fuseHybridResults({
      denseResults: [lexicalHit('dense.md', 0.1)],
      lexicalResults: result.hits,
      k: 2,
    });
    expect(fused.map((h) => h.metadata.relativePath)).toEqual([
      undefined,
      'kb/runbooks/valid.md',
    ]);
  });

  it('caps filtered lexical overfetch at the shared hybrid fetch limit', async () => {
    const index = makeFakeIndex({ numFiles: 1, hits: [], limitHits: true });

    await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 51,
      refresh: 'when-empty',
      filters: { tags: ['adr'] },
      loadIndex: async () => index.idx,
      loadFreshIndex: async () => index.idx,
    });

    expect(index.query).toHaveBeenCalledWith('q', HYBRID_FETCH_CAP, expect.objectContaining({ unit: 'chunk' }));
  });

  it('serializes concurrent filtered refreshes for the same KB', async () => {
    let activeWrites = 0;
    let maxActiveWrites = 0;
    const holdWriteLock = async (): Promise<void> => {
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeWrites -= 1;
    };
    const refresh = jest.fn(async () => {
      await holdWriteLock();
      return { added: 0, updated: 0, removed: 0, failed: 0, totalFiles: 1, totalChunks: 1 };
    });
    const save = jest.fn(async () => holdWriteLock());
    const query = jest.fn(async (_q: string, _k: number, _options?: LexicalQueryOptions) => []);
    const idx = {
      refresh,
      save,
      query,
      numFiles: jest.fn(() => 1),
    } as unknown as LexicalIndex;
    const options = {
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 2,
      refresh: 'when-empty' as const,
      filters: { tags: ['adr'] },
      loadIndex: async () => idx,
      loadFreshIndex: async () => idx,
    };

    await Promise.all([runLexicalLeg(options), runLexicalLeg(options)]);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    expect(maxActiveWrites).toBe(1);
  });

  it('serializes concurrent unfiltered refreshes for an empty KB', async () => {
    let activeWrites = 0;
    let maxActiveWrites = 0;
    const holdWriteLock = async (): Promise<void> => {
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeWrites -= 1;
    };
    const refresh = jest.fn(async () => {
      await holdWriteLock();
      return { added: 1, updated: 0, removed: 0, failed: 0, totalFiles: 1, totalChunks: 1 };
    });
    const save = jest.fn(async () => holdWriteLock());
    const query = jest.fn(async (_q: string, _k: number, _options?: LexicalQueryOptions) => []);
    const idx = {
      refresh,
      save,
      query,
      numFiles: jest.fn(() => 0),
    } as unknown as LexicalIndex;
    const options = {
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 2,
      refresh: 'when-empty' as const,
      loadIndex: async () => idx,
      loadFreshIndex: async () => idx,
    };

    await Promise.all([runLexicalLeg(options), runLexicalLeg(options)]);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(2);
    expect(maxActiveWrites).toBe(1);
  });

  it('refreshes only when the index is empty under refresh="when-empty"', async () => {
    const empty = makeFakeIndex({ numFiles: 0, hits: [lexicalHit('a.md', 0.9)] });
    const populated = makeFakeIndex({ numFiles: 5, hits: [lexicalHit('b.md', 0.8)] });
    const loadIndex = jest.fn(async (kbName: string) =>
      kbName === 'kb-a' ? empty.idx : populated.idx,
    );

    const result = await runLexicalLeg({
      kbs: KB_LIST,
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
      loadIndex,
      loadFreshIndex: loadIndex,
    });

    expect(empty.refresh).toHaveBeenCalledTimes(1);
    expect(empty.save).toHaveBeenCalledTimes(1);
    expect(populated.refresh).not.toHaveBeenCalled();
    expect(populated.save).not.toHaveBeenCalled();
    expect(result.refreshed).toBe(1);
    expect(result.failed).toBe(0);
    // Hits are sorted descending by score: a.md (0.9) before b.md (0.8).
    expect(result.hits.map((h) => h.metadata.source)).toEqual(['a.md', 'b.md']);
  });

  it('always refreshes under refresh="always" even when the index is populated', async () => {
    const populated = makeFakeIndex({ numFiles: 5, hits: [lexicalHit('a.md', 0.9)] });
    const loadIndex = jest.fn(async () => populated.idx);
    const result = await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 10,
      refresh: 'always',
      loadIndex,
      loadFreshIndex: loadIndex,
    });
    expect(populated.refresh).toHaveBeenCalledTimes(1);
    expect(populated.save).toHaveBeenCalledTimes(1);
    expect(result.refreshed).toBe(1);
  });

  it('NFR-SEARCH-910: discards a fresh snapshot when persistence fails', async () => {
    const cached = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('persisted.md', 0.8)] });
    const fresh = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('unpersisted.md', 0.9)] });
    fresh.save.mockRejectedValueOnce(new Error('save failed'));
    const invalidateIndex = jest.fn((_kbName: string, _kbPath: string): void => {});

    const failedRefresh = await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 10,
      refresh: 'always',
      loadIndex: async () => cached.idx,
      loadFreshIndex: async () => fresh.idx,
      invalidateIndex,
    });
    const laterQuery = await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
      loadIndex: async () => cached.idx,
      loadFreshIndex: async () => fresh.idx,
      invalidateIndex,
    });

    expect(failedRefresh.failed).toBe(1);
    expect(invalidateIndex).not.toHaveBeenCalled();
    expect(cached.refresh).not.toHaveBeenCalled();
    expect(laterQuery.hits.map((hit) => hit.metadata.source)).toEqual(['persisted.md']);
  });

  it('NFR-SEARCH-910: invalidates the cached snapshot only after refresh persistence', async () => {
    const cached = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('persisted.md', 0.8)] });
    const fresh = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('refreshed.md', 0.9)] });
    const invalidateIndex = jest.fn((_kbName: string, _kbPath: string): void => {});

    const result = await runLexicalLeg({
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 10,
      refresh: 'always',
      loadIndex: async () => cached.idx,
      loadFreshIndex: async () => fresh.idx,
      invalidateIndex,
    });

    expect(fresh.refresh).toHaveBeenCalledTimes(1);
    expect(fresh.save).toHaveBeenCalledTimes(1);
    expect(invalidateIndex).toHaveBeenCalledWith('kb-a', '/tmp/fake/kb-a');
    expect(cached.refresh).not.toHaveBeenCalled();
    expect(result.hits.map((hit) => hit.metadata.source)).toEqual(['refreshed.md']);
  });

  it('NFR-SEARCH-910: gives concurrent readers a coherent cached snapshot during refresh', async () => {
    const cached = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('persisted.md', 0.8)] });
    const fresh = makeFakeIndex({ numFiles: 1, hits: [lexicalHit('refreshed.md', 0.9)] });
    let cachedSnapshot = cached.idx;
    let releaseRefresh!: () => void;
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    fresh.refresh.mockImplementationOnce(async () => {
      markRefreshStarted();
      await new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      return { added: 0, updated: 1, removed: 0, failed: 0, totalFiles: 1, totalChunks: 1 };
    });
    const options = {
      kbs: [{ kbName: 'kb-a', kbPath: '/tmp/fake/kb-a' }],
      query: 'q',
      fetchK: 10,
      loadIndex: async () => cachedSnapshot,
      loadFreshIndex: async () => fresh.idx,
      invalidateIndex: (): void => {
        cachedSnapshot = fresh.idx;
      },
    };

    const refresh = runLexicalLeg({ ...options, refresh: 'always' });
    await refreshStarted;
    const concurrentReader = await runLexicalLeg({ ...options, refresh: 'when-empty' });
    expect(concurrentReader.hits.map((hit) => hit.metadata.source)).toEqual(['persisted.md']);

    releaseRefresh();
    await expect(refresh).resolves.toMatchObject({ refreshed: 1, failed: 0 });
    const laterReader = await runLexicalLeg({ ...options, refresh: 'when-empty' });
    expect(laterReader.hits.map((hit) => hit.metadata.source)).toEqual(['refreshed.md']);
  });

  it('survives per-KB load/query failures, counts them in failed, and notifies onError', async () => {
    const ok = makeFakeIndex({ numFiles: 5, hits: [lexicalHit('a.md', 0.9)] });
    const failingQuery = makeFakeIndex({
      numFiles: 5,
      hits: [],
      failQuery: new Error('boom-query'),
    });
    const loadIndex = jest.fn(async (kbName: string) => {
      if (kbName === 'kb-a') return ok.idx;
      if (kbName === 'kb-b') return failingQuery.idx;
      throw new Error('boom-load');
    });
    const onError = jest.fn();
    const kbs: LexicalKb[] = [
      { kbName: 'kb-a', kbPath: '/tmp/a' },
      { kbName: 'kb-b', kbPath: '/tmp/b' },
      { kbName: 'kb-c', kbPath: '/tmp/c' },
    ];
    const result = await runLexicalLeg({
      kbs,
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
      loadIndex,
      onError,
    });
    expect(result.failed).toBe(2);
    expect(result.refreshed).toBe(0);
    expect(result.hits.map((h) => h.metadata.source)).toEqual(['a.md']);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls.map(([kbName]) => kbName).sort()).toEqual(['kb-b', 'kb-c']);
  });

  it('clips merged hits to fetchK after sorting by score', async () => {
    const a = makeFakeIndex({
      numFiles: 5,
      hits: [lexicalHit('a1', 0.9), lexicalHit('a2', 0.5)],
    });
    const b = makeFakeIndex({
      numFiles: 5,
      hits: [lexicalHit('b1', 0.95), lexicalHit('b2', 0.4)],
    });
    const loadIndex = jest.fn(async (kbName: string) => (kbName === 'kb-a' ? a.idx : b.idx));
    const result = await runLexicalLeg({
      kbs: KB_LIST,
      query: 'q',
      fetchK: 2,
      refresh: 'when-empty',
      loadIndex,
    });
    // After sort: b1 (0.95), a1 (0.9), a2 (0.5), b2 (0.4) → top-2 = [b1, a1].
    expect(result.hits.map((h) => h.metadata.source)).toEqual(['b1', 'a1']);
  });

  it('returns an empty result for an empty KB list', async () => {
    const result = await runLexicalLeg({
      kbs: [],
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
    });
    expect(result).toEqual({ hits: [], refreshed: 0, failed: 0, failedKbs: [] });
  });

  // Issue #737 — a deliberately-broken KB must increment the process metric
  // and surface its NAME (not path) so a partial "search everything" result is
  // never silent.
  it('records kbSearchFailureMetrics and names the failed KB when a KB fails', async () => {
    kbSearchFailureMetrics.reset();
    const ok = makeFakeIndex({ numFiles: 5, hits: [lexicalHit('a.md', 0.9)] });
    const loadIndex = jest.fn(async (kbName: string) => {
      if (kbName === 'kb-a') return ok.idx;
      throw new Error('corrupt index');
    });
    const result = await runLexicalLeg({
      kbs: [
        { kbName: 'kb-a', kbPath: '/tmp/secret/kb-a' },
        { kbName: 'kb-b', kbPath: '/tmp/secret/kb-b' },
      ],
      query: 'q',
      fetchK: 10,
      refresh: 'when-empty',
      loadIndex,
    });

    expect(result.failed).toBe(1);
    expect(result.failedKbs).toEqual(['kb-b']);

    const snapshot = kbSearchFailureMetrics.snapshot();
    expect(snapshot.total).toBe(1);
    expect(snapshot.by_kb).toEqual({ 'kb-b': 1 });
    // KB name only — the absolute path must never leak into the metric label.
    expect(Object.keys(snapshot.by_kb)).not.toContain('/tmp/secret/kb-b');
  });

  // Issue #737 — with no caller-supplied onError, the failure is logged rather
  // than silently swallowed.
  it('logs a warning via the default onError when the caller supplies none', async () => {
    kbSearchFailureMetrics.reset();
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    try {
      const loadIndex = jest.fn(async () => {
        throw new Error('boom-load');
      });
      const result = await runLexicalLeg({
        kbs: [{ kbName: 'kb-x', kbPath: '/tmp/fake/kb-x' }],
        query: 'q',
        fetchK: 10,
        refresh: 'when-empty',
        loadIndex,
      });
      expect(result.failed).toBe(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const message = String(warnSpy.mock.calls[0][0]);
      expect(message).toContain('kb-x');
      expect(message).not.toContain('/tmp/fake/kb-x');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
