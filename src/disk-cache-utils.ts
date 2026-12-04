import fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { logger } from './logger.js';

/**
 * How many writes may land between full-directory reconciliation scans.
 * Shared across disk-tiered caches so incremental byte-total drift stays
 * identically bounded.
 */
export const DISK_SIZE_RECONCILE_INTERVAL = 64;

const DEFAULT_LRU_TOUCH_MAP_MAX = 4096;

export interface DiskWriteResult {
  previousSize: number;
  size: number;
}

export interface DiskEntryFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Minimal insertion-ordered LRU map with bounded capacity.
 * A non-positive `maxEntries` disables storage (no-op `set`).
 */
export class LruMap<K, V> {
  private readonly values = new Map<K, V>();

  constructor(private readonly maxEntries: number) {}

  get size(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  has(key: K): boolean {
    return this.values.has(key);
  }

  delete(key: K): boolean {
    return this.values.delete(key);
  }

  get(key: K): V | undefined {
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    this.values.delete(key);
    this.values.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.maxEntries <= 0) return;
    if (this.values.has(key)) this.values.delete(key);
    this.values.set(key, value);
    while (this.values.size > this.maxEntries) {
      const oldest = this.values.keys().next().value as K | undefined;
      if (oldest === undefined) break;
      this.values.delete(oldest);
    }
  }
}

export interface DiskTieredJsonCacheOptions {
  cacheRoot: string;
  diskMaxBytes: number;
  label: string;
  /**
   * Minimum ms between mtime bumps per disk entry on read hits.
   * Defaults to 0 (touch on every read hit).
   */
  touchWindowMs?: number;
  reconcileInterval?: number;
}

/**
 * Shared synchronous sharded JSON disk-tier helper for hot-path caches
 * (rerank-score and query-decomposition caches).
 *
 * Design invariants:
 * - Lazy disk-size reconciliation: never scans the filesystem in the constructor.
 * - Transient fs read errors return `null` without deleting the cache entry.
 * - Corrupt JSON, JSON `null`/non-objects, or schema validation failures
 *   increment `corruptions`, unlink the corrupt entry, and invalidate the
 *   incremental byte total.
 * - Writes use atomic temp-file + rename with best-effort temp cleanup.
 */
export class DiskTieredJsonCache<TRecord> {
  private readonly cacheRoot: string;
  private readonly diskMaxBytes: number;
  private readonly label: string;
  private readonly touchWindowMs: number;
  private readonly reconcileInterval: number;
  private readonly lruTouches = new LruMap<string, number>(DEFAULT_LRU_TOUCH_MAP_MAX);
  private diskBytes: number | undefined;
  private writesSinceReconcile = 0;
  private _writes = 0;
  private _corruptions = 0;

  constructor(options: DiskTieredJsonCacheOptions) {
    this.cacheRoot = options.cacheRoot;
    this.diskMaxBytes = options.diskMaxBytes;
    this.label = options.label;
    this.touchWindowMs = options.touchWindowMs ?? 0;
    this.reconcileInterval = options.reconcileInterval ?? DISK_SIZE_RECONCILE_INTERVAL;
  }

  get writes(): number {
    return this._writes;
  }

  get corruptions(): number {
    return this._corruptions;
  }

  entryPath(key: string): string {
    return path.join(this.cacheRoot, key.slice(0, 2), `${key}.json`);
  }

  readEntry<TValidated>(
    key: string,
    validate: (parsed: Record<string, unknown>) => TValidated | null,
  ): TValidated | null {
    const file = this.entryPath(key);
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf-8');
    } catch {
      // A read failure (ENOENT, EACCES, EBUSY, EMFILE, ...) may be missing or
      // transient; never delete a potentially valid entry on read error.
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      this.recordCorrupt(file);
      return null;
    }

    if (!isPlainJsonObject(parsed)) {
      this.recordCorrupt(file);
      return null;
    }

    const validated = validate(parsed);
    if (validated === null) {
      this.recordCorrupt(file);
      return null;
    }

    this.touchMtimeBestEffort(file);
    return validated;
  }

  writeEntry(key: string, record: TRecord): boolean {
    try {
      const write = this.writeFileAtomicSync(key, record);
      this._writes += 1;
      this.applyDiskWrite(write);
      this.enforceDiskLimit();
      return true;
    } catch (err) {
      this.diskBytes = undefined;
      logger.warn(`${this.label} write skipped: ${(err as Error).message}`);
      return false;
    }
  }

  diskSizeBytes(): number {
    if (this.diskBytes === undefined) {
      this.diskBytes = this.reconcileDiskSize();
    }
    return this.diskBytes ?? 0;
  }

  private touchMtimeBestEffort(file: string): void {
    const now = Date.now();
    if (this.touchWindowMs > 0) {
      const lastTouch = this.lruTouches.get(file) ?? 0;
      if (now - lastTouch < this.touchWindowMs) return;
    }
    try {
      fs.utimesSync(file, new Date(now), new Date(now));
      if (this.touchWindowMs > 0) {
        this.lruTouches.set(file, now);
      }
    } catch {
      // A missing/locked file is fine to ignore.
    }
  }

  private writeFileAtomicSync(key: string, record: TRecord): DiskWriteResult {
    const file = this.entryPath(key);
    const previousSize = fileSizeIfPresentSync(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const serialized = `${JSON.stringify(record)}\n`;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, serialized, 'utf-8');
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort temp cleanup
      }
      throw err;
    }
    return { previousSize, size: Buffer.byteLength(serialized, 'utf-8') };
  }

  private recordCorrupt(file: string): void {
    this._corruptions += 1;
    this.diskBytes = undefined;
    try {
      fs.unlinkSync(file);
    } catch {
      // best-effort cleanup of corrupt file
    }
  }

  private applyDiskWrite(write: DiskWriteResult): void {
    if (this.diskBytes !== undefined) {
      this.diskBytes += write.size - write.previousSize;
    }
    this.writesSinceReconcile += 1;
  }

  private enforceDiskLimit(): void {
    if (this.diskMaxBytes <= 0) return;
    if (this.diskBytes === undefined || this.writesSinceReconcile >= this.reconcileInterval) {
      this.diskBytes = this.reconcileDiskSize();
    }
    if (this.diskBytes === undefined || this.diskBytes <= this.diskMaxBytes) return;

    const files = listJsonEntryFilesSync(this.cacheRoot);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    files.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const file of files) {
      if (total <= this.diskMaxBytes) break;
      try {
        fs.unlinkSync(file.path);
        total -= file.size;
      } catch {
        // another process may already have removed or locked it
      }
    }
    this.diskBytes = total;
    this.writesSinceReconcile = 0;
  }

  private reconcileDiskSize(): number | undefined {
    try {
      const total = listJsonEntryFilesSync(this.cacheRoot).reduce((sum, file) => sum + file.size, 0);
      this.writesSinceReconcile = 0;
      return total;
    } catch (err) {
      logger.warn(`${this.label} size reconciliation skipped: ${(err as Error).message}`);
      return undefined;
    }
  }
}

export function fileSizeIfPresentSync(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

export async function fileSizeIfPresentAsync(file: string): Promise<number> {
  try {
    return (await fsp.stat(file)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

export async function evictOldestFilesAsync(
  files: DiskEntryFile[],
  maxBytes: number,
  onRemoved?: (file: DiskEntryFile) => Promise<void>,
): Promise<number> {
  let total = files.reduce((sum, file) => sum + file.size, 0);
  files.sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const file of files) {
    if (total <= maxBytes) break;
    const removed = await fsp.unlink(file.path).then(
      () => true,
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT',
    );
    if (!removed) continue;
    if (onRemoved !== undefined) {
      await onRemoved(file);
    }
    total -= file.size;
  }
  return total;
}

export function listJsonEntryFilesSync(root: string): DiskEntryFile[] {
  const out: DiskEntryFile[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const st = fs.statSync(child);
        out.push({ path: child, size: st.size, mtimeMs: st.mtimeMs });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  };
  walk(root);
  return out;
}
