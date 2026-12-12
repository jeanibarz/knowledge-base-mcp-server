// RFC 022 M0 — tell the caller *who* holds a contended write lock and how
// long it has been running, instead of a bare "retry later".
//
// Everything here is best-effort and additive: any missing, stale, corrupt or
// unreadable input is skipped, and `attachWriteLockHolder` never throws, so
// the original REFRESH_LOCK_BUSY error is never masked. The files are written
// by other processes, so they are treated as untrusted: read only as bounded
// regular files, and every echoed field is validated and length-capped.
import * as fsp from 'fs/promises';
import { constants as fsConstants } from 'fs';
import * as os from 'os';
import { WriteLockContentionError, type WriteLockHolderInfo } from './errors.js';
import { logger } from './logger.js';
import { isPidAlive } from './process-liveness.js';
import {
  isRunStateActiveSync,
  REINDEX_RUN_SCHEMA_VERSION,
  runStateFilePath,
  type RunStateFile,
} from './reindex-run-state.js';
import { writeLockOwnerPathFor } from './write-lock.js';

const MAX_FILE_BYTES = 64 * 1024;
const MAX_STRING_CHARS = 128;
const MAX_KBS = 32;

/**
 * Read and parse a small JSON file without following symlinks and without
 * blocking on special files (FIFO, device). Returns undefined on any problem.
 */
async function readBoundedJson(file: string): Promise<Record<string, unknown> | undefined> {
  let handle: fsp.FileHandle | undefined;
  try {
    // O_NONBLOCK keeps open() from hanging on a FIFO; O_NOFOLLOW rejects symlinks.
    handle = await fsp.open(file, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await handle.read(buf, 0, st.size, 0);
    const value: unknown = JSON.parse(buf.subarray(0, bytesRead).toString('utf-8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Parse an ISO-ish timestamp and re-serialize it; null when unparseable. */
function normalizeTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_STRING_CHARS) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function secondsSince(iso: string | null, now: number): number | null {
  return iso === null ? null : Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
}

function boundedString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value.slice(0, MAX_STRING_CHARS) : null;
}

/** Program name only: drops any directory prefix a foreign writer may have recorded. */
function programBasename(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const base = value.split(/[\\/]/).pop() ?? '';
  return boundedString(base);
}

async function readOwner(resource: string, now: number): Promise<WriteLockHolderInfo['owner']> {
  const parsed = await readBoundedJson(writeLockOwnerPathFor(resource));
  if (parsed === undefined) return undefined;
  const pid = parsed.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  const sameHost = typeof parsed.hostname !== 'string' || parsed.hostname === os.hostname();
  const startedAt = normalizeTimestamp(parsed.started_at);
  return {
    pid,
    // Only the dedicated `program` field is trusted; `command` holds the full
    // argv (possibly with secrets) and is never parsed or surfaced.
    command: programBasename(parsed.program),
    started_at: startedAt,
    held_for_seconds: secondsSince(startedAt, now),
    pid_alive: sameHost ? isPidAlive(pid) : null,
  };
}

// Side-effect-free: unlike `checkReindexRunState`, never deletes the run-state
// file or logs a zombie cleanup from the error path.
export async function readLiveReindexRun(now: number = Date.now()): Promise<WriteLockHolderInfo['reindex']> {
  const parsed = await readBoundedJson(runStateFilePath());
  if (parsed === undefined || parsed.schema_version !== REINDEX_RUN_SCHEMA_VERSION) return undefined;
  const pid = parsed.pid;
  const startedAt = normalizeTimestamp(parsed.started_at);
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || startedAt === null) return undefined;
  if (!Array.isArray(parsed.kbs_in_scope)) return undefined;
  if (parsed.hostname !== undefined && typeof parsed.hostname !== 'string') return undefined;
  const state: Pick<RunStateFile, 'pid' | 'started_at' | 'hostname'> = {
    pid,
    started_at: startedAt,
    hostname: parsed.hostname as string | undefined,
  };
  if (!isRunStateActiveSync(state, new Date(now), os.hostname())) return undefined;
  return {
    pid,
    started_at: startedAt,
    elapsed_seconds: secondsSince(startedAt, now),
    kbs_in_scope: parsed.kbs_in_scope
      .filter((kb): kb is string => typeof kb === 'string')
      .slice(0, MAX_KBS)
      .map((kb) => kb.slice(0, MAX_STRING_CHARS)),
  };
}

export async function readWriteLockHolder(resource: string): Promise<WriteLockHolderInfo | undefined> {
  const now = Date.now();
  const holder: WriteLockHolderInfo = {};
  try {
    const owner = await readOwner(resource, now);
    if (owner !== undefined) holder.owner = owner;
  } catch (err) {
    logger.warn(`write-lock holder: could not read owner metadata: ${(err as Error).message}`);
  }
  try {
    const reindex = await readLiveReindexRun(now);
    if (reindex !== undefined) holder.reindex = reindex;
  } catch (err) {
    logger.warn(`write-lock holder: could not read reindex run-state: ${(err as Error).message}`);
  }
  return holder.owner === undefined && holder.reindex === undefined ? undefined : holder;
}

/**
 * If `error` is a write-lock contention error, attach the holder details to it
 * so `mcpErrorContent` can surface them. Returns `error` unchanged otherwise.
 * Never throws.
 */
export async function attachWriteLockHolder<E extends Error>(error: E): Promise<E> {
  if (!(error instanceof WriteLockContentionError)) return error;
  try {
    const holder = await readWriteLockHolder(error.resource);
    if (holder !== undefined) error.holder = holder;
  } catch (err) {
    logger.warn(`write-lock holder: lookup failed: ${(err as Error).message}`);
  }
  return error;
}
