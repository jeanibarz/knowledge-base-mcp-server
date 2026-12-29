// Shared strict allowlist helpers for boolean environment flags so runtime
// parsers and CONFIG_SCHEMA share one vocabulary instead of drifting between
// denylists and ad-hoc alias checks.

export const STRICT_BOOL_TRUTHY = ['on', 'true', '1'] as const;
export const STRICT_BOOL_FALSY = ['off', 'false', '0'] as const;
export const STRICT_BOOL_VALUES = ['on', 'off', 'true', 'false', '1', '0'] as const;

export const YES_NO_BOOL_TRUTHY = [...STRICT_BOOL_TRUTHY, 'yes'] as const;
export const YES_NO_BOOL_FALSY = [...STRICT_BOOL_FALSY, 'no'] as const;
export const YES_NO_BOOL_VALUES = [...STRICT_BOOL_VALUES, 'yes', 'no'] as const;

export const EXTENDED_BOOL_TRUTHY = [...YES_NO_BOOL_TRUTHY, 'enabled'] as const;
export const EXTENDED_BOOL_FALSY = [...YES_NO_BOOL_FALSY, 'disabled'] as const;
export const EXTENDED_BOOL_VALUES = [...YES_NO_BOOL_VALUES, 'enabled', 'disabled'] as const;

export const RERANK_CACHE_BOOL_TRUTHY = [...STRICT_BOOL_TRUTHY, 'enabled'] as const;
export const RERANK_CACHE_BOOL_FALSY = [...STRICT_BOOL_FALSY, 'disabled'] as const;
export const RERANK_CACHE_BOOL_VALUES = [...STRICT_BOOL_VALUES, 'enabled', 'disabled'] as const;

export interface ParseBooleanAllowlistOptions {
  truthy: readonly string[];
  falsy: readonly string[];
  /** Value returned when `raw` is undefined, empty, or whitespace-only. */
  defaultValue: boolean;
  /** Value returned when `raw` is non-empty and not in `truthy` or `falsy`. Defaults to `defaultValue`. */
  unknownValue?: boolean;
}

/**
 * Parse a boolean env string against explicit `truthy` / `falsy` allowlists
 * (case-insensitive after trimming).
 */
export function parseBooleanAllowlist(
  raw: string | undefined,
  opts: ParseBooleanAllowlistOptions,
): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === undefined || normalized === '') return opts.defaultValue;
  if (opts.truthy.includes(normalized)) return true;
  if (opts.falsy.includes(normalized)) return false;
  return opts.unknownValue ?? opts.defaultValue;
}
