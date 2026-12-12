import { Document } from '@langchain/core/documents';
import { buildChunkCitation, parseChunkReference, type ChunkReference } from './chunk-id.js';
import { KBError } from './errors.js';

// Neighbor-context expansion (RFC: ask/search `--context-before/after`) and
// chunk-reference matching. Pure functions over search results and a
// chunk-identity map; the manager owns the cached map and passes it in.

export const MAX_NEIGHBOR_CONTEXT_WINDOW = 5;
export const MAX_NEIGHBOR_CONTEXT_CHUNKS = 50;

export interface NeighborContextOptions {
  before?: number;
  after?: number;
  maxContextChunks?: number;
}

export interface NeighborContextChunk extends Document {
  matchType: 'context';
  semanticMatch: false;
  contextDirection: 'before' | 'after';
  contextDistance: number;
}

export interface SearchResultDocument extends Document {
  score: number;
  matchType?: 'semantic';
  semanticMatch?: true;
  contextChunks?: NeighborContextChunk[];
  contextTruncated?: boolean;
}

export function normalizeNeighborContextOptions(options: NeighborContextOptions): Required<NeighborContextOptions> {
  return {
    before: normalizeContextCount(options.before ?? 0, 'before'),
    after: normalizeContextCount(options.after ?? 0, 'after'),
    maxContextChunks: normalizeMaxContextChunks(options.maxContextChunks ?? MAX_NEIGHBOR_CONTEXT_CHUNKS),
  };
}

function normalizeContextCount(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_NEIGHBOR_CONTEXT_WINDOW) {
    throw new KBError(
      'VALIDATION',
      `neighbor context ${name} must be an integer between 0 and ${MAX_NEIGHBOR_CONTEXT_WINDOW}`,
    );
  }
  return value;
}

function normalizeMaxContextChunks(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_NEIGHBOR_CONTEXT_CHUNKS) {
    throw new KBError(
      'VALIDATION',
      `neighbor context maxContextChunks must be an integer between 0 and ${MAX_NEIGHBOR_CONTEXT_CHUNKS}`,
    );
  }
  return value;
}

export function markSemanticResult(result: SearchResultDocument): SearchResultDocument {
  return {
    ...result,
    matchType: 'semantic',
    semanticMatch: true,
  };
}

export function chunkIdentity(doc: Document): {
  key: string;
  knowledgeBase: string;
  source: string;
  chunkIndex: number;
} | null {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (!metadata) return null;
  const sourceValue = metadata.source ?? metadata.relativePath;
  if (typeof sourceValue !== 'string' || sourceValue.length === 0) return null;
  const chunkIndexValue = metadata.chunkIndex ?? metadata.chunk_index;
  if (!Number.isInteger(chunkIndexValue)) return null;
  const knowledgeBase = typeof metadata.knowledgeBase === 'string' ? metadata.knowledgeBase : '';
  const source = sourceValue;
  const chunkIndex = chunkIndexValue as number;
  return {
    key: chunkKey(knowledgeBase, source, chunkIndex),
    knowledgeBase,
    source,
    chunkIndex,
  };
}

export function chunkKey(knowledgeBase: string, source: string, chunkIndex: number): string {
  return `${knowledgeBase}\u0000${source}\u0000${chunkIndex}`;
}

export function documentMatchesReference(doc: Document, reference: ChunkReference): boolean {
  const metadata = doc.metadata as Record<string, unknown> | undefined;
  if (!metadata) return false;
  const citation = buildChunkCitation(metadata, 'none');
  if (citation !== null) {
    try {
      const docReference = parseChunkReference(citation.chunk_id);
      if (!sameReferencePath(docReference, reference)) return false;
      if (reference.chunkIndex !== undefined) {
        return docReference.chunkIndex === reference.chunkIndex;
      }
      if (reference.lineFrom !== undefined) {
        return docReference.lineFrom === reference.lineFrom
          && docReference.lineTo === reference.lineTo;
      }
      return true;
    } catch {
      return false;
    }
  }
  if (reference.lineFrom !== undefined || reference.chunkIndex !== undefined) {
    return false;
  }
  // Some resource-style handles point at a whole document rather than a
  // concrete chunk range. In that case, fall back to the indexed metadata path
  // and return the first chunk for that document instead of guessing a range.
  return metadataPathMatchesReference(metadata, reference);
}

function sameReferencePath(a: ChunkReference, b: ChunkReference): boolean {
  return a.knowledgeBase === b.knowledgeBase && a.kbRelativePath === b.kbRelativePath;
}

function metadataPathMatchesReference(
  metadata: Record<string, unknown>,
  reference: ChunkReference,
): boolean {
  const knowledgeBase = metadata.knowledgeBase;
  if (typeof knowledgeBase !== 'string' || knowledgeBase !== reference.knowledgeBase) {
    return false;
  }
  const relativePath = metadata.relativePath;
  if (typeof relativePath === 'string') {
    return relativePath === reference.displayPath
      || relativePath === reference.kbRelativePath;
  }
  return false;
}

/**
 * Annotates each result as a semantic match and attaches up to
 * `before`/`after` neighboring chunks (looked up in `byKey`), capped at
 * `maxContextChunks` across the whole result list.
 */
export function attachNeighborContext(
  results: readonly SearchResultDocument[],
  normalized: Required<NeighborContextOptions>,
  byKey: ReadonlyMap<string, Document>,
): SearchResultDocument[] {
  const semanticKeys = new Set<string>();
  for (const result of results) {
    const identity = chunkIdentity(result);
    if (identity) semanticKeys.add(identity.key);
  }

  const usedContextKeys = new Set<string>();
  let contextCount = 0;
  let capReached = false;

  return results.map((result) => {
    const semantic = markSemanticResult(result);
    const identity = chunkIdentity(result);
    if (!identity) return semantic;

    const contextChunks: NeighborContextChunk[] = [];
    const addContext = (chunkIndex: number, direction: 'before' | 'after'): void => {
      const key = chunkKey(identity.knowledgeBase, identity.source, chunkIndex);
      if (semanticKeys.has(key) || usedContextKeys.has(key)) return;
      const doc = byKey.get(key);
      if (!doc) return;
      if (contextCount >= normalized.maxContextChunks) {
        capReached = true;
        return;
      }
      usedContextKeys.add(key);
      contextCount += 1;
      contextChunks.push({
        ...doc,
        matchType: 'context',
        semanticMatch: false,
        contextDirection: direction,
        contextDistance: Math.abs(chunkIndex - identity.chunkIndex),
      });
    };

    for (let i = normalized.before; i >= 1; i -= 1) {
      addContext(identity.chunkIndex - i, 'before');
    }
    for (let i = 1; i <= normalized.after; i += 1) {
      addContext(identity.chunkIndex + i, 'after');
    }

    return {
      ...semantic,
      ...(contextChunks.length > 0 ? { contextChunks } : {}),
      ...(capReached ? { contextTruncated: true } : {}),
    };
  });
}
