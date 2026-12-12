// Issue #1356 — `KnowledgeBaseServer.ts` is the transport/lifecycle shell; the
// `mcp-*` handler, refresh and registration modules extracted from it must stay
// leaves of the class: none may import `./KnowledgeBaseServer.js` back (that
// would make the split a circular module graph), and none may reach into a
// `cli-*` adapter (see non-cli-import-boundary.test.ts).

import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const SRC_DIR = path.resolve(__dirname);

const EXTRACTED = [
  'mcp-ask-knowledge.ts',
  'mcp-canonical-tool.ts',
  'mcp-discovery-tools.ts',
  'mcp-index-refresh.ts',
  'mcp-progress-reporter.ts',
  'mcp-retrieve-deps.ts',
  'mcp-retrieve-hybrid.ts',
  'mcp-retrieve-knowledge.ts',
  'mcp-retrieve-results.ts',
  'mcp-server-info.ts',
  'mcp-status-tools.ts',
  'mcp-tool-registration.ts',
];

function importTargets(file: string): string[] {
  const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
  return [...source.matchAll(/from\s*['"]\.\/([^'"]+)\.js['"]/g)].map((m) => `${m[1]}.ts`);
}

describe('KnowledgeBaseServer split modules', () => {
  it.each(EXTRACTED)('%s does not import the server class or a cli-* module', (file) => {
    for (const target of importTargets(file)) {
      expect(target).not.toBe('KnowledgeBaseServer.ts');
      expect(target.startsWith('cli-')).toBe(false);
    }
  });

  it('does not let extracted modules import each other in a cycle', () => {
    const edges = new Map<string, string[]>();
    for (const file of EXTRACTED) {
      edges.set(file, importTargets(file).filter((t) => EXTRACTED.includes(t)));
    }
    const visiting = new Set<string>();
    const done = new Set<string>();
    const visit = (file: string, trail: string[]): void => {
      if (done.has(file)) return;
      if (visiting.has(file)) throw new Error(`cycle: ${[...trail, file].join(' -> ')}`);
      visiting.add(file);
      for (const next of edges.get(file) ?? []) visit(next, [...trail, file]);
      visiting.delete(file);
      done.add(file);
    };
    for (const file of EXTRACTED) expect(() => visit(file, [])).not.toThrow();
  });
});
