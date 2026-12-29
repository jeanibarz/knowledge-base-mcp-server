// Pure leaf helpers for `.reindex.run.json` liveness & path resolution.
// Extracted from `reindex-runner.ts` so `triggerWatcher.ts` can import them
// statically in native ESM without pulling `FaissIndexManager` into light
// consumers such as `cli-doctor.ts`.

import * as path from 'path';

import { FAISS_INDEX_PATH } from './config/paths.js';
import { isPidAlive } from './process-liveness.js';

export const REINDEX_RUN_FILENAME = '.reindex.run.json';
export const REINDEX_RUN_SCHEMA_VERSION = 'reindex-run.v1';

/**
 * Issue #906 — bounded max age of a run-state file before it is treated as
 * stale and reclaimable, regardless of whether its recorded PID currently
 * looks alive.
 */
export const REINDEX_RUN_STALE_MS = 24 * 60 * 60 * 1_000;

export interface RunStateFile {
  schema_version: typeof REINDEX_RUN_SCHEMA_VERSION;
  pid: number;
  started_at: string;
  kbs_in_scope: string[];
  hostname?: string;
  run_id?: string;
}

export function runStateFilePath(): string {
  return path.join(FAISS_INDEX_PATH, REINDEX_RUN_FILENAME);
}

/**
 * Issue #992 — pure, synchronous, side-effect-free liveness check sharing the
 * three-step logic (age bound, cross-host, PID liveness) `checkReindexRunState`
 * applies, so callers that cannot do async file I/O or reclaim side effects
 * (the trigger watcher's synchronous poll path) still get the full #906
 * hardening instead of a bare `isPidAlive` check.
 */
export function isRunStateActiveSync(
  state: Pick<RunStateFile, 'pid' | 'started_at' | 'hostname'>,
  now: Date,
  localHost: string,
): boolean {
  const startedMs = Date.parse(state.started_at);
  const ageMs = Number.isFinite(startedMs) ? now.getTime() - startedMs : Number.POSITIVE_INFINITY;
  if (ageMs > REINDEX_RUN_STALE_MS) return false;
  if (state.hostname !== undefined && state.hostname !== localHost) return false;
  return isPidAlive(state.pid);
}
