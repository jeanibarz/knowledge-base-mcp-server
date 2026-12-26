// `kb search` argv parsing: the SearchArgs shape, parseSearchArgs and the flag/filter helpers it uses.

import * as path from 'path';
import {
  MAX_NEIGHBOR_CONTEXT_WINDOW,
  type NeighborContextOptions,
} from './FaissIndexManager.js';
import {
  parseHybridRrfWeight,
  type HybridRrfWeights,
} from './config/retrieval.js';
import {
  parseColorMode,
  type ColorMode,
} from './color.js';
import {
  extractVerbosity,
  parseFiniteNumberFlag,
  parseNonNegativeIntFlag,
  type Verbosity,
} from './cli-shared.js';
import {
  type LexicalRankingUnit,
} from './lexical-index.js';
import {
  type RelevanceGateOverride,
} from './relevance-gate.js';
import {
  type RerankOverride,
} from './reranker.js';
import {
  type PagerFlag,
} from './cli-pager.js';
import {
  type SearchMode,
} from './search-core.js';
import {
  parseRetrievalViews,
  type RetrievalViewKind,
} from './retrieval-views.js';
import {
  type QueryDecompositionBudget,
} from './query-decomposition.js';
import {
  parseRecencyFilterRange,
  type SimilaritySearchFilters,
} from './search-filters.js';

export type SearchFormat = 'md' | 'json' | 'vimgrep' | 'compact';

export type SearchHighlightMode = 'auto' | 'always' | 'never';

const DEFAULT_SEARCH_SNIPPET_LINES = 5;

export interface SearchArgs {
  query: string | null;
  kb?: string;
  model?: string;
  threshold?: number;
  thresholdAuto: boolean;
  since?: string;
  until?: string;
  extensions: string[];
  pathGlob?: string;
  tags: string[];
  k: number;
  format: SearchFormat;
  refresh: boolean;
  stdin: boolean;
  groupBySource: boolean;
  mode: SearchMode;
  timing: boolean;
  pager: PagerFlag;
  interactive: boolean;
  batchJsonl: boolean;
  noCache: boolean;
  freshness: boolean;
  verbosity: Verbosity;
  highlight: SearchHighlightMode;
  snippetLines?: number;
  color: ColorMode;
  colorExplicit: boolean;
  explainEmpty: boolean;
  explain: boolean;
  neighborContext?: NeighborContextOptions;
  gateOverride?: RelevanceGateOverride;
  rerankOverride?: RerankOverride;
  diverse: boolean;
  antiQueries: string[];
  plusQueries: string[];
  minusQueries: string[];
  taskContext?: string;
  taskContextFile?: string;
  lexicalUnit: LexicalRankingUnit;
  retrievalViews?: RetrievalViewKind[];
  candidatePoolK?: number;
  rrfWeights: Partial<HybridRrfWeights>;
  rrfWeightsExplicit: boolean;
  decompose: boolean;
  decomposeProvider: 'rule' | 'llm';
  decomposeBudget: Partial<QueryDecompositionBudget>;
}

export function parseSearchArgs(rest: string[]): SearchArgs {
  let snippetExplicit = false;
  // Issue #739 — resolve the shared --quiet/--verbose flags first, then parse
  // the command-specific flags from what remains.
  const { verbosity, rest: args } = extractVerbosity(rest);
  const out: SearchArgs = {
    query: null,
    k: 10,
    format: 'md',
    refresh: false,
    stdin: false,
    thresholdAuto: false,
    groupBySource: false,
    mode: 'dense',
    timing: false,
    pager: null,
    interactive: false,
    batchJsonl: false,
    noCache: false,
    freshness: true,
    verbosity,
    highlight: 'auto',
    color: 'auto',
    colorExplicit: false,
    explainEmpty: false,
    explain: false,
    diverse: false,
    antiQueries: [],
    plusQueries: [],
    minusQueries: [],
    extensions: [],
    tags: [],
    lexicalUnit: 'chunk',
    rrfWeights: {},
    rrfWeightsExplicit: false,
    decompose: false,
    decomposeProvider: 'rule',
    decomposeBudget: {},
  };
  for (const raw of args) {
    if (raw === '--refresh') { out.refresh = true; continue; }
    if (raw === '--stdin')   { out.stdin = true; continue; }
    if (raw === '--group-by-source') { out.groupBySource = true; continue; }
    if (raw === '--timing') { out.timing = true; continue; }
    if (raw === '--pager') { out.pager = true; continue; }
    if (raw === '--no-pager') { out.pager = false; continue; }
    if (raw === '--no-cache') { out.noCache = true; continue; }
    if (raw === '--highlight') { out.highlight = 'always'; continue; }
    if (raw === '--no-highlight') { out.highlight = 'never'; continue; }
    if (raw === '--snippet') {
      snippetExplicit = true;
      out.snippetLines = DEFAULT_SEARCH_SNIPPET_LINES;
      continue;
    }
    if (raw === '--full') {
      snippetExplicit = true;
      out.snippetLines = undefined;
      continue;
    }
    if (raw === '--gate') { out.gateOverride = 'on'; continue; }
    if (raw === '--no-gate') { out.gateOverride = 'off'; continue; }
    if (raw === '--rerank') { out.rerankOverride = 'on'; continue; }
    if (raw === '--no-rerank') { out.rerankOverride = 'off'; continue; }
    if (raw === '--no-freshness') { out.freshness = false; continue; }
    if (raw === '--explain-empty') { out.explainEmpty = true; continue; }
    if (raw === '--explain') { out.explain = true; continue; }
    if (raw === '--diverse') { out.diverse = true; continue; }
    if (raw === '--decompose') { out.decompose = true; continue; }
    if (raw === '--interactive' || raw === '-i') { out.interactive = true; continue; }
    if (raw === '--batch-jsonl') { out.batchJsonl = true; out.format = 'json'; continue; }
    if (raw.startsWith('--context-before=')) {
      out.neighborContext = {
        ...out.neighborContext,
        before: parseNeighborContextCount(raw, '--context-before='),
      };
      continue;
    }
    if (raw.startsWith('--context-after=')) {
      out.neighborContext = {
        ...out.neighborContext,
        after: parseNeighborContextCount(raw, '--context-after='),
      };
      continue;
    }
    if (raw.startsWith('--context-window=')) {
      const count = parseNeighborContextCount(raw, '--context-window=');
      out.neighborContext = { ...out.neighborContext, before: count, after: count };
      continue;
    }
    if (raw.startsWith('--kb=')) { out.kb = raw.slice('--kb='.length); continue; }
    if (raw.startsWith('--model=')) { out.model = raw.slice('--model='.length); continue; }
    if (raw.startsWith('--task-context=')) { out.taskContext = raw.slice('--task-context='.length); continue; }
    if (raw.startsWith('--task-context-file=')) { out.taskContextFile = raw.slice('--task-context-file='.length); continue; }
    if (raw.startsWith('--anti-query=')) {
      out.antiQueries.push(parseNonEmptyComponent(raw, '--anti-query='));
      continue;
    }
    if (raw.startsWith('--plus=')) {
      out.plusQueries.push(parseNonEmptyComponent(raw, '--plus='));
      continue;
    }
    if (raw.startsWith('--minus=')) {
      out.minusQueries.push(parseNonEmptyComponent(raw, '--minus='));
      continue;
    }
    if (raw.startsWith('--mode=')) {
      const v = raw.slice('--mode='.length);
      if (v !== 'dense' && v !== 'lexical' && v !== 'hybrid' && v !== 'auto') {
        throw new Error(`invalid --mode: ${raw} (expected 'dense', 'lexical', 'hybrid', or 'auto')`);
      }
      out.mode = v; continue;
    }
    if (raw.startsWith('--lexical-unit=')) {
      const v = raw.slice('--lexical-unit='.length);
      if (v !== 'chunk' && v !== 'source') {
        throw new Error(`invalid --lexical-unit: ${raw} (expected 'chunk' or 'source')`);
      }
      out.lexicalUnit = v; continue;
    }
    if (raw.startsWith('--dense-weight=')) {
      const value = raw.slice('--dense-weight='.length);
      if (value.trim() === '') throw new Error(`invalid --dense-weight: ${raw}`);
      out.rrfWeights.dense = parseHybridRrfWeight(
        value,
        '--dense-weight',
      );
      out.rrfWeightsExplicit = true;
      continue;
    }
    if (raw.startsWith('--lexical-weight=')) {
      const value = raw.slice('--lexical-weight='.length);
      if (value.trim() === '') throw new Error(`invalid --lexical-weight: ${raw}`);
      out.rrfWeights.lexical = parseHybridRrfWeight(
        value,
        '--lexical-weight',
      );
      out.rrfWeightsExplicit = true;
      continue;
    }
    if (raw.startsWith('--retrieval-views=')) {
      out.retrievalViews = parseRetrievalViews(raw.slice('--retrieval-views='.length));
      if (out.retrievalViews.length === 0) out.retrievalViews = undefined;
      continue;
    }
    if (raw.startsWith('--decompose-provider=')) {
      const v = raw.slice('--decompose-provider='.length);
      if (v !== 'rule' && v !== 'llm') {
        throw new Error(`invalid --decompose-provider: ${raw} (expected 'rule' or 'llm')`);
      }
      out.decomposeProvider = v;
      continue;
    }
    if (raw.startsWith('--decompose-max-subqueries=')) {
      out.decomposeBudget.maxSubqueries = parsePositiveFlag(raw, '--decompose-max-subqueries=');
      continue;
    }
    if (raw.startsWith('--decompose-max-iterations=')) {
      out.decomposeBudget.maxIterations = parsePositiveFlag(raw, '--decompose-max-iterations=');
      continue;
    }
    if (raw.startsWith('--decompose-max-candidates=')) {
      out.decomposeBudget.maxTotalCandidates = parsePositiveFlag(raw, '--decompose-max-candidates=');
      continue;
    }
    if (raw.startsWith('--decompose-timeout-ms=')) {
      out.decomposeBudget.timeoutMs = parsePositiveFlag(raw, '--decompose-timeout-ms=');
      continue;
    }
    if (raw.startsWith('--threshold=')) {
      const v = raw.slice('--threshold='.length);
      if (v === 'auto') { out.thresholdAuto = true; continue; }
      const n = parseFiniteNumberFlag(v);
      if (!Number.isFinite(n)) throw new Error(`invalid --threshold: ${raw}`);
      out.threshold = n; continue;
    }
    if (raw.startsWith('--since=')) { out.since = raw.slice('--since='.length); continue; }
    if (raw.startsWith('--until=')) { out.until = raw.slice('--until='.length); continue; }
    if (raw.startsWith('--extension=')) {
      out.extensions.push(parseNonEmptyComponent(raw, '--extension='));
      continue;
    }
    if (raw.startsWith('--tag=')) {
      out.tags.push(parseNonEmptyComponent(raw, '--tag='));
      continue;
    }
    if (raw.startsWith('--path-glob=')) {
      out.pathGlob = parseNonEmptyComponent(raw, '--path-glob=');
      continue;
    }
    if (raw.startsWith('--k=')) {
      const n = Number(raw.slice('--k='.length));
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --k: ${raw}`);
      out.k = n; continue;
    }
    if (raw.startsWith('--candidate-pool-k=')) {
      const n = Number(raw.slice('--candidate-pool-k='.length));
      if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid --candidate-pool-k: ${raw}`);
      out.candidatePoolK = n; continue;
    }
    if (raw.startsWith('--format=')) {
      const v = raw.slice('--format='.length);
      if (v !== 'md' && v !== 'json' && v !== 'vimgrep' && v !== 'compact' && v !== 'table') {
        throw new Error(`invalid --format: ${raw}`);
      }
      out.format = v === 'table' ? 'compact' : v; continue;
    }
    if (raw.startsWith('--highlight=')) {
      const v = raw.slice('--highlight='.length);
      if (v !== 'auto' && v !== 'always' && v !== 'never') {
        throw new Error(`invalid --highlight: ${raw} (expected 'auto', 'always', or 'never')`);
      }
      out.highlight = v; continue;
    }
    if (raw.startsWith('--snippet=')) {
      snippetExplicit = true;
      out.snippetLines = parseSearchSnippetCount(raw.slice('--snippet='.length), '--snippet');
      continue;
    }
    if (raw.startsWith('--color=')) {
      out.color = parseColorMode(raw.slice('--color='.length));
      out.colorExplicit = true;
      continue;
    }
    if (raw.startsWith('--view=')) {
      const v = raw.slice('--view='.length);
      if (v !== 'compact') throw new Error(`invalid --view: ${raw} (expected 'compact')`);
      out.format = 'compact'; continue;
    }
    if (raw.startsWith('--')) throw new Error(`unknown flag: ${raw}`);
    if (out.query === null) { out.query = raw; continue; }
    throw new Error(`unexpected argument: ${raw}`);
  }
  if (hasRecencyFilter(out)) {
    parseRecencyFilterRange({ since: out.since, until: out.until });
  }
  if (!snippetExplicit) {
    out.snippetLines = parseSearchSnippetEnv(process.env.KB_SEARCH_SNIPPET);
  }
  return out;
}

export function hasRecencyFilter(args: Pick<SearchArgs, 'since' | 'until'>): boolean {
  return args.since !== undefined || args.until !== undefined;
}

export function hasMetadataFilter(args: Pick<SearchArgs, 'extensions' | 'pathGlob' | 'tags'>): boolean {
  return args.extensions.length > 0 || args.pathGlob !== undefined || args.tags.length > 0;
}

// Mirror the MCP `retrieve_knowledge` filter semantics exactly (#790): the
// engine ANDs `extensions`/`path_glob`/`tags` with each other and with the
// KB scope + dense threshold when that threshold applies, and requires ALL
// tags to be present. We hand the
// parsed flags straight to `SimilaritySearchFilters` so normalization (case-
// insensitive extensions, KB-name-stripped glob, ALL-match tags) stays owned
// by the shared engine rather than duplicated on the CLI.
export function searchFiltersFromArgs(
  args: Pick<SearchArgs, 'since' | 'until' | 'extensions' | 'pathGlob' | 'tags'>,
): SimilaritySearchFilters | undefined {
  if (!hasRecencyFilter(args) && !hasMetadataFilter(args)) return undefined;
  return {
    since: args.since,
    until: args.until,
    extensions: args.extensions.length > 0 ? args.extensions : undefined,
    pathGlob: args.pathGlob,
    tags: args.tags.length > 0 ? args.tags : undefined,
  };
}

function parseNonEmptyComponent(raw: string, prefix: string): string {
  const value = raw.slice(prefix.length);
  if (value.trim() === '') {
    throw new Error(`invalid ${prefix.slice(0, -1)}: value must not be empty`);
  }
  return value;
}

function parsePositiveFlag(raw: string, prefix: string): number {
  const n = Number(raw.slice(prefix.length));
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`invalid ${prefix.slice(0, -1)}: ${raw} (expected positive integer)`);
  }
  return n;
}

function parseSearchSnippetEnv(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === '') return undefined;
  const normalized = value.toLocaleLowerCase();
  if (normalized === 'false' || normalized === 'off' || normalized === 'no' || normalized === '0') {
    return undefined;
  }
  if (normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return DEFAULT_SEARCH_SNIPPET_LINES;
  }
  return parseSearchSnippetCount(value, 'KB_SEARCH_SNIPPET');
}

function parseSearchSnippetCount(value: string, source: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`invalid ${source}: ${value} (expected positive integer)`);
  }
  return n;
}

function parseNeighborContextCount(raw: string, prefix: string): number {
  const n = parseNonNegativeIntFlag(raw.slice(prefix.length));
  if (!Number.isInteger(n) || n > MAX_NEIGHBOR_CONTEXT_WINDOW) {
    throw new Error(`invalid ${prefix.slice(0, -1)}: ${raw} (expected integer 0-${MAX_NEIGHBOR_CONTEXT_WINDOW})`);
  }
  return n;
}

export function hasNeighborContext(parsed: SearchArgs): boolean {
  const before = parsed.neighborContext?.before ?? 0;
  const after = parsed.neighborContext?.after ?? 0;
  return before > 0 || after > 0;
}

export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}
