import * as fsp from 'fs/promises';
import * as path from 'path';
import { toError } from './error-utils.js';
import { writeFileAtomicDurable } from './file-utils.js';
import { logger } from './logger.js';
import { modelDir } from './model-storage-layout.js';

// Index-update summary: the shape recorded for every `updateIndex` run, its
// failure/warning accumulation limits, and the on-disk `last-index-update.json`
// that `kb doctor` and `kb reindex --status` read back. Pure data + file I/O;
// no index state.

export type IndexUpdateSummaryStatus = 'success' | 'partial' | 'failed' | 'never_run';

export interface IndexUpdateFailureSummary {
  relative_path: string | null;
  phase: 'enumeration' | 'load' | 'indexing' | 'save' | 'sidecar' | 'unknown';
  code: string | null;
  message: string;
}

export type IndexUpdateWarningCode =
  | 'KB_REFRESH_NOT_QUIESCENT'
  | 'KB_REFRESH_FILE_CHANGED_DURING_SCAN';

export interface IndexUpdateWarningSummary {
  relative_path: string | null;
  code: IndexUpdateWarningCode;
  message: string;
  mtime_age_ms?: number;
  quiesce_ms?: number;
}

export interface IndexUpdateSummary {
  status: IndexUpdateSummaryStatus;
  scope: 'global' | string | null;
  model_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  files_scanned: number;
  files_changed: number;
  files_unchanged: number;
  files_skipped: number;
  chunks_attempted: number;
  chunks_added: number;
  index_mutated: boolean;
  saved: boolean;
  sidecars_written: boolean;
  warning_count: number;
  warnings: IndexUpdateWarningSummary[];
  failure_count: number;
  failures: IndexUpdateFailureSummary[];
}

export const MAX_INDEX_UPDATE_FAILURES = 10;
const LAST_INDEX_UPDATE_SUMMARY_FILE = 'last-index-update.json';
const LAST_INDEX_UPDATE_SUMMARY_SCHEMA_VERSION = 'kb.last-index-update.v1';

export function createNeverRunIndexUpdateSummary(modelId: string | null = null): IndexUpdateSummary {
  return {
    status: 'never_run',
    scope: null,
    model_id: modelId,
    started_at: null,
    finished_at: null,
    duration_ms: null,
    files_scanned: 0,
    files_changed: 0,
    files_unchanged: 0,
    files_skipped: 0,
    chunks_attempted: 0,
    chunks_added: 0,
    index_mutated: false,
    saved: false,
    sidecars_written: false,
    warning_count: 0,
    warnings: [],
    failure_count: 0,
    failures: [],
  };
}

export function cloneIndexUpdateSummary(summary: IndexUpdateSummary): IndexUpdateSummary {
  return {
    ...summary,
    warning_count: summary.warning_count ?? 0,
    warnings: (summary.warnings ?? []).map((warning) => ({ ...warning })),
    failures: summary.failures.map((failure) => ({ ...failure })),
  };
}

export function failureSummary(
  relativePath: string | null,
  phase: IndexUpdateFailureSummary['phase'],
  error: unknown,
): IndexUpdateFailureSummary {
  const err = toError(error);
  const fsError = error as NodeJS.ErrnoException | undefined;
  const code = fsError?.code;
  return {
    relative_path: relativePath,
    phase,
    code: typeof code === 'string' ? code : null,
    message: sanitizeFailureMessage(err.message, relativePath, fsError?.path),
  };
}

export function sanitizeFailureMessage(
  message: string,
  relativePath: string | null,
  rawPath: string | undefined,
): string {
  if (!rawPath || !path.isAbsolute(rawPath)) {
    return message;
  }
  const replacement = relativePath ?? '<path>';
  return message.split(rawPath).join(replacement);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOrDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseSummaryStatus(value: unknown): IndexUpdateSummaryStatus | null {
  if (
    value === 'success' ||
    value === 'partial' ||
    value === 'failed' ||
    value === 'never_run'
  ) {
    return value;
  }
  return null;
}

function parseFailurePhase(value: unknown): IndexUpdateFailureSummary['phase'] {
  if (
    value === 'load' ||
    value === 'enumeration' ||
    value === 'indexing' ||
    value === 'save' ||
    value === 'sidecar' ||
    value === 'unknown'
  ) {
    return value;
  }
  return 'unknown';
}

export function parsePersistedIndexUpdateSummary(value: unknown): IndexUpdateSummary | null {
  const candidate = isRecord(value) && isRecord(value.summary)
    ? value.summary
    : value;
  if (!isRecord(candidate)) return null;

  const status = parseSummaryStatus(candidate.status);
  if (status === null) return null;

  const modelId = stringOrNull(candidate.model_id);
  const base = createNeverRunIndexUpdateSummary(modelId);
  const failures = Array.isArray(candidate.failures)
    ? candidate.failures
        .filter(isRecord)
        .slice(0, MAX_INDEX_UPDATE_FAILURES)
        .map((failure): IndexUpdateFailureSummary => ({
          relative_path: stringOrNull(failure.relative_path),
          phase: parseFailurePhase(failure.phase),
          code: stringOrNull(failure.code),
          message: typeof failure.message === 'string' ? failure.message : '',
        }))
    : [];
  const warnings = Array.isArray(candidate.warnings)
    ? candidate.warnings
        .filter(isRecord)
        .map((warning): IndexUpdateWarningSummary | null => {
          const code = warning.code;
          if (
            code !== 'KB_REFRESH_NOT_QUIESCENT' &&
            code !== 'KB_REFRESH_FILE_CHANGED_DURING_SCAN'
          ) {
            return null;
          }
          const parsed: IndexUpdateWarningSummary = {
            relative_path: stringOrNull(warning.relative_path),
            code,
            message: typeof warning.message === 'string' ? warning.message : '',
          };
          const mtimeAgeMs = numberOrNull(warning.mtime_age_ms);
          const quiesceMs = numberOrNull(warning.quiesce_ms);
          if (mtimeAgeMs !== null) parsed.mtime_age_ms = mtimeAgeMs;
          if (quiesceMs !== null) parsed.quiesce_ms = quiesceMs;
          return parsed;
        })
        .filter((warning): warning is IndexUpdateWarningSummary => warning !== null)
    : [];

  return {
    ...base,
    status,
    scope: stringOrNull(candidate.scope),
    started_at: stringOrNull(candidate.started_at),
    finished_at: stringOrNull(candidate.finished_at),
    duration_ms: numberOrNull(candidate.duration_ms),
    files_scanned: numberOrDefault(candidate.files_scanned, base.files_scanned),
    files_changed: numberOrDefault(candidate.files_changed, base.files_changed),
    files_unchanged: numberOrDefault(candidate.files_unchanged, base.files_unchanged),
    files_skipped: numberOrDefault(candidate.files_skipped, base.files_skipped),
    chunks_attempted: numberOrDefault(candidate.chunks_attempted, base.chunks_attempted),
    chunks_added: numberOrDefault(candidate.chunks_added, base.chunks_added),
    index_mutated: booleanOrDefault(candidate.index_mutated, base.index_mutated),
    saved: booleanOrDefault(candidate.saved, base.saved),
    sidecars_written: booleanOrDefault(candidate.sidecars_written, base.sidecars_written),
    warning_count: numberOrDefault(candidate.warning_count, warnings.length),
    warnings,
    failure_count: numberOrDefault(candidate.failure_count, failures.length),
    failures,
  };
}

/** Reads and parses `${modelDir}/last-index-update.json`; null when absent or malformed. */
export async function readPersistedIndexUpdateSummaryFile(
  modelId: string | null,
): Promise<IndexUpdateSummary | null> {
  if (modelId === null) return null;
  const summaryPath = path.join(modelDir(modelId), LAST_INDEX_UPDATE_SUMMARY_FILE);
  let raw: string;
  try {
    raw = await fsp.readFile(summaryPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    logger.warn(
      `Could not read persisted index update summary for ${modelId}: ${toError(err).message}`,
    );
    return null;
  }

  try {
    return parsePersistedIndexUpdateSummary(JSON.parse(raw));
  } catch (err) {
    logger.warn(
      `Ignoring malformed persisted index update summary for ${modelId}: ${toError(err).message}`,
    );
    return null;
  }
}

/** Atomically writes the summary next to the model's index store (mode 0600). */
export async function writePersistedIndexUpdateSummaryFile(
  modelDirPath: string,
  summary: IndexUpdateSummary,
): Promise<void> {
  await fsp.mkdir(modelDirPath, { recursive: true });
  const summaryPath = path.join(modelDirPath, LAST_INDEX_UPDATE_SUMMARY_FILE);
  const payload = {
    schema_version: LAST_INDEX_UPDATE_SUMMARY_SCHEMA_VERSION,
    summary: cloneIndexUpdateSummary(summary),
  };
  await writeFileAtomicDurable(summaryPath, JSON.stringify(payload), { mode: 0o600 });
}
