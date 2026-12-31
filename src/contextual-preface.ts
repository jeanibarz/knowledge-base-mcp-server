// RFC 017 — Contextual Retrieval at Ingest.
//
// Per-chunk LLM-generated preface that situates the chunk in its source
// document, prepended to the chunk text **for embedding only**. The
// caller-visible `pageContent` stays byte-identical.
//
// Three responsibilities live here:
//   1. `embeddingText(doc)` — the single source of truth used by both the
//      dense embedder (`FaissStoreAdapter`) and the BM25 lexical index
//      (`LexicalIndex.refresh`). Returns `"{preface}\n\n{chunk}"` when a
//      preface is present on metadata; otherwise the raw chunk.
//   2. `resolveContextualPrefaces` — cache-then-LLM resolver. Reads the
//      per-source sidecar under `withSidecarLock`, calls the LLM only for
//      misses, and returns `(string | null)[]` aligned to the input
//      `chunks` array. Policy-skipped chunks and failures land as `null`; only
//      failures are retried after a per-error backoff.
//   3. `persistContextualSidecars` — buffered sidecar writes. The CLI
//      (M0b) flushes per-KB at end-of-KB; M0a's `buildChunkDocuments`
//      flushes per-file inline since there's no run-orchestrator yet.
//
// The cache key is `(documentHash, chunkHash, generator, model,
// chunkSize, chunkOverlap)`. A change to any of these forces an LLM call.
// We deliberately do NOT include a splitter-version fingerprint — the
// RFC §2 rationale documents that the defense was incomplete without
// covering the whole pre-splitter pipeline. If a langchain bump silently
// changes boundaries, the regression surfaces in `kb eval` and the
// operator bumps `GENERATOR_VERSION` below to invalidate.

import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { Document } from '@langchain/core/documents';

import {
  CONTEXTUAL_CONSECUTIVE_TIMEOUT_LIMIT,
  CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS,
  CONTEXTUAL_LLM_TIMEOUT_MS,
  CONTEXTUAL_RETRY_AFTER_MS,
  CONTEXTUAL_RETRY_LIMIT,
  ContextualErrorCode,
  isContextualRetrievalEnabled,
  resolveContextualConcurrency,
  resolveContextualLlmEndpoint,
  resolveContextualMaxTokens,
} from './config/contextual-preface.js';
import { mapBounded } from './bounded-concurrency.js';
import { resolveChunkSize } from './config/indexing.js';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { resolveLlmProvider } from './config/llm-provider.js';
import { KBError } from './errors.js';
import { writeFileAtomicDurable } from './file-utils.js';
import { callChatCompletion, LlmClientError } from './llm-client.js';
import { logger } from './logger.js';
import { llmCallMetrics, type LlmCallMetrics } from './metrics-recording.js';
import { isRemoteLlmEndpoint } from './outbound-redaction.js';
import { ProviderCircuitOpenError } from './provider-breaker.js';
import { retrievalViewText } from './retrieval-views.js';
import { excludesLlmContext, readLlmContextPolicy } from './sensitivity-policy.js';
import { withSidecarLock } from './write-lock.js';

export const GENERATOR_VERSION = 'contextual-preface.v2';
const SIDECAR_SCHEMA_VERSION = 'contextual-preface.sidecar.v1';
const SIDECAR_ROOT_DIRNAME = '.contextual-prefaces';

const SYSTEM_PROMPT =
  'You generate short retrieval-aware context strings. Reply with the context only, no preamble, no markdown.';

// `{preface}\n\n{chunk}` — plain prefix, not XML tags. The RFC v3
// minimalist round chose this default; XML can be revisited via a
// GENERATOR_VERSION bump if measurement shows it's better.
const EMBEDDING_TEMPLATE_SEPARATOR = '\n\n';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Embedder/lexical-index single source of truth: what string actually gets
 * embedded / BM25-tokenized for a given chunk.
 *
 * Returns `"{preface}{sep}{chunk}"` when `metadata.contextual_preface` is
 * a non-empty string; otherwise returns `doc.pageContent` unchanged. This
 * lets feature-gated code paths converge — the gate is on the metadata
 * (only `buildChunkDocuments` writes it when KB_CONTEXTUAL_RETRIEVAL is
 * on), not on a global flag in this helper.
 */
export function embeddingText(doc: Document): string {
  const viewText = retrievalViewText(doc);
  if (viewText !== null) return viewText;
  const preface = (doc.metadata as { contextual_preface?: unknown } | undefined)?.contextual_preface;
  if (typeof preface !== 'string' || preface.length === 0) return doc.pageContent;
  return `${preface}${EMBEDDING_TEMPLATE_SEPARATOR}${doc.pageContent}`;
}

export interface ContextualSlotLease {
  slotId: number;
  release: () => void;
}

export type ContextualSlotAcquirer = () => Promise<ContextualSlotLease>;

/**
 * FIFO slot pool for pinning one source file's contextual-preface calls to a
 * single `llama-server` slot (`id_slot`), avoiding cross-file KV thrash when
 * `fsConcurrency * contextualConcurrency` exceeds the server's slot count.
 */
export function createContextualSlotPool(size: number): ContextualSlotAcquirer {
  const slotCount = Number.isFinite(size) ? Math.max(1, Math.floor(size)) : 1;
  const freeSlots: number[] = Array.from({ length: slotCount }, (_, idx) => idx);
  const waiters: Array<(slotId: number) => void> = [];

  const makeLease = (slotId: number): ContextualSlotLease => {
    let released = false;
    return {
      slotId,
      release: () => {
        if (released) return;
        released = true;
        const nextWaiter = waiters.shift();
        if (nextWaiter !== undefined) {
          nextWaiter(slotId);
          return;
        }
        freeSlots.push(slotId);
      },
    };
  };

  return async () => {
    const immediate = freeSlots.shift();
    if (immediate !== undefined) return makeLease(immediate);
    const slotId = await new Promise<number>((resolve) => {
      waiters.push(resolve);
    });
    return makeLease(slotId);
  };
}

export interface PrefaceResolveArgs {
  /** Absolute path of the source file. Used only to derive the sidecar path. */
  source: string;
  knowledgeBaseName: string;
  /**
   * sha256 hex of the document body the splitter saw — computed by the
   * caller from the SAME buffer used to produce `chunks`, so a concurrent
   * edit cannot pair a stale hash with fresh chunks.
   */
  documentHash: string;
  documentBody: string;
  chunks: string[];
  /** Chunk metadata used to enforce document-level LLM egress policy. */
  metadata?: Record<string, unknown>;
  /** Optional workflow-metrics seam; production uses the process singleton. */
  llmMetrics?: LlmCallMetrics;
  /**
   * Optional slot-pool checkout for local loopback `llama-server` backends.
   * When provided for a loopback endpoint, all pending chunks of this file run
   * sequentially on the acquired `id_slot` with `cache_prompt: true`.
   */
  acquireContextualSlot?: ContextualSlotAcquirer;
}

/**
 * Resolve one preface per chunk. Returns an array aligned to `chunks`;
 * each element is the preface text, or `null` when generation failed or the
 * document policy skipped LLM work (the caller embeds the chunk verbatim).
 *
 * Side effect: dirty sidecars are persisted to disk under
 * `withSidecarLock` before returning. The M0b CLI may later defer the
 * persist to end-of-KB; M0a's `buildChunkDocuments` call site flushes
 * per-file because there's no run-orchestrator yet.
 */
export async function resolveContextualPrefaces(
  args: PrefaceResolveArgs,
): Promise<(string | null)[]> {
  const llmMetrics = args.llmMetrics ?? llmCallMetrics;
  if (args.chunks.length === 0) return [];

  if (excludesLlmContext(args.metadata)) {
    llmMetrics.recordCacheOutcome('preface', 'not_applicable');
    return args.chunks.map(() => null);
  }

  // Re-read the source policy before touching the sidecar so a stale or
  // omitted in-memory snapshot cannot authorize cache hits or LLM work after
  // the file becomes protected.
  if (!(await currentSourceAllowsLlm(args.source))) {
    llmMetrics.recordCacheOutcome('preface', 'not_applicable');
    return args.chunks.map(() => null);
  }

  const endpoint = resolveContextualLlmEndpoint();
  if (endpoint === null) {
    // Feature flag is on but no endpoint configured — log once per call
    // and degrade to non-contextual. Don't throw; ingest must still
    // succeed in environments without a warm LLM.
    logger.warn(
      'RFC 017: KB_CONTEXTUAL_RETRIEVAL=on but KB_LLM_ENDPOINT is unset; ingesting without prefaces',
    );
    llmMetrics.recordCacheOutcome('preface', 'not_applicable');
    return args.chunks.map(() => null);
  }

  const { chunkSize, chunkOverlap } = resolveChunkSize();

  // Read existing sidecar (if any).
  const sidecarPath = sidecarPathFor(args.source, args.knowledgeBaseName);
  const existing = await readSidecar(sidecarPath);
  // Sidecar I/O is awaited. Recheck after it so a policy flip during the read
  // cannot turn an old cached preface into an outbound-context authorization.
  if (!(await currentSourceAllowsLlm(args.source))) {
    llmMetrics.recordCacheOutcome('preface', 'not_applicable');
    return args.chunks.map(() => null);
  }

  // Walk chunks: cache-hit, retry-after-not-yet-elapsed, or LLM call.
  const truncatedDoc = args.documentBody.length > CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS
    ? args.documentBody.slice(0, CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS)
    : args.documentBody;
  const docWasTruncated = truncatedDoc !== args.documentBody;

  const nowMs = Date.now();
  const resolved: (string | null)[] = new Array(args.chunks.length);
  const newEntries: SidecarChunkEntry[] = new Array(args.chunks.length);
  // The sidecar's `model` is a cache key, so it must record the same identifier
  // `sidecarModelMatchesCurrentProvider` compares against — the *configured*
  // model. See the guard on `result.model` below.
  const configuredModel = resolveLlmProvider().model;
  let modelSeen: string | null = configuredModel ?? existing?.model ?? null;
  let cacheHits = 0;
  let llmCalls = 0;
  let failures = 0;
  let sidecarDirty =
    existing === null ||
    existing.source !== args.source ||
    existing.knowledge_base !== args.knowledgeBaseName ||
    existing.document_hash !== args.documentHash ||
    existing.generator !== GENERATOR_VERSION ||
    existing.model !== modelSeen ||
    existing.chunk_size !== chunkSize ||
    existing.chunk_overlap !== chunkOverlap ||
    existing.chunks.length !== args.chunks.length;
  const startedAt = Date.now();

  const existingByIndex = new Map<number, SidecarChunkEntry>();
  if (existing !== null) {
    for (const entry of existing.chunks) {
      existingByIndex.set(entry.chunk_index, entry);
    }
  }

  // Pass 1 (sequential, no LLM): resolve cache hits, not-yet-elapsed cached
  // failures, and document-truncation failures. Collect the chunks that still
  // need an LLM call so pass 2 can issue them with bounded concurrency.
  const pending: { index: number; chunkHash: string }[] = [];
  let nextChunkSearchFrom = 0;
  for (let i = 0; i < args.chunks.length; i += 1) {
    const chunkHash = sha256(args.chunks[i]);
    const chunkSpan = docWasTruncated
      ? findChunkDocumentSpan(args.documentBody, args.chunks[i], nextChunkSearchFrom)
      : null;
    if (chunkSpan !== null) nextChunkSearchFrom = chunkSpan.start + 1;

    const cached: SidecarChunkEntry | undefined = existingByIndex.get(i);
    const cacheValid =
      existing !== null &&
      cached !== undefined &&
      cached.chunk_hash === chunkHash &&
      existing.document_hash === args.documentHash &&
      existing.generator === GENERATOR_VERSION &&
      sidecarModelMatchesCurrentProvider(existing.model) &&
      existing.chunk_size === chunkSize &&
      existing.chunk_overlap === chunkOverlap;

    // Successful cache hit.
    if (cacheValid && cached!.preface !== null && cached!.preface !== undefined) {
      resolved[i] = cached!.preface;
      newEntries[i] = cached!;
      cacheHits += 1;
      llmMetrics.recordCacheOutcome('preface', 'hit');
      continue;
    }

    // Cached failure: respect next_retry_after.
    if (cacheValid && cached!.preface === null && cached!.next_retry_after !== undefined) {
      const retryAtMs = parseIsoToMs(cached!.next_retry_after);
      if (retryAtMs !== null && retryAtMs > nowMs) {
        resolved[i] = null;
        newEntries[i] = cached!;
        cacheHits += 1; // counted as a hit because we skipped the LLM
        llmMetrics.recordCacheOutcome('preface', 'hit');
        continue;
      }
    }

    // Oversized-document case: the LLM sees only the leading document prefix.
    // Chunks fully inside that prefix can still be situated; chunks outside it
    // cannot, so keep recording those as non-retryable truncation failures.
    if (docWasTruncated && (chunkSpan === null || chunkSpan.end > CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS)) {
      newEntries[i] = makeFailureEntry(i, chunkHash, 'truncated_doc');
      resolved[i] = null;
      failures += 1;
      sidecarDirty = true;
      llmMetrics.recordCacheOutcome('preface', 'not_applicable');
      continue;
    }

    pending.push({ index: i, chunkHash });
    llmMetrics.recordCacheOutcome('preface', 'miss');
  }

  // Pass 2 (LLM): for local loopback backends with a slot pool, acquire one
  // slot per file and process pending chunks sequentially with
  // `cache_prompt: true` + `id_slot` so KV cache prefixes stay hot across the
  // whole file without fan-out thrashing. Otherwise (OpenRouter, remote hosts,
  // or unpinned callers), warm `pending[0]` alone first and then fan out the
  // remaining chunks with bounded concurrency.
  // The per-file circuit breaker stays active: once consecutive timeouts reach
  // the limit we stop issuing *new* calls and mark the rest `llm_unreachable`.
  let timeouts = 0;
  let breakerTripped = false;
  let policyBoundaryBlocked = false;
  const processPendingChunk = async (
    { index: i, chunkHash }: { index: number; chunkHash: string },
    slotOpts?: { cachePrompt: boolean; slotId: number },
  ): Promise<void> => {
    if (policyBoundaryBlocked) {
      resolved[i] = null;
      failures += 1;
      return;
    }
    if (breakerTripped) {
      newEntries[i] = makeFailureEntry(i, chunkHash, 'llm_unreachable');
      resolved[i] = null;
      failures += 1;
      sidecarDirty = true;
      return;
    }
    try {
      // Recheck immediately before each outbound call. This is the policy
      // version check at the actual LLM boundary; no await occurs between it
      // and constructing the request in callPrefaceLlm.
      if (!(await currentSourceAllowsLlm(args.source))) {
        policyBoundaryBlocked = true;
        resolved[i] = null;
        failures += 1;
        return;
      }
      const result = await callPrefaceLlm({
        endpoint,
        documentBody: truncatedDoc,
        chunkText: args.chunks[i],
        isLlmContextAllowed: () => currentSourceAllowsLlm(args.source),
        ...(slotOpts !== undefined ? slotOpts : {}),
      });
      // Only adopt the response model when nothing is configured. A provider may
      // echo a normalized/versioned id (request `gpt-4o` -> response
      // `gpt-4o-2024-08-06`); recording that while
      // `sidecarModelMatchesCurrentProvider` compares against the configured
      // `gpt-4o` would invalidate every sidecar on the next run and re-preface
      // the whole corpus, on every run, forever. With no configured model the
      // response is the only stable identifier, so it stays authoritative.
      if (configuredModel === undefined && result.model !== null) modelSeen = result.model;
      newEntries[i] = {
        chunk_index: i,
        chunk_hash: chunkHash,
        preface: result.preface,
        generated_at: new Date().toISOString(),
      };
      resolved[i] = result.preface;
      llmCalls += 1;
      sidecarDirty = true;
      timeouts = 0;
      // Prefaces affect embeddings/indexing, not the final answer prompt.
      llmMetrics.recordAnswerImpact('preface', 'not_used');
    } catch (err) {
      if (err instanceof ContextualPolicyBoundaryError) {
        policyBoundaryBlocked = true;
        resolved[i] = null;
        failures += 1;
        return;
      }
      const errorCode = classifyLlmError(err);
      newEntries[i] = makeFailureEntry(i, chunkHash, errorCode);
      resolved[i] = null;
      failures += 1;
      llmCalls += 1;
      sidecarDirty = true;
      llmMetrics.recordAnswerImpact('preface', 'not_used');
      if (isTimeoutError(err)) {
        timeouts += 1;
        if (timeouts >= CONTEXTUAL_CONSECUTIVE_TIMEOUT_LIMIT && !breakerTripped) {
          breakerTripped = true;
          logger.warn(
            `RFC 017: circuit breaker tripped for ${args.source} after ${CONTEXTUAL_CONSECUTIVE_TIMEOUT_LIMIT} LLM timeouts; remaining chunks will be marked failed without further LLM calls`,
          );
        }
      } else {
        timeouts = 0;
      }
    }
  };

  if (
    pending.length > 0 &&
    args.acquireContextualSlot !== undefined &&
    !isRemoteLlmEndpoint(endpoint)
  ) {
    const lease = await args.acquireContextualSlot();
    try {
      for (const item of pending) {
        await processPendingChunk(item, { cachePrompt: true, slotId: lease.slotId });
      }
    } finally {
      lease.release();
    }
  } else if (pending.length > 0) {
    await processPendingChunk(pending[0]);
    if (pending.length > 1) {
      await mapBounded(pending.slice(1), resolveContextualConcurrency(), (item) =>
        processPendingChunk(item),
      );
    }
  }

  // Do not return partial prefaces or persist a sidecar if the source policy
  // excluded LLM work mid-flight (or right before persisting).
  if (policyBoundaryBlocked || !(await currentSourceAllowsLlm(args.source))) {
    llmMetrics.recordCacheOutcome('preface', 'not_applicable');
    logger.debug(
      `RFC 017: contextual-preface.resolve source=${args.source} blocked_by_policy chunks=${args.chunks.length} took_ms=${Date.now() - startedAt}`,
    );
    return args.chunks.map(() => null);
  }

  // Persist sidecar atomically under withSidecarLock only when something changed
  // so 100% cache-hit refreshes skip lock acquisition and fsync churn.
  if (sidecarDirty) {
    try {
      await persistSidecar(sidecarPath, args, modelSeen, chunkSize, chunkOverlap, newEntries, args.chunks.length);
    } catch (err) {
      // Sidecar write failure is non-fatal: the prefaces are still in
      // memory and will be returned to the caller. The next ingest pass
      // re-resolves; we just don't get the cache benefit.
      logger.warn(`RFC 017: sidecar write failed for ${args.source}: ${(err as Error).message}`);
    }
  }

  logger.debug(
    `RFC 017: contextual-preface.resolve source=${args.source} chunks=${args.chunks.length} cache_hits=${cacheHits} llm_calls=${llmCalls} failures=${failures} took_ms=${Date.now() - startedAt}`,
  );

  return resolved;
}

async function currentSourceAllowsLlm(source: string): Promise<boolean> {
  const snapshot = await readLlmContextPolicy(source);
  return snapshot.readable && snapshot.valid && snapshot.policy?.no_llm_context !== true;
}

class ContextualPolicyBoundaryError extends Error {
  constructor() {
    super('source policy excluded contextual-preface LLM work');
    this.name = 'ContextualPolicyBoundaryError';
  }
}

// ---------------------------------------------------------------------------
// Sidecar IO
// ---------------------------------------------------------------------------

interface SidecarChunkEntry {
  chunk_index: number;
  chunk_hash: string;
  preface: string | null;
  generated_at?: string;
  error_code?: ContextualErrorCode;
  next_retry_after?: string;
}

interface SidecarFile {
  schema_version: typeof SIDECAR_SCHEMA_VERSION;
  source: string;
  knowledge_base: string;
  document_hash: string;
  generator: string;
  model: string | null;
  chunk_size: number;
  chunk_overlap: number;
  chunks: SidecarChunkEntry[];
}

export function sidecarRootDir(): string {
  return path.join(FAISS_INDEX_PATH, SIDECAR_ROOT_DIRNAME);
}

/**
 * The contextual-preface sidecar directory for one KB:
 *
 *   `${FAISS_INDEX_PATH}/.contextual-prefaces/<safe-kb>/`
 *
 * The `<safe-kb>` slug strips characters that aren't filesystem-safe.
 * `sidecarPathFor` and `aggregateContextualSidecarStats` both route
 * through here so the slug is derived in exactly one place.
 */
export function sidecarDirFor(knowledgeBaseName: string): string {
  const safeKb = knowledgeBaseName.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(sidecarRootDir(), safeKb);
}

export function sidecarPathFor(sourceAbsPath: string, knowledgeBaseName: string): string {
  // We use the basename + a content-derived prefix of the absolute path so
  // two source files with the same basename in different subdirs don't
  // collide. The on-disk shape is:
  //
  //   ${FAISS_INDEX_PATH}/.contextual-prefaces/<kb>/<flattened-source>.json
  //
  // where <flattened-source> is the source path with `/` → `__SEP__` so we
  // don't need to mkdir-p deep trees. The KB's own subdirectory structure
  // is preserved in the metadata.source field on disk.
  const flat = sourceAbsPath.replace(/^\/+/, '').replace(/\//g, '__SEP__');
  return path.join(sidecarDirFor(knowledgeBaseName), `${flat}.json`);
}

// ---------------------------------------------------------------------------
// Sidecar aggregation — #409 operator-facing cache / failure diagnostics
// ---------------------------------------------------------------------------

/**
 * Counters scanned from one KB's contextual-preface sidecars. A pure
 * on-disk read: no LLM call, no lock. Backs the `contextual_preface`
 * block in `kb stats` and the contextual summary line in `kb reindex`
 * output, so failure detail stops being debug-log-only (#409).
 */
export interface ContextualSidecarStats {
  /** Number of `*.json` sidecar files scanned for the KB. */
  sidecar_count: number;
  /** Chunks with a non-empty preface persisted (successful generations). */
  covered_chunks: number;
  /** Chunks whose `preface` is `null` — generation failed for them. */
  null_preface_chunks: number;
  /**
   * Subset of `null_preface_chunks` whose `next_retry_after` is still in
   * the future: the next reindex SKIPS these (no LLM call) and keeps
   * embedding the chunk verbatim until the per-error backoff elapses.
   */
  retry_pending_chunks: number;
  /**
   * Failure counts keyed by `ContextualErrorCode`. Sums to at most
   * `null_preface_chunks` — a malformed sidecar entry without a known
   * `error_code` still counts toward `null_preface_chunks` but not here.
   */
  failures_by_error_code: Partial<Record<ContextualErrorCode, number>>;
  /** Total bytes of every sidecar JSON file scanned. */
  cache_bytes: number;
  /** Most recent sidecar file mtime, ISO; `null` when the KB has no sidecars. */
  latest_sidecar_at: string | null;
  /** `model` recorded in the last sidecar read; `null` when none carry one. */
  model: string | null;
}

/**
 * Scan one KB's sidecar directory and tally cache / failure counters.
 * Missing directory (KB never reindexed with contextual retrieval on) and
 * corrupt individual sidecars degrade to zero contributions rather than
 * throwing — `kb stats` and `kb reindex` must stay read-only and robust.
 *
 * `nowMs` is injectable purely so tests can pin `retry_pending_chunks`
 * arithmetic; production callers use the `Date.now()` default.
 */
export async function aggregateContextualSidecarStats(
  knowledgeBaseName: string,
  nowMs: number = Date.now(),
): Promise<ContextualSidecarStats> {
  const stats: ContextualSidecarStats = {
    sidecar_count: 0,
    covered_chunks: 0,
    null_preface_chunks: 0,
    retry_pending_chunks: 0,
    failures_by_error_code: {},
    cache_bytes: 0,
    latest_sidecar_at: null,
    model: null,
  };

  const dir = sidecarDirFor(knowledgeBaseName);
  let dirEntries: Array<import('fs').Dirent>;
  try {
    dirEntries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logger.debug(`RFC 017: contextual sidecar readdir failed for ${dir}: ${(err as Error).message}`);
    }
    return stats;
  }

  let latestMtime = 0;
  for (const entry of dirEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(dir, entry.name);

    let st: import('fs').Stats;
    try {
      st = await fsp.stat(filePath);
    } catch {
      continue;
    }
    const recordSidecar = (): void => {
      stats.sidecar_count += 1;
      stats.cache_bytes += st.size;
      if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
    };

    let raw: string;
    try {
      raw = await fsp.readFile(filePath, 'utf-8');
    } catch {
      recordSidecar();
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      // Preserve the existing operator diagnostic: a corrupt sidecar is
      // still visible in the byte/count rollup even though it contributes no
      // chunk counters.
      recordSidecar();
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      recordSidecar();
      continue;
    }
    const sidecar = parsed as { chunks?: unknown; model?: unknown; source?: unknown; knowledge_base?: unknown };
    // Colliding KB names share one slugged sidecar directory (e.g. "a b" and
    // "a_b" -> "a_b"); exclude entries belonging to a different KB (#1608).
    if (typeof sidecar.knowledge_base === 'string' && sidecar.knowledge_base !== knowledgeBaseName) {
      continue;
    }
    // A source can become protected, unreadable, or malformed after its
    // sidecar was written. Keep the diagnostic rollup fail-closed and aligned
    // with reindex progress. Older/manual fixtures without a source field
    // remain readable for backwards compatibility and are handled as before.
    if (typeof sidecar.source === 'string') {
      const sourcePolicy = await readLlmContextPolicy(sidecar.source);
      if (!sourcePolicy.readable || !sourcePolicy.valid || sourcePolicy.policy?.no_llm_context === true) {
        continue;
      }
    }
    recordSidecar();
    if (typeof sidecar.model === 'string') stats.model = sidecar.model;
    if (!Array.isArray(sidecar.chunks)) continue;

    for (const chunk of sidecar.chunks) {
      if (typeof chunk !== 'object' || chunk === null) continue;
      const c = chunk as { preface?: unknown; error_code?: unknown; next_retry_after?: unknown };
      if (typeof c.preface === 'string' && c.preface.length > 0) {
        stats.covered_chunks += 1;
        continue;
      }
      if (c.preface !== null) continue;
      stats.null_preface_chunks += 1;
      if (typeof c.error_code === 'string' && isContextualErrorCode(c.error_code)) {
        stats.failures_by_error_code[c.error_code] =
          (stats.failures_by_error_code[c.error_code] ?? 0) + 1;
      }
      if (typeof c.next_retry_after === 'string') {
        const retryAtMs = parseIsoToMs(c.next_retry_after);
        if (retryAtMs !== null && retryAtMs > nowMs) stats.retry_pending_chunks += 1;
      }
    }
  }

  stats.latest_sidecar_at = latestMtime === 0 ? null : new Date(latestMtime).toISOString();
  return stats;
}

function isContextualErrorCode(value: string): value is ContextualErrorCode {
  return Object.prototype.hasOwnProperty.call(CONTEXTUAL_RETRY_AFTER_MS, value);
}

async function readSidecar(sidecarPath: string): Promise<SidecarFile | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(sidecarPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    logger.warn(`RFC 017: sidecar read failed for ${sidecarPath}: ${(err as Error).message}`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Corrupt JSON — log and treat as cache miss. The sidecar gets
    // rewritten on the next successful persist.
    logger.warn(`RFC 017: sidecar JSON corrupt at ${sidecarPath}; treating as cache miss`);
    return null;
  }
  if (!isSidecarFile(parsed)) {
    logger.warn(`RFC 017: sidecar schema mismatch at ${sidecarPath}; treating as cache miss`);
    return null;
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Cache-aware reindex estimation (#408)
// ---------------------------------------------------------------------------

/** Per-chunk cache classification used by the contextual reindex estimator. */
export interface SidecarChunkTally {
  /** Chunks with a valid cached preface — the reindex reuses them, no LLM call. */
  cache_hits: number;
  /**
   * Chunks whose sidecar records a failure whose `next_retry_after` has not
   * elapsed — `resolveContextualPrefaces` skips them without an LLM call.
   */
  retry_skips: number;
  /**
   * Chunks needing a cold LLM call: no sidecar, a missing entry, an expired
   * failure, or a sidecar invalidated by a generator / chunk-size change.
   */
  cold_chunks: number;
}

/**
 * RFC 017 §5 step 1 (cache-aware refinement, #408) — read one source's
 * contextual-preface sidecar and classify the first `expectedChunkCount`
 * chunk indices for `kb reindex` cost estimation.
 *
 * `expectedChunkCount` is the chunk count the caller already knows from the
 * source's chunk manifest — the authoritative count of what the rebuild will
 * process. The sidecar supplies the per-chunk cache state left behind by a
 * previous contextual run.
 *
 * This is deliberately a *rough* estimate. It matches sidecar entries by
 * `chunk_index` and does NOT recompute per-chunk or per-document hashes, so a
 * sidecar that is stale relative to an edited source file is still counted as
 * a hit. It DOES honour the global cache-key components the resolver checks
 * cheaply — `generator`, `chunk_size`, `chunk_overlap` — so a `GENERATOR_VERSION`
 * bump or a chunk-size change correctly invalidates the whole sidecar. The
 * estimate is a scheduling heuristic for the LRA cron-window guard, never a
 * correctness invariant; the rebuild re-validates every entry for real.
 *
 * A missing, corrupt, or schema-mismatched sidecar yields all-cold.
 */
export async function classifyContextualSidecarChunks(
  source: string,
  knowledgeBaseName: string,
  expectedChunkCount: number,
  nowMs: number = Date.now(),
): Promise<SidecarChunkTally> {
  if (expectedChunkCount <= 0) {
    return { cache_hits: 0, retry_skips: 0, cold_chunks: 0 };
  }
  const allCold: SidecarChunkTally = {
    cache_hits: 0,
    retry_skips: 0,
    cold_chunks: expectedChunkCount,
  };

  const sidecar = await readSidecar(sidecarPathFor(source, knowledgeBaseName));
  if (sidecar === null) return allCold;

  // Whole-sidecar invalidation — mirrors the global cache-key components
  // `resolveContextualPrefaces` checks. A change to any of these forces an
  // LLM call for every chunk regardless of the per-entry state.
  const { chunkSize, chunkOverlap } = resolveChunkSize();
  if (
    sidecar.generator !== GENERATOR_VERSION ||
    !sidecarModelMatchesCurrentProvider(sidecar.model) ||
    sidecar.chunk_size !== chunkSize ||
    sidecar.chunk_overlap !== chunkOverlap
  ) {
    return allCold;
  }

  const byIndex = new Map<number, SidecarChunkEntry>();
  for (const entry of sidecar.chunks) byIndex.set(entry.chunk_index, entry);

  let cacheHits = 0;
  let retrySkips = 0;
  let cold = 0;
  for (let i = 0; i < expectedChunkCount; i += 1) {
    const entry = byIndex.get(i);
    if (entry === undefined) {
      cold += 1;
      continue;
    }
    // A non-null preface is a cache hit (the resolver reuses it verbatim).
    if (entry.preface !== null) {
      cacheHits += 1;
      continue;
    }
    // Recorded failure: a `next_retry_after` still in the future is skipped
    // by the resolver without an LLM call; an elapsed or absent one is cold.
    const retryAtMs = entry.next_retry_after !== undefined
      ? Date.parse(entry.next_retry_after)
      : Number.NaN;
    if (!Number.isNaN(retryAtMs) && retryAtMs > nowMs) {
      retrySkips += 1;
    } else {
      cold += 1;
    }
  }
  return { cache_hits: cacheHits, retry_skips: retrySkips, cold_chunks: cold };
}

async function persistSidecar(
  sidecarPath: string,
  args: PrefaceResolveArgs,
  modelSeen: string | null,
  chunkSize: number,
  chunkOverlap: number,
  entries: SidecarChunkEntry[],
  validUpTo: number,
): Promise<void> {
  // Only persist the entries we actually populated this run. A partial
  // run (circuit breaker tripped) writes what it has; the rest will be
  // regenerated next time.
  const chunksToWrite = entries.slice(0, validUpTo).filter((entry): entry is SidecarChunkEntry => entry !== undefined);
  if (chunksToWrite.length === 0) return;

  const payload: SidecarFile = {
    schema_version: SIDECAR_SCHEMA_VERSION,
    source: args.source,
    knowledge_base: args.knowledgeBaseName,
    document_hash: args.documentHash,
    generator: GENERATOR_VERSION,
    model: modelSeen,
    chunk_size: chunkSize,
    chunk_overlap: chunkOverlap,
    chunks: chunksToWrite,
  };

  await withSidecarLock(async () => {
    const dir = path.dirname(sidecarPath);
    await fsp.mkdir(dir, { recursive: true });
    try {
      await writeFileAtomicDurable(sidecarPath, JSON.stringify(payload, null, 2));
    } catch (err) {
      throw new KBError(
        'INTERNAL',
        `failed to persist contextual-preface sidecar at ${sidecarPath}: ${(err as Error).message}`,
        err,
      );
    }
  });
}

function isSidecarFile(value: unknown): value is SidecarFile {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.schema_version !== SIDECAR_SCHEMA_VERSION) return false;
  if (typeof v.source !== 'string' || typeof v.knowledge_base !== 'string') return false;
  if (typeof v.document_hash !== 'string' || typeof v.generator !== 'string') return false;
  if (v.model !== null && typeof v.model !== 'string') return false;
  if (typeof v.chunk_size !== 'number' || typeof v.chunk_overlap !== 'number') return false;
  if (!Array.isArray(v.chunks)) return false;
  return v.chunks.every(isSidecarChunkEntry);
}

/**
 * A local provider without an explicit model does not expose a stable model
 * identifier before the first request; the response model recorded in the
 * sidecar is therefore authoritative in that configuration. Remote providers
 * and explicitly configured local models do expose a stable identifier, so a
 * model change invalidates the sidecar before any cached preface is reused.
 */
function sidecarModelMatchesCurrentProvider(sidecarModel: string | null): boolean {
  const configuredModel = resolveLlmProvider().model;
  return configuredModel === undefined || sidecarModel === configuredModel;
}

function isSidecarChunkEntry(value: unknown): value is SidecarChunkEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.chunk_index === 'number' &&
    typeof v.chunk_hash === 'string' &&
    (v.preface === null || typeof v.preface === 'string')
  );
}

function makeFailureEntry(
  chunkIndex: number,
  chunkHash: string,
  errorCode: ContextualErrorCode,
): SidecarChunkEntry {
  const retryAfterMs = CONTEXTUAL_RETRY_AFTER_MS[errorCode];
  const nextRetryAfter = Number.isFinite(retryAfterMs)
    ? new Date(Date.now() + retryAfterMs).toISOString()
    : new Date(8_640_000_000_000_000).toISOString(); // ECMA max date
  return {
    chunk_index: chunkIndex,
    chunk_hash: chunkHash,
    preface: null,
    error_code: errorCode,
    next_retry_after: nextRetryAfter,
  };
}

// ---------------------------------------------------------------------------
// Progress ledger support (#407)
// ---------------------------------------------------------------------------

/**
 * Read-only view of one contextual-preface sidecar's per-chunk
 * resolution state. Derived from the on-disk sidecar — the durable,
 * incrementally-written (tmp + rename, per source file) record of LLM
 * work — so it survives a SIGINT, crash, or host reboot mid-reindex.
 * Consumed by `kb reindex status` (see `src/reindex-progress.ts`) to
 * report which files completed, failed, or still need contextual
 * prefaces.
 */
export interface ContextualSidecarStatus {
  /** Absolute source-file path the sidecar describes. */
  source: string;
  /** Knowledge base the sidecar belongs to. */
  knowledgeBase: string;
  /** Chunk entries persisted in the sidecar. */
  chunksTotal: number;
  /** Chunk entries carrying a non-empty preface. */
  chunksResolved: number;
  /** Chunk entries with no preface (generation failed or pending retry). */
  chunksFailed: number;
  /** Distinct error codes across the failed chunks, sorted. */
  errorCodes: ContextualErrorCode[];
}

function summarizeSidecar(sidecar: SidecarFile): ContextualSidecarStatus {
  let resolved = 0;
  let failed = 0;
  const errorCodes = new Set<ContextualErrorCode>();
  for (const chunk of sidecar.chunks) {
    if (typeof chunk.preface === 'string' && chunk.preface.length > 0) {
      resolved += 1;
    } else {
      failed += 1;
      if (chunk.error_code !== undefined) errorCodes.add(chunk.error_code);
    }
  }
  return {
    source: sidecar.source,
    knowledgeBase: sidecar.knowledge_base,
    chunksTotal: sidecar.chunks.length,
    chunksResolved: resolved,
    chunksFailed: failed,
    errorCodes: [...errorCodes].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Walk the contextual-preface sidecar tree under `FAISS_INDEX_PATH` and
 * summarize every sidecar found. Best-effort: a missing sidecar root,
 * an unreadable subdirectory, or a corrupt / schema-mismatched sidecar
 * is skipped rather than thrown — a progress report should degrade, not
 * crash, on a damaged cache.
 */
export async function readContextualSidecarStatuses(
  knowledgeBases?: readonly string[],
): Promise<ContextualSidecarStatus[]> {
  // When scoped, only the named KBs' sidecar directories are read.
  const onlyKbs =
    knowledgeBases && knowledgeBases.length > 0 ? new Set(knowledgeBases) : null;
  const onlyDirs =
    onlyKbs !== null
      ? new Set([...onlyKbs].map((kb) => path.basename(sidecarDirFor(kb))))
      : null;
  const root = sidecarRootDir();
  let kbDirs: Array<import('fs').Dirent>;
  try {
    kbDirs = await fsp.readdir(root, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logger.warn(`RFC 017: failed to read sidecar root ${root}: ${(err as Error).message}`);
    }
    return [];
  }

  const statuses: ContextualSidecarStatus[] = [];
  for (const kbDir of kbDirs) {
    if (!kbDir.isDirectory()) continue;
    if (onlyDirs !== null && !onlyDirs.has(kbDir.name)) continue;
    const dir = path.join(root, kbDir.name);
    let files: Array<import('fs').Dirent>;
    try {
      files = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      logger.warn(`RFC 017: failed to read sidecar dir ${dir}: ${(err as Error).message}`);
      continue;
    }
    for (const file of files) {
      // `.json.tmp` files (interrupted atomic writes) end in `.tmp`, so
      // the `.json` suffix check below already excludes them.
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const sidecar = await readSidecar(path.join(dir, file.name));
      if (sidecar === null) continue;
      if (onlyKbs !== null && !onlyKbs.has(sidecar.knowledge_base)) continue;
      statuses.push(summarizeSidecar(sidecar));
    }
  }
  return statuses;
}

// ---------------------------------------------------------------------------
// LLM call
// ---------------------------------------------------------------------------

interface LlmCallResult {
  preface: string;
  model: string | null;
}

async function callPrefaceLlm(args: {
  endpoint: string;
  documentBody: string;
  chunkText: string;
  isLlmContextAllowed?: () => Promise<boolean>;
  cachePrompt?: boolean;
  slotId?: number;
}): Promise<LlmCallResult> {
  const maxTokens = resolveContextualMaxTokens();
  const userMessage = buildUserMessage(args.documentBody, args.chunkText);
  if (args.isLlmContextAllowed !== undefined && !(await args.isLlmContextAllowed())) {
    throw new ContextualPolicyBoundaryError();
  }

  const result = await callChatCompletion({
    endpoint: args.endpoint,
    operation: 'preface',
    // Issue #1348 — callChatCompletion enforces outbound secret redaction centrally.
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userMessage },
    ],
    temperature: 0.2,
    maxTokens,
    timeoutMs: CONTEXTUAL_LLM_TIMEOUT_MS,
    ...(args.cachePrompt !== undefined ? { cachePrompt: args.cachePrompt } : {}),
    ...(args.slotId !== undefined ? { slotId: args.slotId } : {}),
    retry: {
      maxRetries: CONTEXTUAL_RETRY_LIMIT,
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
      maxTotalDelayMs: 60_000,
      random: () => 1,
    },
    validateResponse: (response) => {
      // A completion cut off by max_tokens (e.g. a reasoning model spending the
      // budget on thinking) can be a non-empty, short, mid-sentence preface.
      if (response.finishReason === 'length') {
        throw new PrefaceRejectionError(
          'preface response failed sanity checks (truncated by max_tokens)',
          'llm_truncated',
        );
      }
      const checked = checkPrefaceText(response.content);
      if (!checked.ok) {
        throw new PrefaceRejectionError(
          `preface response failed sanity checks (${checked.reason})`,
          PREFACE_REJECTION_CODES[checked.reason],
        );
      }
    },
    ...(args.isLlmContextAllowed !== undefined
      ? {
          beforeAttempt: async () => {
            if (!(await args.isLlmContextAllowed!())) {
              throw new ContextualPolicyBoundaryError();
            }
          },
        }
      : {}),
  });
  const checked = checkPrefaceText(result.content);
  if (!checked.ok) {
    // The validator above makes this unreachable, but keep the postcondition
    // explicit if the client implementation changes.
    throw new PrefaceRejectionError(
      `preface response failed sanity checks (${checked.reason})`,
      PREFACE_REJECTION_CODES[checked.reason],
    );
  }
  return { preface: checked.text, model: result.model };
}

function buildUserMessage(documentBody: string, chunkText: string): string {
  return [
    '<document>',
    documentBody,
    '</document>',
    '',
    'Here is one chunk from the document above:',
    '<chunk>',
    chunkText,
    '</chunk>',
    '',
    'In ≤ 100 tokens, write a single succinct context paragraph situating this chunk in the overall document. Include the section heading the chunk lives under, the surrounding topic, and any pronouns the chunk relies on. Do not quote the chunk.',
  ].join('\n');
}

// Fixed content budget for an accepted preface: the original 150-token
// default at ~4 chars/token. Deliberately NOT derived from
// KB_CONTEXTUAL_MAX_TOKENS (issue #1344): that knob is a completion budget
// that also has to cover reasoning-model thinking tokens, so raising it must
// not let longer prefaces inflate every embedded chunk.
export const CONTEXTUAL_PREFACE_MAX_CHARS = 600;

type PrefaceRejectionReason = 'empty' | 'refusal' | 'oversize';

// Sidecar error code recorded for each rejection reason. Set explicitly: the
// code must not be re-derived from the error message text (#1394), where the
// word "refusal" in a shared message made every rejection look like a refusal.
// The remedies differ: a refusal means change the model; empty / oversize
// means the model ignored the prompt; truncated means raise the token budget.
const PREFACE_REJECTION_CODES: Record<PrefaceRejectionReason, ContextualErrorCode> = {
  empty: 'llm_malformed',
  refusal: 'llm_refusal',
  oversize: 'llm_malformed',
};

// Transient (so the shared client retries it) failure that carries the sidecar
// error code chosen by the validator; `classifyLlmError` honours it verbatim.
export class PrefaceRejectionError extends LlmClientError {
  readonly errorCode: ContextualErrorCode;

  constructor(message: string, errorCode: ContextualErrorCode) {
    super(message, { transient: true });
    this.errorCode = errorCode;
  }
}

// Sanity-check a preface. Returns the trimmed text, or the reason it should be
// treated as a failure (the caller turns that into a `PrefaceRejectionError`,
// so it is retried and then recorded as a failed preface in the sidecar).
function checkPrefaceText(
  raw: string,
): { ok: true; text: string } | { ok: false; reason: PrefaceRejectionReason } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > CONTEXTUAL_PREFACE_MAX_CHARS) return { ok: false, reason: 'oversize' };
  if (REFUSAL_PREFIXES.some((p) => trimmed.toLowerCase().startsWith(p))) {
    return { ok: false, reason: 'refusal' };
  }
  return { ok: true, text: trimmed };
}

const REFUSAL_PREFIXES = [
  'i cannot',
  "i can't",
  'i am unable',
  "i'm unable",
  'as an ai',
  'as a language model',
  "i'm sorry",
  'i apologize',
];

export function classifyLlmError(err: unknown): ContextualErrorCode {
  if (!(err instanceof Error)) return 'llm_unreachable';
  if (err instanceof PrefaceRejectionError) return err.errorCode;
  // Shared breaker cooldowns are seconds-scale, so map open-circuit rejections
  // to the 15-minute `llm_throttled` backoff instead of the 24h `llm_unreachable`
  // lockout that would otherwise strand the rest of a file after transient spikes.
  if (err instanceof ProviderCircuitOpenError) return 'llm_throttled';
  const message = err.message.toLowerCase();
  if (message.includes('refusal') || REFUSAL_PREFIXES.some((p) => message.includes(p))) {
    return 'llm_refusal';
  }
  // Provider-quota signals (HTTP 429 / rate-limit / quota-exceeded) must be
  // checked before the generic 'http 4' malformed branch — 'http 429' would
  // otherwise match it. Saturation is retryable-in-minutes once in-flight
  // calls drain, not a malformed response.
  if (
    (err instanceof LlmClientError && err.status === 429) ||
    message.includes('http 429') ||
    message.includes('too many requests') ||
    message.includes('rate limit') ||
    message.includes('quota')
  ) {
    return 'llm_throttled';
  }
  if (
    message.includes('failed sanity checks') ||
    message.includes('did not contain') ||
    message.includes('non-json') ||
    message.includes('http 4') ||
    message.includes('http 5')
  ) {
    return 'llm_malformed';
  }
  return 'llm_unreachable';
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  // Breaker-open errors embed the endpoint URL and model id, which could match
  // the substring checks below even though no request timed out.
  if (err instanceof ProviderCircuitOpenError) return false;
  const message = err.message.toLowerCase();
  return (
    message.includes('aborted') ||
    message.includes('timeout') ||
    message.includes('etimedout') ||
    message.includes('abortsignal')
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf-8').digest('hex');
}

function findChunkDocumentSpan(
  documentBody: string,
  chunkText: string,
  searchFrom: number,
): { start: number; end: number } | null {
  if (chunkText.length === 0) return null;
  const start = documentBody.indexOf(chunkText, searchFrom);
  if (start === -1) return null;
  const end = start + chunkText.length;
  if (end <= CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS) {
    // If the same text also occurs beyond the prefix, we cannot prove which
    // occurrence this chunk represents from text alone. Fail closed rather than
    // caching a preface for a chunk the LLM may not actually see in context.
    let nextStart = documentBody.indexOf(chunkText, start + 1);
    while (nextStart !== -1) {
      if (nextStart + chunkText.length > CONTEXTUAL_DOCUMENT_TRUNCATION_CHARS) return null;
      nextStart = documentBody.indexOf(chunkText, nextStart + 1);
    }
  }
  return { start, end };
}

function parseIsoToMs(iso: string): number | null {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

// Re-exports so callers don't have to import config plus this module.
export { isContextualRetrievalEnabled } from './config/contextual-preface.js';
