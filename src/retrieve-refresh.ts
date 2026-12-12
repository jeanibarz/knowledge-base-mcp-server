// Issue #1228 — keeps the index refresh off the `retrieve_knowledge` request
// path. In `sync` mode (default) retrieval refreshes inline as before. In
// `async` mode the refresh runs in the background through this coordinator;
// in `off` mode it never runs on read. The trigger watcher, mutation tools,
// and `kb reindex` remain the index writers in every mode.
import { logger } from './logger.js';

export type { RetrieveRefreshMode } from './config/retrieval.js';

/** Staleness signal surfaced in `structuredContent.index_status`. */
export type RetrieveIndexState = 'fresh' | 'refreshing' | 'stale_unchecked';

export interface RetrieveIndexStatus {
  refresh_mode: 'async' | 'off';
  state: RetrieveIndexState;
  /** Present when the search ran on the last committed version, not the live writer index. */
  served_from?: 'committed_snapshot';
}

/**
 * RFC 022 `index_status` for a mutation that was accepted without waiting for
 * the embed (`indexed: false`). `refreshing`: a refresh run was already in
 * flight and one follow-up run is queued behind it. `queued`: nothing of ours
 * was running; a background run was started and is waiting for the lock holder.
 */
export interface MutationIndexStatus {
  refresh_mode: 'background';
  state: 'refreshing' | 'queued';
  hint: string;
}

export type RefreshOutcome = { ok: true } | { ok: false; error: unknown };

/**
 * Single-flight background runner keyed by model directory. By default a
 * `trigger()` while a run is in flight just joins it (no queued rerun): right
 * for reads, which tolerate staleness. A mutation passes `{ followUp: true }`:
 * it sets a bounded `pending` bit, and when the in-flight run settles exactly
 * one follow-up run starts (further follow-up triggers coalesce into it, so
 * the queue never exceeds one). The follow-up is needed because the in-flight
 * run's filesystem walk may already have passed the file the mutation wrote.
 * Failures are logged and recorded in the run's outcome (see `settled`), never
 * thrown, so there are no unhandled rejections.
 */
export class BackgroundRefreshCoordinator {
  private readonly inFlight = new Map<string, Promise<RefreshOutcome>>();
  private readonly lastOutcome = new Map<string, RefreshOutcome>();
  private readonly pending = new Map<string, () => Promise<void>>();

  isRefreshing(key: string): boolean {
    return this.inFlight.has(key);
  }

  /** True when a follow-up run is queued behind the in-flight run for `key`. */
  hasPending(key: string): boolean {
    return this.pending.has(key);
  }

  /**
   * Starts a background run for `key` unless one is already in flight. With
   * `followUp`, a run already in flight instead queues one follow-up run
   * (using this call's `run`) that starts as soon as the current one settles.
   */
  trigger(key: string, run: () => Promise<void>, options?: { followUp?: boolean }): void {
    if (this.inFlight.has(key)) {
      if (options?.followUp === true) this.pending.set(key, run);
      return;
    }
    this.start(key, run);
  }

  private start(key: string, run: () => Promise<void>): void {
    const p = (async (): Promise<RefreshOutcome> => {
      try {
        await run();
        return { ok: true };
      } catch (err) {
        logger.warn(
          `Background retrieve refresh failed for ${key}: ${(err as Error)?.message ?? String(err)}`,
        );
        return { ok: false, error: err };
      }
    })().then((outcome) => {
      this.lastOutcome.set(key, outcome);
      const next = this.pending.get(key);
      if (next !== undefined) {
        // Hand over without a gap: `isRefreshing` stays true across the swap.
        this.pending.delete(key);
        this.start(key, next);
      } else {
        this.inFlight.delete(key);
      }
      return outcome;
    });
    this.inFlight.set(key, p);
  }

  /**
   * Resolves with the outcome of the in-flight run for `key`, or, if it already
   * finished, of the most recent run. `{ ok: true }` when none ever ran.
   */
  async settled(key: string): Promise<RefreshOutcome> {
    const running = this.inFlight.get(key);
    if (running !== undefined) return running;
    return this.lastOutcome.get(key) ?? { ok: true };
  }

  /** Resolves when every in-flight run has settled. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight.values()]);
    }
  }
}
