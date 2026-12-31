import { FAKE_LLM_ENDPOINT, isFakeLlmEnabled } from '../llm-fake-stub.js';
import {
  parseBooleanAllowlist,
  YES_NO_BOOL_FALSY,
  YES_NO_BOOL_TRUTHY,
} from './boolean.js';
import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

// RFC 017 — Contextual Retrieval at Ingest.
//
// Config knobs live here so the rest of the module can read them via a
// single function. The master switch (`KB_CONTEXTUAL_RETRIEVAL`) is off
// by default — every code path in `src/contextual-preface.ts`,
// `src/faiss-store-adapter.ts`, and `src/lexical-index.ts` short-circuits
// to today's behavior when this returns `false`.
//
// Everything else (truncation budget, retry budget, timeout, backoffs) is
// hard-coded per RFC §6 — we deliberately keep the operator surface at
// three vars (KB_CONTEXTUAL_RETRIEVAL, KB_CONTEXTUAL_MAX_TOKENS,
// KB_LLM_ENDPOINT).

const DEFAULT_MAX_TOKENS = 500;

export function isContextualRetrievalEnabled(): boolean {
  return parseBooleanAllowlist(process.env.KB_CONTEXTUAL_RETRIEVAL, {
    truthy: YES_NO_BOOL_TRUTHY,
    falsy: YES_NO_BOOL_FALSY,
    defaultValue: false,
  });
}

export function resolveContextualMaxTokens(): number {
  const raw = process.env.KB_CONTEXTUAL_MAX_TOKENS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_TOKENS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_TOKENS;
  return Math.min(1000, Math.max(20, Math.floor(parsed)));
}

// Preface LLM calls are issued with bounded concurrency per source file
// (RFC 017). Each chunk is an independent (document, chunk) call, so they
// parallelize cleanly; the dominant cost is network round-trips to the LLM.
// Default 3 — fits the most common paid tier of hosted providers (Ollama
// Cloud Pay-as-you-go/Pro cap at 3 concurrent requests); Max/Team users and
// local endpoints can opt up. Set to 1 to restore serial behavior.
const DEFAULT_CONTEXTUAL_CONCURRENCY = 3;

export function resolveContextualConcurrency(): number {
  const raw = process.env.KB_CONTEXTUAL_CONCURRENCY;
  if (raw === undefined || raw.trim() === '') return DEFAULT_CONTEXTUAL_CONCURRENCY;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_CONTEXTUAL_CONCURRENCY;
  return Math.min(64, Math.floor(parsed));
}

export function resolveContextualLlmEndpoint(): string | null {
  if (isFakeLlmEnabled()) return FAKE_LLM_ENDPOINT;
  const raw = process.env.KB_LLM_ENDPOINT;
  if (raw === undefined || raw.trim() === '') return null;
  return raw.trim();
}

// Hard-coded constants per RFC §6.
export const CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS = 48_000;
export const CONTEXTUAL_LLM_TIMEOUT_MS = 30_000;
export const CONTEXTUAL_RETRY_LIMIT = 2;
export const CONTEXTUAL_CONSECUTIVE_TIMEOUT_LIMIT = 5;

// Per-error retry-after deadlines (milliseconds added to now() at the
// time of failure). Treated as "earliest retryable time"; a future
// resolve() call before next_retry_after re-uses the failed entry.
export const CONTEXTUAL_RETRY_AFTER_MS = {
  llm_unreachable: 24 * 60 * 60 * 1_000,  // 24h
  llm_malformed: 60 * 60 * 1_000,         // 1h
  llm_truncated: 60 * 60 * 1_000,         // 1h — completion hit max_tokens; retry after the operator raises the budget
  llm_refusal: 72 * 60 * 60 * 1_000,      // 72h
  llm_throttled: 15 * 60 * 1_000,         // 15min — provider quota or shared breaker cooldown frees as calls drain
  truncated_doc: Number.POSITIVE_INFINITY, // never until file changes
} as const;

export type ContextualErrorCode = keyof typeof CONTEXTUAL_RETRY_AFTER_MS;
