// Reindex-trigger file health probe.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { KB_FS_WATCH, REINDEX_TRIGGER_PATH, REINDEX_TRIGGER_POLL_MS, resolveReindexTriggerPath, resolveReindexTriggerPollMs } from './config/watchers.js';
import { inspectReindexTriggerFilesystem } from './triggerWatcher.js';
import { HealthStatus, DoctorReport } from './cli-doctor-types.js';

export async function readReindexTriggerHealth(
  indexMtime: string | null,
): Promise<DoctorReport['reindex_trigger']> {
  const poll = resolveReindexTriggerPollMs(process.env.REINDEX_TRIGGER_POLL_MS);
  const triggerPath = resolveReindexTriggerPath(
    process.env.REINDEX_TRIGGER_PATH,
    KNOWLEDGE_BASES_ROOT_DIR,
  );
  const fsState = await inspectReindexTriggerFilesystem(REINDEX_TRIGGER_PATH);
  const warnings = [
    ...triggerPath.warnings,
    ...(poll.warning === null ? [] : [poll.warning]),
    ...fsState.warnings,
  ];

  if (REINDEX_TRIGGER_POLL_MS <= 0) {
    warnings.push('REINDEX_TRIGGER_POLL_MS=0 disables the reindex-trigger watcher');
  }

  const triggerMtimeMs = fsState.mtime === null ? null : Date.parse(fsState.mtime);
  const indexMtimeMs = indexMtime === null ? null : Date.parse(indexMtime);
  const triggerNewerThanIndex = triggerMtimeMs === null || indexMtimeMs === null
    ? null
    : triggerMtimeMs > indexMtimeMs;
  if (triggerNewerThanIndex === true) {
    warnings.push('trigger file is newer than the active index; a refresh may be pending');
  }

  const hasError = fsState.kind === 'directory'
    || fsState.kind === 'other'
    || !fsState.parent_exists
    || fsState.parent_writable === false;
  const status: HealthStatus = hasError ? 'error' : warnings.length > 0 ? 'warn' : 'ok';
  const now = Date.now();
  return {
    status,
    enabled: REINDEX_TRIGGER_POLL_MS > 0,
    poll_ms: REINDEX_TRIGGER_POLL_MS,
    poll_ms_source: poll.source,
    poll_ms_raw: poll.raw_value,
    path: REINDEX_TRIGGER_PATH,
    path_source: triggerPath.source,
    path_raw: triggerPath.raw_value,
    kb_fs_watch_enabled: KB_FS_WATCH,
    trigger_file: {
      exists: fsState.exists,
      kind: fsState.kind,
      mtime: fsState.mtime,
      age_ms: triggerMtimeMs === null ? null : Math.max(0, now - triggerMtimeMs),
      size_bytes: fsState.size_bytes,
      stat_error: fsState.stat_error,
    },
    parent: {
      path: fsState.parent_path,
      exists: fsState.parent_exists,
      writable: fsState.parent_writable,
      access_error: fsState.parent_access_error,
    },
    freshness: {
      index_mtime: indexMtime,
      trigger_mtime: fsState.mtime,
      trigger_newer_than_index: triggerNewerThanIndex,
    },
    warnings,
    limitation: 'configuration and filesystem state only; this CLI cannot prove another MCP server process is actively watching',
  };
}

export function formatReindexTriggerCheckDetail(
  report: DoctorReport['reindex_trigger'],
): string {
  if (!report.enabled) {
    return `disabled; path=${report.path}`;
  }
  if (report.warnings.length > 0) {
    return `${report.warnings.length} reindex-trigger warning(s); path=${report.path}`;
  }
  return `enabled every ${report.poll_ms}ms; path=${report.path}`;
}

export function formatReindexTriggerFreshness(
  report: DoctorReport['reindex_trigger'],
): string {
  const indexMtime = report.freshness.index_mtime ?? 'none';
  const triggerMtime = report.freshness.trigger_mtime ?? 'none';
  if (report.freshness.trigger_newer_than_index === null) {
    return `unknown (trigger=${triggerMtime}, index=${indexMtime})`;
  }
  if (report.freshness.trigger_newer_than_index) {
    return `trigger newer than active index (trigger=${triggerMtime}, index=${indexMtime})`;
  }
  return `trigger not newer than active index (trigger=${triggerMtime}, index=${indexMtime})`;
}
