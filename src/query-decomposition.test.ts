import { afterEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  createLocalLlmQueryDecomposer,
  createRuleBasedQueryDecomposer,
  defaultQueryDecompositionBudget,
  queryDecompositionTraceToJson,
  runQueryDecomposition,
} from './query-decomposition.js';
import {
  defaultDecompositionCache,
  DiskTieredDecompositionCache,
} from './decomposition-cache.js';
import type { DecompositionCache } from './decomposition-cache.js';
import type { HybridChunk } from './hybrid-retrieval.js';

function chunk(source: string, chunkIndex: number, body: string): HybridChunk {
  return {
    pageContent: body,
    metadata: { source, chunkIndex },
    score: 1,
  };
}

describe('rule-based query decomposition', () => {
  it('splits connective multi-hop questions into deterministic subqueries', async () => {
    const provider = createRuleBasedQueryDecomposer();

    await expect(provider.decompose('Which kinase regulates MAPK and where is it expressed?')).resolves.toEqual([
      'Which kinase regulates MAPK',
      'where is it expressed?',
    ]);
  });
});

describe('LLM query decomposition cache (#736)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses a successful result for a normalized query and resolved model', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: '{"subqueries":["hop one","hop two"]}' } }],
      model: 'model-a',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const values = new Map<string, string[]>();
    const get = jest.fn<DecompositionCache['get']>((model, query) =>
      values.get(`${model}:${query.toLowerCase().replace(/\s+/g, ' ')}`)?.slice() ?? null);
    const set = jest.fn<DecompositionCache['set']>((model, query, subqueries) => {
      values.set(`${model}:${query.toLowerCase().replace(/\s+/g, ' ')}`, [...subqueries]);
    });
    const cache: DecompositionCache = {
      get,
      set,
    };
    const provider = createLocalLlmQueryDecomposer(undefined, {
      endpoint: 'http://llm.test',
      model: 'model-a',
      cache,
    });

    await expect(provider.decompose('Multi   hop query')).resolves.toEqual(['hop one', 'hop two']);
    await expect(provider.decompose('multi hop query')).resolves.toEqual(['hop one', 'hop two']);
    expect(get).toHaveBeenNthCalledWith(1, 'model-a', 'Multi   hop query');
    expect(set).toHaveBeenCalledWith('model-a', 'Multi   hop query', ['hop one', 'hop two']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares the process-global cache across default decomposers (#894)', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: '{"subqueries":["cached hop"]}' } }],
      model: 'model-a',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const get = jest.spyOn(defaultDecompositionCache, 'get')
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(['cached hop']);
    const set = jest.spyOn(defaultDecompositionCache, 'set').mockImplementation(() => undefined);

    const first = createLocalLlmQueryDecomposer(undefined, {
      endpoint: 'http://llm.test',
      model: 'model-a',
    });
    const second = createLocalLlmQueryDecomposer(undefined, {
      endpoint: 'http://llm.test',
      model: 'model-a',
    });

    await expect(first.decompose('shared query')).resolves.toEqual(['cached hop']);
    await expect(second.decompose('shared query')).resolves.toEqual(['cached hop']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledTimes(1);
    expect(get.mock.instances[0]).toBe(defaultDecompositionCache);
    expect(get.mock.instances[1]).toBe(defaultDecompositionCache);
  });

  it('records L1 hits across decomposers that share one cache (#894)', async () => {
    const indexPath = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-decomposition-shared-l1-'));
    try {
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        choices: [{ message: { content: '{"subqueries":["hop one","hop two"]}' } }],
        model: 'model-a',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      const cache = new DiskTieredDecompositionCache({
        indexPath,
        enabled: true,
      });
      const first = createLocalLlmQueryDecomposer(undefined, {
        endpoint: 'http://llm.test',
        model: 'model-a',
        cache,
      });
      const second = createLocalLlmQueryDecomposer(undefined, {
        endpoint: 'http://llm.test',
        model: 'model-a',
        cache,
      });

      await expect(first.decompose('Multi hop query')).resolves.toEqual(['hop one', 'hop two']);
      await expect(second.decompose('multi hop query')).resolves.toEqual(['hop one', 'hop two']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(cache.stats()).toMatchObject({ writes: 1, l1_hits: 1, disk_hits: 0, misses: 1 });
    } finally {
      await fsp.rm(indexPath, { recursive: true, force: true });
    }
  });

  it('never caches provider failures, invalid responses, or offline fallback results', async () => {
    const fallback = createRuleBasedQueryDecomposer();
    const cache: DecompositionCache = {
      get: jest.fn<DecompositionCache['get']>().mockReturnValue(null),
      set: jest.fn<DecompositionCache['set']>(),
    };
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: '{"subqueries":[]}' } }],
        model: 'model-a',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = createLocalLlmQueryDecomposer(fallback, {
      endpoint: 'http://llm.test',
      model: 'model-a',
      cache,
    });

    await provider.decompose('alpha and beta');
    await provider.decompose('alpha and beta');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('keeps protected and unverifiable evidence out of sufficiency prompts', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-query-decomposition-policy-'));
    try {
      const protectedSource = path.join(tempDir, 'protected.md');
      const publicSource = path.join(tempDir, 'public.md');
      await fsp.writeFile(protectedSource, [
        '---',
        'kb_policy:',
        '  no_llm_context: true',
        '---',
        'secret evidence',
      ].join('\n'));
      await fsp.writeFile(publicSource, 'public evidence');

      const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"sufficient":true,"missing_aspects":[]}' } }],
          model: 'model-a',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      const provider = createLocalLlmQueryDecomposer(undefined, {
        endpoint: 'http://llm.test',
        model: 'model-a',
      });

      await expect(provider.judgeSufficiency('what is documented?', [
        {
          id: 'protected',
          source: protectedSource,
          chunkIndex: 0,
          score: 0.1,
          firstSeenSubquery: 'what is documented?',
          retrieverQueryCount: 1,
          content: 'secret evidence',
          metadata: { source: protectedSource },
        },
        {
          id: 'public',
          source: publicSource,
          chunkIndex: 0,
          score: 0.2,
          firstSeenSubquery: 'what is documented?',
          retrieverQueryCount: 1,
          content: 'public evidence',
          metadata: { source: publicSource },
        },
        {
          id: 'missing',
          source: path.join(tempDir, 'missing.md'),
          chunkIndex: 0,
          score: 0.3,
          firstSeenSubquery: 'what is documented?',
          retrieverQueryCount: 1,
          content: 'unverifiable evidence',
          metadata: { source: path.join(tempDir, 'missing.md') },
        },
      ], [])).resolves.toEqual({ sufficient: true, missingAspects: [] });

      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
        messages?: Array<{ content?: string }>;
      };
      const prompt = body.messages?.[1]?.content ?? '';
      expect(prompt).toContain('public evidence');
      expect(prompt).not.toContain('secret evidence');
      expect(prompt).not.toContain('unverifiable evidence');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('runQueryDecomposition', () => {
  it('retrieves each subquery, deduplicates canonical chunks, and stops when sufficient', async () => {
    const calls: string[] = [];
    let now = 0;
    const result = await runQueryDecomposition({
      query: 'Which kinase regulates MAPK and where is it expressed?',
      k: 5,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 4, maxIterations: 4, maxTotalCandidates: 10 }),
      provider: createRuleBasedQueryDecomposer(),
      nowMs: () => now += 1,
      retrieveSubquery: async (query) => {
        calls.push(query);
        if (query.includes('kinase')) {
          return [chunk('biology.md', 0, 'ERK kinase regulates the MAPK pathway.')];
        }
        return [chunk('biology.md', 1, 'ERK is expressed in epithelial tissue.')];
      },
    });

    expect(calls).toEqual([
      'Which kinase regulates MAPK and where is it expressed?',
      'Which kinase regulates MAPK',
      'where is it expressed?',
    ]);
    expect(result.results.map((hit) => `${hit.metadata.source}:${hit.metadata.chunkIndex}`)).toEqual([
      'biology.md:0',
      'biology.md:1',
    ]);
    expect(result.trace.stopReason).toBe('sufficient');
    expect(result.trace.retrievalCalls).toBe(3);
    expect(result.trace.evidence).toHaveLength(2);
    expect(result.trace.subqueries[1]).toMatchObject({
      query: 'Which kinase regulates MAPK',
      newEvidenceCount: 0,
      redundantEvidenceCount: 1,
    });
    expect(result.trace.evidence[0]?.retrieverQueryCount).toBe(2);
  });

  it('keeps later subquery evidence available when the original query returns a full page', async () => {
    const result = await runQueryDecomposition({
      query: 'original broad question',
      k: 2,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 3, maxIterations: 3, maxTotalCandidates: 6 }),
      provider: {
        name: 'test',
        decompose: async () => ['hop one', 'hop two'],
        judgeSufficiency: async (_query, evidence) => ({
          sufficient: evidence.some((entry) => entry.content.includes('hop one evidence')) &&
            evidence.some((entry) => entry.content.includes('hop two evidence')),
          missingAspects: [],
        }),
      },
      retrieveSubquery: async (query, remainingCandidateBudget) => {
        expect(remainingCandidateBudget).toBeLessThanOrEqual(2);
        if (query === 'hop one') return [chunk('hop-one.md', 0, 'hop one evidence')];
        if (query === 'hop two') return [chunk('hop-two.md', 0, 'hop two evidence')];
        return [
          chunk('broad.md', 0, 'broad filler 0'),
          chunk('broad.md', 1, 'broad filler 1'),
          chunk('broad.md', 2, 'broad filler 2'),
        ];
      },
    });

    expect(result.trace.stopReason).toBe('sufficient');
    expect(result.trace.evidence.map((entry) => entry.id)).toEqual([
      'broad.md#0',
      'broad.md#1',
      'hop-one.md#0',
      'hop-two.md#0',
    ]);
    expect(result.results.map((hit) => `${hit.metadata.source}:${hit.metadata.chunkIndex}`)).toEqual([
      'hop-one.md:0',
      'hop-two.md:0',
    ]);
  });

  it('records budget stop reasons and JSON trace fields', async () => {
    const result = await runQueryDecomposition({
      query: 'alpha and beta',
      k: 5,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 3, maxIterations: 1, maxTotalCandidates: 10 }),
      provider: createRuleBasedQueryDecomposer(),
      retrieveSubquery: async () => [chunk('alpha.md', 0, 'alpha only')],
    });

    expect(result.trace.stopReason).toBe('max_iterations');
    expect(queryDecompositionTraceToJson(result.trace)).toMatchObject({
      schema_version: 'kb.search.query-decomposition.v1',
      provider: 'rule',
      stop_reason: 'max_iterations',
      retrieval_calls: 1,
      evidence_groups: [
        expect.objectContaining({
          id: 'alpha.md#0',
          first_seen_subquery: 'alpha and beta',
        }),
      ],
    });
  });

  it('compares against post-dedupe subquery count before reporting max_subqueries', async () => {
    // Provider returns the original query again plus one distinct subquery:
    // deduped list has length 2, matching maxSubqueries=2 — nothing was truncated.
    const exhausted = await runQueryDecomposition({
      query: 'alpha topic',
      k: 5,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 2, maxIterations: 5, maxTotalCandidates: 10 }),
      provider: {
        name: 'test',
        decompose: async () => ['alpha topic', 'beta detail'],
        judgeSufficiency: async () => ({ sufficient: false, missingAspects: ['gamma'] }),
      },
      retrieveSubquery: async (q) => [chunk(`${q}.md`, 0, q)],
    });
    expect(exhausted.trace.stopReason).toBe('exhausted_subqueries');

    // When deduped subqueries genuinely exceed maxSubqueries, report max_subqueries.
    const capped = await runQueryDecomposition({
      query: 'alpha topic',
      k: 5,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 2, maxIterations: 5, maxTotalCandidates: 10 }),
      provider: {
        name: 'test',
        decompose: async () => ['alpha topic', 'beta detail', 'gamma extra'],
        judgeSufficiency: async () => ({ sufficient: false, missingAspects: ['gamma'] }),
      },
      retrieveSubquery: async (q) => [chunk(`${q}.md`, 0, q)],
    });
    expect(capped.trace.stopReason).toBe('max_subqueries');
  });

  it('normalizes originalQuery before deprioritizing original-only evidence', async () => {
    const result = await runQueryDecomposition({
      query: '  original   broad  question  ',
      k: 2,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 3, maxIterations: 3, maxTotalCandidates: 6 }),
      provider: {
        name: 'test',
        decompose: async () => ['focused hop'],
        judgeSufficiency: async (_q, evidence) => ({
          sufficient: evidence.some((entry) => entry.content.includes('focused evidence')),
          missingAspects: [],
        }),
      },
      retrieveSubquery: async (query) => {
        if (query === 'focused hop') return [chunk('focused.md', 0, 'focused evidence')];
        return [
          chunk('broad.md', 0, 'broad filler 0'),
          chunk('broad.md', 1, 'broad filler 1'),
        ];
      },
    });

    expect(result.results.map((hit) => hit.metadata.source)).toEqual(['focused.md', 'broad.md']);
  });
});

describe('LLM query decomposition — outbound redaction (issue #1348)', () => {
  const savedRedact = process.env.KB_ASK_REDACT_OUTBOUND;
  const savedProvider = process.env.KB_LLM_PROVIDER;

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedRedact === undefined) delete process.env.KB_ASK_REDACT_OUTBOUND;
    else process.env.KB_ASK_REDACT_OUTBOUND = savedRedact;
    if (savedProvider === undefined) delete process.env.KB_LLM_PROVIDER;
    else process.env.KB_LLM_PROVIDER = savedProvider;
  });

  function llmJsonResponse(payload: unknown): Response {
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }],
      model: 'model-a',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  function outboundUserMessage(fetchMock: { mock: { calls: ReadonlyArray<readonly unknown[]> } }): string {
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ role?: string; content?: string }>;
    };
    return body.messages?.find((m) => m.role === 'user')?.content ?? '';
  }

  it('scrubs secrets from decompose prompts bound for a remote endpoint', async () => {
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    delete process.env.KB_LLM_PROVIDER;
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValue(llmJsonResponse({ subqueries: ['hop one'] }));
    const provider = createLocalLlmQueryDecomposer(undefined, {
      endpoint: 'http://llm.test',
      model: 'model-a',
      cache: { get: () => null, set: () => undefined },
    });

    const SECRET = 'ghp_FAKE111222333444555666777888999aaa';
    await provider.decompose(`deploy notes token=${SECRET} now`); // pragma: allowlist secret

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(outboundUserMessage(fetchMock)).not.toContain(SECRET);
    expect(outboundUserMessage(fetchMock)).toContain('[REDACTED]');
  });

  it('leaves decompose prompts untouched for a loopback endpoint', async () => {
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    delete process.env.KB_LLM_PROVIDER;
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValue(llmJsonResponse({ subqueries: ['hop one'] }));
    const provider = createLocalLlmQueryDecomposer(undefined, {
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
      model: 'model-a',
      cache: { get: () => null, set: () => undefined },
    });

    const SECRET = 'ghp_FAKE111222333444555666777888999aaa';
    await provider.decompose(`deploy notes token=${SECRET} now`); // pragma: allowlist secret

    expect(outboundUserMessage(fetchMock)).toContain(SECRET);
  });

  it('scrubs secrets inside sufficiency evidence sent to a remote endpoint', async () => {
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    delete process.env.KB_LLM_PROVIDER;
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-query-decomposition-redact-'));
    try {
      const publicSource = path.join(tempDir, 'public.md');
      await fsp.writeFile(publicSource, 'public evidence');

      const fetchMock = jest.spyOn(globalThis, 'fetch')
        .mockResolvedValue(llmJsonResponse({ sufficient: true, missing_aspects: [] }));
      const provider = createLocalLlmQueryDecomposer(undefined, {
        endpoint: 'http://llm.test',
        model: 'model-a',
      });

      const SECRET = 'ghp_FAKE111222333444555666777888999aaa';
      await provider.judgeSufficiency('what is documented?', [
        {
          id: 'public',
          source: publicSource,
          chunkIndex: 0,
          score: 0.2,
          firstSeenSubquery: 'what is documented?',
          retrieverQueryCount: 1,
          content: `public evidence token=${SECRET}`, // pragma: allowlist secret
          metadata: { source: publicSource },
        },
      ], []);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(outboundUserMessage(fetchMock)).not.toContain(SECRET);
      expect(outboundUserMessage(fetchMock)).toContain('[REDACTED]');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('does not inflate retrieverQueryCount for duplicate chunk IDs in one subquery (#1513)', async () => {
    const result = await runQueryDecomposition({
      query: 'single query test',
      k: 2,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 1, maxIterations: 1, maxTotalCandidates: 10 }),
      provider: {
        name: 'stub',
        async decompose() {
          return [];
        },
        async judgeSufficiency() {
          return { sufficient: true, missingAspects: [] };
        },
      },
      retrieveSubquery: async () => [
        chunk('dup.md', 0, 'duplicate chunk'),
        chunk('dup.md', 0, 'duplicate chunk'),
        chunk('dup.md', 0, 'duplicate chunk'),
        chunk('uniq.md', 0, 'unique chunk'),
      ],
    });

    const dupEvidence = result.trace.evidence.find((e) => e.source === 'dup.md');
    expect(dupEvidence?.retrieverQueryCount).toBe(1);
    expect(result.trace.subqueries[0]?.redundantEvidenceCount).toBe(0);
    expect(result.trace.subqueries[0]?.evidenceIds).toEqual(['dup.md#0', 'uniq.md#0']);
  });

  it('does not parse blank chunkIndex strings as chunk 0 (#1569)', async () => {
    const result = await runQueryDecomposition({
      query: 'blank chunk index test',
      k: 3,
      budget: defaultQueryDecompositionBudget({ maxSubqueries: 1, maxIterations: 1, maxTotalCandidates: 10 }),
      provider: {
        name: 'stub',
        async decompose() {
          return [];
        },
        async judgeSufficiency() {
          return { sufficient: true, missingAspects: [] };
        },
      },
      retrieveSubquery: async () => [
        { pageContent: 'blank', metadata: { source: 'doc.md', chunkIndex: '' }, score: 1 },
        { pageContent: 'spaces', metadata: { source: 'doc.md', chunkIndex: '   ' }, score: 1 },
        { pageContent: 'zero', metadata: { source: 'doc.md', chunkIndex: 0 }, score: 1 },
      ],
    });
    expect(result.trace.subqueries[0]?.evidenceIds).toEqual([
      'meta:{"source":"doc.md","chunkIndex":""}',
      'meta:{"source":"doc.md","chunkIndex":"   "}',
      'doc.md#0',
    ]);
    expect(result.results).toHaveLength(3);
  });

  it('clamps timeoutMs above MAX_SETTIMEOUT_MS instead of overflowing to 1ms (#1607)', async () => {
    const started = Date.now();
    const result = await runQueryDecomposition({
      query: 'huge timeout test',
      k: 1,
      budget: {
        maxSubqueries: 1,
        maxIterations: 1,
        maxTotalCandidates: 5,
        timeoutMs: 3_000_000_000,
      },
      provider: {
        name: 'slow-stub',
        async decompose() {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return ['hop'];
        },
        async judgeSufficiency() {
          return { sufficient: true, missingAspects: [] };
        },
      },
      retrieveSubquery: async () => [chunk('doc.md', 0, 'answer')],
    });
    expect(result.trace.stopReason).not.toBe('timeout');
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
  });
});
