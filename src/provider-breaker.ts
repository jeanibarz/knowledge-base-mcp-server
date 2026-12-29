import {
  EXTENDED_BOOL_FALSY,
  EXTENDED_BOOL_TRUTHY,
  parseBooleanAllowlist,
} from './config/boolean.js';
import { KBError } from './errors.js';

export type ProviderCircuitState = 'closed' | 'open' | 'half-open';

export interface ProviderBreakerOptions {
  enabled?: boolean;
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

export interface ProviderBreakerRunOptions {
  shouldRecordFailure?: (err: unknown) => boolean;
}

export interface ProviderCircuitSnapshot {
  key: string;
  state: ProviderCircuitState;
  consecutive_failures: number;
  opened_at_ms: number | null;
  half_open_probe_in_flight: boolean;
  /**
   * Issue #747 — cumulative count of closed/half-open → open transitions
   * for this key over the registry's lifetime. Backs the
   * `kb_provider_circuit_open_total` counter. Monotonic; reset only by
   * `reset()`.
   */
  opened_total: number;
  /**
   * Issue #747 — cooldown remaining before an open breaker admits a
   * half-open probe, in milliseconds, evaluated against `now()` at
   * snapshot time. `0` when the breaker is closed, half-open, or its
   * cooldown has already elapsed. Backs `kb doctor`'s cooldown display.
   */
  retry_after_ms: number;
}

interface ProviderCircuitRecord {
  state: ProviderCircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  halfOpenProbeInFlight: boolean;
  openedTotal: number;
  epoch: number;
}

interface ProviderCircuitPermit {
  key: string;
  record: ProviderCircuitRecord;
  epoch: number;
  isHalfOpenProbe: boolean;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30_000;

export class ProviderCircuitOpenError extends KBError {
  readonly key: string;
  readonly retryAfterMs: number;

  constructor(key: string, retryAfterMs: number) {
    super('PROVIDER_UNAVAILABLE', `provider circuit is open for ${key}; retry after ${retryAfterMs}ms`);
    this.name = 'ProviderCircuitOpenError';
    this.key = key;
    this.retryAfterMs = retryAfterMs;
  }
}

export class ProviderBreakerRegistry {
  private readonly records = new Map<string, ProviderCircuitRecord>();
  private readonly enabled: boolean;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: ProviderBreakerOptions = {}) {
    this.enabled = options.enabled ?? parseProviderBreakerEnabled(process.env.KB_PROVIDER_BREAKER);
    this.failureThreshold = boundedInteger(
      options.failureThreshold,
      parseProviderBreakerFailureThreshold(process.env.KB_PROVIDER_BREAKER_FAILURE_THRESHOLD),
      1,
      100,
    );
    this.cooldownMs = boundedInteger(
      options.cooldownMs,
      parseProviderBreakerCooldownMs(process.env.KB_PROVIDER_BREAKER_COOLDOWN_MS),
      1,
      3_600_000,
    );
    this.now = options.now ?? Date.now;
  }

  async run<T>(
    key: string,
    action: () => Promise<T>,
    options: ProviderBreakerRunOptions = {},
  ): Promise<T> {
    const permit = this.beforeCall(key);
    if (permit === null) return action();

    try {
      const result = await action();
      this.recordSuccess(permit);
      return result;
    } catch (err) {
      if (options.shouldRecordFailure?.(err) === false) {
        // Issue #1346 — a failure the caller does not attribute to the
        // provider is neither success nor failure: it must not close a
        // half-open circuit (no healthy response was observed) nor count as
        // a provider failure. It only frees the in-flight probe slot.
        this.releaseProbe(permit);
      } else {
        this.recordFailure(permit);
      }
      throw err;
    }
  }

  snapshot(): ProviderCircuitSnapshot[] {
    const nowMs = this.now();
    return Array.from(this.records.entries())
      .map(([key, record]) => ({
        key,
        state: record.state,
        consecutive_failures: record.consecutiveFailures,
        opened_at_ms: record.openedAtMs,
        half_open_probe_in_flight: record.halfOpenProbeInFlight,
        opened_total: record.openedTotal,
        retry_after_ms:
          record.state === 'open' && record.openedAtMs !== null
            ? Math.max(0, this.cooldownMs - (nowMs - record.openedAtMs))
            : 0,
      }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  reset(): void {
    this.records.clear();
  }

  private beforeCall(key: string): ProviderCircuitPermit | null {
    if (!this.enabled) return null;
    const record = this.recordFor(key);
    if (record.state === 'closed') {
      return { key, record, epoch: record.epoch, isHalfOpenProbe: false };
    }

    const elapsedMs = record.openedAtMs === null ? 0 : this.now() - record.openedAtMs;
    const retryAfterMs = Math.max(0, this.cooldownMs - elapsedMs);
    if (record.state === 'open' && retryAfterMs > 0) {
      throw new ProviderCircuitOpenError(key, retryAfterMs);
    }

    if (record.state === 'open') {
      record.state = 'half-open';
      record.epoch += 1;
      record.halfOpenProbeInFlight = false;
    }

    if (record.halfOpenProbeInFlight) {
      throw new ProviderCircuitOpenError(key, 0);
    }
    record.halfOpenProbeInFlight = true;
    return { key, record, epoch: record.epoch, isHalfOpenProbe: true };
  }

  private isCurrentPermit(permit: ProviderCircuitPermit): boolean {
    return this.records.get(permit.key) === permit.record && permit.record.epoch === permit.epoch;
  }

  private recordSuccess(permit: ProviderCircuitPermit): void {
    if (!this.enabled || !this.isCurrentPermit(permit)) return;
    const record = permit.record;
    if (record.state !== 'closed') {
      record.epoch += 1;
    }
    record.state = 'closed';
    record.consecutiveFailures = 0;
    record.openedAtMs = null;
    record.halfOpenProbeInFlight = false;
  }

  /**
   * Issue #1346 — an outcome the caller explicitly declined to attribute to
   * the provider (e.g. a local policy boundary or an auth rejection). The
   * in-flight probe slot is released so the next call may probe again, but
   * the circuit state is untouched: only a real provider response may close
   * a half-open circuit.
   */
  private releaseProbe(permit: ProviderCircuitPermit): void {
    if (!this.enabled || !permit.isHalfOpenProbe || !this.isCurrentPermit(permit)) return;
    permit.record.halfOpenProbeInFlight = false;
  }

  private recordFailure(permit: ProviderCircuitPermit): void {
    if (!this.enabled || !this.isCurrentPermit(permit)) return;
    const record = permit.record;
    record.halfOpenProbeInFlight = false;
    record.consecutiveFailures += 1;
    // Issue #1346 — only the transition INTO open counts `opened_total` and
    // stamps `opened_at_ms`; a concurrent failure that arrives after the
    // circuit already opened must not double-count or reset the cooldown.
    if (
      record.state !== 'open'
      && (record.state === 'half-open' || record.consecutiveFailures >= this.failureThreshold)
    ) {
      record.state = 'open';
      record.epoch += 1;
      record.openedAtMs = this.now();
      record.openedTotal += 1;
    }
  }

  private recordFor(key: string): ProviderCircuitRecord {
    let record = this.records.get(key);
    if (record === undefined) {
      record = {
        state: 'closed',
        consecutiveFailures: 0,
        openedAtMs: null,
        halfOpenProbeInFlight: false,
        openedTotal: 0,
        epoch: 0,
      };
      this.records.set(key, record);
    }
    return record;
  }
}

export function parseProviderBreakerEnabled(raw: string | undefined): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: EXTENDED_BOOL_TRUTHY,
    falsy: EXTENDED_BOOL_FALSY,
    defaultValue: true,
  });
}

export function parseProviderBreakerFailureThreshold(raw: string | undefined): number {
  return boundedInteger(parseInteger(raw), DEFAULT_FAILURE_THRESHOLD, 1, 100);
}

export function parseProviderBreakerCooldownMs(raw: string | undefined): number {
  return boundedInteger(parseInteger(raw), DEFAULT_COOLDOWN_MS, 1, 3_600_000);
}

function parseInteger(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Issue #747 — decompose a breaker key into bounded `{kind, provider}`
 * labels for observability. Keys are built as `<kind>:<provider>:<endpoint>:<model>`
 * by `embeddingProviderBreakerKey` and `llmProviderBreakerKey`; only the
 * first two colon-delimited segments are label-worthy (the endpoint and
 * model carry unbounded cardinality — URLs, model ids — so they are
 * dropped). Keys that do not match the convention fall back to
 * `kind='unknown'` with the whole key as `provider`, so a malformed key
 * still produces a valid, bounded label pair rather than being silently
 * dropped.
 */
export function parseProviderCircuitKey(key: string): { kind: string; provider: string } {
  const segments = key.split(':');
  if (segments.length >= 2 && segments[0] !== '' && segments[1] !== '') {
    return { kind: segments[0], provider: segments[1] };
  }
  return { kind: 'unknown', provider: key };
}

export const providerBreakerRegistry = new ProviderBreakerRegistry();
