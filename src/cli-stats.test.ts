import { describe, expect, it, jest } from '@jest/globals';
import {
  formatDenseCoverageSection,
  formatDenseSearchLatencySection,
  formatContextualSection,
  formatFilesystemSection,
  formatStatsMarkdown,
  formatRemoteTransportSection,
  runStats,
  type RunStatsDeps,
} from './cli-stats.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import type { KbStatsContextualPrefaceBlock, KbStatsPayload } from './kb-stats.js';
import { KBError } from './errors.js';

function payload(): KbStatsPayload {
  return {
    knowledge_bases: {
      beta: {
        file_count: 1,
        chunk_count: 3,
        total_bytes_indexed: 100,
        last_updated_at: null,
      },
      alpha: {
        file_count: 2,
        chunk_count: 4,
        total_bytes_indexed: 16,
        last_updated_at: '2026-05-09T18:42:18.460Z',
      },
    },
    quarantined: {
      beta: 0,
      alpha: 0,
    },
    filesystem: {
      enumeration_failures: { failure_count: 0, failures: [] },
    },
    embedding: {
      provider: 'ollama',
      model: 'nomic-embed-text:latest',
      dim: 768,
      index_type: 'flat',
      index_factory: 'Flat',
    },
    index_path: '/tmp/kb-index',
    last_index_update: {
      status: 'never_run',
      scope: null,
      model_id: 'ollama__nomic-embed-text-latest',
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 0,
      files_changed: 0,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 0,
      chunks_added: 0,
      index_mutated: false,
      saved: false,
      sidecars_written: false,
      warning_count: 0,
      warnings: [],
      failure_count: 0,
      failures: [],
    },
    server: {
      version: 'test-version',
      uptime_ms: 12,
    },
    // Issue #210 — required since the KbStatsPayload now carries
    // per-model provider call telemetry. Empty `{}` matches a fresh
    // process where the active provider has not been called yet.
    provider_calls: {},
    search_latency: {
      requests: {},
      stages: {},
      degraded: {},
    },
    query_cache: {
      hits: 0,
      misses: 0,
      hit_ratio: 0,
      l1_hits: 0,
      disk_hits: 0,
      bypasses: 0,
      writes: 0,
      corruptions: 0,
      l1_size: 0,
      disk_size_bytes: 0,
    },
    answer_cache: {
      hits: 2,
      misses: 3,
      writes: 3,
      corruptions: 0,
      disk_size_bytes: 128,
      outcomes: { hit: 2, miss: 3, not_applicable: 0 },
    },
    relevance_gate: {
      gated_queries: 0,
      verdict_injected: 0,
      verdict_no_relevant_context: 0,
      verdict_empty_index: 0,
      low_confidence_rate: 0,
      drop_rate_A1: 0,
      drop_rate_A2: 0,
      drop_rate_B: 0,
      judge_degrade_rate: 0,
      judge_degraded_total: 0,
      judge_window: {
        size: 0,
        degraded: 0,
        rate: 0,
        warn_threshold: 0.1,
      },
    },
    write_locks: {
      wait: {},
      hold: {},
    },
  };
}

function contextualBlock(
  over: Partial<KbStatsContextualPrefaceBlock> = {},
): KbStatsContextualPrefaceBlock {
  return {
    enabled: true,
    reindex_state: 'completed',
    last_completed_at: '2026-05-18T00:00:00.000Z',
    covered_chunks: 4,
    null_preface_chunks: 0,
    coverage_pct: 100,
    indexed_covered_chunks: 4,
    indexed_coverage_pct: 100,
    cache_bytes: 1024,
    model: 'mock-llm',
    generator: 'contextual-preface.v1',
    failures: { retry_pending: 0, by_error_code: {} },
    ...over,
  };
}

function makeDeps(opts: {
  payload?: KbStatsPayload;
  computeError?: Error;
} = {}): {
  deps: RunStatsDeps;
  stdout: string[];
  stderr: string[];
  manager: FaissIndexManager & { updateIndex: jest.Mock };
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const manager = {
    updateIndex: jest.fn(),
  } as unknown as FaissIndexManager & { updateIndex: jest.Mock };

  const deps: RunStatsDeps = {
    bootstrapLayout: jest.fn(async () => {}),
    resolveActiveModel: jest.fn(async () => 'ollama__nomic-embed-text-latest'),
    loadManagerForModel: jest.fn(async () => manager),
    loadWithJsonRetry: jest.fn(async () => {}),
    computeKbStats: jest.fn(async () => {
      if (opts.computeError !== undefined) throw opts.computeError;
      return opts.payload ?? payload();
    }),
    readBuildInfo: jest.fn(() => ({ version: '1.2.3', commit: 'abc123def456' })),
    stdout: (text) => { stdout.push(text); },
    stderr: (text) => { stderr.push(text); },
  };
  return { deps, stdout, stderr, manager };
}

describe('kb stats CLI', () => {
  it('prints the computeKbStats payload unchanged as JSON', async () => {
    const { deps, stdout, stderr, manager } = makeDeps();

    const code = await runStats(['--format=json'], deps);

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(JSON.parse(stdout.join(''))).toEqual(payload());
    expect(deps.bootstrapLayout).toHaveBeenCalledTimes(1);
    expect(deps.resolveActiveModel).toHaveBeenCalledTimes(1);
    expect(deps.loadManagerForModel).toHaveBeenCalledWith('ollama__nomic-embed-text-latest');
    expect(deps.loadWithJsonRetry).toHaveBeenCalledWith(manager);
    expect(deps.computeKbStats).toHaveBeenCalledWith(manager, expect.objectContaining({
      serverVersion: '1.2.3',
      serverCommit: 'abc123def456',
    }));
    expect(manager.updateIndex).not.toHaveBeenCalled();
  });

  it('prints one CSV row per knowledge base with a stable header', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await runStats(['--format=csv'], deps);

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toBe([
      'knowledge_base,file_count,chunk_count,total_bytes_indexed,last_updated_at,quarantined',
      'alpha,2,4,16,2026-05-09T18:42:18.460Z,0',
      'beta,1,3,100,,0',
      '',
    ].join('\n'));
  });

  it('prints stats rows as NDJSON without the JSON envelope', async () => {
    const { deps, stdout } = makeDeps();

    const code = await runStats(['--format=ndjson'], deps);

    expect(code).toBe(0);
    expect(stdout.join('').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      {
        knowledge_base: 'alpha',
        file_count: 2,
        chunk_count: 4,
        total_bytes_indexed: 16,
        last_updated_at: '2026-05-09T18:42:18.460Z',
        quarantined: 0,
      },
      {
        knowledge_base: 'beta',
        file_count: 1,
        chunk_count: 3,
        total_bytes_indexed: 100,
        last_updated_at: null,
        quarantined: 0,
      },
    ]);
  });

  it('renders a daemonless OpenMetrics exposition from a one-shot run', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await runStats(['--format=openmetrics'], deps);

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    // Well-formed OpenMetrics: HELP/TYPE lines present and the exposition
    // terminates with the mandatory EOF marker followed by a trailing newline.
    expect(out).toContain('# HELP kb_knowledge_base_files Number of ingestable source files by knowledge base.');
    expect(out).toContain('# TYPE kb_knowledge_base_files gauge');
    expect(out).toContain('kb_knowledge_base_files{kb="alpha"} 2');
    expect(out).toContain('kb_knowledge_base_files{kb="beta"} 1');
    expect(out).toContain('kb_knowledge_base_chunks{kb="alpha"} 4');
    expect(out).toContain('kb_index_last_update_timestamp_seconds 0');
    expect(out).toContain('kb_index_update_status{status="never_run"} 1');
    expect(out).toContain('kb_index_update_failures 0');
    expect(out).toContain('kb_index_update_duration_seconds 0');
    expect(out.endsWith('# EOF\n')).toBe(true);
    // Local index state must still be loaded (no daemon short-circuit here).
    expect(deps.computeKbStats).toHaveBeenCalledTimes(1);
  });

  it('omits daemon-instance-only families from the one-shot OpenMetrics dump', async () => {
    const { deps, stdout } = makeDeps();

    const code = await runStats(['--format=openmetrics'], deps);

    expect(code).toBe(0);
    const out = stdout.join('');
    // Admission-control and circuit-breaker gauges only exist inside a running
    // `kb serve`; a daemonless dump must not fabricate them (issue #748).
    expect(out).not.toContain('kb_daemon_inflight');
    expect(out).not.toContain('kb_daemon_rejected');
  });

  it('sends failures to stderr (not stdout) for --format=openmetrics', async () => {
    const { deps, stdout, stderr } = makeDeps({
      computeError: new KBError('KB_NOT_FOUND', 'Knowledge base "missing" not found.'),
    });

    const code = await runStats(['--format=openmetrics'], deps);

    expect(code).not.toBe(0);
    expect(stdout.join('')).toBe('');
    expect(stderr.join('')).toContain('kb stats:');
  });

  it('passes --kb through as knowledgeBaseName without mutating the payload shape', async () => {
    const scoped = payload();
    scoped.knowledge_bases = { alpha: scoped.knowledge_bases.alpha };
    const { deps, stdout } = makeDeps({ payload: scoped });

    const code = await runStats(['--kb=alpha', '--format=json'], deps);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual(scoped);
    expect(deps.computeKbStats).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        knowledgeBaseName: 'alpha',
        serverVersion: '1.2.3',
      }),
    );
  });

  it('uses a reachable daemon stats payload before loading local index state', async () => {
    const daemonPayload = payload();
    daemonPayload.dense_search_latency = {
      mode: 'dense',
      stage: 'faiss_search',
      status: 'success',
      active_index: { type: 'flat', factory: 'Flat' },
      sample_count: 3,
      p50_ms: 20,
      p95_ms: 45,
      threshold_ms: 50,
      since_started_at: '2026-06-12T10:00:00.000Z',
      advisory: null,
    };
    const { deps, stdout } = makeDeps();
    deps.tryReadDaemonStatsPayload = jest.fn(async () => daemonPayload);

    const code = await runStats(['--format=json'], deps);

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual(daemonPayload);
    expect(deps.bootstrapLayout).not.toHaveBeenCalled();
    expect(deps.computeKbStats).not.toHaveBeenCalled();
  });

  it('can disable daemon stats lookup for the resident daemon handler', async () => {
    const { deps, stdout } = makeDeps();
    deps.tryReadDaemonStatsPayload = jest.fn(async () => {
      throw new Error('daemon lookup should be skipped');
    });

    const code = await runStats(['--format=json'], deps, { preferDaemon: false });

    expect(code).toBe(0);
    expect(JSON.parse(stdout.join(''))).toEqual(payload());
    expect(deps.tryReadDaemonStatsPayload).not.toHaveBeenCalled();
    expect(deps.computeKbStats).toHaveBeenCalledTimes(1);
  });

  it('formats markdown as a compact table plus index metadata', async () => {
    const { deps, stdout } = makeDeps();

    const code = await runStats([], deps);

    expect(code).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('# KB Stats');
    expect(out).toContain([
      '| Knowledge base | Files | Chunks | Bytes | Last indexed             |',
      '| -------------- | ----: | -----: | ----: | ------------------------ |',
      '| alpha          |     2 |      4 |    16 | 2026-05-09T18:42:18.460Z |',
      '| beta           |     1 |      3 |   100 | never                    |',
    ].join('\n'));
    expect(out).toContain('- Provider: ollama');
    expect(out).toContain('- Model: nomic-embed-text:latest');
    expect(out).toContain('- Index type: flat');
    expect(out).toContain('- Index factory: Flat');
    expect(out).toContain('- Index path: `/tmp/kb-index`');
    expect(out).toContain('## Relevance Gate');
    expect(out).toContain('- Gated queries: 0');
  });

  it('shows bounded LLM call counters and token totals in markdown stats', () => {
    const p = payload();
    p.llm_calls = {
      ask: {
        count: 2,
        errors: 1,
        prompt_tokens: 20,
        completion_tokens: 7,
        attempts: 3,
        retries: 1,
        cache_outcomes: { hit: 1, miss: 2, not_applicable: 0 },
        answer_impact: { used: 1, not_used: 1, unknown: 0 },
        attribution: [{
          provider: 'openrouter',
          model: 'deepseek',
          count: 2,
          errors: 1,
          attempts: 3,
          retries: 1,
          prompt_tokens: 20,
          completion_tokens: 7,
          latency_ms: {
            buckets: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
            count: 1,
            sum_ms: 5,
            since_started_at: '2026-06-12T10:00:00.000Z',
          },
        }],
        latency_ms: {
          buckets: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          count: 1,
          sum_ms: 5,
          since_started_at: '2026-06-12T10:00:00.000Z',
        },
      },
    };

    expect(formatStatsMarkdown(p)).toContain(
      'ask: calls=2, errors=1, p50=2 ms, p95=2.9 ms, prompt_tokens=20, completion_tokens=7',
    );
    expect(formatStatsMarkdown(p)).toContain('attempts=3, retries=1, cache_outcomes=hit=1,miss=2,not_applicable=0');
    expect(formatStatsMarkdown(p)).toContain('answer_impact=not_used=1,unknown=0,used=1, attribution=openrouter/deepseek:2/3/1');
    expect(formatStatsMarkdown(p)).toContain('- answer_cache: hits=2, misses=3, writes=3');
  });

  it('renders dense faiss_search latency and a suggest-only ANN hint when p95 is high', () => {
    const p = payload();
    p.dense_search_latency = {
      mode: 'dense',
      stage: 'faiss_search',
      status: 'success',
      active_index: { type: 'flat', factory: 'Flat' },
      sample_count: 12,
      p50_ms: 18.2,
      p95_ms: 76.5,
      threshold_ms: 50,
      since_started_at: '2026-06-12T10:00:00.000Z',
      advisory: {
        code: 'FLAT_SCAN_P95_ABOVE_THRESHOLD',
        message: 'Dense flat-search p95 is 76.5ms, above the 50ms advisory threshold. Approximate/ANN indexing is not auto-enabled and is not currently a supported switch; issue #596 is blocked until a viable tunable backend lands.',
        docs: [
          'docs/operations/index-quantization.md#hnsw--ann-status',
          'docs/architecture/adr/0011-hnsw-binding-evaluation.md',
          'https://github.com/jeanibarz/knowledge-base-mcp-server/issues/596',
        ],
      },
    };

    const lines = formatDenseSearchLatencySection(p);

    expect(lines.join('\n')).toContain('## Dense Search Latency');
    expect(lines.join('\n')).toContain('p50=18.2 ms, p95=76.5 ms, threshold=50 ms');
    expect(lines.join('\n')).toContain('Hint: Dense flat-search p95 is 76.5ms');
    expect(lines.join('\n')).toContain('issue #596 is blocked');
  });

  it('omits the dense search latency section when no search timing has been observed', () => {
    expect(formatDenseSearchLatencySection(payload())).toEqual([]);
  });

  it('diagnoses shelves with files but zero dense chunks in markdown stats', async () => {
    const scoped = payload();
    scoped.knowledge_bases.beta.chunk_count = 0;
    scoped.last_index_update = {
      ...scoped.last_index_update,
      status: 'success',
      scope: 'alpha',
      chunks_added: 4,
      finished_at: '2026-05-21T09:00:00.000Z',
    };
    const { deps, stdout } = makeDeps({ payload: scoped });

    const code = await runStats([], deps);

    expect(code).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('## Dense Coverage');
    expect(out).toContain('Knowledge bases with files but 0 dense chunks: `beta` (1 file).');
    expect(out).toContain('Last index update: status=success, scope=kb:alpha, chunks_added=4');
    expect(out).toContain('latest refresh was scoped outside these knowledge bases');
    expect(out).toContain('likely index-scope state rather than missing source files');
    expect(out).toContain('kb search "known phrase" --kb=<name> --refresh');
  });

  it('uses the generic dense coverage interpretation when the latest refresh was not scoped elsewhere', () => {
    const scoped = payload();
    scoped.knowledge_bases.beta.chunk_count = 0;
    scoped.last_index_update = {
      ...scoped.last_index_update,
      status: 'success',
      scope: 'global',
      chunks_added: 4,
      finished_at: '2026-05-21T09:00:00.000Z',
    };

    const lines = formatDenseCoverageSection(scoped);

    expect(lines.join('\n')).toContain(
      'source files exist on disk, but the active dense index has no chunks for these knowledge bases',
    );
    expect(lines.join('\n')).not.toContain('latest refresh was scoped outside');
  });

  it('omits the dense coverage section when every file-backed shelf has chunks', () => {
    expect(formatDenseCoverageSection(payload())).toEqual([]);
  });

  it('renders a Remote Transport section when HTTP/SSE counters are present (#430)', async () => {
    const withTransport = payload();
    withTransport.remote_transport = {
      transport: 'http',
      sessions_opened: 3,
      sessions_closed: 1,
      current_sessions: 2,
      in_flight_requests: 4,
      requests_total: 12,
      response_status_buckets: {
        '1xx': 0,
        '2xx': 8,
        '3xx': 0,
        '4xx': 3,
        '5xx': 1,
      },
      auth_failures: 2,
      origin_denials: 1,
      host_denials: 3,
      last_error: {
        at: '2026-05-20T07:00:00.000Z',
        message: 'client socket error',
      },
    };
    const { deps, stdout } = makeDeps({ payload: withTransport });

    const code = await runStats([], deps);

    expect(code).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('## Remote Transport');
    expect(out).toContain('- Mode: http');
    expect(out).toContain('- Sessions: current=2, opened=3, closed=1');
    expect(out).toContain('- Requests: total=12, in_flight=4, 1xx=0, 2xx=8, 3xx=0, 4xx=3, 5xx=1');
    expect(out).toContain('- Auth failures: 2');
    expect(out).toContain('- Origin denials: 1');
    expect(out).toContain('- Host denials: 3');
    expect(out).toContain('- Last error: 2026-05-20T07:00:00.000Z client socket error');
  });

  it('omits the Remote Transport section for stdio/local stats payloads (#430)', () => {
    expect(formatRemoteTransportSection(payload())).toEqual([]);
  });

  it('renders a Contextual Retrieval section in markdown when sidecars exist (#409)', async () => {
    const withContext = payload();
    withContext.knowledge_bases.alpha.contextual_preface = contextualBlock({
      reindex_state: 'stale',
      covered_chunks: 54,
      null_preface_chunks: 7,
      coverage_pct: 88.5,
      indexed_covered_chunks: 0,
      indexed_coverage_pct: 0,
      failures: { retry_pending: 3, by_error_code: { llm_unreachable: 5, llm_malformed: 2 } },
    });
    withContext.knowledge_bases.beta.contextual_preface = contextualBlock({
      reindex_state: 'never',
      covered_chunks: 0,
      coverage_pct: 0,
      indexed_covered_chunks: 0,
      indexed_coverage_pct: 0,
    });
    const { deps, stdout } = makeDeps({ payload: withContext });

    const code = await runStats([], deps);

    expect(code).toBe(0);
    const out = stdout.join('');
    expect(out).toContain('## Contextual Retrieval');
    expect(out).toContain('- Feature flag: enabled');
    // The `stale` KB renders; the `never` KB is folded away.
    expect(out).toContain([
      '| Knowledge base | State |  Indexed | Sidecar | Covered | Failed | Retry-pending | Top errors                         |',
      '| -------------- | ----- | -------: | ------: | ------: | -----: | ------------: | ---------------------------------- |',
      '| alpha          | stale | 0 (0.0%) |   88.5% |      54 |      7 |             3 | llm_unreachable=5, llm_malformed=2 |',
    ].join('\n'));
    expect(out.split('## Contextual Retrieval')[1]).not.toContain('| beta');
  });

  it('aligns tables dynamically to the widest values including escaped cells and handles empty KBs', () => {
    const wide = payload();
    wide.knowledge_bases = {
      'a|b': {
        file_count: 123456,
        chunk_count: 7890123,
        total_bytes_indexed: 987654321,
        last_updated_at: '2026-05-09T18:42:18.460Z',
        contextual_preface: contextualBlock({
          reindex_state: 'partial',
          covered_chunks: 11561,
          null_preface_chunks: 488,
          coverage_pct: 95.9,
          indexed_covered_chunks: 1200,
          indexed_coverage_pct: 10.0,
          failures: { retry_pending: 488, by_error_code: { truncated_doc: 488 } },
        }),
      },
      'agentic-capability-reports': {
        file_count: 2,
        chunk_count: 4,
        total_bytes_indexed: 16,
        last_updated_at: null,
        contextual_preface: contextualBlock({
          reindex_state: 'completed',
          covered_chunks: 163,
          null_preface_chunks: 0,
          coverage_pct: 100,
          indexed_covered_chunks: 4,
          indexed_coverage_pct: 100,
          failures: { retry_pending: 0, by_error_code: {} },
        }),
      },
    };
    const wideOut = formatStatsMarkdown(wide);
    expect(wideOut).toContain([
      '| Knowledge base             |   Files |    Chunks |       Bytes | Last indexed             |',
      '| -------------------------- | ------: | --------: | ----------: | ------------------------ |',
      '| a\\|b                       | 123,456 | 7,890,123 | 987,654,321 | 2026-05-09T18:42:18.460Z |',
      '| agentic-capability-reports |       2 |         4 |          16 | never                    |',
    ].join('\n'));
    expect(wideOut).toContain([
      '| Knowledge base             | State     |       Indexed | Sidecar | Covered | Failed | Retry-pending | Top errors        |',
      '| -------------------------- | --------- | ------------: | ------: | ------: | -----: | ------------: | ----------------- |',
      '| a\\|b                       | partial   | 1,200 (10.0%) |   95.9% |  11,561 |    488 |           488 | truncated_doc=488 |',
      '| agentic-capability-reports | completed |    4 (100.0%) |  100.0% |     163 |      0 |             0 | —                 |',
    ].join('\n'));

    const empty = payload();
    empty.knowledge_bases = {};
    expect(formatStatsMarkdown(empty)).toContain([
      '| Knowledge base | Files | Chunks | Bytes | Last indexed |',
      '| -------------- | ----: | -----: | ----: | ------------ |',
    ].join('\n'));
  });

  it('aligns markdown tables using terminal display width for CJK, combining marks, and emoji (#1584)', () => {
    const unicode = payload();
    unicode.knowledge_bases = {
      '日本語': {
        file_count: 1,
        chunk_count: 2,
        total_bytes_indexed: 30,
        last_updated_at: null,
      },
      'cafe\u0301': {
        file_count: 2,
        chunk_count: 4,
        total_bytes_indexed: 40,
        last_updated_at: null,
      },
      '🚀ops': {
        file_count: 3,
        chunk_count: 6,
        total_bytes_indexed: 50,
        last_updated_at: null,
      },
      '🇺🇸': {
        file_count: 4,
        chunk_count: 8,
        total_bytes_indexed: 60,
        last_updated_at: null,
      },
      'plain': {
        file_count: 5,
        chunk_count: 10,
        total_bytes_indexed: 70,
        last_updated_at: null,
      },
    };
    const out = formatStatsMarkdown(unicode);
    // All KB names have display width <= 14 (header "Knowledge base").
    // Visually: '日本語' = 6 -> +8 spaces, 'cafe\u0301' = 4 -> +10 spaces,
    // '🚀ops' = 5 -> +9 spaces, '🇺🇸' = 2 -> +12 spaces, 'plain' = 5 -> +9 spaces.
    expect(out).toContain([
      '| Knowledge base | Files | Chunks | Bytes | Last indexed |',
      '| -------------- | ----: | -----: | ----: | ------------ |',
      '| 🇺🇸             |     4 |      8 |    60 | never        |',
      '| 🚀ops          |     3 |      6 |    50 | never        |',
      `| cafe\u0301           |     2 |      4 |    40 | never        |`,
      '| plain          |     5 |     10 |    70 | never        |',
      '| 日本語         |     1 |      2 |    30 | never        |',
    ].join('\n'));

    // Also verify a cell wider than the header ("Knowledge base" = 14 cols)
    // widens the header and separator using display width rather than UTF-16 length.
    const wider = payload();
    wider.knowledge_bases = {
      '日本語ドキュメント検索基地': { // 13 CJK chars = 26 display columns
        file_count: 1,
        chunk_count: 2,
        total_bytes_indexed: 10,
        last_updated_at: null,
        contextual_preface: contextualBlock({
          reindex_state: 'completed',
          covered_chunks: 2,
          null_preface_chunks: 0,
          coverage_pct: 100,
          indexed_covered_chunks: 2,
          indexed_coverage_pct: 100,
          failures: { retry_pending: 0, by_error_code: {} },
        }),
      },
      'cafe\u0301-notes': { // display width 10, UTF-16 length 11
        file_count: 1,
        chunk_count: 2,
        total_bytes_indexed: 10,
        last_updated_at: null,
      },
    };
    const widerOut = formatStatsMarkdown(wider);
    expect(widerOut).toContain([
      '| Knowledge base             | Files | Chunks | Bytes | Last indexed |',
      '| -------------------------- | ----: | -----: | ----: | ------------ |',
      `| cafe\u0301-notes                 |     1 |      2 |    10 | never        |`,
      '| 日本語ドキュメント検索基地 |     1 |      2 |    10 | never        |',
    ].join('\n'));
    // U+2014 em dash counts as width 1 in the Top errors column.
    expect(widerOut).toContain([
      '| Knowledge base             | State     |    Indexed | Sidecar | Covered | Failed | Retry-pending | Top errors |',
      '| -------------------------- | --------- | ---------: | ------: | ------: | -----: | ------------: | ---------- |',
      '| 日本語ドキュメント検索基地 | completed | 2 (100.0%) |  100.0% |       2 |      0 |             0 | —          |',
    ].join('\n'));
  });

  it('folds the contextual section to one line when no KB has sidecars (#409)', () => {
    const lines = formatContextualSection({
      knowledge_bases: {
        alpha: {
          file_count: 1,
          chunk_count: 2,
          total_bytes_indexed: 10,
          last_updated_at: null,
          contextual_preface: contextualBlock({ enabled: false, reindex_state: 'never' }),
        },
      },
    } as unknown as KbStatsPayload);
    expect(lines).toContain('## Contextual Retrieval');
    expect(lines).toContain('- Feature flag: disabled');
    expect(lines).toContain('- No contextual-preface sidecars on disk yet.');
  });

  it('renders filesystem enumeration failures when present', () => {
    const p = payload();
    p.filesystem.enumeration_failures = {
      failure_count: 2,
      failures: [{
        kbName: 'alpha',
        path: '/tmp/kbs/alpha/private',
        code: 'EACCES',
        message: 'permission denied',
      }],
    };

    expect(formatFilesystemSection(p)).toEqual([
      '## Filesystem',
      '',
      '- Enumeration failures: 2',
      '- alpha: /tmp/kbs/alpha/private (EACCES) permission denied',
      '',
    ]);
  });

  it('returns exit 2 for argv errors', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await runStats(['--bogus'], deps);

    expect(code).toBe(2);
    expect(stdout.join('')).toBe('');
    expect(stderr.join('')).toContain('kb stats: unknown flag: --bogus');
    expect(deps.bootstrapLayout).not.toHaveBeenCalled();
  });

  it('classifies unknown KB errors as JSON when requested', async () => {
    const { deps, stdout, stderr } = makeDeps({
      computeError: new KBError('KB_NOT_FOUND', 'Knowledge base "missing" not found.'),
    });

    const code = await runStats(['--kb=missing', '--format=json'], deps);

    expect(code).toBe(2);
    expect(stderr.join('')).toBe('');
    expect(JSON.parse(stdout.join(''))).toEqual({
      error: {
        code: 'KB_NOT_FOUND',
        category: 'configuration',
        message: 'Knowledge base "missing" not found.',
        next_action:
          'Run `kb list` to see registered knowledge bases, then re-run search with a valid `--kb=<name>` (or omit it to search across all KBs).',
      },
    });
  });
});
