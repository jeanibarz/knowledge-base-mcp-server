// RFC 013 §4.7 / issue #1008 — sole owner of the `models/<id>/` directory
// schema, the `.adding` sentinel state machine, and the atomic active.txt
// writer/reader. Encapsulates:
//
//   - Path computation (modelDir, resolveFaissIndexBinaryPath, modelNameFile).
//   - `.adding` sentinel read/write + incomplete-model classification.
//   - Single-writer atomic writer for active.txt (only callers: bootstrapLayout, cli-models.setActive, cli-models.add (when absent), registerFirstModelIfPristine).
//
// Kept free of imports from search-core/metrics/canonical-log to avoid
// worsening the existing module cycle. Resolution logic (which model is
// "active" right now) lives in `model-resolution.ts`, which imports from
// this module — never the reverse.

import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  FAISS_INDEX_PATH,
} from './config/paths.js';
import { pathExists, writeFileAtomicDurable } from './file-utils.js';
import { withWriteLock } from './write-lock.js';
import { EmbeddingProvider, isValidModelId, parseModelId } from './model-id.js';
import {
  parseIndexVersionDirName,
  resolveActiveIndexFilePath,
  resolveIndexVersionDirNameFromLinkTarget,
  resolveIndexVersionRetention,
} from './faiss-store-layout.js';
import { backendForIndexType, resolveIndexType, type SearchIndexType } from './config/indexing.js';

const ACTIVE_FILE = path.join(FAISS_INDEX_PATH, 'active.txt');
const MODELS_DIR = path.join(FAISS_INDEX_PATH, 'models');

// ---------------------------------------------------------------------------
// Path schema — single source of truth for `models/<id>/` layout.
// ---------------------------------------------------------------------------

export function modelsRoot(): string {
  return MODELS_DIR;
}

export function activeModelFilePath(): string {
  return ACTIVE_FILE;
}

export function modelDir(modelId: string): string {
  if (!isValidModelId(modelId)) {
    // Hard fail BEFORE path.join — round-1 failure F12 (path-traversal).
    throw parseModelId.bind(null, modelId).call(null) as never;
  }
  return path.join(MODELS_DIR, modelId);
}

/**
 * RFC 014 — return the path to the active dense index binary file (`faiss.index`
 * or `hnsw.index`) for staleness checks and diagnostics, preferring the backend
 * recorded in `index-type.txt` and falling back to the alternate backend (and
 * legacy `faiss.index/faiss.index` layout) when present. Returns null if no
 * layout has data.
 *
 * Async because we follow the symlink with `realpath` to get a stable path
 * (the returned string is what `fs.stat` should target). A concurrent symlink
 * swap after this call returns is harmless — the caller stat's a path that
 * was valid at resolve time.
 */
export async function resolveFaissIndexBinaryPath(modelId: string): Promise<string | null> {
  const dir = modelDir(modelId);
  const preferredBackend = backendForIndexType(await readStoredIndexType(modelId));
  const fallbackBackend = preferredBackend === 'hnsw' ? 'faiss' : 'hnsw';

  // Probe the active versioned `index` symlink for both backends before
  // falling back to legacy `faiss.index/faiss.index`, so a stale legacy
  // directory left behind by an RFC 014 upgrade never shadows an active
  // HNSW version when `index-type.txt` is absent or stale.
  const preferredVersioned = await resolveActiveIndexFilePath(dir, preferredBackend, {
    allowLegacyFallback: false,
  });
  if (preferredVersioned !== null) return preferredVersioned;

  const fallbackVersioned = await resolveActiveIndexFilePath(dir, fallbackBackend, {
    allowLegacyFallback: false,
  });
  if (fallbackVersioned !== null) return fallbackVersioned;

  return resolveActiveIndexFilePath(dir, 'faiss', { allowLegacyFallback: true });
}

export interface ModelIndexVersionStorage {
  version: string;
  bytes: number;
  active: boolean;
}

export interface ModelIndexStorageSummary {
  active_version: string | null;
  retention_previous_versions: number;
  version_count: number;
  total_version_bytes: number;
  active_version_bytes: number | null;
  inactive_version_count: number;
  inactive_version_bytes: number;
  versions: ModelIndexVersionStorage[];
}

export async function readModelIndexStorage(
  modelId: string,
): Promise<ModelIndexStorageSummary> {
  const dir = modelDir(modelId);
  let activeVersion: string | null = null;
  try {
    const st = await fsp.lstat(path.join(dir, 'index'));
    if (st.isSymbolicLink()) {
      const rawTarget = await fsp.readlink(path.join(dir, 'index'));
      activeVersion = resolveIndexVersionDirNameFromLinkTarget(dir, rawTarget);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    entries = [];
  }
  const versions: ModelIndexVersionStorage[] = [];
  for (const entry of entries) {
    if (parseIndexVersionDirName(entry) === null) continue;
    versions.push({
      version: entry,
      bytes: await directorySizeBytes(path.join(dir, entry)),
      active: entry === activeVersion,
    });
  }
  versions.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
  const totalVersionBytes = versions.reduce((sum, v) => sum + v.bytes, 0);
  const activeVersionBytes = versions.find((v) => v.active)?.bytes ?? null;
  const inactiveVersionBytes = versions
    .filter((v) => !v.active)
    .reduce((sum, v) => sum + v.bytes, 0);
  return {
    active_version: activeVersion,
    retention_previous_versions: resolveIndexVersionRetention(),
    version_count: versions.length,
    total_version_bytes: totalVersionBytes,
    active_version_bytes: activeVersionBytes,
    inactive_version_count: versions.filter((v) => !v.active).length,
    inactive_version_bytes: inactiveVersionBytes,
    versions,
  };
}

async function directorySizeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: Array<import('fs').Dirent>;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 0;
    throw err;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySizeBytes(child);
    } else if (entry.isFile()) {
      try {
        total += (await fsp.stat(child)).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }
  return total;
}

export function modelNameFilePath(modelId: string): string {
  return path.join(modelDir(modelId), 'model_name.txt');
}

export function indexTypeFilePath(modelId: string): string {
  return path.join(modelDir(modelId), 'index-type.txt');
}

export function addingSentinelPath(modelId: string): string {
  return path.join(modelDir(modelId), '.adding');
}

// ---------------------------------------------------------------------------
// `.adding` sentinel — structured metadata with PID-only backward compatibility.
// ---------------------------------------------------------------------------

export const ADDING_SENTINEL_SCHEMA_VERSION = 'kb.model-adding.v1';

export interface AddingSentinelMetadata {
  schema_version: typeof ADDING_SENTINEL_SCHEMA_VERSION;
  model_id: string;
  provider: EmbeddingProvider;
  model_name: string;
  pid: number;
  started_at: string;
}

export type AddingSentinelReadResult =
  | { kind: 'missing' }
  | { kind: 'legacy-pid'; pid: number; raw: string }
  | { kind: 'metadata'; metadata: AddingSentinelMetadata; raw: string }
  | { kind: 'unknown'; raw: string; detail: string };

export type IncompleteModelStatus = 'in_progress' | 'stale_interrupted' | 'unknown';

export interface IncompleteModelState {
  model_id: string;
  status: IncompleteModelStatus;
  detail: string;
  pid: number | null;
  provider: string | null;
  model_name: string | null;
  started_at: string | null;
  recovery_command: string | null;
}

type PidLivenessCheck = (pid: number) => boolean;

export function buildAddingSentinelMetadata(args: {
  modelId: string;
  provider: EmbeddingProvider;
  modelName: string;
  pid?: number;
  startedAt?: Date;
}): AddingSentinelMetadata {
  return {
    schema_version: ADDING_SENTINEL_SCHEMA_VERSION,
    model_id: args.modelId,
    provider: args.provider,
    model_name: args.modelName,
    pid: args.pid ?? process.pid,
    started_at: (args.startedAt ?? new Date()).toISOString(),
  };
}

export async function writeAddingSentinel(metadata: AddingSentinelMetadata): Promise<void> {
  await fsp.writeFile(
    addingSentinelPath(metadata.model_id),
    `${JSON.stringify(metadata, null, 2)}\n`,
    'utf-8',
  );
}

export async function readAddingSentinel(modelId: string): Promise<AddingSentinelReadResult> {
  let raw: string;
  try {
    raw = await fsp.readFile(addingSentinelPath(modelId), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    throw err;
  }

  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { kind: 'legacy-pid', pid, raw };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'unknown', raw, detail: 'sentinel is neither PID-only text nor valid JSON metadata' };
  }

  if (!isAddingSentinelMetadata(parsed)) {
    return { kind: 'unknown', raw, detail: 'sentinel JSON does not match kb.model-adding.v1 metadata' };
  }
  if (parsed.model_id !== modelId) {
    return {
      kind: 'unknown',
      raw,
      detail: `sentinel model_id "${parsed.model_id}" does not match directory "${modelId}"`,
    };
  }
  return { kind: 'metadata', metadata: parsed, raw };
}

export async function classifyIncompleteModelState(
  modelId: string,
  pidIsLive: PidLivenessCheck = isPidLive,
): Promise<IncompleteModelState | null> {
  if (!isValidModelId(modelId)) return null;
  const dir = modelDir(modelId);
  try {
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  const sentinel = await readAddingSentinel(modelId);
  if (sentinel.kind === 'metadata' || sentinel.kind === 'legacy-pid') {
    const pid = sentinel.kind === 'metadata' ? sentinel.metadata.pid : sentinel.pid;
    const provider = sentinel.kind === 'metadata' ? sentinel.metadata.provider : parseModelId(modelId).provider;
    const modelName = sentinel.kind === 'metadata' ? sentinel.metadata.model_name : await readStoredModelName(modelId);
    const startedAt = sentinel.kind === 'metadata' ? sentinel.metadata.started_at : null;
    if (pidIsLive(pid)) {
      return {
        model_id: modelId,
        status: 'in_progress',
        detail: `kb models add is still running with pid ${pid}`,
        pid,
        provider,
        model_name: modelName,
        started_at: startedAt,
        recovery_command: null,
      };
    }
    return {
      model_id: modelId,
      status: 'stale_interrupted',
      detail: `previous kb models add writer pid ${pid} is no longer running`,
      pid,
      provider,
      model_name: modelName,
      started_at: startedAt,
      recovery_command: modelName === null ? null : `kb models add ${provider} ${modelName} --recover --yes`,
    };
  }

  if (sentinel.kind === 'unknown') {
    return {
      model_id: modelId,
      status: 'unknown',
      detail: sentinel.detail,
      pid: null,
      provider: null,
      model_name: null,
      started_at: null,
      recovery_command: null,
    };
  }

  if (await isRegisteredModel(modelId)) return null;
  return {
    model_id: modelId,
    status: 'unknown',
    detail: 'model directory is incomplete and has no .adding sentinel',
    pid: null,
    provider: null,
    model_name: await readStoredModelName(modelId),
    started_at: null,
    recovery_command: null,
  };
}

export async function listIncompleteModelStates(): Promise<IncompleteModelState[]> {
  let entries: string[];
  try {
    entries = await fsp.readdir(MODELS_DIR);
  } catch {
    return [];
  }
  const states: IncompleteModelState[] = [];
  for (const entry of entries) {
    if (!isValidModelId(entry)) continue;
    const state = await classifyIncompleteModelState(entry);
    if (state !== null) states.push(state);
  }
  return states.sort((a, b) => a.model_id.localeCompare(b.model_id));
}

function isAddingSentinelMetadata(value: unknown): value is AddingSentinelMetadata {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<AddingSentinelMetadata>;
  return candidate.schema_version === ADDING_SENTINEL_SCHEMA_VERSION
    && typeof candidate.model_id === 'string'
    && isValidModelId(candidate.model_id)
    && isEmbeddingProvider(candidate.provider)
    && typeof candidate.model_name === 'string'
    && candidate.model_name.trim().length > 0
    && Number.isSafeInteger(candidate.pid)
    && typeof candidate.pid === 'number'
    && candidate.pid > 0
    && typeof candidate.started_at === 'string'
    && !Number.isNaN(Date.parse(candidate.started_at));
}

function isEmbeddingProvider(value: unknown): value is EmbeddingProvider {
  return value === 'ollama' || value === 'openai' || value === 'huggingface';
}

function isPidLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Read helpers.
// ---------------------------------------------------------------------------

/** Read the model name recorded for `modelId`. Returns null when absent or empty. */
export async function readStoredModelName(modelId: string): Promise<string | null> {
  try {
    const trimmed = (await fsp.readFile(modelNameFilePath(modelId), 'utf-8')).trim();
    return trimmed === '' ? null : trimmed;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

export async function readStoredIndexType(modelId: string): Promise<SearchIndexType> {
  try {
    return resolveIndexType(await fsp.readFile(indexTypeFilePath(modelId), 'utf-8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'flat';
    throw err;
  }
}

export async function writeIndexTypeAtomic(modelId: string, indexType: SearchIndexType): Promise<void> {
  const target = indexTypeFilePath(modelId);
  await writeFileAtomicDurable(target, `${indexType}\n`);
}

/**
 * A model is REGISTERED iff: (1) `models/<id>/` exists, (2) `model_name.txt`
 * is present (proves the directory is not just an empty `mkdir`), (3) NO
 * `.adding` sentinel (prevents adopting a half-built model from an interrupted
 * `kb models add`). Single-source predicate for `kb models list`,
 * `list_models` MCP tool, `resolveActiveModel`, and migration scans.
 */
export async function isRegisteredModel(modelId: string): Promise<boolean> {
  if (!isValidModelId(modelId)) return false;
  const dir = modelDir(modelId);
  try {
    const st = await fsp.stat(dir);
    if (!st.isDirectory()) return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
  // Has non-empty model_name.txt?
  if ((await readStoredModelName(modelId)) === null) return false;
  // No .adding sentinel? (exists → mid-add → not registered)
  return !(await pathExists(addingSentinelPath(modelId)));
}

// ---------------------------------------------------------------------------
// active.txt — atomic writer (single-writer invariant), robust reader.
// ---------------------------------------------------------------------------

/**
 * Atomic write of active.txt via tmp+rename. FOUR permitted callers, asserted
 * by a grep-based Jest test:
 *   1. `FaissIndexManager.bootstrapLayout` — when migrating 0.2.x layout.
 *   2. `cli-models.ts:setActive` — explicit operator command.
 *   3. `cli-models.ts:add` — only when active.txt is absent (fresh-install).
 *   4. `registerFirstModelIfPristine` — first-run registration (issue #1178).
 *
 * `updateIndex`, the trigger watcher, and `kb models remove` MUST NOT call.
 */
export async function writeActiveModelAtomic(modelId: string): Promise<void> {
  if (!isValidModelId(modelId)) {
    throw new Error(`Refusing to write invalid model_id "${modelId}" to active.txt`);
  }
  await fsp.mkdir(FAISS_INDEX_PATH, { recursive: true });
  await writeFileAtomicDurable(ACTIVE_FILE, modelId);
}

/**
 * Issue #1178 — first-run registration. Registers `modelId` (writes
 * `model_name.txt`) and pins it in `active.txt`, but ONLY when the install is
 * pristine: no `active.txt` content, no registered model, and no incomplete
 * (`.adding`) model directory. Returns true when it registered the model.
 * Never touches an existing model, so paid re-embedding stays an explicit act
 * (`kb models add`) for every model after the first.
 */
export async function registerFirstModelIfPristine(modelId: string, modelName: string): Promise<boolean> {
  if (!isValidModelId(modelId) || modelName.trim() === '') return false;
  // Unlocked fast path: avoid acquiring the root write lock (and emitting a
  // write_lock log event) on every initialized read that checks registration.
  if ((await readActiveRaw()).kind !== 'absent') return false;
  return withWriteLock(FAISS_INDEX_PATH, async () => {
    if ((await readActiveRaw()).kind !== 'absent') return false;
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(MODELS_DIR);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // Any existing model directory (registered, mid-add, or partial same-id)
    // means this is not a first run; leave it to the explicit commands.
    if (entries.some((e) => isValidModelId(e))) return false;
    if (await isRegisteredModel(modelId)) return false;
    if (await pathExists(addingSentinelPath(modelId))) return false;
    await fsp.mkdir(modelDir(modelId), { recursive: true });
    await writeFileAtomicDurable(modelNameFilePath(modelId), modelName);
    await writeActiveModelAtomic(modelId);
    return true;
  });
}

export async function activeFileExists(): Promise<boolean> {
  return pathExists(ACTIVE_FILE);
}

export interface ActiveReadResult {
  kind: 'absent' | 'empty' | 'malformed' | 'valid';
  modelId?: string;
  rawHex?: string;
}

/** internal helper — kept in storage-layout; resolution calls it. */
export async function readActiveRaw(): Promise<ActiveReadResult> {
  let raw: string;
  try {
    raw = await fsp.readFile(ACTIVE_FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw err;
  }
  // Strip BOM (round-1 failure F3) — Windows editors prepend EF BB BF.
  let bytes = raw;
  if (bytes.charCodeAt(0) === 0xfeff) bytes = bytes.slice(1);
  // Strip CRLF artifacts (round-1 failure F2/F3).
  const trimmed = bytes.replace(/\r/g, '').trim();
  if (trimmed === '') return { kind: 'empty' };
  if (!isValidModelId(trimmed)) {
    // Hex-dump the original bytes (length-bounded) for the operator's debug.
    const buf = Buffer.from(raw, 'utf-8').subarray(0, 256);
    return { kind: 'malformed', rawHex: buf.toString('hex') };
  }
  return { kind: 'valid', modelId: trimmed };
}
