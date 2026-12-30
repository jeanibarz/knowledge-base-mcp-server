import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as path from 'path';
import { pathToFileURL } from 'url';

const RENDER_TS_URL = pathToFileURL(path.join(process.cwd(), 'benchmarks', 'compare', 'render.ts')).href;

describe('renderReport substitution safety (#1602)', () => {
  it('does not expand $-patterns or re-substitute injected placeholders', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
        import { renderReport } from ${JSON.stringify(RENDER_TS_URL)};
        const report = {
          node_version: 'v22.0.0',
          os: 'linux',
          arch: 'x64',
          git_sha: 'abc123',
          provider: 'ollama',
          scenarios: {
            cold_index: { ms: 100, chunks: 10 },
            warm_query: { p50_ms: 1, p95_ms: 2, p99_ms: 3 },
            retrieval_quality: { default_recall_at_10: 0.8 },
          },
        };
        const html = await renderReport({
          reportA: report,
          reportB: report,
          modelA: { id: "a $' {{SUMMARY_ROWS}}", name: 'a' },
          modelB: { id: 'b$$c', name: 'b' },
          fixture: { profile: 'small', chunks: 10 },
          crossModel: {
            jaccard_p50: 0.5,
            jaccard_p95: 0.5,
            spearman_p50: 0.5,
            overlap_doc_count: 1,
            per_query: [
              { query: "price $' test", jaccard: 0.5, topK_a: [], topK_b: [] },
            ],
          },
          cost: { model_a_usd: 0, model_b_usd: 0, source: 'rule-of-thumb', last_verified: '2026-01-01' },
          generatedAt: '2026-01-01T00:00:00.000Z',
        });
        console.log(html);
        `,
      ],
      { encoding: 'utf-8' },
    );
    if (result.error) throw result.error;
    expect(result.status).toBe(0);
    const html = result.stdout;
    const titleMatch = html.match(/<title>([^<]*)<\/title>/);
    expect(titleMatch).not.toBeNull();
    const title = titleMatch![1];
    expect(title).not.toContain('{{TITLE}}');
    expect(title).not.toContain('<tr>');
    expect(title).toContain('{{SUMMARY_ROWS}}');
    expect(html).toContain('b$$c');
    expect(html).not.toContain('b$c');
    expect(html).toContain('<summary>j=0.50 • price $&#39; test</summary>');
    expect(html).not.toContain('{{QUERY_DETAILS}}');
  });
});
