// `kb doctor --locks` write-lock inspection and formatter.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { listRegisteredModels } from './model-resolution.js';
import { modelsRoot } from './model-storage-layout.js';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { WRITE_LOCK_OWNER_SCHEMA_VERSION, WRITE_LOCK_STALE_MS, writeLockOwnerPathFor, writeLockPathFor, type WriteLockOwnerMetadata } from './write-lock.js';
import { HealthStatus } from './cli-doctor-types.js';
import { formatNullableBoolean } from './cli-doctor-format-helpers.js';

export interface DoctorLockOwner {
  pid: number | null;
  live: boolean | null;
  command: string | null;
  cwd: string | null;
  hostname: string | null;
  started_at: string | null;
  source: 'metadata' | 'none' | 'invalid';
  detail: string | null;
}

export interface DoctorLockEntry {
  kind: 'model_write';
  model_id: string;
  model_name: string | null;
  resource_path: string;
  lock_path: string;
  owner_path: string;
  present: boolean;
  lock_kind: 'directory' | 'file' | 'other' | 'missing' | 'unknown';
  mtime: string | null;
  age_ms: number | null;
  stale_threshold_ms: number;
  stale_suspected: boolean;
  owner: DoctorLockOwner;
  status: 'ok' | 'held' | 'stale' | 'unknown';
  next_action: string;
  warnings: string[];
}

export interface DoctorLocksReport {
  schema_version: 'kb.doctor.locks.v1';
  status: HealthStatus;
  faiss_index_path: string;
  models_root: string;
  generated_at: string;
  stale_threshold_ms: number;
  locks: DoctorLockEntry[];
  summary: {
    total: number;
    held: number;
    stale_suspected: number;
    unknown: number;
  };
}

export async function buildDoctorLocksReport(): Promise<DoctorLocksReport> {
  const generatedAt = new Date();
  const { rows: modelRows, rootError } = await listDoctorLockModelRows();
  const locks = await Promise.all(modelRows.map((row) => readDoctorModelWriteLock(row, generatedAt)));
  if (rootError !== null) {
    locks.push({
      kind: 'model_write',
      model_id: '(models_root)',
      model_name: null,
      resource_path: modelsRoot(),
      lock_path: modelsRoot(),
      owner_path: modelsRoot(),
      present: false,
      lock_kind: 'unknown',
      mtime: null,
      age_ms: null,
      stale_threshold_ms: WRITE_LOCK_STALE_MS,
      stale_suspected: false,
      owner: emptyDoctorLockOwner(),
      status: 'unknown',
      next_action: 'Verify $FAISS_INDEX_PATH/models is a readable directory before retrying.',
      warnings: [rootError],
    });
  }
  const summary = {
    total: locks.length,
    held: locks.filter((entry) => entry.status === 'held').length,
    stale_suspected: locks.filter((entry) => entry.stale_suspected).length,
    unknown: locks.filter((entry) => entry.status === 'unknown').length,
  };
  const hasInvalidOwner = locks.some((entry) => entry.present && entry.owner.source === 'invalid');
  const status: HealthStatus = summary.unknown > 0
    ? 'error'
    : (summary.stale_suspected > 0 || hasInvalidOwner)
      ? 'warn'
      : 'ok';
  return {
    schema_version: 'kb.doctor.locks.v1',
    status,
    faiss_index_path: FAISS_INDEX_PATH,
    models_root: modelsRoot(),
    generated_at: generatedAt.toISOString(),
    stale_threshold_ms: WRITE_LOCK_STALE_MS,
    locks,
    summary,
  };
}

async function listDoctorLockModelRows(): Promise<{
  rows: Array<{
    model_id: string;
    model_name: string | null;
    resource_path: string;
  }>;
  rootError: string | null;
}> {
  const byId = new Map<string, { model_id: string; model_name: string | null; resource_path: string }>();
  try {
    for (const model of await listRegisteredModels()) {
      byId.set(model.model_id, {
        model_id: model.model_id,
        model_name: model.model_name,
        resource_path: path.join(modelsRoot(), model.model_id),
      });
    }
  } catch {
    // Fall back to the filesystem walk below.
  }

  let rootError: string | null = null;
  try {
    const entries = await fsp.readdir(modelsRoot(), { withFileTypes: true });
    for (const entry of entries) {
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try {
          isDir = (await fsp.stat(path.join(modelsRoot(), entry.name))).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      if (byId.has(entry.name)) continue;
      byId.set(entry.name, {
        model_id: entry.name,
        model_name: null,
        resource_path: path.join(modelsRoot(), entry.name),
      });
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      rootError = `models_root_unreadable: ${code ?? 'error'}: ${(err as Error).message}`;
    }
  }

  return {
    rows: [...byId.values()].sort((a, b) => a.model_id.localeCompare(b.model_id)),
    rootError,
  };
}

async function readDoctorModelWriteLock(
  row: { model_id: string; model_name: string | null; resource_path: string },
  now: Date,
): Promise<DoctorLockEntry> {
  const lockPath = writeLockPathFor(row.resource_path);
  const ownerPath = writeLockOwnerPathFor(row.resource_path);
  const warnings: string[] = [];
  let present = false;
  let lockKind: DoctorLockEntry['lock_kind'] = 'missing';
  let mtime: string | null = null;
  let ageMs: number | null = null;

  try {
    const st = await fsp.lstat(lockPath);
    present = true;
    lockKind = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
    mtime = new Date(st.mtimeMs).toISOString();
    ageMs = Math.max(0, now.getTime() - st.mtimeMs);
    if (lockKind !== 'directory') {
      warnings.push(`unexpected lock path kind: ${lockKind}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      lockKind = 'unknown';
      warnings.push(`stat_failed: ${(err as Error).message}`);
    }
  }

  const owner = present ? await readDoctorLockOwner(ownerPath) : emptyDoctorLockOwner();
  if (owner.source === 'invalid' && owner.detail !== null) {
    warnings.push(owner.detail);
  }

  const ownerDead = owner.pid !== null && owner.live === false;
  const heartbeatStale = ageMs !== null && ageMs > WRITE_LOCK_STALE_MS;
  const staleSuspected = present && (ownerDead || (heartbeatStale && owner.live !== true));
  const status: DoctorLockEntry['status'] = !present
    ? 'ok'
    : lockKind !== 'directory'
      ? 'unknown'
      : staleSuspected
        ? 'stale'
        : 'held';

  return {
    kind: 'model_write',
    model_id: row.model_id,
    model_name: row.model_name,
    resource_path: row.resource_path,
    lock_path: lockPath,
    owner_path: ownerPath,
    present,
    lock_kind: lockKind,
    mtime,
    age_ms: ageMs === null ? null : Math.round(ageMs),
    stale_threshold_ms: WRITE_LOCK_STALE_MS,
    stale_suspected: staleSuspected,
    owner,
    status,
    next_action: formatDoctorLockNextAction(status, owner, heartbeatStale),
    warnings,
  };
}

async function readDoctorLockOwner(ownerPath: string): Promise<DoctorLockOwner> {
  let raw: string;
  try {
    raw = await fsp.readFile(ownerPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyDoctorLockOwner();
    return {
      ...emptyDoctorLockOwner(),
      source: 'invalid',
      detail: `owner metadata read failed: ${(err as Error).message}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ...emptyDoctorLockOwner(),
      source: 'invalid',
      detail: 'owner metadata is not valid JSON',
    };
  }
  if (!isWriteLockOwnerMetadata(parsed)) {
    return {
      ...emptyDoctorLockOwner(),
      source: 'invalid',
      detail: `owner metadata does not match ${WRITE_LOCK_OWNER_SCHEMA_VERSION}`,
    };
  }

  return {
    pid: parsed.pid,
    // A PID is only meaningful on the host that recorded it. On a shared/NFS
    // FAISS_INDEX_PATH the same PID can name an unrelated process on another
    // host, so a cross-host owner is unverifiable (live=null), not live.
    live: parsed.hostname === os.hostname() ? isPidLive(parsed.pid) : null,
    command: parsed.command,
    cwd: parsed.cwd,
    hostname: parsed.hostname,
    started_at: parsed.started_at,
    source: 'metadata',
    detail: null,
  };
}

function isWriteLockOwnerMetadata(value: unknown): value is WriteLockOwnerMetadata {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<WriteLockOwnerMetadata>;
  return candidate.schema_version === WRITE_LOCK_OWNER_SCHEMA_VERSION
    && Number.isSafeInteger(candidate.pid)
    && typeof candidate.pid === 'number'
    && candidate.pid > 0
    && typeof candidate.command === 'string'
    && (candidate.cwd === null || typeof candidate.cwd === 'string')
    && typeof candidate.hostname === 'string'
    && typeof candidate.started_at === 'string'
    && !Number.isNaN(Date.parse(candidate.started_at));
}

function emptyDoctorLockOwner(): DoctorLockOwner {
  return {
    pid: null,
    live: null,
    command: null,
    cwd: null,
    hostname: null,
    started_at: null,
    source: 'none',
    detail: null,
  };
}

function isPidLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function formatDoctorLockNextAction(
  status: DoctorLockEntry['status'],
  owner: DoctorLockOwner,
  heartbeatStale: boolean,
): string {
  if (status === 'ok') return 'No write lock is present for this model.';
  if (status === 'unknown') {
    return 'Inspect the lock path before retrying; do not remove it until its type and owner are understood.';
  }
  if (status === 'stale') {
    if (owner.pid !== null && owner.live === false) {
      return 'The recorded owner PID is no longer live; verify no writer is running before removing the lock path.';
    }
    if (owner.pid !== null && owner.live === null) {
      const ownerHost = owner.hostname || 'another host';
      return 'The lock heartbeat is older than the stale threshold and the owner PID is '
        + `unverifiable on this host (cross-host lock recorded on ${ownerHost}); `
        + 'check the owning host for a live writer before removing the lock path.';
    }
    return 'The lock heartbeat is older than the stale threshold; verify no writer is running before removing the lock path.';
  }
  if (owner.pid !== null && owner.live === true) {
    return 'A writer appears active; wait for it to finish or inspect the recorded command before restarting services.';
  }
  if (owner.pid !== null && owner.live === null) {
    const ownerHost = owner.hostname || 'another host';
    return `The owner PID is unverifiable on this host (cross-host lock recorded on ${ownerHost}); `
      + 'check the owning host for a live writer before removing the lock path.';
  }
  if (heartbeatStale) {
    return 'The heartbeat is old but no owner is known; inspect running kb processes before removing the lock path.';
  }
  return 'A write lock is present; wait and retry before considering manual recovery.';
}

export function formatDoctorLocksMarkdown(report: DoctorLocksReport): string {
  const lines: string[] = [];
  lines.push(`Status: ${report.status.toUpperCase()}`);
  lines.push(`FAISS index path: ${report.faiss_index_path}`);
  lines.push(`Models root: ${report.models_root}`);
  lines.push(
    `Summary: ${report.summary.held} held, ` +
    `${report.summary.stale_suspected} stale suspected, ` +
    `${report.summary.unknown} unknown across ${report.summary.total} model(s)`,
  );
  lines.push('');
  lines.push('Write locks:');
  if (report.locks.length === 0) {
    lines.push('  (no model directories found)');
  } else {
    for (const entry of report.locks) {
      const modelName = entry.model_name === null ? '' : ` (${entry.model_name})`;
      const age = entry.age_ms === null ? 'n/a' : `${entry.age_ms}ms`;
      lines.push(`  ${entry.status.toUpperCase()} ${entry.model_id}${modelName}`);
      lines.push(`    lock: ${entry.lock_path}`);
      lines.push(`    present: ${entry.present ? 'yes' : 'no'}, kind: ${entry.lock_kind}, age: ${age}`);
      if (entry.owner.pid !== null) {
        lines.push(
          `    owner: pid=${entry.owner.pid}, live=${formatNullableBoolean(entry.owner.live)}, ` +
          `source=${entry.owner.source}, command=${entry.owner.command ?? '<unknown>'}`,
        );
      } else {
        lines.push(`    owner: ${entry.owner.source}`);
      }
      if (entry.warnings.length > 0) {
        for (const warning of entry.warnings) lines.push(`    WARN ${warning}`);
      }
      lines.push(`    next: ${entry.next_action}`);
    }
  }
  return lines.join('\n') + '\n';
}
