import { clampTimeoutMs } from './config/provider.js';
import { callFakeChatCompletion, isFakeLlmEnabled } from './llm-fake-stub.js';
import {
  isOpenRouterEndpoint,
  OPENROUTER_DEFAULT_MODEL,
  resolveLlmProvider,
  type LlmProviderKind,
} from './config/llm-provider.js';
import { llmCallMetrics } from './metrics-recording.js';
import {
  isRemoteLlmEndpoint,
  redactOutboundLlmMessagesWithSummary,
  resolveLlmOutboundRedactionEnabled,
} from './outbound-redaction.js';
import { normalizeLlmProvider, type LlmCallOperation } from './llm-taxonomy.js';
import { providerBreakerRegistry } from './provider-breaker.js';
import type {
  ChatCompletionOptions,
  ChatCompletionResult,
  ChatCompletionStreamOptions,
  ChatCompletionUsage,
  LlmChatMessage,
  LlmProbeOptions,
  LlmProbeResult,
  LlmRetryOptions,
} from './llm-types.js';

export type {
  ChatCompletionOptions,
  ChatCompletionResult,
  ChatCompletionStreamOptions,
  ChatCompletionUsage,
  LlmChatMessage,
  LlmProbeOptions,
  LlmProbeResult,
  LlmRetryOptions,
} from './llm-types.js';

export class LlmClientError extends Error {
  /** HTTP status when the failure came from a non-ok response. */
  readonly status?: number;
  /** Server-advised backoff in ms, parsed from a `Retry-After` header. */
  readonly retryAfterMs?: number;
  /** Whether this error class is safe to retry inside the shared LLM client. */
  readonly transient?: boolean;

  constructor(message: string, opts?: { status?: number; retryAfterMs?: number; transient?: boolean }) {
    super(message);
    this.name = 'LlmClientError';
    if (opts?.status !== undefined) this.status = opts.status;
    if (opts?.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts?.transient !== undefined) this.transient = opts.transient;
  }
}

type FetchLike = typeof fetch;

interface ResolvedRetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  maxTotalDelayMs: number;
  random: () => number;
  sleep: (ms: number) => Promise<void>;
}

const DEFAULT_LLM_MAX_RETRIES = 2;
const MAX_LLM_MAX_RETRIES = 5;
const DEFAULT_LLM_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_LLM_RETRY_MAX_DELAY_MS = 2_000;
const DEFAULT_LLM_RETRY_MAX_TOTAL_DELAY_MS = 5_000;
const DEFAULT_LLM_TIMEOUT_MS = 180_000;

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or an HTTP-date) into ms.
 * Returns undefined when absent or unparseable.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (header === null || header === undefined) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - nowMs);
  return undefined;
}

export function normalizeChatEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');  // NOSONAR typescript:S8786 — trailing-slash trim
  if (trimmed === '') throw new LlmClientError('LLM endpoint is empty');
  if (trimmed.endsWith('/v1/chat/completions')) return trimmed;
  return `${trimmed}/v1/chat/completions`;
}

export function deriveHealthUrl(chatEndpoint: string): string {
  return normalizeChatEndpoint(chatEndpoint).replace(/\/v1\/chat\/completions$/, '/health');
}

export async function callChatCompletion(
  options: ChatCompletionOptions,
  fetchImpl: FetchLike = fetch,
): Promise<ChatCompletionResult> {
  const startedAt = performanceNow();
  const operation = options.operation === null ? null : options.operation ?? 'ask';
  const providerResolution = resolveLlmProvider();
  const fake = isFakeLlmEnabled();
  let providerLabel = fake ? 'fake' : normalizeLlmProvider(providerResolution.provider);
  const requestedModel = options.model ?? providerResolution.model ?? 'local-model';
  let attempts = 0;
  let result: ChatCompletionResult | undefined;
  let succeeded = false;
  try {
    if (fake) {
      const endpoint = options.endpoint.trim() === '' ? options.endpoint : normalizeChatEndpoint(options.endpoint);
      const redactEnabled =
        options.redact ?? resolveLlmOutboundRedactionEnabled(process.env, endpoint);
      const outbound = redactOutboundLlmMessagesWithSummary(options.messages, redactEnabled);
      options.onRedacted?.(outbound.summary, outbound.messages);
      await options.beforeAttempt?.();
      attempts += 1;
      result = {
        ...withParsedUsage(await callFakeChatCompletion({
          ...options,
          messages: outbound.messages,
        })),
        redactionSummary: outbound.summary,
      };
      options.validateResponse?.(result);
      succeeded = true;
      return result;
    }

    const endpoint = normalizeChatEndpoint(options.endpoint);
    // Resolve auth/model from the environment when the caller did not pass them
    // explicitly, so every call site (contextual prefaces, the gate judge, the
    // probe) picks up the OpenRouter provider switch centrally.
    const provider = providerResolution;
    // Issue #1346 — the env-resolved OpenRouter key must never leak to a
    // non-OpenRouter host (e.g. the local fallback endpoint). An explicitly
    // passed `options.apiKey` is caller intent and is always sent.
    const openrouterTarget = isOpenRouterEndpoint(endpoint);
    const effectiveProvider: LlmProviderKind = openrouterTarget ? 'openrouter' : 'local';
    providerLabel = normalizeLlmProvider(effectiveProvider);
    const apiKey = options.apiKey ?? (openrouterTarget ? provider.apiKey : undefined);
    const localLoopback = !openrouterTarget && !isRemoteLlmEndpoint(endpoint);
    // Central outbound secret redaction (issue #1522 / #1348): enforce on every
    // direct callChatCompletion egress so callers cannot accidentally bypass it.
    const redactEnabled =
      options.redact ?? resolveLlmOutboundRedactionEnabled(process.env, endpoint);
    const outbound = redactOutboundLlmMessagesWithSummary(options.messages, redactEnabled);
    options.onRedacted?.(outbound.summary, outbound.messages);
    const payload: Record<string, unknown> = {
      model: requestedModel,
      messages: outbound.messages,
      temperature: options.temperature ?? 0.2,
      stream: options.stream !== undefined,
    };
    if (options.maxTokens !== undefined) {
      payload.max_tokens = options.maxTokens;
    }
    // `chat_template_kwargs` is a llama.cpp / vLLM extension; hosted providers
    // (OpenRouter and non-loopback third-party hosts) reject or ignore unknown
    // body fields, so only send it to loopback local servers (even when that
    // local server uses a bearer API key).
    if (localLoopback) {
      payload.chat_template_kwargs = { enable_thinking: false };
      if (options.cachePrompt !== undefined) {
        payload.cache_prompt = options.cachePrompt;
      }
      if (options.slotId !== undefined) {
        payload.id_slot = options.slotId;
      }
    }
    if (openrouterTarget) {
      // Issue #1346 / #1517 — gate OpenRouter-only payload fields on the
      // resolved endpoint, not KB_LLM_PROVIDER, so they never leak to local
      // or third-party OpenAI-compatible servers. The operator's OpenRouter
      // guardrail only allows the DEFAULT model served by Cohere, so the
      // provider pin applies to that model alone; hidden reasoning tokens count
      // against max_tokens and can leave `content` null, so reasoning stays off.
      if (requestedModel === OPENROUTER_DEFAULT_MODEL) {
        payload.provider = { only: ['cohere'], allow_fallbacks: false };
      }
      payload.reasoning = { enabled: false };
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey !== undefined) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    // OpenRouter attribution headers are only meaningful to (and only safe for)
    // the OpenRouter host — they ride along with the env-resolved credential.
    if (openrouterTarget && apiKey !== undefined) {
      headers['X-Title'] = options.appTitle ?? provider.appTitle;
      const referer = options.httpReferer ?? provider.httpReferer;
      if (referer !== undefined) headers['HTTP-Referer'] = referer;
    }

    const retryPolicy = resolveRetryPolicy(options.retry);
    const breakerKey = llmProviderBreakerKey(effectiveProvider, endpoint, String(payload.model));
    // Track errors raised by the caller-supplied `validateResponse` callback so
    // HTTP 200 response rejections (e.g. contextual-preface refusals, #1509)
    // still retry without counting as provider outages in the shared breaker.
    let lastValidationError: { error: unknown } | undefined;
    const validateResponse = options.validateResponse === undefined
      ? undefined
      : (response: ChatCompletionResult): void => {
          try {
            options.validateResponse!(response);
            lastValidationError = undefined;
          } catch (err) {
            lastValidationError = { error: err };
            throw err;
          }
        };
    result = {
      ...withParsedUsage(await providerBreakerRegistry.run(
        breakerKey,
        () => callChatCompletionWithRetry({
          endpoint,
          payload,
          headers,
          timeoutMs: options.timeoutMs,
          stream: options.stream,
          retryPolicy,
          fetchImpl,
          beforeAttempt: options.beforeAttempt,
          validateResponse,
          onAttempt: () => {
            attempts += 1;
            lastValidationError = undefined;
          },
        }),
        {
          shouldRecordFailure: (err) =>
            !(lastValidationError !== undefined && err === lastValidationError.error)
            && err instanceof LlmClientError
            && isTransientLlmClientError(err),
        },
      )),
      redactionSummary: outbound.summary,
    };
    succeeded = true;
    return result;
  } finally {
    if (operation !== null) {
      llmCallMetrics.record(operation, {
        latencyMs: performanceNow() - startedAt,
        ok: succeeded,
        promptTokens: result?.usage?.promptTokens,
        completionTokens: result?.usage?.completionTokens,
        attempts,
        provider: providerLabel,
        model: result?.model ?? requestedModel,
      });
    }
  }
}

interface ChatCompletionWithRetryOptions {
  endpoint: string;
  payload: Record<string, unknown>;
  headers: Record<string, string>;
  timeoutMs?: number;
  stream?: ChatCompletionStreamOptions;
  retryPolicy: ResolvedRetryPolicy | null;
  fetchImpl: FetchLike;
  beforeAttempt?: () => void | Promise<void>;
  validateResponse?: (result: ChatCompletionResult) => void;
  onAttempt?: () => void;
}

async function callChatCompletionWithRetry(
  options: ChatCompletionWithRetryOptions,
): Promise<ChatCompletionResult> {
  let totalRetryDelayMs = 0;
  let emittedStreamToken = false;
  for (let attempt = 0; ; attempt += 1) {
    // Keep caller-owned boundary failures outside the retry catch. A policy
    // guard must be able to abort even when it uses an LlmClientError subclass.
    await options.beforeAttempt?.();
    options.onAttempt?.();
    try {
      const result = await callChatCompletionOnce(options.endpoint, options.payload, options.headers, options.timeoutMs, options.stream, () => {
        emittedStreamToken = true;
      }, options.fetchImpl);
      options.validateResponse?.(result);
      return result;
    } catch (err) {
      if (
        !(err instanceof LlmClientError) ||
        emittedStreamToken ||
        options.retryPolicy === null ||
        attempt >= options.retryPolicy.maxRetries ||
        !isTransientLlmClientError(err)
      ) {
        throw err;
      }

      const remainingDelayMs = options.retryPolicy.maxTotalDelayMs - totalRetryDelayMs;
      if (remainingDelayMs <= 0) throw err;
      const delayMs = Math.min(computeRetryDelayMs(err, attempt, options.retryPolicy), remainingDelayMs);
      totalRetryDelayMs += delayMs;
      await options.retryPolicy.sleep(delayMs);
    }
  }
}

export function llmProviderBreakerKey(provider: string, endpoint: string, model: string): string {
  return `llm:${provider}:${endpoint}:${model}`;
}

async function callChatCompletionOnce(
  endpoint: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  timeoutMs: number | undefined,
  stream: ChatCompletionStreamOptions | undefined,
  onStreamTokenEmitted: () => void,
  fetchImpl: FetchLike,
): Promise<ChatCompletionResult> {
  let response: Response;
  const controller = new AbortController();
  const effectiveTimeoutMs = clampTimeoutMs(timeoutMs, DEFAULT_LLM_TIMEOUT_MS);
  let timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  const resetStreamingIdleTimeout = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  };
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timeout);
    const msg = err instanceof Error ? err.message : String(err);
    throw new LlmClientError(`local LLM request failed: ${msg}`, { transient: true });
  }
  if (stream !== undefined) {
    resetStreamingIdleTimeout();
    try {
      return await readStreamingChatCompletion(response, stream, onStreamTokenEmitted, resetStreamingIdleTimeout, controller.signal);
    } catch (err) {
      if (err instanceof LlmClientError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new LlmClientError(`local LLM stream failed: ${msg}`, { transient: true });
    } finally {
      clearTimeout(timeout);
    }
  }

  // Issue #1346 — the deadline stays armed across the body read: clearing it
  // when headers arrive left `readResponseBody` unbounded, so a server that
  // stalls mid-body hung the call forever. `controller.signal` is threaded
  // into the read so an abort there also classifies as a transient timeout
  // instead of a non-JSON response.
  try {
    const body = await readResponseBody(response, controller.signal);

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const message = body.ok
        ? extractErrorMessage(body.data)
        : body.text ?? body.errorMessage;
      throw new LlmClientError(
        `local LLM returned HTTP ${response.status}: ${message}`,
        { status: response.status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
      );
    }

    if (!body.ok) {
      throw new LlmClientError(`local LLM returned non-JSON response: ${body.errorMessage}`, { transient: false });
    }

    const data = body.data;
    const content = extractAssistantContent(data);
    if (content === null || content.trim() === '') {
      throw new LlmClientError('local LLM response did not contain choices[0].message.content', { transient: false });
    }
    const model = isRecord(data) && typeof data.model === 'string' ? data.model : null;
    const finishReason = extractFinishReason(data);
    return {
      content: content.trim(),
      model,
      raw: data,
      ...(finishReason !== undefined ? { finishReason } : {}),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function readStreamingChatCompletion(
  response: Response,
  stream: ChatCompletionStreamOptions,
  onStreamTokenEmitted: () => void,
  onChunk: () => void,
  signal?: AbortSignal,
): Promise<ChatCompletionResult> {
  if (!response.ok) {
    const body = await readResponseBody(response, signal);
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    const message = body.ok
      ? extractErrorMessage(body.data)
      : body.text ?? body.errorMessage;
    throw new LlmClientError(
      `local LLM returned HTTP ${response.status}: ${message}`,
      { status: response.status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) },
    );
  }

  if (response.body === null) {
    throw new LlmClientError('local LLM streaming response did not contain a body', { transient: true });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state: StreamingReadState = {
    rawEvents: [],
    contentParts: [],
    model: null,
    sawFirstToken: false,
  };
  let buffer = '';
  let done = false;

  try {
    while (!done) {
      const chunk = await raceWithAbort(reader.read(), signal);
      onChunk();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = await drainSseBlocks(buffer, async (block) => {
        return handleStreamingBlock(block, state, stream, onStreamTokenEmitted);
      });
      buffer = parsed.remaining;
      done = parsed.done;
    }

    const tail = decoder.decode();
    if (tail !== '') {
      buffer += tail;
    }
    if (!done && buffer.trim() !== '') {
      await drainSseBlocks(`${buffer}\n\n`, async (block) => {
        return handleStreamingBlock(block, state, stream, onStreamTokenEmitted);
      });
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new LlmClientError('local LLM stream timed out waiting for the next chunk', { transient: true });
    }
    throw err;
  } finally {
    // Issue #1346 — exiting on `data: [DONE]` without cancelling left the
    // keep-alive socket open; release it explicitly without blocking on a
    // stalled/aborted stream.
    try {
      void reader.cancel().catch(() => {});
    } catch {
      // Best effort — an already-errored/cancelled stream rejects here.
    }
    reader.releaseLock();
  }

  const content = state.contentParts.join('').trim();
  if (content === '') {
    throw new LlmClientError('local LLM streaming response did not contain choices[0].delta.content', { transient: false });
  }
  return { content, model: state.model, raw: { stream: true, events: state.rawEvents } };
}

interface StreamingReadState {
  rawEvents: unknown[];
  contentParts: string[];
  model: string | null;
  sawFirstToken: boolean;
}

async function handleStreamingBlock(
  block: string,
  state: StreamingReadState,
  stream: ChatCompletionStreamOptions,
  onStreamTokenEmitted: () => void,
): Promise<boolean> {
  const data = sseData(block);
  if (data === null) return false;
  if (data.trim() === '[DONE]') return true;
  const parsedEvent = parseStreamingEvent(data);
  state.rawEvents.push(parsedEvent);
  const eventModel = isRecord(parsedEvent) && typeof parsedEvent.model === 'string'
    ? parsedEvent.model
    : null;
  if (eventModel !== null) state.model = eventModel;
  const delta = extractStreamingDelta(parsedEvent);
  if (delta === null || delta === '') return false;
  if (!state.sawFirstToken) {
    state.sawFirstToken = true;
    try {
      stream.onFirstToken?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LlmClientError(`local LLM stream callback failed: ${msg}`, { transient: false });
    }
  }
  onStreamTokenEmitted();
  try {
    await stream.onToken(delta);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new LlmClientError(`local LLM stream callback failed: ${msg}`, { transient: false });
  }
  state.contentParts.push(delta);
  return false;
}

async function drainSseBlocks(
  input: string,
  handle: (block: string) => Promise<boolean>,
): Promise<{ remaining: string; done: boolean }> {
  let remaining = input;
  let done = false;
  for (;;) {
    const separator = findSseBlockSeparator(remaining);
    if (separator === null) break;
    const block = remaining.slice(0, separator.index);
    remaining = remaining.slice(separator.index + separator.length);
    if (block.trim() === '') continue;
    done = await handle(block);
    if (done) break;
  }
  return { remaining, done };
}

function findSseBlockSeparator(input: string): { index: number; length: number } | null {
  const crlf = input.indexOf('\r\n\r\n');
  const lf = input.indexOf('\n\n');
  const cr = input.indexOf('\r\r');
  let best: { index: number; length: number } | null = null;
  for (const candidate of [
    crlf < 0 ? null : { index: crlf, length: 4 },
    lf < 0 ? null : { index: lf, length: 2 },
    cr < 0 ? null : { index: cr, length: 2 },
  ]) {
    if (candidate !== null && (best === null || candidate.index < best.index)) {
      best = candidate;
    }
  }
  return best;
}

function sseData(block: string): string | null {
  const lines = block.split(/\r\n|\n|\r/);
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trimStart());
  return data.length === 0 ? null : data.join('\n');
}

function parseStreamingEvent(data: string): unknown {
  try {
    const parsed = JSON.parse(data) as unknown;
    // Issue #1346 — parsed JSON may be null/array/primitive; only objects can
    // carry an `error` field.
    const err = isRecord(parsed) ? parsed.error : undefined;
    if (err !== undefined && err !== null) {
      throw new LlmClientError(`local LLM streaming response returned error: ${extractErrorMessage(parsed)}`, {
        transient: false,
      });
    }
    return parsed;
  } catch (err) {
    if (err instanceof LlmClientError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new LlmClientError(`local LLM returned malformed streaming event: ${msg}`, { transient: true });
  }
}

function extractStreamingDelta(data: unknown): string | null {
  // Issue #1346 — parsed events may be null/arrays/primitives.
  if (!isRecord(data)) return null;
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!isRecord(first)) return null;
  const delta = first.delta;
  const message = first.message;
  if (isRecord(delta) && typeof delta.content === 'string') return delta.content;
  if (isRecord(message) && typeof message.content === 'string') return message.content;
  if (typeof first.text === 'string') return first.text;
  return null;
}

async function readResponseBody(response: Response, signal?: AbortSignal): Promise<
  | { ok: true; data: unknown }
  | { ok: false; text?: string; errorMessage: string }
> {
  let raw: string;
  try {
    raw = await raceWithAbort(response.text(), signal);
  } catch (err) {
    // Issue #1346 — a mid-read abort is a transient timeout/socket drop, not a
    // malformed response; misclassifying it as "non-JSON" skipped retries and
    // produced a misleading error.
    if (signal?.aborted) {
      throw new LlmClientError('local LLM request timed out while reading the response body', { transient: true });
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, errorMessage: msg };
  }
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, text: raw, errorMessage: msg };
  }
}

/**
 * Race a promise against an AbortSignal so the awaited work is bounded even
 * when the underlying operation (e.g. `response.text()` on a mocked or
 * stalled body) does not observe the signal itself.
 */
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  // `signal.reason` is `any`-typed; callers abort with DOMException/Error.
  const reason = (): Error => signal.reason as Error;
  if (signal.aborted) return Promise.reject(reason());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(reason());
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (err: unknown) => { cleanup(); reject(err instanceof Error ? err : new Error(String(err))); },
    );
  });
}

function resolveRetryPolicy(options: ChatCompletionOptions['retry']): ResolvedRetryPolicy | null {
  if (options === false) return null;
  const maxRetries = boundedInteger(
    options?.maxRetries,
    boundedInteger(envInteger('KB_LLM_MAX_RETRIES'), DEFAULT_LLM_MAX_RETRIES, 0, MAX_LLM_MAX_RETRIES),
    0,
    MAX_LLM_MAX_RETRIES,
  );
  if (maxRetries === 0) return null;
  return {
    maxRetries,
    baseDelayMs: boundedInteger(options?.baseDelayMs, DEFAULT_LLM_RETRY_BASE_DELAY_MS, 0, 60_000),
    maxDelayMs: boundedInteger(options?.maxDelayMs, DEFAULT_LLM_RETRY_MAX_DELAY_MS, 0, 60_000),
    maxTotalDelayMs: boundedInteger(options?.maxTotalDelayMs, DEFAULT_LLM_RETRY_MAX_TOTAL_DELAY_MS, 0, 60_000),
    random: options?.random ?? Math.random,
    sleep: options?.sleep ?? sleep,
  };
}

function envInteger(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function isTransientLlmClientError(err: LlmClientError): boolean {
  if (err.transient !== undefined) return err.transient;
  if (err.status === undefined) return false;
  return err.status === 408 || err.status === 429 || err.status >= 500;
}

function computeRetryDelayMs(
  err: LlmClientError,
  retryIndex: number,
  policy: ResolvedRetryPolicy,
): number {
  if (err.retryAfterMs !== undefined) return Math.max(0, err.retryAfterMs);
  const exponentialCap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retryIndex);
  return Math.floor(exponentialCap * clampUnitInterval(policy.random()));
}

function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function probeLlmEndpoint(
  endpoint: string,
  fetchImpl: FetchLike = fetch,
  options: LlmProbeOptions = {},
): Promise<LlmProbeResult> {
  const chatEndpoint = normalizeChatEndpoint(endpoint);
  const healthUrl = deriveHealthUrl(chatEndpoint);
  const providerResolution = resolveLlmProvider();
  const fake = isFakeLlmEnabled();
  const openrouterTarget = isOpenRouterEndpoint(chatEndpoint);
  const provider: LlmProbeResult['provider'] = fake
    ? 'fake'
    : (openrouterTarget ? 'openrouter' : 'local');
  const configuredModel = options.model ?? providerResolution.model ?? null;
  const warning = fake ? undefined : providerResolution.warning;
  // Hosted providers (OpenRouter) and the fake LLM stub expose no `/health`
  // route. Skip the health probe (matching callChatCompletion) and judge
  // readiness by the chat call alone.
  const remote = fake || openrouterTarget;
  let healthOk = false;
  let healthDetail = '';
  if (remote) {
    healthOk = true;
    healthDetail = fake
      ? 'fake provider (health check skipped)'
      : 'remote provider (health check skipped)';
  } else {
    try {
      const health = await fetchImpl(healthUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(clampTimeoutMs(options.healthTimeoutMs, 3_000)),
      });
      healthOk = health.ok;
      healthDetail = `health HTTP ${health.status}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      healthDetail = `health failed: ${msg}`;
    }
  }

  try {
    const chat = await callChatCompletion({
      endpoint: chatEndpoint,
      model: options.model,
      operation: null,
      messages: [
        { role: 'system', content: 'Reply with exactly: ok' },
        { role: 'user', content: 'health check' },
      ],
      temperature: 0,
      timeoutMs: options.chatTimeoutMs ?? 15_000,
      retry: false,
    }, fetchImpl);
    return {
      endpoint: chatEndpoint,
      health_url: healthUrl,
      health_ok: healthOk,
      chat_ok: true,
      detail: remote
        ? `chat completion succeeded; ${healthDetail}`
        : (healthOk ? 'health and chat completion succeeded' : `chat completion succeeded; ${healthDetail}`),
      provider,
      model: configuredModel ?? chat.model,
      ...(warning !== undefined ? { warning } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      endpoint: chatEndpoint,
      health_url: healthUrl,
      health_ok: healthOk,
      chat_ok: false,
      detail: `${healthDetail}; chat failed: ${msg}`,
      provider,
      model: configuredModel,
      ...(warning !== undefined ? { warning } : {}),
    };
  }
}

function extractAssistantContent(data: unknown): string | null {
  // Issue #1346 — a `null`/primitive body must surface as "no content", not a
  // raw TypeError that bypasses retry classification and the circuit breaker.
  if (!isRecord(data)) return null;
  const choices = data.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!isRecord(first)) return null;
  const message = first.message;
  return isRecord(message) && typeof message.content === 'string' ? message.content : null;
}

function performanceNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function extractFinishReason(data: unknown): string | undefined {
  if (!isRecord(data) || !Array.isArray(data.choices)) return undefined;
  const first: unknown = data.choices[0];
  return isRecord(first) && typeof first.finish_reason === 'string' ? first.finish_reason : undefined;
}

function withParsedUsage(result: ChatCompletionResult): ChatCompletionResult {
  const usage = extractChatUsage(result.raw);
  return usage === undefined ? result : { ...result, usage };
}

function extractChatUsage(raw: unknown): ChatCompletionUsage | undefined {
  const candidates: unknown[] = [];
  if (isRecord(raw)) {
    if (raw.usage !== undefined) candidates.push(raw.usage);
    if (Array.isArray(raw.events)) {
      for (let index = raw.events.length - 1; index >= 0; index -= 1) {
        const event = raw.events[index];
        if (isRecord(event) && event.usage !== undefined) candidates.push(event.usage);
      }
    }
  }

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const promptTokens = parseTokenCount(candidate.prompt_tokens ?? candidate.promptTokens);
    const completionTokens = parseTokenCount(candidate.completion_tokens ?? candidate.completionTokens);
    if (promptTokens !== undefined || completionTokens !== undefined) {
      return {
        promptTokens: promptTokens ?? null,
        completionTokens: completionTokens ?? null,
      };
    }
  }
  return undefined;
}

function parseTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractErrorMessage(data: unknown): string {
  // Issue #1346 — guard non-object JSON (`null`, arrays, primitives).
  if (!isRecord(data)) return JSON.stringify(data);
  const err = data.error;
  if (typeof err === 'string') return err;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  return JSON.stringify(data);
}
