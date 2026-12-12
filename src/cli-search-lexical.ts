// `kb search --mode=lexical` runner.

import { EXIT } from './cli-exit-codes.js';
import * as path from 'path';
import {
  FRONTMATTER_EXTRAS_WIRE_VISIBLE,
  KB_EDITOR_URI,
} from './config/retrieval.js';
import {
  KNOWLEDGE_BASES_ROOT_DIR,
} from './config/paths.js';
import {
  formatRetrievalAsJson,
  formatRetrievalAsCompactTable,
  formatRetrievalAsMarkdown,
  formatRetrievalAsVimgrep,
  type ScoredDocument,
} from './formatter.js';
import {
  runPicker,
} from './cli-search-picker.js';
import {
  listKnowledgeBases,
} from './kb-fs.js';
import {
  withWriteLock,
} from './write-lock.js';
import {
  formatKnowledgeBaseSuggestions,
} from './cli-shared.js';
import {
  compactTimingPayload,
  elapsedMs,
  formatTimingFooter,
  nowMs,
  type TimingPayload,
} from './timing-core.js';
import {
  LexicalIndex,
  lexicalIndexFilePath,
  type LexicalSearchResult,
} from './lexical-index.js';
import {
  listLexicalKbs,
} from './hybrid-retrieval.js';
import {
  formatAutoModeHeader,
  type AutoSearchModeDecision,
} from './search-core.js';
import {
  SearchArgs,
} from './cli-search-args.js';
import {
  DEFAULT_RUN_SEARCH_DEPS,
  RunSearchDeps,
} from './cli-search-deps.js';
import {
  buildSearchHighlightOptions,
  buildSearchHyperlinkFlag,
  buildSearchSnippetOptions,
  shouldColorizePicker,
  shouldUsePicker,
  withRetrievalViewsForIngest,
  writeSearchOutput,
} from './cli-search-output.js';
import {
  requestIdField,
  retrievalViewsJson,
} from './cli-search-format.js';

interface LexicalKbResult {
  kbName: string;
  kbPath: string;
  refreshSummary: { added: number; updated: number; removed: number; failed: number; totalFiles: number; totalChunks: number } | null;
  hits: LexicalSearchResult[];
  error?: Error;
}

export async function runLexicalSearch(
  parsed: SearchArgs,
  timing: TimingPayload | null = null,
  totalStartedAt: number = nowMs(),
  autoModeDecision: AutoSearchModeDecision | null = null,
  deps: RunSearchDeps = DEFAULT_RUN_SEARCH_DEPS,
): Promise<number> {
  if (parsed.thresholdAuto || parsed.threshold !== undefined) {
    process.stderr.write('kb search: --threshold/--threshold=auto are dense-only; ignored under --mode=lexical\n');
  }
  if (parsed.groupBySource) {
    process.stderr.write('kb search: --group-by-source is dense-only in stage 1; ignored under --mode=lexical\n');
  }

  const query = parsed.query as string;

  let kbs: Array<{ kbName: string; kbPath: string }>;
  try {
    const startedAt = nowMs();
    kbs = await (deps.listLexicalKbs ?? listLexicalKbs)(parsed.kb);
    if (timing) timing.lexical_kb_list_ms = elapsedMs(startedAt);
  } catch (err) {
    process.stderr.write(`kb search (lexical): could not list KBs: ${(err as Error).message}\n`);
    return EXIT.INTERNAL;
  }
  if (parsed.kb && kbs.length === 0) {
    process.stderr.write(`kb search (lexical): KB not found: ${parsed.kb}\n`);
    try {
      const available = await (deps.listKnowledgeBases ?? listKnowledgeBases)(KNOWLEDGE_BASES_ROOT_DIR);
      const suggestions = formatKnowledgeBaseSuggestions(parsed.kb, available);
      if (suggestions) process.stderr.write(`${suggestions}\n`);
    } catch {
      // Keep the original lexical not-found diagnostic when the root cannot
      // be enumerated.
    }
    return EXIT.USAGE;
  }

  const perKb: LexicalKbResult[] = [];
  const lexicalStartedAt = nowMs();
  for (const { kbName, kbPath } of kbs) {
    let index: LexicalIndex;
    try {
      const loadLexicalIndex = deps.loadLexicalIndex ?? LexicalIndex.load.bind(LexicalIndex);
      index = await loadLexicalIndex(kbName, kbPath);
    } catch (err) {
      perKb.push({ kbName, kbPath, refreshSummary: null, hits: [], error: err as Error });
      continue;
    }

    let refreshSummary: LexicalKbResult['refreshSummary'] = null;
    if (parsed.refresh || index.numFiles() === 0) {
      try {
        refreshSummary = await withWriteLock(
          path.dirname(lexicalIndexFilePath(kbName)),
          () => withRetrievalViewsForIngest(parsed.retrievalViews, async () => {
            const summary = await index.refresh();
            await index.save();
            return summary;
          }),
        );
      } catch (err) {
        perKb.push({ kbName, kbPath, refreshSummary: null, hits: [], error: err as Error });
        continue;
      }
    }

    let hits: LexicalSearchResult[];
    try {
      hits = await index.query(query, parsed.k, {
        unit: parsed.lexicalUnit,
        retrievalViews: parsed.retrievalViews,
      });
    } catch (err) {
      perKb.push({ kbName, kbPath, refreshSummary, hits: [], error: err as Error });
      continue;
    }
    perKb.push({ kbName, kbPath, refreshSummary, hits });
  }
  if (timing) {
    timing.lexical_search_ms = elapsedMs(lexicalStartedAt);
    timing.total_ms = elapsedMs(totalStartedAt);
  }

  // Merge across KBs by score (BM25 score is positive; higher is better).
  const merged: LexicalSearchResult[] = [];
  for (const row of perKb) {
    for (const hit of row.hits) {
      merged.push(hit);
    }
  }
  merged.sort((a, b) => b.score - a.score);
  const topK = merged.slice(0, parsed.k);

  const errors = perKb.filter((r) => r.error);
  for (const e of errors) {
    process.stderr.write(`kb search (lexical): ${e.kbName} — ${e.error?.message ?? 'unknown error'}\n`);
  }
  if (errors.length === 0 && timing && deps.onSearchTiming !== undefined) {
    deps.onSearchTiming({
      mode: 'lexical',
      status: 'success',
      totalMs: typeof timing.total_ms === 'number' ? timing.total_ms : elapsedMs(totalStartedAt),
      timing,
    });
  }

  // For format reuse, transform LexicalSearchResult into the dense
  // shape `{...Document, score}` that formatRetrievalAs* expect.
  const formatted = topK.map((h) => {
    const obj: Record<string, unknown> & { pageContent: string; metadata: Record<string, unknown>; score: number } = {
      pageContent: h.pageContent,
      metadata: h.metadata,
      score: h.score,
    };
    return obj;
  });

  if (shouldUsePicker(parsed)) {
    return runPicker({ results: formatted as ScoredDocument[], color: shouldColorizePicker(parsed) });
  }

  if (parsed.format === 'json') {
    const payload = {
      mode: 'lexical' as const,
      ...(autoModeDecision
        ? { requested_mode: 'auto' as const, auto_mode: autoModeDecision }
        : {}),
      results: formatRetrievalAsJson(
        formatted as never,
        FRONTMATTER_EXTRAS_WIRE_VISIBLE,
        KB_EDITOR_URI,
        buildSearchSnippetOptions(parsed, query),
      ),
      knowledge_bases: perKb.map((r) => ({
        kb: r.kbName,
        files: r.refreshSummary?.totalFiles ?? null,
        chunks: r.refreshSummary?.totalChunks ?? null,
        refresh: r.refreshSummary
          ? {
              added: r.refreshSummary.added,
              updated: r.refreshSummary.updated,
              removed: r.refreshSummary.removed,
              failed: r.refreshSummary.failed,
            }
          : null,
        error: r.error ? r.error.message : null,
      })),
      lexical: { unit: parsed.lexicalUnit },
      ...(retrievalViewsJson(parsed.retrievalViews) !== null
        ? { retrieval_views: retrievalViewsJson(parsed.retrievalViews) }
        : {}),
      ...(parsed.timing && timing ? { timing: compactTimingPayload(timing) } : {}),
      ...(parsed.timing && timing ? requestIdField() : {}),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (parsed.format === 'vimgrep') {
    const out = formatRetrievalAsVimgrep(formatted as never);
    if (out !== '') process.stdout.write(`${out}\n`);
  } else if (parsed.format === 'compact') {
    let output = '';
    if (autoModeDecision) {
      output += `${formatAutoModeHeader(autoModeDecision)}\n\n`;
    }
    output += `${formatRetrievalAsCompactTable(formatted as never, {
      mode: 'lexical',
      gate: 'bypassed',
      width: process.stdout.columns,
    })}\n`;
    const summary = `${perKb.length} KB(s), ${errors.length} error(s), unit=${parsed.lexicalUnit}`;
    output += `> _Lexical status: ${summary}._\n`;
    if (parsed.timing && timing) {
      output += `${formatTimingFooter('Timing', timing)}\n`;
    }
    await writeSearchOutput(parsed, deps, output);
  } else {
    let output = '';
    if (autoModeDecision) {
      output += `${formatAutoModeHeader(autoModeDecision)}\n\n`;
    }
    output += `> _Mode: lexical (BM25, unit=${parsed.lexicalUnit}). Stage 1 — debug surface; see #206._\n\n`;
    if (formatted.length === 0) {
      output += `_No matches._\n\n`;
    } else {
      output += `${formatRetrievalAsMarkdown(
        formatted as never,
        FRONTMATTER_EXTRAS_WIRE_VISIBLE,
        KB_EDITOR_URI,
        buildSearchHighlightOptions(parsed, query),
        buildSearchSnippetOptions(parsed, query),
        buildSearchHyperlinkFlag(parsed),
      )}\n\n`;
    }
    const summaryLines = perKb.map((r) => {
      if (r.error) return `- ${r.kbName}: error — ${r.error.message}`;
      const f = r.refreshSummary;
      const counts = f
        ? `${f.totalFiles} file(s), ${f.totalChunks} chunk(s)` +
          (f.added || f.updated || f.removed || f.failed
            ? ` (refresh: +${f.added}/~${f.updated}/-${f.removed}, ${f.failed} failed)`
            : '')
        : '(no refresh this run)';
      return `- ${r.kbName}: ${counts}`;
    });
    output += `> _Lexical index status:_\n${summaryLines.join('\n')}\n`;
    if (parsed.timing && timing) {
      output += `\n${formatTimingFooter('Timing', timing)}\n`;
    }
    await writeSearchOutput(parsed, deps, output);
  }

  return errors.length > 0 ? EXIT.INTERNAL : EXIT.OK;
}
