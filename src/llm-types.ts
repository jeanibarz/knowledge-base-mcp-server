import type { LlmProviderKind } from './config/llm-provider.js';
import type { LlmCallOperation } from './llm-taxonomy.js';
import type { RedactionSummary } from './redaction.js';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatCompletionStreamOptions {
  onToken: (token: string) => void | Promise<void>;
  onFirstToken?: () => void;
}

export interface ChatCompletionUsage {
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface ChatCompletionResult {
  content: string;
  model: string | null;
  raw: unknown;
  usage?: ChatCompletionUsage;
  /** `choices[0].finish_reason` when the provider reports it (non-streaming calls only). */
  finishReason?: string;
  /** Count-only summary of outbound secret redactions applied before send. */
  redactionSummary?: RedactionSummary;
}

export interface LlmRetryOptions {
  /** Additional attempts after the initial request. Defaults to KB_LLM_MAX_RETRIES or 2. */
  maxRetries?: number;
  /** Base exponential backoff delay before jitter. */
  baseDelayMs?: number;
  /** Per-retry cap before jitter. */
  maxDelayMs?: number;
  /** Cap across all retry sleeps for one chat completion call. */
  maxTotalDelayMs?: number;
  /** Injectable for deterministic tests. Defaults to Math.random. */
  random?: () => number;
  /** Injectable for deterministic tests. Defaults to setTimeout-backed sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ChatCompletionOptions {
  endpoint: string;
  model?: string;
  /** Bounded observability label; null suppresses metrics for readiness probes. */
  operation?: LlmCallOperation | null;
  messages: LlmChatMessage[];
  temperature?: number;
  /** Completion budget sent as `max_tokens`; omitted from the request when unset. */
  maxTokens?: number;
  timeoutMs?: number;
  stream?: ChatCompletionStreamOptions;
  /** Retry policy for transient provider/network failures. Set to false to disable. */
  retry?: false | LlmRetryOptions;
  /** Optional response validator; transient validation failures consume retries. */
  validateResponse?: (result: ChatCompletionResult) => void;
  /**
   * llama.cpp prompt-cache toggle (`cache_prompt`). Sent only to local
   * loopback endpoints; never forwarded to OpenRouter or remote hosts.
   */
  cachePrompt?: boolean;
  /**
   * llama.cpp pinned slot index (`id_slot`). Sent only to local loopback
   * endpoints; requires `--no-cache-idle-slots` on `llama-server`.
   */
  slotId?: number;
  /**
   * Guard invoked immediately before each provider attempt, including retries.
   * Callers that protect prompt content can throw to abort without retrying.
   */
  beforeAttempt?: () => void | Promise<void>;
  /**
   * Bearer API key for hosted providers (e.g. OpenRouter). When omitted it is
   * resolved from the environment via {@link resolveLlmProvider}. Sent as
   * `Authorization: Bearer <key>` and never logged.
   */
  apiKey?: string;
  /** OpenRouter `X-Title` attribution header (only sent when an apiKey is set). */
  appTitle?: string;
  /** OpenRouter `HTTP-Referer` attribution header (only sent when an apiKey is set). */
  httpReferer?: string;
  /**
   * Override outbound secret redaction policy. When omitted, `callChatCompletion`
   * enforces `resolveLlmOutboundRedactionEnabled(process.env, endpoint)` centrally.
   */
  redact?: boolean;
  /**
   * Optional observer invoked immediately after outbound redaction runs and
   * before the request is sent (receives count-only summary and final messages).
   */
  onRedacted?: (summary: RedactionSummary, messages: readonly LlmChatMessage[]) => void;
}

export interface LlmProbeResult {
  endpoint: string;
  health_url: string;
  health_ok: boolean;
  chat_ok: boolean;
  detail: string;
  /** Provider selected for the probe; optional for injected legacy test probes. */
  provider?: LlmProviderKind | 'fake';
  /** Configured/requested model, or the response model when no model was configured. */
  model?: string | null;
  /** Present when the environment contains a likely provider-configuration drift. */
  warning?: string;
}

export interface LlmProbeOptions {
  /** Model to use for the probe when the endpoint has a feature-specific model. */
  model?: string;
  healthTimeoutMs?: number;
  chatTimeoutMs?: number;
}
