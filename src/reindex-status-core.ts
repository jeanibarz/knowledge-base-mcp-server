// RFC 022 M3 — shared, read-only status snapshot behind the MCP `reindex_status`
// tool: lets a client tell "locked, progressing" from "locked, wedged" without
// CLI access.
//
// It only *reads* what other components already record: the per-model write
// lock and its owner file (M0 `readWriteLockHolder`), the live `kb reindex` run
// state, the in-process background mutation-refresh coordinator, the last
// in-process `updateIndex` summary and, when contextual retrieval is on, the
// contextual-preface progress rollup (`kb reindex status`). It never deletes
// run-state files, never takes the write lock and never starts a refresh.
// Every echoed field is bounded or re-serialized: the files are written by
// other processes and are treated as untrusted (see `write-lock-holder.ts`).
//
// Kept free of `cli-*` imports so both the MCP server and a CLI can use it.
import * as fsp from 'fs/promises';

import { isContextualRetrievalEnabled } from './config/contextual-preface.js';
import type { IndexUpdateSummary } from './FaissIndexManager.js';
import { computeReindexProgress } from './reindex-progress.js';
import { WRITE_LOCK_STALE_MS, writeLockPathFor } from './write-lock.js';
import { readLiveReindexRun, readWriteLockHolder } from './write-lock-holder.js';

export const REINDEX_STATUS_SCHEMA_VERSION = 'reindex-status.v1';

const MAX_STRING_CHARS = 128;
const MAX_WARNING_CODES = 16;
const MAX_PROGRESS_KBS = 32;

/** Mutation-refresh coordinator state for the model (see `BackgroundRefreshCoordinator`). */
export interface MutationRefreshState {
  /** A background refresh run is in flight (it may be waiting for the lock holder). */
  refreshing: boolean;
  /** One coalesced follow-up run is queued behind the in-flight run. */
  pending: boolean;
}

export interface ReindexStatusInput {
  modelId: string;
  modelDir: string;
  mutationRefresh: MutationRefreshState;
  /** Last in-process `updateIndex` summary, when this server has run one. */
  lastIndexUpdate?: IndexUpdateSummary | null;
  /** Restrict the contextual-preface rollup to this KB. */
  knowledgeBaseName?: string;
}

export interface ReindexStatusLastUpdate {
  status: string;
  scope: string | null;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  files_scanned: number;
  files_changed: number;
  chunks_added: number;
  warning_count: number;
  failure_count: number;
  /** Distinct warning codes only; messages and paths are never echoed. */
  warning_codes: string[];
}

export interface ReindexStatusProgress {
  files_indexed: number;
  files_complete: number;
  files_incomplete: number;
  files_pending: number;
  chunks_resolved: number;
  chunks_failed: number;
  knowledge_bases: Array<{
    knowledge_base: string;
    files_indexed: number;
    files_complete: number;
    files_incomplete: number;
    files_pending: number;
    chunks_failed: number;
  }>;
}

export interface ReindexStatus {
  schema_version: typeof REINDEX_STATUS_SCHEMA_VERSION;
  computed_at: string;
  model_id: string;
  write_lock: {
    /** The per-model lockfile exists and its heartbeat is fresh. */
    held: boolean;
    /** Owner details (and any live reindex run) when readable; see M0 `lock_holder`. */
    holder: Awaited<ReturnType<typeof readWriteLockHolder>> | null;
  };
  /** Live `kb reindex` run recorded in `.reindex.run.json`, when its process is alive. */
  reindex_run: Awaited<ReturnType<typeof readLiveReindexRun>> | null;
  mutation_refresh: MutationRefreshState & {
    state: 'idle' | 'refreshing' | 'refreshing_with_pending';
  };
  last_index_update: ReindexStatusLastUpdate | null;
  /** Contextual-preface rollup; null unless KB_CONTEXTUAL_RETRIEVAL is enabled. */
  contextual_progress: ReindexStatusProgress | null;
}

/** A fresh heartbeat means a live writer: proper-lockfile touches the lock every 5 s. */
async function isLockHeld(modelDir: string, now: number): Promise<boolean> {
  try {
    const st = await fsp.lstat(writeLockPathFor(modelDir));
    return now - st.mtimeMs < WRITE_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function normalizeTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_STRING_CHARS) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function summarizeLastUpdate(summary: IndexUpdateSummary): ReindexStatusLastUpdate {
  const codes = new Set<string>();
  for (const w of summary.warnings ?? []) {
    if (typeof w.code === 'string') codes.add(w.code.slice(0, MAX_STRING_CHARS));
    if (codes.size >= MAX_WARNING_CODES) break;
  }
  return {
    status: String(summary.status).slice(0, MAX_STRING_CHARS),
    scope: summary.scope === null ? null : String(summary.scope).slice(0, MAX_STRING_CHARS),
    started_at: normalizeTimestamp(summary.started_at),
    finished_at: normalizeTimestamp(summary.finished_at),
    duration_ms: summary.duration_ms,
    files_scanned: summary.files_scanned,
    files_changed: summary.files_changed,
    chunks_added: summary.chunks_added,
    warning_count: summary.warning_count,
    failure_count: summary.failure_count,
    warning_codes: [...codes].sort(),
  };
}

async function readContextualProgress(
  knowledgeBaseName: string | undefined,
): Promise<ReindexStatusProgress | null> {
  if (!isContextualRetrievalEnabled()) return null;
  const progress = await computeReindexProgress({
    knowledgeBases: knowledgeBaseName === undefined ? [] : [knowledgeBaseName],
    skipRunState: true,
  });
  const { totals } = progress;
  return {
    files_indexed: totals.files_indexed,
    files_complete: totals.files_complete,
    files_incomplete: totals.files_incomplete,
    files_pending: totals.files_pending,
    chunks_resolved: totals.chunks_resolved,
    chunks_failed: totals.chunks_failed,
    knowledge_bases: progress.kbs.slice(0, MAX_PROGRESS_KBS).map((kb) => ({
      knowledge_base: kb.knowledge_base.slice(0, MAX_STRING_CHARS),
      files_indexed: kb.files_indexed,
      files_complete: kb.files_complete,
      files_incomplete: kb.files_incomplete,
      files_pending: kb.files_pending,
      chunks_failed: kb.chunks_failed,
    })),
  };
}

export async function computeReindexStatus(input: ReindexStatusInput): Promise<ReindexStatus> {
  const now = Date.now();
  const holder = (await readWriteLockHolder(input.modelDir)) ?? null;
  const reindexRun = (await readLiveReindexRun(now)) ?? null;
  const { refreshing, pending } = input.mutationRefresh;
  return {
    schema_version: REINDEX_STATUS_SCHEMA_VERSION,
    computed_at: new Date(now).toISOString(),
    model_id: input.modelId,
    write_lock: { held: await isLockHeld(input.modelDir, now), holder },
    reindex_run: reindexRun,
    mutation_refresh: {
      refreshing,
      pending,
      state: !refreshing ? 'idle' : pending ? 'refreshing_with_pending' : 'refreshing',
    },
    last_index_update:
      input.lastIndexUpdate === undefined || input.lastIndexUpdate === null
        ? null
        : summarizeLastUpdate(input.lastIndexUpdate),
    contextual_progress: await readContextualProgress(input.knowledgeBaseName),
  };
}
