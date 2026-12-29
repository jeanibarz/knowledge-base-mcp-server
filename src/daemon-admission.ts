// src/daemon-admission.ts
//
// Issue #648 — admission control for the `kb serve` daemon.
//
// The daemon (`startDaemonServer` in cli-serve.ts) amortizes index/model
// load across bursty, concurrent agent CLI calls (RFC 015 / #615). Each
// in-flight read can drive an embedding call, a FAISS scan, and a
// cross-encoder rerank; without a bound, a burst of parallel reads
// oversubscribes CPU/memory and lets the request backlog grow without
// limit.
//
// This gate caps how many requests run at once
// (KB_DAEMON_MAX_CONCURRENCY), queues a bounded backlog
// (KB_DAEMON_QUEUE_MAX), and rejects the rest so callers get a fast
// `429 Too Many Requests` + `Retry-After` instead of unbounded latency. It
// mirrors the worker-pool admission shape of `bounded-concurrency.ts`
// (mapBounded) but for inbound requests, where the work-list is open-ended
// rather than a fixed array.

import { MAX_SETTIMEOUT_MS } from './config/provider.js';

export const DAEMON_MAX_CONCURRENCY_ENV = 'KB_DAEMON_MAX_CONCURRENCY';
export const DAEMON_QUEUE_MAX_ENV = 'KB_DAEMON_QUEUE_MAX';

/**
 * Bounded wait (issue #735) for in-flight requests to finish when `kb serve`
 * receives SIGINT/SIGTERM before the daemon force-exits. See
 * `resolveDaemonDrainTimeoutMs`.
 */
export const DAEMON_DRAIN_TIMEOUT_ENV = 'KB_DAEMON_DRAIN_TIMEOUT_MS';

/**
 * Default drain budget on shutdown. A few seconds is generous enough for an
 * ordinary warm search/list/stats to finish while still bounding how long a
 * stuck request can delay exit.
 */
export const DEFAULT_DAEMON_DRAIN_TIMEOUT_MS = 5000;

/** Grace beyond the drain budget for `server.close()` before force-exit. */
export const DRAIN_FORCE_EXIT_GRACE_MS = 1000;

/**
 * Upper bound accepted for `KB_DAEMON_DRAIN_TIMEOUT_MS` (issue #1368).
 * Node's `setTimeout` stores the delay in a signed 32-bit integer (`2^31 - 1`),
 * so any delay above `2_147_483_647` overflows and fires after 1ms instead.
 * `runServe` schedules its force-exit backstop at
 * `drainTimeoutMs + DRAIN_FORCE_EXIT_GRACE_MS`, so the ceiling reserves room
 * for that grace window. Shared by `resolveDaemonDrainTimeoutMs` and
 * `CONFIG_SCHEMA` so `kb config validate` reports an out-of-range value as an
 * error and the daemon falls back to `DEFAULT_DAEMON_DRAIN_TIMEOUT_MS`.
 */
export const MAX_DAEMON_DRAIN_TIMEOUT_MS = MAX_SETTIMEOUT_MS - DRAIN_FORCE_EXIT_GRACE_MS;

/**
 * Default concurrent-request cap. Matches DEFAULT_FS_CONCURRENCY (8) so the
 * daemon's inbound admission and its internal fan-out share one mental
 * model; tune with KB_DAEMON_MAX_CONCURRENCY on smaller boxes.
 */
export const DEFAULT_DAEMON_MAX_CONCURRENCY = 8;

/**
 * Upper bound accepted for KB_DAEMON_MAX_CONCURRENCY. A value beyond this is
 * a configuration mistake rather than a tuning choice. Both the runtime
 * (`resolveDaemonAdmissionConfig`) and the config schema (`CONFIG_SCHEMA`)
 * share this constant so they agree: `kb config validate` reports an
 * out-of-range value as an error, and the daemon falls back to the default
 * rather than honoring it.
 */
export const MAX_DAEMON_CONCURRENCY = 1024;

/**
 * Default bounded backlog beyond the concurrency cap. Generous enough to
 * absorb an agent firing a parallel batch of `kb search` calls while still
 * shedding load once the daemon is genuinely saturated.
 */
export const DEFAULT_DAEMON_QUEUE_MAX = 128;

/**
 * Upper bound accepted for KB_DAEMON_QUEUE_MAX. A backlog beyond this would
 * trade memory for latency without shedding load, so treat it as a mistake.
 * Shared by `resolveDaemonAdmissionConfig` and `CONFIG_SCHEMA` so validation
 * and admission agree: validate errors on an out-of-range value and the
 * daemon falls back to the default.
 */
export const MAX_DAEMON_QUEUE_MAX = 65536;

/** Advisory `Retry-After` (seconds) returned with a rejection. */
export const DAEMON_RETRY_AFTER_SECONDS = 1;

export interface DaemonAdmissionConfig {
  maxConcurrency: number;
  queueMax: number;
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max?: number,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < min ||
    (max !== undefined && parsed > max)
  ) {
    return fallback;
  }
  return parsed;
}

export function resolveDaemonAdmissionConfig(
  env: NodeJS.ProcessEnv = process.env,
): DaemonAdmissionConfig {
  return {
    maxConcurrency: parseBoundedInt(
      env[DAEMON_MAX_CONCURRENCY_ENV],
      DEFAULT_DAEMON_MAX_CONCURRENCY,
      1,
      MAX_DAEMON_CONCURRENCY,
    ),
    // queueMax of 0 is valid — it makes the daemon reject immediately once
    // the concurrency slots are full (immediate-429 mode).
    queueMax: parseBoundedInt(
      env[DAEMON_QUEUE_MAX_ENV],
      DEFAULT_DAEMON_QUEUE_MAX,
      0,
      MAX_DAEMON_QUEUE_MAX,
    ),
  };
}

/**
 * Resolve the graceful-drain budget (issue #735) from
 * `KB_DAEMON_DRAIN_TIMEOUT_MS`. A value of 0 means "do not wait" — stop the
 * server immediately after refusing new requests. Malformed, negative, or
 * out-of-range values (> `MAX_DAEMON_DRAIN_TIMEOUT_MS`) fall back to the
 * default.
 */
export function resolveDaemonDrainTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return parseBoundedInt(
    env[DAEMON_DRAIN_TIMEOUT_ENV],
    DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    0,
    MAX_DAEMON_DRAIN_TIMEOUT_MS,
  );
}

/**
 * Bounded admission gate for inbound daemon requests.
 *
 * `running` counts the slots currently held (≤ maxConcurrency); `waiters`
 * is the bounded queue. A freed slot is handed directly to the next waiter
 * — `running` is not decremented and re-incremented across the handoff — so
 * the concurrency cap can never be transiently exceeded by an interleaving
 * `run()` call racing a queued waiter for the slot.
 */
export class DaemonAdmissionGate {
  private readonly maxConcurrency: number;
  private readonly queueMax: number;
  private running = 0;
  private readonly waiters: Array<() => void> = [];
  private rejectedTotalCount = 0;
  private closed = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(config: DaemonAdmissionConfig) {
    this.maxConcurrency = Math.max(1, Math.floor(config.maxConcurrency));
    this.queueMax = Math.max(0, Math.floor(config.queueMax));
  }

  /** Admitted-but-incomplete requests (running + queued). */
  get inFlight(): number {
    return this.running + this.waiters.length;
  }

  /** Total requests rejected because both the cap and the queue were full. */
  get rejectedTotal(): number {
    return this.rejectedTotalCount;
  }

  /**
   * Whether the gate has been closed for graceful shutdown (issue #735).
   * Once closed the daemon refuses NEW requests (503) while letting the
   * already-admitted, in-flight requests run to completion.
   */
  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Stop admitting new work. Idempotent. Callers should first flip this and
   * then await `whenIdle()` to drain the in-flight requests before stopping
   * the server.
   */
  close(): void {
    this.closed = true;
  }

  /**
   * Resolve once there is no in-flight work (running + queued == 0). Resolves
   * immediately when already idle. Multiple concurrent callers are supported.
   */
  whenIdle(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /**
   * Run `job` under the admission bound. Returns the job's settle promise
   * when admitted (immediately or after queueing), or `null` when both the
   * concurrency slots and the queue are full — the caller should then reply
   * `429` + `Retry-After`. Rejection is decided synchronously, so the
   * counter and the returned value never disagree.
   */
  run<T>(job: () => Promise<T>): Promise<T> | null {
    if (this.running >= this.maxConcurrency && this.waiters.length >= this.queueMax) {
      this.rejectedTotalCount += 1;
      return null;
    }
    return this.execute(job);
  }

  private async execute<T>(job: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await job();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.running < this.maxConcurrency) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      // Hand the just-freed slot straight to the next waiter: `running`
      // stays put (one job left, one starts), so the cap holds.
      next();
      return;
    }
    this.running -= 1;
    if (this.inFlight === 0 && this.idleWaiters.length > 0) {
      // Last in-flight request drained — wake the shutdown waiters (#735).
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }
}
