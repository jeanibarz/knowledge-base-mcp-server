// Issue #1356 — pin the `kb doctor` module layout after splitting the former
// 3.3k-line cli-doctor.ts. The entry stays a thin command wrapper; the probes,
// report builder, and formatters live in `cli-doctor-*.ts` modules that only
// depend "downward" (probe/formatter modules never import the entry or the
// aggregate report builder), so the split cannot silently regress into a cycle.

import { describe, expect, it } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as path from 'path';

const SRC_DIR = path.resolve(__dirname);

const PROBE_AND_FORMAT_MODULES = [
  'cli-doctor-args',
  'cli-doctor-canary',
  'cli-doctor-endpoints',
  'cli-doctor-environment',
  'cli-doctor-format',
  'cli-doctor-format-helpers',
  'cli-doctor-index',
  'cli-doctor-index-update',
  'cli-doctor-llm',
  'cli-doctor-locks',
  'cli-doctor-provider',
  'cli-doctor-reindex-trigger',
  'cli-doctor-reranker',
  'cli-doctor-storage',
  'cli-doctor-symlinks',
];

async function readSource(name: string): Promise<string> {
  return fsp.readFile(path.join(SRC_DIR, `${name}.ts`), 'utf-8');
}

function localImports(source: string): string[] {
  return [...source.matchAll(/\bfrom\s*['"]\.\/([^'"]+?)(?:\.js)?['"]/g)].map((m) => m[1]);
}

describe('issue #1356 module boundary: kb doctor split', () => {
  it('cli-doctor.ts is a thin entry: it declares only runDoctor', async () => {
    const src = await readSource('cli-doctor');
    const declarations = [...src.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function|const|interface|class)\s+(\w+)/gm)].map(
      (m) => m[1],
    );
    expect(declarations).toEqual(['runDoctor']);
    expect(src.split('\n').length).toBeLessThan(200);
  });

  it.each(PROBE_AND_FORMAT_MODULES)('%s does not import the entry or the aggregate report builder', async (name) => {
    const imports = localImports(await readSource(name));
    expect(imports).not.toContain('cli-doctor');
    expect(imports).not.toContain('cli-doctor-report');
  });

  it('cli-doctor-report is the only module that imports probes from every area', async () => {
    const imports = localImports(await readSource('cli-doctor-report'));
    for (const probe of [
      'cli-doctor-canary',
      'cli-doctor-index',
      'cli-doctor-llm',
      'cli-doctor-provider',
      'cli-doctor-reranker',
      'cli-doctor-storage',
    ]) {
      expect(imports).toContain(probe);
    }
  });

  it('cli-doctor-types stays a leaf with no runtime imports of other doctor modules', async () => {
    const src = await readSource('cli-doctor-types');
    expect(src).not.toMatch(/^import\s+(?!type\b)[^;]*from\s*['"]\.\/cli-doctor/m);
    expect(localImports(src).filter((m) => m.startsWith('cli-doctor') && m !== 'cli-doctor-types')).toEqual([]);
  });

  it('cli-bug-report does not statically import the cli-doctor entry', async () => {
    const src = await readSource('cli-bug-report');
    expect(src).not.toMatch(/^import\s+(?!type\b)[^;]*from\s*['"]\.\/cli-doctor\.js['"]/m);
  });
});
