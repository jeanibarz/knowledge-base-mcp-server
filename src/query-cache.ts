import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';
import {
  FAISS_INDEX_PATH,
} from './config/paths.js';
import {
  KB_QUERY_CACHE_DISK_MAX_BYTES,
  KB_QUERY_CACHE_ENABLED,
  KB_QUERY_CACHE_LRU_MAX,
  KB_QUERY_CACHE_SINGLE_FLIGHT,
} from './config/cache.js';
import {
  DISK_SIZE_RECONCILE_INTERVAL,
  LruMap,
  evictOldestFilesAsync,
  fileSizeIfPresentAsync,
  isPlainJsonObject,
  type DiskEntryFile,
  type DiskWriteResult,
} from './disk-cache-utils.js';
import { pathExists } from './file-utils.js';
import { logger } from './logger.js';
import { isValidModelId } from './model-id.js';

export const QUERY_CACHE_SCHEMA_VERSION = 'kb-query-cache.v1';

export type QueryCacheLookupStatus = 'hit_l1' | 'hit_disk' | 'miss' | 'bypass' | 'disabled';
export type QueryCacheOutcome = 'memory_hit' | 'disk_hit' | 'miss' | 'bypass' | 'disabled';

export interface QueryCacheTelemetry {
  enabled: boolean;
  outcome: QueryCacheOutcome;
  model_id: string;
  elapsed_ms: number;
}

export interface QueryCacheStats {
  hits: number;
  misses: number;
  hit_ratio: number;
  l1_hits: number;
  disk_hits: number;
  bypasses: number;
  /**
   * Concurrent identical cache misses that were deduplicated onto one in-flight
   * embed by single-flight coalescing (KB_QUERY_CACHE_SINGLE_FLIGHT). Each count
   * is a provider embed call that coalescing saved; only non-owning (coalesced)
   * callers are counted, never the owner that performs the embed.
   */
  coalesced?: number;
  writes: number;
  corruptions: number;
  l1_size: number;
  disk_size_bytes: number;
  /** Coarse workflow-boundary outcomes; detailed L1/disk values remain above. */
  outcomes?: {
    hit: number;
    miss: number;
    not_applicable: number;
  };
}

interface QueryCacheRecord {
  embedding: number[];
  status: QueryCacheLookupStatus;
  telemetry: QueryCacheTelemetry;
}

export interface QueryCacheOptions {
  indexPath?: string;
  enabled?: boolean;
  lruMax?: number;
  diskMaxBytes?: number;
  singleFlight?: boolean;
}

interface CacheMeta {
  schema_version: typeof QUERY_CACHE_SCHEMA_VERSION;
  model_id: string;
  dim: number;
  created_at: string;
  vector_sha256?: string;
  /** Content-addressed vector filename swapped atomically via meta.json (#1569). */
  vector_file?: string;
}

export class QueryEmbeddingCache {
  private readonly indexPath: string;
  private readonly enabled: boolean;
  private readonly diskMaxBytes: number;
  private readonly singleFlight: boolean;
  private readonly l1: LruMap<string, number[]>;
  private readonly inFlight = new Map<string, Promise<number[]>>();
  private diskWriteQueue: Promise<void> = Promise.resolve();
  private diskBytes: number | undefined;
  private diskSizeInitialization: Promise<void> | undefined;
  private writesSinceReconcile = 0;
  private hitsL1 = 0;
  private hitsDisk = 0;
  private misses = 0;
  private bypasses = 0;
  private coalesced = 0;
  private writes = 0;
  private corruptions = 0;
  private readonly outcomeCounts = {
    hit: 0,
    miss: 0,
    not_applicable: 0,
  };

  constructor(options: QueryCacheOptions = {}) {
    this.indexPath = options.indexPath ?? FAISS_INDEX_PATH;
    this.enabled = options.enabled ?? KB_QUERY_CACHE_ENABLED;
    this.diskMaxBytes = options.diskMaxBytes ?? KB_QUERY_CACHE_DISK_MAX_BYTES;
    this.singleFlight = options.singleFlight ?? false;
    this.l1 = new LruMap<string, number[]>(options.lruMax ?? KB_QUERY_CACHE_LRU_MAX);
  }

  clearMemory(): void {
    this.l1.clear();
  }

  async getOrCompute(args: {
    modelId: string;
    query: string;
    /** Task prefix the embed callback prepends to the query; part of the cache key. */
    queryPrefix?: string;
    bypass?: boolean;
    embed: () => Promise<number[]>;
  }): Promise<QueryCacheRecord> {
    const startedAt = Date.now();
    const record = (
      embedding: number[],
      status: QueryCacheLookupStatus,
      outcome: QueryCacheOutcome,
      enabled: boolean = this.enabled,
    ): QueryCacheRecord => {
      return {
        embedding,
        status,
        telemetry: {
          enabled,
          outcome,
          model_id: args.modelId,
          elapsed_ms: Date.now() - startedAt,
        },
      };
    };
    const recordOutcome = (outcome: 'hit' | 'miss' | 'not_applicable'): void => {
      this.outcomeCounts[outcome] += 1;
    };

    if (!this.enabled) {
      this.bypasses += 1;
      recordOutcome('not_applicable');
      return record(await args.embed(), 'disabled', 'disabled', false);
    }

    if (args.bypass === true) {
      this.bypasses += 1;
      recordOutcome('not_applicable');
      return record(await args.embed(), 'bypass', 'bypass');
    }

    const paths = queryCachePaths({
      indexPath: this.indexPath,
      modelId: args.modelId,
      query: args.query,
      queryPrefix: args.queryPrefix,
    });

    const memoryHit = this.l1.get(paths.cacheKey);
    if (memoryHit !== undefined) {
      this.hitsL1 += 1;
      recordOutcome('hit');
      return record(memoryHit.slice(), 'hit_l1', 'memory_hit');
    }

    const diskHit = await this.readDisk(paths);
    if (diskHit !== null) {
      this.hitsDisk += 1;
      this.l1.set(paths.cacheKey, Array.from(diskHit));
      recordOutcome('hit');
      return record(diskHit.slice(), 'hit_disk', 'disk_hit');
    }

    this.misses += 1;
    recordOutcome('miss');
    let pending = this.singleFlight ? this.inFlight.get(paths.cacheKey) : undefined;
    const ownsFlight = pending === undefined;
    if (!ownsFlight) {
      // Coalesced onto an existing in-flight embed: this miss will reuse the
      // owner's provider call, so count the saved embed. Never incremented on
      // the owning path, which performs the embed itself.
      this.coalesced += 1;
    }
    if (pending === undefined) {
      pending = (async () => {
        const embedding = await args.embed();
        const stableEmbedding = toFloat32Numbers(embedding);
        if (!isValidEmbeddingVector(stableEmbedding)) {
          logger.warn(
            `query embedding cache skipped invalid vector for ${args.modelId}: length=${stableEmbedding.length}`,
          );
          return stableEmbedding;
        }
        this.l1.set(paths.cacheKey, Array.from(stableEmbedding));
        try {
          await this.withDiskWriteQueue(async () => {
            await this.ensureDiskSize();
            const write = await this.writeDisk(paths, stableEmbedding);
            this.writes += 1;
            this.applyDiskWrite(write);
            await this.enforceDiskLimit();
          });
        } catch (err) {
          this.diskBytes = undefined;
          logger.warn(`query embedding cache write skipped for ${args.modelId}: ${(err as Error).message}`);
        }
        return stableEmbedding;
      })();
      if (this.singleFlight) this.inFlight.set(paths.cacheKey, pending);
    }
    try {
      return record((await pending).slice(), 'miss', 'miss');
    } finally {
      if (this.singleFlight && ownsFlight) this.inFlight.delete(paths.cacheKey);
    }
  }

  async stats(): Promise<QueryCacheStats> {
    await this.diskWriteQueue;
    await this.ensureDiskSize();
    const hits = this.hitsL1 + this.hitsDisk;
    const misses = this.misses;
    const total = hits + misses;
    return {
      hits,
      misses,
      hit_ratio: total === 0 ? 0 : hits / total,
      l1_hits: this.hitsL1,
      disk_hits: this.hitsDisk,
      bypasses: this.bypasses,
      coalesced: this.coalesced,
      writes: this.writes,
      corruptions: this.corruptions,
      l1_size: this.l1.size,
      disk_size_bytes: this.diskBytes ?? 0,
      outcomes: { ...this.outcomeCounts },
    };
  }

  private async readDisk(paths: QueryCachePaths): Promise<number[] | null> {
    let parsedMeta: unknown;
    let raw: string;
    try {
      raw = await fsp.readFile(paths.metaPath, 'utf-8');
    } catch {
      // A read failure may be transient; keep the entry for a later attempt.
      return null;
    }
    try {
      parsedMeta = JSON.parse(raw) as unknown;
    } catch {
      await this.recordCorrupt(paths);
      return null;
    }
    if (!isPlainJsonObject(parsedMeta)) {
      await this.recordCorrupt(paths);
      return null;
    }
    const meta = parsedMeta as Partial<CacheMeta>;
    if (
      meta.schema_version !== QUERY_CACHE_SCHEMA_VERSION ||
      meta.model_id !== paths.modelId ||
      typeof meta.dim !== 'number' ||
      !Number.isInteger(meta.dim) ||
      meta.dim <= 0
    ) {
      await this.recordCorrupt(paths);
      return null;
    }

    const vectorPath = resolveVectorPath(paths, meta);
    if (vectorPath === null) {
      await this.recordCorrupt(paths);
      return null;
    }

    let buffer: Buffer;
    try {
      buffer = await fsp.readFile(vectorPath);
    } catch {
      // A read failure may be transient (or a concurrent writer swapped
      // meta.json and unlinked the superseded versioned vector); keep the
      // live entry for a later attempt.
      return null;
    }
    if (buffer.byteLength !== meta.dim * 4) {
      await this.recordCorrupt(paths, vectorPath);
      return null;
    }
    if (meta.vector_sha256 !== undefined) {
      if (!isSha256Hex(meta.vector_sha256) || sha256Buffer(buffer) !== meta.vector_sha256) {
        await this.recordCorrupt(paths, vectorPath);
        return null;
      }
    }
    const out: number[] = [];
    for (let offset = 0; offset < buffer.byteLength; offset += 4) {
      const value = buffer.readFloatLE(offset);
      if (!Number.isFinite(value)) {
        await this.recordCorrupt(paths, vectorPath);
        return null;
      }
      out.push(value);
    }
    return out;
  }

  private async writeDisk(paths: QueryCachePaths, embedding: readonly number[]): Promise<DiskWriteResult> {
    await fsp.mkdir(paths.modelCacheDir, { recursive: true });
    const release = await properLockfile.lock(paths.modelCacheDir, {
      lockfilePath: path.join(paths.modelCacheDir, '.kb-query-cache.lock'),
      stale: 30_000,
      retries: { retries: 5, factor: 1.5, minTimeout: 25, maxTimeout: 250 },
    });
    const buffer = Buffer.allocUnsafe(embedding.length * 4);
    embedding.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
    const vectorSha256 = sha256Buffer(buffer);
    const versionedVectorName = `${paths.cacheKey}.${vectorSha256}.f32`;
    const versionedVectorPath = path.join(paths.modelCacheDir, versionedVectorName);
    const vectorTmp = `${versionedVectorPath}.${process.pid}.${Date.now()}.tmp`;
    const metaTmp = `${paths.metaPath}.${process.pid}.${Date.now()}.tmp`;
    let createdNewVector = false;
    let metaSwapped = false;
    try {
      const previousVectorPath = await readPreviousVectorPath(paths);
      const previousSize = previousVectorPath === null
        ? 0
        : await fileSizeIfPresentAsync(previousVectorPath);
      const targetAlreadyExists = await pathExists(versionedVectorPath);
      if (!targetAlreadyExists) {
        await fsp.writeFile(vectorTmp, buffer);
        await fsp.rename(vectorTmp, versionedVectorPath);
        createdNewVector = true;
      }
      const meta: CacheMeta = {
        schema_version: QUERY_CACHE_SCHEMA_VERSION,
        model_id: paths.modelId,
        dim: embedding.length,
        created_at: new Date().toISOString(),
        vector_sha256: vectorSha256,
        vector_file: versionedVectorName,
      };
      await fsp.writeFile(metaTmp, `${JSON.stringify(meta, null, 2)}\n`, 'utf-8');
      await fsp.rename(metaTmp, paths.metaPath);
      metaSwapped = true;
      if (previousVectorPath !== null && previousVectorPath !== versionedVectorPath) {
        await fsp.unlink(previousVectorPath).catch(() => undefined);
      }
      return { previousSize, size: buffer.byteLength };
    } finally {
      if (createdNewVector && !metaSwapped) {
        await fsp.unlink(versionedVectorPath).catch(() => undefined);
      }
      await Promise.all([
        fsp.unlink(vectorTmp).catch(() => undefined),
        fsp.unlink(metaTmp).catch(() => undefined),
      ]);
      await release().catch((err) => {
        logger.warn(`query embedding cache lock release failed: ${(err as Error).message}`);
      });
    }
  }

  private async recordCorrupt(paths: QueryCachePaths, vectorPath?: string): Promise<void> {
    this.corruptions += 1;
    this.diskBytes = undefined;
    const targets = vectorPath !== undefined && vectorPath !== paths.vectorPath
      ? [vectorPath, paths.metaPath]
      : [paths.vectorPath, paths.metaPath];
    await Promise.all(targets.map((target) => fsp.unlink(target).catch(() => undefined)));
  }

  private async enforceDiskLimit(): Promise<void> {
    if (this.diskMaxBytes <= 0) return;
    if (this.diskBytes === undefined || this.writesSinceReconcile >= DISK_SIZE_RECONCILE_INTERVAL) {
      await this.reconcileDiskSize();
    }
    if (this.diskBytes === undefined || this.diskBytes <= this.diskMaxBytes) return;

    const files = await listCacheVectorFiles(queryCacheRoot(this.indexPath));
    this.diskBytes = await evictOldestFilesAsync(files, this.diskMaxBytes, async (file) => {
      await unlinkMatchingMetaForVector(file.path);
    });
    this.writesSinceReconcile = 0;
  }

  private async withDiskWriteQueue<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.diskWriteQueue;
    let release!: () => void;
    this.diskWriteQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private applyDiskWrite(write: DiskWriteResult): void {
    if (this.diskBytes !== undefined) {
      this.diskBytes += write.size - write.previousSize;
    }
    this.writesSinceReconcile += 1;
  }

  private async ensureDiskSize(): Promise<void> {
    if (this.diskBytes !== undefined) return;
    if (this.diskSizeInitialization === undefined) {
      this.diskSizeInitialization = this.reconcileDiskSize().finally(() => {
        this.diskSizeInitialization = undefined;
      });
    }
    await this.diskSizeInitialization;
  }

  private async reconcileDiskSize(): Promise<void> {
    try {
      this.diskBytes = await queryCacheDiskSizeBytes(this.indexPath);
      this.writesSinceReconcile = 0;
    } catch (err) {
      this.diskBytes = undefined;
      logger.warn(`query embedding cache size reconciliation skipped: ${(err as Error).message}`);
    }
  }
}

interface QueryCachePaths {
  indexPath: string;
  modelId: string;
  normalizedQuery: string;
  cacheKey: string;
  modelCacheDir: string;
  vectorPath: string;
  metaPath: string;
}

export function normalizeQueryForCache(query: string): string {
  return query.normalize('NFKC').trim().replace(/\s+/g, ' ');
}

export function updateHashWithLengthPrefixedFields(
  hash: crypto.Hash,
  fields: readonly string[],
): crypto.Hash {
  for (const field of fields) {
    hash.update(`${Buffer.byteLength(field, 'utf-8')}:`, 'utf-8');
    hash.update(field, 'utf-8');
    hash.update('\n', 'utf-8');
  }
  return hash;
}

export function queryCachePaths(args: {
  indexPath?: string;
  modelId: string;
  query: string;
  /**
   * Task prefix applied to the query before embedding (#1047). Keyed so a
   * prefix change or a `KB_EMBEDDING_TASK_PREFIXES` toggle never serves vectors
   * embedded under a different prompt.
   */
  queryPrefix?: string;
}): QueryCachePaths {
  if (!isValidModelId(args.modelId)) {
    throw new Error(`invalid query-cache model_id: ${args.modelId}`);
  }
  const indexPath = args.indexPath ?? FAISS_INDEX_PATH;
  const normalizedQuery = normalizeQueryForCache(args.query);
  const hash = updateHashWithLengthPrefixedFields(crypto.createHash('sha256'), [
    QUERY_CACHE_SCHEMA_VERSION,
    args.modelId,
    normalizedQuery,
    args.queryPrefix ?? '',
  ]);
  const cacheKey = hash.digest('hex');
  const modelCacheDir = path.join(queryCacheRoot(indexPath), args.modelId);
  return {
    indexPath,
    modelId: args.modelId,
    normalizedQuery,
    cacheKey,
    modelCacheDir,
    vectorPath: path.join(modelCacheDir, `${cacheKey}.f32`),
    metaPath: path.join(modelCacheDir, `${cacheKey}.meta.json`),
  };
}

export async function queryCacheDiskSizeBytes(indexPath: string = FAISS_INDEX_PATH): Promise<number> {
  const files = await listCacheVectorFiles(queryCacheRoot(indexPath));
  return files.reduce((sum, file) => sum + file.size, 0);
}

export const queryEmbeddingCache = new QueryEmbeddingCache({
  singleFlight: KB_QUERY_CACHE_SINGLE_FLIGHT,
});

function queryCacheRoot(indexPath: string): string {
  return path.join(indexPath, 'cache', 'queries');
}

function toFloat32Numbers(values: readonly number[]): number[] {
  return Array.from(Float32Array.from(values));
}

function isValidEmbeddingVector(values: readonly number[]): boolean {
  return values.length > 0 && values.every(Number.isFinite);
}

function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

function isVersionedVectorFilename(cacheKey: string, value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const prefix = `${cacheKey}.`;
  const suffix = '.f32';
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
  const digest = value.slice(prefix.length, -suffix.length);
  return isSha256Hex(digest);
}

function resolveVectorPath(paths: QueryCachePaths, meta: Partial<CacheMeta>): string | null {
  if (meta.vector_file === undefined) return paths.vectorPath;
  if (!isVersionedVectorFilename(paths.cacheKey, meta.vector_file)) return null;
  if (meta.vector_sha256 !== undefined && meta.vector_file !== `${paths.cacheKey}.${meta.vector_sha256}.f32`) {
    return null;
  }
  return path.join(paths.modelCacheDir, meta.vector_file);
}

async function readPreviousVectorPath(paths: QueryCachePaths): Promise<string | null> {
  try {
    const raw = await fsp.readFile(paths.metaPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainJsonObject(parsed)) {
      const resolved = resolveVectorPath(paths, parsed as Partial<CacheMeta>);
      if (resolved !== null && await pathExists(resolved)) return resolved;
    }
  } catch {
    // Fall through to legacy vectorPath check below.
  }
  return (await pathExists(paths.vectorPath)) ? paths.vectorPath : null;
}

async function unlinkMatchingMetaForVector(vectorFilePath: string): Promise<void> {
  const dir = path.dirname(vectorFilePath);
  const basename = path.basename(vectorFilePath);
  const versionedMatch = /^([0-9a-f]{64})\.[0-9a-f]{64}\.f32$/.exec(basename);
  if (versionedMatch === null) {
    await fsp.unlink(vectorFilePath.replace(/\.f32$/, '.meta.json')).catch(() => undefined);
    return;
  }
  const metaPath = path.join(dir, `${versionedMatch[1]}.meta.json`);
  try {
    const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf-8')) as unknown;
    if (isPlainJsonObject(parsed) && (parsed as Partial<CacheMeta>).vector_file === basename) {
      await fsp.unlink(metaPath).catch(() => undefined);
    }
  } catch {
    // Meta already removed or unreadable; nothing safe to unlink.
  }
}

async function listCacheVectorFiles(root: string): Promise<DiskEntryFile[]> {
  if (!(await pathExists(root))) return [];
  const out: Array<{ path: string; size: number; mtimeMs: number }> = [];
  async function walk(dir: string): Promise<void> {
    let entries: Array<import('fs').Dirent>;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    await Promise.all(entries.map(async (entry) => {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        return;
      }
      if (!entry.isFile() || !entry.name.endsWith('.f32')) return;
      try {
        const st = await fsp.stat(child);
        out.push({ path: child, size: st.size, mtimeMs: st.mtimeMs });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }));
  }
  await walk(root);
  return out;
}
