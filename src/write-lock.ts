// RFC 013 §4.6 — short-lived write lock.
//
// Acquired around each `updateIndex()` call (in MCP, in
// ReindexTriggerWatcher, in CLI `--refresh`). Released immediately after
// the write. Default `kb search` (read-only) does NOT acquire this lock —
// concurrent reads are fine.
//
// Lifted from `src/lock.ts` in RFC 013 M0. Signature changes from
// `withWriteLock(fn)` to `withWriteLock(resource, fn)` so the lock primitive
// no longer hardcodes `FAISS_INDEX_PATH`. M0 callers pass `FAISS_INDEX_PATH`
// for now; M1+M2 will pass per-model directories (`models/<id>/`) to enable
// concurrent operations on different models.

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';
import { classifyCanonicalError, emitCanonicalLog, type CanonicalError } from './canonical-log.js';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { WriteLockContentionError } from './errors.js';
import { logger } from './logger.js';
import { writeLockMetrics, type WriteLockResourceKind } from './metrics-recording.js';

export { WriteLockContentionError } from './errors.js';

export const WRITE_LOCK_STALE_MS = 10_000;

const WRITE_LOCK_OPTS_BASE: Omit<properLockfile.LockOptions, 'lockfilePath'> = {
  // Heartbeat keeps the lock alive across long-running updateIndex calls
  // (e.g., a model-switch full re-embed that takes minutes). proper-lockfile
  // uses mtime-based stale detection; without heartbeat, a long write would
  // false-positive as stale at the 10s default and another writer could
  // acquire.
  update: 5000,
  stale: WRITE_LOCK_STALE_MS,
  // Brief retry budget for fast-path contention (MCP and CLI both want
  // the lock for ~280 ms). Slow-path (model-switch re-embed) callers will
  // exhaust this and error with a clear message — that's the documented
  // RFC 012 §4.8.3 slow-path behavior.
  retries: { retries: 5, factor: 1.5, minTimeout: 100, maxTimeout: 1000 },
};

// Callers commonly initialize a manager inside the write-lock callback that
// will immediately update it. Recovery now also uses this lock, so track
// locks held by the current async flow and make that nesting re-entrant.
const heldWriteLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export const WRITE_LOCK_OWNER_SCHEMA_VERSION = 'kb.write-lock-owner.v1';

export interface WriteLockOwnerMetadata {
  schema_version: typeof WRITE_LOCK_OWNER_SCHEMA_VERSION;
  pid: number;
  command: string;
  /** Program name only (basename of the script); safe to surface to callers. Absent in older files. */
  program?: string | null;
  cwd: string | null;
  hostname: string;
  started_at: string;
}

const SIDECAR_LOCK_OPTS_BASE: Omit<properLockfile.LockOptions, 'lockfilePath'> = {
  stale: 30_000,
  retries: { retries: 10, factor: 1.5, minTimeout: 50, maxTimeout: 500 },
};

function isLockContentionError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  const message = (err as Error)?.message ?? '';
  return (
    code === 'ELOCKED' ||
    /Lock file is already being held/i.test(message) ||
    /exceeded.*lock/i.test(message)
  );
}

/**
 * Acquire the write lock on `resource`, run `fn`, release the lock. The
 * lock is held for exactly the duration of `fn` — not longer.
 *
 * `resource` is an absolute directory path; the function does not interpret
 * it. M0 callers pass `FAISS_INDEX_PATH`. M1+M2 will pass
 * `${FAISS_INDEX_PATH}/models/<id>/` for per-model isolation.
 *
 * Throws if the lock can't be acquired within the retry budget.
 */
export interface WithWriteLockOptions {
  /**
   * Overrides the acquisition retry budget (default: ~5 retries over a few
   * seconds). RFC 022 mutation tools pass a small budget so a contended lock
   * degrades to the accepted-pending path quickly instead of blocking.
   */
  retries?: properLockfile.LockOptions['retries'];
}

async function canonicalResourceKey(resource: string): Promise<string> {
  const resolved = path.resolve(resource);
  try {
    return await fsp.realpath(resolved);
  } catch {
    return resolved;
  }
}

function canonicalResourceKeySync(resource: string): string {
  const resolved = path.resolve(resource);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export async function withWriteLock<T>(
  resource: string,
  fn: () => Promise<T>,
  options?: WithWriteLockOptions,
): Promise<T> {
  const initialKey = await canonicalResourceKey(resource);
  const currentLocks = heldWriteLocks.getStore();
  if (currentLocks?.has(initialKey)) return fn();

  // proper-lockfile requires the locked resource path to exist; mkdir-p
  // handles both first-run and subdirectory cases (M1+M2's per-model dirs).
  await fsp.mkdir(resource, { recursive: true });
  const resourceKey = await canonicalResourceKey(resource);
  if (currentLocks?.has(resourceKey)) return fn();

  const lockfilePath = path.join(resource, '.kb-write.lock');
  const ownerPath = writeLockOwnerPathFor(resource);
  const resourceKind = writeLockResourceKindFor(resource);
  const waitStart = performanceNow();
  let release: () => Promise<void>;
  try {
    release = await properLockfile.lock(resource, {
      ...WRITE_LOCK_OPTS_BASE,
      ...(options?.retries === undefined ? {} : { retries: options.retries }),
      lockfilePath,
    });
  } catch (err) {
    if (isLockContentionError(err)) {
      throw new WriteLockContentionError({
        resource,
        lockPath: lockfilePath,
        causeMessage: (err as Error).message,
      });
    }
    throw err;
  }
  const waitMs = performanceNow() - waitStart;
  await writeLockOwnerMetadata(ownerPath);
  const holdStart = performanceNow();
  const nextLocks = new Set(currentLocks ?? []);
  nextLocks.add(resourceKey);
  return heldWriteLocks.run(nextLocks, async () => {
    let holdMs = 0;
    let canonicalError: CanonicalError | undefined;
    try {
      return await fn();
    } catch (err) {
      canonicalError = classifyCanonicalError(err);
      throw err;
    } finally {
      holdMs = performanceNow() - holdStart;
      writeLockMetrics.record({ resourceKind, waitMs, holdMs });
      emitWriteLockTiming({
        resourceKind,
        waitMs,
        holdMs,
        error: canonicalError,
      });
      try {
        await fsp.rm(ownerPath, { force: true });
      } catch (err) {
        logger.warn(`Error removing write lock owner metadata: ${(err as Error).message}`);
      }
      try {
        await release();
      } catch (err) {
        logger.warn(`Error releasing write lock: ${(err as Error).message}`);
      }
    }
  });
}

/**
 * Return true when the current async execution flow holds `withWriteLock(resource)`.
 */
export function isWriteLockHeld(resource: string): boolean {
  const currentLocks = heldWriteLocks.getStore();
  return currentLocks?.has(canonicalResourceKeySync(resource)) === true;
}

/**
 * Throw if the current async execution flow does not hold `withWriteLock(resource)`.
 */
export function assertWriteLockHeld(resource: string): void {
  if (!isWriteLockHeld(resource)) {
    throw new Error(`Expected write lock to be held for ${path.resolve(resource)}`);
  }
}

/**
 * Test-only helper: the lockfile path that `withWriteLock(resource, ...)`
 * would create. Tests assert on its existence/non-existence to verify
 * acquire/release behavior.
 */
export function writeLockPathFor(resource: string): string {
  return path.join(resource, '.kb-write.lock');
}

export function writeLockOwnerPathFor(resource: string): string {
  return path.join(resource, '.kb-write.lock.owner.json');
}

export function writeLockResourceKindFor(resource: string): WriteLockResourceKind {
  const resolvedResource = path.resolve(resource);
  const resolvedFaissRoot = path.resolve(FAISS_INDEX_PATH);
  if (resolvedResource === resolvedFaissRoot) return 'active_index';
  const modelsRoot = path.join(resolvedFaissRoot, 'models');
  const relativeToModels = path.relative(modelsRoot, resolvedResource);
  if (relativeToModels !== '' && !relativeToModels.startsWith('..') && !path.isAbsolute(relativeToModels)) {
    return 'model_index';
  }
  return 'other';
}

async function writeLockOwnerMetadata(ownerPath: string): Promise<void> {
  const metadata: WriteLockOwnerMetadata = {
    schema_version: WRITE_LOCK_OWNER_SCHEMA_VERSION,
    pid: process.pid,
    command: process.argv.join(' '),
    program: path.basename(process.argv[1] ?? process.argv0 ?? '') || null,
    cwd: safeCwd(),
    hostname: os.hostname(),
    started_at: new Date().toISOString(),
  };
  try {
    await fsp.writeFile(ownerPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
  } catch (err) {
    logger.warn(`Error writing write lock owner metadata: ${(err as Error).message}`);
  }
}

function safeCwd(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

function emitWriteLockTiming(input: {
  resourceKind: WriteLockResourceKind;
  waitMs: number;
  holdMs: number;
  error?: CanonicalError;
}): void {
  emitCanonicalLog({
    process: canonicalProcessKind(),
    event: 'write_lock',
    took_ms: input.waitMs + input.holdMs,
    lock_wait_ms: input.waitMs,
    lock_hold_ms: input.holdMs,
    lock_resource_kind: input.resourceKind,
    ...(input.error === undefined ? {} : { error: input.error }),
  });
}

function canonicalProcessKind(): 'cli' | 'mcp' {
  const argv = process.argv.map((entry) => path.basename(entry));
  return argv.some((entry) => entry === 'kb' || entry === 'cli.js') ? 'cli' : 'mcp';
}

function performanceNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

/**
 * Issue #90 follow-up — cross-model serialization for per-KB hash sidecar
 * state at `<kb>/.index/`. Sidecars are SHARED across models (the on-disk
 * shape is per-KB, not per-model), but `updateIndex` historically protected
 * them with a PER-MODEL write lock. That left two concurrent windows racy:
 *   1. Two models updating different KBs simultaneously: harmless overwrite
 *      with the same hash bytes.
 *   2. One model's `purgeStaleSidecars` (init under missing store) firing
 *      while another model's `updateIndex` is mid-`Promise.all` of sidecar
 *      writes: the writer's `fsp.rename(tmp, target)` ENOENTs because the
 *      parent `.index/` dir was just rmrf'd by the purger.
 *
 * The shared lock at `${FAISS_INDEX_PATH}/.kb-sidecar.lock` serializes
 * every cross-model sidecar mutation: both the purge and the post-save
 * sidecar write batch acquire it briefly. The lock is held only across
 * filesystem syscalls (no embedding work), so cross-model contention adds
 * at most milliseconds per `updateIndex`.
 */
export async function withSidecarLock<T>(action: () => Promise<T>): Promise<T> {
  const targetPath = sidecarLockTargetPathFor();
  const lockfilePath = sidecarLockPathFor();
  let release: (() => Promise<void>) | null = null;
  try {
    // Keep target mkdir inside the fail-open try so a pre-existing read-only
    // FAISS_INDEX_PATH still degrades cleanly with a warning instead of throwing.
    await fsp.mkdir(targetPath, { recursive: true });
    // Issue #1545 — proper-lockfile keys its in-memory `locks` map by the
    // canonical `file` path rather than `options.lockfilePath`. Lock a
    // dedicated target directory so overlapping withWriteLock(FAISS_INDEX_PATH)
    // and withSidecarLock() never overwrite each other's updateTimeout entry.
    release = await properLockfile.lock(targetPath, {
      ...SIDECAR_LOCK_OPTS_BASE,
      lockfilePath,
    });
  } catch (err) {
    // Lock acquisition exhausted retries: a peer is holding it for an
    // unusually long time, or we're on a filesystem where proper-lockfile
    // can't operate. Either way, falling through is safer than aborting:
    // the worst case (rename ENOENT from a concurrent rmrf) is recoverable
    // on the next updateIndex pass, while a hard abort poisons the caller.
    logger.warn(
      `Issue #90 sidecar lock: could not acquire ${lockfilePath}, proceeding without serialization: ${(err as Error).message}`,
    );
  }
  try {
    return await action();
  } finally {
    if (release) {
      try {
        await release();
      } catch {
        // best-effort
      }
    }
  }
}

export function sidecarLockPathFor(): string {
  return path.join(FAISS_INDEX_PATH, '.kb-sidecar.lock');
}

export function sidecarLockTargetPathFor(): string {
  return path.join(FAISS_INDEX_PATH, '.kb-sidecar.lock.target');
}
