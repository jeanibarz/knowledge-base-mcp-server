// KnowledgeBaseServer.ts
import * as fsp from 'fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  SetLevelRequestSchema,
  type CallToolResult,
  type ListResourcesRequest,
  type ListResourcesResult,
  type ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { FaissIndexManager } from './FaissIndexManager.js';
import type { IndexUpdateProgress } from './FaissIndexManager.js';
import { ActiveModelResolutionError, resolveActiveModel } from './model-resolution.js';
import { modelDir, resolveFaissIndexBinaryPath } from './model-storage-layout.js';
import { ManagerRegistry } from './manager-registry.js';
import { INGEST_EXCLUDE_PATHS, INGEST_EXTRA_EXTENSIONS } from './config/ingest.js';
import {
  KB_FS_WATCH,
  KB_FS_WATCH_DEBOUNCE_MS,
  REINDEX_TRIGGER_PATH,
  REINDEX_TRIGGER_POLL_MS,
} from './config/watchers.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { KB_READY_TIMEOUT_MS } from './config/provider.js';
import { loadTransportConfig, TransportConfigError, type TransportConfig } from './transport-config.js';
import { listKnowledgeBases, resolveKnowledgeBaseDir } from './kb-fs.js';
import { computeKbStats } from './kb-stats.js';
import { listResources, readResource, registerResources } from './mcp-resources.js';
import { registerCompletions } from './mcp-completions.js';
import { KB_MCP_PROMPTS, registerPrompts } from './mcp-prompts.js';
import {
  handleAddDocument,
  handleDeleteDocument,
  type AddDocumentArgs,
  type DeleteDocumentArgs,
} from './mcp-document-mutations.js';
import { attachWriteLockHolder } from './write-lock-holder.js';
import { withWriteLock } from './write-lock.js';
import { logger, closeLogFile } from './logger.js';
import { resolveDaemonDrainTimeoutMs } from './daemon-admission.js';
import { toError } from './error-utils.js';
import * as path from 'path';
import { StreamableHttpHost } from './transport/http.js';
import { SseHost } from './transport/sse.js';
import { ReindexTriggerWatcher } from './triggerWatcher.js';
import { RecursiveKbWatcher } from './recursive-fs-watch.js';
import { activeModelResolutionErrorResult, mcpErrorContent } from './mcp-error-content.js';
import { formatKbStatsOpenMetrics } from './prometheus-export.js';
import { shutdownOtel } from './otel-trace.js';
import type { TransportRuntimeStatsSnapshot } from './transport-runtime-stats.js';
import { buildTransportReadinessPayload } from './transport-readiness.js';
import { SERVER_BUILD_INFO, SERVER_NAME, SERVER_VERSION } from './mcp-server-info.js';
import { LexicalIndexCache } from './lexical-index-cache.js';
import { IndexRefreshController, createReadOnlyManagerForModel } from './mcp-index-refresh.js';
import { withCanonicalTool } from './mcp-canonical-tool.js';
import { createProgressReporter, type ToolExtra } from './mcp-progress-reporter.js';
import type { McpRetrieveDeps } from './mcp-retrieve-deps.js';
import { handleRetrieveKnowledge } from './mcp-retrieve-knowledge.js';
import { handleAskKnowledge } from './mcp-ask-knowledge.js';
import * as statusTools from './mcp-status-tools.js';
import type { McpStatusDeps } from './mcp-status-tools.js';
import * as discoveryTools from './mcp-discovery-tools.js';
import type { McpDiscoveryDeps } from './mcp-discovery-tools.js';
import {
  registerKnowledgeBaseTools,
  type HandlerArgs,
  type KnowledgeBaseToolHandlers,
} from './mcp-tool-registration.js';

// ---------------------------------------------------------------------------
// MCP tool input bounds (#660).
// Bound the most attacker-influenced free-form tool inputs — query text,
// extensions[]/tags[] filter arrays, and path_glob — so a malformed or hostile
// client cannot drive unbounded work (huge embeddings, pathological minimatch
// evaluation) through retrieve_knowledge and friends, especially over the
// remote HTTP/SSE transport. Mirrors the existing task_context truncation
// (2000 chars, relevance-gate.ts) and the numeric caps (context_window max 5).
// Defaults are generous so legitimate large-but-reasonable inputs are
// unaffected; each is overridable via an env var without touching
// config/schema.ts. Violations surface as zod VALIDATION errors at the MCP
// tool boundary.
// ---------------------------------------------------------------------------

// The input bounds, bounded-string helpers, and per-tool Zod input shapes now
// live in mcp-tool-specs.ts so the doc generator can enumerate the tool surface
// (name + description + input schema) without booting the server. The caps are
// re-exported here to preserve the existing import surface.
export {
  KB_MAX_QUERY_CHARS,
  KB_MAX_FILTER_ITEMS,
  KB_MAX_GLOB_CHARS,
  KB_MAX_GLOB_WILDCARDS,
} from './mcp-tool-specs.js';

export class KnowledgeBaseServer {
  private mcp: McpServer;
  // RFC 013 M1 (#157 step 3): per-model FaissIndexManager cache. Lazily
  // populates on first use of each model_id. The active model is resolved
  // per call so a future M3 `model_name` override drops in without
  // redesign.
  private readonly managers = new ManagerRegistry();
  private readonly lexicalIndexCache = new LexicalIndexCache();
  private readonly loadLexicalIndex = this.lexicalIndexCache.load.bind(this.lexicalIndexCache);
  private readonly loadFreshLexicalIndex = this.lexicalIndexCache.loadFresh.bind(this.lexicalIndexCache);
  private readonly invalidateLexicalIndex = this.lexicalIndexCache.invalidate.bind(this.lexicalIndexCache);
  private activeWarmupPromise: Promise<void> | null = null;
  private httpHost?: StreamableHttpHost;
  private sseHost?: SseHost;
  private transportMode: 'stdio' | 'sse' | 'http' | null = null;
  private triggerWatcher?: ReindexTriggerWatcher;
  private readonly indexRefresh = new IndexRefreshController({
    getActiveWarmup: () => this.activeWarmupPromise,
    createReadOnlyManager: (modelId) => this.createReadOnlyManagerForModel(modelId),
  });
  private readonly retrieveRefresh = this.indexRefresh.retrieveRefresh;
  private readonly mutationRefresh = this.indexRefresh.mutationRefresh;
  // RFC 007 §6.6 / issue #212 — opt-in recursive `fs.watch` per KB.
  // Complements `triggerWatcher` (root-level dotfile poller); this one
  // observes per-file edits *inside* each KB tree.
  private fsWatcher?: RecursiveKbWatcher;
  private resourceListFingerprint: string | null = null;
  // Installed by run() (never by the constructor, so building a server in a test
  // leaves the process's signal listeners alone) and removed again by shutdown().
  private signalHandlers?: Array<{ signal: NodeJS.Signals; handler: () => void }>;
  private signalShutdownStarted = false;
  // Issue #54 — uptime baseline for kb_stats.server.uptime_ms.
  private readonly startedAt: number = Date.now();

  constructor() {
    logger.info('Initializing KnowledgeBaseServer');

    this.mcp = this.buildMcpServer();
  }

  // RFC 022 — set on shutdown so a background mutation refresh stops waiting for the lock.
  private get mutationRefreshStopped(): boolean {
    return this.indexRefresh.mutationRefreshStopped;
  }

  private set mutationRefreshStopped(value: boolean) {
    this.indexRefresh.mutationRefreshStopped = value;
  }

  private buildMcpServer(): McpServer {
    const mcp = new McpServer({
      name: SERVER_NAME,
      version: SERVER_VERSION,
    });
    mcp.server.onerror = (error) => logger.error('[MCP Error]', error);
    // #796 — advertise the MCP `logging` capability and own the
    // `logging/setLevel` request. `registerCapabilities` must run before
    // `setRequestHandler` (the SDK gates the handler on the capability) and
    // before `connect` (it throws once a transport is attached), so both
    // happen here at build time. The client-chosen minimum level is stored on
    // the HTTP/SSE host's per-session map and enforced in `notify()`; stdio
    // has a single session and no host, so `setLevel` is a no-op there
    // (per-session filtering only matters where sessions exist).
    mcp.server.registerCapabilities({ logging: {} });
    mcp.server.setRequestHandler(SetLevelRequestSchema, async (request, extra) => {
      const host = this.transportMode === 'sse'
        ? this.sseHost
        : this.transportMode === 'http'
          ? this.httpHost
          : undefined;
      // Prefer the transport session id; fall back to the request header the
      // same way the SDK's default handler does, since streamable HTTP can
      // route a request without `extra.sessionId` set. Array-valued headers
      // are collapsed to the first entry (session ids are single-valued).
      const headerSessionId = extra.requestInfo?.headers['mcp-session-id'];
      const sessionId = extra.sessionId
        ?? (Array.isArray(headerSessionId) ? headerSessionId[0] : headerSessionId);
      if (host !== undefined && sessionId !== undefined) {
        host.setSessionLevel(sessionId, request.params.level);
      }
      return {};
    });
    registerKnowledgeBaseTools(mcp, this.toolHandlers());
    registerResources(mcp);
    registerCompletions(mcp);
    // #642 — opt-in MCP prompts surface. Off by default; gated by
    // KB_MCP_PROMPTS so the capability is only advertised when enabled.
    if (KB_MCP_PROMPTS) {
      registerPrompts(mcp);
    }
    return mcp;
  }

  private toolHandlers(): KnowledgeBaseToolHandlers {
    return {
      handleListKnowledgeBases: this.handleListKnowledgeBases.bind(this),
      handleRetrieveKnowledge: this.handleRetrieveKnowledge.bind(this),
      handleAskKnowledge: this.handleAskKnowledge.bind(this),
      handleListModels: this.handleListModels.bind(this),
      handleKbStats: this.handleKbStats.bind(this),
      handleReindexStatus: this.handleReindexStatus.bind(this),
      handleDiffIndex: this.handleDiffIndex.bind(this),
      handleFindRelated: this.handleFindRelated.bind(this),
      handleListFacets: this.handleListFacets.bind(this),
      handleRecommendKnowledgeBase: this.handleRecommendKnowledgeBase.bind(this),
      handleExportCitations: this.handleExportCitations.bind(this),
      handleAddDocument: this.handleAddDocument.bind(this),
      handleDeleteDocument: this.handleDeleteDocument.bind(this),
      handleReindexKnowledgeBase: this.handleReindexKnowledgeBase.bind(this),
    };
  }

  private retrieveDeps(): McpRetrieveDeps {
    return {
      managers: this.managers,
      refreshForRetrieve: (manager, knowledgeBaseName, knowledgeBaseNames) =>
        this.refreshForRetrieve(manager, knowledgeBaseName, knowledgeBaseNames),
      createReadOnlyManagerForModel: (modelId) => this.createReadOnlyManagerForModel(modelId),
      loadLexicalIndex: this.loadLexicalIndex,
      loadFreshLexicalIndex: this.loadFreshLexicalIndex,
      invalidateLexicalIndex: this.invalidateLexicalIndex,
    };
  }

  private statusDeps(): McpStatusDeps {
    return {
      managers: this.managers,
      mutationRefresh: this.mutationRefresh,
      startedAt: this.startedAt,
      getRemoteTransportStats: () => this.getRemoteTransportStats(),
      createReadOnlyManagerForModel: (modelId) => this.createReadOnlyManagerForModel(modelId),
    };
  }

  private discoveryDeps(): McpDiscoveryDeps {
    return {
      createReadOnlyManagerForModel: (modelId) => this.createReadOnlyManagerForModel(modelId),
    };
  }

  // Tool handler bodies live in the mcp-*-tools / mcp-retrieve-* / mcp-ask-*
  // modules. These thin delegates keep the private-method test surface
  // (KnowledgeBaseServer.test.ts) and the registration wiring unchanged.
  private handleListModels(): Promise<CallToolResult> {
    return statusTools.handleListModels();
  }

  private handleListKnowledgeBases(
    ...args: Parameters<typeof statusTools.handleListKnowledgeBases>
  ): Promise<CallToolResult> {
    return statusTools.handleListKnowledgeBases(...args);
  }

  private handleKbStats(...args: HandlerArgs<typeof statusTools.handleKbStats>): Promise<CallToolResult> {
    return statusTools.handleKbStats(this.statusDeps(), ...args);
  }

  private handleReindexStatus(
    ...args: HandlerArgs<typeof statusTools.handleReindexStatus>
  ): Promise<CallToolResult> {
    return statusTools.handleReindexStatus(this.statusDeps(), ...args);
  }

  private handleDiffIndex(...args: HandlerArgs<typeof statusTools.handleDiffIndex>): Promise<CallToolResult> {
    return statusTools.handleDiffIndex(this.statusDeps(), ...args);
  }

  private handleFindRelated(
    ...args: HandlerArgs<typeof discoveryTools.handleFindRelated>
  ): Promise<CallToolResult> {
    return discoveryTools.handleFindRelated(this.discoveryDeps(), ...args);
  }

  private handleListFacets(
    ...args: Parameters<typeof discoveryTools.handleListFacets>
  ): Promise<CallToolResult> {
    return discoveryTools.handleListFacets(...args);
  }

  private handleRecommendKnowledgeBase(
    ...args: HandlerArgs<typeof discoveryTools.handleRecommendKnowledgeBase>
  ): Promise<CallToolResult> {
    return discoveryTools.handleRecommendKnowledgeBase(this.discoveryDeps(), ...args);
  }

  private handleExportCitations(
    ...args: Parameters<typeof discoveryTools.handleExportCitations>
  ): Promise<CallToolResult> {
    return discoveryTools.handleExportCitations(...args);
  }

  private handleRetrieveKnowledge(
    ...args: HandlerArgs<typeof handleRetrieveKnowledge>
  ): Promise<CallToolResult> {
    return handleRetrieveKnowledge(this.retrieveDeps(), ...args);
  }

  private handleAskKnowledge(...args: HandlerArgs<typeof handleAskKnowledge>): Promise<CallToolResult> {
    return handleAskKnowledge(this.retrieveDeps(), ...args);
  }

  private createReadOnlyManagerForModel(modelId: string): Promise<FaissIndexManager> {
    return createReadOnlyManagerForModel(modelId);
  }

  private refreshForRetrieve(
    manager: FaissIndexManager,
    knowledgeBaseName: string | undefined,
    knowledgeBaseNames: readonly string[] | undefined,
  ): ReturnType<IndexRefreshController['refreshForRetrieve']> {
    return this.indexRefresh.refreshForRetrieve(manager, knowledgeBaseName, knowledgeBaseNames);
  }

  private scheduleMutationRefresh(manager: FaissIndexManager): 'refreshing' | 'queued' {
    return this.indexRefresh.scheduleMutationRefresh(manager);
  }

  private refreshModelWhenLockFree(manager: FaissIndexManager): Promise<void> {
    return this.indexRefresh.refreshModelWhenLockFree(manager);
  }

  // Issue #157 step 2 — `mcp-resources.ts` owns the wire surface and pure
  // handler bodies. These remain on the class as thin delegates so the
  // existing private-method test surface (KnowledgeBaseServer.test.ts) keeps
  // working without re-plumbing.
  private async handleListResources(
    params?: ListResourcesRequest['params'],
  ): Promise<ListResourcesResult> {
    return listResources(params);
  }

  private async handleReadResource(uri: string): Promise<ReadResourceResult> {
    return readResource(uri);
  }

  private async getActiveManagerForMutation(): Promise<FaissIndexManager> {
    const activeModelId = await resolveActiveModel();
    return this.managers.getOrCreate(activeModelId);
  }

  private async handleAddDocument(args: AddDocumentArgs): Promise<CallToolResult> {
    const result = await handleAddDocument(args, {
      getActiveManagerForMutation: () => this.getActiveManagerForMutation(),
      scheduleBackgroundRefresh: (manager) => this.scheduleMutationRefresh(manager),
      withCanonicalTool: (base, operation, enrich) =>
        withCanonicalTool(base, operation, enrich),
    });
    if (!result.isError) {
      await this.notifyResourceListChangedIfListingChanged();
    }
    return result;
  }

  private async handleDeleteDocument(args: DeleteDocumentArgs): Promise<CallToolResult> {
    const result = await handleDeleteDocument(args, {
      getActiveManagerForMutation: () => this.getActiveManagerForMutation(),
      withCanonicalTool: (base, operation, enrich) =>
        withCanonicalTool(base, operation, enrich),
    });
    if (!result.isError) {
      await this.notifyResourceListChangedIfListingChanged();
    }
    return result;
  }

  private async handleReindexKnowledgeBase(args: {
    knowledge_base_name?: string;
  }, extra?: ToolExtra): Promise<CallToolResult> {
    const report = createProgressReporter(extra);
    return withCanonicalTool({
      tool: 'reindex_knowledge_base',
      kb_scope: args.knowledge_base_name ?? null,
    }, async () => {
      try {
        const manager = await this.getActiveManagerForMutation();
        await withWriteLock(manager.modelDir, async () => {
          if (args.knowledge_base_name !== undefined) {
            await resolveKnowledgeBaseDir(KNOWLEDGE_BASES_ROOT_DIR, args.knowledge_base_name);
          }
          // Issue #795 — drive MCP progress off the existing reindex plumbing.
          // `processedFiles` climbs within a phase; the reporter's monotonic
          // guard coalesces the per-phase resets (scan → load → embed) into a
          // strictly increasing wire stream.
          await manager.updateIndex(args.knowledge_base_name, {
            force: true,
            onProgress: (p) => report({
              progress: p.processedFiles,
              total: p.totalFiles,
              message: `Embedded ${p.processedFiles}/${p.totalFiles} files`,
            }),
          });
        });
        await this.notifyResourceListChangedIfListingChanged();

        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              knowledge_base_name: args.knowledge_base_name ?? null,
              reindexed: true,
              // FAISS has no per-vector deletion in this server, so every
              // forced rebuild covers all KBs (see FaissIndexManager.updateIndex).
              scope: 'global',
            }, null, 2),
          }],
        };
      } catch (error: unknown) {
        if (error instanceof ActiveModelResolutionError) {
          return activeModelResolutionErrorResult(error);
        }
        const err = toError(error);
        logger.error('Error re-indexing knowledge base:', err);
        if (err.stack) {
          logger.error(err.stack);
        }
        return { content: [mcpErrorContent(await attachWriteLockHolder(err))], isError: true };
      }
    });
  }

  async run() {
    let transportConfig: TransportConfig;
    try {
      transportConfig = loadTransportConfig();
    } catch (err) {
      if (err instanceof TransportConfigError) {
        // Fail fast on bad transport config — no partial startup state.
        logger.error(`Invalid transport configuration: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    }

    // RFC 013 §4.8 — bootstrap the layout (one-shot migration from 0.2.x).
    // The migration coordinator (proper-lockfile at
    // ${FAISS_INDEX_PATH}/.kb-migration.lock) serializes concurrent
    // migrations across processes. Pre-RFC-014 a single-instance MCP
    // advisory at .kb-mcp.pid was held during the server lifetime and
    // bootstrapLayout piggybacked on it; that advisory was removed once
    // RFC 014 made save+load directory-atomic.
    try {
      await FaissIndexManager.bootstrapLayout();
    } catch (err) {
      logger.error(`Layout bootstrap failed: ${(err as Error).message}`);
      process.exitCode = 1;
      return;
    }

    this.installSignalHandlers();
    try {
      if (transportConfig.transport === 'stdio') {
        await this.runStdio();
        return;
      }
      if (transportConfig.transport === 'sse') {
        await this.runSse(transportConfig);
        return;
      }
      await this.runHttp(transportConfig);
    } catch (error: unknown) {
      this.removeSignalHandlers();
      const err = toError(error);
      logger.error('Error during server startup:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      process.exitCode = 1;
    }
  }

  private async runStdio(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.mcp.connect(transport);
    this.transportMode = 'stdio';
    logger.info('Knowledge Base MCP server running on stdio');
    await this.refreshResourceListFingerprint();
    this.startActiveManagerWarmup();
    this.startTriggerWatcher();
    await this.startFsWatcher();
  }

  private async runSse(config: TransportConfig): Promise<void> {
    const host = new SseHost({
      config,
      createMcpServer: () => this.buildMcpServer(),
      metricsExporter: () => this.handleMetricsExport(),
      readinessProbe: () => buildTransportReadinessPayload(),
      readinessTimeoutMs: KB_READY_TIMEOUT_MS,
    });
    this.sseHost = host;
    // Start watcher only after the HTTP bind succeeds; a throw from
    // host.start() unwinds without leaving a dangling polling timer.
    await host.start();
    this.transportMode = 'sse';
    await this.refreshResourceListFingerprint();
    this.startActiveManagerWarmup();
    this.startTriggerWatcher();
    await this.startFsWatcher();
  }

  private async runHttp(config: TransportConfig): Promise<void> {
    const host = new StreamableHttpHost({
      config,
      createMcpServer: () => this.buildMcpServer(),
      metricsExporter: () => this.handleMetricsExport(),
      readinessProbe: () => buildTransportReadinessPayload(),
      readinessTimeoutMs: KB_READY_TIMEOUT_MS,
    });
    this.httpHost = host;
    await host.start();
    this.transportMode = 'http';
    await this.refreshResourceListFingerprint();
    this.startActiveManagerWarmup();
    this.startTriggerWatcher();
    await this.startFsWatcher();
  }

  private getRemoteTransportStats(): TransportRuntimeStatsSnapshot | undefined {
    if (this.transportMode === 'sse') return this.sseHost?.getRuntimeStats();
    if (this.transportMode === 'http') return this.httpHost?.getRuntimeStats();
    return undefined;
  }

  private async handleMetricsExport(): Promise<string> {
    const activeModelId = await resolveActiveModel();
    const manager = await this.managers.getOrCreate(activeModelId);
    const payload = await computeKbStats(manager, {
      serverVersion: SERVER_BUILD_INFO.version,
      serverCommit: SERVER_BUILD_INFO.commit,
      startedAt: this.startedAt,
      remoteTransportStats: this.getRemoteTransportStats(),
    });
    return formatKbStatsOpenMetrics(payload);
  }

  /**
   * Warm the manager cache for the active model. Best-effort: a missing
   * active model is logged but doesn't crash the server (the first
   * `handleRetrieveKnowledge` call surfaces the error to the agent via
   * `isError: true` instead of dying at startup).
   */
  private startActiveManagerWarmup(): void {
    if (this.activeWarmupPromise) return;
    this.activeWarmupPromise = this.warmActiveManager();
  }

  private async warmActiveManager(): Promise<void> {
    try {
      const activeId = await resolveActiveModel({ registerFirstModel: true });
      const manager = await this.managers.getOrCreate(activeId);
      if (manager.hasLoadedIndex) {
        logger.info(`Active FAISS index ${activeId} loaded; startup rebuild not needed`);
        return;
      }

      await this.sendWarmupLoggingMessage(
        'info',
        `Rebuilding FAISS index for active model ${activeId}`,
      );
      await withWriteLock(manager.modelDir, () =>
        manager.updateIndex(undefined, {
          onProgress: (progress) => this.sendRebuildProgress(progress),
        }),
      );
      await this.sendWarmupLoggingMessage(
        'info',
        `Finished rebuilding FAISS index for active model ${activeId}`,
      );
    } catch (err) {
      if (err instanceof ActiveModelResolutionError) {
        logger.warn(`No active model on startup: ${err.message}`);
        return;
      }
      const error = toError(err);
      logger.error(`Startup FAISS warm-up failed: ${error.message}`);
      if (error.stack) {
        logger.error(error.stack);
      }
    } finally {
      this.activeWarmupPromise = null;
    }
  }

  private async sendRebuildProgress(progress: IndexUpdateProgress): Promise<void> {
    await this.sendWarmupLoggingMessage(
      'info',
      `Embedded ${progress.processedFiles}/${progress.totalFiles} files for ${progress.modelId}`,
    );
  }

  private async sendWarmupLoggingMessage(
    level: 'info' | 'warning' | 'error',
    data: string,
  ): Promise<void> {
    // Issue #157 step 4 — hosts own the per-session fanout. In stdio mode
    // the root `this.mcp` is the live transport target; in SSE/HTTP mode
    // the host iterates its own session map. The server no longer pulls
    // the session list out (see `SseHost.notify` / `StreamableHttpHost.
    // notify`). The root `this.mcp` is unconnected in SSE/HTTP mode, so
    // routing through it would silently drop notifications — keeping the
    // dispatch tied to `transportMode` is what prevents that.
    if (this.transportMode === 'sse') {
      if (this.sseHost) await this.sseHost.notify(level, SERVER_NAME, data);
      return;
    }
    if (this.transportMode === 'http') {
      if (this.httpHost) await this.httpHost.notify(level, SERVER_NAME, data);
      return;
    }
    try {
      await this.mcp.sendLoggingMessage({ level, logger: SERVER_NAME, data });
    } catch (err) {
      logger.debug(`Unable to emit MCP warm-up log: ${toError(err).message}`);
    }
  }

  private async readResourceListFingerprint(): Promise<string> {
    const result = await listResources();
    return result.resources.map((resource) => resource.uri).sort((a, b) => a.localeCompare(b)).join('\0');
  }

  private async refreshResourceListFingerprint(): Promise<void> {
    try {
      this.resourceListFingerprint = await this.readResourceListFingerprint();
    } catch (err) {
      logger.warn(`Unable to snapshot MCP resource list: ${toError(err).message}`);
      this.resourceListFingerprint = null;
    }
  }

  private async notifyResourceListChangedIfListingChanged(): Promise<void> {
    let nextFingerprint: string;
    try {
      nextFingerprint = await this.readResourceListFingerprint();
    } catch (err) {
      logger.warn(`Unable to compare MCP resource list after mutation: ${toError(err).message}`);
      // The mutation already succeeded; fail open so clients drop stale
      // listing caches instead of missing a possible create/delete.
      await this.sendResourceListChanged();
      this.resourceListFingerprint = null;
      return;
    }

    const previousFingerprint = this.resourceListFingerprint;
    this.resourceListFingerprint = nextFingerprint;
    if (previousFingerprint !== null && previousFingerprint === nextFingerprint) {
      return;
    }
    await this.sendResourceListChanged();
  }

  private async sendResourceListChanged(): Promise<void> {
    if (this.transportMode === 'sse') {
      if (this.sseHost) await this.sseHost.notifyResourceListChanged();
      return;
    }
    if (this.transportMode === 'http') {
      if (this.httpHost) await this.httpHost.notifyResourceListChanged();
      return;
    }
    try {
      this.mcp.sendResourceListChanged();
    } catch (err) {
      logger.debug(`Unable to emit MCP resource list change: ${toError(err).message}`);
    }
  }

  /**
   * RFC 007 §6.6 / issue #212 — opt-in recursive `fs.watch` watcher.
   * Off by default; `KB_FS_WATCH=1` enables it. Failure to enumerate
   * KBs or attach watchers is logged and swallowed so a partial
   * filesystem doesn't prevent the server from coming up.
   */
  private async startFsWatcher(): Promise<void> {
    if (this.fsWatcher) return;
    if (!KB_FS_WATCH) return;

    let kbNames: string[];
    try {
      kbNames = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
    } catch (err) {
      logger.warn(
        `RecursiveKbWatcher: could not enumerate KBs under ${KNOWLEDGE_BASES_ROOT_DIR}: ${(err as Error).message}`,
      );
      return;
    }
    if (kbNames.length === 0) {
      logger.info('RecursiveKbWatcher: no KBs to watch (skipped)');
      return;
    }
    const targets = kbNames.map((kbName) => ({
      kbName,
      kbPath: path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName),
    }));
    this.fsWatcher = new RecursiveKbWatcher({
      targets,
      onChange: async (kbName) => {
        try {
          const activeId = await resolveActiveModel();
          const manager = await this.managers.getOrCreate(activeId);
          await withWriteLock(manager.modelDir, () => manager.updateIndex(kbName));
          await this.notifyResourceListChangedIfListingChanged();
        } catch (err) {
          logger.warn(
            `RecursiveKbWatcher updateIndex(${kbName}) failed: ${(err as Error).message}`,
          );
        }
      },
      debounceMs: KB_FS_WATCH_DEBOUNCE_MS,
      ingestFilter: {
        extraExtensions: INGEST_EXTRA_EXTENSIONS,
        excludePaths: INGEST_EXCLUDE_PATHS,
      },
    });
    await this.fsWatcher.start();
  }

  private startTriggerWatcher(): void {
    if (this.triggerWatcher) return;
    if (REINDEX_TRIGGER_POLL_MS <= 0) {
      logger.info('Reindex trigger watcher disabled (REINDEX_TRIGGER_POLL_MS=0)');
      return;
    }
    this.triggerWatcher = new ReindexTriggerWatcher(
      REINDEX_TRIGGER_PATH,
      // RFC 013 §4.6 — trigger-driven updateIndex resolves the active model
      // per fire (long-lived watcher; picks up `set-active` changes on next
      // tick) and serializes through the per-model write lock.
      async () => {
        try {
          const activeId = await resolveActiveModel();
          const manager = await this.managers.getOrCreate(activeId);
          await withWriteLock(manager.modelDir, () => manager.updateIndex(undefined));
          await this.notifyResourceListChangedIfListingChanged();
        } catch (err) {
          logger.warn(`Trigger watcher updateIndex failed: ${(err as Error).message}`);
        }
      },
      REINDEX_TRIGGER_POLL_MS,
      // Issue #356 — let the watcher catch up on a pending trigger at
      // startup. Returns the active model's FAISS index mtime in ms,
      // or null if the active model / index can't be resolved (e.g.
      // no model is registered, or the index hasn't been built yet).
      // The watcher fires once if the trigger is newer than this.
      async () => {
        try {
          const activeId = await resolveActiveModel();
          const binaryPath = await resolveFaissIndexBinaryPath(activeId);
          if (binaryPath === null) return null;
          const st = await fsp.stat(binaryPath);
          return st.mtimeMs;
        } catch {
          // Active model unresolved, index missing, or stat failed —
          // skip the catch-up. The watcher's normal poll loop still
          // covers any post-startup trigger touches.
          return null;
        }
      },
    );
    void this.triggerWatcher.start();
  }

  /**
   * SIGINT and SIGTERM both drain and exit, on every transport. Installed once
   * per server (a second `run()` is a no-op).
   *
   * The first signal starts one bounded drain: `shutdown()` raced against the
   * `kb serve` drain budget (`KB_DAEMON_DRAIN_TIMEOUT_MS`, default 5 s) so a hung
   * background refresh cannot make the process ignore its client's SIGTERM.
   * Exit code is 0 after a clean drain and 1 after a timed-out or failed one. A
   * second signal while draining force-exits at once with the conventional
   * 128 + signal number (130 for SIGINT, 143 for SIGTERM).
   */
  private installSignalHandlers(): void {
    if (this.signalHandlers !== undefined) return;
    const drainOn = (
      signal: NodeJS.Signals,
      forceExitCode: number,
    ): { signal: NodeJS.Signals; handler: () => void } => ({
      signal,
      handler: () => {
        if (this.signalShutdownStarted) {
          logger.warn(`Received ${signal} again while draining, forcing exit`);
          void this.flushLogBestEffort().then(() => process.exit(forceExitCode));
          return;
        }
        this.signalShutdownStarted = true;
        if (signal === 'SIGTERM') logger.info('Received SIGTERM, draining...');
        void this.drainWithinBudget().then((code) => process.exit(code));
      },
    });
    this.signalHandlers = [drainOn('SIGINT', 130), drainOn('SIGTERM', 143)];
    for (const { signal, handler } of this.signalHandlers) process.on(signal, handler);
  }

  /** Runs `shutdown()` under the drain budget; resolves the process exit code (never rejects). */
  private async drainWithinBudget(): Promise<number> {
    const budgetMs = resolveDaemonDrainTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetMs);
      timer.unref();
    });
    try {
      const outcome = await Promise.race([this.shutdown().then(() => 'done' as const), timedOut]);
      if (outcome === 'timeout') {
        logger.warn(`Shutdown drain did not finish within ${budgetMs}ms, exiting anyway`);
        await this.flushLogBestEffort();
        return 1;
      }
      return 0;
    } catch (err) {
      logger.error(`Shutdown failed: ${toError(err).message}`);
      await this.flushLogBestEffort();
      return 1;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.signalShutdownStarted = false;
    }
  }

  private async flushLogBestEffort(): Promise<void> {
    try {
      await Promise.race([closeLogFile(), new Promise<void>((resolve) => setTimeout(resolve, 500).unref())]);
    } catch {
      // logging teardown is best-effort
    }
  }

  private removeSignalHandlers(): void {
    for (const { signal, handler } of this.signalHandlers ?? []) process.off(signal, handler);
    this.signalHandlers = undefined;
  }

  private async shutdown(): Promise<void> {
    this.indexRefresh.stop();
    if (this.triggerWatcher) {
      try {
        await this.triggerWatcher.stop();
      } catch (err) {
        logger.warn(`Error stopping reindex trigger watcher: ${(err as Error).message}`);
      }
      this.triggerWatcher = undefined;
    }
    // Drain any background retrieve refresh like the trigger watcher's write.
    await this.retrieveRefresh.idle();
    // A mutation refresh waiting on a lock holder was just woken and abandons; one
    // already embedding finishes. Anything abandoned is re-found by the next refresh.
    await this.mutationRefresh.idle();
    if (this.fsWatcher) {
      try {
        await this.fsWatcher.stop();
      } catch (err) {
        logger.warn(`Error stopping recursive fs watcher: ${(err as Error).message}`);
      }
      this.fsWatcher = undefined;
    }
    if (this.sseHost) {
      try {
        await this.sseHost.stop();
      } catch (err) {
        logger.warn(`Error during SSE host shutdown: ${(err as Error).message}`);
      }
      this.sseHost = undefined;
    }
    if (this.httpHost) {
      try {
        await this.httpHost.stop();
      } catch (err) {
        logger.warn(`Error during HTTP host shutdown: ${(err as Error).message}`);
      }
      this.httpHost = undefined;
    }
    try {
      await this.mcp.close();
    } catch (err) {
      logger.warn(`Error closing root mcp: ${(err as Error).message}`);
    }
    // Flush pending OTLP spans before process exit (issue #879). Bounded so a
    // dead collector cannot hang SIGINT/SIGTERM drain.
    try {
      await shutdownOtel();
    } catch (err) {
      logger.warn(`Error during OpenTelemetry shutdown: ${(err as Error).message}`);
    }
    // Drain the LOG_FILE stream last — everything above may still log (issue
    // #979). Best effort: callers exit immediately after.
    try {
      await closeLogFile();
    } catch {
      // logging teardown is best-effort; never block shutdown on it
    }
    // Listeners go last: until the drain is done, a repeated signal must still
    // reach the force-exit path instead of Node's default action.
    this.removeSignalHandlers();
  }
}
