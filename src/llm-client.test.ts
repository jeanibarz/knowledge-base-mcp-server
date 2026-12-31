import { afterEach, describe, expect, it } from '@jest/globals';
import {
  callChatCompletion,
  deriveHealthUrl,
  llmProviderBreakerKey,
  LlmClientError,
  normalizeChatEndpoint,
  parseRetryAfterMs,
  probeLlmEndpoint,
} from './llm-client.js';
import { llmCallMetrics } from './metrics-recording.js';
import type { LlmChatMessage } from './llm-types.js';
import { providerBreakerRegistry } from './provider-breaker.js';

describe('llm-client', () => {
  const SAVED_KEYS = [
    'KB_LLM_FAKE', 'KB_LOG_FORMAT', 'KB_LLM_PROVIDER', 'KB_OPENROUTER_API_KEY',
    'OPENROUTER_API_KEY', 'KB_LLM_MODEL', 'KB_LLM_APP_TITLE', 'KB_LLM_HTTP_REFERER',
    'KB_LLM_MAX_RETRIES', 'KB_PROVIDER_BREAKER', 'KB_PROVIDER_BREAKER_FAILURE_THRESHOLD',
    'KB_PROVIDER_BREAKER_COOLDOWN_MS',
  ] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of SAVED_KEYS) saved[k] = process.env[k];

  afterEach(() => {
    for (const k of SAVED_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    providerBreakerRegistry.reset();
    llmCallMetrics.reset();
  });

  it('normalizes base URLs to chat-completions endpoints', () => {
    expect(normalizeChatEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(normalizeChatEndpoint('http://127.0.0.1:8080/v1/chat/completions')).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(deriveHealthUrl('http://127.0.0.1:8080/v1/chat/completions')).toBe('http://127.0.0.1:8080/health');
  });

  it('extracts assistant content from an OpenAI-compatible response', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'local-model',
      choices: [{ message: { content: ' answer ' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const messages: LlmChatMessage[] = [{ role: 'user', content: 'q' }];
    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages,
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('answer');
    expect(result.model).toBe('local-model');
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls[0][0]).toBe('http://127.0.0.1:8080/v1/chat/completions');
  });

  it('exposes choices[0].finish_reason as finishReason', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'local-model',
      choices: [{ message: { content: 'cut' }, finish_reason: 'length' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);
    expect(result.finishReason).toBe('length');
  });

  it('sends max_tokens only when maxTokens is provided', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'local-model',
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const messages: LlmChatMessage[] = [{ role: 'user', content: 'q' }];
    const bodyOf = (n: number): Record<string, unknown> =>
      JSON.parse(String((fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[n][1].body));

    await callChatCompletion({ endpoint: 'http://127.0.0.1:8080', messages, maxTokens: 321 }, fetchMock as unknown as typeof fetch);
    await callChatCompletion({ endpoint: 'http://127.0.0.1:8080', messages }, fetchMock as unknown as typeof fetch);

    expect(bodyOf(0).max_tokens).toBe(321);
    expect(bodyOf(1)).not.toHaveProperty('max_tokens');
  });

  it('records bounded operation metrics and parses prompt/completion usage', async () => {
    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'local-model',
      choices: [{ message: { content: 'answer' } }],
      usage: { prompt_tokens: 17, completion_tokens: 5 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      operation: 'gate',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    expect(result.usage).toEqual({ promptTokens: 17, completionTokens: 5 });
    expect(llmCallMetrics.snapshot().gate).toMatchObject({
      count: 1,
      errors: 0,
      prompt_tokens: 17,
      completion_tokens: 5,
    });
  });

  it('records failed calls in the selected operation without swallowing the error', async () => {
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ error: { message: 'unavailable' } }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    ));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      operation: 'preface',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({ status: 503 });

    expect(llmCallMetrics.snapshot().preface).toMatchObject({ count: 1, errors: 1 });
  });

  it('retries a transient network failure and returns the later success', async () => {
    const delays: number[] = [];
    const fetchMock = jest.fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: 'local-model',
        choices: [{ message: { content: ' recovered ' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: {
        maxRetries: 2,
        baseDelayMs: 100,
        maxDelayMs: 1_000,
        maxTotalDelayMs: 1_000,
        random: () => 0.5,
        sleep: async (ms) => { delays.push(ms); },
      },
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('recovered');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([50]);
    expect(llmCallMetrics.snapshot().ask).toMatchObject({ count: 1, errors: 0, attempts: 2, retries: 1 });
    expect(llmCallMetrics.snapshot().ask?.attribution).toEqual([
      expect.objectContaining({ provider: 'local', model: 'local', count: 1, attempts: 2, retries: 1 }),
    ]);
  });

  it('runs the boundary guard before every retry attempt', async () => {
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ error: { message: 'warming up' } }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    ));
    let guardCalls = 0;

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'protected prompt' }],
      beforeAttempt: () => {
        guardCalls += 1;
        if (guardCalls === 2) throw new Error('policy changed');
      },
      retry: {
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        maxTotalDelayMs: 1,
        sleep: async () => {},
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toThrow('policy changed');

    expect(guardCalls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('streams OpenAI-compatible SSE deltas and returns the final content', async () => {
    const tokens: string[] = [];
    const events: string[] = [];
    const fetchMock = jest.fn(async () => new Response(streamBody([
      'data: {"model":"local-model","choices":[{"delta":{"content":"hello "}}]}\n\n',
      'data: {"model":"local-model","choices":[{"delta":{"content":"world"}}]}\n\n',
      'data: {"model":"local-model","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: {
        onFirstToken: () => { events.push('first'); },
        onToken: (token) => {
          tokens.push(token);
          events.push(token);
        },
      },
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('hello world');
    expect(result.model).toBe('local-model');
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 2 });
    expect(llmCallMetrics.snapshot().ask).toMatchObject({
      count: 1,
      errors: 0,
      prompt_tokens: 11,
      completion_tokens: 2,
    });
    expect(tokens).toEqual(['hello ', 'world']);
    expect(events).toEqual(['first', 'hello ', 'world']);
    const body = JSON.parse((fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1].body as string) as {
      stream?: boolean;
    };
    expect(body.stream).toBe(true);
  });

  it('handles CRLF SSE delimiters split across network chunks', async () => {
    const tokens: string[] = [];
    const fetchMock = jest.fn(async () => new Response(streamBody([
      'data: {"model":"local-model","choices":[{"delta":{"content":"split"}}]}\r\n\r',
      '\n',
      'data: [DONE]\r\n\r\n',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: {
        onToken: (token) => { tokens.push(token); },
      },
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('split');
    expect(tokens).toEqual(['split']);
  });

  it('retries streaming failures before the first emitted token', async () => {
    const tokens: string[] = [];
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(streamBody([
        'data: {"choices":[{"delta":{"content":',
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(streamBody([
        'data: {"choices":[{"delta":{"content":"recovered"}}]}\n\n',
        'data: [DONE]\n\n',
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: { onToken: (token) => { tokens.push(token); } },
      retry: {
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
        maxTotalDelayMs: 1,
        sleep: async () => {},
      },
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('recovered');
    expect(tokens).toEqual(['recovered']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry streaming failures after a token has been emitted', async () => {
    const tokens: string[] = [];
    const fetchMock = jest.fn(async () => new Response(streamBody([
      'data: {"choices":[{"delta":{"content":"partial "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: { onToken: (token) => { tokens.push(token); } },
      retry: {
        maxRetries: 2,
        baseDelayMs: 0,
        maxDelayMs: 0,
        maxTotalDelayMs: 1,
        sleep: async () => {},
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'LlmClientError',
      message: expect.stringContaining('malformed streaming event'),
    });

    expect(tokens).toEqual(['partial ']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not open the provider circuit for streaming callback failures', async () => {
    const fetchMock = jest.fn(async () => new Response(streamBody([
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));

    for (let i = 0; i < 3; i += 1) {
      await expect(callChatCompletion({
        endpoint: 'http://127.0.0.1:8080',
        messages: [{ role: 'user', content: 'q' }],
        stream: {
          onToken: () => {
            throw new Error('consumer failed');
          },
        },
        retry: false,
      }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
        name: 'LlmClientError',
        transient: false,
        message: expect.stringContaining('stream callback failed'),
      });
    }

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).resolves.toMatchObject({ content: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not retry terminal auth failures', async () => {
    const delays: number[] = [];
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ error: { message: 'bad key' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } },
    ));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: {
        maxRetries: 2,
        sleep: async (ms) => { delays.push(ms); },
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'LlmClientError',
      status: 401,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
  });

  it('surfaces the final transient error after the retry budget is exhausted', async () => {
    const delays: number[] = [];
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: 'warming up' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: 'still down' } }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      ));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: {
        maxRetries: 1,
        baseDelayMs: 100,
        maxDelayMs: 1_000,
        maxTotalDelayMs: 1_000,
        random: () => 1,
        sleep: async (ms) => { delays.push(ms); },
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'LlmClientError',
      status: 503,
      message: expect.stringContaining('still down'),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([100]);
    expect(llmCallMetrics.snapshot().ask).toMatchObject({ count: 1, errors: 1 });
  });

  it('opens the provider circuit after repeated transient failures and skips retries while open', async () => {
    process.env.KB_PROVIDER_BREAKER = 'on';
    process.env.KB_PROVIDER_BREAKER_FAILURE_THRESHOLD = '3';
    process.env.KB_PROVIDER_BREAKER_COOLDOWN_MS = '30000';
    jest.resetModules();
    const {
      callChatCompletion: freshCallChatCompletion,
      llmProviderBreakerKey: freshLlmProviderBreakerKey,
    } = await import('./llm-client.js');
    const { providerBreakerRegistry: freshProviderBreakerRegistry } = await import('./provider-breaker.js');
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ error: { message: 'down' } }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    ));

    for (let i = 0; i < 3; i += 1) {
      await expect(freshCallChatCompletion({
        endpoint: 'http://127.0.0.1:8080',
        messages: [{ role: 'user', content: 'q' }],
        retry: false,
      }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
        name: 'LlmClientError',
        status: 503,
      });
    }

    await expect(freshCallChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: {
        maxRetries: 2,
        sleep: async () => {
          throw new Error('retry sleep must be skipped while circuit is open');
        },
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'ProviderCircuitOpenError',
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(freshProviderBreakerRegistry.snapshot()).toEqual([expect.objectContaining({
      key: freshLlmProviderBreakerKey('local', 'http://127.0.0.1:8080/v1/chat/completions', 'local-model'),
      state: 'open',
      consecutive_failures: 3,
    })]);
  });

  it('does not trip the provider circuit on transient validateResponse rejections (#1509)', async () => {
    process.env.KB_PROVIDER_BREAKER = 'on';
    process.env.KB_PROVIDER_BREAKER_FAILURE_THRESHOLD = '3';
    process.env.KB_PROVIDER_BREAKER_COOLDOWN_MS = '30000';
    jest.resetModules();
    const {
      callChatCompletion: freshCallChatCompletion,
      LlmClientError: FreshLlmClientError,
      llmProviderBreakerKey: freshLlmProviderBreakerKey,
    } = await import('./llm-client.js');
    const { providerBreakerRegistry: freshProviderBreakerRegistry } = await import('./provider-breaker.js');

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'local-model',
      choices: [{ message: { content: 'I cannot comply' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    for (let i = 0; i < 3; i += 1) {
      await expect(freshCallChatCompletion({
        endpoint: 'http://127.0.0.1:8080',
        messages: [{ role: 'user', content: 'preface' }],
        retry: {
          maxRetries: 1,
          baseDelayMs: 0,
          maxDelayMs: 0,
          maxTotalDelayMs: 1,
          sleep: async () => {},
        },
        validateResponse: () => {
          throw new FreshLlmClientError('rejected preface', { transient: true });
        },
      }, fetchMock as unknown as typeof fetch)).rejects.toThrow('rejected preface');
    }

    // 3 calls * (1 initial + 1 retry) = 6 HTTP 200 calls; breaker stayed closed.
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(freshProviderBreakerRegistry.snapshot()).toEqual([expect.objectContaining({
      key: freshLlmProviderBreakerKey('local', 'http://127.0.0.1:8080/v1/chat/completions', 'local-model'),
      state: 'closed',
      consecutive_failures: 0,
      opened_total: 0,
    })]);

    // A subsequent healthy ask call succeeds instead of hitting ProviderCircuitOpenError.
    await expect(freshCallChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'ask' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).resolves.toMatchObject({ content: 'I cannot comply' });
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it('still records a transport failure on retry after a validateResponse rejection (#1509)', async () => {
    process.env.KB_PROVIDER_BREAKER = 'on';
    process.env.KB_PROVIDER_BREAKER_FAILURE_THRESHOLD = '1';
    process.env.KB_PROVIDER_BREAKER_COOLDOWN_MS = '30000';
    jest.resetModules();
    const {
      callChatCompletion: freshCallChatCompletion,
      LlmClientError: FreshLlmClientError,
      llmProviderBreakerKey: freshLlmProviderBreakerKey,
    } = await import('./llm-client.js');
    const { providerBreakerRegistry: freshProviderBreakerRegistry } = await import('./provider-breaker.js');

    const sharedRejection = new FreshLlmClientError('rejected preface', { transient: true });
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: 'local-model',
        choices: [{ message: { content: 'bad' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'down' },
      }), { status: 503, headers: { 'Content-Type': 'application/json' } }));

    await expect(freshCallChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'preface' }],
      retry: {
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
        maxTotalDelayMs: 1,
        sleep: async () => {},
      },
      validateResponse: () => {
        throw sharedRejection;
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({ status: 503 });

    expect(freshProviderBreakerRegistry.snapshot()).toEqual([expect.objectContaining({
      key: freshLlmProviderBreakerKey('local', 'http://127.0.0.1:8080/v1/chat/completions', 'local-model'),
      state: 'open',
      consecutive_failures: 1,
    })]);
  });

  it('releases the half-open probe slot without closing or reopening on validateResponse rejection (#1509)', async () => {
    process.env.KB_PROVIDER_BREAKER = 'on';
    process.env.KB_PROVIDER_BREAKER_FAILURE_THRESHOLD = '1';
    process.env.KB_PROVIDER_BREAKER_COOLDOWN_MS = '1';
    jest.resetModules();
    const {
      callChatCompletion: freshCallChatCompletion,
      LlmClientError: FreshLlmClientError,
      llmProviderBreakerKey: freshLlmProviderBreakerKey,
    } = await import('./llm-client.js');
    const { providerBreakerRegistry: freshProviderBreakerRegistry } = await import('./provider-breaker.js');

    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'down' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValue(new Response(JSON.stringify({
        model: 'local-model',
        choices: [{ message: { content: 'refusal' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await expect(freshCallChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({ status: 503 });

    await new Promise((resolve) => setTimeout(resolve, 10));

    await expect(freshCallChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'preface' }],
      retry: false,
      validateResponse: () => {
        throw new FreshLlmClientError('rejected preface', { transient: true });
      },
    }, fetchMock as unknown as typeof fetch)).rejects.toThrow('rejected preface');

    expect(freshProviderBreakerRegistry.snapshot()).toEqual([expect.objectContaining({
      key: freshLlmProviderBreakerKey('local', 'http://127.0.0.1:8080/v1/chat/completions', 'local-model'),
      state: 'half-open',
      half_open_probe_in_flight: false,
      opened_total: 1,
    })]);
  });

  it('honors Retry-After for retry delay while capping total wait', async () => {
    const delays: number[] = [];
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: 'rate limited' } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } },
      ))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: 'local-model',
        choices: [{ message: { content: 'ok' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: {
        maxRetries: 1,
        baseDelayMs: 100,
        maxDelayMs: 100,
        maxTotalDelayMs: 2_500,
        random: () => 0,
        sleep: async (ms) => { delays.push(ms); },
      },
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([2_500]);
  });

  it('uses the in-process fake LLM and skips fetch when KB_LLM_FAKE is on', async () => {
    process.env.KB_LLM_FAKE = 'on';
    process.env.KB_LOG_FORMAT = 'text';
    const fetchMock = jest.fn();

    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:9',
      messages: [
        { role: 'system', content: 'Reply with exactly: ok' },
        { role: 'user', content: 'health check' },
      ],
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('ok');
    expect(result.model).toBe('kb-fake-llm');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends OpenRouter auth headers, drops chat_template_kwargs, and defaults the model when KB_LLM_PROVIDER=openrouter', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';
    process.env.KB_LLM_APP_TITLE = 'knowledge-base-mcp';
    delete process.env.KB_LLM_MODEL;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'deepseek/deepseek-v4.1-flash-1214',
      choices: [{ message: { content: 'hi' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    const init = calls[0][1];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-or-test-key');
    expect(headers['X-Title']).toBe('knowledge-base-mcp');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(body).not.toHaveProperty('chat_template_kwargs');
    expect(body.provider).toEqual({ only: ['cohere'], allow_fallbacks: false });
    expect(body.reasoning).toEqual({ enabled: false });
  });

  it('keeps the local path auth-free with chat_template_kwargs when provider is local', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toHaveProperty('chat_template_kwargs');
    expect(body).not.toHaveProperty('provider');
    expect(body).not.toHaveProperty('reasoning');
  });

  it('skips the /health GET for a remote provider during probe', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';

    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) throw new Error('health endpoint must not be called for remote');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const result = await probeLlmEndpoint('https://openrouter.ai/api/v1/chat/completions', fetchMock as unknown as typeof fetch);
    expect(result.provider).toBe('openrouter');
    expect(result.model).toBe('deepseek/deepseek-v4.1-flash-1214');
    expect(result.health_ok).toBe(true);
    expect(result.chat_ok).toBe(true);
    expect(result.detail).toContain('health check skipped');
    expect(llmCallMetrics.snapshot()).toEqual({});
    const urls = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map((c) => c[0]);
    expect(urls.some((u) => u.endsWith('/health'))).toBe(false);
  });

  it('reports a rejected remote probe after a single chat attempt', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';
    const fetchMock = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await probeLlmEndpoint(
      'https://openrouter.ai/api/v1/chat/completions',
      fetchMock as unknown as typeof fetch,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      provider: 'openrouter',
      health_ok: true,
      chat_ok: false,
    });
    expect(result.detail).toContain('chat failed: local LLM request failed: ECONNREFUSED');
  });

  it('skips the /health GET when KB_LLM_FAKE is enabled during probe (#1608)', async () => {
    process.env.KB_LLM_FAKE = 'on';
    const fetchMock = jest.fn(async () => {
      throw new Error('fetch must not be called when fake LLM is enabled');
    });

    const result = await probeLlmEndpoint('mock://kb-llm-fake/v1/chat/completions', fetchMock as unknown as typeof fetch);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.provider).toBe('fake');
    expect(result.health_ok).toBe(true);
    expect(result.chat_ok).toBe(true);
    expect(result.detail).toContain('fake provider (health check skipped)');
  });

  it('parses Retry-After as delta-seconds and HTTP-date', () => {
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('garbage')).toBeUndefined();
    const now = 1_000_000;
    const httpDate = new Date(now + 30_000).toUTCString();
    expect(parseRetryAfterMs(httpDate, now)).toBe(30_000);
  });

  it('surfaces HTTP status and Retry-After on a 429', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    const fetchMock = jest.fn(async () => new Response(
      JSON.stringify({ error: { message: 'rate limited' } }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } },
    ));

    const error = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch).then(
      () => {
        throw new Error('expected callChatCompletion to reject on a 429');
      },
      (e: unknown) => e,
    );
    // `toBeInstanceOf` verifies the real error class. The previous
    // `expect(LlmClientError).toBeDefined()` was a dead assertion — an imported
    // class is always defined — and asserting `name: 'LlmClientError'` only
    // checks a string field any plain object could carry.
    expect(error).toBeInstanceOf(LlmClientError);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 7000 });
  });

  it('probes health and chat completion with an explicit model', async () => {
    process.env.KB_LLM_PROVIDER = 'local';
    process.env.KB_LLM_FAKE = 'off';
    const healthTimeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const chatTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) {
        return new Response('{"status":"ok"}', { status: 200 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const result = await probeLlmEndpoint(
      'http://127.0.0.1:8080',
      fetchMock as unknown as typeof fetch,
      { model: 'gate-model', healthTimeoutMs: 456, chatTimeoutMs: 123 },
    );
    expect(healthTimeoutSpy).toHaveBeenCalledWith(456);
    expect(chatTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 123);
    healthTimeoutSpy.mockRestore();
    chatTimeoutSpy.mockRestore();
    expect(result.health_ok).toBe(true);
    expect(result.chat_ok).toBe(true);
    expect(result.provider).toBe('local');
    expect(result.model).toBe('gate-model');
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
    const chatRequest = calls.find(([url]) => !url.endsWith('/health'))!;
    expect(JSON.parse(chatRequest[1].body as string)).toMatchObject({ model: 'gate-model' });
    expect(llmCallMetrics.snapshot()).toEqual({});
  });

  it('does not leak env-resolved OpenRouter credentials to a non-OpenRouter endpoint (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-secret-key';
    process.env.KB_LLM_APP_TITLE = 'knowledge-base-mcp';
    process.env.KB_LLM_HTTP_REFERER = 'https://kb.example';
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    // The configured provider is OpenRouter but the resolved endpoint is the
    // local fallback — the env-derived Bearer key and attribution headers must
    // not cross to this host.
    await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers['X-Title']).toBeUndefined();
    expect(headers['HTTP-Referer']).toBeUndefined();
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toHaveProperty('chat_template_kwargs');
    expect(body).not.toHaveProperty('provider');
    expect(body).not.toHaveProperty('reasoning');
    expect(providerBreakerRegistry.snapshot()).toEqual([expect.objectContaining({
      key: llmProviderBreakerKey('local', 'http://127.0.0.1:8080/v1/chat/completions', 'deepseek/deepseek-v4.1-flash-1214'),
    })]);
    expect(llmCallMetrics.snapshot().ask?.attribution).toEqual([
      expect.objectContaining({ provider: 'local' }),
    ]);
  });

  it('omits chat_template_kwargs when targeting OpenRouter even without an API key (#1517)', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.KB_LLM_MODEL;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('chat_template_kwargs');
    expect(body.provider).toEqual({ only: ['cohere'], allow_fallbacks: false });
    expect(body.reasoning).toEqual({ enabled: false });
    expect(llmCallMetrics.snapshot().ask?.attribution).toEqual([
      expect.objectContaining({ provider: 'openrouter' }),
    ]);
  });

  it('clamps timeoutMs and probe healthTimeoutMs above 32-bit setTimeout limit (#1517)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const abortTimeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    try {
      await callChatCompletion({
        endpoint: 'http://127.0.0.1:8080',
        messages: [{ role: 'user', content: 'q' }],
        timeoutMs: 3_000_000_000,
        retry: false,
      }, fetchMock as unknown as typeof fetch);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);

      setTimeoutSpy.mockClear();
      await callChatCompletion({
        endpoint: 'http://127.0.0.1:8080',
        messages: [{ role: 'user', content: 'q' }],
        timeoutMs: 3_000_000_000,
        stream: { onToken: () => {} },
        retry: false,
      }, jest.fn(async () => new Response(streamBody([
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
        'data: [DONE]\n\n',
      ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })) as unknown as typeof fetch);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);

      await probeLlmEndpoint(
        'http://127.0.0.1:8080',
        fetchMock as unknown as typeof fetch,
        { healthTimeoutMs: 3_000_000_000, chatTimeoutMs: 3_000_000_000 },
      );
      expect(abortTimeoutSpy).toHaveBeenCalledWith(2_147_483_647);
    } finally {
      setTimeoutSpy.mockRestore();
      abortTimeoutSpy.mockRestore();
    }
  });

  it('still sends an explicitly supplied apiKey to non-OpenRouter endpoints (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'https://llm.internal.example/v1/chat/completions',
      apiKey: 'explicit-caller-key',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer explicit-caller-key');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('chat_template_kwargs');
    expect(body).not.toHaveProperty('cache_prompt');
    expect(body).not.toHaveProperty('id_slot');
  });

  it('keeps chat_template_kwargs, cache_prompt, and id_slot on loopback even with an apiKey', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
      apiKey: 'local-bearer-token',
      cachePrompt: true,
      slotId: 2,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(headers.Authorization).toBe('Bearer local-bearer-token');
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.cache_prompt).toBe(true);
    expect(body.id_slot).toBe(2);
  });

  it('drops cache_prompt and id_slot on OpenRouter and non-loopback remote endpoints', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      apiKey: 'sk-or-test',
      cachePrompt: true,
      slotId: 1,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);
    await callChatCompletion({
      endpoint: 'https://llm.remote.example/v1/chat/completions',
      cachePrompt: true,
      slotId: 1,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);
    await callChatCompletion({
      endpoint: 'http://[::ffff:127.0.0.1]:8080/v1/chat/completions',
      cachePrompt: true,
      slotId: 1,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);
    await callChatCompletion({
      endpoint: 'http://openrouter.ai/api/v1/chat/completions',
      cachePrompt: true,
      slotId: 1,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      const body = JSON.parse(call[1].body as string) as Record<string, unknown>;
      expect(body).not.toHaveProperty('chat_template_kwargs');
      expect(body).not.toHaveProperty('cache_prompt');
      expect(body).not.toHaveProperty('id_slot');
    }

    fetchMock.mockClear();
    await callChatCompletion({
      endpoint: 'http://[::1]:8080/v1/chat/completions',
      apiKey: 'local-v6-token',
      cachePrompt: true,
      slotId: 0,
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);
    const v6Body = JSON.parse(
      ((fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1]).body as string,
    ) as Record<string, unknown>;
    expect(v6Body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(v6Body.cache_prompt).toBe(true);
    expect(v6Body.id_slot).toBe(0);
  });

  it('only pins the OpenRouter provider route for the default model (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';
    process.env.KB_LLM_MODEL = 'acme/some-other-model';
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response(JSON.stringify({
      model: 'acme/some-other-model',
      choices: [{ message: { content: 'hi' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await callChatCompletion({
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      messages: [{ role: 'user', content: 'q' }],
    }, fetchMock as unknown as typeof fetch);

    const init = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0][1];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.model).toBe('acme/some-other-model');
    // The Cohere-only provider pin exists solely for the operator-guardrailed
    // default model; any other model must be routed by OpenRouter normally.
    expect(body.provider).toBeUndefined();
    expect(body.reasoning).toEqual({ enabled: false });
  });

  it('keeps the call deadline armed across the response body read (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    // Headers arrive promptly but the body never completes — the per-call
    // timeout must still fire instead of hanging forever.
    const stalledBody = {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () => new Promise<string>(() => {}),
    } as unknown as Response;
    const fetchMock = jest.fn(async () => stalledBody);

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      timeoutMs: 25,
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'LlmClientError',
      transient: true,
    });
  });

  it('rejects with LlmClientError (not a raw TypeError) when the JSON body parses to null (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const fetchMock = jest.fn(async () => new Response('null', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toBeInstanceOf(LlmClientError);
    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      message: expect.stringContaining('choices[0].message.content'),
    });
  });

  it('cancels the SSE reader once [DONE] arrives so keep-alive sockets are released (#1346)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;

    const encoder = new TextEncoder();
    const cancelSpy = jest.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        // Deliberately never closed — the server holds the socket open after
        // the sentinel, so the client must cancel the reader to release it.
      },
      cancel: cancelSpy,
    });
    const fetchMock = jest.fn(async () => new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));

    const tokens: string[] = [];
    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: { onToken: (t) => { tokens.push(t); } },
      retry: false,
    }, fetchMock as unknown as typeof fetch);

    expect(result.content).toBe('hi');
    expect(tokens).toEqual(['hi']);
    expect(cancelSpy).toHaveBeenCalled();
  });

  it('warns when an OpenRouter key is configured while the provider resolves local', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';
    delete process.env.OPENROUTER_API_KEY;
    process.env.KB_LLM_MODEL = 'qwen3:4b-instruct-2507-q4_K_M';

    const fetchMock = jest.fn(async (url: string) => {
      if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await probeLlmEndpoint('http://127.0.0.1:8080', fetchMock as unknown as typeof fetch);
    expect(result.provider).toBe('local');
    expect(result.model).toBe('qwen3:4b-instruct-2507-q4_K_M');
    expect(result.warning).toContain('KB_LLM_PROVIDER resolves to local');
  });
});

describe('callChatCompletion central outbound redaction', () => {
  const secret = 'ghp_FAKE000111222333444555666777888999';

  it('redacts messages centrally for remote endpoints and reports count-only summary', async () => {
    let sentBody = '';
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const observed: number[] = [];

    const result = await callChatCompletion(
      {
        endpoint: 'https://remote.example.com/v1/chat/completions',
        messages: [{ role: 'user', content: `token=${secret}` }],
        retry: false,
        onRedacted: (summary) => {
          observed.push(summary.total);
        },
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(sentBody).not.toContain(secret);
    expect(sentBody).toContain('[REDACTED]');
    expect(result.redactionSummary?.enabled).toBe(true);
    expect(result.redactionSummary?.total).toBeGreaterThanOrEqual(1);
    expect(observed).toEqual([result.redactionSummary?.total]);
  });

  it('honors explicit redact=false override on remote endpoints', async () => {
    let sentBody = '';
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const result = await callChatCompletion(
      {
        endpoint: 'https://remote.example.com/v1/chat/completions',
        messages: [{ role: 'user', content: `token=${secret}` }],
        redact: false,
        retry: false,
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(sentBody).toContain(secret);
    expect(result.redactionSummary).toMatchObject({ enabled: false, total: 0 });
  });

  it('runs outbound redaction and onRedacted in fake mode (#1571)', async () => {
    const prevFake = process.env.KB_LLM_FAKE;
    process.env.KB_LLM_FAKE = '1';
    let onRedactedCalled = false;
    let redactedMessage = '';
    try {
      const result = await callChatCompletion({
        endpoint: 'https://remote.example.com/v1/chat/completions',
        messages: [{ role: 'user', content: `token=${secret}` }],
        retry: false,
        onRedacted: (_summary, finalMessages) => {
          onRedactedCalled = true;
          redactedMessage = finalMessages.map((m) => m.content).join('\n');
        },
      });
      expect(onRedactedCalled).toBe(true);
      expect(redactedMessage).not.toContain(secret);
      expect(redactedMessage).toContain('[REDACTED]');
      expect(result.redactionSummary?.enabled).toBe(true);
      expect(result.redactionSummary?.total).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevFake === undefined) delete process.env.KB_LLM_FAKE;
      else process.env.KB_LLM_FAKE = prevFake;
    }
  });
});

describe('probeLlmEndpoint and SSE fixes (#1571)', () => {
  const prevProvider = process.env.KB_LLM_PROVIDER;
  const prevFake = process.env.KB_LLM_FAKE;
  const prevKey = process.env.KB_OPENROUTER_API_KEY;

  afterEach(() => {
    if (prevProvider === undefined) delete process.env.KB_LLM_PROVIDER;
    else process.env.KB_LLM_PROVIDER = prevProvider;
    if (prevFake === undefined) delete process.env.KB_LLM_FAKE;
    else process.env.KB_LLM_FAKE = prevFake;
    if (prevKey === undefined) delete process.env.KB_OPENROUTER_API_KEY;
    else process.env.KB_OPENROUTER_API_KEY = prevKey;
  });

  it('gates probe /health skip and provider label on endpoint, not KB_LLM_PROVIDER (#1571)', async () => {
    delete process.env.KB_LLM_FAKE;
    process.env.KB_LLM_PROVIDER = 'openrouter';
    process.env.KB_OPENROUTER_API_KEY = 'sk-or-test-key';
    const localSeen: string[] = [];
    const localResult = await probeLlmEndpoint('http://127.0.0.1:9999/v1/chat/completions', (async (url: string) => {
      localSeen.push(url);
      if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch);
    expect(localResult.provider).toBe('local');
    expect(localResult.health_ok).toBe(true);
    expect(localSeen).toEqual([
      'http://127.0.0.1:9999/health',
      'http://127.0.0.1:9999/v1/chat/completions',
    ]);

    process.env.KB_LLM_PROVIDER = 'local';
    delete process.env.KB_OPENROUTER_API_KEY;
    const remoteSeen: string[] = [];
    const remoteResult = await probeLlmEndpoint('https://openrouter.ai/api/v1/chat/completions', (async (url: string) => {
      remoteSeen.push(url);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch);
    expect(remoteResult.provider).toBe('openrouter');
    expect(remoteResult.health_ok).toBe(true);
    expect(remoteSeen).toEqual(['https://openrouter.ai/api/v1/chat/completions']);
  });

  it('ignores "error": null in SSE chunks (#1571)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    const fetchMock = jest.fn(async () => new Response(streamBody([
      'data: {"choices":[{"delta":{"content":"hello"}}],"error":null}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    const tokens: string[] = [];
    const result = await callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: { onToken: (t) => { tokens.push(t); } },
      retry: false,
    }, fetchMock as unknown as typeof fetch);
    expect(result.content).toBe('hello');
    expect(tokens).toEqual(['hello']);
  });

  it('aborts a stalled reader.read() without blocking on reader.cancel() (#1571)', async () => {
    delete process.env.KB_LLM_FAKE;
    delete process.env.KB_LLM_PROVIDER;
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueue or close.
      },
      cancel() {
        // Never resolves — reader.cancel must not stall teardown.
        return new Promise<void>(() => {});
      },
    });
    const fetchMock = jest.fn(async () => new Response(stalledStream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }));
    const startedAt = Date.now();
    await expect(callChatCompletion({
      endpoint: 'http://127.0.0.1:8080',
      messages: [{ role: 'user', content: 'q' }],
      stream: { onToken: () => {} },
      timeoutMs: 30,
      retry: false,
    }, fetchMock as unknown as typeof fetch)).rejects.toMatchObject({
      name: 'LlmClientError',
      transient: true,
    });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

function streamBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}
