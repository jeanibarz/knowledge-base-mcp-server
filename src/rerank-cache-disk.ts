import { createHash } from 'crypto';
import * as path from 'path';
import { FAISS_INDEX_PATH } from './config/paths.js';
import {
  KB_RERANK_CACHE_DISK_MAX_BYTES,
  KB_RERANK_CACHE_ENABLED,
} from './config/reranker.js';
import { DiskTieredJsonCache, LruMap } from './disk-cache-utils.js';
import { updateHashWithLengthPrefixedFields } from './query-cache.js';
import type { RerankScoreCache } from './rerank-types.js';

// Disk-tiered persistent rerank-score cache (#646). Mirrors the two-tier
// query embedding cache (src/query-cache.ts, ADR 0009): an in-memory LRU L1
// in front of a content-addressed disk tier so cross-encoder scores survive
// process exit and are reused across cold `kb` CLI invocations.
//
// The RerankScoreCache interface (src/reranker.ts) is SYNCHRONOUS — it is
// consulted on the hot path of rerankFusedResults without awaiting — so the
// disk tier uses synchronous fs calls (atomic write-then-rename). Scores are
// tiny scalars, so a per-entry JSON file keeps each write/read cheap and makes
// size-bound eviction a simple oldest-file sweep.

export const RERANK_SCORE_CACHE_SCHEMA_VERSION = 'kb-rerank-score-cache.v1';

export const DEFAULT_RERANK_CACHE_L1_MAX = 4096;

// Read-hit mtime touches are collapsed within this window so the disk LRU
// bookkeeping does not issue a blocking utimes write on every cache hit.
const RERANK_CACHE_TOUCH_WINDOW_MS = 10_000;

export interface DiskTieredRerankScoreCacheOptions {
  indexPath?: string;
  enabled?: boolean;
  l1Max?: number;
  diskMaxBytes?: number;
  // Minimum ms between mtime bumps per disk entry on read hits. A larger
  // window trades bounded LRU-ordering staleness for fewer write syscalls;
  // 0 restores the pre-window behavior of touching on every read hit.
  touchWindowMs?: number;
}

export interface RerankScoreCacheStats {
  enabled: boolean;
  l1_hits: number;
  disk_hits: number;
  misses: number;
  writes: number;
  corruptions: number;
  l1_size: number;
  disk_size_bytes: number;
}

interface RerankScoreRecord {
  schema_version: typeof RERANK_SCORE_CACHE_SCHEMA_VERSION;
  score: number;
}

/**
 * Normalize a query for cache-key derivation. Matches the in-memory cache's
 * normalization (trim, collapse whitespace, lower-case) plus NFKC so that
 * unicode-equivalent queries share a key, consistent with the query cache.
 */
export function normalizeRerankQuery(query: string): string {
  return query.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Content-addressed key: sha256(schema | model | normalizedQuery |
 * sha256(candidateText)). The candidate text is pre-hashed so arbitrarily long
 * passages do not bloat the digest input, and the model id is included so a
 * reranker model change never serves stale scores.
 */
export function rerankScoreCacheKey(modelId: string, query: string, candidateText: string): string {
  const candidateHash = createHash('sha256').update(candidateText, 'utf-8').digest('hex');
  return updateHashWithLengthPrefixedFields(createHash('sha256'), [
    RERANK_SCORE_CACHE_SCHEMA_VERSION,
    modelId,
    normalizeRerankQuery(query),
    candidateHash,
  ]).digest('hex');
}

export function rerankScoreCacheRoot(indexPath: string = FAISS_INDEX_PATH): string {
  return path.join(indexPath, 'cache', 'rerank-scores');
}

export class DiskTieredRerankScoreCache implements RerankScoreCache {
  private readonly enabled: boolean;
  private readonly l1: LruMap<string, number>;
  private readonly disk: DiskTieredJsonCache<RerankScoreRecord>;
  private l1Hits = 0;
  private diskHits = 0;
  private misses = 0;

  constructor(options: DiskTieredRerankScoreCacheOptions = {}) {
    this.enabled = options.enabled ?? KB_RERANK_CACHE_ENABLED;
    this.l1 = new LruMap<string, number>(options.l1Max ?? DEFAULT_RERANK_CACHE_L1_MAX);
    // Lazy disk-size reconciliation: do not scan the cache root eagerly in the
    // constructor (especially important for module-level default instances).
    this.disk = new DiskTieredJsonCache<RerankScoreRecord>({
      cacheRoot: rerankScoreCacheRoot(options.indexPath ?? FAISS_INDEX_PATH),
      diskMaxBytes: options.diskMaxBytes ?? KB_RERANK_CACHE_DISK_MAX_BYTES,
      label: 'rerank score cache',
      touchWindowMs: options.touchWindowMs ?? RERANK_CACHE_TOUCH_WINDOW_MS,
    });
  }

  get(modelId: string, query: string, candidateText: string): number | null {
    if (!this.enabled) return null;
    const key = rerankScoreCacheKey(modelId, query, candidateText);
    const memoryHit = this.l1.get(key);
    if (memoryHit !== undefined) {
      this.l1Hits += 1;
      return memoryHit;
    }
    const diskHit = this.disk.readEntry(key, (parsed) => (
      parsed.schema_version === RERANK_SCORE_CACHE_SCHEMA_VERSION &&
      typeof parsed.score === 'number' &&
      Number.isFinite(parsed.score)
        ? parsed.score
        : null
    ));
    if (diskHit !== null) {
      this.diskHits += 1;
      this.l1.set(key, diskHit);
      return diskHit;
    }
    this.misses += 1;
    return null;
  }

  set(modelId: string, query: string, candidateText: string, score: number): void {
    if (!this.enabled) return;
    if (!Number.isFinite(score)) return;
    const key = rerankScoreCacheKey(modelId, query, candidateText);
    this.l1.set(key, score);
    this.disk.writeEntry(key, {
      schema_version: RERANK_SCORE_CACHE_SCHEMA_VERSION,
      score,
    });
  }

  clearMemory(): void {
    this.l1.clear();
  }

  stats(): RerankScoreCacheStats {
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
