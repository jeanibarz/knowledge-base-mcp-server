// On-disk storage probes: FAISS index permissions, extracted-text cache, free disk space.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { inventoryExtractionCache } from './extraction-cache.js';
import { DEFAULT_REINDEX_ESTIMATE_FACTOR, availableDiskBytes, directorySizeBytes, evaluateDiskSpace, formatBytes as formatDiskBytes, resolveMinFreeDiskBytes, type StatfsFn } from './disk-preflight.js';
import { DoctorIndexSecurityEntry, DoctorReport } from './cli-doctor-types.js';
import { formatBytes } from './cli-doctor-format-helpers.js';

/**
 * Issue #886 — disk-space check headroom. The check FAILs when free space
 * is below the reindex estimate + margin (the exact condition the guard
 * refuses on) and WARNs when free space clears that requirement but by less
 * than this multiplier — i.e. the next corpus growth is likely to push it
 * under. 2× the required space is a conservative "one more rebuild's worth
 * of slack" band; tune here if operators find it too eager.
 */
export const DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR = 2;

export async function readIndexSecurity(
  activeModelId: string | null,
  binaryPath: string | null,
): Promise<DoctorReport['index_security']> {
  const expectedUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const canCheckPosixMode = process.platform !== 'win32';
  const candidates: Array<Pick<DoctorIndexSecurityEntry, 'name' | 'path'>> = [
    { name: 'faiss_root', path: FAISS_INDEX_PATH },
    { name: 'active_file', path: path.join(FAISS_INDEX_PATH, 'active.txt') },
  ];
  if (activeModelId !== null) {
    const activeModelDir = path.join(FAISS_INDEX_PATH, 'models', activeModelId);
    candidates.push({ name: 'active_model_dir', path: activeModelDir });
  }
  if (binaryPath !== null) {
    candidates.push({ name: 'active_index_version_dir', path: path.dirname(binaryPath) });
  }

  const entries: DoctorIndexSecurityEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(`${candidate.name}:${candidate.path}`)) continue;
    seen.add(`${candidate.name}:${candidate.path}`);
    entries.push(await statIndexSecurityEntry(candidate, expectedUid, canCheckPosixMode));
  }
  return {
    permission_check: canCheckPosixMode ? 'checked' : 'skipped',
    ownership_check: expectedUid === null ? 'skipped' : 'checked',
    entries,
  };
}

export async function readExtractionCacheHealth(): Promise<DoctorReport['extraction_cache']> {
  const inventory = await inventoryExtractionCache();
  return {
    cache_dir: inventory.cache_dir,
    exists: inventory.exists,
    entry_count: inventory.summary.entry_count,
    total_bytes: inventory.summary.total_bytes,
    oldest_mtime: inventory.summary.oldest_mtime,
    newest_mtime: inventory.summary.newest_mtime,
    ignored_entry_count: inventory.summary.ignored_entry_count,
    error_count: inventory.summary.error_count,
    errors: inventory.errors,
  };
}

export function formatExtractionCacheCheckDetail(
  report: DoctorReport['extraction_cache'],
): string {
  const presence = report.exists ? 'present' : 'not present';
  const ignored = report.ignored_entry_count === 0
    ? ''
    : `; ${report.ignored_entry_count} non-cache entr${report.ignored_entry_count === 1 ? 'y' : 'ies'} ignored`;
  const errors = report.error_count === 0
    ? ''
    : `; ${report.error_count} inventory error(s)`;
  return `${presence}; ${report.entry_count} cache entr${report.entry_count === 1 ? 'y' : 'ies'}, ` +
    `${formatBytes(report.total_bytes)}${ignored}${errors}`;
}

/**
 * Issue #886 — disk-space preflight for `kb doctor`.
 *
 * Mirrors {@link assertSufficientDiskSpace} (the reindex guard, #645) exactly:
 * it walks `$FAISS_INDEX_PATH` for the current footprint, multiplies by the
 * shared {@link DEFAULT_REINDEX_ESTIMATE_FACTOR}, compares against the free
 * bytes reported by `statfs`, and requires the same
 * `KB_MIN_FREE_DISK_BYTES` margin. Because it consumes the same
 * {@link evaluateDiskSpace} arithmetic on the same inputs, any state that
 * makes the guard throw makes this check FAIL and vice-versa — the two can
 * never drift apart about whether a rebuild is possible.
 *
 * Non-throwing: a `statfs` failure degrades to OK (the guard degrades to
 * permissive there too), so `doctor` never FAILs where `reindex` would
 * actually proceed.
 */
export async function readDiskSpaceHealth(
  opts: { statfs?: StatfsFn; currentBytes?: number } = {},
): Promise<DoctorReport['disk_space']> {
  const marginBytes = resolveMinFreeDiskBytes();
  const factor = DEFAULT_REINDEX_ESTIMATE_FACTOR;
  const currentBytes = opts.currentBytes ?? (await directorySizeBytes(FAISS_INDEX_PATH));
  const estimatedBytes = Math.ceil(currentBytes * factor);

  let availableBytes: number;
  try {
    availableBytes = await availableDiskBytes(FAISS_INDEX_PATH, opts.statfs);
  } catch (err) {
    // Mirror the guard's graceful degradation: a missing/unsupported
    // `statfs` must not turn into a FAIL, because the reindex guard would
    // let the run proceed. Report OK but say the check could not run.
    const requiredBytes = estimatedBytes + marginBytes;
    return {
      status: 'ok',
      path: FAISS_INDEX_PATH,
      current_bytes: currentBytes,
      estimate_factor: factor,
      estimated_bytes: estimatedBytes,
      // `null`, not Infinity: free space is genuinely unknown here, and a
      // numeric sentinel would either serialize to null anyway (Infinity) or
      // read as "disk full" (0) to a JSON consumer.
      available_bytes: null,
      margin_bytes: marginBytes,
      required_bytes: requiredBytes,
      sufficient: true,
      warn_headroom_factor: DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR,
      statfs_checked: false,
      detail:
        `disk-space check skipped — statfs("${FAISS_INDEX_PATH}") failed: ` +
        `${(err as Error).message}. A reindex would not be blocked on free space.`,
      next_action: null,
    };
  }

  const estimate = evaluateDiskSpace({ estimatedBytes, availableBytes, marginBytes });
  const warnCeiling = estimate.required_bytes * DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR;

  if (!estimate.sufficient) {
    // Same "need ~X, have Y" shape and same tunable name as the reindex
    // refusal (`assertSufficientDiskSpace`), so an operator sees the same
    // numbers here that would block the run.
    return {
      status: 'error',
      path: FAISS_INDEX_PATH,
      current_bytes: currentBytes,
      estimate_factor: factor,
      estimated_bytes: estimate.estimated_bytes,
      available_bytes: estimate.available_bytes,
      margin_bytes: estimate.margin_bytes,
      required_bytes: estimate.required_bytes,
      sufficient: false,
      warn_headroom_factor: DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR,
      statfs_checked: true,
      detail:
        `insufficient free space for a reindex at "${FAISS_INDEX_PATH}": ` +
        `need ~${formatDiskBytes(estimate.required_bytes)} ` +
        `(estimate ${formatDiskBytes(estimate.estimated_bytes)} + ` +
        `${formatDiskBytes(estimate.margin_bytes)} margin), ` +
        `have ${formatDiskBytes(estimate.available_bytes)} free`,
      next_action:
        `Free up space or lower KB_MIN_FREE_DISK_BYTES ` +
        `(current margin ${estimate.margin_bytes} bytes).`,
    };
  }

  if (estimate.available_bytes < warnCeiling) {
    return {
      status: 'warn',
      path: FAISS_INDEX_PATH,
      current_bytes: currentBytes,
      estimate_factor: factor,
      estimated_bytes: estimate.estimated_bytes,
      available_bytes: estimate.available_bytes,
      margin_bytes: estimate.margin_bytes,
      required_bytes: estimate.required_bytes,
      sufficient: true,
      warn_headroom_factor: DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR,
      statfs_checked: true,
      detail:
        `free space is tight for a reindex at "${FAISS_INDEX_PATH}": ` +
        `have ${formatDiskBytes(estimate.available_bytes)} free, ` +
        `need ~${formatDiskBytes(estimate.required_bytes)} now ` +
        `(< ${DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR}× headroom); ` +
        `the next corpus growth is likely to block the reindex`,
      next_action:
        `Free up space before the corpus grows, or lower KB_MIN_FREE_DISK_BYTES ` +
        `(current margin ${estimate.margin_bytes} bytes).`,
    };
  }

  return {
    status: 'ok',
    path: FAISS_INDEX_PATH,
    current_bytes: currentBytes,
    estimate_factor: factor,
    estimated_bytes: estimate.estimated_bytes,
    available_bytes: estimate.available_bytes,
    margin_bytes: estimate.margin_bytes,
    required_bytes: estimate.required_bytes,
    sufficient: true,
    warn_headroom_factor: DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR,
    statfs_checked: true,
    detail:
      `${formatDiskBytes(estimate.available_bytes)} free, ` +
      `~${formatDiskBytes(estimate.required_bytes)} needed for a reindex ` +
      `(estimate ${formatDiskBytes(estimate.estimated_bytes)} + ` +
      `${formatDiskBytes(estimate.margin_bytes)} margin)`,
    next_action: null,
  };
}

async function statIndexSecurityEntry(
  candidate: Pick<DoctorIndexSecurityEntry, 'name' | 'path'>,
  expectedUid: number | null,
  canCheckPosixMode: boolean,
): Promise<DoctorIndexSecurityEntry> {
  let st: import('fs').Stats;
  try {
    st = await fsp.stat(candidate.path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ...candidate,
        exists: false,
        kind: 'missing',
        mode_octal: null,
        uid: null,
        expected_uid: expectedUid,
        permission_status: 'skipped',
        ownership_status: expectedUid === null ? 'skipped' : 'ok',
        warnings: [],
      };
    }
    let exists = false;
    try {
      await fsp.lstat(candidate.path);
      exists = true;
    } catch {
      exists = code === 'ELOOP';
    }
    return {
      ...candidate,
      exists,
      kind: 'other',
      mode_octal: null,
      uid: null,
      expected_uid: expectedUid,
      permission_status: 'skipped',
      ownership_status: 'skipped',
      warnings: [`stat_failed: ${(err as Error).message}`],
    };
  }

  const kind = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
  const mode = st.mode & 0o777;
  const modeDisplay = formatMode(mode);
  const permissionWarning = canCheckPosixMode && (mode & 0o022) !== 0;
  const warnings: string[] = [];
  if (canCheckPosixMode && (mode & 0o020) !== 0) warnings.push(`group_writable: mode ${modeDisplay}`);
  if (canCheckPosixMode && (mode & 0o002) !== 0) warnings.push(`world_writable: mode ${modeDisplay}`);
  if (expectedUid !== null && st.uid !== expectedUid) {
    warnings.push(`unexpected_owner: uid ${st.uid}, expected ${expectedUid}`);
  }
  return {
    ...candidate,
    exists: true,
    kind,
    mode_octal: modeDisplay,
    uid: typeof st.uid === 'number' ? st.uid : null,
    expected_uid: expectedUid,
    permission_status: canCheckPosixMode ? (permissionWarning ? 'warn' : 'ok') : 'skipped',
    ownership_status: expectedUid === null ? 'skipped' : (st.uid === expectedUid ? 'ok' : 'warn'),
    warnings,
  };
}

function formatMode(mode: number): string {
  return `0${mode.toString(8).padStart(3, '0')}`;
}
