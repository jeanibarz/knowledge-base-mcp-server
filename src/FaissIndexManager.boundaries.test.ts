// Issue #1356 / RFC 024 P1 — pin the module layout after splitting helpers out
// of FaissIndexManager.ts. The extracted modules only depend "downward": none
// may import the manager (even via `import type`), none may statically import
// an embedding provider module at runtime (scripts/verify-lazy-imports.mjs),
// and no production module may import FaissIndexManager.ts solely for leaf
// types or re-exported constants.

import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as ts from 'typescript';

const SRC_DIR = path.resolve(__dirname);
const MANAGER_FILE = path.join(SRC_DIR, 'FaissIndexManager.ts');
const NON_PRODUCTION_DIRS = new Set(['e2e', '__fixtures__', '__property-tests__']);

const EXTRACTED_MODULES = [
  'faiss-deleted-source-purge',
  'faiss-index-update-summary',
  'faiss-indexing-embeddings',
  'faiss-neighbor-context',
  'faiss-persistence',
  'faiss-search-windows',
  'faiss-sidecar-recovery',
  'faiss-update-commit',
  'faiss-update-ingest',
  'faiss-update-reporter',
  'faiss-update-scan',
  'search-index-adapter',
];

// Pure helpers: no filesystem, logging, or lock access of their own.
const PURE_MODULES = ['faiss-indexing-embeddings', 'faiss-neighbor-context', 'faiss-search-windows'];

const FROM_STATEMENT = /(?:import|export)\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]/gs;
const BARE_IMPORT = /\bimport\s*['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_CALL = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function isClauseTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed === 'type' || /^type(?:\s|\{)/.test(trimmed)) return true;
  const braceMatch = trimmed.match(/^\{([^}]*)\}$/s);
  if (braceMatch) {
    const inner = braceMatch[1].trim();
    if (inner === '') return true;
    const entries = inner.split(',').map((e) => e.trim()).filter((e) => e !== '');
    return entries.length > 0 && entries.every((e) => /^type\s/.test(e));
  }
  return false;
}

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidate = `${base.replace(/\.(js|ts)$/, '')}.ts`;
  return fs.existsSync(candidate) ? candidate : null;
}

function runtimeImportSpecifiers(source: string): string[] {
  const found: string[] = [];
  const clean = stripComments(source);
  for (const match of clean.matchAll(FROM_STATEMENT)) {
    const [, clause, specifier] = match;
    if (isClauseTypeOnly(clause)) continue;
    found.push(specifier);
  }
  for (const match of clean.matchAll(BARE_IMPORT)) found.push(match[1]);
  for (const match of clean.matchAll(REQUIRE_CALL)) found.push(match[1]);
  return found;
}

function allImportSpecifiers(source: string): string[] {
  const found: string[] = [];
  const clean = stripComments(source);
  for (const match of clean.matchAll(FROM_STATEMENT)) found.push(match[2]);
  for (const match of clean.matchAll(BARE_IMPORT)) found.push(match[1]);
  for (const match of clean.matchAll(DYNAMIC_IMPORT)) found.push(match[1]);
  for (const match of clean.matchAll(REQUIRE_CALL)) found.push(match[1]);
  return found;
}

function resolvedLocalModules(fromFile: string, specifiers: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const specifier of specifiers) {
    const target = resolveSpecifier(fromFile, specifier);
    if (target) resolved.push(path.relative(SRC_DIR, target).replace(/\.ts$/, ''));
  }
  return resolved;
}

function runtimeLocalImports(fromFile: string, source: string): string[] {
  return resolvedLocalModules(fromFile, runtimeImportSpecifiers(source));
}

function allLocalImports(fromFile: string, source: string): string[] {
  return resolvedLocalModules(fromFile, allImportSpecifiers(source));
}

function collectProductionFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!NON_PRODUCTION_DIRS.has(entry.name)) collectProductionFiles(full, acc);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

function extractNamedBindings(clause: string): string[] {
  const trimmed = clause.trim();
  const body = trimmed.replace(/^type(?=\s|\{)\s*/, '');
  const braceMatch = body.match(/\{([^}]*)\}/s);
  if (!braceMatch) return [];
  return braceMatch[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => entry.replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim())
    .filter((name) => name !== '');
}

/**
 * Returns every production file under `SRC_DIR` that imports from
 * `MANAGER_FILE` (including via `../`, `import type`, `export ... from`,
 * bare `import`, dynamic `import()`, or `require()`) without referencing the
 * `FaissIndexManager` binding in any clause across the file.
 */
function findLeafOnlyManagerImporters(files: readonly string[]): string[] {
  const offenders: string[] = [];
  for (const file of files) {
    if (file === MANAGER_FILE) continue;
    const clean = stripComments(fs.readFileSync(file, 'utf-8'));
    let importsManagerFile = false;
    const bindings = new Set<string>();

    for (const match of clean.matchAll(FROM_STATEMENT)) {
      const [, clause, specifier] = match;
      if (resolveSpecifier(file, specifier) !== MANAGER_FILE) continue;
      importsManagerFile = true;
      for (const name of extractNamedBindings(clause)) bindings.add(name);
    }
    for (const pattern of [BARE_IMPORT, DYNAMIC_IMPORT, REQUIRE_CALL]) {
      for (const match of clean.matchAll(pattern)) {
        if (resolveSpecifier(file, match[1]) === MANAGER_FILE) {
          importsManagerFile = true;
        }
      }
    }

    if (importsManagerFile && !bindings.has('FaissIndexManager')) {
      offenders.push(path.relative(SRC_DIR, file));
    }
  }
  return offenders.sort();
}

async function readSource(name: string): Promise<string> {
  return fsp.readFile(path.join(SRC_DIR, `${name}.ts`), 'utf-8');
}

function moduleFile(name: string): string {
  return path.join(SRC_DIR, `${name}.ts`);
}

function countCodeLocAndUpdateIndexSpan(sourceText: string, fileName = 'FaissIndexManager.ts'): {
  codeLoc: number;
  updateIndexSpanLines: number;
} {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const chars = sourceText.split('');
  const blankCommentRange = (pos: number, end: number): void => {
    for (let i = pos; i < end; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };
  const visitComments = (node: ts.Node): void => {
    const leading = ts.getLeadingCommentRanges(sourceText, node.getFullStart());
    if (leading) {
      for (const range of leading) blankCommentRange(range.pos, range.end);
    }
    const trailing = ts.getTrailingCommentRanges(sourceText, node.getEnd());
    if (trailing) {
      for (const range of trailing) blankCommentRange(range.pos, range.end);
    }
    for (const child of node.getChildren(sourceFile)) {
      visitComments(child);
    }
  };
  visitComments(sourceFile);
  const codeLoc = chars
    .join('')
    .split(/\r?\n/)
    .filter((line) => /\S/.test(line)).length;

  let updateIndexSpanLines = -1;
  const findUpdateIndex = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === 'FaissIndexManager') {
      for (const member of node.members) {
        if (
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          member.name.text === 'updateIndex'
        ) {
          const startLine = sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile)).line;
          const endLine = sourceFile.getLineAndCharacterOfPosition(member.getEnd()).line;
          updateIndexSpanLines = endLine - startLine + 1;
        }
      }
    }
    ts.forEachChild(node, findUpdateIndex);
  };
  findUpdateIndex(sourceFile);

  return { codeLoc, updateIndexSpanLines };
}

function findForbiddenSidecarRecoveryImports(sourceText: string): string[] {
  const sourceFile = ts.createSourceFile('faiss-update-commit.ts', sourceText, ts.ScriptTarget.Latest, true);
  const forbidden = new Set(['purgeStaleKbSidecars', 'purgePersistedIndexStore']);
  const hits: string[] = [];

  const checkNamed = (
    specifier: string,
    bindings: ts.NamedImports | ts.NamedExports | undefined,
    namespaceOrDefault: boolean,
  ): void => {
    if (specifier !== './faiss-sidecar-recovery.js') return;
    if (namespaceOrDefault) {
      hits.push(`namespace/default import from ${specifier}`);
      return;
    }
    if (!bindings) return;
    for (const el of bindings.elements) {
      const original = (el.propertyName ?? el.name).text;
      if (forbidden.has(original)) hits.push(original);
    }
  };

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (!clause) continue;
      const hasNamespaceOrDefault =
        clause.name !== undefined ||
        (clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings));
      checkNamed(
        stmt.moduleSpecifier.text,
        clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          ? clause.namedBindings
          : undefined,
        hasNamespaceOrDefault,
      );
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const hasStar = stmt.exportClause === undefined || ts.isNamespaceExport(stmt.exportClause);
      checkNamed(
        stmt.moduleSpecifier.text,
        stmt.exportClause && ts.isNamedExports(stmt.exportClause) ? stmt.exportClause : undefined,
        hasStar,
      );
    }
  }
  const checkCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const firstArg = node.arguments[0];
      if ((isDynamicImport || isRequire) && firstArg && ts.isStringLiteral(firstArg)) {
        if (firstArg.text === './faiss-sidecar-recovery.js') {
          hits.push(`${isDynamicImport ? 'import' : 'require'}(${firstArg.text})`);
        }
      }
    }
    ts.forEachChild(node, checkCalls);
  };
  checkCalls(sourceFile);
  return hits;
}

describe('issue #1356 / RFC 024 P1 edge extractor', () => {
  it('strips comments, resolves ../, handles type-only clauses, dynamic import(), require(), and bare import', () => {
    const nestedFile = path.join(SRC_DIR, 'config', 'nested.ts');
    const source = [
      "// import { FaissIndexManager } from '../FaissIndexManager.js';",
      "/* export { foo } from '../embedding-provider.js'; */",
      "import type { SimilaritySearchTiming } from '../search-index-adapter.js';",
      "import { type NeighborContextOptions } from '../faiss-neighbor-context.js';",
      "import '../logger.js';",
      "const lazy = import('../embedding-provider.js');",
      "const req = require('../write-lock.js');",
    ].join('\n');

    expect(runtimeLocalImports(nestedFile, source).sort()).toEqual(['logger', 'write-lock']);
    expect(allLocalImports(nestedFile, source).sort()).toEqual([
      'embedding-provider',
      'faiss-neighbor-context',
      'logger',
      'search-index-adapter',
      'write-lock',
    ]);
  });

  it('aggregates imported bindings across multiple value and import type clauses', () => {
    expect(extractNamedBindings('type { FaissIndexManager as FIM, Other }')).toEqual([
      'FaissIndexManager',
      'Other',
    ]);
    expect(extractNamedBindings('{ type FaissIndexManager, MAX_NEIGHBOR_CONTEXT_WINDOW }')).toEqual([
      'FaissIndexManager',
      'MAX_NEIGHBOR_CONTEXT_WINDOW',
    ]);
  });
});

describe('issue #1356 module boundary: FaissIndexManager split', () => {
  it.each(EXTRACTED_MODULES)('%s does not import the manager', async (name) => {
    expect(allLocalImports(moduleFile(name), await readSource(name))).not.toContain('FaissIndexManager');
  });

  it.each(EXTRACTED_MODULES)('%s keeps embedding providers lazy', async (name) => {
    const imports = runtimeLocalImports(moduleFile(name), await readSource(name));
    expect(imports).not.toContain('embedding-provider');
    expect(imports.filter((m) => path.basename(m).startsWith('embeddings-'))).toEqual([]);
  });

  it('search-index-adapter has zero runtime local imports', async () => {
    expect(runtimeLocalImports(moduleFile('search-index-adapter'), await readSource('search-index-adapter'))).toEqual([]);
  });

  it.each(PURE_MODULES)('%s stays free of I/O imports', async (name) => {
    const file = moduleFile(name);
    const src = await readSource(name);
    const allSpecifiers = allImportSpecifiers(src);
    expect(allSpecifiers.filter((s) => /^(?:node:)?fs(?:\/promises)?$/.test(s))).toEqual([]);
    const local = allLocalImports(file, src);
    expect(local).not.toContain('logger');
    expect(local).not.toContain('write-lock');
  });

  it('has zero leaf-only production importers of FaissIndexManager.ts (RFC 024 P1)', () => {
    const productionFiles = collectProductionFiles(SRC_DIR);
    expect(productionFiles.length).toBeGreaterThan(50);
    expect(findLeafOnlyManagerImporters(productionFiles)).toEqual([]);
  });

  it('the manager still re-exports the symbols other modules import from it', async () => {
    const src = await readSource('FaissIndexManager');
    for (const symbol of [
      'createNeverRunIndexUpdateSummary',
      'progressiveFetchSizes',
      'MAX_NEIGHBOR_CONTEXT_WINDOW',
      'MAX_NEIGHBOR_CONTEXT_CHUNKS',
      'IndexUpdateProgress',
      'SimilaritySearchTiming',
    ]) {
      expect(src).toMatch(new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${symbol}\\b`));
    }
  });

  it('faiss-update-commit does not import raw purge helpers from faiss-sidecar-recovery (RFC 024 P4)', async () => {
    const src = await readSource('faiss-update-commit');
    expect(findForbiddenSidecarRecoveryImports(src)).toEqual([]);
    expect(
      findForbiddenSidecarRecoveryImports(
        "import { purgePersistedIndexStore as rawPurge, purgeStaleKbSidecars } from './faiss-sidecar-recovery.js';",
      ),
    ).toEqual(['purgePersistedIndexStore', 'purgeStaleKbSidecars']);
    expect(
      findForbiddenSidecarRecoveryImports(
        "import { writeSemanticBackfillDone } from './faiss-sidecar-recovery.js';",
      ),
    ).toEqual([]);
    expect(
      findForbiddenSidecarRecoveryImports(
        "const mod = import('./faiss-sidecar-recovery.js');",
      ),
    ).toEqual(['import(./faiss-sidecar-recovery.js)']);
  });

  it('AST LOC ratchet handles JSDoc backticks accurately and bounds FaissIndexManager size (RFC 024 P4)', async () => {
    const sample = [
      '/** Uses `backtick` inside JSDoc. */',
      'export class FaissIndexManager {',
      '  // line comment',
      '  async updateIndex(): Promise<void> {',
      '    /* block comment */',
      '    const x = `template`;',
      '    void x;',
      '  }',
      '}',
    ].join('\n');
    expect(countCodeLocAndUpdateIndexSpan(sample, 'sample.ts')).toEqual({
      codeLoc: 6,
      updateIndexSpanLines: 5,
    });

    const managerSource = await readSource('FaissIndexManager');
    const { codeLoc, updateIndexSpanLines } = countCodeLocAndUpdateIndexSpan(managerSource);
    expect(codeLoc).toBeLessThan(1750);
    expect(updateIndexSpanLines).toBeGreaterThan(0);
    expect(updateIndexSpanLines).toBeLessThanOrEqual(750);
  });
});
