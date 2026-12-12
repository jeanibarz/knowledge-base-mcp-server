// Output sink and render-option helpers for `kb search` (pager, highlight, hyperlink, snippets, failures).

import {
  exitCodeForFailure,
  formatKbSearchFailureJson,
  formatKbSearchFailureStderr,
  type SearchFailure,
} from './search-errors-core.js';
import {
  type RetrievalHighlightOptions,
  type RetrievalSnippetOptions,
} from './formatter.js';
import {
  resolveColorEnabled,
  type ColorMode,
} from './color.js';
import {
  parseRerankFlag,
} from './reranker.js';
import {
  writeMaybePagedOutput,
} from './cli-pager.js';
import {
  type EffectiveSearchMode,
} from './search-core.js';
import {
  currentCliRequestIdForOutput,
} from './canonical-log.js';
import {
  KB_RETRIEVAL_VIEWS_ENV,
  formatRetrievalViews,
  type RetrievalViewKind,
} from './retrieval-views.js';
import {
  SearchArgs,
  SearchFormat,
  SearchHighlightMode,
} from './cli-search-args.js';
import {
  RunSearchDeps,
} from './cli-search-deps.js';

export async function writeSearchOutput(
  parsed: SearchArgs,
  deps: RunSearchDeps,
  output: string,
): Promise<void> {
  await (deps.writeOutput ?? writeMaybePagedOutput)(output, {
    flag: parsed.pager,
    format: parsed.format,
    env: process.env,
    stdoutIsTTY: process.stdout.isTTY === true,
    stdout: process.stdout,
    stderr: process.stderr,
  });
}

export async function withRetrievalViewsForIngest<T>(
  views: readonly RetrievalViewKind[] | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (views === undefined || views.length === 0) return fn();
  const previous = process.env[KB_RETRIEVAL_VIEWS_ENV];
  process.env[KB_RETRIEVAL_VIEWS_ENV] = formatRetrievalViews(views);
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env[KB_RETRIEVAL_VIEWS_ENV];
    } else {
      process.env[KB_RETRIEVAL_VIEWS_ENV] = previous;
    }
  }
}

export function buildSearchHighlightOptions(
  parsed: SearchArgs,
  query: string,
): RetrievalHighlightOptions | undefined {
  if (!shouldHighlightSearchOutput(parsed, process.env, process.stdout.isTTY === true)) {
    return undefined;
  }
  const terms = extractSearchHighlightTerms(query);
  return terms.length === 0 ? undefined : { terms };
}

/**
 * Issue #976 — OSC-8 hyperlinks reuse the same `--color`/`NO_COLOR`/TTY gate
 * as ANSI color, with no separate flag. Unlike highlighting, `--highlight`
 * never forces this on/off: a non-default `--highlight` is a back-compat
 * color override for query-term bolding only, not for hyperlink escapes.
 */
export function shouldHyperlinkSearchOutput(
  parsed: { format: SearchFormat; color?: ColorMode; colorExplicit?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  stdoutIsTTY: boolean = process.stdout.isTTY === true,
): boolean {
  if (parsed.format !== 'md') return false;
  const flag: ColorMode | undefined = parsed.colorExplicit ? parsed.color ?? 'auto' : undefined;
  return resolveColorEnabled({ flag, env, isTTY: stdoutIsTTY });
}

export function buildSearchHyperlinkFlag(parsed: SearchArgs): boolean {
  return shouldHyperlinkSearchOutput(parsed, process.env, process.stdout.isTTY === true);
}

/**
 * Issue #1130 — the interactive picker routes its focused-row highlight through
 * the same unified color resolver (#659) as the rest of search, so the
 * documented `--color` > `NO_COLOR` > `KB_COLOR` > TTY precedence applies to the
 * picker frame too (previously it checked only `NO_COLOR`). Like the hyperlink
 * gate and unlike query-term highlighting, `--highlight` is not a color override
 * for the picker — only an explicit `--color` flag is. The picker draws its
 * frames to stderr, so `auto` resolution keys off stderr's TTY.
 */
export function shouldColorizePicker(
  parsed: { color?: ColorMode; colorExplicit?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  stderrIsTTY: boolean = process.stderr.isTTY === true,
): boolean {
  const flag: ColorMode | undefined = parsed.colorExplicit ? parsed.color ?? 'auto' : undefined;
  return resolveColorEnabled({ flag, env, isTTY: stderrIsTTY });
}

export function buildSearchSnippetOptions(
  parsed: Pick<SearchArgs, 'snippetLines'>,
  query: string,
): RetrievalSnippetOptions | undefined {
  return parsed.snippetLines === undefined
    ? undefined
    : { lines: parsed.snippetLines, terms: extractSearchHighlightTerms(query) };
}

export function shouldHighlightSearchOutput(
  parsed: { format: SearchFormat; highlight: SearchHighlightMode; color?: ColorMode; colorExplicit?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  stdoutIsTTY: boolean = process.stdout.isTTY === true,
): boolean {
  // Highlighting only applies to markdown, and `--highlight=never` is a hard
  // off switch for this specific feature regardless of the color decision.
  if (parsed.format !== 'md') return false;
  if (parsed.highlight === 'never') return false;
  // Route the colorize decision through the unified resolver (#659). An explicit
  // `--color` is authoritative; otherwise a non-default `--highlight` acts as the
  // color flag for back-compat (so `--highlight=always` still forces ANSI through
  // a pipe). When neither is set the flag is left undefined so NO_COLOR, KB_COLOR,
  // and TTY detection inside the resolver decide.
  const flag: ColorMode | undefined = parsed.colorExplicit
    ? parsed.color ?? 'auto'
    : parsed.highlight !== 'auto'
      ? parsed.highlight
      : undefined;
  return resolveColorEnabled({ flag, env, isTTY: stdoutIsTTY });
}

export function extractSearchHighlightTerms(query: string): string[] {
  const terms = query
    .normalize('NFKC')
    .match(/[\p{L}\p{N}_./:@+-]+/gu) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const trimmed = term.trim();
    if (trimmed === '') continue;
    if (!/[\p{L}\p{N}]/u.test(trimmed)) continue;
    const key = trimmed.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.sort((left, right) => right.length - left.length);
}

export function warnIfRerankIgnored(parsed: SearchArgs, effectiveMode: EffectiveSearchMode): void {
  let enabled: boolean;
  if (parsed.rerankOverride === 'on') {
    enabled = true;
  } else if (parsed.rerankOverride === 'off') {
    enabled = false;
  } else {
    try {
      enabled = parseRerankFlag(process.env.KB_RERANK);
    } catch (err) {
      process.stderr.write(
        `kb search: invalid KB_RERANK ignored under --mode=${effectiveMode}: ${(err as Error).message}\n`,
      );
      return;
    }
  }
  if (enabled && effectiveMode !== 'hybrid') {
    process.stderr.write(`kb search: rerank is currently hybrid-only; ignored under --mode=${effectiveMode}\n`);
  }
}

/**
 * `--interactive` opens a TTY picker, but only for human-readable output.
 * Structured/compact surfaces are consumed by agents, editors, or scan-heavy
 * terminal workflows; if both `-i` and one of those formats are passed, the
 * format wins so callers that pass both stay deterministic (#215, #432).
 */
export function shouldUsePicker(parsed: { interactive: boolean; format: SearchFormat }): boolean {
  if (!parsed.interactive) return false;
  if (parsed.format === 'json' || parsed.format === 'vimgrep' || parsed.format === 'compact') return false;
  return true;
}

export function reportFailure(failure: SearchFailure, format: SearchFormat): number {
  const requestId = currentCliRequestIdForOutput();
  if (format === 'json') {
    process.stdout.write(formatKbSearchFailureJson(failure, requestId));
  } else {
    process.stderr.write(formatKbSearchFailureStderr(failure, requestId));
  }
  return exitCodeForFailure(failure);
}
