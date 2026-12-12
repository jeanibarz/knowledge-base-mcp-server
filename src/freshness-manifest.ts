import * as crypto from 'crypto';
import { constants as fsConstants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  INGEST_EXCLUDE_PATHS,
  INGEST_EXTRA_EXTENSIONS,
} from './config/ingest.js';
import {
  KNOWLEDGE_BASES_ROOT_DIR,
} from './config/paths.js';
import { INGEST_BASE_EXTENSIONS } from './ingest-filter.js';
import { enumerateIngestableKbFiles, listKnowledgeBases } from './kb-fs.js';
import { writeFileAtomicDurable } from './file-utils.js';

export const FRESHNESS_MANIFEST_SCHEMA_VERSION = 'kb.freshness-manifest.v1';
export const FRESHNESS_MANIFEST_FILE = 'freshness.json';
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface FreshnessManifestFilterConfig {
  baseExtensions?: readonly string[];
  extraExtensions: readonly string[];
  excludePaths: readonly string[];
}

export interface FreshnessManifestKbEntry {
  file_count: number;
  sidecar_count: number;
  modified_files: number;
  new_files: number;
  last_scan_at: string;
}

export interface FreshnessManifest {
  schema_version: typeof FRESHNESS_MANIFEST_SCHEMA_VERSION;
  model_id: string;
  kb_root: string;
  index_mtime: string;
  index_mtime_ms: number;
  filter_hash: string;
  filter: {
    base_extensions: string[];
    extra_extensions: string[];
    exclude_paths: string[];
  };
  complete: boolean;
  kbs: Record<string, FreshnessManifestKbEntry>;
}

export interface WriteFreshnessManifestInput {
  modelId: string;
  modelDir: string;
  indexMtimeMs: number;
  kbRootDir?: string;
  filterConfig?: FreshnessManifestFilterConfig;
  /**
   * Issue #1345 — whether the index run that produced this manifest finished
   * without failures. Defaults to true so existing callers keep their
   * semantics; callers record `false` for partial runs so the record stays
   * truthful while still pinning the ingest-filter fingerprint.
   */
  complete?: boolean;
  now?: Date;
}

export interface ReadFreshnessManifestInput {
  modelId: string;
  modelDir: string;
  indexMtimeMs: number;
  kbRootDir?: string;
  filterConfig?: FreshnessManifestFilterConfig;
}

export function freshnessManifestPath(modelDir: string): string {
  return path.join(modelDir, FRESHNESS_MANIFEST_FILE);
}

export function computeFreshnessManifestFilterHash(
  config: FreshnessManifestFilterConfig = defaultFilterConfig(),
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(normalizeFilterConfig(config)))
    .digest('hex');
}

export async function writeFreshnessManifest(
  input: WriteFreshnessManifestInput,
): Promise<FreshnessManifest> {
  const kbRootDir = input.kbRootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
  const filterConfig = input.filterConfig ?? defaultFilterConfig();
  const normalizedFilter = normalizeFilterConfig(filterConfig);
  const filterHash = computeFreshnessManifestFilterHash(filterConfig);
  const indexMtime = new Date(input.indexMtimeMs).toISOString();
  const scanTime = (input.now ?? new Date()).toISOString();
  const kbs = await listKnowledgeBases(kbRootDir);
  const enumerations = await enumerateIngestableKbFiles(kbRootDir, kbs, {
    extraExtensions: normalizedFilter.extraExtensions,
    excludePaths: normalizedFilter.excludePaths,
  });
  const entries: Record<string, FreshnessManifestKbEntry> = {};

  for (const { kbName, kbPath, filePaths } of enumerations) {
    let modifiedFiles = 0;
    for (const filePath of filePaths) {
      try {
        const st = await fsp.stat(filePath);
        if (st.mtimeMs > input.indexMtimeMs) modifiedFiles += 1;
      } catch {
        // File vanished between enumeration and stat; ignore it.
      }
    }
    const sidecarCount = await countHashSidecarFiles(kbPath, filePaths);
    entries[kbName] = {
      file_count: filePaths.length,
      sidecar_count: sidecarCount,
      modified_files: modifiedFiles,
      new_files: Math.max(0, filePaths.length - sidecarCount),
      last_scan_at: scanTime,
    };
  }

  const manifest: FreshnessManifest = {
    schema_version: FRESHNESS_MANIFEST_SCHEMA_VERSION,
    model_id: input.modelId,
    kb_root: kbRootDir,
    index_mtime: indexMtime,
    index_mtime_ms: input.indexMtimeMs,
    filter_hash: filterHash,
    filter: {
      base_extensions: [...normalizedFilter.baseExtensions],
      extra_extensions: [...normalizedFilter.extraExtensions],
      exclude_paths: [...normalizedFilter.excludePaths],
    },
    complete: input.complete ?? true,
    kbs: entries,
  };

  await writeJsonAtomic(freshnessManifestPath(input.modelDir), manifest);
  return manifest;
}

/**
 * Issue #1345 / #1381 — discriminated freshness result. `filter_mismatch`
 * proves the committed index generation was built under a different ingest
 * filter; `root_mismatch` proves it was built for a different
 * `KNOWLEDGE_BASES_ROOT_DIR` (or model), so its vectors carry stale absolute
 * `source` paths. Both force a full rebuild. Every other failure to read or
 * match the manifest (missing, unreadable, malformed, mtime-stale) is
 * `unavailable` and must not be conflated with either.
 */
export type FreshnessManifestStatus =
  | 'fresh'
  | 'filter_mismatch'
  | 'root_mismatch'
  | 'unavailable';

export interface FreshnessManifestCheck {
  status: FreshnessManifestStatus;
  manifest: FreshnessManifest | null;
}

/**
 * Canonical form of a KB root for comparison: symlinks resolved when the path
 * exists, otherwise just absolute and without a trailing slash. Keeps
 * `/kb/`, `/kb` and a symlink to it from reading as different roots.
 */
async function canonicalKbRoot(dir: string): Promise<string> {
  try {
    return await fsp.realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

export async function checkFreshnessManifest(
  input: ReadFreshnessManifestInput,
): Promise<FreshnessManifestCheck> {
  let raw: string;
  try {
    raw = await fsp.readFile(freshnessManifestPath(input.modelDir), 'utf-8');
  } catch {
    return { status: 'unavailable', manifest: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unavailable', manifest: null };
  }
  if (!isFreshnessManifest(parsed)) {
    return { status: 'unavailable', manifest: null };
  }

  const kbRootDir = input.kbRootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
  if (
    parsed.model_id !== input.modelId ||
    (await canonicalKbRoot(parsed.kb_root)) !== (await canonicalKbRoot(kbRootDir))
  ) {
    return { status: 'root_mismatch', manifest: parsed };
  }
  const expectedFilterHash = computeFreshnessManifestFilterHash(
    input.filterConfig ?? defaultFilterConfig(),
  );
  if (parsed.filter_hash !== expectedFilterHash) {
    return { status: 'filter_mismatch', manifest: parsed };
  }
  if (Math.abs(parsed.index_mtime_ms - input.indexMtimeMs) >= 1) {
    return { status: 'unavailable', manifest: parsed };
  }
  return { status: 'fresh', manifest: parsed };
}

export async function readFreshnessManifest(
  input: ReadFreshnessManifestInput,
): Promise<FreshnessManifest | null> {
  const check = await checkFreshnessManifest(input);
  return check.status === 'fresh' ? check.manifest : null;
}

/** Count ingestable sources with an exact mirrored hash sidecar under `.index`. */
export async function countHashSidecarFiles(
  kbPath: string,
  filePaths: readonly string[],
): Promise<number> {
  let count = 0;
  for (const filePath of filePaths) {
    const relativePath = path.relative(kbPath, filePath);
    const sidecarPath = path.join(kbPath, '.index', relativePath);
    let handle: fsp.FileHandle | null = null;
    try {
      // Non-blocking open plus a bounded read keeps a FIFO or oversized
      // same-named metadata file from hanging or inflating freshness scans.
      handle = await fsp.open(sidecarPath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== 64) continue;

      const buffer = Buffer.alloc(64);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === buffer.length && SHA256_HEX_PATTERN.test(buffer.toString('utf-8'))) {
        count += 1;
      }
    } catch {
      // Missing or unreadable hash sidecars do not represent indexed sources.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return count;
}

function defaultFilterConfig(): FreshnessManifestFilterConfig {
  return {
    baseExtensions: INGEST_BASE_EXTENSIONS,
    extraExtensions: INGEST_EXTRA_EXTENSIONS,
    excludePaths: INGEST_EXCLUDE_PATHS,
  };
}

function normalizeFilterConfig(
  config: FreshnessManifestFilterConfig,
): { baseExtensions: string[]; extraExtensions: string[]; excludePaths: string[] } {
  return {
    baseExtensions: [...(config.baseExtensions ?? INGEST_BASE_EXTENSIONS)],
    extraExtensions: [...config.extraExtensions],
    excludePaths: [...config.excludePaths],
  };
}

function isFreshnessManifest(value: unknown): value is FreshnessManifest {
  if (!isRecord(value)) return false;
  if (value.schema_version !== FRESHNESS_MANIFEST_SCHEMA_VERSION) return false;
  if (typeof value.model_id !== 'string') return false;
  if (typeof value.kb_root !== 'string') return false;
  if (typeof value.index_mtime !== 'string') return false;
  if (typeof value.index_mtime_ms !== 'number') return false;
  if (typeof value.filter_hash !== 'string') return false;
  if (!isRecord(value.filter)) return false;
  if (!isStringArray(value.filter.base_extensions)) return false;
  if (!isStringArray(value.filter.extra_extensions)) return false;
  if (!isStringArray(value.filter.exclude_paths)) return false;
  if (typeof value.complete !== 'boolean') return false;
  if (!isRecord(value.kbs)) return false;
  return Object.values(value.kbs).every(isFreshnessManifestKbEntry);
}

function isFreshnessManifestKbEntry(value: unknown): value is FreshnessManifestKbEntry {
  if (!isRecord(value)) return false;
  return (
    isNonNegativeInteger(value.file_count) &&
    isNonNegativeInteger(value.sidecar_count) &&
    isNonNegativeInteger(value.modified_files) &&
    isNonNegativeInteger(value.new_files) &&
    typeof value.last_scan_at === 'string'
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function writeJsonAtomic(targetPath: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  await writeFileAtomicDurable(targetPath, `${JSON.stringify(value, null, 2)}\n`);
}
