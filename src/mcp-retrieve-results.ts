// mcp-retrieve-results.ts
import { type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { NeighborContextOptions } from './faiss-neighbor-context.js';
import { type RetrieveIndexStatus } from './retrieve-refresh.js';
import { type CanonicalDegradedStage } from './canonical-log.js';
import { type DenseDegradationReason } from './search-core.js';
import type { RelevanceGateVerdict } from './relevance-gate-schema.js';

/**
 * Issue #975 — resolve the set of KB names a lexical/BM25 leg should query from
 * the full on-disk list and the requested scope. A non-empty subset array wins
 * (order follows the on-disk list; unknown names were already rejected upstream
 * with KB_NOT_FOUND); else the scalar name scopes to one; else all KBs.
 */
export function selectScopedKbNames(
  allKbNames: readonly string[],
  knowledgeBaseName: string | undefined,
  knowledgeBaseNames: readonly string[] | undefined,
): string[] {
  if (knowledgeBaseNames !== undefined && knowledgeBaseNames.length > 0) {
    const want = new Set(knowledgeBaseNames);
    return allKbNames.filter((name) => want.has(name));
  }
  if (knowledgeBaseName) {
    return allKbNames.filter((name) => name === knowledgeBaseName);
  }
  return [...allKbNames];
}

export function withGateVerdict<T extends CallToolResult>(
  result: T,
  verdict: RelevanceGateVerdict,
): T {
  return {
    ...result,
    structuredContent: {
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}),
      gate_verdict: verdict,
    },
  } as T;
}

export function withDegradationMetadata<T extends CallToolResult>(
  result: T,
  reason: DenseDegradationReason,
): T {
  return {
    ...result,
    structuredContent: {
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}),
      degraded: true,
      degrade_reason: reason,
    },
  } as T;
}

export function withDegradationSummary<T extends CallToolResult>(
  result: T,
  stages: readonly CanonicalDegradedStage[] | undefined,
): T {
  if (stages === undefined || stages.length === 0) return result;
  return {
    ...result,
    structuredContent: {
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}),
      degraded: true,
      degraded_stages: stages,
    },
  } as T;
}

/**
 * Issue #1459 / #1483 / #1484 — count-only coverage metadata attached when a
 * scoped lexical fan-out fails for one or more KBs (partial or total failure).
 */
export interface LexicalCoverage {
  scoped: number;
  failed: number;
}

export function getLexicalCoverage(scoped: number, failed: number): LexicalCoverage | undefined {
  return scoped > 0 && failed > 0
    ? { scoped, failed }
    : undefined;
}

export function formatLexicalCoverageFooter(coverage: LexicalCoverage): string {
  if (coverage.failed >= coverage.scoped) {
    return `> _Lexical coverage unavailable: ${coverage.failed} of ${coverage.scoped} scoped knowledge bases failed to search._`;
  }
  return `> _Partial lexical coverage: ${coverage.failed} of ${coverage.scoped} scoped knowledge bases failed to search._`;
}

export function withLexicalCoverage<T extends CallToolResult>(
  result: T,
  coverage: LexicalCoverage | undefined,
): T {
  if (coverage === undefined) return result;
  return {
    ...result,
    structuredContent: {
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}),
      lexical_coverage: coverage,
    },
  } as T;
}

export function withIndexStatus<T extends CallToolResult>(
  result: T,
  status: RetrieveIndexStatus | undefined,
): T {
  if (status === undefined) return result;
  return {
    ...result,
    structuredContent: {
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent ?? {}),
      index_status: status,
    },
  } as T;
}

export function resolveNeighborContextOptions(args: {
  context_before?: number;
  context_after?: number;
  context_window?: number;
}): NeighborContextOptions | undefined {
  const before = args.context_before ?? args.context_window ?? 0;
  const after = args.context_after ?? args.context_window ?? 0;
  if (before === 0 && after === 0) return undefined;
  return { before, after };
}

export function hasNeighborContext(options: NeighborContextOptions | undefined): boolean {
  return (options?.before ?? 0) > 0 || (options?.after ?? 0) > 0;
}

export function hasRetrievalFilters(
  filters: { extensions?: string[]; pathGlob?: string; tags?: string[]; since?: string; until?: string } | undefined,
): boolean {
  return filters !== undefined && (
    (filters.extensions?.some((value) => value.trim().length > 0) ?? false) ||
    (typeof filters.pathGlob === 'string' && filters.pathGlob.length > 0) ||
    (filters.tags?.some((value) => value.trim().length > 0) ?? false) ||
    (typeof filters.since === 'string' && filters.since.length > 0) ||
    (typeof filters.until === 'string' && filters.until.length > 0)
  );
}

export function topSourcesForCanonicalLog(
  results: ReadonlyArray<{ metadata?: Record<string, unknown> }>,
): string[] {
  const sources: string[] = [];
  for (const result of results) {
    const source = result.metadata?.source;
    if (typeof source === 'string' && !sources.includes(source)) {
      sources.push(source);
    }
    if (sources.length === 3) break;
  }
  return sources;
}
