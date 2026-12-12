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
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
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

/** A KB directory is healthy when it exists and is a directory (stat follows symlinks). */
async function kbDirIsHealthy(kbDir: string): Promise<boolean> {
  try {
    return (await fsp.stat(kbDir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Return the subset of `sources` whose file no longer exists. Sources that
 * are not checkable (see `isCheckableSource`) are never reported missing.
 *
 * A vanished KB directory (renamed, unmounted, replaced by a file, dangling
 * symlink) says nothing about its files, so sources of such a KB, and of any
 * KB in `excludeKbs` (e.g. enumeration failed this run), are never reported:
 * purging them would drop vectors that come back with the directory.
 */
export async function findMissingSources(
  sources: Iterable<string>,
  concurrency: number,
  rootDir: string = KNOWLEDGE_BASES_ROOT_DIR,
  excludeKbs: ReadonlySet<string> = new Set(),
): Promise<Set<string>> {
  const unique = [...new Set(sources)].filter((source) => isCheckableSource(source, rootDir));
  const kbOf = (source: string): string => path.relative(rootDir, source).split(path.sep)[0];
  const kbHealth = new Map<string, boolean>();
  for (const kb of new Set(unique.map(kbOf))) {
    kbHealth.set(kb, !excludeKbs.has(kb) && (await kbDirIsHealthy(path.join(rootDir, kb))));
  }
  const missing = new Set<string>();
  await mapBounded(
    unique.filter((source) => kbHealth.get(kbOf(source)) === true),
    concurrency,
    async (source) => {
      if (await sourceIsGone(source)) missing.add(source);
    },
  );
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
 * whose source file no longer exists AND whose vectors are gone from the index
 * (`isIndexed(absoluteSource)` is false). Keeping sidecars of sources that
 * still have vectors means a purge that did not happen (source outside the
 * root, chunks untagged for a scoped refresh) is never silenced.
 * Ledgers and other top-level state files are never touched, and a hash
 * sidecar is recognised by content (a bare SHA-256). Nothing is removed when
 * the KB directory itself is not a healthy directory. Idempotent, so it also
 * finishes the job after a crash between the index save and this cleanup.
 * Returns the removed sidecar paths.
 */
export async function removeOrphanSidecars(
  kbPath: string,
  isIndexed: (absoluteSource: string) => boolean = () => false,
): Promise<string[]> {
  if (!(await kbDirIsHealthy(kbPath))) return [];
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
      // source exists or still has vectors.
      const candidates = [relative];
      if (isManifest) candidates.push(relative.slice(0, -CHUNK_MANIFEST_SUFFIX.length));
      let keep = false;
      for (const candidate of candidates) {
        const source = path.join(kbPath, candidate);
        if (isIndexed(source) || (await exists(source))) {
          keep = true;
          break;
        }
      }
      if (keep) continue;
      if (!isManifest && !(await looksLikeHashSidecar(filePath))) continue;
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
/** Concurrent stats per query; a hung mount can stall at most this many. */
const GUARD_STAT_CONCURRENCY = 16;
/** Rows verified per round in `filterLiveRows`. */
const GUARD_CHUNK = 32;
/** At most this many uncached stats per call; cached verdicts are free. */
const GUARD_MAX_STATS_PER_CALL = 512;
/**
 * A stat slower than this is treated as "alive" (fail open): the one deliberate
 * exception to the guard failing closed, so a hung mount cannot stall retrieval.
 * Caveat: the timeout abandons the promise, not the syscall. `fs.stat` runs on
 * the libuv threadpool (4 threads by default), so up to GUARD_STAT_CONCURRENCY
 * stats hung on a dead NFS/FUSE mount can occupy every thread until the kernel
 * gives up, delaying other file I/O in the process. Verdicts are cached, which
 * limits repeats, but the exposure is real.
 */
const GUARD_STAT_TIMEOUT_MS = 2000;

async function sourceIsGoneBounded(source: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), GUARD_STAT_TIMEOUT_MS);
    timer.unref();
  });
  try {
    return await Promise.race([sourceIsGone(source), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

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

  /**
   * Classify `sources`. `dead` are verified gone. `unverified` are checkable
   * sources past the per-call stat budget: they fail CLOSED, so callers drop
   * them (and keep widening the window) rather than return a result that was
   * never checked. Rows arrive in rank order, so the budget goes to the
   * best-ranked sources first, and verdicts cached by earlier calls (each
   * widening rung re-checks the same prefix) cost nothing.
   */
  async check(
    sources: Iterable<unknown>,
    statBudget: number = GUARD_MAX_STATS_PER_CALL,
  ): Promise<{ dead: Set<string>; unverified: Set<string>; used: number }> {
    const rootDir = this.rootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
    const now = this.now();
    const dead = new Set<string>();
    const unverified = new Set<string>();
    const toCheck: string[] = [];
    for (const source of new Set(sources)) {
      if (!isCheckableSource(source, rootDir)) continue;
      const cached = this.verdicts.get(source);
      if (cached !== undefined && now - cached.at < this.ttlMs) {
        if (cached.gone) dead.add(source);
      } else if (toCheck.length < statBudget) {
        toCheck.push(source);
      } else {
        unverified.add(source);
      }
    }
    if (toCheck.length > 0) {
      const verdicts = await mapBounded(toCheck, GUARD_STAT_CONCURRENCY, sourceIsGoneBounded);
      toCheck.forEach((source, i) => {
        this.verdicts.delete(source);
        this.verdicts.set(source, { gone: verdicts[i], at: now });
        if (verdicts[i]) dead.add(source);
      });
      // Hard bound: evict the oldest verdicts (Map keeps insertion order).
      while (this.verdicts.size > this.maxEntries) {
        const oldest = this.verdicts.keys().next();
        if (oldest.done) break;
        this.verdicts.delete(oldest.value);
      }
    }
    return { dead, unverified, used: toCheck.length };
  }

  /**
   * Keep the rows whose source is verified live, in rank order, stopping once
   * `want` live rows are found. Rows are verified in chunks so a query that
   * needs few rows stats few files. The per-call budget covers all chunks; once
   * it is spent, uncached rows are dropped (`dropped` is set), never returned
   * unverified. `dropped` is also set for rows whose file is gone, so callers
   * know to widen their window.
   *
   * The 2 s per-stat timeout is the one deliberate exception to fail-closed: a
   * hung mount must not stall retrieval, so a timed-out stat counts as live.
   */
  async filterLiveRows<T>(
    rows: readonly T[],
    want: number,
    sourceOf: (row: T) => unknown,
  ): Promise<{ rows: T[]; dropped: boolean }> {
    const out: T[] = [];
    let dropped = false;
    let budget = GUARD_MAX_STATS_PER_CALL;
    for (let i = 0; i < rows.length && out.length < want; i += GUARD_CHUNK) {
      const chunk = rows.slice(i, i + GUARD_CHUNK);
      const { dead, unverified, used } = await this.check(chunk.map(sourceOf), budget);
      budget -= used;
      for (const row of chunk) {
        const source = sourceOf(row) as string;
        if (dead.has(source) || unverified.has(source)) dropped = true;
        else out.push(row);
      }
    }
    return { rows: out, dropped };
  }

  /** Sources that must not be returned: verified gone, or not verifiable in budget. */
  async deadSources(sources: Iterable<unknown>): Promise<Set<string>> {
    const { dead, unverified } = await this.check(sources);
    return new Set([...dead, ...unverified]);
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

  /** Drop any cached verdict for `source` so mutations take effect immediately. */
  invalidate(source: string): void {
    this.verdicts.delete(source);
  }

  clear(): void {
    this.verdicts.clear();
  }
}

/** Process-wide guard shared by dense and lexical retrieval. */
export const deadSourceGuard = new DeadSourceGuard();
