// Issue #1356 — `cli-search.ts` is the thin `kb search` command entry; the
// focused `cli-search-*` modules extracted from it (args, deps, progress,
// telemetry, output, format, explain, batch, lexical, hybrid) must stay
// leaves of the entry: none may import `./cli-search.js` back, otherwise the
// split degrades into a circular module graph (madge counts these).

import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const SRC_DIR = path.resolve(__dirname);

const EXTRACTED = [
  'cli-search-args.ts',
  'cli-search-batch.ts',
  'cli-search-deps.ts',
  'cli-search-explain.ts',
  'cli-search-format.ts',
  'cli-search-hybrid.ts',
  'cli-search-lexical.ts',
  'cli-search-output.ts',
  'cli-search-progress.ts',
  'cli-search-telemetry.ts',
];

describe('cli-search split modules', () => {
  it.each(EXTRACTED)('%s does not import the cli-search entry', (file) => {
    const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
    expect(source).not.toMatch(/from\s*['"]\.\/cli-search\.js['"]/);
  });

  it('does not let extracted modules import each other in a cycle', () => {
    const edges = new Map<string, string[]>();
    for (const file of EXTRACTED) {
      const source = fs.readFileSync(path.join(SRC_DIR, file), 'utf8');
      const targets = [...source.matchAll(/from\s*['"]\.\/(cli-search-[a-z]+)\.js['"]/g)]
        .map((m) => `${m[1]}.ts`)
        .filter((t) => EXTRACTED.includes(t));
      edges.set(file, targets);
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
