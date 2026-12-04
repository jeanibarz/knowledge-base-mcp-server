import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendDaemonAdmissionMetrics,
  createDaemonCommandHandlers,
  createWarmCorpusStatsHandler,
  type DaemonCommandHandlers,
  DEFAULT_DAEMON_HEADERS_TIMEOUT_MS,
  DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_DAEMON_MAX_CONNECTIONS,
  DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
  formatStatsRunResultAsOpenMetrics,
  gracefulDrain,
  MAX_IDLE_TIMEOUT_MS,
  parseServeArgs,
  resolveDaemonHttpLimits,
  runServe,
  runServeStatus,
  runServeStop,
  type ServeStopDeps,
  startDaemonServer,
} from './cli-serve.js';
import { spawn } from 'node:child_process';
import type { RunStatsDeps } from './cli-stats.js';
import {
  DaemonAdmissionGate,
  resolveDaemonAdmissionConfig,
  resolveDaemonDrainTimeoutMs,
  DEFAULT_DAEMON_MAX_CONCURRENCY,
  DEFAULT_DAEMON_QUEUE_MAX,
  DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
  DRAIN_FORCE_EXIT_GRACE_MS,
  MAX_DAEMON_CONCURRENCY,
  MAX_DAEMON_DRAIN_TIMEOUT_MS,
  MAX_DAEMON_QUEUE_MAX,
} from './daemon-admission.js';
import {
  fetchDaemonHealth,
  runDaemonCommand,
  tryFetchDaemonHealth,
  type DaemonHealth,
  type DaemonRunResult,
} from './daemon-client.js';
import { CorpusSizeCache, type KbStatsPayload } from './kb-stats.js';
import type { RunSearchDeps } from './cli-search.js';
import type { LexicalIndex } from './lexical-index.js';
import { searchLatencyMetrics } from './search-latency-metrics.js';

interface RawResponse {
  statusCode: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function request(
  url: URL,
  options: { method?: string; path: string; body?: unknown; headers?: http.OutgoingHttpHeaders },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({
          statusCode: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
          headers: res.headers,
        }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(JSON.stringify(options.body));
    req.end();
  });
}

describe('kb serve daemon', () => {
  const originalMetricsExport = process.env.KB_METRICS_EXPORT;
  const originalDaemonPrewarm = process.env.KB_DAEMON_PREWARM;
  const originalDaemonSocket = process.env.KB_DAEMON_SOCKET;
  const itUnix = process.platform === 'win32' ? it.skip : it;

  afterEach(() => {
    searchLatencyMetrics.reset();
    if (originalMetricsExport === undefined) delete process.env.KB_METRICS_EXPORT;
    else process.env.KB_METRICS_EXPORT = originalMetricsExport;
    if (originalDaemonPrewarm === undefined) delete process.env.KB_DAEMON_PREWARM;
    else process.env.KB_DAEMON_PREWARM = originalDaemonPrewarm;
    if (originalDaemonSocket === undefined) delete process.env.KB_DAEMON_SOCKET;
    else process.env.KB_DAEMON_SOCKET = originalDaemonSocket;
  });

  it('serves health and dispatches read-only commands through handlers', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const ok = (stdout: string): DaemonRunResult => ({ exitCode: 0, stdout, stderr: '' });
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      handlers: {
        search: async (args) => {
          calls.push({ command: 'search', args });
          return ok('search output\n');
        },
        list: async (args) => {
          calls.push({ command: 'list', args });
          return ok('list output\n');
        },
        stats: async (args) => {
          calls.push({ command: 'stats', args });
          return ok('stats output\n');
        },
      },
    });
    try {
      const health = await request(daemon.url, { path: '/health' });
      expect(health.statusCode).toBe(200);
      const healthBody = JSON.parse(health.body);
      expect(healthBody).toMatchObject({
        status: 'ok',
        pid: process.pid,
        url: daemon.url.href,
        idle_timeout_ms: 0,
        ownership: 'manual',
        commands: ['search', 'list', 'stats'],
      });
      expect(typeof healthBody.uptime_ms).toBe('number');
      expect(healthBody.uptime_ms).toBeGreaterThanOrEqual(0);

      const run = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['hello', '--format=json'] },
      });
      expect(run.statusCode).toBe(200);
      expect(JSON.parse(run.body)).toEqual({ exitCode: 0, stdout: 'search output\n', stderr: '' });
      expect(calls).toEqual([{ command: 'search', args: ['hello', '--format=json'] }]);
    } finally {
      await daemon.stop();
    }
  });

  it('rejects mutating search refresh requests', async () => {
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: 0 });
    try {
      const res = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q', '--refresh'] },
      });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ error: 'read_only_daemon' });
    } finally {
      await daemon.stop();
    }
  });

  it('injects a cached lexical loader into daemon-served search', async () => {
    const lexicalIndex = { numFiles: () => 1 } as unknown as LexicalIndex;
    const lexicalIndexLoader = jest.fn(async (..._args: any[]) => lexicalIndex);
    const lexicalIndexFreshLoader = jest.fn(async (..._args: any[]) => lexicalIndex);
    const lexicalIndexInvalidator = jest.fn((_kbName: string, _kbPath: string): void => {});
    const runSearchImpl = jest.fn(async (_args: string[], deps: RunSearchDeps = {} as RunSearchDeps) => {
      await expect(deps.loadLexicalIndex?.('alpha', '/kb/alpha')).resolves.toBe(lexicalIndex);
      await expect(deps.loadFreshLexicalIndex?.('alpha', '/kb/alpha')).resolves.toBe(lexicalIndex);
      await deps.invalidateLexicalIndex?.('alpha', '/kb/alpha');
      return 0;
    });
    const handlers = createDaemonCommandHandlers({
      lexicalIndexLoader,
      lexicalIndexFreshLoader,
      lexicalIndexInvalidator,
      runSearchImpl,
    });

    const result = await handlers.search(['query', '--mode=hybrid']);

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(runSearchImpl).toHaveBeenCalledWith(['query', '--mode=hybrid'], expect.objectContaining({
      loadLexicalIndex: lexicalIndexLoader,
      loadFreshLexicalIndex: lexicalIndexFreshLoader,
      invalidateLexicalIndex: lexicalIndexInvalidator,
    }));
    expect(lexicalIndexLoader).toHaveBeenCalledWith('alpha', '/kb/alpha');
    expect(lexicalIndexFreshLoader).toHaveBeenCalledWith('alpha', '/kb/alpha');
    expect(lexicalIndexInvalidator).toHaveBeenCalledWith('alpha', '/kb/alpha');
  });

  it('prewarms the active model manager, FAISS index, and lexical indexes on demand', async () => {
    const lexicalIndex = { numFiles: () => 1 } as unknown as LexicalIndex;
    const manager = { marker: 'manager', modelId: 'ollama__nomic' };
    let denseMtimeMs = 1;
    const lexicalIndexLoader = jest.fn(async (..._args: any[]) => lexicalIndex);
    const denseIndexMetadataReader = jest.fn(async () => ({
      path: '/faiss/index',
      mtimeMs: denseMtimeMs,
      size: 10,
    }));
    const resolveActiveModelImpl = jest.fn(async () => 'ollama__nomic');
    const loadManagerForModel = jest.fn(async (..._args: any[]) => manager as never);
    const loadWithJsonRetry = jest.fn(async (..._args: any[]) => undefined);
    const listKnowledgeBasesImpl = jest.fn(async () => ['alpha', 'beta']);
    const runSearchImpl = jest.fn(async (_args: string[], deps: RunSearchDeps = {} as RunSearchDeps) => {
      const loaded = await deps.loadManagerForModel('ollama__nomic');
      await deps.loadWithJsonRetry(loaded);
      return 0;
    });
    const handlers = createDaemonCommandHandlers({
      lexicalIndexLoader,
      denseIndexMetadataReader,
      resolveActiveModelImpl,
      loadManagerForModel,
      loadWithJsonRetry,
      listKnowledgeBasesImpl,
      knowledgeBasesRootDir: '/kb-root',
      runSearchImpl,
    });

    await expect(handlers.prewarm?.()).resolves.toEqual({
      modelId: 'ollama__nomic',
      lexicalKbs: 2,
    });

    expect(resolveActiveModelImpl).toHaveBeenCalledTimes(1);
    expect(loadManagerForModel).toHaveBeenCalledWith('ollama__nomic');
    expect(loadWithJsonRetry).toHaveBeenCalledWith(manager);
    expect(lexicalIndexLoader).toHaveBeenCalledWith('alpha', '/kb-root/alpha');
    expect(lexicalIndexLoader).toHaveBeenCalledWith('beta', '/kb-root/beta');

    await expect(handlers.search(['query'])).resolves.toMatchObject({ exitCode: 0 });
    expect(loadManagerForModel).toHaveBeenCalledTimes(1);
    expect(loadWithJsonRetry).toHaveBeenCalledTimes(1);

    denseMtimeMs = 2;
    await expect(handlers.search(['query'])).resolves.toMatchObject({ exitCode: 0 });
    expect(loadManagerForModel).toHaveBeenCalledTimes(1);
    expect(loadWithJsonRetry).toHaveBeenCalledTimes(2);
  });

  it('reuses the warm resident store across consecutive daemon stats scrapes (#878)', async () => {
    const manager = { marker: 'manager', modelId: 'ollama__nomic' };
    let denseMtimeMs = 1;
    const denseIndexMetadataReader = jest.fn(async () => ({
      path: '/faiss/index',
      mtimeMs: denseMtimeMs,
      size: 10,
    }));
    const resolveActiveModelImpl = jest.fn(async () => 'ollama__nomic');
    // These are the *base* loaders the daemon wraps in its warm cache. A spy on
    // them stands in for FaissStore.load — it must fire at most once across
    // repeated scrapes with an unchanged index.
    const loadManagerForModel = jest.fn(async (..._args: any[]) => manager as never);
    const loadWithJsonRetry = jest.fn(async (..._args: any[]) => undefined);
    const runStatsImpl = jest.fn(async (_args: string[], deps: RunStatsDeps = {} as RunStatsDeps, _opts?: { preferDaemon?: boolean }) => {
      const modelId = await deps.resolveActiveModel();
      const loaded = await deps.loadManagerForModel(modelId);
      await deps.loadWithJsonRetry(loaded);
      return 0;
    });
    const handlers = createDaemonCommandHandlers({
      denseIndexMetadataReader,
      resolveActiveModelImpl,
      loadManagerForModel,
      loadWithJsonRetry,
      runStatsImpl,
    });

    await expect(handlers.stats(['--format=json'])).resolves.toMatchObject({ exitCode: 0 });
    await expect(handlers.stats(['--format=json'])).resolves.toMatchObject({ exitCode: 0 });

    // AC1: two consecutive scrapes load the FAISS store at most once.
    expect(loadManagerForModel).toHaveBeenCalledTimes(1);
    expect(loadWithJsonRetry).toHaveBeenCalledTimes(1);
    expect(runStatsImpl).toHaveBeenCalledTimes(2);
    // The daemon threads its warm manager loaders + cached corpus enumeration
    // into the stats deps (not the raw base spies, which it wraps).
    expect(runStatsImpl).toHaveBeenCalledWith(
      ['--format=json'],
      expect.objectContaining({
        loadManagerForModel: expect.any(Function),
        loadWithJsonRetry: expect.any(Function),
        computeKbStats: expect.any(Function),
      }),
      { preferDaemon: false },
    );

    // A reindex (dense-index mtime bumps) forces exactly one reload.
    denseMtimeMs = 2;
    await expect(handlers.stats(['--format=json'])).resolves.toMatchObject({ exitCode: 0 });
    expect(loadManagerForModel).toHaveBeenCalledTimes(1);
    expect(loadWithJsonRetry).toHaveBeenCalledTimes(2);
  });

  it('recomputes the corpus size only when the dense-index signature changes (#878)', async () => {
    let denseMtimeMs = 1;
    const readDenseIndexMetadata = jest.fn(async (_modelId: string) => ({
      path: '/faiss/index',
      mtimeMs: denseMtimeMs,
      size: 10,
    }));
    // The seam the daemon injects to walk + stat the corpus. AC2 says two
    // scrapes with an unchanged index must hit it at most once.
    const corpusSizeLoader = jest.fn(async (_kbs?: readonly string[]) => ({
      sizes: { alpha: { file_count: 1, total_bytes_indexed: 11 } },
      enumerationFailures: { failure_count: 0, failures: [] },
    }));
    const cache = new CorpusSizeCache();
    // Stand in for the heavy computeKbStats body: invoke the injected corpus
    // loader exactly as the real computeKbStats does, so the
    // signature-to-recompute wiring is genuinely exercised end to end.
    const computeKbStatsImpl: typeof import('./kb-stats.js').computeKbStats = async (_manager, opts) => {
      await opts.computeCorpusSizes?.(['alpha']);
      return {} as KbStatsPayload;
    };
    const handler = createWarmCorpusStatsHandler({
      readDenseIndexMetadata,
      cache,
      corpusSizeLoader,
      computeKbStatsImpl,
    });
    const manager = { modelId: 'ollama__nomic' } as never;
    const opts = { serverVersion: 'x', startedAt: 0 };

    await handler(manager, opts);
    await handler(manager, opts);
    // AC2: unchanged dense index → corpus walked once across two scrapes.
    expect(corpusSizeLoader).toHaveBeenCalledTimes(1);
    expect(corpusSizeLoader).toHaveBeenCalledWith(['alpha']);

    denseMtimeMs = 2; // a reindex rewrites the index file
    await handler(manager, opts);
    // AC2: the changed dense-index signature forces exactly one recompute.
    expect(corpusSizeLoader).toHaveBeenCalledTimes(2);
  });

  it('records successful daemon-served search timings through the search deps hook', async () => {
    const runSearchImpl = jest.fn(async (_args: string[], deps: RunSearchDeps = {} as RunSearchDeps) => {
      deps.onSearchTiming?.({
        mode: 'hybrid',
        status: 'success',
        totalMs: 50,
        timing: {
          total_ms: 50,
          dense_search_ms: 30,
          fusion_ms: 4,
        },
      });
      return 0;
    });
    const handlers = createDaemonCommandHandlers({ runSearchImpl });

    const result = await handlers.search(['query', '--mode=hybrid']);

    expect(result).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    const snap = searchLatencyMetrics.snapshot();
    expect(snap.requests.hybrid?.success).toMatchObject({ count: 1, sum_ms: 50 });
    expect(snap.stages.hybrid?.dense_search?.success).toMatchObject({ count: 1, sum_ms: 30 });
    expect(snap.stages.hybrid?.fusion?.success).toMatchObject({ count: 1, sum_ms: 4 });
  });

  it('records failed daemon-served search exits by requested mode', async () => {
    const runSearchImpl = jest.fn(async () => 2);
    const handlers = createDaemonCommandHandlers({ runSearchImpl });

    const result = await handlers.search(['query', '--mode=lexical']);

    expect(result.exitCode).toBe(2);
    const snap = searchLatencyMetrics.snapshot();
    expect(snap.requests.lexical?.error).toMatchObject({ count: 1 });
    expect(snap.requests.lexical?.error?.sum_ms).toBeGreaterThanOrEqual(0);
    expect(snap.stages).toEqual({});
  });

  it('exposes OpenMetrics text only when KB_METRICS_EXPORT is enabled', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      metricsHandler: async () => '# TYPE kb_server_uptime_ms gauge\nkb_server_uptime_ms 1\n# EOF\n',
    });
    try {
      const disabled = await request(daemon.url, { path: '/metrics' });
      expect(disabled.statusCode).toBe(404);

      process.env.KB_METRICS_EXPORT = 'on';
      const enabled = await request(daemon.url, { path: '/metrics' });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.body).toContain('kb_server_uptime_ms 1');
    } finally {
      await daemon.stop();
    }
  });

  it('keeps serve binding loopback-only', () => {
    expect(() => parseServeArgs(['--host=0.0.0.0'])).toThrow(/non-loopback/);
  });

  it('rejects empty or whitespace-only numeric flags instead of coercing to 0 (#1352)', () => {
    expect(() => parseServeArgs(['--port='])).toThrow(/invalid --port/);
    expect(() => parseServeArgs(['--port=   '])).toThrow(/invalid --port/);
    expect(() => parseServeArgs(['--idle-timeout-ms='])).toThrow(/invalid --idle-timeout-ms/);
    expect(() => parseServeArgs(['--idle-timeout-ms=   '])).toThrow(/invalid --idle-timeout-ms/);
  });

  it('bounds --idle-timeout-ms and startDaemonServer idleTimeoutMs to the 32-bit setTimeout ceiling (#1366)', async () => {
    expect(MAX_IDLE_TIMEOUT_MS).toBe(2_147_483_647);
    expect(parseServeArgs(['--idle-timeout-ms=0']).idleTimeoutMs).toBe(0);
    expect(parseServeArgs([`--idle-timeout-ms=${MAX_IDLE_TIMEOUT_MS}`]).idleTimeoutMs).toBe(
      MAX_IDLE_TIMEOUT_MS,
    );

    expect(() => parseServeArgs([`--idle-timeout-ms=${MAX_IDLE_TIMEOUT_MS + 1}`])).toThrow(
      /invalid --idle-timeout-ms/,
    );
    expect(() => parseServeArgs(['--idle-timeout-ms=999999999999'])).toThrow(
      /invalid --idle-timeout-ms/,
    );
    expect(() => parseServeArgs(['--idle-timeout-ms=-1'])).toThrow(/invalid --idle-timeout-ms/);
    expect(() => parseServeArgs(['--idle-timeout-ms=1.5'])).toThrow(/invalid --idle-timeout-ms/);

    await expect(startDaemonServer({ port: 0, idleTimeoutMs: MAX_IDLE_TIMEOUT_MS + 1 })).rejects.toThrow(
      /invalid idleTimeoutMs/,
    );
    await expect(startDaemonServer({ port: 0, idleTimeoutMs: -1 })).rejects.toThrow(
      /invalid idleTimeoutMs/,
    );
    await expect(startDaemonServer({ port: 0, idleTimeoutMs: Number.NaN })).rejects.toThrow(
      /invalid idleTimeoutMs/,
    );
    await expect(startDaemonServer({ port: 0, idleTimeoutMs: 1.5 })).rejects.toThrow(
      /invalid idleTimeoutMs/,
    );

    // At the exact 32-bit ceiling, startDaemonServer arms the timer without overflowing to 1ms.
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: MAX_IDLE_TIMEOUT_MS });
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(daemon.server.listening).toBe(true);
      const health = await request(daemon.url, { path: '/health' });
      expect(health.statusCode).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        idle_timeout_ms: MAX_IDLE_TIMEOUT_MS,
      });
    } finally {
      await daemon.stop();
    }
  });

  itUnix('parses explicit and environment Unix-domain socket paths', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-serve-parse-'));
    const envSocket = path.join(tempDir, 'env.sock');
    const cliSocket = path.join(tempDir, 'cli.sock');
    try {
      process.env.KB_DAEMON_SOCKET = envSocket;
      expect(parseServeArgs([]).socketPath).toBe(envSocket);
      expect(parseServeArgs([`--socket=${cliSocket}`]).socketPath).toBe(cliSocket);
      expect(() => parseServeArgs(['--socket='])).toThrow(/empty path/);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('enables startup prewarm from --warm or KB_DAEMON_PREWARM=on', () => {
    delete process.env.KB_DAEMON_PREWARM;
    expect(parseServeArgs(['--warm']).warm).toBe(true);
    expect(parseServeArgs([]).warm).toBe(false);
    process.env.KB_DAEMON_PREWARM = 'on';
    expect(parseServeArgs([]).warm).toBe(true);
  });

  it('advertises autostart ownership from the hidden owner flag', async () => {
    const parsed = parseServeArgs(['--port=0', '--idle-timeout-ms=0', '--owner=autostart']);
    const daemon = await startDaemonServer(parsed);
    try {
      const health = await request(daemon.url, { path: '/health' });
      expect(health.statusCode).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        ownership: 'autostart',
      });
    } finally {
      await daemon.stop();
    }
  });

  itUnix('serves health and read-only commands over a Unix-domain socket', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-serve-uds-'));
    const socketPath = path.join(tempDir, 'daemon.sock');
    const daemon = await startDaemonServer({
      socketPath,
      idleTimeoutMs: 0,
      handlers: {
        search: async () => ({ exitCode: 0, stdout: 'socket search\n', stderr: '' }),
        list: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        stats: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      },
    });
    try {
      expect(daemon.url.href).toBe(`unix://${socketPath}`);
      const stat = await fsp.stat(socketPath);
      expect(stat.mode & 0o777).toBe(0o600);
      await expect(fetchDaemonHealth({ env: { KB_DAEMON_SOCKET: socketPath } }))
        .resolves.toMatchObject({ status: 'ok', url: `unix://${socketPath}` });
      await expect(runDaemonCommand('search', ['hello'], { env: { KB_DAEMON_SOCKET: socketPath } }))
        .resolves.toEqual({ exitCode: 0, stdout: 'socket search\n', stderr: '' });
    } finally {
      await daemon.stop();
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  itUnix('unlinks a stale socket before listening and refuses an active socket', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-serve-stale-'));
    const staleSocket = path.join(tempDir, 'stale.sock');
    const activeSocket = path.join(tempDir, 'active.sock');
    const staleServer = http.createServer();
    await new Promise<void>((resolve, reject) => {
      staleServer.once('error', reject);
      staleServer.listen(staleSocket, () => resolve());
    });
    await new Promise<void>((resolve) => staleServer.close(() => resolve()));

    const daemon = await startDaemonServer({ socketPath: staleSocket, idleTimeoutMs: 0 });
    await daemon.stop();

    const activeServer = http.createServer();
    await new Promise<void>((resolve, reject) => {
      activeServer.once('error', reject);
      activeServer.listen(activeSocket, () => resolve());
    });
    try {
      await expect(startDaemonServer({ socketPath: activeSocket, idleTimeoutMs: 0 }))
        .rejects.toThrow(/already in use/);
    } finally {
      await new Promise<void>((resolve) => activeServer.close(() => resolve()));
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('surfaces successful startup prewarm in daemon health', async () => {
    const lexicalIndex = { numFiles: () => 1 } as unknown as LexicalIndex;
    const manager = { marker: 'manager', modelId: 'ollama__nomic' };
    const lexicalIndexLoader = jest.fn(async (..._args: any[]) => lexicalIndex);
    const denseIndexMetadataReader = jest.fn(async () => ({
      path: '/faiss/index',
      mtimeMs: 1,
      size: 10,
    }));
    const resolveActiveModelImpl = jest.fn(async () => 'ollama__nomic');
    const loadManagerForModel = jest.fn(async (..._args: any[]) => manager as never);
    const loadWithJsonRetry = jest.fn(async (..._args: any[]) => undefined);
    const listKnowledgeBasesImpl = jest.fn(async () => ['alpha', 'beta']);
    const handlers = createDaemonCommandHandlers({
      lexicalIndexLoader,
      denseIndexMetadataReader,
      resolveActiveModelImpl,
      loadManagerForModel,
      loadWithJsonRetry,
      listKnowledgeBasesImpl,
      knowledgeBasesRootDir: '/kb-root',
    });
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      warm: true,
      handlers,
    });
    try {
      const health = await request(daemon.url, { path: '/health' });
      expect(health.statusCode).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        prewarm: {
          enabled: true,
          status: 'ready',
          model_id: 'ollama__nomic',
          lexical_kbs: 2,
        },
      });
      expect(resolveActiveModelImpl).toHaveBeenCalledTimes(1);
      expect(loadManagerForModel).toHaveBeenCalledWith('ollama__nomic');
      expect(loadWithJsonRetry).toHaveBeenCalledWith(manager);
      expect(lexicalIndexLoader).toHaveBeenCalledWith('alpha', '/kb-root/alpha');
      expect(lexicalIndexLoader).toHaveBeenCalledWith('beta', '/kb-root/beta');
    } finally {
      await daemon.stop();
    }
  });

  it('surfaces the running build version and commit in daemon health (#1020)', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      buildInfo: { version: '9.9.9', commit: 'deadbeefcafe1234' },
    });
    try {
      const health = await request(daemon.url, { path: '/health' });
      expect(health.statusCode).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        build: { version: '9.9.9', commit: 'deadbeefcafe1234' },
      });
    } finally {
      await daemon.stop();
    }
  });
});

describe('daemon admission gate', () => {
  it('resolves bounds from the environment, falling back to defaults', () => {
    expect(resolveDaemonAdmissionConfig({})).toEqual({
      maxConcurrency: DEFAULT_DAEMON_MAX_CONCURRENCY,
      queueMax: DEFAULT_DAEMON_QUEUE_MAX,
    });
    expect(
      resolveDaemonAdmissionConfig({
        KB_DAEMON_MAX_CONCURRENCY: '3',
        KB_DAEMON_QUEUE_MAX: '0',
      }),
    ).toEqual({ maxConcurrency: 3, queueMax: 0 });
    // Invalid values fall back rather than throwing.
    expect(
      resolveDaemonAdmissionConfig({
        KB_DAEMON_MAX_CONCURRENCY: 'nope',
        KB_DAEMON_QUEUE_MAX: '-5',
      }),
    ).toEqual({
      maxConcurrency: DEFAULT_DAEMON_MAX_CONCURRENCY,
      queueMax: DEFAULT_DAEMON_QUEUE_MAX,
    });
    // Out-of-range (above the schema max) also falls back, so the daemon and
    // `kb config validate` agree that these values are not honored (#881).
    expect(
      resolveDaemonAdmissionConfig({
        KB_DAEMON_MAX_CONCURRENCY: String(MAX_DAEMON_CONCURRENCY + 1),
        KB_DAEMON_QUEUE_MAX: String(MAX_DAEMON_QUEUE_MAX + 1),
      }),
    ).toEqual({
      maxConcurrency: DEFAULT_DAEMON_MAX_CONCURRENCY,
      queueMax: DEFAULT_DAEMON_QUEUE_MAX,
    });
    // The upper bounds themselves are accepted verbatim.
    expect(
      resolveDaemonAdmissionConfig({
        KB_DAEMON_MAX_CONCURRENCY: String(MAX_DAEMON_CONCURRENCY),
        KB_DAEMON_QUEUE_MAX: String(MAX_DAEMON_QUEUE_MAX),
      }),
    ).toEqual({
      maxConcurrency: MAX_DAEMON_CONCURRENCY,
      queueMax: MAX_DAEMON_QUEUE_MAX,
    });
  });

  it('never runs more than maxConcurrency jobs at once', async () => {
    const gate = new DaemonAdmissionGate({ maxConcurrency: 2, queueMax: 10 });
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const job = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await held;
      active -= 1;
    };

    const accepted = Array.from({ length: 6 }, () => gate.run(job));
    expect(accepted.every((p) => p !== null)).toBe(true);
    // All six admitted (2 running + 4 queued), none rejected.
    expect(gate.inFlight).toBe(6);
    expect(gate.rejectedTotal).toBe(0);

    await Promise.resolve();
    expect(maxActive).toBe(2);

    release();
    await Promise.all(accepted);
    expect(maxActive).toBe(2);
    expect(gate.inFlight).toBe(0);
  });

  it('rejects with null once the cap and queue are both full', async () => {
    const gate = new DaemonAdmissionGate({ maxConcurrency: 1, queueMax: 1 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const job = (): Promise<void> => held;

    const running = gate.run(job); // takes the single slot
    const queued = gate.run(job); // fills the single queue position
    const rejected = gate.run(job); // no room -> rejected

    expect(running).not.toBeNull();
    expect(queued).not.toBeNull();
    expect(rejected).toBeNull();
    expect(gate.rejectedTotal).toBe(1);
    expect(gate.inFlight).toBe(2);

    release();
    await Promise.all([running, queued]);
    expect(gate.inFlight).toBe(0);
  });
});

describe('kb serve daemon admission control', () => {
  const originalMetricsExport = process.env.KB_METRICS_EXPORT;

  afterEach(() => {
    if (originalMetricsExport === undefined) delete process.env.KB_METRICS_EXPORT;
    else process.env.KB_METRICS_EXPORT = originalMetricsExport;
  });

  function blockingHandlers(onEnter: () => void, held: Promise<void>) {
    const make = () => async (): Promise<DaemonRunResult> => {
      onEnter();
      await held;
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };
    return { search: make(), list: make(), stats: make() };
  }

  it('caps concurrent in-flight requests at maxConcurrency', async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolveTwo!: () => void;
    const twoStarted = new Promise<void>((resolve) => {
      resolveTwo = resolve;
    });
    const handler = async (): Promise<DaemonRunResult> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (active === 2) resolveTwo();
      await held;
      active -= 1;
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    };
    const handlers = { search: handler, list: handler, stats: handler };

    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 2, queueMax: 10 },
      handlers,
    });
    try {
      const inFlight = Array.from({ length: 5 }, () =>
        request(daemon.url, {
          method: 'POST',
          path: '/v1/run',
          body: { command: 'search', args: ['q'] },
        }),
      );
      await twoStarted;
      expect(maxActive).toBe(2);
      release();
      const results = await Promise.all(inFlight);
      expect(results.every((r) => r.statusCode === 200)).toBe(true);
      expect(maxActive).toBe(2);
    } finally {
      release();
      await daemon.stop();
    }
  });

  it('keeps concurrent search responses separate through the real capture path (issue #1189)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    let resolveBoth!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      resolveBoth = resolve;
    });
    const handlers = createDaemonCommandHandlers({
      runSearchImpl: (async (args: string[]) => {
        process.stdout.write(`start:${args[0]};`);
        entered += 1;
        if (entered === 2) resolveBoth();
        await held;
        process.stdout.write(`end:${args[0]};`);
        return 0;
      }) as never,
    });
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 4, queueMax: 10 },
      handlers,
    });
    try {
      const send = (q: string) =>
        request(daemon.url, { method: 'POST', path: '/v1/run', body: { command: 'search', args: [q] } });
      const first = send('alpha');
      const second = send('beta');
      await bothEntered;
      release();
      const [r1, r2] = await Promise.all([first, second]);
      expect(JSON.parse(r1.body).stdout).toBe('start:alpha;end:alpha;');
      expect(JSON.parse(r2.body).stdout).toBe('start:beta;end:beta;');
    } finally {
      release();
      await daemon.stop();
    }
  });

  it('replies 429 + Retry-After once the queue is full', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const handlers = blockingHandlers(() => resolveStarted(), held);

    // queueMax 0 -> any request arriving while the single slot is busy is
    // rejected immediately, making the 429 path deterministic.
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 1, queueMax: 0 },
      handlers,
      // Keep /metrics hermetic and fast — the daemon admission gauges are
      // spliced into whatever body the handler returns.
      metricsHandler: async () => '# EOF\n',
    });
    try {
      const first = request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
      });
      await started; // the slot is now occupied

      const rejected = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
      });
      expect(rejected.statusCode).toBe(429);
      expect(rejected.headers['retry-after']).toBe('1');
      expect(JSON.parse(rejected.body)).toMatchObject({ error: 'too_many_requests' });

      process.env.KB_METRICS_EXPORT = 'on';
      const metrics = await request(daemon.url, { path: '/metrics' });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.body).toContain('# TYPE kb_daemon_rejected counter');
      expect(metrics.body).toContain('kb_daemon_rejected_total 1');
      expect(metrics.body).toContain('# TYPE kb_daemon_inflight gauge');

      release();
      const accepted = await first;
      expect(accepted.statusCode).toBe(200);
    } finally {
      release();
      await daemon.stop();
    }
  });
});

describe('kb serve idle shutdown timer (issue #1124)', () => {
  const itUnix = process.platform === 'win32' ? it.skip : it;
  const originalMetricsExport = process.env.KB_METRICS_EXPORT;

  // Health and metrics probes arrive through the same http.createServer handler
  // as real commands. Fake timers let us assert whether a given request stream
  // postpones the idle-shutdown deadline without waiting real wall-clock time.
  // `setImmediate` is left real so the HTTP machinery keeps flowing while the
  // idle `setTimeout` is under the fake clock's control.
  const ok = (): DaemonRunResult => ({ exitCode: 0, stdout: 'ok\n', stderr: '' });
  const idleHandlers = (): DaemonCommandHandlers => ({
    search: async () => ok(),
    list: async () => ok(),
    stats: async () => ok(),
  });

  beforeEach(() => {
    // Exercise the realistic Prometheus scrape path: /metrics answering 200.
    process.env.KB_METRICS_EXPORT = 'on';
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalMetricsExport === undefined) delete process.env.KB_METRICS_EXPORT;
    else process.env.KB_METRICS_EXPORT = originalMetricsExport;
  });

  itUnix('repeated /health and /metrics polls do not postpone idle shutdown', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const idleTimeoutMs = 10_000;
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs,
      warm: false,
      handlers: idleHandlers(),
      metricsHandler: async () => '# EOF\n',
    });
    try {
      // Advance halfway to the deadline, then hammer the unauthenticated probes
      // the way a status cron / autostart health loop / Prometheus scrape would.
      jest.advanceTimersByTime(idleTimeoutMs / 2);
      for (let i = 0; i < 3; i += 1) {
        const health = await request(daemon.url, {
          path: '/health',
          headers: { Connection: 'close' },
        });
        expect(health.statusCode).toBe(200);
        const metrics = await request(daemon.url, {
          path: '/metrics',
          headers: { Connection: 'close' },
        });
        expect(metrics.statusCode).toBe(200);
      }
      // Still before the ORIGINAL deadline — the daemon is alive.
      expect(daemon.server.listening).toBe(true);
      // Cross the original deadline. Because the probes did NOT re-arm the idle
      // timer, the daemon shuts down on the operator's configured schedule.
      jest.advanceTimersByTime(idleTimeoutMs / 2);
      expect(daemon.server.listening).toBe(false);
    } finally {
      jest.useRealTimers();
      await daemon.stop();
    }
  });

  itUnix('a real /v1/run command postpones idle shutdown', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const idleTimeoutMs = 10_000;
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs,
      warm: false,
      handlers: idleHandlers(),
      metricsHandler: async () => '# EOF\n',
    });
    try {
      // A real client command arrives at t=8s, before the t=10s deadline.
      jest.advanceTimersByTime(8_000);
      const run = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
        headers: { Connection: 'close' },
      });
      expect(run.statusCode).toBe(200);
      // The command re-armed the timer to t=18s. Crossing the ORIGINAL t=10s
      // deadline must NOT shut the daemon down.
      jest.advanceTimersByTime(3_000); // t=11s
      expect(daemon.server.listening).toBe(true);
      // Cross the postponed deadline — now the daemon reclaims.
      jest.advanceTimersByTime(idleTimeoutMs); // t=21s, past t=18s
      expect(daemon.server.listening).toBe(false);
    } finally {
      jest.useRealTimers();
      await daemon.stop();
    }
  });

  itUnix('an untouched daemon reclaims after exactly one idle interval', async () => {
    // Guards the default-behavior-unchanged criterion: with no traffic at all
    // the daemon must still shut down after exactly one idle interval.
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const idleTimeoutMs = 10_000;
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs,
      warm: false,
      handlers: idleHandlers(),
      metricsHandler: async () => '# EOF\n',
    });
    try {
      expect(daemon.server.listening).toBe(true);
      jest.advanceTimersByTime(idleTimeoutMs - 1);
      expect(daemon.server.listening).toBe(true);
      jest.advanceTimersByTime(1);
      expect(daemon.server.listening).toBe(false);
    } finally {
      jest.useRealTimers();
      await daemon.stop();
    }
  });

  itUnix('a malformed /v1/run request does not postpone idle shutdown', async () => {
    // The idle reset fires only for a VALIDATED, admissible command — not for
    // every request that happens to hit /v1/run. A garbage POST (400) must not
    // become a backdoor that keeps the daemon resident the way the probes did.
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const idleTimeoutMs = 10_000;
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs,
      warm: false,
      handlers: idleHandlers(),
      metricsHandler: async () => '# EOF\n',
    });
    try {
      jest.advanceTimersByTime(idleTimeoutMs / 2);
      const bad = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: 'not json at all',
        headers: { Connection: 'close' },
      });
      expect(bad.statusCode).toBe(400);
      expect(daemon.server.listening).toBe(true);
      // Crossing the ORIGINAL deadline still reclaims: the bad request did not
      // re-arm the timer.
      jest.advanceTimersByTime(idleTimeoutMs / 2);
      expect(daemon.server.listening).toBe(false);
    } finally {
      jest.useRealTimers();
      await daemon.stop();
    }
  });
});

describe('kb serve graceful drain on shutdown (issue #735)', () => {
  const originalDrainTimeout = process.env.KB_DAEMON_DRAIN_TIMEOUT_MS;

  afterEach(() => {
    if (originalDrainTimeout === undefined) delete process.env.KB_DAEMON_DRAIN_TIMEOUT_MS;
    else process.env.KB_DAEMON_DRAIN_TIMEOUT_MS = originalDrainTimeout;
  });

  it('resolves the drain timeout from KB_DAEMON_DRAIN_TIMEOUT_MS with a sane default', () => {
    expect(resolveDaemonDrainTimeoutMs({})).toBe(DEFAULT_DAEMON_DRAIN_TIMEOUT_MS);
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '250' })).toBe(250);
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '0' })).toBe(0);
    // Exact upper bound leaves room for DRAIN_FORCE_EXIT_GRACE_MS within Node's signed 32-bit setTimeout ceiling.
    expect(MAX_DAEMON_DRAIN_TIMEOUT_MS + DRAIN_FORCE_EXIT_GRACE_MS).toBe(2_147_483_647);
    expect(
      resolveDaemonDrainTimeoutMs({
        KB_DAEMON_DRAIN_TIMEOUT_MS: String(MAX_DAEMON_DRAIN_TIMEOUT_MS),
      }),
    ).toBe(MAX_DAEMON_DRAIN_TIMEOUT_MS);
    // Malformed, negative, fractional, or above-ceiling values fall back to the default (#1368).
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: 'nope' })).toBe(
      DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    );
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '-5' })).toBe(
      DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    );
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '1.5' })).toBe(
      DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    );
    expect(
      resolveDaemonDrainTimeoutMs({
        KB_DAEMON_DRAIN_TIMEOUT_MS: String(MAX_DAEMON_DRAIN_TIMEOUT_MS + 1),
      }),
    ).toBe(DEFAULT_DAEMON_DRAIN_TIMEOUT_MS);
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '2147483647' })).toBe(
      DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    );
    expect(resolveDaemonDrainTimeoutMs({ KB_DAEMON_DRAIN_TIMEOUT_MS: '999999999999' })).toBe(
      DEFAULT_DAEMON_DRAIN_TIMEOUT_MS,
    );
  });

  it('closing the admission gate refuses new work but resolves whenIdle after in-flight drains', async () => {
    const gate = new DaemonAdmissionGate({ maxConcurrency: 1, queueMax: 0 });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inflight = gate.run(async () => {
      await held;
    });
    expect(inflight).not.toBeNull();
    expect(gate.inFlight).toBe(1);

    gate.close();
    expect(gate.isClosed).toBe(true);

    let idle = false;
    const drained = gate.whenIdle().then(() => {
      idle = true;
    });
    // Still in-flight, so the drain promise has not resolved yet.
    await Promise.resolve();
    expect(idle).toBe(false);

    release();
    await inflight;
    await drained;
    expect(idle).toBe(true);
    expect(gate.inFlight).toBe(0);
  });

  it('drains the in-flight request while refusing new requests during shutdown', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const handler = async (): Promise<DaemonRunResult> => {
      resolveStarted();
      await held;
      return { exitCode: 0, stdout: 'drained\n', stderr: '' };
    };
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 4, queueMax: 10 },
      handlers: { search: handler, list: handler, stats: handler },
    });

    try {
      // A request is accepted and parked inside the handler (in-flight).
      const inflight = request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
      });
      await started;

      // Begin the same graceful drain the SIGINT/SIGTERM handler runs.
      const drainDone = gracefulDrain(daemon, 5000);

      // A NEW request arriving mid-drain is refused with 503 + Connection: close.
      const refused = await request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
      });
      expect(refused.statusCode).toBe(503);
      expect(refused.headers.connection).toBe('close');
      expect(JSON.parse(refused.body)).toMatchObject({ error: 'draining' });

      // The in-flight request is allowed to finish rather than being aborted.
      release();
      const completed = await inflight;
      expect(completed.statusCode).toBe(200);
      expect(JSON.parse(completed.body)).toMatchObject({ exitCode: 0, stdout: 'drained\n' });

      // Drain completes and the server is stopped (no longer accepting).
      await drainDone;
      expect(daemon.server.listening).toBe(false);
    } finally {
      release();
      await daemon.stop();
    }
  });

  it('force-stops after the drain timeout when a request will not finish', async () => {
    const held = new Promise<void>(() => {
      // Never resolves — simulates a wedged request.
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const handler = async (): Promise<DaemonRunResult> => {
      resolveStarted();
      await held;
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 1, queueMax: 0 },
      handlers: { search: handler, list: handler, stats: handler },
    });

    // Park a request that never completes.
    void request(daemon.url, {
      method: 'POST',
      path: '/v1/run',
      body: { command: 'search', args: ['q'] },
    }).catch(() => undefined);
    await started;

    // With a tiny drain budget, gracefulDrain must not hang on the wedged
    // request — it stops the server once the bounded wait elapses.
    const before = Date.now();
    await gracefulDrain(daemon, 50);
    expect(Date.now() - before).toBeLessThan(5000);
    expect(daemon.admission.inFlight).toBe(1); // request still wedged, but we moved on
    expect(daemon.server.listening).toBe(false);
  });

  it('clamps oversized drainTimeoutMs in gracefulDrain so setTimeout never overflows to 1ms (#1368)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const handler = async (): Promise<DaemonRunResult> => {
      resolveStarted();
      await held;
      return { exitCode: 0, stdout: 'drained-at-ceiling\n', stderr: '' };
    };
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 1, queueMax: 0 },
      handlers: { search: handler, list: handler, stats: handler },
    });

    try {
      const inflight = request(daemon.url, {
        method: 'POST',
        path: '/v1/run',
        body: { command: 'search', args: ['q'] },
      });
      await started;

      // Without clamping, 2^31 overflows Node's 32-bit setTimeout to 1ms and
      // prematurely aborts the in-flight request before 25ms elapses.
      const drainDone = gracefulDrain(daemon, 2_147_483_648);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(daemon.server.listening).toBe(true);
      expect(daemon.admission.inFlight).toBe(1);

      release();
      const completed = await inflight;
      expect(completed.statusCode).toBe(200);
      expect(JSON.parse(completed.body)).toMatchObject({
        exitCode: 0,
        stdout: 'drained-at-ceiling\n',
      });
      await drainDone;
      expect(daemon.server.listening).toBe(false);
    } finally {
      release();
      await daemon.stop();
    }
  });
});

describe('appendDaemonAdmissionMetrics', () => {
  it('splices admission metrics ahead of the OpenMetrics EOF terminator', () => {
    const body = '# TYPE kb_server_uptime_ms gauge\nkb_server_uptime_ms 1\n# EOF\n';
    const out = appendDaemonAdmissionMetrics(body, { inFlight: 3, rejectedTotal: 7 });
    expect(out).toContain('kb_server_uptime_ms 1');
    expect(out).toContain('kb_daemon_inflight 3');
    expect(out).toContain('kb_daemon_rejected_total 7');
    expect(out.endsWith('# EOF\n')).toBe(true);
    // The EOF terminator stays last.
    expect(out.indexOf('kb_daemon_inflight')).toBeLessThan(out.indexOf('# EOF'));
  });

  it('appends a terminator when the body has none', () => {
    const out = appendDaemonAdmissionMetrics('custom 1\n', { inFlight: 0, rejectedTotal: 0 });
    expect(out).toContain('custom 1');
    expect(out).toContain('kb_daemon_inflight 0');
  });
});

function sampleKbStatsPayload(): KbStatsPayload {
  return {
    knowledge_bases: {
      alpha: {
        file_count: 1,
        chunk_count: 2,
        total_bytes_indexed: 3,
        last_updated_at: null,
      },
    },
    quarantined: {},
    filesystem: {
      enumeration_failures: { failure_count: 0, failures: [] },
    },
    embedding: {
      provider: 'huggingface',
      model: 'BAAI/bge-small-en-v1.5',
      dim: 384,
    },
    index_path: '/tmp/faiss',
    last_index_update: {
      status: 'never_run',
      scope: null,
      model_id: 'huggingface__BAAI-bge-small-en-v1.5',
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
      version: '0.0.0-test',
      uptime_ms: 1,
    },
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

describe('kb serve metrics formatting', () => {
  it('formats the default kb stats daemon result as OpenMetrics text', () => {
    const payload = sampleKbStatsPayload();

    const text = formatStatsRunResultAsOpenMetrics({
      exitCode: 0,
      stdout: JSON.stringify(payload),
      stderr: '',
    });

    expect(text).toContain('kb_knowledge_base_chunks{kb="alpha"} 2');
    expect(text).toContain('# TYPE kb_query_cache_hits counter');
    expect(text).toContain('kb_query_cache_hits_total 0');
    expect(text.endsWith('# EOF\n')).toBe(true);
  });

  it('surfaces kb stats failures from the default metrics path', () => {
    expect(() => formatStatsRunResultAsOpenMetrics({
      exitCode: 1,
      stdout: '',
      stderr: 'stats unavailable\n',
    })).toThrow('stats unavailable');
  });

  it('serves /metrics from the warm daemon command handlers, not a throwaway store (#878)', async () => {
    // Before #878, the default /metrics handler built a fresh
    // createDaemonCommandHandlers() per scrape (reloading FAISS + re-walking the
    // corpus each time). It must now reuse the daemon's warm `handlers`, so the
    // injected stats spy is what answers each scrape.
    const stats = jest.fn(async (..._args: any[]) => ({
      exitCode: 0,
      stdout: JSON.stringify(sampleKbStatsPayload()),
      stderr: '',
    }));
    const handlers: DaemonCommandHandlers = {
      search: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      list: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
      stats,
    };
    const previousMetricsExport = process.env.KB_METRICS_EXPORT;
    process.env.KB_METRICS_EXPORT = 'on';
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: 0, warm: false, handlers });
    try {
      const first = await request(daemon.url, { path: '/metrics' });
      const second = await request(daemon.url, { path: '/metrics' });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(first.body).toContain('kb_knowledge_base_chunks{kb="alpha"} 2');
      // The live admission gauges are still spliced in per scrape.
      expect(first.body).toContain('kb_daemon_inflight');
      expect(stats).toHaveBeenCalledTimes(2);
      expect(stats).toHaveBeenNthCalledWith(1, ['--format=json']);
    } finally {
      await daemon.stop();
      if (previousMetricsExport === undefined) delete process.env.KB_METRICS_EXPORT;
      else process.env.KB_METRICS_EXPORT = previousMetricsExport;
    }
  });
});

describe('kb serve status', () => {
  const originalDaemonUrl = process.env.KB_DAEMON_URL;

  afterEach(() => {
    if (originalDaemonUrl === undefined) delete process.env.KB_DAEMON_URL;
    else process.env.KB_DAEMON_URL = originalDaemonUrl;
  });

  async function captureStatus(args: string[]): Promise<{ code: number; stdout: string }> {
    const chunks: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(String(chunk));
      const callback = rest.find((arg): arg is (err?: Error) => void => typeof arg === 'function');
      if (callback) callback();
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runServeStatus(args);
      return { code, stdout: chunks.join('') };
    } finally {
      process.stdout.write = originalWrite;
    }
  }

  it('reports a reachable daemon with its lifecycle details', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      warm: true,
      handlers: {
        search: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        list: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        stats: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        prewarm: async () => ({ modelId: 'ollama__nomic', lexicalKbs: 2 }),
      },
    });
    process.env.KB_DAEMON_URL = daemon.url.href;
    try {
      const result = await captureStatus([]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('daemon running');
      expect(result.stdout).toContain(`pid:          ${process.pid}`);
      expect(result.stdout).toContain('ownership:    manual');
      expect(result.stdout).toContain('commands:     search, list, stats');
      expect(result.stdout).toContain('prewarm:      ready (ollama__nomic, lexical_kbs=2)');
    } finally {
      await daemon.stop();
    }
  });

  it('reports admission load on the status line', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 8, queueMax: 128 },
    });
    process.env.KB_DAEMON_URL = daemon.url.href;
    try {
      const result = await captureStatus([]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(
        '  load:         0 in-flight, 0 rejected (cap 8, queue 128)',
      );
    } finally {
      await daemon.stop();
    }
  });

  it('prints the running build version and short commit on the status line (#1020)', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      buildInfo: { version: '2.5.0', commit: 'abcdef0123456789abcdef' },
    });
    process.env.KB_DAEMON_URL = daemon.url.href;
    try {
      const result = await captureStatus([]);
      expect(result.code).toBe(0);
      // Commit is abbreviated to 12 chars for display; the full SHA stays in --json.
      expect(result.stdout).toContain('  build:        2.5.0 (abcdef012345)');
    } finally {
      await daemon.stop();
    }
  });

  it('renders a non-hex commit sentinel verbatim on the status line (#1020)', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      buildInfo: { version: 'unknown', commit: 'unknown' },
    });
    process.env.KB_DAEMON_URL = daemon.url.href;
    try {
      const result = await captureStatus([]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('  build:        unknown (unknown)');
    } finally {
      await daemon.stop();
    }
  });

  it('emits a machine-readable envelope with --json', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      admission: { maxConcurrency: 8, queueMax: 128 },
      buildInfo: { version: '2.5.0', commit: 'abcdef0123456789abcdef' },
    });
    process.env.KB_DAEMON_URL = daemon.url.href;
    try {
      const result = await captureStatus(['--json']);
      expect(result.code).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({
        reachable: true,
        url: daemon.url.href,
        daemon: {
          status: 'ok',
          commands: ['search', 'list', 'stats'],
          admission: {
            in_flight: 0,
            rejected_total: 0,
            max_concurrency: 8,
            queue_max: 128,
            closed: false,
          },
          // Full, unabbreviated commit is preserved in the machine-readable form.
          build: { version: '2.5.0', commit: 'abcdef0123456789abcdef' },
        },
      });
    } finally {
      await daemon.stop();
    }
  });

  it('exits 3 and reports when no daemon is reachable', async () => {
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: 0 });
    const url = daemon.url.href;
    await daemon.stop();
    process.env.KB_DAEMON_URL = url;

    const result = await captureStatus([]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain(`no daemon reachable at ${url}`);

    const jsonResult = await captureStatus(['--json']);
    expect(jsonResult.code).toBe(3);
    expect(JSON.parse(jsonResult.stdout)).toEqual({ reachable: false, url });
  });

  it('rejects unknown arguments with exit code 2', async () => {
    const result = await captureStatus(['--bogus']);
    expect(result.code).toBe(2);
  });

  it('--quiet drops the "start one with" hint when unreachable (#739)', async () => {
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: 0 });
    const url = daemon.url.href;
    await daemon.stop();
    process.env.KB_DAEMON_URL = url;

    const chunks: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(String(chunk));
      const callback = rest.find((arg): arg is (err?: Error) => void => typeof arg === 'function');
      if (callback) callback();
      return true;
    }) as typeof process.stdout.write;
    let code: number;
    try {
      code = await runServeStatus([], 'quiet');
    } finally {
      process.stdout.write = originalWrite;
    }
    const stdout = chunks.join('');
    expect(code).toBe(3);
    expect(stdout).toContain(`no daemon reachable at ${url}`);
    expect(stdout).not.toContain('start one with');
  });
});

describe('kb serve daemon socket hardening (issue #1029)', () => {
  it('resolveDaemonHttpLimits fills unset fields with safe defaults', () => {
    expect(resolveDaemonHttpLimits()).toEqual({
      requestTimeoutMs: DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
      headersTimeoutMs: DEFAULT_DAEMON_HEADERS_TIMEOUT_MS,
      keepAliveTimeoutMs: DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS,
      maxConnections: DEFAULT_DAEMON_MAX_CONNECTIONS,
    });
  });

  it('resolveDaemonHttpLimits honours per-field overrides', () => {
    expect(resolveDaemonHttpLimits({ requestTimeoutMs: 11, maxConnections: 3 })).toEqual({
      requestTimeoutMs: 11,
      headersTimeoutMs: DEFAULT_DAEMON_HEADERS_TIMEOUT_MS,
      keepAliveTimeoutMs: DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS,
      maxConnections: 3,
    });
  });

  it('applies the safe defaults to the listening daemon server', async () => {
    const daemon = await startDaemonServer({ port: 0, idleTimeoutMs: 0 });
    try {
      expect(daemon.server.requestTimeout).toBe(DEFAULT_DAEMON_REQUEST_TIMEOUT_MS);
      expect(daemon.server.headersTimeout).toBe(DEFAULT_DAEMON_HEADERS_TIMEOUT_MS);
      expect(daemon.server.keepAliveTimeout).toBe(DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS);
      expect(daemon.server.maxConnections).toBe(DEFAULT_DAEMON_MAX_CONNECTIONS);
    } finally {
      await daemon.stop();
    }
  });

  it('reflects explicit httpLimits on the listening daemon server', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      httpLimits: {
        requestTimeoutMs: 33_333,
        headersTimeoutMs: 4_444,
        keepAliveTimeoutMs: 1_234,
        maxConnections: 5,
      },
    });
    try {
      expect(daemon.server.requestTimeout).toBe(33_333);
      expect(daemon.server.headersTimeout).toBe(4_444);
      expect(daemon.server.keepAliveTimeout).toBe(1_234);
      expect(daemon.server.maxConnections).toBe(5);
    } finally {
      await daemon.stop();
    }
  });

  it('leaves the daemon connection count uncapped when maxConnections is 0', async () => {
    const daemon = await startDaemonServer({
      port: 0,
      idleTimeoutMs: 0,
      httpLimits: { maxConnections: 0 },
    });
    try {
      expect(daemon.server.maxConnections).not.toBe(0);
    } finally {
      await daemon.stop();
    }
  });
});

describe('kb serve stop (issue #1134)', () => {
  const localEndpoint = { url: new URL('http://127.0.0.1:17799/') };

  async function captureStop(
    args: string[],
    deps: ServeStopDeps,
    verbosity: Parameters<typeof runServeStop>[1] = 'normal',
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    const sink = (store: string[]) => ((chunk: unknown, ...rest: unknown[]) => {
      store.push(String(chunk));
      const callback = rest.find((arg): arg is (e?: Error) => void => typeof arg === 'function');
      if (callback) callback();
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = sink(out);
    process.stderr.write = sink(err);
    try {
      const code = await runServeStop(args, verbosity, {
        endpointFromEnv: () => localEndpoint,
        ...deps,
      });
      return { code, stdout: out.join(''), stderr: err.join('') };
    } finally {
      process.stdout.write = originalOut;
      process.stderr.write = originalErr;
    }
  }

  const healthy: DaemonHealth = { status: 'ok', pid: 4242, url: localEndpoint.url.href };

  it('signals SIGTERM to the reported pid and confirms /health went quiet', async () => {
    const kill = jest.fn();
    // First fetch is the preflight; the second poll sees the daemon gone.
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce(healthy)
      .mockResolvedValueOnce(null);
    const result = await captureStop([], {
      fetchHealth,
      kill,
      isPidAlive: () => true,
    });
    expect(result.code).toBe(0);
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(result.stdout).toContain('stopped daemon (pid 4242)');
  });

  it('emits a machine-readable stop envelope with --json', async () => {
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce(healthy)
      .mockResolvedValueOnce(null);
    const result = await captureStop(['--json'], {
      fetchHealth,
      kill: jest.fn(),
      isPidAlive: () => true,
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      stopped: true,
      pid: 4242,
      url: localEndpoint.url.href,
    });
  });

  it('--quiet suppresses the confirmation line but still exits 0', async () => {
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce(healthy)
      .mockResolvedValueOnce(null);
    const result = await captureStop([], {
      fetchHealth,
      kill: jest.fn(),
      isPidAlive: () => true,
    }, 'quiet');
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('exits 3 and reports when no daemon is running', async () => {
    const kill = jest.fn();
    const result = await captureStop([], {
      fetchHealth: async () => null,
      kill,
    });
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('no daemon running');
    expect(kill).not.toHaveBeenCalled();
  });

  it('exits 3 with a reachable:false envelope under --json when nothing runs', async () => {
    const result = await captureStop(['--json'], {
      fetchHealth: async () => null,
      kill: jest.fn(),
    });
    expect(result.code).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual({
      stopped: false,
      reachable: false,
      url: localEndpoint.url.href,
    });
  });

  it('rejects unknown arguments with exit code 2', async () => {
    const kill = jest.fn();
    const result = await captureStop(['--bogus'], { fetchHealth: async () => healthy, kill });
    expect(result.code).toBe(2);
    expect(kill).not.toHaveBeenCalled();
  });

  it('refuses to signal a non-local daemon URL (exit 2, no signal)', async () => {
    const kill = jest.fn();
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>();
    const result = await captureStop([], {
      endpointFromEnv: () => ({ url: new URL('http://10.1.2.3:17799/') }),
      fetchHealth,
      kill,
    });
    expect(result.code).toBe(2);
    expect(kill).not.toHaveBeenCalled();
    // Never even probes /health for a daemon it cannot safely signal.
    expect(fetchHealth).not.toHaveBeenCalled();
    expect(result.stderr).toContain('refusing to signal a non-local daemon');
  });

  it('signals a Unix-domain socket daemon (treated as local)', async () => {
    const kill = jest.fn();
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce({ status: 'ok', pid: 77 })
      .mockResolvedValueOnce(null);
    const result = await captureStop([], {
      endpointFromEnv: () => ({ url: new URL('unix:///tmp/kb.sock'), socketPath: '/tmp/kb.sock' }),
      fetchHealth,
      kill,
      isPidAlive: () => true,
    });
    expect(result.code).toBe(0);
    expect(kill).toHaveBeenCalledWith(77, 'SIGTERM');
  });

  it('exits 1 when the daemon reports no usable pid', async () => {
    const kill = jest.fn();
    const result = await captureStop([], {
      fetchHealth: async () => ({ status: 'ok' }),
      kill,
    });
    expect(result.code).toBe(1);
    expect(kill).not.toHaveBeenCalled();
    expect(result.stderr).toContain('did not report a usable pid');
  });

  it('exits 1 when the reported pid is not a live local process', async () => {
    const kill = jest.fn();
    const result = await captureStop([], {
      fetchHealth: async () => healthy,
      kill,
      isPidAlive: () => false,
    });
    expect(result.code).toBe(1);
    expect(kill).not.toHaveBeenCalled();
    expect(result.stderr).toContain('not a live local process');
  });

  it('exits 1 when the daemon /health payload is unusable', async () => {
    const kill = jest.fn();
    const result = await captureStop([], {
      fetchHealth: async () => {
        throw new Error('daemon /health returned a non-object payload');
      },
      kill,
    });
    expect(result.code).toBe(1);
    expect(kill).not.toHaveBeenCalled();
  });

  it('treats ESRCH on signal as an already-stopped daemon (exit 0)', async () => {
    const kill = jest.fn(() => {
      const err = new Error('kill ESRCH') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    });
    const result = await captureStop([], {
      fetchHealth: async () => healthy,
      kill,
      isPidAlive: () => true,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('stopped daemon (pid 4242)');
  });

  it('exits 1 when signalling fails for another reason (e.g. EPERM)', async () => {
    const kill = jest.fn(() => {
      const err = new Error('kill EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    const result = await captureStop([], {
      fetchHealth: async () => healthy,
      kill,
      isPidAlive: () => true,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('failed to signal daemon pid 4242');
  });

  it('exits 1 when the daemon stays reachable past the stop deadline', async () => {
    let clock = 0;
    const kill = jest.fn();
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>().mockResolvedValue(healthy);
    const result = await captureStop([], {
      fetchHealth,
      kill,
      isPidAlive: () => true,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      timeoutMs: 300,
      pollIntervalMs: 100,
    });
    expect(result.code).toBe(1);
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(result.stderr).toContain('still reachable');
    // 1 preflight + 3 polls at t=0,100,200 before the t=300 deadline: the loop
    // spans the whole budget rather than giving up after the signal.
    expect(fetchHealth).toHaveBeenCalledTimes(4);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'exits 1 without signalling when the reported pid is invalid (%p)',
    async (pid) => {
      const kill = jest.fn();
      const result = await captureStop([], {
        fetchHealth: async () => ({ status: 'ok', pid: pid as number }),
        kill,
        isPidAlive: () => true,
      });
      // Guards pid <= 0 / non-integer so `process.kill(0)` or `kill(-1)` can
      // never fan a signal out to a whole process group.
      expect(result.code).toBe(1);
      expect(kill).not.toHaveBeenCalled();
      expect(result.stderr).toContain('did not report a usable pid');
    },
  );

  it.each(['localhost', '[::1]'])(
    'treats loopback host %s as local and signals it',
    async (hostname) => {
      const kill = jest.fn();
      const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
        .mockResolvedValueOnce({ status: 'ok', pid: 55 })
        .mockResolvedValueOnce(null);
      const result = await captureStop([], {
        endpointFromEnv: () => ({ url: new URL(`http://${hostname}:17799/`) }),
        fetchHealth,
        kill,
        isPidAlive: () => true,
      });
      expect(result.code).toBe(0);
      expect(kill).toHaveBeenCalledWith(55, 'SIGTERM');
    },
  );

  it.each(['localhost.evil.com', '127.0.0.1.evil.com', '0.0.0.0', '10.0.0.4'])(
    'refuses a non-loopback host %s (exit 2, no signal, no probe)',
    async (hostname) => {
      const kill = jest.fn();
      const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>();
      const result = await captureStop([], {
        endpointFromEnv: () => ({ url: new URL(`http://${hostname}:17799/`) }),
        fetchHealth,
        kill,
        isPidAlive: () => true,
      });
      expect(result.code).toBe(2);
      expect(kill).not.toHaveBeenCalled();
      expect(fetchHealth).not.toHaveBeenCalled();
    },
  );

  it('exits 2 when the endpoint cannot be resolved from the environment', async () => {
    const kill = jest.fn();
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>();
    const result = await captureStop([], {
      endpointFromEnv: () => {
        throw new Error('invalid KB_DAEMON_PORT: nope');
      },
      fetchHealth,
      kill,
    });
    expect(result.code).toBe(2);
    expect(kill).not.toHaveBeenCalled();
    expect(fetchHealth).not.toHaveBeenCalled();
    expect(result.stderr).toContain('invalid KB_DAEMON_PORT');
  });

  it('keeps polling after a transient probe error, then reports the stop', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce(healthy) // preflight
      .mockRejectedValueOnce(new Error('daemon /health returned a non-object payload')) // transient
      .mockResolvedValueOnce(null); // gone
    const result = await captureStop([], {
      fetchHealth,
      kill: jest.fn(),
      isPidAlive: () => true,
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      timeoutMs: 5000,
      pollIntervalMs: 100,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('stopped daemon (pid 4242)');
    // One sleep between the transient failure and the poll that saw it gone.
    expect(sleeps).toEqual([100]);
  });

  it('emits the stop envelope even when --json and --quiet are combined', async () => {
    const fetchHealth = jest.fn<() => Promise<DaemonHealth | null>>()
      .mockResolvedValueOnce(healthy)
      .mockResolvedValueOnce(null);
    const result = await captureStop(['--json'], {
      fetchHealth,
      kill: jest.fn(),
      isPidAlive: () => true,
    }, 'quiet');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      stopped: true,
      pid: 4242,
      url: localEndpoint.url.href,
    });
  });
});

describe('kb serve stop end-to-end against a real daemon (issue #1134)', () => {
  const originalSocket = process.env.KB_DAEMON_SOCKET;
  const originalUrl = process.env.KB_DAEMON_URL;

  afterEach(() => {
    if (originalSocket === undefined) delete process.env.KB_DAEMON_SOCKET;
    else process.env.KB_DAEMON_SOCKET = originalSocket;
    if (originalUrl === undefined) delete process.env.KB_DAEMON_URL;
    else process.env.KB_DAEMON_URL = originalUrl;
  });

  it('SIGTERM-drains a spawned daemon so /health becomes unreachable', async () => {
    const cliPath = path.join(process.cwd(), 'build', 'cli.js');
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-serve-stop-'));
    const socketPath = path.join(dir, 'kb.sock');
    const child = spawn(
      'node',
      [cliPath, 'serve', `--socket=${socketPath}`, '--idle-timeout-ms=0', '--quiet'],
      {
        env: { PATH: process.env.PATH ?? '', KB_LOG_FORMAT: 'text', KB_DAEMON_SOCKET: socketPath },
        stdio: 'ignore',
      },
    );
    child.on('error', () => undefined);
    // Record how the child actually terminated so we can prove it exited on its
    // own (graceful SIGTERM drain), not because the test force-killed it.
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    // A stopped daemon unlinks its Unix socket, so a probe then fails with
    // ENOENT; treat that (like a refused connection) as "not reachable".
    const probe = async (): Promise<DaemonHealth | null> => {
      try {
        return await tryFetchDaemonHealth({ env: process.env });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw err;
      }
    };

    delete process.env.KB_DAEMON_URL;
    process.env.KB_DAEMON_SOCKET = socketPath;
    try {
      // Wait for the daemon to come up and answer /health over the socket.
      const ready = await waitFor(async () => (await probe()) !== null, 10_000);
      expect(ready).toBe(true);

      const code = await runServeStop([], 'quiet');
      expect(code).toBe(0);

      // Acceptance: /health is unreachable after a graceful stop.
      expect(await probe()).toBeNull();

      // The daemon drained and exited of its own accord on SIGTERM — `kb serve`
      // returns 0 on a clean stop, and it unlinks its socket on the way out. A
      // SIGKILL-style implementation would leave a non-null signal here.
      const outcome = await exited;
      expect(outcome).toEqual({ code: 0, signal: null });
      await expect(fsp.stat(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('exits 3 (nothing to stop) when the configured socket has no daemon', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-serve-stop-none-'));
    const socketPath = path.join(dir, 'missing.sock');
    delete process.env.KB_DAEMON_URL;
    process.env.KB_DAEMON_SOCKET = socketPath;
    try {
      // No injected deps: this drives the real probe, whose ENOENT handling maps
      // the missing socket to "no daemon" (exit 3) rather than a protocol error.
      const code = await runServeStop([], 'quiet');
      expect(code).toBe(3);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('kb serve dispatch (issue #1134)', () => {
  it('routes `serve stop` through runServe and honours its arg parsing', async () => {
    const originalErr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      // An unknown `stop` flag exits 2 — proof the dispatch reached runServeStop
      // (and did not fall through to the daemon-start path).
      const code = await runServe(['stop', '--definitely-not-a-flag']);
      expect(code).toBe(2);
    } finally {
      process.stderr.write = originalErr;
    }
  });
});

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs = 100,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
