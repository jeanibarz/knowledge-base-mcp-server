import {
  EXTENDED_BOOL_FALSY,
  EXTENDED_BOOL_TRUTHY,
  parseBooleanAllowlist,
} from './boolean.js';
import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

// ---------------------------------------------------------------------------
// Query embedding cache configuration (#214).
// ---------------------------------------------------------------------------

export function isQueryCacheEnabled(raw: string | undefined = process.env.KB_QUERY_CACHE): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: EXTENDED_BOOL_TRUTHY,
    falsy: EXTENDED_BOOL_FALSY,
    defaultValue: true,
    // Fail closed on unrecognized non-empty strings (e.g. typos like 'maybe'/'disabeld').
    unknownValue: false,
  });
}

export function resolveQueryCacheLruMax(raw: string | undefined = process.env.KB_QUERY_CACHE_LRU_MAX): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 256;
  return Math.floor(parsed);
}

const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_CACHE_DISK_MAX_BYTES = 64 * BYTES_PER_MIB;
// Cap MiB settings so multiplying by 1024*1024 stays within Number.MAX_SAFE_INTEGER (#1609).
export const MAX_CACHE_DISK_MAX_MB = Math.floor(Number.MAX_SAFE_INTEGER / BYTES_PER_MIB);

export function resolveQueryCacheDiskMaxBytes(
  raw: string | undefined = process.env.KB_QUERY_CACHE_DISK_MAX_MB,
): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CACHE_DISK_MAX_BYTES;
  const bytes = Math.floor(parsed * BYTES_PER_MIB);
  return !Number.isSafeInteger(bytes) || bytes < 1 ? DEFAULT_CACHE_DISK_MAX_BYTES : bytes;
}

// Opt-in (default OFF): single-flight coalescing merges concurrent identical
// cache misses onto one in-flight embedding call (#803/#794). Default-off keeps
// the historical behavior where each concurrent miss embeds independently, so
// enabling it is the operator's deliberate choice (#1027).
export function isQueryCacheSingleFlightEnabled(
  raw: string | undefined = process.env.KB_QUERY_CACHE_SINGLE_FLIGHT,
): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: EXTENDED_BOOL_TRUTHY,
    falsy: EXTENDED_BOOL_FALSY,
    defaultValue: false,
  });
}

export const KB_QUERY_CACHE_ENABLED = isQueryCacheEnabled();
export const KB_QUERY_CACHE_LRU_MAX = resolveQueryCacheLruMax();
export const KB_QUERY_CACHE_DISK_MAX_BYTES = resolveQueryCacheDiskMaxBytes();
export const KB_QUERY_CACHE_SINGLE_FLIGHT = isQueryCacheSingleFlightEnabled();

// ---------------------------------------------------------------------------
// Answer cache configuration (#656). Opt-in (default OFF) — caching LLM answers
// trades freshness for speed, so it must be requested explicitly.
// ---------------------------------------------------------------------------

export function isAskCacheEnabled(raw: string | undefined = process.env.KB_ASK_CACHE): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: EXTENDED_BOOL_TRUTHY,
    falsy: EXTENDED_BOOL_FALSY,
    defaultValue: false,
  });
}

export function resolveAskCacheDiskMaxBytes(
  raw: string | undefined = process.env.KB_ASK_CACHE_DISK_MAX_MB,
): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CACHE_DISK_MAX_BYTES;
  const bytes = Math.floor(parsed * BYTES_PER_MIB);
  return !Number.isSafeInteger(bytes) || bytes < 1 ? DEFAULT_CACHE_DISK_MAX_BYTES : bytes;
}

export const KB_ASK_CACHE_ENABLED = isAskCacheEnabled();
export const KB_ASK_CACHE_DISK_MAX_BYTES = resolveAskCacheDiskMaxBytes();

// ---------------------------------------------------------------------------
// Extraction-text cache disk byte cap (#1022). The content-addressed
// extracted-text cache ($FAISS_INDEX_PATH/extracted-text) historically grew
// unbounded across reindexes and shrank only when an operator ran
// `kb cache prune`. KB_EXTRACTION_CACHE_DISK_MAX_BYTES opts that cache into the
// same write-time eviction the rerank/query/ask disk caches use: once the cap
// is exceeded on a write, oldest entries are evicted until the total is back
// under it.
//
// Default OFF (0): unlike the other disk caps, the extraction cache stays
// unbounded unless an operator sets a positive cap, so this change preserves
// the pre-#1022 behavior for every existing install. A blank, non-numeric, or
// negative value also resolves to 0 (enforcement disabled).
// ---------------------------------------------------------------------------

export function resolveExtractionCacheDiskMaxBytes(
  raw: string | undefined = process.env.KB_EXTRACTION_CACHE_DISK_MAX_BYTES,
): number {
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

export const KB_EXTRACTION_CACHE_DISK_MAX_BYTES = resolveExtractionCacheDiskMaxBytes();
