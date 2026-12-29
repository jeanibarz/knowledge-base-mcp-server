// mcp-status-tools.ts
import { type CallToolResult, type TextContent } from '@modelcontextprotocol/sdk/types.js';
import {
  ActiveModelResolutionError,
  isNoActiveModelError,
  listRegisteredModels,
  resolveActiveModel,
} from './model-resolution.js';
import { modelDir } from './model-storage-layout.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { listKnowledgeBases } from './kb-fs.js';
import { computeKbStats } from './kb-stats.js';
import { listKnowledgeBaseDocuments } from './kb-document-listing.js';
import { readKbWritePolicySummary } from './kb-write-policy.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';
import * as path from 'path';
import { computeReindexStatus } from './reindex-status-core.js';
import { modelDir as modelDirFor } from './model-storage-layout.js';
import { activeModelResolutionErrorResult, mcpErrorContent } from './mcp-error-content.js';
import {
  formatDiffIndexMarkdown,
  resolveConfinedIndexVersionPath,
  runDiffIndex,
  type DiffIndexQuery,
} from './diff-index-core.js';
import { SERVER_BUILD_INFO, SERVER_VERSION } from './mcp-server-info.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import type { ManagerRegistry } from './manager-registry.js';
import type { BackgroundRefreshCoordinator } from './retrieve-refresh.js';
import type { TransportRuntimeStatsSnapshot } from './transport-runtime-stats.js';
import { withCanonicalTool } from './mcp-canonical-tool.js';

/**
 * RFC 013 M3 §4.5 — list registered embedding models. Returns a JSON array
 * of `{ model_id, provider, model_name, active }` objects. `.adding`
 * sentinels are skipped (round-1 failure F6 — half-built models are not
 * surfaced to the agent).
 */
/** Server-owned collaborators for the status tools (built per call by the server). */
export interface McpStatusDeps {
  managers: ManagerRegistry;
  mutationRefresh: BackgroundRefreshCoordinator;
  startedAt: number;
  getRemoteTransportStats(): TransportRuntimeStatsSnapshot | undefined;
  createReadOnlyManagerForModel(modelId: string): Promise<FaissIndexManager>;
}

export async function handleListModels(): Promise<CallToolResult> {
  return withCanonicalTool({ tool: 'list_models' }, async () => {
    try {
    const models = await listRegisteredModels();
    let activeId: string | null = null;
    try {
      activeId = await resolveActiveModel();
    } catch (err) {
      if (!isNoActiveModelError(err)) {
        const detail = err instanceof Error ? err.message : String(err);
        logger.warn(`list_models: could not resolve active model: ${detail}`);
      }
    }
    const enriched = models.map((m) => ({
      model_id: m.model_id,
      provider: m.provider,
      model_name: m.model_name,
      active: m.model_id === activeId,
    }));
    return {
      content: [{ type: 'text', text: JSON.stringify(enriched, null, 2) }],
    };
    } catch (error: unknown) {
    const err = toError(error);
    logger.error('Error listing models:', err);
    return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

export async function handleListKnowledgeBases(
  args: { include_counts?: boolean } = {},
): Promise<CallToolResult> {
  return withCanonicalTool({ tool: 'list_knowledge_bases' }, async () => {
    try {
    const knowledgeBases = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
    if (args.include_counts !== true) {
      const content: TextContent = {
        type: 'text',
        text: JSON.stringify(knowledgeBases, null, 2),
      };
      return { content: [content] };
    }
    // Issue #1159 — one filesystem walk across every shelf, then group the
    // returned documents by KB so each name reports its ingestable-document
    // count (an empty, or non-walkable, shelf defaults to 0). The name set is
    // taken from listKnowledgeBases above so include_counts and the default
    // output always agree on which shelves exist; listKnowledgeBaseDocuments
    // only ever narrows that set (it drops symlinked/invalid dirs), so every
    // name here is well-defined with a 0 fallback.
    const { documents } = await listKnowledgeBaseDocuments({
      rootDir: KNOWLEDGE_BASES_ROOT_DIR,
    });
    const counts = new Map<string, number>();
    for (const document of documents) {
      counts.set(document.kbName, (counts.get(document.kbName) ?? 0) + 1);
    }
    const items = await Promise.all(
      knowledgeBases.map(async (name) => {
        const policy = await readKbWritePolicySummary(
          path.join(KNOWLEDGE_BASES_ROOT_DIR, name),
        );
        const writePolicy = policy.present
          ? {
              mutations: policy.mutations,
              ...(policy.reason !== undefined ? { reason: policy.reason } : {}),
              ...(policy.surfaces !== undefined ? { surfaces: policy.surfaces } : {}),
            }
          : undefined;
        return {
          name,
          document_count: counts.get(name) ?? 0,
          ...(writePolicy !== undefined ? { write_policy: writePolicy } : {}),
        };
      }),
    );
    const content: TextContent = {
      type: 'text',
      text: JSON.stringify(items, null, 2),
    };
    return { content: [content] };
  } catch (error: unknown) {
    const err = toError(error);
    logger.error('Error listing knowledge bases:', err);
    if (err.stack) {
      logger.error(err.stack);
    }
    return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

/**
 * Issue #54 — kb_stats MCP handler. Thin transport wrapper: resolves the
 * active model, delegates to `computeKbStats` (#157), wraps the payload
 * as a `CallToolResult`. Read-only — does NOT acquire the write lock and
 * does NOT trigger an updateIndex.
 */
export async function handleKbStats(deps: McpStatusDeps, args: {
  knowledge_base_name?: string;
}): Promise<CallToolResult> {
  return withCanonicalTool({
    tool: 'kb_stats',
    kb_scope: args.knowledge_base_name ?? null,
  }, async () => {
    try {
    let activeModelId: string;
    try {
      activeModelId = await resolveActiveModel();
    } catch (err) {
      if (err instanceof ActiveModelResolutionError) {
        return activeModelResolutionErrorResult(err);
      }
      throw err;
    }
    const manager = await deps.managers.getOrCreate(activeModelId);
    const payload = await computeKbStats(manager, {
      knowledgeBaseName: args.knowledge_base_name,
      serverVersion: SERVER_VERSION,
      serverCommit: SERVER_BUILD_INFO.commit,
      startedAt: deps.startedAt,
      remoteTransportStats: deps.getRemoteTransportStats(),
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (error: unknown) {
    const err = toError(error);
    logger.error('Error computing kb_stats:', err);
    if (err.stack) {
      logger.error(err.stack);
    }
    return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

/**
 * RFC 022 M3 — reindex_status MCP handler. Resolves the model, then delegates
 * to `computeReindexStatus` (shared, read-only). Uses the cached manager only
 * to surface its last in-process update summary; it never constructs one, so
 * the call stays cheap and safe while another writer holds the lock.
 */
export async function handleReindexStatus(deps: McpStatusDeps, args: {
  model_name?: string;
  knowledge_base_name?: string;
}): Promise<CallToolResult> {
  return withCanonicalTool({
    tool: 'reindex_status',
    kb_scope: args.knowledge_base_name ?? null,
  }, async () => {
    try {
      let modelId: string;
      try {
        modelId = await resolveActiveModel({ explicitOverride: args.model_name });
      } catch (err) {
        if (err instanceof ActiveModelResolutionError) {
          return activeModelResolutionErrorResult(err);
        }
        throw err;
      }
      const dir = modelDirFor(modelId);
      const payload = await computeReindexStatus({
        modelId,
        modelDir: dir,
        mutationRefresh: {
          refreshing: deps.mutationRefresh.isRefreshing(dir),
          pending: deps.mutationRefresh.hasPending(dir),
        },
        lastIndexUpdate: deps.managers.peek(modelId)?.getLastIndexUpdateSummary?.() ?? null,
        knowledgeBaseName: args.knowledge_base_name,
      });
      return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error computing reindex_status:', err);
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

export async function handleDiffIndex(deps: McpStatusDeps, args: {
  before: string;
  after: string;
  queries: string[];
  model_name?: string;
  knowledge_base_name?: string;
  top_k?: number;
  threshold?: number;
  format?: 'json' | 'markdown';
}): Promise<CallToolResult> {
  const topK = args.top_k ?? 10;
  const threshold = args.threshold ?? 2;
  const queries = args.queries
    .map((query) => query.trim())
    .filter((query) => query.length > 0)
    .map((query): DiffIndexQuery => ({
      query,
      ...(args.knowledge_base_name !== undefined ? { kb: args.knowledge_base_name } : {}),
    }));

  return withCanonicalTool({
    tool: 'diff_index',
    kb_scope: args.knowledge_base_name ?? null,
    k: topK,
    threshold,
  }, async () => {
    try {
      if (queries.length === 0) {
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              error: {
                code: 'VALIDATION',
                message: 'diff_index requires at least one non-empty query',
              },
            }),
          }],
          isError: true,
        };
      }

      let activeModelId: string;
      try {
        activeModelId = await resolveActiveModel({ explicitOverride: args.model_name });
      } catch (err) {
        if (err instanceof ActiveModelResolutionError) {
          return activeModelResolutionErrorResult(err);
        }
        throw err;
      }

      const manager = await deps.createReadOnlyManagerForModel(activeModelId);
      const beforePath = resolveConfinedIndexVersionPath(args.before, manager.modelDir);
      const afterPath = resolveConfinedIndexVersionPath(args.after, manager.modelDir);
      const report = await runDiffIndex({
        manager,
        before: beforePath,
        after: afterPath,
        queries,
        topK,
        threshold,
      });
      return {
        content: [{
          type: 'text',
          text: args.format === 'json'
            ? JSON.stringify(report, null, 2)
            : formatDiffIndexMarkdown(report),
        }],
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error diffing index versions:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}
