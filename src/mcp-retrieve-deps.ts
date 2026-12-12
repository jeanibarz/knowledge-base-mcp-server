// mcp-retrieve-deps.ts
import type { FaissIndexManager } from './FaissIndexManager.js';
import type { LexicalIndexCache } from './lexical-index-cache.js';
import type { ManagerRegistry } from './manager-registry.js';
import type { RetrieveIndexStatus } from './retrieve-refresh.js';

/**
 * Server-owned collaborators the retrieval and ask handlers need. The server
 * builds one of these per call so the handlers stay free functions that can be
 * read (and tested) without the `KnowledgeBaseServer` class.
 */
export interface McpRetrieveDeps {
  managers: ManagerRegistry;
  refreshForRetrieve(
    manager: FaissIndexManager,
    knowledgeBaseName: string | undefined,
    knowledgeBaseNames: readonly string[] | undefined,
  ): Promise<{ searchManager: FaissIndexManager; indexStatus: RetrieveIndexStatus | undefined }>;
  createReadOnlyManagerForModel(modelId: string): Promise<FaissIndexManager>;
  loadLexicalIndex: LexicalIndexCache['load'];
  loadFreshLexicalIndex: LexicalIndexCache['loadFresh'];
  invalidateLexicalIndex: LexicalIndexCache['invalidate'];
}
