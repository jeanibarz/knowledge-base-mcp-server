// mcp-tool-registration.ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { type CallToolResult, type ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  ADD_DOCUMENT_DESCRIPTION,
  ASK_KNOWLEDGE_DESCRIPTION,
  DELETE_DOCUMENT_DESCRIPTION,
  DIFF_INDEX_DESCRIPTION,
  EXPORT_CITATIONS_DESCRIPTION,
  FIND_RELATED_DESCRIPTION,
  KB_STATS_DESCRIPTION,
  REINDEX_STATUS_DESCRIPTION,
  LIST_FACETS_DESCRIPTION,
  LIST_KNOWLEDGE_BASES_DESCRIPTION,
  LIST_MODELS_DESCRIPTION,
  RECOMMEND_KNOWLEDGE_BASE_DESCRIPTION,
  REINDEX_KNOWLEDGE_BASE_DESCRIPTION,
  RETRIEVE_KNOWLEDGE_DESCRIPTION,
} from './config/mcp-descriptions.js';
import {
  ADD_DOCUMENT_INPUT,
  ASK_KNOWLEDGE_INPUT,
  DELETE_DOCUMENT_INPUT,
  DIFF_INDEX_INPUT,
  EXPORT_CITATIONS_INPUT,
  FIND_RELATED_INPUT,
  LIST_FACETS_INPUT,
  LIST_KNOWLEDGE_BASES_INPUT,
  KB_STATS_INPUT,
  RECOMMEND_KNOWLEDGE_BASE_INPUT,
  REINDEX_KNOWLEDGE_BASE_INPUT,
  REINDEX_STATUS_INPUT,
  RETRIEVE_KNOWLEDGE_INPUT,
  toolAnnotations,
} from './mcp-tool-specs.js';
import { KB_INGEST_ENABLED } from './config/ingest.js';
import type { AddDocumentArgs, DeleteDocumentArgs } from './mcp-document-mutations.js';
import type { handleAskKnowledge } from './mcp-ask-knowledge.js';
import type {
  handleExportCitations,
  handleFindRelated,
  handleListFacets,
  handleRecommendKnowledgeBase,
} from './mcp-discovery-tools.js';
import type { handleRetrieveKnowledge } from './mcp-retrieve-knowledge.js';
import type {
  handleDiffIndex,
  handleKbStats,
  handleListKnowledgeBases,
  handleReindexStatus,
} from './mcp-status-tools.js';
import type { ToolExtra } from './mcp-progress-reporter.js';

/**
 * The argument list of a handler function whose first parameter is the
 * server-supplied `deps` object, i.e. what remains once the server binds it.
 * Handlers without a `deps` parameter use `Parameters<...>` directly.
 */
export type HandlerArgs<F> = F extends (deps: never, ...rest: infer R) => unknown ? R : never;

/** The server-bound tool callbacks `registerKnowledgeBaseTools` wires into the SDK. */
export interface KnowledgeBaseToolHandlers {
  handleListKnowledgeBases(...args: Parameters<typeof handleListKnowledgeBases>): Promise<CallToolResult>;
  handleRetrieveKnowledge(...args: HandlerArgs<typeof handleRetrieveKnowledge>): Promise<CallToolResult>;
  handleAskKnowledge(...args: HandlerArgs<typeof handleAskKnowledge>): Promise<CallToolResult>;
  handleListModels(): Promise<CallToolResult>;
  handleKbStats(...args: HandlerArgs<typeof handleKbStats>): Promise<CallToolResult>;
  handleReindexStatus(...args: HandlerArgs<typeof handleReindexStatus>): Promise<CallToolResult>;
  handleDiffIndex(...args: HandlerArgs<typeof handleDiffIndex>): Promise<CallToolResult>;
  handleFindRelated(...args: HandlerArgs<typeof handleFindRelated>): Promise<CallToolResult>;
  handleListFacets(...args: Parameters<typeof handleListFacets>): Promise<CallToolResult>;
  handleRecommendKnowledgeBase(...args: HandlerArgs<typeof handleRecommendKnowledgeBase>): Promise<CallToolResult>;
  handleExportCitations(...args: Parameters<typeof handleExportCitations>): Promise<CallToolResult>;
  handleAddDocument(args: AddDocumentArgs): Promise<CallToolResult>;
  handleDeleteDocument(args: DeleteDocumentArgs): Promise<CallToolResult>;
  handleReindexKnowledgeBase(
    args: { knowledge_base_name?: string },
    extra?: ToolExtra,
  ): Promise<CallToolResult>;
}

// The Zod input shapes now live in mcp-tool-specs.ts (single source of truth
// for the doc generator). Registering through this helper keeps the original
// wiring while sidestepping two TypeScript problems that only appear once a
// shape is a const rather than an inline literal: the SDK's
// `Args | ToolAnnotations` overload otherwise falls back to a loose
// ShapeOutput, and inferring the precise arg type generically over the largest
// shape (retrieve_knowledge) trips TS2589 "excessively deep". We type the
// handler argument from the handler's own concrete signature (Args) — the
// runtime zod parse mcp.tool runs against `shape` still validates the input
// before the handler sees it.
function registerShapedTool<Args>(
  mcp: McpServer,
  name: string,
  description: string,
  shape: z.ZodRawShape,
  annotations: ToolAnnotations,
  handler: (args: Args, extra: ToolExtra) => Promise<CallToolResult>,
): void {
  // Call mcp.tool through a loosened signature: its generic
  // `tool<Args extends ZodRawShapeCompat>` overload instantiates ShapeOutput
  // over the shape, which trips TS2589 once the shape is a runtime value
  // rather than an inline literal. The 5-arg
  // (name, description, shape, annotations, cb) runtime form is unchanged;
  // zod still validates `args` against `shape` before the handler runs.
  //
  // Issue #798 — restore the SDK's
  // `tool(name, description, paramsSchema, annotations, cb)` overload so each
  // tool advertises its `ToolAnnotations` (readOnlyHint / destructiveHint /
  // idempotentHint). The earlier loosening dropped that overload.
  //
  // Issue #795 — forward the SDK's trailing `extra` argument so handlers can
  // reach `_meta.progressToken` / `sendNotification`. Handlers that don't
  // emit progress simply omit the second parameter (fewer params stay
  // assignable), so the change is a no-op for them.
  const registerTool = mcp.tool.bind(mcp) as unknown as (
    name: string,
    description: string,
    shape: z.ZodRawShape,
    annotations: ToolAnnotations,
    cb: (args: unknown, extra: ToolExtra) => Promise<CallToolResult>,
  ) => void;
  registerTool(name, description, shape, annotations, (args, extra) => handler(args as Args, extra));
}

export function registerKnowledgeBaseTools(mcp: McpServer, handlers: KnowledgeBaseToolHandlers): void {
  // Issue #798 — each registration advertises its advisory ToolAnnotations
  // (readOnlyHint / destructiveHint / idempotentHint) from the spec registry
  // so MCP clients can gate auto-approval and confirm destructive writes. The
  // zero-arg readers use the SDK's (name, description, annotations, cb)
  // overload; shaped tools thread annotations through registerShapedTool.
  // Issue #1159 — list_knowledge_bases now takes an optional include_counts
  // flag, so it registers through registerShapedTool (which threads the input
  // schema) rather than the zero-arg overload. The default call still sends no
  // arguments and returns the historical bare-names array.
  registerShapedTool(
    mcp,
    'list_knowledge_bases',
    LIST_KNOWLEDGE_BASES_DESCRIPTION,
    LIST_KNOWLEDGE_BASES_INPUT,
    toolAnnotations('list_knowledge_bases'),
    handlers.handleListKnowledgeBases
  );

  registerShapedTool(
    mcp,
    'retrieve_knowledge',
    RETRIEVE_KNOWLEDGE_DESCRIPTION,
    RETRIEVE_KNOWLEDGE_INPUT,
    toolAnnotations('retrieve_knowledge'),
    handlers.handleRetrieveKnowledge
  );

  registerShapedTool(
    mcp,
    'ask_knowledge',
    ASK_KNOWLEDGE_DESCRIPTION,
    ASK_KNOWLEDGE_INPUT,
    toolAnnotations('ask_knowledge'),
    handlers.handleAskKnowledge
  );

  // RFC 013 M3 §4.5 — list_models surfaces what's registered so an agent
  // can pre-flight a model_name override before invoking retrieve_knowledge.
  mcp.tool(
    'list_models',
    LIST_MODELS_DESCRIPTION,
    toolAnnotations('list_models'),
    async () => handlers.handleListModels()
  );

  // Issue #54 — kb_stats observability surface (counts, last-index timestamp,
  // active model). Read-only; does not acquire the write lock.
  registerShapedTool(
    mcp,
    'kb_stats',
    KB_STATS_DESCRIPTION,
    KB_STATS_INPUT,
    toolAnnotations('kb_stats'),
    handlers.handleKbStats
  );

  // RFC 022 M3 (#1315) — reindex_status: read-only lock holder, live reindex
  // run and background mutation-refresh state. Never takes the write lock.
  registerShapedTool(
    mcp,
    'reindex_status',
    REINDEX_STATUS_DESCRIPTION,
    REINDEX_STATUS_INPUT,
    toolAnnotations('reindex_status'),
    handlers.handleReindexStatus
  );

  registerShapedTool(
    mcp,
    'diff_index',
    DIFF_INDEX_DESCRIPTION,
    DIFF_INDEX_INPUT,
    toolAnnotations('diff_index'),
    handlers.handleDiffIndex
  );

  // Issue #1133 — find_related: read-only seed-chunk "more-like-this"
  // expansion mirroring `kb related`. Always registered (not ingest-gated).
  registerShapedTool(
    mcp,
    'find_related',
    FIND_RELATED_DESCRIPTION,
    FIND_RELATED_INPUT,
    toolAnnotations('find_related'),
    handlers.handleFindRelated
  );

  // Issue #1151 — list_facets: read-only frontmatter-facet enumeration
  // mirroring `kb tags`. Always registered (not ingest-gated).
  registerShapedTool(
    mcp,
    'list_facets',
    LIST_FACETS_DESCRIPTION,
    LIST_FACETS_INPUT,
    toolAnnotations('list_facets'),
    handlers.handleListFacets
  );

  // Issue #1152 — recommend_knowledge_base: read-only topic→shelf routing
  // mirroring `kb where`. Always registered (not ingest-gated).
  registerShapedTool(
    mcp,
    'recommend_knowledge_base',
    RECOMMEND_KNOWLEDGE_BASE_DESCRIPTION,
    RECOMMEND_KNOWLEDGE_BASE_INPUT,
    toolAnnotations('recommend_knowledge_base'),
    handlers.handleRecommendKnowledgeBase
  );

  // Issue #1153 — export_citations: read-only, index-independent citation
  // export mirroring `kb cite`. Always registered (not ingest-gated).
  registerShapedTool(
    mcp,
    'export_citations',
    EXPORT_CITATIONS_DESCRIPTION,
    EXPORT_CITATIONS_INPUT,
    toolAnnotations('export_citations'),
    handlers.handleExportCitations
  );

  if (KB_INGEST_ENABLED) {
    registerShapedTool(
      mcp,
      'add_document',
      ADD_DOCUMENT_DESCRIPTION,
      ADD_DOCUMENT_INPUT,
      toolAnnotations('add_document'),
      handlers.handleAddDocument
    );

    registerShapedTool(
      mcp,
      'delete_document',
      DELETE_DOCUMENT_DESCRIPTION,
      DELETE_DOCUMENT_INPUT,
      toolAnnotations('delete_document'),
      handlers.handleDeleteDocument
    );

    registerShapedTool(
      mcp,
      'reindex_knowledge_base',
      REINDEX_KNOWLEDGE_BASE_DESCRIPTION,
      REINDEX_KNOWLEDGE_BASE_INPUT,
      toolAnnotations('reindex_knowledge_base'),
      handlers.handleReindexKnowledgeBase
    );
  }
}
