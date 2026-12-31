// RFC 017 M0a — unit tests for `src/contextual-preface.ts`.
//
// Each test runs against an isolated `FAISS_INDEX_PATH` so the sidecar
// directory is freshly empty. The `KB_LLM_ENDPOINT` env var is set to a
// loopback URL that no test actually calls — we mock `fetch` via the
// jest module loader so the real LLM client never fires.

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Document } from '@langchain/core/documents';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS } from './config/contextual-preface.js';
import { LlmCallMetrics } from './metrics-recording.js';

const FETCH_MOCK = jest.fn();

// The contextual-preface module is loaded dynamically per-test so it
// picks up the per-test FAISS_INDEX_PATH from the environment.
type ContextualPrefaceModule = typeof import('./contextual-preface.js');

let tempDir: string;
let savedEnv: Record<string, string | undefined>;

async function loadModule(): Promise<ContextualPrefaceModule> {
  return (await import('./contextual-preface.js')) as ContextualPrefaceModule;
}

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

beforeEach(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-contextual-preface-'));
  savedEnv = {
    FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
    KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
    KB_CONTEXTUAL_RETRIEVAL: process.env.KB_CONTEXTUAL_RETRIEVAL,
    KB_LLM_ENDPOINT: process.env.KB_LLM_ENDPOINT,
    KB_LLM_PROVIDER: process.env.KB_LLM_PROVIDER,
    KB_LLM_MODEL: process.env.KB_LLM_MODEL,
    KB_LLM_FAKE: process.env.KB_LLM_FAKE,
    KB_LOG_FORMAT: process.env.KB_LOG_FORMAT,
    KB_CONTEXTUAL_MAX_TOKENS: process.env.KB_CONTEXTUAL_MAX_TOKENS,
    KB_CONTEXTUAL_CONCURRENCY: process.env.KB_CONTEXTUAL_CONCURRENCY,
    KB_PROVIDER_BREAKER: process.env.KB_PROVIDER_BREAKER,
    KB_OPENROUTER_API_KEY: process.env.KB_OPENROUTER_API_KEY,
    KB_ASK_REDACT_OUTBOUND: process.env.KB_ASK_REDACT_OUTBOUND,
  };
  // Set BEFORE the dynamic import so config/paths.ts reads the right
  // value at module-init time. The contextual-preface module reads
  // FAISS_INDEX_PATH transitively via `sidecarRootDir`.
  setEnv('FAISS_INDEX_PATH', path.join(tempDir, '.faiss'));
  setEnv('KNOWLEDGE_BASES_ROOT_DIR', path.join(tempDir, 'kbs'));
  setEnv('KB_CONTEXTUAL_RETRIEVAL', 'on');
  setEnv('KB_LLM_ENDPOINT', 'http://127.0.0.1:0/v1/chat/completions');
  setEnv('KB_LLM_PROVIDER', undefined);
  setEnv('KB_LLM_MODEL', undefined);
  setEnv('KB_CONTEXTUAL_MAX_TOKENS', '120');
  for (const name of [
    'foo.md',
    'sensitive.md',
    'runbook.md',
    'note.md',
    'oversized.md',
    'repeated-oversized.md',
    'stale-oversized.md',
  ]) {
    await fsp.writeFile(path.join(tempDir, name), '# test source\n', 'utf-8');
  }
  jest.resetModules();
  global.fetch = FETCH_MOCK as unknown as typeof fetch;
  FETCH_MOCK.mockReset();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) setEnv(key, value);
  await fsp.rm(tempDir, { recursive: true, force: true });
});

function llmResponse(content: string, model = 'mock-llm'): Response {
  return new Response(
    JSON.stringify({
      model,
      choices: [{ message: { content } }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('embeddingText', () => {
  it('returns pageContent verbatim when no preface metadata is present', async () => {
    const { embeddingText } = await loadModule();
    const doc = new Document({ pageContent: 'raw chunk', metadata: {} });
    expect(embeddingText(doc)).toBe('raw chunk');
  });

  it('prepends the preface with a blank-line separator when present', async () => {
    const { embeddingText } = await loadModule();
    const doc = new Document({
      pageContent: 'raw chunk',
      metadata: { contextual_preface: 'Where this lives in the doc.' },
    });
    expect(embeddingText(doc)).toBe('Where this lives in the doc.\n\nraw chunk');
  });

  it('falls back to pageContent when contextual_preface is empty or non-string', async () => {
    const { embeddingText } = await loadModule();
    expect(embeddingText(new Document({ pageContent: 'a', metadata: { contextual_preface: '' } }))).toBe('a');
    expect(embeddingText(new Document({ pageContent: 'a', metadata: { contextual_preface: 42 } }))).toBe('a');
  });
});

describe('resolveContextualPrefaces — LLM call + sidecar', () => {
  it('returns nulls and skips LLM when KB_LLM_ENDPOINT is unset', async () => {
    setEnv('KB_LLM_ENDPOINT', undefined);
    const { resolveContextualPrefaces } = await loadModule();
    const result = await resolveContextualPrefaces({
      source: path.join(tempDir, 'foo.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'h0',
      documentBody: 'body',
      chunks: ['c1', 'c2'],
    });
    expect(result).toEqual([null, null]);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('returns nulls and skips LLM for no_llm_context metadata', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('must not be generated'));
    const { resolveContextualPrefaces } = await loadModule();

    const result = await resolveContextualPrefaces({
      source: path.join(tempDir, 'sensitive.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'sensitive-doc-hash',
      documentBody: 'sensitive body must never reach an LLM',
      chunks: ['sensitive chunk'],
      metadata: {
        frontmatter: {
          kb_policy: { no_llm_context: true },
        },
      },
    });

    expect(result).toEqual([null]);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('rechecks the current source policy before contextual LLM work', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('must not be generated'));
    const { resolveContextualPrefaces } = await loadModule();
    const source = path.join(tempDir, 'current-policy.md');
    await fsp.writeFile(source, [
      '---',
      'kb_policy:',
      '  no_llm_context: true',
      '---',
      '',
      'current protected body',
    ].join('\n'), 'utf-8');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'current-policy-hash',
      documentBody: 'current protected body',
      chunks: ['current protected chunk'],
    });

    expect(result).toEqual([null]);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('generates deterministic prefaces with KB_LLM_FAKE without a real endpoint', async () => {
    setEnv('KB_LLM_ENDPOINT', undefined);
    setEnv('KB_LLM_FAKE', 'on');
    setEnv('KB_LOG_FORMAT', 'text');
    const { resolveContextualPrefaces } = await loadModule();

    const result = await resolveContextualPrefaces({
      source: path.join(tempDir, 'runbook.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-fake',
      documentBody: [
        '# Operations Runbook',
        '',
        '## Rollback',
        '',
        'Rollback approval requires the release lead.',
      ].join('\n'),
      chunks: ['Rollback approval requires the release lead.'],
    });

    expect(result).toEqual([
      'In section "Rollback", this chunk discusses Rollback approval requires the release lead.',
    ]);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('calls the LLM once per chunk and writes a sidecar that round-trips', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('section 2 preface text'));
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'note.md');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-v1',
      documentBody: 'document body',
      chunks: ['chunk-a', 'chunk-b'],
    });

    expect(result).toEqual(['section 2 preface text', 'section 2 preface text']);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(2);

    // Sidecar persisted.
    const sidecarPath = sidecarPathFor(source, 'alpha');
    const raw = await fsp.readFile(sidecarPath, 'utf-8');
    const parsed = JSON.parse(raw);
    expect(parsed.schema_version).toBe('contextual-preface.sidecar.v1');
    expect(parsed.document_hash).toBe('doc-hash-v1');
    expect(parsed.chunks).toHaveLength(2);
    expect(parsed.chunks[0]).toMatchObject({
      chunk_index: 0,
      preface: 'section 2 preface text',
    });
  });

  it('hits the cache on a second call with identical inputs', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface'));
    const { resolveContextualPrefaces } = await loadModule();
    const llmMetrics = new LlmCallMetrics();
    const args = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-v1',
      documentBody: 'body',
      chunks: ['chunk-a', 'chunk-b'],
      llmMetrics,
    };

    await resolveContextualPrefaces(args);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(2);

    FETCH_MOCK.mockClear();
    const second = await resolveContextualPrefaces(args);
    expect(second).toEqual(['preface', 'preface']);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
    expect(llmMetrics.snapshot().preface).toMatchObject({
      count: 0,
      cache_outcomes: { hit: 2, miss: 2 },
      answer_impact: { not_used: 2 },
    });
  });

  it('invalidates cached prefaces when the configured LLM model changes', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface'));
    const { resolveContextualPrefaces } = await loadModule();
    const args = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-v1',
      documentBody: 'body',
      chunks: ['chunk-a'],
    };

    await resolveContextualPrefaces(args);
    FETCH_MOCK.mockClear();
    setEnv('KB_LLM_MODEL', 'new-model');
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface', 'new-model'));
    await resolveContextualPrefaces(args);

    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);
    const sidecar = JSON.parse(
      await fsp.readFile((await loadModule()).sidecarPathFor(args.source, args.knowledgeBaseName), 'utf-8'),
    ) as { model?: string };
    expect(sidecar.model).toBe('new-model');
  });

  it('keys the sidecar on the configured model, not a versioned response echo', async () => {
    // Providers may answer a request for `gpt-4o` with `gpt-4o-2024-08-06`.
    // The sidecar must record the *configured* id, because that is what
    // `sidecarModelMatchesCurrentProvider` compares against. Recording the echo
    // would mismatch on every subsequent run and re-preface the whole corpus,
    // forever.
    setEnv('KB_LLM_MODEL', 'gpt-4o');
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface', 'gpt-4o-2024-08-06'));
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const args = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-v1',
      documentBody: 'body',
      chunks: ['chunk-a'],
    };

    await resolveContextualPrefaces(args);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);

    const sidecar = JSON.parse(
      await fsp.readFile(sidecarPathFor(args.source, args.knowledgeBaseName), 'utf-8'),
    ) as { model?: string };
    expect(sidecar.model).toBe('gpt-4o');

    // Same config, same content: the second run must be a cache hit.
    FETCH_MOCK.mockClear();
    await resolveContextualPrefaces(args);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('still records the response model when no model is configured', async () => {
    // With no configured identifier the response model is the only stable one,
    // so it stays authoritative (and must still round-trip as a cache hit).
    setEnv('KB_LLM_MODEL', undefined);
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface', 'local-resolved'));
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const args = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-v1',
      documentBody: 'body',
      chunks: ['chunk-a'],
    };

    await resolveContextualPrefaces(args);
    const sidecar = JSON.parse(
      await fsp.readFile(sidecarPathFor(args.source, args.knowledgeBaseName), 'utf-8'),
    ) as { model?: string };
    expect(sidecar.model).toBe('local-resolved');

    FETCH_MOCK.mockClear();
    await resolveContextualPrefaces(args);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('invalidates the cache when documentHash changes', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface'));
    const { resolveContextualPrefaces } = await loadModule();
    const base = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentBody: 'body',
      chunks: ['chunk-a'],
    };

    await resolveContextualPrefaces({ ...base, documentHash: 'h1' });
    FETCH_MOCK.mockClear();
    await resolveContextualPrefaces({ ...base, documentHash: 'h2' });
    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);
  });

  it('generates prefaces for oversized-document chunks that fit in the context prefix', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('oversized preface'));
    const { GENERATOR_VERSION, resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'oversized.md');
    const inWindowChunk = 'in-window chunk';
    const boundaryChunk = 'boundary chunk';
    const outOfWindowChunk = 'out-of-window chunk';
    const firstOffset = 100;
    const boundaryStart = CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS - boundaryChunk.length;
    const documentBody = [
      'a'.repeat(firstOffset),
      inWindowChunk,
      'b'.repeat(boundaryStart - firstOffset - inWindowChunk.length),
      boundaryChunk,
      outOfWindowChunk,
    ].join('');

    expect(documentBody.indexOf(boundaryChunk) + boundaryChunk.length)
      .toBe(CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS);
    expect(documentBody.length).toBeGreaterThan(CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS);

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'oversized-doc-hash',
      documentBody,
      chunks: [inWindowChunk, boundaryChunk, outOfWindowChunk],
    });

    expect(result).toEqual(['oversized preface', 'oversized preface', null]);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(2);
    for (const call of FETCH_MOCK.mock.calls) {
      const body = JSON.parse((call[1] as RequestInit).body as string) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userMessage = body.messages.find((message) => message.role === 'user')?.content ?? '';
      expect(userMessage).toContain(boundaryChunk);
      expect(userMessage).not.toContain(outOfWindowChunk);
    }

    const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.generator).toBe(GENERATOR_VERSION);
    expect(parsed.chunks[0]).toMatchObject({ preface: 'oversized preface' });
    expect(parsed.chunks[1]).toMatchObject({ preface: 'oversized preface' });
    expect(parsed.chunks[2]).toMatchObject({ preface: null, error_code: 'truncated_doc' });
  });

  it('records truncated_doc for repeated chunk text that also occurs beyond the context prefix', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('should not be used'));
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'repeated-oversized.md');
    const repeatedChunk = 'ambiguous repeated chunk';
    const documentBody = [
      repeatedChunk,
      'x'.repeat(CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS - repeatedChunk.length),
      repeatedChunk,
    ].join('');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'repeated-oversized-doc-hash',
      documentBody,
      chunks: [repeatedChunk],
    });

    expect(result).toEqual([null]);
    expect(FETCH_MOCK).not.toHaveBeenCalled();

    const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.chunks[0]).toMatchObject({ preface: null, error_code: 'truncated_doc' });
  });

  it('invalidates old v1 truncated_doc entries so in-prefix chunks self-heal', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('recovered preface'));
    const { GENERATOR_VERSION, resolveContextualPrefaces, sha256, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'stale-oversized.md');
    const chunk = 'recoverable in-prefix chunk';
    const documentBody = `${chunk}${'x'.repeat(CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS)}`;
    const sidecarPath = sidecarPathFor(source, 'alpha');
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(
      sidecarPath,
      JSON.stringify({
        schema_version: 'contextual-preface.sidecar.v1',
        source,
        knowledge_base: 'alpha',
        document_hash: 'stale-doc-hash',
        generator: 'contextual-preface.v1',
        model: 'old-model',
        chunk_size: 1000,
        chunk_overlap: 200,
        chunks: [{
          chunk_index: 0,
          chunk_hash: sha256(chunk),
          preface: null,
          error_code: 'truncated_doc',
          next_retry_after: '275760-09-13T00:00:00.000Z',
        }],
      }),
      'utf-8',
    );

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'stale-doc-hash',
      documentBody,
      chunks: [chunk],
    });

    expect(result).toEqual(['recovered preface']);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);

    const parsed = JSON.parse(await fsp.readFile(sidecarPath, 'utf-8'));
    expect(parsed.generator).toBe(GENERATOR_VERSION);
    expect(parsed.chunks[0]).toMatchObject({ preface: 'recovered preface' });
    expect(parsed.chunks[0].error_code).toBeUndefined();
    expect(parsed.chunks[0].next_retry_after).toBeUndefined();
  });

  it('records a failure entry with next_retry_after when the LLM errors', async () => {
    FETCH_MOCK.mockImplementation(async () => {
      throw new Error('network unreachable');
    });
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'note.md');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    });

    expect(result).toEqual([null]);

    const sidecarPath = sidecarPathFor(source, 'alpha');
    const parsed = JSON.parse(await fsp.readFile(sidecarPath, 'utf-8'));
    expect(parsed.chunks[0]).toMatchObject({
      preface: null,
      error_code: 'llm_unreachable',
    });
    expect(parsed.chunks[0].next_retry_after).toEqual(expect.any(String));
  });

  it('classifies HTTP 429 as llm_throttled with a minutes-scale retry window', async () => {
    FETCH_MOCK.mockImplementation(async () =>
      new Response(JSON.stringify({ error: { message: 'Too many requests' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'note.md');

    const before = Date.now();
    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    });

    expect(result).toEqual([null]);

    const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.chunks[0]).toMatchObject({
      preface: null,
      error_code: 'llm_throttled',
    });
    const retryAt = Date.parse(parsed.chunks[0].next_retry_after);
    const elapsed = retryAt - before;
    // Throttled retries in minutes (~15min), not the llm_unreachable 24h or
    // the llm_malformed 1h window.
    expect(elapsed).toBeGreaterThanOrEqual(10 * 60 * 1_000);
    expect(elapsed).toBeLessThanOrEqual(20 * 60 * 1_000);
  });

  it('respects next_retry_after on subsequent calls (no LLM during backoff)', async () => {
    FETCH_MOCK.mockImplementation(async () => {
      throw new Error('network unreachable');
    });
    const { resolveContextualPrefaces } = await loadModule();
    const args = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    };

    await resolveContextualPrefaces(args);
    FETCH_MOCK.mockClear();
    await resolveContextualPrefaces(args);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it('rejects refusal-prefixed responses as failures (not as a real preface)', async () => {
    FETCH_MOCK.mockImplementation(async () =>
      llmResponse("I cannot fulfill this request"),
    );
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'note.md');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    });

    expect(result).toEqual([null]);
    const sidecarPath = sidecarPathFor(source, 'alpha');
    const parsed = JSON.parse(await fsp.readFile(sidecarPath, 'utf-8'));
    expect(parsed.chunks[0].preface).toBeNull();
  });

  it('keeps the accepted preface ceiling fixed regardless of KB_CONTEXTUAL_MAX_TOKENS (#1344)', async () => {
    setEnv('KB_CONTEXTUAL_MAX_TOKENS', '1000');
    const { resolveContextualPrefaces, sidecarPathFor, CONTEXTUAL_PREFACE_MAX_CHARS } =
      await loadModule();
    const source = path.join(tempDir, 'note.md');
    const input = {
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    };

    const atCeiling = 'a'.repeat(CONTEXTUAL_PREFACE_MAX_CHARS);
    FETCH_MOCK.mockImplementation(async () => llmResponse(atCeiling));
    expect(await resolveContextualPrefaces(input)).toEqual([atCeiling]);

    FETCH_MOCK.mockImplementation(async () =>
      llmResponse('a'.repeat(CONTEXTUAL_PREFACE_MAX_CHARS + 1)),
    );
    expect(
      await resolveContextualPrefaces({ ...input, documentHash: 'h2' }),
    ).toEqual([null]);
    const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.chunks[0]).toMatchObject({ preface: null, error_code: expect.any(String) });
  });

  it('sends the resolved KB_CONTEXTUAL_MAX_TOKENS as max_tokens (default 500)', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('short preface'));
    const { resolveContextualPrefaces } = await loadModule();
    const input = {
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentBody: 'b',
      chunks: ['c'],
    };
    const sentMaxTokens = (): unknown =>
      JSON.parse(String((FETCH_MOCK.mock.calls.at(-1)?.[1] as RequestInit).body)).max_tokens;

    await resolveContextualPrefaces({ ...input, documentHash: 'h1' });
    expect(sentMaxTokens()).toBe(120);

    setEnv('KB_CONTEXTUAL_MAX_TOKENS', undefined);
    await resolveContextualPrefaces({ ...input, documentHash: 'h2' });
    expect(sentMaxTokens()).toBe(500);
  });

  it('rejects a completion truncated by max_tokens (finish_reason=length) as a failed preface', async () => {
    FETCH_MOCK.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            model: 'mock-llm',
            choices: [{ message: { content: 'A short but cut off pref' }, finish_reason: 'length' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
    const source = path.join(tempDir, 'note.md');

    const result = await resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['c'],
    });

    expect(result).toEqual([null]);
    const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.chunks[0]).toMatchObject({ preface: null });
    expect(FETCH_MOCK.mock.calls.length).toBeGreaterThan(1);
  });

  describe('preface rejection reason -> sidecar error_code (#1394)', () => {
    const lengthResponse = (content: string, finishReason: string): Response =>
      new Response(
        JSON.stringify({
          model: 'mock-llm',
          choices: [{ message: { content }, finish_reason: finishReason }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const cases: Array<[string, string, () => Response]> = [
      // Whitespace-only replies are rejected by llm-client before the preface
      // validator runs; the validator's own empty branch is covered below.
      ['whitespace-only', 'llm_malformed', () => llmResponse('   ')],
      ['oversize', 'llm_malformed', () => llmResponse('a'.repeat(601))],
      ['refusal', 'llm_refusal', () => llmResponse('I cannot help with that request')],
      ['truncated (finish_reason=length)', 'llm_truncated', () => lengthResponse('A cut off pref', 'length')],
    ];

    it.each(cases)('%s is recorded as %s', async (_label, expectedCode, respond) => {
      FETCH_MOCK.mockImplementation(async () => respond());
      const { resolveContextualPrefaces, sidecarPathFor } = await loadModule();
      const source = path.join(tempDir, 'note.md');

      const result = await resolveContextualPrefaces({
        source,
        knowledgeBaseName: 'alpha',
        documentHash: 'h',
        documentBody: 'b',
        chunks: ['c'],
      });

      expect(result).toEqual([null]);
      const parsed = JSON.parse(await fsp.readFile(sidecarPathFor(source, 'alpha'), 'utf-8'));
      expect(parsed.chunks[0]).toMatchObject({ preface: null, error_code: expectedCode });
    });

    it('classifyLlmError honours the explicit code over misleading message text', async () => {
      const { classifyLlmError, PrefaceRejectionError } = await loadModule();
      expect(
        classifyLlmError(
          new PrefaceRejectionError('failed sanity checks (refusal / oversize)', 'llm_malformed'),
        ),
      ).toBe('llm_malformed');
      expect(
        classifyLlmError(new PrefaceRejectionError('totally unrelated text', 'llm_refusal')),
      ).toBe('llm_refusal');
    });

    it('three HTTP 200 preface refusals do not open the shared provider circuit breaker (#1509)', async () => {
      FETCH_MOCK.mockImplementation(async () => llmResponse('I cannot help with that request'));
      const { resolveContextualPrefaces } = await loadModule();
      const { callChatCompletion } = await import('./llm-client.js');
      const { providerBreakerRegistry } = await import('./provider-breaker.js');

      const result = await resolveContextualPrefaces({
        source: path.join(tempDir, 'note.md'),
        knowledgeBaseName: 'alpha',
        documentHash: 'h',
        documentBody: 'b',
        chunks: ['c1', 'c2', 'c3'],
      });

      expect(result).toEqual([null, null, null]);
      expect(providerBreakerRegistry.snapshot()).toEqual([
        expect.objectContaining({
          state: 'closed',
          consecutive_failures: 0,
          opened_total: 0,
        }),
      ]);

      FETCH_MOCK.mockImplementationOnce(async () => llmResponse('healthy answer'));
      await expect(
        callChatCompletion({
          endpoint: 'http://127.0.0.1:0/v1/chat/completions',
          messages: [{ role: 'user', content: 'ask' }],
          retry: false,
        }),
      ).resolves.toMatchObject({ content: 'healthy answer' });
    });
  });

  it('produces different sidecar entries for two chunks with identical text — preface metadata is per-chunk', async () => {
    // Round-trip evidence for RFC 017 §3: "two chunks with identical text
    // but different prefaces no longer collide into one vector." We can't
    // exercise the FAISS path from this unit test, but we can prove the
    // chunk_hash collision: same text → same chunk_hash → same preface in
    // the sidecar, but the FaissStoreAdapter test covers the embedding-
    // side outcome of two-different-prefaces.
    FETCH_MOCK.mockImplementation(async () =>
      llmResponse('per-call preface'),
    );
    const { resolveContextualPrefaces } = await loadModule();
    const result = await resolveContextualPrefaces({
      source: path.join(tempDir, 'note.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'h',
      documentBody: 'b',
      chunks: ['identical text', 'identical text'],
    });
    expect(result).toEqual(['per-call preface', 'per-call preface']);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(2);
  });
});

describe('aggregateContextualSidecarStats — #409 cache / failure diagnostics', () => {
  // Sidecar fixtures are written directly so the scan can be exercised
  // without driving the LLM resolver. The helper's contract is "read
  // whatever sidecar JSON is on disk", so a hand-built file is faithful.
  async function writeSidecar(
    mod: ContextualPrefaceModule,
    kb: string,
    fileName: string,
    chunks: Array<Record<string, unknown>>,
    extra: Record<string, unknown> = {},
  ): Promise<string> {
    const dir = mod.sidecarDirFor(kb);
    await fsp.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, fileName);
    await fsp.writeFile(
      filePath,
      JSON.stringify({ schema_version: 'contextual-preface.sidecar.v1', model: 'mock-llm', chunks, ...extra }),
      'utf-8',
    );
    return filePath;
  }

  it('returns all-zero stats when the KB has no sidecar directory', async () => {
    const { aggregateContextualSidecarStats } = await loadModule();
    const stats = await aggregateContextualSidecarStats('never-indexed');
    expect(stats).toEqual({
      sidecar_count: 0,
      covered_chunks: 0,
      null_preface_chunks: 0,
      retry_pending_chunks: 0,
      failures_by_error_code: {},
      cache_bytes: 0,
      latest_sidecar_at: null,
      model: null,
    });
  });

  it('tallies covered, null, error-code, and retry-pending counts across sidecars', async () => {
    const mod = await loadModule();
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await writeSidecar(mod, 'alpha', 'a.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'h1', preface: 'ctx 1' },
    ]);
    await writeSidecar(mod, 'alpha', 'b.json', [
      { chunk_index: 0, chunk_hash: 'h2', preface: 'ctx 2' },
      { chunk_index: 1, chunk_hash: 'h3', preface: null, error_code: 'llm_unreachable', next_retry_after: future },
      { chunk_index: 2, chunk_hash: 'h4', preface: null, error_code: 'llm_malformed', next_retry_after: past },
      { chunk_index: 3, chunk_hash: 'h5', preface: null, error_code: 'truncated_doc', next_retry_after: future },
    ]);

    const stats = await mod.aggregateContextualSidecarStats('alpha');
    expect(stats.sidecar_count).toBe(2);
    expect(stats.covered_chunks).toBe(3);
    expect(stats.null_preface_chunks).toBe(3);
    // Only the two future-dated failures are still inside their backoff.
    expect(stats.retry_pending_chunks).toBe(2);
    expect(stats.failures_by_error_code).toEqual({
      llm_unreachable: 1,
      llm_malformed: 1,
      truncated_doc: 1,
    });
    expect(stats.model).toBe('mock-llm');
    expect(stats.cache_bytes).toBeGreaterThan(0);
    expect(stats.latest_sidecar_at).not.toBeNull();
  });

  it('counts a failed chunk as retry-pending only when next_retry_after is in the future', async () => {
    const mod = await loadModule();
    const nowMs = Date.parse('2026-05-19T12:00:00.000Z');
    await writeSidecar(mod, 'beta', 'c.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: null, error_code: 'llm_unreachable', next_retry_after: '2026-05-20T00:00:00.000Z' },
      { chunk_index: 1, chunk_hash: 'h1', preface: null, error_code: 'llm_unreachable', next_retry_after: '2026-05-19T06:00:00.000Z' },
    ]);
    const stats = await mod.aggregateContextualSidecarStats('beta', nowMs);
    expect(stats.null_preface_chunks).toBe(2);
    expect(stats.retry_pending_chunks).toBe(1);
  });

  it('does not count a sidecar whose source is now protected', async () => {
    const mod = await loadModule();
    const source = path.join(tempDir, 'protected.md');
    await fsp.writeFile(source, [
      '---',
      'kb_policy:',
      '  no_llm_context: true',
      '---',
      'private source',
    ].join('\n'), 'utf-8');
    await writeSidecar(mod, 'protected', 'private.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'stale ctx' },
    ], { source });
    await writeSidecar(mod, 'protected', 'missing.json', [
      { chunk_index: 0, chunk_hash: 'h1', preface: 'orphaned ctx' },
    ], { source: path.join(tempDir, 'missing.md') });

    const stats = await mod.aggregateContextualSidecarStats('protected');
    expect(stats.sidecar_count).toBe(0);
    expect(stats.covered_chunks).toBe(0);
    expect(stats.cache_bytes).toBe(0);
    expect(stats.latest_sidecar_at).toBeNull();
  });

  it('skips a corrupt sidecar but still counts its bytes and readable siblings', async () => {
    const mod = await loadModule();
    await writeSidecar(mod, 'gamma', 'good.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: 'ctx' },
    ]);
    const dir = mod.sidecarDirFor('gamma');
    await fsp.writeFile(path.join(dir, 'broken.json'), '{not valid json', 'utf-8');

    const stats = await mod.aggregateContextualSidecarStats('gamma');
    expect(stats.sidecar_count).toBe(2);
    expect(stats.covered_chunks).toBe(1);
    expect(stats.null_preface_chunks).toBe(0);
  });

  it('ignores a failure entry whose error_code is not a known ContextualErrorCode', async () => {
    const mod = await loadModule();
    await writeSidecar(mod, 'delta', 'd.json', [
      { chunk_index: 0, chunk_hash: 'h0', preface: null, error_code: 'mystery_code' },
      { chunk_index: 1, chunk_hash: 'h1', preface: null, error_code: 'llm_refusal' },
    ]);
    const stats = await mod.aggregateContextualSidecarStats('delta');
    // Both count as failures; only the recognised code lands in the breakdown.
    expect(stats.null_preface_chunks).toBe(2);
    expect(stats.failures_by_error_code).toEqual({ llm_refusal: 1 });
  });
});

describe('classifyContextualSidecarChunks — cache-aware reindex estimate (#408)', () => {
  // Minimal sidecar writer — mirrors the on-disk shape `persistSidecar`
  // produces, without going through the LLM resolver.
  async function writeSidecar(
    mod: ContextualPrefaceModule,
    source: string,
    kb: string,
    chunks: Array<Record<string, unknown>>,
    overrides: Record<string, unknown> = {},
  ): Promise<void> {
    const sidecarPath = mod.sidecarPathFor(source, kb);
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    const payload = {
      schema_version: 'contextual-preface.sidecar.v1',
      source,
      knowledge_base: kb,
      document_hash: 'doc-hash',
      generator: mod.GENERATOR_VERSION,
      model: 'mock-llm',
      chunk_size: 1000,
      chunk_overlap: 200,
      chunks,
      ...overrides,
    };
    await fsp.writeFile(sidecarPath, JSON.stringify(payload), 'utf-8');
  }

  it('reports all-cold when no sidecar exists', async () => {
    const mod = await loadModule();
    const tally = await mod.classifyContextualSidecarChunks('/kbs/alpha/n.md', 'alpha', 3);
    expect(tally).toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 3 });
  });

  it('counts chunks with a stored preface as cache hits', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    await writeSidecar(mod, source, 'alpha', [
      { chunk_index: 0, chunk_hash: 'a', preface: 'ctx 0' },
      { chunk_index: 1, chunk_hash: 'b', preface: 'ctx 1' },
    ]);
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 2);
    expect(tally).toEqual({ cache_hits: 2, retry_skips: 0, cold_chunks: 0 });
  });

  it('counts a future retry-after as a skip and an elapsed one as cold', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await writeSidecar(mod, source, 'alpha', [
      { chunk_index: 0, chunk_hash: 'a', preface: null, error_code: 'llm_unreachable', next_retry_after: future },
      { chunk_index: 1, chunk_hash: 'b', preface: null, error_code: 'llm_unreachable', next_retry_after: past },
      { chunk_index: 2, chunk_hash: 'c', preface: null },
    ]);
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 3);
    expect(tally).toEqual({ cache_hits: 0, retry_skips: 1, cold_chunks: 2 });
  });

  it('treats indices with no matching sidecar entry as cold (partial sidecar)', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    await writeSidecar(mod, source, 'alpha', [
      { chunk_index: 0, chunk_hash: 'a', preface: 'ctx 0' },
    ]);
    // Manifest says 4 chunks; the sidecar only covers index 0.
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 4);
    expect(tally).toEqual({ cache_hits: 1, retry_skips: 0, cold_chunks: 3 });
  });

  it('invalidates the whole sidecar when the generator version differs', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    await writeSidecar(
      mod,
      source,
      'alpha',
      [
        { chunk_index: 0, chunk_hash: 'a', preface: 'ctx 0' },
        { chunk_index: 1, chunk_hash: 'b', preface: 'ctx 1' },
      ],
      { generator: 'contextual-preface.v0-stale' },
    );
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 2);
    expect(tally).toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 2 });
  });

  it('invalidates the whole sidecar when the chunk size differs', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    await writeSidecar(
      mod,
      source,
      'alpha',
      [{ chunk_index: 0, chunk_hash: 'a', preface: 'ctx 0' }],
      { chunk_size: 512 },
    );
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 1);
    expect(tally).toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 1 });
  });

  it('honours the nowMs argument for deterministic retry arithmetic', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    await writeSidecar(mod, source, 'alpha', [
      { chunk_index: 0, chunk_hash: 'a', preface: null, next_retry_after: '2026-06-01T00:00:00.000Z' },
    ]);
    const before = await mod.classifyContextualSidecarChunks(
      source, 'alpha', 1, Date.parse('2026-05-01T00:00:00.000Z'),
    );
    expect(before).toEqual({ cache_hits: 0, retry_skips: 1, cold_chunks: 0 });
    const after = await mod.classifyContextualSidecarChunks(
      source, 'alpha', 1, Date.parse('2026-07-01T00:00:00.000Z'),
    );
    expect(after).toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 1 });
  });

  it('returns an all-zero tally for a zero expected chunk count', async () => {
    const mod = await loadModule();
    expect(await mod.classifyContextualSidecarChunks('/kbs/alpha/n.md', 'alpha', 0))
      .toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 0 });
  });

  it('treats a corrupt sidecar as all-cold', async () => {
    const mod = await loadModule();
    const source = '/kbs/alpha/n.md';
    const sidecarPath = mod.sidecarPathFor(source, 'alpha');
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(sidecarPath, '{ not valid json', 'utf-8');
    const tally = await mod.classifyContextualSidecarChunks(source, 'alpha', 2);
    expect(tally).toEqual({ cache_hits: 0, retry_skips: 0, cold_chunks: 2 });
  });
});

describe('resolveContextualPrefaces — outbound redaction (issue #1348)', () => {
  it('scrubs secrets from preface prompts bound for a remote endpoint', async () => {
    // A non-loopback KB_LLM_ENDPOINT counts as remote even without
    // KB_LLM_PROVIDER=openrouter — the preface payload leaves the machine.
    setEnv('KB_LLM_ENDPOINT', 'https://llm.example.com/v1/chat/completions');
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface'));
    const { resolveContextualPrefaces } = await loadModule();

    const SECRET = 'ghp_FAKE111222333444555666777888999aaa';
    const result = await resolveContextualPrefaces({
      source: path.join(tempDir, 'foo.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-redact',
      documentBody: `doc body token=${SECRET} now`, // pragma: allowlist secret
      chunks: [`chunk with token=${SECRET}`], // pragma: allowlist secret
    });

    expect(result).toEqual(['preface']);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);
    const init = FETCH_MOCK.mock.calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ content?: string }>;
    };
    const payload = body.messages?.map((m) => m.content).join('\n') ?? '';
    expect(payload).not.toContain(SECRET);
    expect(payload).toContain('[REDACTED]');
  });

  it('leaves preface prompts untouched for a loopback endpoint', async () => {
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    FETCH_MOCK.mockImplementation(async () => llmResponse('preface'));
    const { resolveContextualPrefaces } = await loadModule();

    const SECRET = 'ghp_FAKE111222333444555666777888999aaa';
    await resolveContextualPrefaces({
      source: path.join(tempDir, 'foo.md'),
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-local',
      documentBody: 'doc body',
      chunks: [`chunk with token=${SECRET}`], // pragma: allowlist secret
    });

    const init = FETCH_MOCK.mock.calls[0]?.[1] as RequestInit | undefined;
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages?: Array<{ content?: string }>;
    };
    const payload = body.messages?.map((m) => m.content).join('\n') ?? '';
    expect(payload).toContain(SECRET);
  });

  it('drops completed prefaces and skips persisting sidecar when policy blocks mid-flight (#1571)', async () => {
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '1');
    const source = path.join(tempDir, 'flip.md');
    await fsp.writeFile(source, 'chunk zero\n\nchunk one\n', 'utf-8');
    let callCount = 0;
    FETCH_MOCK.mockImplementation(async () => {
      callCount += 1;
      if (callCount === 1) {
        await fsp.writeFile(source, '---\nkb_policy:\n  no_llm_context: true\n---\nchunk zero\n\nchunk one\n', 'utf-8');
      }
      return llmResponse(`Context for chunk ${callCount - 1}.`);
    });
    const mod = await loadModule();
    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-flip',
      documentBody: 'chunk zero\n\nchunk one\n',
      chunks: ['chunk zero', 'chunk one'],
    });

    expect(resolved).toEqual([null, null]);
    expect(callCount).toBe(1);
    const sidecarPath = mod.sidecarPathFor(source, 'alpha');
    await expect(fsp.stat(sidecarPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reuses compacted sparse sidecar entries keyed by chunk_index (#1571)', async () => {
    const source = path.join(tempDir, 'sparse.md');
    await fsp.writeFile(source, 'chunk zero\n\nchunk one\n', 'utf-8');
    const mod = await loadModule();
    const sidecarPath = mod.sidecarPathFor(source, 'alpha');
    const hash1 = crypto.createHash('sha256').update('chunk one').digest('hex');
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(sidecarPath, JSON.stringify({
      schema_version: 'contextual-preface.sidecar.v1',
      source,
      knowledge_base: 'alpha',
      document_hash: 'doc-hash-sparse',
      generator: mod.GENERATOR_VERSION,
      model: 'mock-llm',
      chunk_size: 1000,
      chunk_overlap: 200,
      // Chunk 0 omitted (e.g. compacted after a partial run), leaving chunk 1 at array slot 0.
      chunks: [{ chunk_index: 1, chunk_hash: hash1, preface: 'cached ctx 1' }],
    }), 'utf-8');
    FETCH_MOCK.mockImplementation(async () => llmResponse('fresh ctx 0'));

    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-sparse',
      documentBody: 'chunk zero\n\nchunk one\n',
      chunks: ['chunk zero', 'chunk one'],
    });

    expect(resolved).toEqual(['fresh ctx 0', 'cached ctx 1']);
    expect(FETCH_MOCK).toHaveBeenCalledTimes(1);
  });

  it('handles JSON null sidecars without crashing and filters colliding slug dirs by knowledge_base (#1608)', async () => {
    const mod = await loadModule();
    const spaceSource = path.join(tempDir, 'a b', 's.md');
    const underSource = path.join(tempDir, 'a_b', 'u.md');
    await fsp.mkdir(path.dirname(spaceSource), { recursive: true });
    await fsp.mkdir(path.dirname(underSource), { recursive: true });
    await fsp.writeFile(spaceSource, 'space doc\n', 'utf-8');
    await fsp.writeFile(underSource, 'under doc\n', 'utf-8');
    const dir = mod.sidecarDirFor('a_b');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'null.json'), 'null', 'utf-8');
    await fsp.writeFile(path.join(dir, 'space.json'), JSON.stringify({
      schema_version: 'contextual-preface.sidecar.v1',
      source: spaceSource,
      knowledge_base: 'a b',
      document_hash: 'h-space',
      generator: mod.GENERATOR_VERSION,
      model: 'space-model',
      chunk_size: 1000,
      chunk_overlap: 200,
      chunks: [{ chunk_index: 0, chunk_hash: 'c1', preface: 'space ctx' }],
    }), 'utf-8');
    await fsp.writeFile(path.join(dir, 'under.json'), JSON.stringify({
      schema_version: 'contextual-preface.sidecar.v1',
      source: underSource,
      knowledge_base: 'a_b',
      document_hash: 'h-under',
      generator: mod.GENERATOR_VERSION,
      model: 'under-model',
      chunk_size: 1000,
      chunk_overlap: 200,
      chunks: [{ chunk_index: 0, chunk_hash: 'c2', preface: 'under ctx' }],
    }), 'utf-8');

    const stats = await mod.aggregateContextualSidecarStats('a_b');
    expect(stats.sidecar_count).toBe(2); // under.json + corrupt null.json (not space.json)
    expect(stats.covered_chunks).toBe(1);
    expect(stats.model).toBe('under-model');

    const statuses = await mod.readContextualSidecarStatuses(['a_b']);
    expect(statuses.map((s) => s.knowledgeBase)).toEqual(['a_b']);
  });
});

describe('resolveContextualPrefaces — reliability and slot scheduling', () => {
  it('skips rewriting the sidecar on 100% cache hit', async () => {
    FETCH_MOCK.mockImplementation(async () => llmResponse('cached ctx'));
    const mod = await loadModule();
    const source = path.join(tempDir, 'cache-hit.md');
    await fsp.writeFile(source, 'chunk zero\n\nchunk one\n', 'utf-8');
    const args = {
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-hash-clean',
      documentBody: 'chunk zero\n\nchunk one\n',
      chunks: ['chunk zero', 'chunk one'],
    };

    expect(await mod.resolveContextualPrefaces(args)).toEqual(['cached ctx', 'cached ctx']);
    const sidecarPath = mod.sidecarPathFor(source, 'alpha');
    const oldTime = new Date('2025-01-01T00:00:00.000Z');
    await fsp.utimes(sidecarPath, oldTime, oldTime);
    const before = await fsp.stat(sidecarPath);

    FETCH_MOCK.mockClear();
    expect(await mod.resolveContextualPrefaces(args)).toEqual(['cached ctx', 'cached ctx']);
    expect(FETCH_MOCK).not.toHaveBeenCalled();

    const after = await fsp.stat(sidecarPath);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('resets the consecutive timeout counter on success', async () => {
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '1');
    setEnv('KB_PROVIDER_BREAKER', 'false');
    // HTTP 400 is non-transient (no retry backoff) while still matching
    // isTimeoutError via the error message, keeping this test fast and exact:
    // 4 timeouts, 1 success, 4 timeouts must never hit the consecutive limit of 5.
    let call = 0;
    FETCH_MOCK.mockImplementation(async () => {
      call += 1;
      if (call === 5) return llmResponse('recovered mid-file');
      return new Response(
        JSON.stringify({ error: { message: 'upstream timeout' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });
    const mod = await loadModule();
    const source = path.join(tempDir, 'timeouts.md');
    const chunks = Array.from({ length: 9 }, (_, i) => `chunk ${i}`);
    await fsp.writeFile(source, chunks.join('\n\n'), 'utf-8');

    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-timeouts',
      documentBody: chunks.join('\n\n'),
      chunks,
    });

    expect(resolved[4]).toBe('recovered mid-file');
    // Every single chunk hit fetch (4 + 1 + 4 = 9), proving the breaker never tripped.
    expect(FETCH_MOCK).toHaveBeenCalledTimes(9);
  });

  it('resets the consecutive timeout counter on non-timeout error', async () => {
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '1');
    setEnv('KB_PROVIDER_BREAKER', 'false');
    let call = 0;
    FETCH_MOCK.mockImplementation(async () => {
      call += 1;
      const message = call === 5 ? 'bad request payload' : 'upstream timeout';
      return new Response(
        JSON.stringify({ error: { message } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });
    const mod = await loadModule();
    const source = path.join(tempDir, 'timeouts-reset-err.md');
    const chunks = Array.from({ length: 9 }, (_, i) => `chunk ${i}`);
    await fsp.writeFile(source, chunks.join('\n\n'), 'utf-8');

    await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-timeouts-err',
      documentBody: chunks.join('\n\n'),
      chunks,
    });

    expect(FETCH_MOCK).toHaveBeenCalledTimes(9);
  });

  it('classifies ProviderCircuitOpenError as llm_throttled without tripping timeout logic', async () => {
    const { classifyLlmError } = await loadModule();
    const { ProviderCircuitOpenError } = await import('./provider-breaker.js');
    expect(classifyLlmError(new ProviderCircuitOpenError('llm:local:mock', 30_000))).toBe('llm_throttled');

    // End-to-end check: even when the breaker key contains "timeout", open-circuit
    // rejections must record llm_throttled and never count toward consecutive timeouts.
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '1');
    setEnv('KB_PROVIDER_BREAKER', 'true');
    setEnv('KB_LLM_MODEL', 'timeout-named-model');
    const { providerBreakerRegistry } = await import('./provider-breaker.js');
    const endpoint = 'http://127.0.0.1:0/v1/chat/completions';
    const key = `llm:local:${endpoint}:timeout-named-model`;
    for (let i = 0; i < 3; i += 1) {
      await expect(providerBreakerRegistry.run(key, async () => {
        throw new Error('boom');
      })).rejects.toThrow('boom');
    }
    const mod = await loadModule();
    const source = path.join(tempDir, 'breaker-open.md');
    const chunks = Array.from({ length: 6 }, (_, i) => `chunk ${i}`);
    await fsp.writeFile(source, chunks.join('\n\n'), 'utf-8');

    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-breaker-open',
      documentBody: chunks.join('\n\n'),
      chunks,
    });

    expect(resolved).toEqual(chunks.map(() => null));
    const parsed = JSON.parse(await fsp.readFile(mod.sidecarPathFor(source, 'alpha'), 'utf-8'));
    expect(parsed.chunks.every((c: { error_code: string }) => c.error_code === 'llm_throttled')).toBe(true);
    expect(FETCH_MOCK).not.toHaveBeenCalled();
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'clamps invalid slot pool size %s to 1 instead of deadlocking or throwing',
    async (size) => {
      const { createContextualSlotPool } = await loadModule();
      const acquire = createContextualSlotPool(size);
      const lease = await acquire();
      expect(lease.slotId).toBe(0);
      lease.release();
    },
  );

  it('manages slot-pool concurrency, FIFO handoff, and double-release safely', async () => {
    const { createContextualSlotPool } = await loadModule();
    const acquire = createContextualSlotPool(2);
    const leaseA = await acquire();
    const leaseB = await acquire();
    expect([leaseA.slotId, leaseB.slotId]).toEqual([0, 1]);

    let leaseCResolved = false;
    const leaseCPromise = acquire().then((lease) => {
      leaseCResolved = true;
      return lease;
    });
    await Promise.resolve();
    expect(leaseCResolved).toBe(false);

    leaseA.release();
    leaseA.release(); // idempotent double-release must not duplicate slot 0
    const leaseC = await leaseCPromise;
    expect(leaseC.slotId).toBe(0);
    leaseB.release();
    leaseC.release();

    const next1 = await acquire();
    const next2 = await acquire();
    expect(new Set([next1.slotId, next2.slotId])).toEqual(new Set([0, 1]));
    next1.release();
    next2.release();
  });

  it('pins local loopback pending chunks sequentially onto one acquired slot and releases on error', async () => {
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '4');
    setEnv('KB_PROVIDER_BREAKER', 'false');
    const seenBodies: Array<Record<string, unknown>> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    FETCH_MOCK.mockImplementation(async (_url: unknown, init?: unknown) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      seenBodies.push(JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<string, unknown>);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      if (seenBodies.length === 2) {
        return new Response(
          JSON.stringify({ error: { message: 'boom' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return llmResponse(`ctx ${seenBodies.length}`);
    });
    const mod = await loadModule();
    let released = 0;
    const acquireContextualSlot = async () => ({
      slotId: 3,
      release: () => {
        released += 1;
      },
    });
    const source = path.join(tempDir, 'slot-pinned.md');
    await fsp.writeFile(source, 'c0\n\nc1\n\nc2', 'utf-8');

    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-slot',
      documentBody: 'c0\n\nc1\n\nc2',
      chunks: ['c0', 'c1', 'c2'],
      acquireContextualSlot,
    });

    expect(resolved).toEqual(['ctx 1', null, 'ctx 3']);
    expect(maxInFlight).toBe(1);
    expect(released).toBe(1);
    for (const body of seenBodies) {
      expect(body.cache_prompt).toBe(true);
      expect(body.id_slot).toBe(3);
    }
  });

  it('warms pending[0] first before fanning out the rest on remote endpoints without slot pinning', async () => {
    setEnv('KB_LLM_ENDPOINT', 'https://openrouter.ai/api/v1/chat/completions');
    setEnv('KB_OPENROUTER_API_KEY', 'sk-or-test');
    setEnv('KB_CONTEXTUAL_CONCURRENCY', '3');
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlightAfterFirst = 0;
    let seenFirst = false;
    let releaseRest!: () => void;
    const restGate = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    FETCH_MOCK.mockImplementation(async (_url: unknown, init?: unknown) => {
      const body = JSON.parse(String((init as RequestInit | undefined)?.body)) as Record<string, unknown>;
      expect(body).not.toHaveProperty('cache_prompt');
      expect(body).not.toHaveProperty('id_slot');
      if (!seenFirst) {
        seenFirst = true;
        events.push('first:start');
        await new Promise((r) => setTimeout(r, 10));
        events.push('first:end');
        return llmResponse('ctx 0');
      }
      inFlight += 1;
      maxInFlightAfterFirst = Math.max(maxInFlightAfterFirst, inFlight);
      events.push('rest:start');
      if (inFlight === 2) releaseRest();
      await restGate;
      inFlight -= 1;
      return llmResponse('ctx rest');
    });
    const mod = await loadModule();
    let acquireCalls = 0;
    const source = path.join(tempDir, 'remote-warm.md');
    await fsp.writeFile(source, 'c0\n\nc1\n\nc2', 'utf-8');

    const resolved = await mod.resolveContextualPrefaces({
      source,
      knowledgeBaseName: 'alpha',
      documentHash: 'doc-remote',
      documentBody: 'c0\n\nc1\n\nc2',
      chunks: ['c0', 'c1', 'c2'],
      acquireContextualSlot: async () => {
        acquireCalls += 1;
        return { slotId: 0, release: () => {} };
      },
    });

    expect(resolved).toEqual(['ctx 0', 'ctx rest', 'ctx rest']);
    expect(acquireCalls).toBe(0);
    expect(events.slice(0, 2)).toEqual(['first:start', 'first:end']);
    expect(maxInFlightAfterFirst).toBe(2);
  });
});
