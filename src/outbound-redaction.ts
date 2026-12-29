// Issue #1348 — shared outbound secret-redaction policy for every
// chat-completion egress path (`kb ask`, the relevance-gate judge, contextual
// prefaces, and LLM query decomposition).
//
// The pre-existing resolvers only auto-enabled redaction when
// `KB_LLM_PROVIDER=openrouter`, so prompts bound for an arbitrary remote
// `--endpoint` / `KB_*_LLM_ENDPOINT` target left the machine unscrubbed. This
// module centralizes the decision: the explicit `KB_ASK_REDACT_OUTBOUND`
// tri-state still wins everywhere, and when unset the scrubber defaults ON
// whenever the resolved endpoint is remote — either because the provider
// resolved remote (OpenRouter) or because the endpoint URL itself is a
// non-loopback http(s) address.

import { isIPv4 } from 'node:net';

import { resolveLlmProvider } from './config/llm-provider.js';
import {
  combineRedactionSummaries,
  emptyRedactionSummary,
  redactSecrets,
  type RedactionSummary,
} from './redaction.js';

const REDACT_TRUTHY_VALUES = new Set(['on', 'true', '1', 'yes']);
const REDACT_FALSY_VALUES = new Set(['off', 'false', '0', 'no']);

/**
 * True when `endpoint` is an http(s) URL whose host is not loopback — i.e.
 * the payload leaves this machine. Anything else is treated as local:
 * empty/unparseable values, and non-http schemes such as the `mock://`
 * fake-LLM stub which never reaches the wire.
 */
export function isRemoteLlmEndpoint(endpoint: string | null | undefined): boolean {
  if (endpoint === undefined || endpoint === null) return false;
  const trimmed = endpoint.trim();
  if (trimmed === '') return false;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return !isLoopbackHostname(url.hostname.toLowerCase());
}

function isLoopbackHostname(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '0.0.0.0') return true;
  // 127.0.0.0/8 only as a literal IPv4: `127.example.com` is a public DNS name.
  if (isIPv4(hostname) && hostname.startsWith('127.')) return true;
  // WHATWG URL keeps the IPv6 brackets in `hostname`.
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  return bare === '::1' || bare === '0:0:0:0:0:0:0:1';
}

/**
 * Tri-state resolver shared by every outbound LLM call site.
 * `KB_ASK_REDACT_OUTBOUND` explicitly set wins for every endpoint (so a local
 * user can opt in or a remote user can opt out); when unset, redaction
 * defaults ON iff the egress is remote — `KB_LLM_PROVIDER=openrouter` or a
 * non-loopback `endpoint` URL (`--endpoint`, `KB_LLM_ENDPOINT`,
 * `KB_GATE_LLM_ENDPOINT`, `KB_DECOMPOSE_LLM_ENDPOINT` after their
 * site-specific resolution). Callers pass the endpoint they actually resolved
 * so flag-based adhoc endpoints are covered too.
 */
export function resolveLlmOutboundRedactionEnabled(
  env: NodeJS.ProcessEnv = process.env,
  endpoint: string | null | undefined = undefined,
): boolean {
  const raw = env.KB_ASK_REDACT_OUTBOUND?.trim().toLowerCase();
  if (raw !== undefined && raw !== '') {
    if (REDACT_TRUTHY_VALUES.has(raw)) return true;
    if (REDACT_FALSY_VALUES.has(raw)) return false;
  }
  return resolveLlmProvider(env).remote || isRemoteLlmEndpoint(endpoint);
}

/**
 * Env-only view of {@link resolveLlmOutboundRedactionEnabled} for display
 * surfaces (config listings) that have no per-call endpoint: redaction
 * defaults on when the provider is remote or any env-configured LLM endpoint
 * (`KB_LLM_ENDPOINT`, `KB_GATE_LLM_ENDPOINT`, `KB_DECOMPOSE_LLM_ENDPOINT`) is
 * non-loopback.
 */
export function resolveLlmOutboundRedactionDefaultFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): boolean {
  return (
    resolveLlmProvider(env as NodeJS.ProcessEnv).remote ||
    [env.KB_LLM_ENDPOINT, env.KB_GATE_LLM_ENDPOINT, env.KB_DECOMPOSE_LLM_ENDPOINT].some(
      isRemoteLlmEndpoint,
    )
  );
}

/**
 * Scrub every chat message's `content` through the shared {@link redactSecrets}
 * engine when `enabled`. When disabled the messages pass through as a shallow
 * copy, matching the existing call-site semantics.
 */
export function redactOutboundLlmMessagesWithSummary<T extends { content: string }>(
  messages: readonly T[],
  enabled: boolean,
): { messages: T[]; summary: RedactionSummary } {
  if (!enabled) {
    return { messages: messages.slice(), summary: emptyRedactionSummary(false) };
  }
  const summaries: RedactionSummary[] = [];
  const redacted = messages.map((message) => {
    const out = redactSecrets(message.content);
    summaries.push(out.summary);
    return { ...message, content: out.text };
  });
  return { messages: redacted, summary: combineRedactionSummaries(true, ...summaries) };
}

/**
 * Scrub every chat message's `content` through the shared {@link redactSecrets}
 * engine when `enabled`. When disabled the messages pass through as a shallow
 * copy, matching the existing call-site semantics.
 */
export function redactOutboundLlmMessages<T extends { content: string }>(
  messages: readonly T[],
  enabled: boolean,
): T[] {
  return redactOutboundLlmMessagesWithSummary(messages, enabled).messages;
}
