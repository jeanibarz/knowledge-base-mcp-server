// Issue #1356 — pin the module layout after splitting helpers out of the
// former 3.8k-line FaissIndexManager.ts. The extracted `faiss-*` modules only
// depend "downward": none may import the manager (that would create a cycle),
// and none may statically import an embedding provider module, which
// FaissIndexManager loads lazily (scripts/verify-lazy-imports.mjs).

import { describe, expect, it } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as path from 'path';

const SRC_DIR = path.resolve(__dirname);

const EXTRACTED_MODULES = [
  'faiss-deleted-source-purge',
  'faiss-index-update-summary',
  'faiss-indexing-embeddings',
  'faiss-neighbor-context',
  'faiss-persistence',
  'faiss-search-windows',
  'faiss-sidecar-recovery',
];

// Pure helpers: no filesystem, logging, or lock access of their own.
const PURE_MODULES = ['faiss-indexing-embeddings', 'faiss-neighbor-context', 'faiss-search-windows'];

async function readSource(name: string): Promise<string> {
  return fsp.readFile(path.join(SRC_DIR, `${name}.ts`), 'utf-8');
}

function localImports(source: string): string[] {
  return [...source.matchAll(/\bfrom\s*['"]\.\/([^'"]+?)(?:\.js)?['"]/g)].map((m) => m[1]);
}

describe('issue #1356 module boundary: FaissIndexManager split', () => {
  it.each(EXTRACTED_MODULES)('%s does not import the manager', async (name) => {
    expect(localImports(await readSource(name))).not.toContain('FaissIndexManager');
  });

  it.each(EXTRACTED_MODULES)('%s keeps embedding providers lazy', async (name) => {
    const imports = localImports(await readSource(name));
    expect(imports).not.toContain('embedding-provider');
    expect(imports.filter((m) => m.startsWith('embeddings-'))).toEqual([]);
  });

  it.each(PURE_MODULES)('%s stays free of I/O imports', async (name) => {
    const src = await readSource(name);
    expect(src).not.toMatch(/from\s*['"](?:node:)?fs(?:\/promises)?['"]/);
    expect(localImports(src)).not.toContain('logger');
    expect(localImports(src)).not.toContain('write-lock');
  });

  it('the manager still re-exports the symbols other modules import from it', async () => {
    const src = await readSource('FaissIndexManager');
    for (const symbol of [
      'createNeverRunIndexUpdateSummary',
      'progressiveFetchSizes',
      'MAX_NEIGHBOR_CONTEXT_WINDOW',
      'MAX_NEIGHBOR_CONTEXT_CHUNKS',
    ]) {
      expect(src).toMatch(new RegExp(`export\\s*\\{[^}]*\\b${symbol}\\b`));
    }
  });
});
