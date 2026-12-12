// Issue #1401 — deleted documents must stop surfacing in retrieval.
//
// Two cooperating pieces live here:
//
//  1. Refresh-time purge helpers (`findMissingSources`, `removeOrphanSidecars`)
//     used by `FaissIndexManager.updateIndex` to find vectors whose source
//     file is gone and to delete the per-file hash sidecar / chunk manifest
//     that outlived the file.
//
//  2. A query-time safety net (`DeadSourceGuard`) that drops retrieval hits
//     whose source file no longer exists, so a deleted document is hidden the
//     moment the file is gone, before any refresh has had a chance to purge it.
//
// Why a stat cache and not a tombstone set for (2). A tombstone written by
// `delete_document` and by refresh only covers deletes that go through this
// server; the common case is a file removed out-of-band (editor, `git rm`,
// sync client), which no tombstone would see until the next refresh. A
// tombstone would also need cross-process persistence (the CLI, the daemon and
// the MCP server are separate processes) and explicit invalidation when a file
// is re-created. A stat per *unique source in the candidate set*, cached for a
// second or two, needs no state, covers every deletion path, and costs
// microseconds: a query surfaces at most a few dozen distinct sources.

import * as fsp from 'fs/promises';
import * as path from 'path';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { mapBounded } from './bounded-concurrency.js';
import { KNOWN_INDEX_LEDGER_FILES } from './index-ledger-files.js';
import { withSidecarLock } from './write-lock.js';
import { logger } from './logger.js';

const CHUNK_MANIFEST_SUFFIX = '.chunks.json';
const SHA256_HEX = /^[0-9a-f]{64}$/i;
/** Other top-level, non-sidecar files that live in `<kb>/.index/`. */
const NON_SIDECAR_INDEX_FILES: ReadonlySet<string> = new Set([
  'remember-suggest-heading-cache.json',
]);

/** True for ENOENT / ENOTDIR: the path is definitively not there. */
function isGoneError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * A source path is only eligible for deletion checks when it is an absolute
 * path inside the knowledge-base root. Anything else (a fixture, a path from
 * a previous root) cannot be judged by a stat and is treated as live.
 */
export function isCheckableSource(
  source: unknown,
  rootDir: string = KNOWLEDGE_BASES_ROOT_DIR,
): source is string {
  if (typeof source !== 'string' || source.length === 0) return false;
  if (!path.isAbsolute(source)) return false;
  const relative = path.relative(rootDir, source);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function sourceIsGone(source: string): Promise<boolean> {
  try {
    await fsp.stat(source);
    return false;
  } catch (error: unknown) {
    // Permission errors, EIO, etc. say nothing about deletion: fail open.
    return isGoneError(error);
  }
}

/**
 * Return the subset of `sources` whose file no longer exists. Sources that
 * are not checkable (see `isCheckableSource`) are never reported missing.
 */
export async function findMissingSources(
  sources: Iterable<string>,
  concurrency: number,
  rootDir: string = KNOWLEDGE_BASES_ROOT_DIR,
): Promise<Set<string>> {
  const unique = [...new Set(sources)].filter((source) => isCheckableSource(source, rootDir));
  const missing = new Set<string>();
  await mapBounded(unique, concurrency, async (source) => {
    if (await sourceIsGone(source)) missing.add(source);
  });
  return missing;
}

async function walkFiles(dir: string, out: string[]): Promise<void> {
  let entries: import('fs').Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error: unknown) {
    if (isGoneError(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

async function looksLikeHashSidecar(filePath: string): Promise<boolean> {
  try {
    const handle = await fsp.open(filePath, 'r');
    try {
      const buffer = Buffer.alloc(80);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return SHA256_HEX.test(buffer.subarray(0, bytesRead).toString('utf-8').trim());
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fsp.stat(filePath);
    return true;
  } catch (error: unknown) {
    // Only a definitive "not there" counts as absent.
    return !isGoneError(error);
  }
}

/**
 * Remove per-file hash sidecars and chunk manifests under `<kbPath>/.index/`
 * whose source file no longer exists. Ledgers and other top-level state files
 * are never touched, and a hash sidecar is recognised by content (a bare
 * SHA-256) so an unknown file is left alone. Idempotent, so it doubles as the
 * recovery step when a previous refresh crashed after saving the index but
 * before removing sidecars. Returns the removed sidecar paths.
 */
export async function removeOrphanSidecars(kbPath: string): Promise<string[]> {
  const indexDir = path.join(kbPath, '.index');
  const files: string[] = [];
  await walkFiles(indexDir, files);
  if (files.length === 0) return [];

  const removed: string[] = [];
  await withSidecarLock(async () => {
    for (const filePath of files) {
      const relative = path.relative(indexDir, filePath);
      const base = path.basename(filePath);
      if (!relative.includes(path.sep)) {
        if (KNOWN_INDEX_LEDGER_FILES.has(base) || NON_SIDECAR_INDEX_FILES.has(base)) continue;
      }
      const isManifest = base.endsWith(CHUNK_MANIFEST_SUFFIX);
      // `a.chunks.json` is the manifest of `a`, but could also be the hash
      // sidecar of a source literally named `a.chunks.json`. Keep it if either
      // source exists.
      if (await exists(path.join(kbPath, relative))) continue;
      if (isManifest) {
        if (await exists(path.join(kbPath, relative.slice(0, -CHUNK_MANIFEST_SUFFIX.length)))) {
          continue;
        }
      } else if (!(await looksLikeHashSidecar(filePath))) {
        continue;
      }
      try {
        await fsp.rm(filePath, { force: true });
        removed.push(filePath);
      } catch (error: unknown) {
        logger.warn(
          `Could not remove orphan sidecar ${filePath}: ${(error as Error).message}`,
        );
      }
    }
  });
  return removed;
}

export interface DeadSourceGuardOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  rootDir?: string;
}

const DEFAULT_GUARD_TTL_MS = 1000;
const DEFAULT_GUARD_MAX_ENTRIES = 4096;

/**
 * Query-time filter that hides hits whose source file no longer exists.
 * Verdicts are cached for `ttlMs` so a burst of queries stats each distinct
 * source once; the cache is bounded and simply reset when full.
 */
export class DeadSourceGuard {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly rootDir: string | undefined;
  private readonly verdicts = new Map<string, { gone: boolean; at: number }>();

  constructor(options: DeadSourceGuardOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_GUARD_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_GUARD_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
    this.rootDir = options.rootDir;
  }

  /** Sources (from `sources`) whose file is gone. */
  async deadSources(sources: Iterable<unknown>): Promise<Set<string>> {
    const rootDir = this.rootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
    const now = this.now();
    const dead = new Set<string>();
    const toCheck: string[] = [];
    for (const source of new Set(sources)) {
      if (!isCheckableSource(source, rootDir)) continue;
      const cached = this.verdicts.get(source);
      if (cached !== undefined && now - cached.at < this.ttlMs) {
        if (cached.gone) dead.add(source);
      } else {
        toCheck.push(source);
      }
    }
    if (toCheck.length > 0) {
      if (this.verdicts.size + toCheck.length > this.maxEntries) this.verdicts.clear();
      const verdicts = await Promise.all(toCheck.map((source) => sourceIsGone(source)));
      toCheck.forEach((source, i) => {
        this.verdicts.set(source, { gone: verdicts[i], at: now });
        if (verdicts[i]) dead.add(source);
      });
    }
    return dead;
  }

  /** Drop rows whose `metadata.source` file is gone. */
  async filterLive<T extends { metadata?: unknown }>(rows: readonly T[]): Promise<T[]> {
    const dead = await this.deadSources(
      rows.map((row) => (row.metadata as { source?: unknown } | undefined)?.source),
    );
    if (dead.size === 0) return rows as T[];
    return rows.filter(
      (row) => !dead.has((row.metadata as { source?: string } | undefined)?.source as string),
    );
  }

  clear(): void {
    this.verdicts.clear();
  }
}

/** Process-wide guard shared by dense and lexical retrieval. */
export const deadSourceGuard = new DeadSourceGuard();
