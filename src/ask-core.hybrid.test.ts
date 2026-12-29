import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  AskExecutionError,
  answerWithEvidence,
  executeAsk,
  retrieveAskEvidence,
  type AskExecutionArgs,
  type RunAskCoreDeps,
} from './ask-core.js';
import { AnswerCache } from './ask-answer-cache.js';
import { hybridFetchK } from './hybrid-retrieval.js';
import { setRerankerFactoryForTests } from './reranker.js';

interface Doc {
  pageContent: string;
  metadata: Record<string, unknown>;
  score: number;
}

function denseDoc(source: string, content: string, score: number): Doc {
  const policySource = source.endsWith('/a.md')
    ? path.join(process.cwd(), 'src/ask-core.ts')
    : source.endsWith('/b.md')
      ? path.join(process.cwd(), 'src/ask-core.test.ts')
      : path.join(process.cwd(), 'src/ask-core.hybrid.test.ts');
  return {
    pageContent: content,
    metadata: { knowledgeBase: 'ops', relativePath: source, source: policySource, chunkIndex: 0 },
    score,
  };
}

function makeManager(denseResults: Doc[]): { similaritySearch: jest.Mock } & Record<string, unknown> {
  return {
    modelDir: '/tmp/kb-ask-hybrid-model',
    initialize: jest.fn(async () => {}),
    updateIndex: jest.fn(async () => {}),
    similaritySearch: jest.fn(async () => denseResults),
  };
}

interface HybridDepsOverrides {
  manager: ReturnType<typeof makeManager>;
  lexicalHits?: Doc[];
  answerCache?: AnswerCache;
  listLexicalKbs?: jest.Mock;
  runLexicalLeg?: jest.Mock;
  loadLexicalIndex?: RunAskCoreDeps['loadLexicalIndex'];
  loadFreshLexicalIndex?: RunAskCoreDeps['loadFreshLexicalIndex'];
  invalidateLexicalIndex?: RunAskCoreDeps['invalidateLexicalIndex'];
  callChatCompletion?: jest.Mock;
}

function makeDeps(overrides: HybridDepsOverrides): RunAskCoreDeps {
  const listLexicalKbs = overrides.listLexicalKbs
    ?? jest.fn(async () => [{ kbName: 'ops', kbPath: '/tmp/ops' }]);
  const runLexicalLeg = overrides.runLexicalLeg
    ?? jest.fn(async () => ({ hits: overrides.lexicalHits ?? [], refreshed: 0, failed: 0 }));
  const callChatCompletion = overrides.callChatCompletion
    ?? jest.fn(async () => ({ content: 'grounded answer', model: 'qwen3', raw: {} }));
  return {
    bootstrapLayout: jest.fn(async () => {}),
    resolveActiveModel: jest.fn(async () => 'ollama__nomic-embed-text-latest') as RunAskCoreDeps['resolveActiveModel'],
    loadManagerForModel: jest.fn(async () => overrides.manager as never),
    loadReadOnlyIndex: jest.fn(async () => {}),
    withWriteLock: (jest.fn(async <T>(_resource: string, action: () => Promise<T>) => action())) as RunAskCoreDeps['withWriteLock'],
    callChatCompletion: callChatCompletion as unknown as RunAskCoreDeps['callChatCompletion'],
    answerCache: overrides.answerCache ?? new AnswerCache({ enabled: false, indexPath: '/tmp/kb-ask-hybrid-cache' }),
    listLexicalKbs: listLexicalKbs as unknown as RunAskCoreDeps['listLexicalKbs'],
    runLexicalLeg: runLexicalLeg as unknown as RunAskCoreDeps['runLexicalLeg'],
    loadLexicalIndex: overrides.loadLexicalIndex,
    loadFreshLexicalIndex: overrides.loadFreshLexicalIndex,
    invalidateLexicalIndex: overrides.invalidateLexicalIndex,
  };
}

function askArgs(question: string, overrides: Partial<AskExecutionArgs> = {}): AskExecutionArgs {
  return {
    question,
    kb: 'ops',
    k: 8,
    contextBudgetTokens: 6000,
    refresh: false,
    timing: true,
    ...overrides,
  };
}

describe('ask retrieval modes (#732)', () => {
  const prevEndpoint = process.env.KB_LLM_ENDPOINT;
  const prevRerank = process.env.KB_RERANK;
  const prevDenseWeight = process.env.KB_HYBRID_DENSE_WEIGHT;
  const prevLexicalWeight = process.env.KB_HYBRID_LEXICAL_WEIGHT;

  beforeEach(() => {
    process.env.KB_LLM_ENDPOINT = 'http://127.0.0.1:8080/v1/chat/completions';
    delete process.env.KB_RERANK;
    delete process.env.KB_HYBRID_DENSE_WEIGHT;
    delete process.env.KB_HYBRID_LEXICAL_WEIGHT;
  });

  afterEach(() => {
    if (prevEndpoint === undefined) delete process.env.KB_LLM_ENDPOINT;
    else process.env.KB_LLM_ENDPOINT = prevEndpoint;
    if (prevRerank === undefined) delete process.env.KB_RERANK;
    else process.env.KB_RERANK = prevRerank;
    if (prevDenseWeight === undefined) delete process.env.KB_HYBRID_DENSE_WEIGHT;
    else process.env.KB_HYBRID_DENSE_WEIGHT = prevDenseWeight;
    if (prevLexicalWeight === undefined) delete process.env.KB_HYBRID_LEXICAL_WEIGHT;
    else process.env.KB_HYBRID_LEXICAL_WEIGHT = prevLexicalWeight;
  });

  it('mode=hybrid reaches the hybrid retrieval leg (dense over-fetch + lexical fusion)', async () => {
    const manager = makeManager([denseDoc('runbooks/a.md', 'Dense hit about rollback.', 0.1)]);
    const listLexicalKbs = jest.fn(async (..._args: any[]) => [{ kbName: 'ops', kbPath: '/tmp/ops' }]);
    const runLexicalLeg = jest.fn(async (..._args: any[]) => ({
      hits: [denseDoc('runbooks/b.md', 'Lexical hit about rollback.', 3.2)],
      refreshed: 0,
      failed: 0,
    }));
    const deps = makeDeps({ manager, listLexicalKbs, runLexicalLeg });

    const result = await executeAsk(askArgs('What changed?', { searchMode: 'hybrid' }), deps, Date.now());

    expect(result.retrieval.search_mode).toBe('hybrid');
    // Dense leg over-fetches with an unbounded threshold to give RRF room.
    expect(manager.similaritySearch).toHaveBeenCalledWith(
      'What changed?',
      hybridFetchK(8),
      Number.POSITIVE_INFINITY,
      'ops',
      undefined,
      expect.anything(),
    );
    expect(listLexicalKbs).toHaveBeenCalledWith('ops');
    expect(runLexicalLeg).toHaveBeenCalledTimes(1);
    // Both legs' chunks are fused into the cited evidence.
    const citedPaths = result.citations.map((c) => c.path).sort();
    expect(citedPaths).toEqual(['runbooks/a.md', 'runbooks/b.md']);
  });

  it('mode=lexical runs the BM25 leg only (no dense FAISS search)', async () => {
    const manager = makeManager([]);
    const runLexicalLeg = jest.fn(async (..._args: any[]) => ({
      hits: [denseDoc('runbooks/only.md', 'Lexical-only hit.', 4.0)],
      refreshed: 0,
      failed: 0,
    }));
    const deps = makeDeps({ manager, runLexicalLeg });

    const result = await executeAsk(askArgs('INDEX_NOT_INITIALIZED', { searchMode: 'lexical' }), deps, Date.now());

    expect(result.retrieval.search_mode).toBe('lexical');
    expect(manager.similaritySearch).not.toHaveBeenCalled();
    expect(runLexicalLeg).toHaveBeenCalledTimes(1);
    expect(result.citations.map((c) => c.path)).toEqual(['runbooks/only.md']);
  });

  it('FR-SEARCH-912: applies process-wide weights to ask hybrid retrieval', async () => {
    process.env.KB_HYBRID_DENSE_WEIGHT = '0';
    process.env.KB_HYBRID_LEXICAL_WEIGHT = '2';
    const manager = makeManager([denseDoc('runbooks/a.md', 'Dense hit.', 0.1)]);
    const deps = makeDeps({
      manager,
      lexicalHits: [denseDoc('runbooks/b.md', 'Lexical hit.', 4)],
    });

    const result = await executeAsk(
      askArgs('What changed?', { searchMode: 'hybrid', k: 1 }),
      deps,
      Date.now(),
    );

    expect(result.citations.map((citation) => citation.path)).toEqual(['runbooks/b.md']);
  });

  it('NFR-SEARCH-910: forwards the shared lexical loader to the ask lexical leg', async () => {
    const manager = makeManager([]);
    const loadLexicalIndex = jest.fn<NonNullable<RunAskCoreDeps['loadLexicalIndex']>>();
    const loadFreshLexicalIndex = jest.fn<NonNullable<RunAskCoreDeps['loadFreshLexicalIndex']>>();
    const invalidateLexicalIndex = jest.fn<NonNullable<RunAskCoreDeps['invalidateLexicalIndex']>>();
    const runLexicalLeg = jest.fn(async (..._args: any[]) => ({
      hits: [denseDoc('runbooks/only.md', 'Lexical-only hit.', 4.0)],
      refreshed: 0,
      failed: 0,
    }));
    const deps = makeDeps({
      manager,
      runLexicalLeg,
      loadLexicalIndex,
      loadFreshLexicalIndex,
      invalidateLexicalIndex,
    });

    await executeAsk(askArgs('INDEX_NOT_INITIALIZED', { searchMode: 'lexical' }), deps, Date.now());

    expect(runLexicalLeg).toHaveBeenCalledWith(expect.objectContaining({
      loadIndex: loadLexicalIndex,
      loadFreshIndex: loadFreshLexicalIndex,
      invalidateIndex: invalidateLexicalIndex,
    }));
  });

  it('default mode stays dense for a prose query (backward compatible)', async () => {
    const manager = makeManager([denseDoc('runbooks/a.md', 'Dense answer.', 0.1)]);
    const listLexicalKbs = jest.fn(async (..._args: any[]) => [{ kbName: 'ops', kbPath: '/tmp/ops' }]);
    const runLexicalLeg = jest.fn(async (..._args: any[]) => ({ hits: [], refreshed: 0, failed: 0 }));
    const deps = makeDeps({ manager, listLexicalKbs, runLexicalLeg });

    const result = await executeAsk(askArgs('What changed during the deploy?'), deps, Date.now());

    expect(result.retrieval.search_mode).toBe('dense');
    // Dense signature: bounded top-k, no threshold, no lexical leg.
    expect(manager.similaritySearch).toHaveBeenCalledWith(
      'What changed during the deploy?',
      8,
      undefined,
      'ops',
      undefined,
      expect.anything(),
    );
    expect(listLexicalKbs).not.toHaveBeenCalled();
    expect(runLexicalLeg).not.toHaveBeenCalled();
  });

  it('default mode=auto upgrades a code/error-token query to hybrid', async () => {
    const manager = makeManager([denseDoc('src/foo.md', 'Dense hit.', 0.1)]);
    const runLexicalLeg = jest.fn(async () => ({
      hits: [denseDoc('src/bar.md', 'Lexical hit.', 2.0)],
      refreshed: 0,
      failed: 0,
    }));
    const deps = makeDeps({ manager, runLexicalLeg });

    const result = await executeAsk(askArgs('why does src/foo.ts throw TypeError?'), deps, Date.now());

    expect(result.retrieval.search_mode).toBe('hybrid');
    expect(runLexicalLeg).toHaveBeenCalledTimes(1);
  });
});

describe('ask lexical coverage (#1494)', () => {
  const prevEndpoint = process.env.KB_LLM_ENDPOINT;
  let cacheDir: string;

  beforeEach(async () => {
    process.env.KB_LLM_ENDPOINT = 'http://127.0.0.1:8080/v1/chat/completions';
    cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-lex-cov-'));
  });

  afterEach(async () => {
    if (prevEndpoint === undefined) delete process.env.KB_LLM_ENDPOINT;
    else process.env.KB_LLM_ENDPOINT = prevEndpoint;
    await fsp.rm(cacheDir, { recursive: true, force: true });
  });

  it('mode=lexical throws when every scoped KB fails and surfaces partial coverage otherwise', async () => {
    const manager = makeManager([]);
    const listLexicalKbs = jest.fn(async () => [
      { kbName: 'alpha', kbPath: '/tmp/alpha' },
      { kbName: 'beta', kbPath: '/tmp/beta' },
    ]);

    const partialDeps = makeDeps({
      manager,
      listLexicalKbs,
      runLexicalLeg: jest.fn(async () => ({
        hits: [denseDoc('runbooks/only.md', 'Surviving hit.', 3.0)],
        refreshed: 0,
        failed: 1,
        failedKbs: ['alpha'],
      })),
    });
    const partial = await executeAsk(
      askArgs('INDEX_NOT_INITIALIZED', { kb: undefined, kbs: ['alpha', 'beta'], searchMode: 'lexical' }),
      partialDeps,
      Date.now(),
    );
    expect(partial.lexical_coverage).toEqual({ scoped: 2, failed: 1 });

    const totalFailDeps = makeDeps({
      manager,
      listLexicalKbs,
      runLexicalLeg: jest.fn(async () => ({
        hits: [],
        refreshed: 0,
        failed: 2,
        failedKbs: ['alpha', 'beta'],
      })),
    });
    await expect(
      executeAsk(
        askArgs('INDEX_NOT_INITIALIZED', { kb: undefined, kbs: ['alpha', 'beta'], searchMode: 'lexical' }),
        totalFailDeps,
        Date.now(),
      ),
    ).rejects.toThrow(AskExecutionError);
    await expect(
      executeAsk(
        askArgs('INDEX_NOT_INITIALIZED', { kb: undefined, kbs: ['alpha', 'beta'], searchMode: 'lexical' }),
        totalFailDeps,
        Date.now(),
      ),
    ).rejects.toThrow('lexical retrieval failed for every scoped knowledge base: alpha, beta');

    const emptyScopeDeps = makeDeps({
      manager,
      listLexicalKbs: jest.fn(async () => []),
      runLexicalLeg: jest.fn(async () => ({ hits: [], refreshed: 0, failed: 0, failedKbs: [] })),
    });
    const emptyScope = await executeAsk(
      askArgs('INDEX_NOT_INITIALIZED', { kb: undefined, kbs: [], searchMode: 'lexical' }),
      emptyScopeDeps,
      Date.now(),
    );
    expect(emptyScope.lexical_coverage).toBeUndefined();
  });

  it('preserves lexicalCoverage across retrieveAskEvidence and answerWithEvidence', async () => {
    const manager = makeManager([]);
    const deps = makeDeps({
      manager,
      listLexicalKbs: jest.fn(async () => [
        { kbName: 'alpha', kbPath: '/tmp/alpha' },
        { kbName: 'beta', kbPath: '/tmp/beta' },
      ]),
      runLexicalLeg: jest.fn(async () => ({
        hits: [],
        refreshed: 0,
        failed: 1,
        failedKbs: ['beta'],
      })),
    });
    const args = askArgs('NO_HITS_TOKEN', {
      kb: undefined,
      kbs: ['alpha', 'beta'],
      searchMode: 'lexical',
      timing: false,
    });

    const evidence = await retrieveAskEvidence(args, deps);
    expect(evidence.lexicalCoverage).toEqual({ scoped: 2, failed: 1 });

    const result = await answerWithEvidence(args, evidence, deps, Date.now());
    expect(result.lexical_coverage).toEqual({ scoped: 2, failed: 1 });
    expect(result.abstention_reason).toBe('no_retrieved_context');
  });

  it.each([true, false])(
    'updates lexical_coverage across coverage transitions in hybrid mode (cache enabled=%s)',
    async (cacheEnabled) => {
      const manager = makeManager([]);
      const callChatCompletion = jest.fn(async () => ({ content: 'No context found.', model: 'qwen3', raw: {} }));
      const cache = new AnswerCache({ enabled: cacheEnabled, indexPath: cacheDir });
      const listLexicalKbs = jest.fn(async (...callArgs: unknown[]) => {
        const scope = callArgs[0];
        const all = [
          { kbName: 'alpha', kbPath: '/tmp/alpha' },
          { kbName: 'beta', kbPath: '/tmp/beta' },
          { kbName: 'gamma', kbPath: '/tmp/gamma' },
        ];
        if (Array.isArray(scope)) return all.filter((entry) => scope.includes(entry.kbName));
        return all;
      });
      const states: string[][] = [[], ['alpha'], ['beta'], ['alpha', 'beta'], []];
      const expected: Array<{ scoped: number; failed: number } | undefined> = [
        undefined,
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 2 },
        undefined,
      ];

      const observed: Array<{ scoped: number; failed: number } | undefined> = [];
      for (const failedKbs of states) {
        const deps = makeDeps({
          manager,
          answerCache: cache,
          callChatCompletion,
          listLexicalKbs,
          runLexicalLeg: jest.fn(async () => ({
            hits: [],
            refreshed: 0,
            failed: failedKbs.length,
            failedKbs,
          })),
        });
        const result = await executeAsk(
          askArgs('EMPTY_COVERAGE_HYBRID', {
            kb: undefined,
            kbs: ['alpha', 'beta'],
            searchMode: 'hybrid',
            timing: false,
          }),
          deps,
          Date.now(),
        );
        expect(result.abstention_reason).toBe('no_retrieved_context');
        expect(result.timing).toBeUndefined();
        observed.push(result.lexical_coverage);
      }

      expect(observed).toEqual(expected);
      expect(callChatCompletion).toHaveBeenCalledTimes(cacheEnabled ? 1 : 5);
    },
  );

  it.each([true, false])(
    'updates lexical_coverage and fails on total outage in lexical mode (cache enabled=%s)',
    async (cacheEnabled) => {
      const manager = makeManager([]);
      const callChatCompletion = jest.fn(async () => ({ content: 'No context found.', model: 'qwen3', raw: {} }));
      const cache = new AnswerCache({ enabled: cacheEnabled, indexPath: cacheDir });
      const listLexicalKbs = jest.fn(async (...callArgs: unknown[]) => {
        const scope = callArgs[0];
        const all = [
          { kbName: 'alpha', kbPath: '/tmp/alpha' },
          { kbName: 'beta', kbPath: '/tmp/beta' },
          { kbName: 'gamma', kbPath: '/tmp/gamma' },
        ];
        if (Array.isArray(scope)) return all.filter((entry) => scope.includes(entry.kbName));
        return all;
      });
      const states: string[][] = [[], ['alpha'], ['beta'], ['alpha', 'beta'], []];
      const observed: Array<{ scoped: number; failed: number } | 'error' | undefined> = [];

      for (const failedKbs of states) {
        const deps = makeDeps({
          manager,
          answerCache: cache,
          callChatCompletion,
          listLexicalKbs,
          runLexicalLeg: jest.fn(async () => ({
            hits: [],
            refreshed: 0,
            failed: failedKbs.length,
            failedKbs,
          })),
        });
        try {
          const result = await executeAsk(
            askArgs('EMPTY_COVERAGE_LEXICAL', {
              kb: undefined,
              kbs: ['alpha', 'beta'],
              searchMode: 'lexical',
              timing: false,
            }),
            deps,
            Date.now(),
          );
          expect(result.abstention_reason).toBe('no_retrieved_context');
          expect(result.timing).toBeUndefined();
          observed.push(result.lexical_coverage);
        } catch (err) {
          expect(err).toBeInstanceOf(AskExecutionError);
          expect((err as Error).message).toContain('lexical retrieval failed for every scoped knowledge base: alpha, beta');
          observed.push('error');
        }
      }

      expect(observed).toEqual([
        undefined,
        { scoped: 2, failed: 1 },
        { scoped: 2, failed: 1 },
        'error',
        undefined,
      ]);
      expect(callChatCompletion).toHaveBeenCalledTimes(cacheEnabled ? 1 : 4);
    },
  );
});

describe('ask reranking is opt-in (#732)', () => {
  const prevEndpoint = process.env.KB_LLM_ENDPOINT;
  const prevRerank = process.env.KB_RERANK;
  let restoreReranker: (() => void) | null = null;
  let rerankSpy: jest.Mock<(query: string, candidates: string[]) => Promise<number[]>>;

  beforeEach(() => {
    process.env.KB_LLM_ENDPOINT = 'http://127.0.0.1:8080/v1/chat/completions';
    delete process.env.KB_RERANK;
    rerankSpy = jest.fn<(query: string, candidates: string[]) => Promise<number[]>>(
      async (_query, candidates) => candidates.map((_c, index) => candidates.length - index),
    );
    restoreReranker = setRerankerFactoryForTests(async () => ({
      id: 'test-cross-encoder',
      rerank: rerankSpy,
    }));
  });

  afterEach(() => {
    restoreReranker?.();
    restoreReranker = null;
    if (prevEndpoint === undefined) delete process.env.KB_LLM_ENDPOINT;
    else process.env.KB_LLM_ENDPOINT = prevEndpoint;
    if (prevRerank === undefined) delete process.env.KB_RERANK;
    else process.env.KB_RERANK = prevRerank;
  });

  it('does not rerank hybrid retrieval by default', async () => {
    const manager = makeManager([denseDoc('runbooks/a.md', 'Dense hit.', 0.1)]);
    const deps = makeDeps({
      manager,
      runLexicalLeg: jest.fn(async () => ({
        hits: [denseDoc('runbooks/b.md', 'Lexical hit.', 2.0)],
        refreshed: 0,
        failed: 0,
      })),
    });

    await executeAsk(askArgs('What changed?', { searchMode: 'hybrid' }), deps, Date.now());

    expect(rerankSpy).not.toHaveBeenCalled();
  });

  it('reranks hybrid retrieval when rerank=on is requested', async () => {
    const manager = makeManager([denseDoc('runbooks/a.md', 'Dense hit.', 0.1)]);
    const deps = makeDeps({
      manager,
      runLexicalLeg: jest.fn(async () => ({
        hits: [denseDoc('runbooks/b.md', 'Lexical hit.', 2.0)],
        refreshed: 0,
        failed: 0,
      })),
    });

    const result = await executeAsk(
      askArgs('What changed?', { searchMode: 'hybrid', rerank: 'on' }),
      deps,
      Date.now(),
    );

    expect(rerankSpy).toHaveBeenCalledTimes(1);
    expect(result.retrieval.rerank).toBe('on');
  });
});
