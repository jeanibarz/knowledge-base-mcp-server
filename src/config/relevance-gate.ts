import { FAKE_LLM_ENDPOINT, isFakeLlmEnabled } from '../llm-fake-stub.js';
import {
  parseBooleanAllowlist,
  YES_NO_BOOL_FALSY,
  YES_NO_BOOL_TRUTHY,
} from './boolean.js';
import { MAX_SETTIMEOUT_MS } from './provider.js';
import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

export interface RelevanceGateConfig {
  enabled: boolean;
  emptyVerdictEnabled: boolean;
  scoreFloor: number;
  judgeInputLimit: number;
  judgeTimeoutMs: number;
  judgeEndpoint?: string;
  judgeModel?: string;
  minTaskContextTokens: number;
}

// Node's setTimeout uses a signed 32-bit integer; delays above 2^31-1 overflow to 1ms (#889).
export const MAX_GATE_LLM_TIMEOUT_MS = MAX_SETTIMEOUT_MS;

export function resolveRelevanceGateConfig(
  env: NodeJS.ProcessEnv = process.env,
): RelevanceGateConfig {
  const fakeLlm = isFakeLlmEnabled(env);
  return {
    enabled: parseOnOff(env.KB_RELEVANCE_GATE, false),
    // RFC 018 M0 (#369) observed a high false-empty rate. Keep the terminal
    // empty verdict opt-in until M1 re-measures it on a human-labeled set.
    emptyVerdictEnabled: parseOnOff(env.KB_GATE_EMPTY_VERDICT, false),
    scoreFloor: parseFinite(env.KB_GATE_SCORE_FLOOR, 0.95),
    judgeInputLimit: parsePositiveInt(env.KB_GATE_JUDGE_INPUT, 10),
    judgeTimeoutMs: Math.min(
      parsePositiveInt(env.KB_GATE_LLM_TIMEOUT_MS, 8000),
      MAX_GATE_LLM_TIMEOUT_MS,
    ),
    judgeEndpoint: fakeLlm ? FAKE_LLM_ENDPOINT : firstNonEmpty(env.KB_GATE_LLM_ENDPOINT, env.KB_LLM_ENDPOINT),
    judgeModel: firstNonEmpty(env.KB_GATE_LLM_MODEL, env.KB_LLM_MODEL),
    minTaskContextTokens: parsePositiveInt(env.KB_GATE_MIN_TASK_TOKENS, 8),
  };
}

function parseOnOff(raw: string | undefined, fallback: boolean): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: YES_NO_BOOL_TRUTHY,
    falsy: YES_NO_BOOL_FALSY,
    defaultValue: fallback,
  });
}

function parseFinite(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}
