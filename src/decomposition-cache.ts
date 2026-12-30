import { createHash } from 'crypto';
import * as path from 'path';
import {
  EXTENDED_BOOL_FALSY,
  EXTENDED_BOOL_TRUTHY,
  parseBooleanAllowlist,
} from './config/boolean.js';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { DiskTieredJsonCache, LruMap } from './disk-cache-utils.js';
import { updateHashWithLengthPrefixedFields } from './query-cache.js';

export const DECOMPOSITION_CACHE_SCHEMA_VERSION = 'kb.search.query-decomposition.v1';
export const DEFAULT_DECOMPOSITION_CACHE_LRU_MAX = 256;
export const DEFAULT_DECOMPOSITION_CACHE_DISK_MAX_BYTES = 64 * 1024 * 1024;

const MAX_CACHED_SUBQUERIES = 64;
const MAX_CACHED_SUBQUERY_LENGTH = 16_384;

export interface DecompositionCache {
  get(modelId: string, query: string): string[] | null;
  set(modelId: string, query: string, subqueries: readonly string[]): void;
}

export interface DiskTieredDecompositionCacheOptions {
  indexPath?: string;
  enabled?: boolean;
  lruMax?: number;
  diskMaxBytes?: number;
}

export interface DecompositionCacheStats {
  enabled: boolean;
  l1_hits: number;
  disk_hits: number;
  misses: number;
  writes: number;
  corruptions: number;
  l1_size: number;
  disk_size_bytes: number;
}

interface DecompositionCacheRecord {
  schema_version: typeof DECOMPOSITION_CACHE_SCHEMA_VERSION;
  model_id: string;
  normalized_query: string;
  subqueries: string[];
  subqueries_sha256: string;
}

export function isDecompositionCacheEnabled(
  raw: string | undefined = readEnvironment('KB_DECOMPOSE_CACHE_ENABLED'),
): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: EXTENDED_BOOL_TRUTHY,
    falsy: EXTENDED_BOOL_FALSY,
    defaultValue: false,
  });
}

export function resolveDecompositionCacheLruMax(
  raw: string | undefined = readEnvironment('KB_DECOMPOSE_CACHE_LRU_MAX'),
): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_DECOMPOSITION_CACHE_LRU_MAX;
  return Math.floor(parsed);
}

export function resolveDecompositionCacheDiskMaxBytes(
  raw: string | undefined = readEnvironment('KB_DECOMPOSE_CACHE_DISK_MAX_BYTES'),
): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DECOMPOSITION_CACHE_DISK_MAX_BYTES;
  return Math.floor(parsed);
}

export function normalizeDecompositionQuery(query: string): string {
  return query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

export function decompositionCacheKey(modelId: string, query: string): string {
  return updateHashWithLengthPrefixedFields(createHash('sha256'), [
    DECOMPOSITION_CACHE_SCHEMA_VERSION,
    modelId,
    normalizeDecompositionQuery(query),
  ]).digest('hex');
}

export function decompositionCacheRoot(indexPath: string = FAISS_INDEX_PATH): string {
  return path.join(indexPath, 'cache', 'query-decompositions');
}

export class DiskTieredDecompositionCache implements DecompositionCache {
  private readonly enabled: boolean;
  private readonly l1: LruMap<string, string[]>;
  private readonly disk: DiskTieredJsonCache<DecompositionCacheRecord>;
  private l1Hits = 0;
  private diskHits = 0;
  private misses = 0;

  constructor(options: DiskTieredDecompositionCacheOptions = {}) {
    this.enabled = options.enabled ?? isDecompositionCacheEnabled();
    this.l1 = new LruMap<string, string[]>(options.lruMax ?? resolveDecompositionCacheLruMax());
    this.disk = new DiskTieredJsonCache<DecompositionCacheRecord>({
      cacheRoot: decompositionCacheRoot(options.indexPath ?? FAISS_INDEX_PATH),
      diskMaxBytes: options.diskMaxBytes ?? resolveDecompositionCacheDiskMaxBytes(),
      label: 'query decomposition cache',
    });
  }

  get(modelId: string, query: string): string[] | null {
    if (!this.enabled || !isValidIdentity(modelId, query)) return null;
    const key = decompositionCacheKey(modelId, query);
    const memoryHit = this.l1.get(key);
    if (memoryHit !== undefined) {
      this.l1Hits += 1;
      return memoryHit.slice();
    }
    const normalizedQuery = normalizeDecompositionQuery(query);
    const diskHit = this.disk.readEntry(key, (parsed) => (
      isValidRecord(parsed, modelId, normalizedQuery)
        ? parsed.subqueries.slice()
        : null
    ));
    if (diskHit !== null) {
      this.diskHits += 1;
      this.l1.set(key, Array.from(diskHit));
      return diskHit.slice();
    }
    this.misses += 1;
    return null;
  }

  set(modelId: string, query: string, subqueries: readonly string[]): void {
    if (!this.enabled || !isValidIdentity(modelId, query) || !isValidSubqueries(subqueries)) return;
    const stable = Array.from(subqueries);
    const key = decompositionCacheKey(modelId, query);
    this.l1.set(key, stable);
    const record: DecompositionCacheRecord = {
      schema_version: DECOMPOSITION_CACHE_SCHEMA_VERSION,
      model_id: modelId,
      normalized_query: normalizeDecompositionQuery(query),
      subqueries: stable,
      subqueries_sha256: subqueriesChecksum(stable),
    };
    this.disk.writeEntry(key, record);
  }

  clearMemory(): void {
    this.l1.clear();
  }

  stats(): DecompositionCacheStats {
    return {
      enabled: this.enabled,
      l1_hits: this.l1Hits,
      disk_hits: this.diskHits,
      misses: this.misses,
      writes: this.disk.writes,
      corruptions: this.disk.corruptions,
      l1_size: this.l1.size,
      disk_size_bytes: this.diskSizeBytes(),
    };
  }

  diskSizeBytes(): number {
    return this.disk.diskSizeBytes();
  }
}

// Process-wide default so long-lived daemons (`kb serve`) share one warm L1
// across searches instead of building a cold cache per query. One-shot `kb
// search` processes still start and exit with a single cache instance.
export const defaultDecompositionCache = new DiskTieredDecompositionCache();

function isValidIdentity(modelId: string, query: string): boolean {
  return modelId.trim() !== '' && normalizeDecompositionQuery(query) !== '';
}

function isValidSubqueries(value: readonly string[]): value is string[] {
  return value.length > 0 && value.length <= MAX_CACHED_SUBQUERIES && value.every(
    (item) => typeof item === 'string' && item.trim() !== '' && item.length <= MAX_CACHED_SUBQUERY_LENGTH,
  );
}

function isValidRecord(
  value: Record<string, unknown>,
  modelId: string,
  normalizedQuery: string,
): value is Record<string, unknown> & DecompositionCacheRecord {
  const record = value as Partial<DecompositionCacheRecord>;
  return record.schema_version === DECOMPOSITION_CACHE_SCHEMA_VERSION &&
    record.model_id === modelId &&
    record.normalized_query === normalizedQuery &&
    Array.isArray(record.subqueries) &&
    isValidSubqueries(record.subqueries) &&
    typeof record.subqueries_sha256 === 'string' &&
    record.subqueries_sha256 === subqueriesChecksum(record.subqueries);
}

function subqueriesChecksum(subqueries: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(subqueries), 'utf-8').digest('hex');
}

// Keep decomposition-cache configuration local to this issue's four-file
// scope. A follow-up can promote these knobs into the shared config schema.
function readEnvironment(name: string): string | undefined {
  return process.env[name];
}
