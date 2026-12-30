// Embedding-provider health probes: backend reachability, call-error rate, circuit breaker.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { HUGGINGFACE_ENDPOINT_URL_OVERRIDDEN, OLLAMA_BASE_URL, OPENAI_BASE_URL_OVERRIDDEN } from './config/provider.js';
import { parseProviderCircuitKey, type ProviderCircuitSnapshot } from './provider-breaker.js';
import { DoctorReport } from './cli-doctor-types.js';

/**
 * Issue #210 — error-rate threshold above which the doctor surfaces a
 * WARN row for a model_id. 5% matches the issue spec; intentionally
 * coarse so transient one-off failures on a low-volume process don't
 * trip an operator's alarm.
 */
export const PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD = 0.05;

export type BackendHealthCheck = (
  provider: string,
  modelName: string,
) => Promise<{ healthy: boolean; detail: string }>;

export function formatErrorRate(errors: number, count: number): string {
  if (count === 0) return '0%';
  const pct = (errors / count) * 100;
  return `${pct.toFixed(1)}%`;
}

/**
 * Issue #747 — one-line operator summary for a non-closed provider
 * breaker: which provider/kind, its state, when it last tripped, and how
 * much cooldown remains before it admits a probe.
 */
export function formatProviderCircuitDetail(circuit: ProviderCircuitSnapshot): string {
  const { kind, provider } = parseProviderCircuitKey(circuit.key);
  const openedAt = circuit.opened_at_ms === null
    ? 'unknown'
    : new Date(circuit.opened_at_ms).toISOString();
  const cooldown = circuit.state === 'open'
    ? `, cooldown=${Math.round(circuit.retry_after_ms / 1000)}s`
    : '';
  return `${kind}/${provider} ${circuit.state} (opened ${openedAt}, ` +
    `opens=${circuit.opened_total}${cooldown})`;
}

export async function readBackendHealth(
  provider: string | null,
  modelName: string | null,
  check: BackendHealthCheck,
): Promise<DoctorReport['backend']> {
  if (provider === null || modelName === null) {
    return { provider, healthy: false, detail: 'no active model resolved' };
  }
  const result = await check(provider, modelName).catch((err): { healthy: boolean; detail: string } => ({
    healthy: false,
    detail: sanitizeUrlsInText((err as Error).message),
  }));
  return { provider, ...result };
}

export function sanitizeUrlForDisplay(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return raw
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi, '$1')
      .replace(/[?#].*$/, '');
  }
}

export function sanitizeUrlsInText(text: string): string {
  return text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (match) => {
    const trailingMatch = /[),.;\]]+$/.exec(match);
    const trailing = trailingMatch ? trailingMatch[0] : '';
    const core = trailing ? match.slice(0, -trailing.length) : match;
    return `${sanitizeUrlForDisplay(core)}${trailing}`;
  });
}

export function joinOllamaUrl(baseUrl: string, suffix: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`;
  return url.href;
}

export async function defaultBackendHealthCheck(
  provider: string,
  modelName: string,
): Promise<{ healthy: boolean; detail: string }> {
  if (provider === 'fake') {
    // Issue #204 — deterministic offline provider. No reachability check
    // possible; the doctor row is marked WARN at the call site so the
    // operator sees the "testing only" note in the status report.
    return {
      healthy: true,
      detail: `fake provider active for ${modelName} — testing only, do not deploy to production`,
    };
  }

  if (provider === 'ollama') {
    const displayBaseUrl = sanitizeUrlForDisplay(OLLAMA_BASE_URL);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch(joinOllamaUrl(OLLAMA_BASE_URL, '/api/embed'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelName,
          input: 'kb doctor backend smoke test',
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          healthy: false,
          detail: `Ollama ${displayBaseUrl} failed embedding probe for ${modelName}: ` +
            `HTTP ${res.status}${sanitizeUrlsInText(await formatOllamaResponseDetail(res))}`,
        };
      }
      return { healthy: true, detail: `Ollama ${displayBaseUrl} embedded smoke query with ${modelName}` };
    } catch (err) {
      const message = (err as Error).name === 'AbortError'
        ? 'timed out'
        : sanitizeUrlsInText((err as Error).message);
      return { healthy: false, detail: `Ollama ${displayBaseUrl} embedding probe failed: ${message}` };
    } finally {
      clearTimeout(timeout);
    }
  }

  if (provider === 'openai') {
    if (!process.env.OPENAI_API_KEY) {
      return { healthy: false, detail: 'OPENAI_API_KEY is not set' };
    }
    const endpointNote = OPENAI_BASE_URL_OVERRIDDEN
      ? 'custom endpoint configured'
      : 'default api.openai.com endpoint';
    return { healthy: true, detail: `OPENAI_API_KEY is set for ${modelName}; ${endpointNote}` };
  }

  if (provider === 'huggingface') {
    if (!process.env.HUGGINGFACE_API_KEY) {
      return { healthy: false, detail: 'HUGGINGFACE_API_KEY is not set' };
    }
    const endpointNote = HUGGINGFACE_ENDPOINT_URL_OVERRIDDEN
      ? 'custom endpoint configured'
      : 'router endpoint configured';
    return { healthy: true, detail: `HUGGINGFACE_API_KEY is set for ${modelName}; ${endpointNote}` };
  }

  return { healthy: false, detail: `unsupported provider: ${provider}` };
}

async function formatOllamaResponseDetail(res: Response): Promise<string> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return '';
  }
  const trimmed = text.trim();
  if (trimmed === '') return '';
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim() !== '') {
      return `: ${parsed.error.trim().slice(0, 300)}`;
    }
  } catch {
    // Fall through to plain text below.
  }
  return `: ${trimmed.slice(0, 300)}`;
}
