import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

export const DEFAULT_HYBRID_RRF_WEIGHT = 1;

export interface HybridRrfWeights extends Record<string, number> {
  dense: number;
  lexical: number;
}

/** Parse one RRF retriever weight while preserving the equal-weight default. */
export function parseHybridRrfWeight(raw: string | undefined, source: string): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_HYBRID_RRF_WEIGHT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`invalid ${source}=${JSON.stringify(raw)} (expected a finite non-negative number)`);
  }
  return value;
}

/** Resolve the process-wide dense/lexical RRF weighting policy. */
export function resolveHybridRrfWeights(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): HybridRrfWeights {
  return {
    dense: parseHybridRrfWeight(env.KB_HYBRID_DENSE_WEIGHT, 'KB_HYBRID_DENSE_WEIGHT'),
    lexical: parseHybridRrfWeight(env.KB_HYBRID_LEXICAL_WEIGHT, 'KB_HYBRID_LEXICAL_WEIGHT'),
  };
}

/**
 * When false (default), `frontmatter.extras` is stripped from every
 * `retrieve_knowledge` response before JSON serialization. Extras hold
 * non-whitelisted frontmatter keys; defaulting to stripped prevents a
 * workflow-author typo (e.g. `api_key: sk-...` in a note's frontmatter)
 * from leaking onto the wire. The raw value remains on the server-side
 * `Document.metadata` object for local logging. RFC 011 section7.1 R1.
 */
export function parseFrontmatterExtrasWireVisible(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === 'true';
}

export const FRONTMATTER_EXTRAS_WIRE_VISIBLE: boolean =
  parseFrontmatterExtrasWireVisible(process.env.FRONTMATTER_EXTRAS_WIRE_VISIBLE);

// ---------------------------------------------------------------------------
// Retrieval citation output (#220).
// ---------------------------------------------------------------------------

export type KBEditorUriMode = 'vscode' | 'cursor' | 'file' | 'none';

export function parseKBEditorUri(raw: string | undefined): KBEditorUriMode {
  if (raw === undefined || raw.trim() === '') return 'none';
  const value = raw.trim().toLowerCase();
  if (value === 'vscode' || value === 'cursor' || value === 'file' || value === 'none') {
    return value;
  }
  throw new Error(`invalid KB_EDITOR_URI=${JSON.stringify(raw)} (expected vscode, cursor, file, or none)`);
}

export const KB_EDITOR_URI: KBEditorUriMode = parseKBEditorUri(process.env.KB_EDITOR_URI);

// ---------------------------------------------------------------------------
// Dense-provider degradation (#595).
// ---------------------------------------------------------------------------

export function parseDenseDegradeOnProviderError(raw: string | undefined): boolean {
  return raw?.trim().toLowerCase() === 'on';
}

/**
 * Off by default: dense and hybrid retrieval fail closed unless the operator
 * explicitly accepts lexical-only degradation during transient provider
 * outages.
 */
export const KB_DENSE_DEGRADE_ON_PROVIDER_ERROR: boolean =
  parseDenseDegradeOnProviderError(process.env.KB_DENSE_DEGRADE_ON_PROVIDER_ERROR);

// ---------------------------------------------------------------------------
// Retrieve-path index refresh mode (#1228).
// ---------------------------------------------------------------------------

export type RetrieveRefreshMode = 'sync' | 'async' | 'off';

/**
 * Read per call (not at import) so a long-lived server and tests see the
 * current env. Unknown values fall back to `sync` (today's behaviour);
 * `kb config validate` reports the invalid value.
 */
export function resolveRetrieveRefreshMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): RetrieveRefreshMode {
  const value = env.KB_RETRIEVE_REFRESH_MODE?.trim().toLowerCase();
  return value === 'async' || value === 'off' ? value : 'sync';
}
