import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

const RUN_TS_URL = pathToFileURL(path.join(process.cwd(), 'benchmarks', 'compare', 'run.ts')).href;

function runEsm(code: string, env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', code],
    { encoding: 'utf-8', env: { ...process.env, ...env } },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`subprocess exited ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return result.stdout.trim();
}

describe('benchmarks/compare/run spearmanOnOverlap and crossModelAgreement (#1601)', () => {
  it('computes Spearman rho over deduplicated overlap-restricted ranks in [-1, 1]', () => {
    const out = runEsm(`
      import { spearmanOnOverlap, pct } from ${JSON.stringify(RUN_TS_URL)};
      const swappedA = ['d0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8', 'd1'];
      const swappedB = ['d1', 'y1', 'y2', 'y3', 'y4', 'y5', 'y6', 'y7', 'y8', 'd0'];
      console.log(JSON.stringify({
        identicalRelOrder: spearmanOnOverlap(['d0', 'x', 'y', 'd1'], ['z', 'd0', 'd1']),
        swappedEndpoints: spearmanOnOverlap(swappedA, swappedB),
        duplicateInB: spearmanOnOverlap(['d0', 'd1'], ['d0', 'd0']),
        duplicateWithReorder: spearmanOnOverlap(['d0', 'x', 'd1', 'd0'], ['d1', 'd1', 'd0']),
        sortedMedian: pct([1.0, -1.0, 0.8].sort((x, y) => x - y), 50),
      }));
    `);
    expect(JSON.parse(out)).toEqual({
      identicalRelOrder: 1,
      swappedEndpoints: -1,
      duplicateInB: 0,
      duplicateWithReorder: -1,
      sortedMedian: 0.8,
    });
  });

  it('sorts spearmans before computing median spearman_p50 in crossModelAgreement', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-compare-cross-'));
    try {
      const workspaceA = path.join(tmp, 'A');
      const workspaceB = path.join(tmp, 'B');
      const kbRoot = path.join(tmp, 'kb');
      const buildRoot = path.join(tmp, 'build');
      const crossDir = path.join(buildRoot, 'benchmarks', 'compare');
      await fsp.mkdir(workspaceA, { recursive: true });
      await fsp.mkdir(workspaceB, { recursive: true });
      await fsp.mkdir(kbRoot, { recursive: true });
      await fsp.mkdir(crossDir, { recursive: true });

      // Stub cross-query.js returns per-query top-K lists whose overlap Spearmans
      // are [1.0, -1.0, 0.9] (unsorted median is -1.0; sorted median is 0.9).
      await fsp.writeFile(
        path.join(crossDir, 'cross-query.js'),
        `import * as fs from 'fs';
const outFile = process.env.BENCH_CROSS_OUT;
const isA = outFile.endsWith('cross-out-A.json');
const topKs = isA
  ? [
      [{ doc: 'a', score: 1 }, { doc: 'b', score: 0.9 }, { doc: 'c', score: 0.8 }, { doc: 'd', score: 0.7 }, { doc: 'e', score: 0.6 }],
      [{ doc: 'a', score: 1 }, { doc: 'b', score: 0.9 }],
      [{ doc: 'a', score: 1 }, { doc: 'b', score: 0.9 }, { doc: 'c', score: 0.8 }, { doc: 'd', score: 0.7 }, { doc: 'e', score: 0.6 }],
    ]
  : [
      [{ doc: 'a', score: 1 }, { doc: 'b', score: 0.9 }, { doc: 'c', score: 0.8 }, { doc: 'd', score: 0.7 }, { doc: 'e', score: 0.6 }],
      [{ doc: 'b', score: 1 }, { doc: 'a', score: 0.9 }],
      [{ doc: 'a', score: 1 }, { doc: 'b', score: 0.9 }, { doc: 'c', score: 0.8 }, { doc: 'e', score: 0.7 }, { doc: 'd', score: 0.6 }],
    ];
fs.writeFileSync(outFile, JSON.stringify({ topKs }));
`,
        'utf-8',
      );

      const res = runEsm(`
        import { crossModelAgreement } from ${JSON.stringify(RUN_TS_URL)};
        const result = await crossModelAgreement({
          workspaceA: ${JSON.stringify(workspaceA)},
          workspaceB: ${JSON.stringify(workspaceB)},
          kbRoot: ${JSON.stringify(kbRoot)},
          modelA: { id: 'ollama__a', provider: 'ollama', name: 'a' },
          modelB: { id: 'ollama__b', provider: 'ollama', name: 'b' },
          buildRoot: ${JSON.stringify(buildRoot)},
          queries: ['q1', 'q2', 'q3'],
          repoRoot: ${JSON.stringify(tmp)},
        });
        console.log(JSON.stringify(result));
      `);
      const agg = JSON.parse(res) as { spearman_p50: number };
      // Per-query rhos: 1.0, -1.0, 0.9 -> sorted [-1.0, 0.9, 1.0] -> median 0.9.
      expect(agg.spearman_p50).toBe(0.9);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
