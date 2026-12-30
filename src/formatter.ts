// RFC 012 §4.9 — extracted from KnowledgeBaseServer.ts so both the MCP
// surface and the CLI can produce byte-equal markdown output without the
// CLI having to import the MCP class (which would drag in McpServer,
// StdioServerTransport, SseHost, ReindexTriggerWatcher, and zod).

import type { Document } from '@langchain/core/documents';
import { buildChunkCitation, type ChunkCitation } from './chunk-id.js';
import type { CanonicalDegradedStage } from './canonical-log.js';
import { ANSI_BOLD, ANSI_BOLD_OFF } from './color.js';
import { KB_EDITOR_URI, type KBEditorUriMode } from './config/retrieval.js';
import {
  applyInjectionGuard,
  isInjectionGuardBypassed,
  resolveInjectionGuardOptions,
  type InjectionGuardOptions,
} from './injection-guard.js';
import { getInjectionSignals, type InjectionSignal } from './kb-shield.js';

/**
 * Score-bearing search result. Mirrors the shape `FaissIndexManager.similaritySearch`
 * returns (Document + score grafted on as a non-standard field).
 */
export interface ScoredDocument extends Document {
  score?: number;
  rerankScore?: number;
  matchType?: 'semantic';
  semanticMatch?: true;
  contextChunks?: ContextDocument[];
  contextTruncated?: boolean;
}

export interface ContextDocument extends Document {
  matchType: 'context';
  semanticMatch: false;
  contextDirection: 'before' | 'after';
  contextDistance: number;
}

export interface RetrievalJsonResult {
  score: number | null;
  rerank_score?: number;
  content: string;
  snippet?: string;
  metadata: Record<string, unknown>;
  chunk_id?: string;
  editor_uri?: string;
  /**
   * Issue #217 — `kb-shield` retrieval-time prompt-injection signals. Populated
   * with an array (possibly empty) when `KB_SHIELD` is enabled; the field is
   * omitted when `KB_SHIELD=off`. Signals are evidence the downstream agent
   * uses to decide policy — the chunk's `content` is **never** modified.
   */
  injection_signals?: InjectionSignal[];
  match_type?: 'semantic';
  semantic_match?: true;
  context_chunks?: RetrievalJsonContextChunk[];
  context_truncated?: boolean;
}

export interface RetrievalJsonContextChunk {
  match_type: 'context';
  semantic_match: false;
  direction: 'before' | 'after';
  distance: number;
  content: string;
  metadata: Record<string, unknown>;
  chunk_id?: string;
  editor_uri?: string;
  injection_signals?: InjectionSignal[];
}

export interface GroupedRetrievalChunk extends RetrievalJsonResult {
  location: unknown | null;
}

/**
 * Direction of the per-hit `score`: `distance` (dense; lower is better) or
 * `similarity` (hybrid RRF; higher is better). Defaults to `distance`.
 */
export type GroupedScoreOrder = 'distance' | 'similarity';

export interface GroupedRetrievalSource {
  source: string;
  chunk_count: number;
  best_score: number | null;
  locations: Array<{ score: number | null; location: unknown | null }>;
  chunks: GroupedRetrievalChunk[];
}

export interface CompactRetrievalOptions {
  mode: 'dense' | 'lexical' | 'hybrid';
  gate: 'bypassed' | 'kept';
  width?: number;
}

export interface RetrievalHighlightOptions {
  terms: readonly string[];
}

export interface RetrievalSnippetOptions {
  terms: readonly string[];
  lines: number;
}

// Query-term highlighting emits ANSI bold; the escape codes live in `color.ts`
// so all ANSI output shares one source and one color-control decision (#659).

/**
 * Issue #976 — OSC-8 terminal hyperlink escape sequence
 * (`\x1b]8;;<URI>\x1b\\<TEXT>\x1b]8;;\x1b\\`). Wraps the displayed source path
 * in a clickable link for terminals that support it; terminals that don't
 * simply render the raw text, so this is safe to emit unconditionally once
 * the caller has already decided (via the shared `resolveColorEnabled` gate)
 * that escape sequences are appropriate for this stream.
 */
function stripTerminalControls(value: string): string {
  // Drop C0 (\x00-\x1f), DEL (\x7f), and C1 (\x80-\x9f) controls so untrusted
  // URIs or display text cannot inject OSC-8/ANSI escape sequences (#1609).
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    out += value[i];
  }
  return out;
}

function wrapOsc8Link(text: string, uri: string): string {
  return `\x1b]8;;${stripTerminalControls(uri)}\x1b\\${stripTerminalControls(text)}\x1b]8;;\x1b\\`;
}

/**
 * Chooses the OSC-8 target for a citation: an editor URI (if `KB_EDITOR_URI`
 * is configured) opens the file directly, otherwise the `kb://` resource URI
 * is the next best "something useful happens when clicked" target.
 */
function osc8CitationTarget(citation: ChunkCitation): string {
  return citation.editor_uri ?? citation.resource_uri;
}

/**
 * Strips `frontmatter.extras` from a chunk's metadata before wire
 * serialization unless the operator has opted back in via
 * `FRONTMATTER_EXTRAS_WIRE_VISIBLE=true`. RFC 011 §7.1 R1 — extras are a
 * leak surface the operator owns; the default posture is to suppress.
 *
 * Shallow-clones only the branches it mutates to avoid touching the
 * original `Document.metadata` (which is cached in the FAISS store).
 */
export function sanitizeMetadataForWire(
  metadata: Record<string, unknown>,
  extrasVisible: boolean,
): Record<string, unknown> {
  if (extrasVisible) return metadata;
  const fm = metadata.frontmatter;
  if (!fm || typeof fm !== 'object') return metadata;
  const fmObj = fm as Record<string, unknown>;
  if (!('extras' in fmObj)) return metadata;
  const { extras, ...fmWithoutExtras } = fmObj;
  void extras;
  return {
    ...metadata,
    frontmatter: fmWithoutExtras,
  };
}

const SEMANTIC_SEARCH_HEADER = '## Semantic Search Results';
const SEMANTIC_SEARCH_DISCLAIMER =
  '\n\n> **Disclaimer:** The provided results might not all be relevant. Please cross-check the relevance of the information.';
const NO_RESULTS_LINE = '_No similar results found._';

/**
 * Renders the empty-result body for `kb search` / `retrieve_knowledge`. With no
 * argument it matches the legacy `_No similar results found._` block; with an
 * `inlineGuidance` markdown fragment it injects that block between the
 * "no results" line and the disclaimer (issue #335).
 *
 * Issue #335 — CLI-only callers pass a staleness-derived inline tip so the
 * refresh command lands at the empty result, not just in the trailing footer.
 * MCP callers stay on the no-argument path and keep byte-equal output.
 */
export function formatRetrievalEmptyAsMarkdown(inlineGuidance?: string): string {
  const guidance = inlineGuidance ? `\n\n${inlineGuidance}` : '';
  return `${SEMANTIC_SEARCH_HEADER}\n\n${NO_RESULTS_LINE}${guidance}${SEMANTIC_SEARCH_DISCLAIMER}`;
}

/**
 * Produces the markdown body of a `retrieve_knowledge` / `kb search` response.
 * Byte-equal to the previous inline KnowledgeBaseServer formatting. Adding a
 * trailing freshness footer (CLI-only, RFC 012 §4.10) is the caller's
 * responsibility; this function owns body format only.
 */
export function formatRetrievalAsMarkdown(
  results: ScoredDocument[] | null | undefined,
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode = KB_EDITOR_URI,
  highlight?: RetrievalHighlightOptions,
  snippet?: RetrievalSnippetOptions,
  hyperlink?: boolean,
): string {
  if (!results || results.length === 0) {
    return formatRetrievalEmptyAsMarkdown();
  }
  const guardOptions = resolveInjectionGuardOptions();
  const formattedResults = results
    .map((doc, idx) => {
      const hasContextAnnotation = hasNeighborContextAnnotation(doc);
      const resultHeader = hasContextAnnotation
        ? `**Result ${idx + 1} (semantic match):**`
        : `**Result ${idx + 1}:**`;
      const sanitizedMetadata = sanitizeMetadataForWire(
        doc.metadata as Record<string, unknown>,
        extrasVisible,
      );
      // Issue #1348 — snippet/highlight run on the RAW content and the guard
      // wraps the transformed text, so the <untrusted-doc> envelope is never
      // line-sliced or ANSI-injected. (Reversed order corrupted the wrapper.)
      const guarded = guardRetrievalChunk(
        applyRetrievalHighlight(
          applyRetrievalSnippet(doc.pageContent.trim(), snippet),
          highlight,
        ),
        sanitizedMetadata,
        guardOptions,
      );
      const content = guarded.content;
      const citation = buildChunkCitation(guarded.metadata, editorUriMode);
      const metadata = JSON.stringify(guarded.metadata, null, 2);
      const scoreText = formatMarkdownRelevance(doc);
      const signals = getShieldSignals(doc.pageContent, sanitizedMetadata, guardOptions);
      const shieldFooter = formatInjectionMarkdown(signals);
      const contextText = formatContextChunksAsMarkdown(doc, extrasVisible, editorUriMode, highlight, hyperlink);
      return `${resultHeader}\n\n${scoreText}${content}\n\n${shieldFooter}${formatSourceBlock(metadata, citation, hyperlink)}${contextText}`;
    })
    .join('\n\n---\n\n');
  return `${SEMANTIC_SEARCH_HEADER}\n\n${formattedResults}${SEMANTIC_SEARCH_DISCLAIMER}`;
}

export function formatRetrievalGroupedBySourceAsMarkdown(
  results: ScoredDocument[] | null | undefined,
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode = KB_EDITOR_URI,
  highlight?: RetrievalHighlightOptions,
  snippet?: RetrievalSnippetOptions,
  hyperlink?: boolean,
  scoreOrder: GroupedScoreOrder = 'distance',
): string {
  const grouped = groupRetrievalBySource(results, extrasVisible, editorUriMode, snippet, scoreOrder, highlight);
  const similarity = scoreOrder === 'similarity';
  if (grouped.length === 0) {
    return formatRetrievalEmptyAsMarkdown();
  }
  const formattedResults = grouped
    .map((group, idx) => {
      const chunks = group.chunks
        .map((chunk, chunkIdx) => {
          const scoreText = formatScore(chunk.score);
          const locationText = formatLocation(chunk.location);
          const openUri = chunk.editor_uri;
          const openDisplay = openUri && hyperlink ? wrapOsc8Link(openUri, openUri) : openUri;
          const openText = openDisplay ? `\n   **Open:** ${openDisplay}` : '';
          const shieldText = formatInjectionGrouped(chunk.injection_signals);
          const typeText = chunk.match_type ? `\n   **Type:** ${chunk.match_type}` : '';
          // chunk.content/snippet/context_chunks already carry highlight
          // applied pre-wrap inside groupRetrievalBySource (#1348) — applying
          // it again here would inject ANSI into the wrapper tags.
          const content = (chunk.snippet ?? chunk.content).trim();
          const contextText = formatJsonContextChunksForGroupedMarkdown(chunk.context_chunks);
          const scoreLine = similarity
            ? `**Score (RRF, higher = better):** ${scoreText}` +
              (chunk.rerank_score !== undefined
                ? `\n   **Rerank score:** ${chunk.rerank_score.toFixed(2)} (higher = better)`
                : '')
            : `**Distance:** ${scoreText} (lower = better)`;
          return `${chunkIdx + 1}. ${scoreLine}${typeText}\n   **Location:** ${locationText}${openText}\n\n   ${indentChunkContent(content)}${shieldText}${contextText}`;
        })
        .join('\n\n');
      return (
        `**Source ${idx + 1}:** \`${group.source}\`\n\n` +
        (similarity
          ? `**Best score (RRF, higher = better):** ${formatScore(group.best_score)}\n\n`
          : `**Best distance:** ${formatScore(group.best_score)} (lower = better)\n\n`) +
        `**Chunk count:** ${group.chunk_count}\n\n` +
        `**Matching chunks:**\n\n${chunks}`
      );
    })
    .join('\n\n---\n\n');
  return `${SEMANTIC_SEARCH_HEADER}\n\n${formattedResults}${SEMANTIC_SEARCH_DISCLAIMER}`;
}

export function highlightQueryTerms(text: string, terms: readonly string[]): string {
  const normalizedTerms = normalizeHighlightTerms(terms);
  if (normalizedTerms.length === 0 || text === '') return text;
  const pattern = normalizedTerms.map(escapeRegex).join('|');
  return text.replace(new RegExp(pattern, 'giu'), (match) => `${ANSI_BOLD}${match}${ANSI_BOLD_OFF}`);
}

export function renderSearchSnippet(content: string, options: RetrievalSnippetOptions): string {
  const lines = content.split(/\r?\n/);
  const windowSize = Math.max(1, Math.floor(options.lines));
  if (lines.length <= windowSize) return content;

  const start = bestSnippetStart(lines, normalizeHighlightTerms(options.terms), windowSize);
  const end = Math.min(lines.length, start + windowSize);
  const out = lines.slice(start, end);
  if (start > 0) out.unshift('…');
  if (end < lines.length) out.push('…');
  return out.join('\n');
}

export function formatDegradedStagesFooter(stages: readonly CanonicalDegradedStage[] | undefined): string {
  if (stages === undefined || stages.length === 0) return '';
  const stageText = stages
    .map((stage) => stage.reason === undefined ? stage.stage : `${stage.stage} (${stage.reason})`)
    .join(', ');
  return `> _Degraded stages: ${stageText}._`;
}

function applyRetrievalHighlight(text: string, highlight: RetrievalHighlightOptions | undefined): string {
  return highlight ? highlightQueryTerms(text, highlight.terms) : text;
}

function applyRetrievalSnippet(text: string, snippet: RetrievalSnippetOptions | undefined): string {
  return snippet ? renderSearchSnippet(text, snippet) : text;
}

function bestSnippetStart(lines: readonly string[], terms: readonly string[], windowSize: number): number {
  const lastStart = Math.max(0, lines.length - windowSize);
  if (terms.length === 0) return 0;
  const pattern = new RegExp(terms.map(escapeRegex).join('|'), 'giu');
  const lineScores = lines.map((line) => (line.match(pattern) ?? []).length);
  // Prefer the densest matching window; when windows tie, choose the one whose
  // center is closest to the weighted center of all matched lines.
  const targetLine = weightedMatchLine(lineScores);
  let bestStart = 0;
  let bestScore = 0;
  for (let start = 0; start <= lastStart; start += 1) {
    let score = 0;
    for (let idx = start; idx < start + windowSize; idx += 1) {
      score += lineScores[idx] ?? 0;
    }
    if (
      score > bestScore ||
      (score === bestScore &&
        score > 0 &&
        windowDistance(start, windowSize, targetLine) < windowDistance(bestStart, windowSize, targetLine))
    ) {
      bestScore = score;
      bestStart = start;
    }
  }
  return bestScore === 0 ? 0 : bestStart;
}

function weightedMatchLine(lineScores: readonly number[]): number {
  let total = 0;
  let weighted = 0;
  lineScores.forEach((score, idx) => {
    total += score;
    weighted += score * idx;
  });
  return total === 0 ? 0 : weighted / total;
}

function windowDistance(start: number, windowSize: number, targetLine: number): number {
  return Math.abs(start + (windowSize - 1) / 2 - targetLine);
}

function normalizeHighlightTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const rawTerm of terms) {
    const term = rawTerm.trim();
    if (term === '') continue;
    if (!/[\p{L}\p{N}]/u.test(term)) continue;
    const key = term.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(term);
  }
  return normalized.sort((left, right) => right.length - left.length);
}

function escapeRegex(term: string): string {
  return term.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/**
 * Produces the JSON shape the CLI emits with `--format=json`. Includes the
 * sanitized metadata and the score as a top-level field so callers don't
 * have to dig into a nested object.
 */
export function formatRetrievalAsJson(
  results: ScoredDocument[] | null | undefined,
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode = KB_EDITOR_URI,
  snippet?: RetrievalSnippetOptions,
): RetrievalJsonResult[] {
  if (!results || results.length === 0) return [];
  const guardOptions = resolveInjectionGuardOptions();
  return results.map((doc) => {
    const metadata = sanitizeMetadataForWire(
      doc.metadata as Record<string, unknown>,
      extrasVisible,
    );
    const guarded = guardRetrievalChunk(doc.pageContent, metadata, guardOptions);
    const citation = buildChunkCitation(guarded.metadata, editorUriMode);
    const signals = getShieldSignals(doc.pageContent, metadata, guardOptions);
    return {
      score: doc.score ?? null,
      ...(doc.rerankScore !== undefined ? { rerank_score: doc.rerankScore } : {}),
      content: guarded.content,
      // Issue #1348 — slice the raw content, then wrap the slice, so the
      // <untrusted-doc> envelope survives in the snippet field.
      ...(snippet
        ? {
            snippet: guardRetrievalChunk(
              applyRetrievalSnippet(doc.pageContent, snippet),
              metadata,
              guardOptions,
            ).content,
          }
        : {}),
      metadata: guarded.metadata,
      ...(citation ? { chunk_id: citation.chunk_id } : {}),
      ...(citation?.editor_uri ? { editor_uri: citation.editor_uri } : {}),
      ...(signals !== undefined ? { injection_signals: signals } : {}),
      ...(hasNeighborContextAnnotation(doc)
        ? {
            match_type: 'semantic' as const,
            semantic_match: true as const,
          }
        : {}),
      ...(doc.contextChunks && doc.contextChunks.length > 0
        ? { context_chunks: formatContextChunksAsJson(doc.contextChunks, extrasVisible, editorUriMode) }
        : {}),
      ...(doc.contextTruncated ? { context_truncated: true } : {}),
    };
  });
}

export function groupRetrievalBySource(
  results: ScoredDocument[] | null | undefined,
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode = KB_EDITOR_URI,
  snippet?: RetrievalSnippetOptions,
  scoreOrder: GroupedScoreOrder = 'distance',
  highlight?: RetrievalHighlightOptions,
): GroupedRetrievalSource[] {
  if (!results || results.length === 0) return [];

  const groups: GroupedRetrievalSource[] = [];
  const bySource = new Map<string, GroupedRetrievalSource>();
  const guardOptions = resolveInjectionGuardOptions();

  results.forEach((doc, idx) => {
    const sanitizedMetadata = sanitizeMetadataForWire(
      doc.metadata as Record<string, unknown>,
      extrasVisible,
    );
    const source = getSourcePath(sanitizedMetadata, idx);
    let group = bySource.get(source);
    if (group === undefined) {
      group = { source, chunk_count: 0, best_score: null, locations: [], chunks: [] };
      bySource.set(source, group);
      groups.push(group);
    }

    const score = doc.score ?? null;
    const location = getChunkLocation(sanitizedMetadata);
    // Issue #1348 — highlight raw content first, then wrap, so ANSI codes can
    // never land inside the <untrusted-doc> tags themselves.
    const guarded = guardRetrievalChunk(
      applyRetrievalHighlight(doc.pageContent, highlight),
      sanitizedMetadata,
      guardOptions,
    );
    const citation = buildChunkCitation(guarded.metadata, editorUriMode);
    const signals = getShieldSignals(doc.pageContent, sanitizedMetadata, guardOptions);
    group.chunk_count += 1;
    group.best_score = bestScore(group.best_score, score, scoreOrder);
    group.locations.push({ score, location });
    group.chunks.push({
      score,
      ...(scoreOrder === 'similarity' && doc.rerankScore !== undefined ? { rerank_score: doc.rerankScore } : {}),
      content: guarded.content,
      ...(snippet
        ? {
            snippet: guardRetrievalChunk(
              applyRetrievalHighlight(
                applyRetrievalSnippet(doc.pageContent, snippet),
                highlight,
              ),
              sanitizedMetadata,
              guardOptions,
            ).content,
          }
        : {}),
      metadata: guarded.metadata,
      location,
      ...(citation ? { chunk_id: citation.chunk_id } : {}),
      ...(citation?.editor_uri ? { editor_uri: citation.editor_uri } : {}),
      ...(signals !== undefined ? { injection_signals: signals } : {}),
      ...(hasNeighborContextAnnotation(doc)
        ? {
            match_type: 'semantic' as const,
            semantic_match: true as const,
          }
        : {}),
      ...(doc.contextChunks && doc.contextChunks.length > 0
        ? { context_chunks: formatContextChunksAsJson(doc.contextChunks, extrasVisible, editorUriMode, highlight) }
        : {}),
      ...(doc.contextTruncated ? { context_truncated: true } : {}),
    });
  });

  return groups;
}

export function formatRetrievalAsVimgrep(
  results: ScoredDocument[] | null | undefined,
): string {
  if (!results || results.length === 0) return '';
  return results
    .map((doc, idx) => {
      const metadata = doc.metadata as Record<string, unknown>;
      const citation = buildChunkCitation(metadata, 'none');
      const fallbackPath = getSourcePath(metadata, idx);
      const preview = doc.pageContent.trim().replace(/\s+/g, ' ').slice(0, 80);
      return `${citation?.path ?? fallbackPath}:${citation?.line ?? 1}:${citation?.column ?? 0}:${preview}`;
    })
    .join('\n');
}

export function formatRetrievalAsCompactTable(
  results: ScoredDocument[] | null | undefined,
  options: CompactRetrievalOptions,
  extrasVisible = false,
): string {
  if (!results || results.length === 0) return '_No matches._';
  const guardOptions = resolveInjectionGuardOptions();
  const width = normalizeCompactWidth(options.width);
  const columns = compactColumnWidths(width);
  const header = [
    padCompact('Rank', columns.rank),
    padCompact('Score', columns.score),
    padCompact('KB', columns.kb),
    padCompact('Path', columns.path),
    padCompact('Lines', columns.lines),
    padCompact('Mode', columns.mode),
    padCompact('Gate', columns.gate),
    padCompact('Preview', columns.preview),
  ].join('  ');
  const separator = [
    '-'.repeat(columns.rank),
    '-'.repeat(columns.score),
    '-'.repeat(columns.kb),
    '-'.repeat(columns.path),
    '-'.repeat(columns.lines),
    '-'.repeat(columns.mode),
    '-'.repeat(columns.gate),
    '-'.repeat(columns.preview),
  ].join('  ');
  const rows = results.map((doc, idx) => {
    const metadata = sanitizeMetadataForWire(
      doc.metadata as Record<string, unknown>,
      extrasVisible,
    );
    const guarded = guardRetrievalChunk(doc.pageContent, metadata, guardOptions);
    const identity = compactIdentity(guarded.metadata, idx);
    // Issue #1348 — preview the inner text, not the envelope: a preview that
    // shows "<untrusted-doc src=…>" tells the operator nothing.
    const preview = compactPreview(doc.pageContent);
    const score = formatCompactRelevance(doc, options.mode);
    return [
      padCompact(String(idx + 1), columns.rank),
      padCompact(score, columns.score),
      padCompact(identity.kb, columns.kb),
      padCompact(identity.path, columns.path),
      padCompact(identity.lines, columns.lines),
      padCompact(options.mode, columns.mode),
      padCompact(options.gate, columns.gate),
      padCompact(preview, columns.preview),
    ].join('  ');
  });
  return [
    header,
    separator,
    ...rows,
    'Metric: D = distance (lower = better); B = BM25, RRF = fusion, R = rerank (higher = better).',
  ].join('\n');
}

function getSourcePath(metadata: Record<string, unknown>, idx: number): string {
  const source = metadata.source;
  if (typeof source === 'string' && source.trim() !== '') {
    return source;
  }
  const relativePath = metadata.relativePath;
  if (typeof relativePath === 'string' && relativePath.trim() !== '') {
    return relativePath;
  }
  return `(unknown source ${idx + 1})`;
}

function normalizeCompactWidth(width: number | undefined): number {
  if (width === undefined || !Number.isFinite(width)) return 120;
  return Math.max(88, Math.floor(width));
}

function compactColumnWidths(width: number): {
  rank: number;
  score: number;
  kb: number;
  path: number;
  lines: number;
  mode: number;
  gate: number;
  preview: number;
} {
  const fixed = {
    rank: 4,
    score: 8,
    kb: 14,
    lines: 11,
    mode: 7,
    gate: 8,
  };
  const gaps = 14;
  const flexible = Math.max(34, width - Object.values(fixed).reduce((sum, n) => sum + n, 0) - gaps);
  const path = Math.max(24, Math.min(44, Math.floor(flexible * 0.55)));
  return {
    ...fixed,
    path,
    preview: Math.max(10, flexible - path),
  };
}

function compactIdentity(metadata: Record<string, unknown>, idx: number): { kb: string; path: string; lines: string } {
  const citation = buildChunkCitation(metadata, 'none');
  const knowledgeBase = compactKnowledgeBase(metadata, citation?.path);
  const pathText = citation?.path ?? compactDisplayPath(metadata, idx, knowledgeBase);
  return {
    kb: knowledgeBase ?? '-',
    path: knowledgeBase && pathText.startsWith(`${knowledgeBase}/`)
      ? pathText.slice(knowledgeBase.length + 1)
      : pathText,
    lines: compactLines(metadata),
  };
}

function compactKnowledgeBase(metadata: Record<string, unknown>, displayPath: string | undefined): string | null {
  const kb = metadata.knowledgeBase;
  if (typeof kb === 'string' && kb.trim() !== '') return kb;
  const relativePath = metadata.relativePath;
  if (typeof relativePath === 'string' && relativePath.trim() !== '') {
    const [head] = relativePath.trim().split(/[\\/]/);
    if (head) return head;
  }
  if (displayPath) {
    const [head] = displayPath.split('/');
    if (head) return head;
  }
  return null;
}

function compactDisplayPath(metadata: Record<string, unknown>, idx: number, knowledgeBase: string | null): string {
  const relativePath = metadata.relativePath;
  if (typeof relativePath === 'string' && relativePath.trim() !== '') return relativePath.trim();
  const source = getSourcePath(metadata, idx);
  if (knowledgeBase && source.startsWith(`${knowledgeBase}/`)) return source;
  return source;
}

function compactLines(metadata: Record<string, unknown>): string {
  const loc = metadata.loc;
  if (loc && typeof loc === 'object') {
    const lines = (loc as Record<string, unknown>).lines;
    if (lines && typeof lines === 'object') {
      const from = (lines as Record<string, unknown>).from;
      const to = (lines as Record<string, unknown>).to;
      if (typeof from === 'number' && Number.isInteger(from) && from > 0) {
        if (typeof to === 'number' && Number.isInteger(to) && to > 0 && to !== from) {
          return `${from}-${to}`;
        }
        return `${from}`;
      }
    }
  }
  const chunkIndex = metadata.chunkIndex ?? metadata.chunk_index;
  if (typeof chunkIndex === 'number' && Number.isInteger(chunkIndex) && chunkIndex >= 0) {
    return `chunk-${chunkIndex}`;
  }
  return '-';
}

function compactPreview(content: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const heading = lines.find((line) => /^#{1,6}\s+/.test(line));
  const raw = heading ?? lines[0] ?? '';
  return raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatMarkdownRelevance(doc: ScoredDocument): string {
  if (doc.rerankScore !== undefined) {
    return `**Rerank score:** ${doc.rerankScore.toFixed(2)} (higher = better)\n\n`;
  }
  if (doc.score !== undefined) {
    return `**Score:** ${doc.score.toFixed(2)} (mode-specific; results ordered best first)\n\n`;
  }
  return '';
}

function formatCompactRelevance(doc: ScoredDocument, mode: CompactRetrievalOptions['mode']): string {
  if (doc.rerankScore !== undefined) return formatCompactMetric('R↑', doc.rerankScore);
  if (doc.score === undefined) return 'n/a';
  const metric = mode === 'dense' ? 'D↓' : mode === 'lexical' ? 'B↑' : 'RRF↑';
  return formatCompactMetric(metric, doc.score);
}

function formatCompactMetric(metric: string, score: number): string {
  const available = 8 - metric.length;
  if (!Number.isFinite(score)) return `${metric}${String(score).slice(0, available)}`;
  for (let decimals = 3; decimals >= 0; decimals -= 1) {
    const value = score.toFixed(decimals);
    if (value.length <= available) return `${metric}${value}`;
  }
  return `${metric}${String(score).slice(0, available)}`;
}

function padCompact(value: string, width: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= width) return clean.padEnd(width, ' ');
  if (width <= 1) return clean.slice(0, width);
  return `${clean.slice(0, width - 1)}~`;
}

function getChunkLocation(metadata: Record<string, unknown>): unknown | null {
  if ('loc' in metadata) return metadata.loc;
  if ('chunkIndex' in metadata) return { chunkIndex: metadata.chunkIndex };
  if ('chunk_index' in metadata) return { chunk_index: metadata.chunk_index };
  return null;
}

function bestScore(
  current: number | null,
  candidate: number | null,
  scoreOrder: GroupedScoreOrder,
): number | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return scoreOrder === 'similarity' ? Math.max(current, candidate) : Math.min(current, candidate);
}

function formatScore(score: number | null): string {
  return score === null ? 'n/a' : score.toFixed(2);
}

function formatLocation(location: unknown | null): string {
  if (location === null || location === undefined) return 'not recorded';
  return `\`${JSON.stringify(location)}\``;
}

function indentChunkContent(content: string): string {
  if (content === '') return '';
  return content.replace(/\n/g, '\n   ');
}

/**
 * Issue #217 — render `kb-shield` hits as inline blockquote lines beneath an
 * offending chunk in the flat markdown view. Visible to the human operator,
 * not blocking — the chunk content stays untouched above.
 */
function formatInjectionMarkdown(signals: InjectionSignal[] | undefined): string {
  if (!signals || signals.length === 0) return '';
  const lines = signals
    .map((s) => `> ⚠ injection-signal: ${s.rule} [${s.span_start}, ${s.span_end})`)
    .join('\n');
  return `${lines}\n\n`;
}

/**
 * Same idea as `formatInjectionMarkdown`, but indented so it lines up with the
 * grouped-by-source numbered chunk list.
 */
function formatInjectionGrouped(signals: InjectionSignal[] | undefined): string {
  if (!signals || signals.length === 0) return '';
  const lines = signals
    .map((s) => `\n   > ⚠ injection-signal: ${s.rule} [${s.span_start}, ${s.span_end})`)
    .join('');
  return lines;
}

function formatInjectionContext(signals: InjectionSignal[] | undefined): string {
  if (!signals || signals.length === 0) return '';
  const lines = signals
    .map((s) => `\n  > ⚠ injection-signal: ${s.rule} [${s.span_start}, ${s.span_end})`)
    .join('');
  return lines;
}

function guardRetrievalChunk(
  content: string,
  metadata: Record<string, unknown>,
  options: InjectionGuardOptions,
): { content: string; metadata: Record<string, unknown> } {
  return applyInjectionGuard(content, metadata, options);
}

function getShieldSignals(
  content: string,
  metadata: Record<string, unknown>,
  options: InjectionGuardOptions,
): InjectionSignal[] | undefined {
  if (isInjectionGuardBypassed(metadata, options)) return undefined;
  return getInjectionSignals(content);
}

function hasNeighborContextAnnotation(doc: ScoredDocument): boolean {
  return doc.matchType === 'semantic' || doc.semanticMatch === true || doc.contextChunks !== undefined;
}

function formatContextChunksAsMarkdown(
  doc: ScoredDocument,
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode,
  highlight: RetrievalHighlightOptions | undefined,
  hyperlink?: boolean,
): string {
  if (!doc.contextChunks || doc.contextChunks.length === 0) {
    return doc.contextTruncated ? '\n\n**Context chunks:** truncated by response cap.' : '';
  }
  const guardOptions = resolveInjectionGuardOptions();
  const chunks = doc.contextChunks
    .map((chunk) => {
      const metadata = sanitizeMetadataForWire(
        chunk.metadata as Record<string, unknown>,
        extrasVisible,
      );
      const guarded = guardRetrievalChunk(chunk.pageContent, metadata, guardOptions);
      const citation = buildChunkCitation(guarded.metadata, editorUriMode);
      const signals = getShieldSignals(chunk.pageContent, metadata, guardOptions);
      const openText = citation?.editor_uri ? `\n   **Open:** ${citation.editor_uri}` : '';
      const sourceChunkId = citation && hyperlink
        ? wrapOsc8Link(citation.chunk_id, osc8CitationTarget(citation))
        : citation?.chunk_id;
      const sourceText = citation ? `\n   **Source:** ${sourceChunkId}` : '';
      const shieldText = formatInjectionContext(signals);
      // Issue #1348 — highlight the raw inner text, then wrap; highlighting
      // the wrapped string corrupted the <untrusted-doc> tags with ANSI codes.
      const content = guardRetrievalChunk(
        applyRetrievalHighlight(chunk.pageContent.trim(), highlight),
        metadata,
        guardOptions,
      ).content;
      return (
        `- **Context (${chunk.contextDirection}, distance ${chunk.contextDistance}):**${sourceText}${openText}\n\n` +
        `  ${indentListContent(content)}${shieldText}`
      );
    })
    .join('\n\n');
  const truncated = doc.contextTruncated ? '\n\n_Context truncated by response cap._' : '';
  return `\n\n**Context chunks:**\n\n${chunks}${truncated}`;
}

function formatContextChunksAsJson(
  chunks: ContextDocument[],
  extrasVisible: boolean,
  editorUriMode: KBEditorUriMode,
  highlight?: RetrievalHighlightOptions,
): RetrievalJsonContextChunk[] {
  const guardOptions = resolveInjectionGuardOptions();
  return chunks.map((chunk) => {
    const metadata = sanitizeMetadataForWire(
      chunk.metadata as Record<string, unknown>,
      extrasVisible,
    );
    // Issue #1348 — highlight raw content first, then wrap.
    const guarded = guardRetrievalChunk(
      applyRetrievalHighlight(chunk.pageContent, highlight),
      metadata,
      guardOptions,
    );
    const citation = buildChunkCitation(guarded.metadata, editorUriMode);
    const signals = getShieldSignals(chunk.pageContent, metadata, guardOptions);
    return {
      match_type: 'context',
      semantic_match: false,
      direction: chunk.contextDirection,
      distance: chunk.contextDistance,
      content: guarded.content,
      metadata: guarded.metadata,
      ...(citation ? { chunk_id: citation.chunk_id } : {}),
      ...(citation?.editor_uri ? { editor_uri: citation.editor_uri } : {}),
      ...(signals !== undefined ? { injection_signals: signals } : {}),
    };
  });
}

function formatJsonContextChunksForGroupedMarkdown(
  chunks: RetrievalJsonContextChunk[] | undefined,
): string {
  if (!chunks || chunks.length === 0) return '';
  const lines = chunks
    .map((chunk) => {
      // Highlight was applied pre-wrap when the JSON chunk was built (#1348).
      const content = chunk.content.trim();
      return (
        `   - **Context (${chunk.direction}, distance ${chunk.distance}):**\n\n` +
        `     ${indentListContent(content)}${formatInjectionGrouped(chunk.injection_signals)}`
      );
    })
    .join('\n\n');
  return `\n\n   **Context chunks:**\n\n${lines}`;
}

function indentListContent(content: string): string {
  if (content === '') return '';
  return content.replace(/\n/g, '\n  ');
}

function formatSourceBlock(metadata: string, citation: ChunkCitation | null, hyperlink?: boolean): string {
  if (citation === null) {
    return `**Source:**\n\`\`\`json\n${metadata}\n\`\`\``;
  }
  const openLine = citation.editor_uri ? `\n**Open:** ${citation.editor_uri}` : '';
  const chunkIdText = hyperlink ? wrapOsc8Link(citation.chunk_id, osc8CitationTarget(citation)) : citation.chunk_id;
  return `**Source:** [${chunkIdText}](${citation.resource_uri})${openLine}\n\n\`\`\`json\n${metadata}\n\`\`\``;
}
