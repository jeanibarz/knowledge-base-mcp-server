// mcp-ask-knowledge.ts
import { type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { FaissIndexManager } from './FaissIndexManager.js';
import { resolveActiveModel } from './model-resolution.js';
import { withWriteLock } from './write-lock.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';
import { mcpErrorContent } from './mcp-error-content.js';
import { createCanonicalRequestId } from './canonical-log.js';
import { askKnowledge } from './ask-core.js';
import { callChatCompletion } from './llm-client.js';
import type { McpRetrieveDeps } from './mcp-retrieve-deps.js';
import { withCanonicalTool } from './mcp-canonical-tool.js';
import { createProgressReporter, type ToolExtra } from './mcp-progress-reporter.js';
import { resolveKbSubsetScope } from './mcp-retrieve-knowledge.js';

export async function handleAskKnowledge(deps: McpRetrieveDeps, args: {
  query: string;
  knowledge_base_name?: string;
  knowledge_base_names?: string[];
  model_name?: string;
  llm_profile?: string;
  k?: number;
  context_budget_tokens?: number;
  // Issue #974 — metadata POST-filters + neighbor windows, mirroring
  // retrieve_knowledge. Threaded straight into askKnowledge (ask-core.ts),
  // which builds/validates them and scopes retrieval before context packing.
  extensions?: string[];
  path_glob?: string;
  tags?: string[];
  since?: string;
  until?: string;
  context_before?: number;
  context_after?: number;
  context_window?: number;
  task_context?: string;
  gate?: 'on' | 'off';
  search_mode?: 'dense' | 'hybrid' | 'lexical' | 'auto';
  rerank?: 'on' | 'off';
  timing?: boolean;
}, extra?: ToolExtra): Promise<CallToolResult> {
  const report = createProgressReporter(extra);
  // Issue #975 — resolve the optional named-subset scope (VALIDATION when both
  // scope args are set; KB_NOT_FOUND for an unknown name) before the span.
  const scope = await resolveKbSubsetScope(args.knowledge_base_name, args.knowledge_base_names);
  if ('error' in scope) return scope.error;
  const knowledgeBaseNames = scope.names;
  const kbScope: string | null = args.knowledge_base_name && args.knowledge_base_name.length > 0
    ? args.knowledge_base_name
    : (knowledgeBaseNames !== undefined ? knowledgeBaseNames.join(',') : null);
  // Same mint-early pattern as retrieve_knowledge (issue #900): the kb.ask
  // span opens inside executeAsk, so the id has to travel in as request_id.
  const requestId = createCanonicalRequestId();
  return withCanonicalTool({
    tool: 'ask_knowledge',
    request_id: requestId,
    query: args.query,
    kb_scope: kbScope,
    k: args.k ?? 8,
  }, async () => {
    try {
      const payload = await askKnowledge({
        query: args.query,
        knowledge_base_name: args.knowledge_base_name,
        knowledge_base_names: knowledgeBaseNames,
        model_name: args.model_name,
        llm_profile: args.llm_profile,
        k: args.k,
        context_budget_tokens: args.context_budget_tokens,
        extensions: args.extensions,
        path_glob: args.path_glob,
        tags: args.tags,
        since: args.since,
        until: args.until,
        context_before: args.context_before,
        context_after: args.context_after,
        context_window: args.context_window,
        task_context: args.task_context,
        gate: args.gate,
        search_mode: args.search_mode,
        rerank: args.rerank,
        timing: args.timing ?? true,
        request_id: requestId,
      }, {
        bootstrapLayout: FaissIndexManager.bootstrapLayout.bind(FaissIndexManager),
        resolveActiveModel,
        loadManagerForModel: (modelId) => deps.createReadOnlyManagerForModel(modelId),
        loadReadOnlyIndex: async () => {},
        withWriteLock,
        callChatCompletion,
        loadLexicalIndex: deps.loadLexicalIndex,
        loadFreshLexicalIndex: deps.loadFreshLexicalIndex,
        invalidateLexicalIndex: deps.invalidateLexicalIndex,
      }, report);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error answering knowledge question:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  }, (result) => {
    const structured = (result as { structuredContent?: unknown }).structuredContent as
      | { retrieval?: { embedding_model?: string }; citations?: unknown[] }
      | undefined;
    return {
      model_id: structured?.retrieval?.embedding_model,
      result_count: structured?.citations?.length,
    };
  });
}
