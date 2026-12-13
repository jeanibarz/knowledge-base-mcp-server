// Active-index health probe and per-KB staleness / quarantine / age-budget counts.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { modelDir, readModelIndexStorage, readStoredIndexType } from './model-storage-layout.js';
import { FAISS_INDEX_PATH, KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { INGEST_EXCLUDE_PATHS, INGEST_EXTRA_EXTENSIONS } from './config/ingest.js';
import { aggregateEnumerationDiagnostics, enumerateIngestableKbFiles, listKnowledgeBases } from './kb-fs.js';
import { AgeBudgetConfigError, computeAgeBudgetStatus, type AgeBudgetStatus } from './age-budget.js';
import { indexFactoryForType, maxMtimeIso } from './kb-stats.js';
import { countIngestQuarantine } from './ingest-quarantine.js';
import { countHashSidecarFiles } from './freshness-manifest.js';
import { backendForIndexType } from './config/indexing.js';
import { listIndexVersionsNewestFirst, resolveActiveIndexFilePath } from './faiss-store-layout.js';
import { DoctorReport } from './cli-doctor-types.js';
import { indexVersionFromPath } from './cli-doctor-environment.js';

/**
 * Issue #1181 — when the `index` pointer is gone but `index.vN/` directories
 * remain, say so (and name the newest) instead of "not built".
 */
export async function describeMissingIndexPointer(activeModelId: string): Promise<string | null> {
  const dir = modelDir(activeModelId);
  const pointer = await fsp.lstat(path.join(dir, 'index')).catch(() => null);
  if (pointer !== null) return null;
  const versions = (await listIndexVersionsNewestFirst(dir)).filter((v) => v.hasManifest);
  if (versions.length === 0) return null;
  return `active model index pointer is missing; ${versions.length} index version(s) on disk ` +
    `(newest: ${versions[0].name}). Run \`kb verify --integrity --repair\` to re-point it.`;
}

export async function readIndexHealth(activeModelId: string | null): Promise<DoctorReport['index']> {
  const emptyStorage: DoctorReport['index']['storage'] = {
    active_version_bytes: null,
    inactive_version_count: 0,
    inactive_version_bytes: 0,
    total_version_bytes: 0,
    retention_previous_versions: 0,
  };
  if (activeModelId === null) {
    return {
      path: FAISS_INDEX_PATH,
      binary_path: null,
      version: null,
      mtime: null,
      type: null,
      factory: null,
      storage: emptyStorage,
    };
  }
  const indexType = await readStoredIndexType(activeModelId);
  const indexFactory = indexFactoryForType(indexType);
  const storage = await readModelIndexStorage(activeModelId);
  const storageSummary: DoctorReport['index']['storage'] = {
    active_version_bytes: storage.active_version_bytes,
    inactive_version_count: storage.inactive_version_count,
    inactive_version_bytes: storage.inactive_version_bytes,
    total_version_bytes: storage.total_version_bytes,
    retention_previous_versions: storage.retention_previous_versions,
  };
  const binaryPath = await resolveActiveIndexFilePath(
    modelDir(activeModelId),
    backendForIndexType(indexType),
  );
  if (binaryPath === null) {
    return {
      path: FAISS_INDEX_PATH,
      binary_path: null,
      version: null,
      mtime: null,
      type: indexType,
      factory: indexFactory,
      storage: storageSummary,
    };
  }
  try {
    const st = await fsp.stat(binaryPath);
    return {
      path: FAISS_INDEX_PATH,
      binary_path: binaryPath,
      version: indexVersionFromPath(binaryPath),
      mtime: new Date(st.mtimeMs).toISOString(),
      type: indexType,
      factory: indexFactory,
      storage: storageSummary,
    };
  } catch {
    return {
      path: FAISS_INDEX_PATH,
      binary_path: null,
      version: null,
      mtime: null,
      type: indexType,
      factory: indexFactory,
      storage: storageSummary,
    };
  }
}

export async function computeStaleCountsByKb(
  activeModelId: string | null,
  indexMtimeMs: number | null,
): Promise<{
  stale_counts_by_kb: DoctorReport['stale_counts_by_kb'];
  filesystem: DoctorReport['filesystem'];
}> {
  let kbs: string[];
  try {
    kbs = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  } catch (error: unknown) {
    const err = error as NodeJS.ErrnoException;
    return {
      stale_counts_by_kb: {},
      filesystem: {
        enumeration_failures: {
          failure_count: 1,
          failures: [{
            kbName: '(root)',
            path: KNOWLEDGE_BASES_ROOT_DIR,
            code: typeof err.code === 'string' ? err.code : null,
            message: err.message,
          }],
        },
      },
    };
  }

  const enumerations = await enumerateIngestableKbFiles(
    KNOWLEDGE_BASES_ROOT_DIR,
    kbs,
    {
      extraExtensions: INGEST_EXTRA_EXTENSIONS,
      excludePaths: INGEST_EXCLUDE_PATHS,
    },
  );
  const enumerationFailures = aggregateEnumerationDiagnostics(enumerations);

  const out: DoctorReport['stale_counts_by_kb'] = {};
  for (const { kbName, kbPath, filePaths } of enumerations) {
    let modified = 0;
    for (const filePath of filePaths) {
      if (indexMtimeMs === null) continue;
      try {
        const st = await fsp.stat(filePath);
        if (st.mtimeMs > indexMtimeMs) modified += 1;
      } catch {
        // Vanished between walk and stat; ignore in a read-only health check.
      }
    }
    const sidecarCount = await countHashSidecarFiles(kbPath, filePaths);
    const added = activeModelId === null || indexMtimeMs === null
      ? filePaths.length
      : Math.max(0, filePaths.length - sidecarCount);
    out[kbName] = { modified_files: modified, new_files: added };
  }
  return {
    stale_counts_by_kb: out,
    filesystem: {
      enumeration_failures: enumerationFailures,
    },
  };
}

export async function computeQuarantineCountsByKb(
  kbNames: string[],
): Promise<DoctorReport['quarantine_counts_by_kb']> {
  const out: DoctorReport['quarantine_counts_by_kb'] = {};
  for (const kbName of kbNames) {
    try {
      out[kbName] = await countIngestQuarantine(
        path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName),
      );
    } catch {
      out[kbName] = 0;
    }
  }
  return out;
}

/**
 * Iterate KBs and produce the per-KB age-budget rows for the doctor
 * report. Only KBs whose name resolves to a configured budget (either
 * the per-KB env var or the global `KB_AGE_BUDGET_HOURS` fallback) are
 * included. Malformed env values are collected separately so the
 * operator notices the typo while the affected KB silently falls back
 * to "no budget".
 */
export async function computeAgeBudgetsByKb(
  kbNames: string[],
): Promise<{
  byKb: DoctorReport['age_budgets'];
  configErrors: DoctorReport['age_budget_config_errors'];
}> {
  const nowMs = Date.now();
  const byKb: DoctorReport['age_budgets'] = {};
  const configErrors: DoctorReport['age_budget_config_errors'] = [];
  for (const kbName of kbNames) {
    const lastIndexAtIso = await maxMtimeIso(
      path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName, '.index'),
    );
    const lastIndexAtMs = lastIndexAtIso === null
      ? null
      : Date.parse(lastIndexAtIso);
    let status: AgeBudgetStatus;
    try {
      status = computeAgeBudgetStatus(kbName, lastIndexAtMs, nowMs);
    } catch (err) {
      if (!(err instanceof AgeBudgetConfigError)) throw err;
      configErrors.push({
        env_var: err.envVar,
        raw_value: err.rawValue,
        message: err.message,
      });
      continue;
    }
    if (status.configuredHours === null) continue;
    byKb[kbName] = {
      configured_hours: status.configuredHours,
      current_age_hours:
        status.currentAgeHours === null ? null : status.currentAgeHours,
      breach: status.breach,
    };
  }
  return { byKb, configErrors };
}
