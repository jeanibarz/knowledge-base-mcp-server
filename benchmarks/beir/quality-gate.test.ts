import { describe, expect, it } from '@jest/globals';
import * as os from 'os';
import * as path from 'path';
import * as fsp from 'fs/promises';
import {
  DEFAULT_GATE_THRESHOLDS,
  DEFAULT_NANOBEIR_PROVIDER,
  evaluateGateComparison,
  NANOBEIR_BASELINE_DIR,
  NANOBEIR_FIXTURE_DIR,
  NANOBEIR_GATE_DATASETS,
  parseQualityGateArgs,
  renderGateMarkdown,
  runQualityGate,
  summarizeGateRows,
  toleranceFor,
  type GateRunReport,
  type QualityGateDependencies,
  type QualityGateThresholds,
} from './quality-gate.js';
import { baselineFileName } from './baseline.js';
import type { BeirBenchmarkRunResult } from './run.js';

// A fast, deterministic threshold set for the unit tests (fewer bootstrap
// resamples than the 10k production default; the seed keeps it reproducible).
const FAST: QualityGateThresholds = {
  ...DEFAULT_GATE_THRESHOLDS,
  resamples: 2000,
};

function report(overrides: {
  mode?: GateRunReport['mode'];
  provider?: string | null;
  ndcg: number[];
}): GateRunReport {
  const ndcg = overrides.ndcg;
  const mean = ndcg.reduce((sum, v) => sum + v, 0) / ndcg.length;
  return {
    dataset: { name: 'scifact', queries_evaluated: ndcg.length },
    mode: overrides.mode ?? 'lexical',
    embedding: overrides.provider === undefined || overrides.provider === null
      ? null
      : { provider: overrides.provider, model: 'fake-embeddings' },
    metrics: { ndcgAt10: Number(mean.toFixed(6)) },
    per_query: ndcg.map((v, i) => ({ queryId: `q${i}`, ndcgAt10: v })),
  };
}

// A reproducible, varied baseline vector — varied so the per-query t-test has
// real variance to work with (a constant vector is a degenerate edge case).
function baselineVector(n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(Number((0.5 + 0.4 * Math.sin(i * 1.3)).toFixed(4)));
  }
  return out;
}

describe('toleranceFor', () => {
  it('takes the larger of the absolute floor and the relative band', () => {
    // relative 2% of 0.1 = 0.002 < absolute floor 0.01 → floor wins.
    expect(toleranceFor(0.1, DEFAULT_GATE_THRESHOLDS)).toBeCloseTo(0.01, 6);
    // relative 2% of 0.8 = 0.016 > floor → relative wins.
    expect(toleranceFor(0.8, DEFAULT_GATE_THRESHOLDS)).toBeCloseTo(0.016, 6);
  });
});

describe('evaluateGateComparison', () => {
  it('FAILS a seeded, significant regression below tolerance', () => {
    const base = baselineVector(60);
    const baseline = report({ ndcg: base });
    // A consistent, large per-query drop: well below tolerance and statistically
    // significant (the paired CI excludes zero, t-test rejects).
    const current = report({ ndcg: base.map((v) => Math.max(0, v - 0.3)) });

    const row = evaluateGateComparison(baseline, current, FAST);

    expect(row.status).toBe('fail');
    expect(row.belowTolerance).toBe(true);
    expect(row.significant).toBe(true);
    expect(row.verdict).toBe('regression');
    expect(row.delta).toBeLessThan(0);
    expect(summarizeGateRows([row]).worstStatus).toBe('fail');
  });

  it('marks a below-tolerance dip under the noise floor as inconclusive, not failed', () => {
    const n = 60;
    const base = baselineVector(n);
    // Mixed-sign per-query deltas: the mean is slightly negative (a dip) but the
    // spread is wide, so the drop is not statistically significant. With a zero
    // tolerance it is below the band, yet the gate must be inconclusive, not FAIL.
    const current = report({
      ndcg: base.map((v, i) => clamp01(v + (i % 2 === 0 ? -0.4 : 0.36))),
    });
    const zeroTolerance: QualityGateThresholds = {
      ...FAST,
      relativeTolerance: 0.0001,
      absoluteTolerance: 0,
    };

    const row = evaluateGateComparison(report({ ndcg: base }), current, zeroTolerance);

    expect(row.belowTolerance).toBe(true);
    expect(row.significant).toBe(false);
    expect(row.status).toBe('inconclusive-below-noise-floor');
    expect(row.status).not.toBe('fail');
    expect(summarizeGateRows([row]).worstStatus).not.toBe('fail');
    expect(row.noiseFloorPassed).toBe(false);
  });

  it('PASSES a dip that stays within tolerance even if measurable', () => {
    const base = baselineVector(60);
    const baseline = report({ ndcg: base });
    // A tiny uniform drop (~0.005) — within the 0.01 absolute floor band.
    const current = report({ ndcg: base.map((v) => clamp01(v - 0.005)) });

    const row = evaluateGateComparison(baseline, current, FAST);

    expect(row.belowTolerance).toBe(false);
    expect(row.status).toBe('pass');
  });

  it('PASSES an improvement', () => {
    const base = baselineVector(60);
    const current = report({ ndcg: base.map((v) => clamp01(v + 0.1)) });
    const row = evaluateGateComparison(report({ ndcg: base }), current, FAST);
    expect(row.status).toBe('pass');
    expect(row.delta).toBeGreaterThan(0);
  });

  it('SKIPS when the baseline provider differs from the current run', () => {
    const base = baselineVector(20);
    const baseline = report({ mode: 'dense', provider: 'ollama', ndcg: base });
    const current = report({ mode: 'dense', provider: 'fake', ndcg: base.map((v) => v - 0.3) });
    const row = evaluateGateComparison(baseline, current, FAST);
    expect(row.status).toBe('skip');
    expect(row.note).toContain('like-for-like');
  });

  it('SKIPS when the two runs share no query ids', () => {
    const baseline = report({ ndcg: [0.5, 0.6] });
    const current: GateRunReport = {
      ...report({ ndcg: [0.4, 0.3] }),
      per_query: [{ queryId: 'x', ndcgAt10: 0.4 }, { queryId: 'y', ndcgAt10: 0.3 }],
    };
    const row = evaluateGateComparison(baseline, current, FAST);
    expect(row.status).toBe('skip');
    expect(row.note).toContain('pair');
  });
});

describe('summarizeGateRows + renderGateMarkdown', () => {
  it('renders a GitHub step-summary friendly table with the overall verdict', () => {
    const base = baselineVector(40);
    const failRow = evaluateGateComparison(
      report({ ndcg: base }),
      report({ ndcg: base.map((v) => Math.max(0, v - 0.3)) }),
      FAST,
    );
    const passRow = evaluateGateComparison(
      report({ mode: 'dense', provider: 'fake', ndcg: base }),
      report({ mode: 'dense', provider: 'fake', ndcg: base }),
      FAST,
    );
    const markdown = renderGateMarkdown({
      rows: [failRow, passRow],
      enforceFailures: true,
      thresholds: FAST,
      baselineLabel: 'benchmarks/results/beir/baseline',
    });
    expect(markdown).toContain('## Retrieval quality gate');
    expect(markdown).toContain('| Status | Dataset | Mode | Baseline | Current | Δ nDCG@10 | Tolerance | MDE | 2×SE | Significance | Verdict |');
    expect(markdown).toContain('Overall: FAIL');
    expect(markdown).toContain('Noise floor: MDE=2×bounded SE and delta must exceed 2×paired SE');
    expect(markdown).toContain('enforcing FAIL rows');
  });
});

describe('runQualityGate', () => {
  it('fails the gate when a fresh run regresses against the committed baseline', async () => {
    const baselineDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-gate-baseline-'));
    const base = baselineVector(50);
    const baseline = report({ ndcg: base });
    await fsp.writeFile(path.join(baselineDir, 'scifact-lexical.json'), JSON.stringify(baseline), 'utf-8');

    const deps: QualityGateDependencies = {
      readBaseline: async (filePath) => JSON.parse(await fsp.readFile(filePath, 'utf-8')) as GateRunReport,
      runBenchmark: async (): Promise<BeirBenchmarkRunResult> => ({
        jsonPath: '', trecPath: '', reportPath: '',
        report: report({ ndcg: base.map((v) => Math.max(0, v - 0.3)) }) as unknown as BeirBenchmarkRunResult['report'],
      }),
    };

    const result = await runQualityGate({
      datasets: ['scifact'],
      modes: ['lexical'],
      provider: 'fake',
      split: 'test',
      baselineDir,
      cacheDir: path.join(baselineDir, 'cache'),
      workspaceRoot: path.join(baselineDir, 'ws'),
      outputDir: path.join(baselineDir, 'out'),
      thresholds: FAST,
    }, deps);

    expect(result.worstStatus).toBe('fail');
    expect(result.rows[0].status).toBe('fail');

    await fsp.rm(baselineDir, { recursive: true, force: true });
  });

  it('skips (never fails) a cell with no committed baseline', async () => {
    const baselineDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-gate-nobaseline-'));
    let ran = false;
    const deps: QualityGateDependencies = {
      readBaseline: async () => null,
      runBenchmark: async (): Promise<BeirBenchmarkRunResult> => {
        ran = true;
        throw new Error('should not run when baseline is missing');
      },
    };
    const result = await runQualityGate({
      datasets: ['nfcorpus'],
      modes: ['lexical'],
      provider: 'fake',
      split: 'test',
      baselineDir,
      cacheDir: path.join(baselineDir, 'cache'),
      workspaceRoot: path.join(baselineDir, 'ws'),
      outputDir: path.join(baselineDir, 'out'),
      thresholds: FAST,
    }, deps);

    expect(ran).toBe(false);
    expect(result.worstStatus).toBe('skip');
    expect(result.rows[0].status).toBe('skip');
    expect(result.rows[0].note).toContain('no committed baseline');

    await fsp.rm(baselineDir, { recursive: true, force: true });
  });

  it('records a SKIP (not a failure) when a run throws — e.g. dataset unavailable', async () => {
    const baselineDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-gate-runfail-'));
    const baseline = report({ ndcg: baselineVector(20) });
    await fsp.writeFile(path.join(baselineDir, 'scifact-lexical.json'), JSON.stringify(baseline), 'utf-8');
    const deps: QualityGateDependencies = {
      readBaseline: async (filePath) => JSON.parse(await fsp.readFile(filePath, 'utf-8')) as GateRunReport,
      runBenchmark: async (): Promise<BeirBenchmarkRunResult> => {
        throw new Error('download failed: HTTP 503');
      },
    };
    const result = await runQualityGate({
      datasets: ['scifact'],
      modes: ['lexical'],
      provider: 'fake',
      split: 'test',
      baselineDir,
      cacheDir: path.join(baselineDir, 'cache'),
      workspaceRoot: path.join(baselineDir, 'ws'),
      outputDir: path.join(baselineDir, 'out'),
      thresholds: FAST,
    }, deps);
    expect(result.worstStatus).toBe('skip');
    expect(result.rows[0].note).toContain('run failed');
    await fsp.rm(baselineDir, { recursive: true, force: true });
  });
});

describe('parseQualityGateArgs', () => {
  it('defaults to the CI subset, lexical+dense, the fake provider, and is non-enforcing', () => {
    const options = parseQualityGateArgs([], {});
    expect(options.datasets).toEqual(['scifact', 'nfcorpus', 'fiqa']);
    expect(options.modes).toEqual(['lexical', 'dense']);
    expect(options.provider).toBe('fake');
    expect(options.enforceFailures).toBe(false);
  });

  it('parses thresholds and the enforcement flag (flag or env)', () => {
    const options = parseQualityGateArgs(
      ['--tolerance=0.03', '--abs-tolerance=0.005', '--alpha=0.01', '--modes=lexical'],
      { BENCH_QUALITY_GATE_FAIL: '1' },
    );
    expect(options.thresholds.relativeTolerance).toBeCloseTo(0.03, 6);
    expect(options.thresholds.absoluteTolerance).toBeCloseTo(0.005, 6);
    expect(options.thresholds.alpha).toBeCloseTo(0.01, 6);
    expect(options.thresholds.minimumDetectableEffectMultiplier).toBe(2);
    expect(options.thresholds.standardErrorMultiplier).toBe(2);
    expect(options.modes).toEqual(['lexical']);
    expect(options.enforceFailures).toBe(true);
  });

  it('parses explicit MDE and paired-SE multipliers', () => {
    const options = parseQualityGateArgs(['--mde-multiplier=3', '--se-multiplier=2.5'], {});
    expect(options.thresholds.minimumDetectableEffectMultiplier).toBe(3);
    expect(options.thresholds.standardErrorMultiplier).toBe(2.5);
  });

  it('defaults --strict-per-query to false and enables it when passed', () => {
    expect(parseQualityGateArgs([], {}).strictPerQuery).toBe(false);
    expect(parseQualityGateArgs(['--strict-per-query'], {}).strictPerQuery).toBe(true);
  });
});

describe('committed gate fixture baselines', () => {
  // These two files are the hermetic, network-free gate baselines (lexical BM25 +
  // dense via the deterministic `fake` provider) recorded on the vendored
  // fixture corpus. Reading them here proves they parse as GateRunReports and
  // wire through the real significance comparator — and that a self-comparison
  // passes while a tampered (regressed) copy fails.
  const baselineDir = path.join(process.cwd(), 'benchmarks', 'results', 'beir', 'baseline');

  it.each(['gate-fixture-lexical.json', 'gate-fixture-dense.json'])(
    '%s self-compares to PASS (no regression against itself)',
    async (file) => {
      const baseline = JSON.parse(await fsp.readFile(path.join(baselineDir, file), 'utf-8')) as GateRunReport;
      expect(baseline.per_query.length).toBeGreaterThanOrEqual(2);
      const row = evaluateGateComparison(baseline, baseline, FAST);
      expect(row.status).toBe('pass');
      expect(row.delta).toBe(0);
    },
  );

  it('FAILS when the fixture lexical baseline is regressed', async () => {
    const baseline = JSON.parse(
      await fsp.readFile(path.join(baselineDir, 'gate-fixture-lexical.json'), 'utf-8'),
    ) as GateRunReport;
    const regressed: GateRunReport = {
      ...baseline,
      metrics: { ndcgAt10: Number((baseline.metrics.ndcgAt10 - 0.5).toFixed(6)) },
      per_query: baseline.per_query.map((q) => ({ queryId: q.queryId, ndcgAt10: Math.max(0, q.ndcgAt10 - 0.5) })),
    };
    const row = evaluateGateComparison(baseline, regressed, FAST);
    expect(row.status).toBe('fail');
    expect(row.significant).toBe(true);
  });

  it.each(['gate-fixture-lexical.json', 'gate-fixture-dense.json'])(
    '%s: 1–3 lost queries stay inconclusive by default, fail under --strict-per-query, and are named',
    async (file) => {
      const baseline = JSON.parse(
        await fsp.readFile(path.join(baselineDir, file), 'utf-8'),
      ) as GateRunReport;

      for (const droppedCount of [1, 2, 3]) {
        const droppedIds = baseline.per_query.slice(0, droppedCount).map((q) => q.queryId);
        const perQuery = baseline.per_query.map((q, index) => (
          index < droppedCount ? { ...q, ndcgAt10: 0, recallAt10: 0 } : q
        ));
        const mean = perQuery.reduce((sum, q) => sum + q.ndcgAt10, 0) / perQuery.length;
        const current: GateRunReport = {
          ...baseline,
          metrics: { ndcgAt10: Number(mean.toFixed(6)) },
          per_query: perQuery,
        };

        const defaultRow = evaluateGateComparison(baseline, current, FAST);
        expect(defaultRow.status).toBe('inconclusive-below-noise-floor');
        expect(defaultRow.significant).toBe(false);
        expect(defaultRow.regressedQueries?.map((r) => r.queryId)).toEqual(droppedIds);

        const defaultMd = renderGateMarkdown({
          rows: [defaultRow],
          enforceFailures: true,
          thresholds: FAST,
        });
        expect(defaultMd).toContain(`### Regressed queries — \`${baseline.dataset.name}\` / \`${baseline.mode}\` (${droppedCount})`);
        for (const id of droppedIds) {
          expect(defaultMd).toContain(`\`${id}\`: recall@10 1.0000 → 0.0000, nDCG@10 1.0000 → 0.0000 (recall-drop)`);
        }

        const strictRow = evaluateGateComparison(baseline, current, FAST, { strictPerQuery: true });
        expect(strictRow.status).toBe('fail');
        expect(strictRow.significant).toBe(false);
        expect(strictRow.verdict).toBe('inconclusive-below-noise-floor');
        expect(strictRow.strictPerQuery).toBe(true);
        expect(strictRow.regressedQueries?.map((r) => r.queryId)).toEqual(droppedIds);
        expect(strictRow.regressedQueries?.every((r) => r.reason === 'recall-drop')).toBe(true);
        expect(strictRow.note).toContain('strict per-query mode');
        expect(summarizeGateRows([strictRow]).worstStatus).toBe('fail');

        const strictMd = renderGateMarkdown({
          rows: [strictRow],
          enforceFailures: true,
          thresholds: FAST,
          strictPerQuery: true,
        });
        expect(strictMd).toContain('Overall: FAIL');
        expect(strictMd).toContain('Strict per-query: enabled');
        expect(strictMd).toContain('(strict per-query)');
        expect(strictMd).toContain('With `--strict-per-query`');
      }
    },
  );

  it('strictPerQuery catches rank drops within top 10, missing queries, and disjoint query sets', async () => {
    const baseline = JSON.parse(
      await fsp.readFile(path.join(baselineDir, 'gate-fixture-lexical.json'), 'utf-8'),
    ) as GateRunReport;

    // Rank drop within top 10: recall@10 stays 1, nDCG@10 drops 1 → 0.6309.
    const rankDropped: GateRunReport = {
      ...baseline,
      metrics: { ndcgAt10: 0.96309 },
      per_query: baseline.per_query.map((q) => (
        q.queryId === 'q4' ? { ...q, ndcgAt10: 0.6309, recallAt10: 1 } : q
      )),
    };
    const rankRow = evaluateGateComparison(baseline, rankDropped, FAST, { strictPerQuery: true });
    expect(rankRow.status).toBe('fail');
    expect(rankRow.regressedQueries).toEqual([{
      queryId: 'q4',
      baselineNdcg: 1,
      currentNdcg: 0.6309,
      baselineRecallAt10: 1,
      currentRecallAt10: 1,
      reason: 'ndcg-drop',
    }]);

    // Missing query from current run.
    const missingQuery: GateRunReport = {
      ...baseline,
      metrics: { ndcgAt10: 1 },
      per_query: baseline.per_query.filter((q) => q.queryId !== 'q7'),
    };
    const missingRow = evaluateGateComparison(baseline, missingQuery, FAST, { strictPerQuery: true });
    expect(missingRow.status).toBe('fail');
    expect(missingRow.belowTolerance).toBe(false);
    expect(missingRow.regressedQueries?.[0]).toMatchObject({ queryId: 'q7', reason: 'missing' });
    const missingMd = renderGateMarkdown({ rows: [missingRow], enforceFailures: true, thresholds: FAST });
    expect(missingMd).toContain('`q7`: missing from current run (baseline recall@10 1.0000, nDCG@10 1.0000)');

    // Disjoint query IDs fail instead of skipping in strict mode.
    const disjoint: GateRunReport = {
      ...baseline,
      per_query: baseline.per_query.map((q, i) => ({ ...q, queryId: `other-${i}` })),
    };
    const disjointRow = evaluateGateComparison(baseline, disjoint, FAST, { strictPerQuery: true });
    expect(disjointRow.status).toBe('fail');
    expect(disjointRow.regressedQueries?.length).toBe(baseline.per_query.length);

    // Floating-point jitter below epsilon does not trigger a false failure.
    const jittered: GateRunReport = {
      ...baseline,
      per_query: baseline.per_query.map((q) => ({ ...q, ndcgAt10: 1 - 1e-12, recallAt10: 1 - 1e-12 })),
    };
    expect(evaluateGateComparison(baseline, jittered, FAST, { strictPerQuery: true }).status).toBe('pass');

    // Provider mismatch still skips even in strict mode.
    const mismatched: GateRunReport = {
      ...baseline,
      embedding: { provider: 'fake', model: 'fake-embeddings' },
    };
    expect(evaluateGateComparison(baseline, mismatched, FAST, { strictPerQuery: true }).status).toBe('skip');
  });

  it('strictPerQuery handles reports without recallAt10 and propagates through runQualityGate', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-gate-strict-'));
    const base = report({ ndcg: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] });
    await fsp.writeFile(path.join(tmp, 'gate-fixture-lexical.json'), JSON.stringify({
      ...base,
      dataset: { name: 'gate-fixture', queries_evaluated: 10 },
    }), 'utf-8');

    const current = {
      ...base,
      dataset: { name: 'gate-fixture', queries_evaluated: 10 },
      metrics: { ndcgAt10: 0.9 },
      per_query: base.per_query.map((q, i) => (i === 3 ? { queryId: q.queryId, ndcgAt10: 0 } : q)),
    };
    const deps: QualityGateDependencies = {
      readBaseline: async (filePath) => JSON.parse(await fsp.readFile(filePath, 'utf-8')) as GateRunReport,
      runBenchmark: async (): Promise<BeirBenchmarkRunResult> => ({
        jsonPath: '', trecPath: '', reportPath: '',
        report: current as unknown as BeirBenchmarkRunResult['report'],
      }),
    };

    const result = await runQualityGate({
      datasets: ['gate-fixture'],
      modes: ['lexical'],
      provider: 'fake',
      split: 'test',
      baselineDir: tmp,
      cacheDir: path.join(tmp, 'cache'),
      workspaceRoot: path.join(tmp, 'ws'),
      outputDir: path.join(tmp, 'out'),
      strictPerQuery: true,
      thresholds: FAST,
    }, deps);
    expect(result.worstStatus).toBe('fail');
    expect(result.rows[0].regressedQueries).toEqual([{
      queryId: 'q3',
      baselineNdcg: 1,
      currentNdcg: 0,
      baselineRecallAt10: undefined,
      currentRecallAt10: undefined,
      reason: 'ndcg-drop',
    }]);
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('caps rendered regressed queries at 20 and omits them on PASS rows', () => {
    const base = baselineVector(30);
    const passRow = evaluateGateComparison(
      report({ ndcg: base }),
      report({ ndcg: base.map((v, i) => (i === 0 ? Math.max(0, v - 0.01) : v)) }),
      FAST,
    );
    expect(passRow.status).toBe('pass');
    const passMd = renderGateMarkdown({ rows: [passRow], enforceFailures: true, thresholds: FAST });
    expect(passMd).not.toContain('### Regressed queries');

    const failRow = evaluateGateComparison(
      report({ ndcg: base }),
      report({ ndcg: base.map((v) => Math.max(0, v - 0.3)) }),
      FAST,
    );
    expect(failRow.status).toBe('fail');
    expect(failRow.regressedQueries?.length).toBe(30);
    const failMd = renderGateMarkdown({ rows: [failRow], enforceFailures: true, thresholds: FAST });
    expect(failMd).toContain('### Regressed queries — `scifact` / `lexical` (30)');
    expect(failMd).toContain('… and 10 more');
  });
});

describe('NanoBEIR real-geometry dense gate (issue #1051)', () => {
  // The hermetic `fake` fixture has no semantic geometry, so it cannot catch a
  // real dense regression. These committed baselines are recorded with a REAL
  // embedding provider over the vendored, capped NanoBEIR fixtures — the semantic
  // check the gate adds. Reading them here proves they parse as GateRunReports,
  // carry real-geometry provenance, and wire through the real significance
  // comparator (self-compare PASS; a regressed copy FAILS).
  const baselineDir = path.join(process.cwd(), NANOBEIR_BASELINE_DIR);

  it('exposes a non-empty dataset set and offline-vendored fixture layout', () => {
    expect(NANOBEIR_GATE_DATASETS.length).toBeGreaterThan(0);
    // The fixtures are vendored under benchmarks/beir/fixtures, the baselines
    // beside the other BEIR results — so the gate needs no network for data.
    expect(NANOBEIR_FIXTURE_DIR).toContain(path.join('fixtures', 'nanobeir'));
    expect(NANOBEIR_BASELINE_DIR).toContain(path.join('results', 'beir'));
    // The default gate provider is a REAL embedding provider, never the
    // semantics-free `fake` provider (that is the separate plumbing fixture).
    expect(DEFAULT_NANOBEIR_PROVIDER).not.toBe('fake');
  });

  it.each(NANOBEIR_GATE_DATASETS.map((dataset) => [dataset]))(
    '%s has a committed dense baseline recorded with real geometry',
    async (dataset) => {
      const file = baselineFileName(dataset, 'dense');
      const baseline = JSON.parse(
        await fsp.readFile(path.join(baselineDir, file), 'utf-8'),
      ) as GateRunReport;

      expect(baseline.mode).toBe('dense');
      // The baseline must actually be the one for THIS dataset — guards against a
      // mislabeled or copy-pasted baseline file (e.g. scifact's numbers committed
      // under the fiqa filename).
      expect(baseline.dataset.name).toBe(dataset);
      // Real geometry: a concrete embedding provider, NOT lexical (null) and NOT
      // the semantics-free `fake` provider.
      expect(baseline.embedding).not.toBeNull();
      expect(baseline.embedding?.provider).not.toBe('fake');
      expect(baseline.embedding?.provider.length).toBeGreaterThan(0);
      // Enough per-query points for the paired significance machinery to be
      // meaningful (NanoBEIR ships ~50 queries/dataset).
      expect(baseline.per_query.length).toBeGreaterThanOrEqual(40);
      // Internal consistency: the headline nDCG@10 is the mean of the per-query
      // scores the gate pairs on. A file whose summary metric and per-query rows
      // disagree is corrupt and must not be trusted as a baseline.
      const perQueryMean =
        baseline.per_query.reduce((sum, q) => sum + q.ndcgAt10, 0) / baseline.per_query.length;
      expect(perQueryMean).toBeCloseTo(baseline.metrics.ndcgAt10, 4);
      // A real retrieval score strictly inside (0, 1): neither a degenerate 0 nor
      // a saturated 1 the capped distractors would make the gate insensitive to.
      expect(baseline.metrics.ndcgAt10).toBeGreaterThan(0.05);
      expect(baseline.metrics.ndcgAt10).toBeLessThan(1);
    },
  );

  it.each(NANOBEIR_GATE_DATASETS.map((dataset) => [dataset]))(
    '%s dense baseline self-compares to PASS',
    async (dataset) => {
      const baseline = JSON.parse(
        await fsp.readFile(path.join(baselineDir, baselineFileName(dataset, 'dense')), 'utf-8'),
      ) as GateRunReport;
      const row = evaluateGateComparison(baseline, baseline, FAST);
      expect(row.status).toBe('pass');
      expect(row.delta).toBe(0);
    },
  );

  it.each(NANOBEIR_GATE_DATASETS.map((dataset) => [dataset]))(
    '%s dense gate FAILS a significant, tolerance-clearing regression',
    async (dataset) => {
      const baseline = JSON.parse(
        await fsp.readFile(path.join(baselineDir, baselineFileName(dataset, 'dense')), 'utf-8'),
      ) as GateRunReport;
      // A consistent large per-query drop: below tolerance AND significant.
      const regressed: GateRunReport = {
        ...baseline,
        metrics: { ndcgAt10: Number(Math.max(0, baseline.metrics.ndcgAt10 - 0.3).toFixed(6)) },
        per_query: baseline.per_query.map((q) => ({
          queryId: q.queryId,
          ndcgAt10: Math.max(0, q.ndcgAt10 - 0.3),
        })),
      };
      const row = evaluateGateComparison(baseline, regressed, FAST);
      expect(row.status).toBe('fail');
      expect(row.significant).toBe(true);
      expect(row.verdict).toBe('regression');
    },
  );

  it('SKIPS (never fails) a NanoBEIR dense cell when no real provider is reachable', async () => {
    // On a runner without the embedding provider (e.g. hosted CI with no Ollama),
    // the fresh dense run throws; the gate records SKIP, not a false failure.
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-gate-nano-'));
    const dataset = NANOBEIR_GATE_DATASETS[0];
    const baseline = JSON.parse(
      await fsp.readFile(path.join(baselineDir, baselineFileName(dataset, 'dense')), 'utf-8'),
    ) as GateRunReport;
    await fsp.writeFile(path.join(tmp, baselineFileName(dataset, 'dense')), JSON.stringify(baseline), 'utf-8');
    const deps: QualityGateDependencies = {
      readBaseline: async (filePath) => JSON.parse(await fsp.readFile(filePath, 'utf-8')) as GateRunReport,
      runBenchmark: async (): Promise<BeirBenchmarkRunResult> => {
        throw new Error('embedding provider "ollama" unreachable (ECONNREFUSED)');
      },
    };
    const result = await runQualityGate({
      datasets: [dataset],
      modes: ['dense'],
      provider: DEFAULT_NANOBEIR_PROVIDER,
      split: 'test',
      baselineDir: tmp,
      cacheDir: path.join(tmp, 'cache'),
      workspaceRoot: path.join(tmp, 'ws'),
      outputDir: path.join(tmp, 'out'),
      thresholds: FAST,
    }, deps);
    expect(result.worstStatus).toBe('skip');
    expect(result.rows[0].status).toBe('skip');
    expect(result.rows[0].note).toContain('run failed');
    await fsp.rm(tmp, { recursive: true, force: true });
  });
});

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number(value.toFixed(4))));
}
