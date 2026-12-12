import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { resolveFsConcurrency } from './bounded-concurrency.js';
import { findMissingSources } from './deleted-sources.js';
import { logger } from './logger.js';
import type { SearchIndexAdapter } from './search-index-adapter.js';

/**
 * Removes vectors whose source file no longer exists on disk, without
 * re-embedding anything (issue #1404). Returns the number of vectors removed.
 * `markIndexMutated` is called before the first removal so the caller can flag
 * a possibly-divergent in-memory index even if the removal throws.
 */
export async function purgeDeletedSourceVectorsFromAdapter(
  adapter: SearchIndexAdapter | null,
  modelId: string,
  opts: {
    scopedKnowledgeBase: string | undefined;
    markIndexMutated: () => void;
    excludeKbs: ReadonlySet<string>;
  },
): Promise<number> {
  if (adapter === null) return 0;
  const { scopedKnowledgeBase, markIndexMutated, excludeKbs } = opts;
  const sources = new Set<string>();
  for (const [, doc] of adapter.docstoreEntries()) {
    const metadata = doc.metadata as Record<string, unknown> | undefined;
    if (scopedKnowledgeBase !== undefined && metadata?.knowledgeBase !== scopedKnowledgeBase) {
      continue;
    }
    if (typeof metadata?.source === 'string') sources.add(metadata.source);
  }
  const missing = await findMissingSources(
    sources,
    resolveFsConcurrency(),
    KNOWLEDGE_BASES_ROOT_DIR,
    excludeKbs,
  );
  if (missing.size === 0) return 0;
  markIndexMutated();
  const removed = await adapter.removeDocuments((doc) => {
    const metadata = doc.metadata as Record<string, unknown> | undefined;
    return typeof metadata?.source === 'string' && missing.has(metadata.source);
  });
  logger.info(
    `Purged ${removed} vector(s) from ${missing.size} deleted source file(s) for model ` +
      `${modelId} without re-embedding.`,
  );
  return removed;
}
