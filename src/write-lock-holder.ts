// RFC 022 M0 — tell the caller *who* holds a contended write lock and how
// long it has been running, instead of a bare "retry later".
//
// Everything here is best-effort and additive: any missing, stale, corrupt or
// unreadable input is skipped, and `attachWriteLockHolder` never throws, so
// the original REFRESH_LOCK_BUSY error is never masked.
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { WriteLockContentionError, type WriteLockHolderInfo } from './errors.js';
import { logger } from './logger.js';
import { isPidAlive } from './process-liveness.js';
import { checkReindexRunState } from './reindex-runner.js';
import { writeLockOwnerPathFor } from './write-lock.js';

const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node']);

/**
 * The owner file records `process.argv.join(' ')`, which can contain API keys
 * or other secrets passed as flags. Reduce it to the program name only.
 */
export function programNameFromArgv(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  const tokens = command.split(/\s+/).filter((t) => t !== '');
  if (tokens.length === 0) return null;
  const nameOf = (token: string): string => path.basename(token);
  const first = nameOf(tokens[0]);
  const name = INTERPRETERS.has(first.replace(/\.exe$/i, '')) && tokens.length > 1 && !tokens[1].startsWith('-')
    ? nameOf(tokens[1])
    : first;
  // A token containing '=' is an env-style assignment or flag value, not a program.
  return name === '' || name.includes('=') ? null : name;
}

function secondsSince(iso: unknown, now: number): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.max(0, Math.round((now - ms) / 1000)) : null;
}

async function readOwner(resource: string, now: number): Promise<WriteLockHolderInfo['owner']> {
  let parsed: Record<string, unknown>;
  try {
    const raw = await fsp.readFile(writeLockOwnerPathFor(resource), 'utf-8');
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object') return undefined;
    parsed = value as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const pid = parsed.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  const sameHost = typeof parsed.hostname !== 'string' || parsed.hostname === os.hostname();
  return {
    pid,
    command: programNameFromArgv(parsed.command),
    started_at: typeof parsed.started_at === 'string' ? parsed.started_at : null,
    held_for_seconds: secondsSince(parsed.started_at, now),
    pid_alive: sameHost ? isPidAlive(pid) : null,
  };
}

async function readReindex(now: number): Promise<WriteLockHolderInfo['reindex']> {
  const { alive, state } = await checkReindexRunState();
  if (!alive || state === null) return undefined;
  return {
    pid: state.pid,
    started_at: state.started_at,
    elapsed_seconds: secondsSince(state.started_at, now),
    kbs_in_scope: state.kbs_in_scope.filter((kb): kb is string => typeof kb === 'string'),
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
    const reindex = await readReindex(now);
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
