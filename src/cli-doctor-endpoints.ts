// `kb doctor --endpoints` readiness probes and formatter.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as net from 'net';
import { OLLAMA_BASE_URL } from './config/provider.js';
import { probeLlmEndpoint } from './llm-client.js';
import { createExternalProfile, readActiveProfileName, readProfile, type LlmProfile } from './llm-profiles.js';
import { resolveRelevanceGateConfig } from './config/relevance-gate.js';
import { isFakeLlmEnabled } from './llm-fake-stub.js';
import { daemonUrlFromEnv, fetchDaemonHealth, joinDaemonUrl } from './daemon-client.js';
import { DEFAULT_MCP_BIND_ADDR, DEFAULT_MCP_PORT } from './transport-config.js';
import { HealthStatus, EndpointReadinessEntry } from './cli-doctor-types.js';
import { DOCTOR_LLM_CHAT_TIMEOUT_MS, DOCTOR_LLM_HEALTH_TIMEOUT_MS, formatLlmEndpointDetail } from './cli-doctor-llm.js';
import type { LlmEndpointProbe } from './cli-doctor-llm.js';
import { joinOllamaUrl, sanitizeUrlForDisplay, sanitizeUrlsInText } from './cli-doctor-provider.js';

export interface EndpointReadinessReport {
  schema_version: 'kb.doctor.endpoints.v1';
  status: HealthStatus;
  endpoints: EndpointReadinessEntry[];
}

export interface BuildEndpointReadinessReportOptions {
  fetchImpl?: typeof fetch;
  llmEndpointProbe?: LlmEndpointProbe;
}

export async function buildEndpointReadinessReport(
  options: BuildEndpointReadinessReportOptions = {},
): Promise<EndpointReadinessReport> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const llmEndpointProbe: LlmEndpointProbe = (options.llmEndpointProbe
    ?? ((endpoint, probeOptions) => probeLlmEndpoint(endpoint, fetchImpl, {
      healthTimeoutMs: DOCTOR_LLM_HEALTH_TIMEOUT_MS,
      chatTimeoutMs: DOCTOR_LLM_CHAT_TIMEOUT_MS,
      ...probeOptions,
    })));
  const entries: EndpointReadinessEntry[] = [];
  entries.push(await readMcpBindEndpointHealth());
  entries.push(await readKbDaemonEndpointHealth(fetchImpl));
  entries.push(await readOllamaEndpointHealth(fetchImpl));
  entries.push(await readConfiguredLlmEndpointHealth(llmEndpointProbe));
  entries.push(await readConfiguredGateLlmEndpointHealth(llmEndpointProbe));
  return {
    schema_version: 'kb.doctor.endpoints.v1',
    status: summarizeEndpointStatus(entries),
    endpoints: entries,
  };
}

async function readMcpBindEndpointHealth(): Promise<EndpointReadinessEntry> {
  const transport = process.env.MCP_TRANSPORT?.trim() ?? '';
  if (
    transport.length > 0 &&
    transport !== 'stdio' &&
    transport !== 'http' &&
    transport !== 'sse'
  ) {
    const bindAddr = process.env.MCP_BIND_ADDR?.trim() || DEFAULT_MCP_BIND_ADDR;
    const port = process.env.MCP_PORT?.trim() || String(DEFAULT_MCP_PORT);
    return {
      name: 'mcp_bind',
      kind: 'bind',
      status: 'error',
      configured: true,
      target: `${bindAddr}:${port}`,
      source: 'invalid',
      detail: `invalid MCP_TRANSPORT=${JSON.stringify(transport)}; expected one of stdio|sse|http`,
    };
  }
  const explicitlyConfigured = Boolean(
    transport === 'http' ||
    transport === 'sse' ||
    process.env.MCP_PORT?.trim() ||
    process.env.MCP_BIND_ADDR?.trim(),
  );
  const bindAddr = process.env.MCP_BIND_ADDR?.trim() || DEFAULT_MCP_BIND_ADDR;
  let port: number;
  try {
    port = parseEndpointPort(process.env.MCP_PORT, 'MCP_PORT', DEFAULT_MCP_PORT);
  } catch (err) {
    return {
      name: 'mcp_bind',
      kind: 'bind',
      status: 'error',
      configured: true,
      target: `${bindAddr}:${process.env.MCP_PORT ?? ''}`,
      source: 'invalid',
      detail: (err as Error).message,
    };
  }
  const target = `${bindAddr}:${port}`;
  if (!explicitlyConfigured) {
    return {
      name: 'mcp_bind',
      kind: 'bind',
      status: 'skipped',
      configured: false,
      target,
      source: 'not_configured',
      detail: 'MCP_TRANSPORT is stdio and no MCP_PORT/MCP_BIND_ADDR override is configured',
    };
  }

  try {
    await probeTcpBind(bindAddr, port);
    return {
      name: 'mcp_bind',
      kind: 'bind',
      status: 'ok',
      configured: true,
      target,
      source: process.env.MCP_PORT?.trim() || process.env.MCP_BIND_ADDR?.trim() ? 'env' : 'default',
      detail: 'bind target is available',
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const suffix = code ? `${code}: ${(err as Error).message}` : (err as Error).message;
    return {
      name: 'mcp_bind',
      kind: 'bind',
      status: 'error',
      configured: true,
      target,
      source: process.env.MCP_PORT?.trim() || process.env.MCP_BIND_ADDR?.trim() ? 'env' : 'default',
      detail: `bind target is not available: ${suffix}`,
    };
  }
}

async function readKbDaemonEndpointHealth(fetchImpl: typeof fetch): Promise<EndpointReadinessEntry> {
  if (process.env.KB_DAEMON_URL === undefined || process.env.KB_DAEMON_URL.trim() === '') {
    return {
      name: 'kb_daemon',
      kind: 'http',
      status: 'skipped',
      configured: false,
      target: null,
      source: 'not_configured',
      detail: 'KB_DAEMON_URL is not configured',
    };
  }
  let target: string;
  try {
    target = sanitizeUrlForDisplay(joinDaemonUrl(daemonUrlFromEnv(process.env), '/health').href);
  } catch (err) {
    return {
      name: 'kb_daemon',
      kind: 'http',
      status: 'error',
      configured: true,
      target: sanitizeUrlForDisplay(process.env.KB_DAEMON_URL),
      source: 'invalid',
      detail: `invalid KB_DAEMON_URL: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }
  try {
    const health = await fetchDaemonHealth({ env: process.env, fetchImpl, timeoutMs: 1500 });
    return {
      name: 'kb_daemon',
      kind: 'http',
      status: 'ok',
      configured: true,
      target,
      source: 'env',
      detail: `daemon health responded with status=${JSON.stringify(health.status)}`,
    };
  } catch (err) {
    return {
      name: 'kb_daemon',
      kind: 'http',
      status: 'error',
      configured: true,
      target,
      source: 'env',
      detail: `daemon health is not reachable: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }
}

async function readOllamaEndpointHealth(fetchImpl: typeof fetch): Promise<EndpointReadinessEntry> {
  const provider = process.env.EMBEDDING_PROVIDER?.trim() || 'huggingface';
  const configured = provider === 'ollama' || Boolean(process.env.OLLAMA_BASE_URL?.trim());
  if (!configured) {
    return {
      name: 'embedding_ollama',
      kind: 'http',
      status: 'skipped',
      configured: false,
      target: null,
      source: 'not_configured',
      detail: 'EMBEDDING_PROVIDER is not ollama and OLLAMA_BASE_URL is not configured',
    };
  }
  let probeUrl: string;
  try {
    probeUrl = joinOllamaUrl(OLLAMA_BASE_URL, '/api/tags');
  } catch (err) {
    return {
      name: 'embedding_ollama',
      kind: 'http',
      status: 'error',
      configured: true,
      target: sanitizeUrlForDisplay(OLLAMA_BASE_URL),
      source: 'invalid',
      detail: `invalid OLLAMA_BASE_URL: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }
  return probeHttpGet(
    'embedding_ollama',
    probeUrl,
    sanitizeUrlForDisplay(probeUrl),
    'env',
    fetchImpl,
    'Ollama tags endpoint',
  );
}

async function readConfiguredLlmEndpointHealth(
  check: LlmEndpointProbe,
): Promise<EndpointReadinessEntry> {
  let target: { profile: LlmProfile; source: EndpointReadinessEntry['source'] } | null = null;
  try {
    if (process.env.KB_LLM_ENDPOINT?.trim()) {
      target = {
        profile: await createExternalProfile('env', process.env.KB_LLM_ENDPOINT),
        source: 'env',
      };
    } else {
      const activeProfileName = await readActiveProfileName();
      if (activeProfileName !== null) {
        const profile = await readProfile(activeProfileName);
        if (profile === null) {
          return {
            name: 'llm_endpoint',
            kind: 'http',
            status: 'error',
            configured: true,
            target: null,
            source: 'invalid',
            detail: `active LLM profile ${JSON.stringify(activeProfileName)} is configured but profile file is missing`,
          };
        }
        target = { profile, source: 'profile' };
      }
    }
  } catch (err) {
    return {
      name: 'llm_endpoint',
      kind: 'http',
      status: 'error',
      configured: true,
      target: process.env.KB_LLM_ENDPOINT ? sanitizeUrlForDisplay(process.env.KB_LLM_ENDPOINT) : null,
      source: 'invalid',
      detail: `LLM endpoint configuration is invalid: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }

  if (target === null) {
    return {
      name: 'llm_endpoint',
      kind: 'http',
      status: 'skipped',
      configured: false,
      target: null,
      source: 'not_configured',
      detail: 'KB_LLM_ENDPOINT is not configured and no active LLM profile is set',
    };
  }

  try {
    const probe = await check(target.profile.endpoint);
    const status: HealthStatus = probe.health_ok && probe.chat_ok ? 'ok' : 'error';
    return {
      name: 'llm_endpoint',
      kind: 'http',
      status,
      configured: true,
      target: sanitizeUrlForDisplay(probe.endpoint),
      source: target.source,
      detail: sanitizeUrlsInText(
        formatLlmEndpointDetail(target.profile, target.source === 'profile' ? 'profile' : 'env', probe),
      ),
    };
  } catch (err) {
    return {
      name: 'llm_endpoint',
      kind: 'http',
      status: 'error',
      configured: true,
      target: sanitizeUrlForDisplay(target.profile.endpoint),
      source: target.source,
      detail: `LLM endpoint probe failed: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }
}

export async function readConfiguredGateLlmEndpointHealth(
  check: LlmEndpointProbe,
  probeChat = true,
): Promise<EndpointReadinessEntry> {
  const gateConfig = resolveRelevanceGateConfig();
  const gateEnabled = gateConfig.enabled;
  const fakeLlmEnabled = isFakeLlmEnabled();
  const endpoint = gateConfig.judgeEndpoint?.trim();
  const endpointEnvVar = process.env.KB_GATE_LLM_ENDPOINT?.trim() ? 'KB_GATE_LLM_ENDPOINT' : 'KB_LLM_ENDPOINT';
  if (!gateEnabled || !endpoint || fakeLlmEnabled) {
    return {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: 'skipped',
      configured: false,
      target: null,
      source: 'not_configured',
      detail: fakeLlmEnabled
        ? 'KB_LLM_FAKE is enabled; the gate uses the in-process fake judge'
        : !gateEnabled
          ? 'KB_RELEVANCE_GATE is not enabled'
          : 'KB_GATE_LLM_ENDPOINT (and KB_LLM_ENDPOINT fallback) is not configured',
    };
  }

  let profile: LlmProfile;
  try {
    profile = await createExternalProfile('gate', endpoint);
  } catch (err) {
    return {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: 'error',
      configured: true,
      target: sanitizeUrlForDisplay(endpoint),
      source: 'invalid',
      detail: `${endpointEnvVar} configuration is invalid: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }

  // Issue #966 — the gate probe also issues a chat completion; skip it on the
  // default liveness path so no chat model is loaded onto the GPU. This runs
  // AFTER config validation above so a malformed gate endpoint is still
  // surfaced (mirroring the main llm_endpoint path), not masked as skipped.
  if (!probeChat) {
    return {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: 'skipped',
      configured: true,
      target: sanitizeUrlForDisplay(profile.endpoint),
      source: 'env',
      detail:
        'gate LLM chat readiness probe skipped by default (it loads a chat '
        + 'model on the GPU and, on Ollama, inherits OLLAMA_KEEP_ALIVE). '
        + 'Run `kb doctor --llm` or `kb doctor --endpoints` to probe it.',
    };
  }

  try {
    const probe = await check(profile.endpoint, {
      model: gateConfig.judgeModel,
      chatTimeoutMs: gateConfig.judgeTimeoutMs,
    });
    return {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: probe.health_ok && probe.chat_ok ? 'ok' : 'error',
      configured: true,
      target: sanitizeUrlForDisplay(probe.endpoint),
      source: 'env',
      detail: sanitizeUrlsInText(formatLlmEndpointDetail(profile, 'env', probe)),
    };
  } catch (err) {
    return {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: 'error',
      configured: true,
      target: sanitizeUrlForDisplay(profile.endpoint),
      source: 'env',
      detail: `Gate LLM endpoint probe failed: ${sanitizeUrlsInText((err as Error).message)}`,
    };
  }
}

function parseEndpointPort(raw: string | undefined, envVar: string, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid ${envVar}=${JSON.stringify(raw)}; expected integer in [1, 65535]`);
  }
  return port;
}

function probeTcpBind(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      if (err) reject(err);
      else resolve();
    };
    server.once('error', finish);
    server.listen({ host, port }, () => {
      server.close((err) => finish(err ?? undefined));
    });
  });
}

async function probeHttpGet(
  name: EndpointReadinessEntry['name'],
  probeUrl: string,
  displayTarget: string,
  source: EndpointReadinessEntry['source'],
  fetchImpl: typeof fetch,
  label: string,
): Promise<EndpointReadinessEntry> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetchImpl(probeUrl, { method: 'GET', signal: controller.signal });
    return {
      name,
      kind: 'http',
      status: response.ok ? 'ok' : 'error',
      configured: true,
      target: displayTarget,
      source,
      detail: response.ok
        ? `${label} responded with HTTP ${response.status}`
        : `${label} returned HTTP ${response.status}`,
    };
  } catch (err) {
    const message = (err as Error).name === 'AbortError'
      ? 'timed out'
      : sanitizeUrlsInText((err as Error).message);
    return {
      name,
      kind: 'http',
      status: 'error',
      configured: true,
      target: displayTarget,
      source,
      detail: `${label} is not reachable: ${message}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function summarizeEndpointStatus(entries: EndpointReadinessEntry[]): HealthStatus {
  if (entries.some((entry) => entry.status === 'error')) return 'error';
  if (entries.some((entry) => entry.status === 'warn')) return 'warn';
  return 'ok';
}

export function formatEndpointReadinessMarkdown(report: EndpointReadinessReport): string {
  const lines: string[] = [];
  lines.push(`Status: ${report.status.toUpperCase()}`);
  lines.push('');
  lines.push('Endpoint readiness:');
  for (const entry of report.endpoints) {
    const target = entry.target ?? '<not configured>';
    const configured = entry.configured ? 'configured' : 'not configured';
    lines.push(
      `  ${entry.status.toUpperCase().padEnd(7)} ${entry.name}: ${target} ` +
      `(${entry.kind}, ${entry.source}, ${configured}) - ${entry.detail}`,
    );
  }
  return lines.join('\n') + '\n';
}
