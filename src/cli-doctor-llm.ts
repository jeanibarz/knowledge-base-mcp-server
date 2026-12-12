// Local LLM (`kb ask` / relevance gate) endpoint readiness probe.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { deriveHealthUrl, probeLlmEndpoint, type LlmProbeOptions, type LlmProbeResult } from './llm-client.js';
import { createExternalProfile, resolveProfile, type LlmProfile } from './llm-profiles.js';
import { HealthStatus, DoctorReport } from './cli-doctor-types.js';

const DEFAULT_LLM_ENDPOINT = 'http://127.0.0.1:8080/v1/chat/completions';

export const DOCTOR_LLM_HEALTH_TIMEOUT_MS = 1_000;

export const DOCTOR_LLM_CHAT_TIMEOUT_MS = 3_000;

export type LlmEndpointProbe = (
  endpoint: string,
  probeOptions?: LlmProbeOptions,
) => Promise<LlmProbeResult>;

export async function readLlmEndpointHealth(
  check: LlmEndpointProbe,
  probeChat = true,
): Promise<DoctorReport['llm_endpoint']> {
  let target: { profile: LlmProfile; source: DoctorReport['llm_endpoint']['endpoint_source'] };
  try {
    target = await resolveDoctorLlmTarget();
  } catch (err) {
    // Issue #966 — even a skipped probe surfaces a resolution failure so a
    // broken profile is not hidden; resolution itself makes no network call.
    return {
      status: 'warn',
      endpoint: null,
      health_url: null,
      endpoint_source: 'unresolved',
      profile_name: null,
      profile_mode: null,
      managed_by: null,
      unit_name: null,
      health_ok: false,
      chat_ok: false,
      detail: `LLM profile resolution failed: ${(err as Error).message}`,
      next_action: 'Run kb llm status --format=json, then fix or remove the active LLM profile.',
    };
  }

  const { profile, source } = target;

  // Issue #966 — default liveness path: resolve the endpoint for display but
  // issue no chat completion, so no chat model is loaded onto the GPU.
  if (!probeChat) {
    return {
      status: 'skipped',
      endpoint: profile.endpoint,
      health_url: safeDeriveHealthUrl(profile.endpoint),
      endpoint_source: source,
      profile_name: profile.name,
      profile_mode: profile.mode,
      managed_by: profile.mode === 'external' ? profile.managed_by ?? null : null,
      unit_name: profile.mode === 'managed' ? profile.unit_name : null,
      health_ok: false,
      chat_ok: false,
      detail:
        'LLM chat readiness probe skipped by default (it loads a chat model on '
        + 'the GPU and, on Ollama, inherits OLLAMA_KEEP_ALIVE). '
        + `profile=${profile.name}; source=${source}; endpoint=${profile.endpoint}. `
        + 'Run `kb doctor --llm` or `kb doctor --endpoints` to probe chat readiness.',
      next_action: `Run kb doctor --llm or kb llm probe --endpoint=${profile.endpoint} to check chat readiness.`,
    };
  }

  try {
    const probe = await check(profile.endpoint);
    const status: HealthStatus = probe.health_ok && probe.chat_ok ? 'ok' : 'warn';
    return {
      status,
      endpoint: probe.endpoint,
      health_url: probe.health_url,
      endpoint_source: source,
      profile_name: profile.name,
      profile_mode: profile.mode,
      managed_by: profile.mode === 'external' ? profile.managed_by ?? null : null,
      unit_name: profile.mode === 'managed' ? profile.unit_name : null,
      health_ok: probe.health_ok,
      chat_ok: probe.chat_ok,
      detail: formatLlmEndpointDetail(profile, source, probe),
      next_action: status === 'ok' ? null : llmEndpointNextAction(profile, probe),
    };
  } catch (err) {
    const endpoint = profile.endpoint;
    return {
      status: 'warn',
      endpoint,
      health_url: safeDeriveHealthUrl(endpoint),
      endpoint_source: source,
      profile_name: profile.name,
      profile_mode: profile.mode,
      managed_by: profile.mode === 'external' ? profile.managed_by ?? null : null,
      unit_name: profile.mode === 'managed' ? profile.unit_name : null,
      health_ok: false,
      chat_ok: false,
      detail: `LLM endpoint probe failed: ${(err as Error).message}`,
      next_action: `Run kb llm probe --endpoint=${endpoint} after starting or fixing the local LLM service.`,
    };
  }
}

async function resolveDoctorLlmTarget(): Promise<{
  profile: LlmProfile;
  source: DoctorReport['llm_endpoint']['endpoint_source'];
}> {
  if (process.env.KB_LLM_ENDPOINT?.trim()) {
    return {
      profile: await createExternalProfile('env', process.env.KB_LLM_ENDPOINT),
      source: 'env',
    };
  }
  const configured = await resolveProfile();
  if (configured) return { profile: configured, source: 'profile' };
  return {
    profile: await createExternalProfile(
      'local-research-agent',
      DEFAULT_LLM_ENDPOINT,
      'local-research-agent',
    ),
    source: 'default',
  };
}

export async function defaultLlmEndpointProbe(
  endpoint: string,
  probeOptions?: LlmProbeOptions,
): Promise<LlmProbeResult> {
  return probeLlmEndpoint(endpoint, fetch, {
    healthTimeoutMs: DOCTOR_LLM_HEALTH_TIMEOUT_MS,
    chatTimeoutMs: DOCTOR_LLM_CHAT_TIMEOUT_MS,
    ...probeOptions,
  });
}

export function formatLlmEndpointDetail(
  profile: LlmProfile,
  source: DoctorReport['llm_endpoint']['endpoint_source'],
  probe: LlmProbeResult,
): string {
  const owner = profile.mode === 'managed'
    ? `managed ${profile.unit_name}`
    : `external${profile.managed_by ? ` (${profile.managed_by})` : ''}`;
  const readiness = probe.chat_ok
    ? (probe.health_ok ? 'ready' : 'chat ready, health endpoint unhealthy')
    : 'not ready';
  return `${readiness}; profile=${profile.name}; source=${source}; owner=${owner}; ${probe.detail}`;
}

function llmEndpointNextAction(profile: LlmProfile, probe: LlmProbeResult): string {
  if (profile.mode === 'managed') {
    return `Run kb llm start --profile=${profile.name}, then kb llm probe --endpoint=${probe.endpoint}.`;
  }
  if (profile.mode === 'external' && profile.managed_by) {
    return `Start or fix ${profile.managed_by}, then run kb llm probe --endpoint=${probe.endpoint}.`;
  }
  return `Start or fix the external LLM service, then run kb llm probe --endpoint=${probe.endpoint}.`;
}

function safeDeriveHealthUrl(endpoint: string): string | null {
  try {
    return deriveHealthUrl(endpoint);
  } catch {
    return null;
  }
}
