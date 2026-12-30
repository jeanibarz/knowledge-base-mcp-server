import { afterEach, describe, expect, it, jest } from '@jest/globals';

const originalEnv = {
  EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER,
  KB_FAKE_DIM: process.env.KB_FAKE_DIM,
  KB_EMBEDDING_TASK_PREFIXES: process.env.KB_EMBEDDING_TASK_PREFIXES,
  KB_EMBED_TIMEOUT_MS: process.env.KB_EMBED_TIMEOUT_MS,
  KB_PROVIDER_BREAKER: process.env.KB_PROVIDER_BREAKER,
  HUGGINGFACE_API_KEY: process.env.HUGGINGFACE_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function loadFresh(env: Record<string, string | undefined>): Promise<typeof import('./embedding-provider.js')> {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  jest.resetModules();
  return import('./embedding-provider.js');
}

describe('FakeEmbeddings (issue #204 — deterministic offline provider)', () => {
  it('returns the configured dimension (default 256)', async () => {
    const { FakeEmbeddings } = await loadFresh({ KB_FAKE_DIM: undefined });
    const embedder = new FakeEmbeddings();
    expect(embedder.dim).toBe(256);
    const vector = await embedder.embedQuery('hello');
    expect(vector).toHaveLength(256);
  });

  it('produces byte-identical vectors across calls for the same input', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 128 });
    const a = await embedder.embedQuery('the quick brown fox');
    const b = await embedder.embedQuery('the quick brown fox');
    expect(a).toEqual(b);
  });

  it('produces byte-identical vectors across fresh constructions (cross-process determinism)', async () => {
    const { FakeEmbeddings: A } = await loadFresh({});
    const va = await new A({ dim: 64 }).embedQuery('reproducible across machines');
    const { FakeEmbeddings: B } = await loadFresh({});
    const vb = await new B({ dim: 64 }).embedQuery('reproducible across machines');
    expect(va).toEqual(vb);
  });

  it('L2-normalizes the output for non-empty input', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 256 });
    const vector = await embedder.embedQuery('alpha beta gamma alpha');
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    // Rounded to 6 decimals so the magnitude is within ~1e-3 of unity.
    expect(norm).toBeGreaterThan(0.999);
    expect(norm).toBeLessThan(1.001);
  });

  it('returns the zero vector for empty or punctuation-only input (no NaN from divide-by-zero)', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 32 });
    const empty = await embedder.embedQuery('');
    const punct = await embedder.embedQuery('!!! ??? ...');
    expect(empty).toHaveLength(32);
    expect(empty.every((v) => v === 0)).toBe(true);
    expect(punct.every((v) => v === 0)).toBe(true);
    expect(empty.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('produces distinct vectors for distinct token bags', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 256 });
    const v1 = await embedder.embedQuery('apple banana cherry');
    const v2 = await embedder.embedQuery('zebra yak xenon');
    expect(v1).not.toEqual(v2);
  });

  it('embedDocuments preserves order and per-text determinism', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 64 });
    const docs = ['alpha beta', 'gamma delta', 'alpha beta'];
    const out = await embedder.embedDocuments(docs);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual(out[2]); // same text → same vector
    expect(out[0]).not.toEqual(out[1]);
    expect(out[0]).toEqual(await embedder.embedQuery('alpha beta'));
  });

  it('is case- and punctuation-folded (tokenizer treats "Foo, bar." == "foo bar")', async () => {
    const { FakeEmbeddings } = await loadFresh({});
    const embedder = new FakeEmbeddings({ dim: 64 });
    const a = await embedder.embedQuery('Foo, bar.');
    const b = await embedder.embedQuery('foo bar');
    expect(a).toEqual(b);
  });

  it('honors KB_FAKE_DIM env var at module load', async () => {
    const { FakeEmbeddings } = await loadFresh({ KB_FAKE_DIM: '512' });
    const embedder = new FakeEmbeddings();
    expect(embedder.dim).toBe(512);
    const vector = await embedder.embedQuery('dim from env');
    expect(vector).toHaveLength(512);
  });
});

describe('createEmbeddingsClient — fake arm (issue #204)', () => {
  it('returns a FakeEmbeddings instance when provider="fake"', async () => {
    const { createEmbeddingsClient, FakeEmbeddings } = await loadFresh({
      KB_FAKE_DIM: '64',
      // No API keys set — must not be required for the fake arm.
      HUGGINGFACE_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
    });
    const client = await createEmbeddingsClient({ provider: 'fake', modelName: 'bag-256d' });
    expect(client).toBeInstanceOf(FakeEmbeddings);
    const v = await client.embedQuery('round-trip');
    expect(v).toHaveLength(64);
  });

  it('does not require any embedding API key', async () => {
    const { createEmbeddingsClient } = await loadFresh({
      HUGGINGFACE_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
    });
    // Must not throw a PROVIDER_AUTH error.
    await expect(
      createEmbeddingsClient({ provider: 'fake', modelName: 'anything' }),
    ).resolves.toBeDefined();
  });
});

describe('embedding task prefixes (issue #567 — nomic-embed-text family)', () => {
  it('maps the nomic-embed-text family to search_query/search_document prefixes', async () => {
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: undefined });
    const expected = { query: 'search_query: ', document: 'search_document: ' };
    expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text')).toEqual(expected);
    expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text:latest')).toEqual(expected);
    expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text:v1.5')).toEqual(expected);
    expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text-v2-moe')).toEqual(expected);
    expect(embeddingTaskPrefixesFor('huggingface', 'nomic-ai/nomic-embed-text-v1.5')).toEqual(expected);
  });

  it('returns null for models outside the nomic-embed-text family', async () => {
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: undefined });
    expect(embeddingTaskPrefixesFor('ollama', 'mxbai-embed-large')).toBeNull();
    expect(embeddingTaskPrefixesFor('huggingface', 'BAAI/bge-small-en-v1.5')).toBeNull();
    expect(embeddingTaskPrefixesFor('openai', 'text-embedding-3-small')).toBeNull();
    // Guard against a substring match inside an unrelated org/model path.
    expect(embeddingTaskPrefixesFor('ollama', 'my-nomic-embed-text-clone')).toBeNull();
    expect(embeddingTaskPrefixesFor('ollama', 'my-qwen3-embedding-clone')).toBeNull();
  });

  it('maps the Qwen3-Embedding family to a query-only instruction (issue #1047)', async () => {
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: undefined });
    const expected = {
      query: 'Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery:',
      document: '',
    };
    for (const [provider, name] of [
      ['ollama', 'dengcao/Qwen3-Embedding-0.6B:Q8_0'],
      ['ollama', 'qwen3-embedding:4b'],
      ['ollama', 'Qwen3-Embedding-8B'],
      ['huggingface', 'Qwen/Qwen3-Embedding-0.6B'],
      ['huggingface', 'Qwen/Qwen3-Embedding-4B'],
      ['ollama', 'dengcao/qwen3-embedding-8b:q4_k_m'],
    ] as const) {
      expect(embeddingTaskPrefixesFor(provider, name)).toEqual(expected);
    }
  });

  it('turns the Qwen3 query instruction off with KB_EMBEDDING_TASK_PREFIXES=off', async () => {
    for (const off of ['0', 'false', 'off', 'no']) {
      const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: off });
      expect(embeddingTaskPrefixesFor('ollama', 'dengcao/Qwen3-Embedding-0.6B:Q8_0')).toBeNull();
    }
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: undefined });
    expect(embeddingTaskPrefixesFor('fake', 'Qwen3-Embedding-0.6B')).toBeNull();
  });

  it('Qwen3 prefixes leave document text byte-identical and prompt only queries', async () => {
    const { TaskPrefixedEmbeddings, embeddingTaskPrefixesFor } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: undefined,
    });
    const prefixes = embeddingTaskPrefixesFor('ollama', 'dengcao/Qwen3-Embedding-0.6B:Q8_0')!;
    const docs: string[][] = [];
    const queries: string[] = [];
    const wrapped = new TaskPrefixedEmbeddings(
      {
        async embedDocuments(texts: string[]) {
          docs.push(texts);
          return texts.map(() => [0]);
        },
        async embedQuery(text: string) {
          queries.push(text);
          return [0];
        },
      },
      prefixes,
    );
    const texts = ['alpha', '  beta\n', ''];
    await wrapped.embedDocuments(texts);
    expect(docs).toEqual([texts]);
    await wrapped.embedQuery('what is faiss?');
    expect(queries).toEqual([`${prefixes.query}what is faiss?`]);
  });

  it('never prefixes the fake provider', async () => {
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: undefined });
    expect(embeddingTaskPrefixesFor('fake', 'nomic-embed-text')).toBeNull();
  });

  it('honors the KB_EMBEDDING_TASK_PREFIXES kill switch', async () => {
    for (const off of ['0', 'false', 'off', 'no']) {
      const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: off });
      expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text')).toBeNull();
    }
    const { embeddingTaskPrefixesFor } = await loadFresh({ KB_EMBEDDING_TASK_PREFIXES: 'on' });
    expect(embeddingTaskPrefixesFor('ollama', 'nomic-embed-text')).not.toBeNull();
  });

  it('TaskPrefixedEmbeddings prepends the document prefix per text and preserves order', async () => {
    const { TaskPrefixedEmbeddings } = await loadFresh({});
    const seen: string[][] = [];
    const inner = {
      async embedDocuments(texts: string[]): Promise<number[][]> {
        seen.push(texts);
        return texts.map((_, index) => [index]);
      },
      async embedQuery(): Promise<number[]> {
        throw new Error('embedQuery must not be used for documents');
      },
    };
    const wrapped = new TaskPrefixedEmbeddings(inner, {
      query: 'search_query: ',
      document: 'search_document: ',
    });
    const vectors = await wrapped.embedDocuments(['alpha', 'beta']);
    expect(seen).toEqual([['search_document: alpha', 'search_document: beta']]);
    expect(vectors).toEqual([[0], [1]]);
  });

  it('TaskPrefixedEmbeddings prepends the query prefix on embedQuery', async () => {
    const { TaskPrefixedEmbeddings } = await loadFresh({});
    const seen: string[] = [];
    const inner = {
      async embedDocuments(): Promise<number[][]> {
        throw new Error('embedDocuments must not be used for queries');
      },
      async embedQuery(text: string): Promise<number[]> {
        seen.push(text);
        return [42];
      },
    };
    const wrapped = new TaskPrefixedEmbeddings(inner, {
      query: 'search_query: ',
      document: 'search_document: ',
    });
    await expect(wrapped.embedQuery('what is faiss?')).resolves.toEqual([42]);
    expect(seen).toEqual(['search_query: what is faiss?']);
  });

  it('createEmbeddingsClient wraps the ollama nomic arm with task prefixes inside the circuit breaker', async () => {
    const { CircuitBrokenEmbeddings, createEmbeddingsClient, TaskPrefixedEmbeddings } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: undefined,
    });
    // Construction only — OllamaFetchEmbeddings does not touch the network here.
    const client = await createEmbeddingsClient({ provider: 'ollama', modelName: 'nomic-embed-text' });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    // Issue #793 — the breaker now wraps a TimeoutEmbeddings deadline layer,
    // which in turn wraps the task-prefix layer.
    const inner = (client as unknown as { inner: { inner: unknown } }).inner.inner;
    expect(inner).toBeInstanceOf(TaskPrefixedEmbeddings);
  });

  it('createEmbeddingsClient leaves non-prefixed ollama models unwrapped', async () => {
    const { CircuitBrokenEmbeddings, createEmbeddingsClient, TaskPrefixedEmbeddings } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: undefined,
    });
    const client = await createEmbeddingsClient({
      provider: 'ollama',
      modelName: 'mxbai-embed-large',
    });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    const inner = (client as unknown as { inner: { inner: unknown } }).inner.inner;
    expect(inner).not.toBeInstanceOf(TaskPrefixedEmbeddings);
  });

  it('createEmbeddingsClient wraps ollama Qwen3-Embedding with the query-only prompt (#1047)', async () => {
    const { CircuitBrokenEmbeddings, createEmbeddingsClient, TaskPrefixedEmbeddings } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: undefined,
    });
    const client = await createEmbeddingsClient({
      provider: 'ollama',
      modelName: 'dengcao/Qwen3-Embedding-0.6B:Q8_0',
    });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    const inner = (client as unknown as { inner: { inner: unknown } }).inner.inner;
    expect(inner).toBeInstanceOf(TaskPrefixedEmbeddings);
  });

  it('createEmbeddingsClient leaves nomic unwrapped when the kill switch is off', async () => {
    const { CircuitBrokenEmbeddings, createEmbeddingsClient, TaskPrefixedEmbeddings } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: 'off',
    });
    const client = await createEmbeddingsClient({ provider: 'ollama', modelName: 'nomic-embed-text' });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    const inner = (client as unknown as { inner: { inner: unknown } }).inner.inner;
    expect(inner).not.toBeInstanceOf(TaskPrefixedEmbeddings);
  });

  it('telemetry records calls made through the prefix wrapper (issue #210 interaction)', async () => {
    const { CircuitBrokenEmbeddings, createEmbeddingsClient, TaskPrefixedEmbeddings } = await loadFresh({
      KB_EMBEDDING_TASK_PREFIXES: undefined,
    });
    const { ProviderCallMetrics } = await import('./metrics-recording.js');
    const metrics = new ProviderCallMetrics({ now: () => 0 });
    const client = await createEmbeddingsClient({
      provider: 'ollama',
      modelName: 'nomic-embed-text',
      modelId: 'ollama__nomic-embed-text',
      metrics,
    });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    // Stub the inner provider so no network is involved; the instrumented
    // surface is the wrapper, so the counter must still tick.
    const circuit = client as InstanceType<typeof CircuitBrokenEmbeddings> & {
      embedQuery(text: string): Promise<number[]>;
    };
    // Issue #793 — unwrap the TimeoutEmbeddings deadline layer that now sits
    // between the breaker and the task-prefix wrapper.
    const prefixWrapper = (circuit as unknown as {
      inner: { inner: InstanceType<typeof TaskPrefixedEmbeddings> };
    }).inner.inner;
    expect(prefixWrapper).toBeInstanceOf(TaskPrefixedEmbeddings);
    const inner = (prefixWrapper as unknown as { inner: { embedQuery(text: string): Promise<number[]> } }).inner;
    inner.embedQuery = async () => [1];
    await circuit.embedQuery('hello');
    expect(metrics.snapshot()['ollama__nomic-embed-text'].count).toBe(1);
  });

  it('CircuitBrokenEmbeddings fast-fails while open without calling the inner provider', async () => {
    const { CircuitBrokenEmbeddings } = await loadFresh({});
    const { ProviderBreakerRegistry } = await import('./provider-breaker.js');
    const breaker = new ProviderBreakerRegistry({ failureThreshold: 1, cooldownMs: 1_000 });
    let calls = 0;
    const inner = {
      async embedDocuments(): Promise<number[][]> {
        calls += 1;
        throw new Error('embedding endpoint down');
      },
      async embedQuery(): Promise<number[]> {
        calls += 1;
        throw new Error('embedding endpoint down');
      },
    };
    const wrapped = new CircuitBrokenEmbeddings(inner, 'embedding:ollama:http://localhost:11434:nomic', breaker);

    await expect(wrapped.embedQuery('first')).rejects.toThrow('embedding endpoint down');
    await expect(wrapped.embedQuery('second')).rejects.toMatchObject({
      name: 'ProviderCircuitOpenError',
    });
    expect(calls).toBe(1);
  });

  it('CircuitBrokenEmbeddings does not open on terminal validation errors', async () => {
    const { CircuitBrokenEmbeddings } = await loadFresh({});
    const { KBError } = await import('./errors.js');
    const { ProviderBreakerRegistry } = await import('./provider-breaker.js');
    const breaker = new ProviderBreakerRegistry({ failureThreshold: 1, cooldownMs: 1_000 });
    let calls = 0;
    const inner = {
      async embedDocuments(): Promise<number[][]> {
        calls += 1;
        throw new KBError('VALIDATION', 'chunk too long');
      },
      async embedQuery(): Promise<number[]> {
        calls += 1;
        throw new KBError('VALIDATION', 'chunk too long');
      },
    };
    const wrapped = new CircuitBrokenEmbeddings(inner, 'embedding:ollama:http://localhost:11434:nomic', breaker);

    await expect(wrapped.embedQuery('oversized')).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(wrapped.embedQuery('oversized again')).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(calls).toBe(2);
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'closed',
      consecutive_failures: 0,
    })]);
  });
});

describe('OpenAI arm — OPENAI_BASE_URL for OpenAI-compatible endpoints', () => {
  // OpenAIFetchEmbeddings sits two wrappers down (breaker → timeout → provider).
  function unwrapToOpenAIEmbeddings(
    client: unknown,
  ): { baseUrl: string } {
    const timeout = (client as { inner: unknown }).inner;
    return (timeout as { inner: { baseUrl: string } }).inner;
  }

  it('derives the breaker key from OPENAI_BASE_URL so the key matches the endpoint actually called', async () => {
    const { embeddingProviderBreakerKey } = await loadFresh({ OPENAI_BASE_URL: undefined });
    expect(embeddingProviderBreakerKey('openai', 'text-embedding-3-small'))
      .toBe('embedding:openai:https://api.openai.com/v1/embeddings:text-embedding-3-small');

    const overridden = await loadFresh({
      OPENAI_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    expect(overridden.embeddingProviderBreakerKey('openai', 'text-embedding-3-small'))
      .toBe('embedding:openai:https://ark.cn-beijing.volces.com/api/v3/embeddings:text-embedding-3-small');
  });

  it('folds a trailing slash in OPENAI_BASE_URL into the same breaker key', async () => {
    const trailingSlash = await loadFresh({
      OPENAI_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3/',
    });
    expect(trailingSlash.embeddingProviderBreakerKey('openai', 'text-embedding-3-small'))
      .toBe('embedding:openai:https://ark.cn-beijing.volces.com/api/v3/embeddings:text-embedding-3-small');
  });

  it('trims OLLAMA_BASE_URL whitespace and trailing slashes in breaker keys (#1609)', async () => {
    const whitespace = await loadFresh({ OLLAMA_BASE_URL: '   ' });
    expect(whitespace.embeddingProviderBreakerKey('ollama', 'nomic'))
      .toBe('embedding:ollama:http://localhost:11434:nomic');

    const trailingSlash = await loadFresh({
      OLLAMA_BASE_URL: '  http://127.0.0.1:11434///  ',
    });
    expect(trailingSlash.embeddingProviderBreakerKey('ollama', 'nomic'))
      .toBe('embedding:ollama:http://127.0.0.1:11434:nomic');
  });

  it('passes a custom OPENAI_BASE_URL through to the OpenAI client configuration', async () => {
    const { createEmbeddingsClient } = await loadFresh({
      OPENAI_API_KEY: 'test-openai-key',
      OPENAI_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3',
    });
    const client = await createEmbeddingsClient({
      provider: 'openai',
      modelName: 'text-embedding-3-small',
    });
    expect(unwrapToOpenAIEmbeddings(client).baseUrl)
      .toBe('https://ark.cn-beijing.volces.com/api/v3');
  });

  it('keeps the official api.openai.com base URL when OPENAI_BASE_URL is unset', async () => {
    const { createEmbeddingsClient } = await loadFresh({
      OPENAI_API_KEY: 'test-openai-key',
      OPENAI_BASE_URL: undefined,
    });
    const client = await createEmbeddingsClient({
      provider: 'openai',
      modelName: 'text-embedding-3-small',
    });
    expect(unwrapToOpenAIEmbeddings(client).baseUrl)
      .toBe('https://api.openai.com/v1');
  });

  it('treats a blank OPENAI_BASE_URL as unset', async () => {
    const { createEmbeddingsClient } = await loadFresh({
      OPENAI_API_KEY: 'test-openai-key',
      OPENAI_BASE_URL: '   ',
    });
    const client = await createEmbeddingsClient({
      provider: 'openai',
      modelName: 'text-embedding-3-small',
    });
    expect(unwrapToOpenAIEmbeddings(client).baseUrl)
      .toBe('https://api.openai.com/v1');
  });
});

describe('OPENAI_BASE_URL_OVERRIDDEN — custom-endpoint detection', () => {
  async function loadProviderConfig(env: Record<string, string | undefined>) {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.resetModules();
    return import('./config/provider.js');
  }

  it('treats a value equal to the official default as not overridden', async () => {
    const cfg = await loadProviderConfig({ OPENAI_BASE_URL: 'https://api.openai.com/v1' });
    expect(cfg.OPENAI_BASE_URL_OVERRIDDEN).toBe(false);
    expect(cfg.OPENAI_BASE_URL).toBe('https://api.openai.com/v1');
  });

  it('reports a genuinely custom endpoint as overridden', async () => {
    const cfg = await loadProviderConfig({ OPENAI_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3' });
    expect(cfg.OPENAI_BASE_URL_OVERRIDDEN).toBe(true);
  });

  it('treats a blank OPENAI_BASE_URL as not overridden', async () => {
    const cfg = await loadProviderConfig({ OPENAI_BASE_URL: '   ' });
    expect(cfg.OPENAI_BASE_URL_OVERRIDDEN).toBe(false);
    expect(cfg.OPENAI_BASE_URL).toBe('https://api.openai.com/v1');
  });
});

describe('TimeoutEmbeddings (issue #793 — per-call embedding deadline)', () => {
  it('rejects with PROVIDER_TIMEOUT when the inner call hangs past the deadline', async () => {
    const { TimeoutEmbeddings } = await loadFresh({});
    const inner = {
      embedDocuments: () => new Promise<number[][]>(() => {}),
      embedQuery: () => new Promise<number[]>(() => {}),
    };
    const wrapped = new TimeoutEmbeddings(inner, 20);

    await expect(wrapped.embedQuery('hang')).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    await expect(wrapped.embedDocuments(['hang'])).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
  });

  it('passes through a fast result without tripping the deadline', async () => {
    const { TimeoutEmbeddings } = await loadFresh({});
    const inner = {
      embedDocuments: async () => [[1, 2, 3]],
      embedQuery: async () => [1, 2, 3],
    };
    const wrapped = new TimeoutEmbeddings(inner, 1_000);

    await expect(wrapped.embedQuery('fast')).resolves.toEqual([1, 2, 3]);
    await expect(wrapped.embedDocuments(['fast'])).resolves.toEqual([[1, 2, 3]]);
  });

  it('a hang surfaces PROVIDER_TIMEOUT through the breaker, which records the failure and opens', async () => {
    const { CircuitBrokenEmbeddings, TimeoutEmbeddings } = await loadFresh({});
    const { ProviderBreakerRegistry } = await import('./provider-breaker.js');
    const breaker = new ProviderBreakerRegistry({ failureThreshold: 1, cooldownMs: 1_000 });
    const hangingInner = {
      embedDocuments: () => new Promise<number[][]>(() => {}),
      embedQuery: () => new Promise<number[]>(() => {}),
    };
    const key = 'embedding:ollama:http://localhost:11434:nomic';
    const wrapped = new CircuitBrokenEmbeddings(
      new TimeoutEmbeddings(hangingInner, 20),
      key,
      breaker,
    );

    await expect(wrapped.embedQuery('hang')).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    // Threshold is 1, so the recorded timeout opens the circuit; the next
    // call fast-fails with PROVIDER_UNAVAILABLE instead of hanging again.
    await expect(wrapped.embedQuery('again')).rejects.toMatchObject({
      name: 'ProviderCircuitOpenError',
      code: 'PROVIDER_UNAVAILABLE',
    });
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'open',
      consecutive_failures: 1,
    })]);
  });

  it('aborts the fetch client on expiry so an abandoned call stops retrying (#1264)', async () => {
    const { TimeoutEmbeddings, TaskPrefixedEmbeddings } = await loadFresh({});
    const { OllamaFetchEmbeddings } = await import('./embedding-http-client.js');
    const inputs: string[][] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      inputs.push((JSON.parse(String(init?.body)) as { input: string[] }).input);
      return new Response('down', { status: 503 });
    }) as unknown as typeof fetch;
    const fetchClient = new OllamaFetchEmbeddings({
      baseUrl: 'http://127.0.0.1:11434', model: 'nomic-embed-text', fetchImpl, maxRetries: 5,
    });
    // TaskPrefixedEmbeddings sits between the deadline and the client for nomic models.
    const wrapped = new TimeoutEmbeddings(
      new TaskPrefixedEmbeddings(fetchClient, { query: 'q: ', document: 'd: ' }),
      50,
    );

    await expect(wrapped.embedDocuments(['x'])).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    await expect(wrapped.embedQuery('y')).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    // Without the abort, backoff retries at 250 ms and 750 ms would add calls.
    await new Promise((r) => setTimeout(r, 800));
    expect(inputs).toEqual([['d: x'], ['q: y']]);
  });

  it('createEmbeddingsClient wraps the network arm with a TimeoutEmbeddings inside the breaker', async () => {
    const { CircuitBrokenEmbeddings, TimeoutEmbeddings, createEmbeddingsClient } = await loadFresh({
      KB_EMBED_TIMEOUT_MS: '4321',
      KB_EMBEDDING_TASK_PREFIXES: '0',
    });
    const client = await createEmbeddingsClient({ provider: 'ollama', modelName: 'mxbai-embed-large' });
    expect(client).toBeInstanceOf(CircuitBrokenEmbeddings);
    const timeout = (client as unknown as { inner: unknown }).inner;
    expect(timeout).toBeInstanceOf(TimeoutEmbeddings);
    expect((timeout as InstanceType<typeof TimeoutEmbeddings>).timeoutMs).toBe(4321);
  });

  it('does not wrap the fake provider with a deadline (offline, no breaker)', async () => {
    const { CircuitBrokenEmbeddings, TimeoutEmbeddings, FakeEmbeddings, createEmbeddingsClient } =
      await loadFresh({ KB_FAKE_DIM: '32' });
    const client = await createEmbeddingsClient({ provider: 'fake', modelName: 'fake-model' });
    expect(client).toBeInstanceOf(FakeEmbeddings);
    expect(client).not.toBeInstanceOf(CircuitBrokenEmbeddings);
    expect(client).not.toBeInstanceOf(TimeoutEmbeddings);
  });
});

describe('createEmbeddingsClient — provider call telemetry (issue #210)', () => {
  it('does not record telemetry when modelId is omitted', async () => {
    const { createEmbeddingsClient } = await loadFresh({ KB_FAKE_DIM: '32' });
    const { ProviderCallMetrics } = await import('./metrics-recording.js');
    const metrics = new ProviderCallMetrics({ now: () => 0 });
    const client = await createEmbeddingsClient({
      provider: 'fake',
      modelName: 'untracked',
      metrics,
    });
    await client.embedQuery('hi');
    expect(metrics.snapshot()).toEqual({});
  });

  it('records every embedQuery and embedDocuments call under the supplied modelId', async () => {
    const { createEmbeddingsClient } = await loadFresh({ KB_FAKE_DIM: '16' });
    const { ProviderCallMetrics } = await import('./metrics-recording.js');
    const metrics = new ProviderCallMetrics({ now: () => 0 });
    const client = await createEmbeddingsClient({
      provider: 'fake',
      modelName: 'tracked',
      modelId: 'fake__tracked',
      metrics,
    });
    await client.embedQuery('one');
    await client.embedQuery('two');
    await client.embedDocuments(['a', 'b', 'c']);
    const snap = metrics.snapshot();
    expect(snap['fake__tracked'].count).toBe(3);
    expect(snap['fake__tracked'].errors).toBe(0);
    expect(snap['fake__tracked'].tokens_in).toBeNull();
  });
});
