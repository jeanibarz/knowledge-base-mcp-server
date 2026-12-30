// src/transport/http.test.ts
//
// Stage 2 of RFC 008 / issue #48: streamable HTTP in stateful mode.

import * as http from 'node:http';
import * as net from 'node:net';
import { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  DEFAULT_MCP_HEADERS_TIMEOUT_MS,
  DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_MCP_MAX_CONNECTIONS,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  type AuthBackoffConfig,
} from '../transport-config.js';
import type { ReadinessPayload } from '../transport-readiness.js';
import { StreamableHttpHost } from './http.js';

const VALID_TOKEN = 'a-very-secret-token-for-test-use-only';

function freshFactory(): () => McpServer {
  return () => {
    const server = new McpServer({ name: 'kb-http-test', version: '0.0.0-test' });
    const registerTool = server.tool.bind(server) as unknown as (
      name: string,
      description: string,
      shape: z.ZodRawShape,
      cb: (args: { text: string }) => Promise<{ content: { type: 'text'; text: string }[] }>,
    ) => void;
    registerTool('echo', 'Echoes the supplied text', { text: z.string() }, async ({ text }) => ({
      content: [{ type: 'text', text }],
    }));
    return server;
  };
}

async function startHost(opts: {
  authToken?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  authBackoff?: AuthBackoffConfig;
  maxSessions?: number;
  sessionIdleTimeoutMs?: number;
  createMcpServer?: () => McpServer;
  metricsExporter?: () => Promise<string>;
  readinessProbe?: () => Promise<ReadinessPayload>;
  readinessTimeoutMs?: number;
}): Promise<{ host: StreamableHttpHost; port: number; stop: () => Promise<void> }> {
  const host = new StreamableHttpHost({
    config: {
      transport: 'http',
      port: 0,
      bindAddr: '127.0.0.1',
      authToken: opts.authToken ?? VALID_TOKEN,
      allowedOrigins: opts.allowedOrigins ?? [],
      allowedHosts: opts.allowedHosts,
      authBackoff: opts.authBackoff,
      maxSessions: opts.maxSessions,
    },
    createMcpServer: opts.createMcpServer ?? freshFactory(),
    metricsExporter: opts.metricsExporter,
    readinessProbe: opts.readinessProbe,
    readinessTimeoutMs: opts.readinessTimeoutMs,
    sessionIdleTimeoutMs: opts.sessionIdleTimeoutMs,
  });
  const server = await host.start();
  const addr = server.address() as AddressInfo;
  return {
    host,
    port: addr.port,
    stop: () => host.stop(),
  };
}

interface RawResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function connectClient(port: number): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const client = new Client({ name: 'kb-http-test-client', version: '0.0.0-test' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      },
    },
  );
  await client.connect(transport);
  return { client, transport };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition was not met before ${timeoutMs}ms timeout`);
}

function sendMalformedHttpRequest(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write('not an HTTP request\r\n\r\n');
    });
    socket.on('data', () => {
      socket.destroy();
    });
    socket.on('close', () => resolve());
    socket.on('error', reject);
  });
}

function readyPayload(
  status: 'ok' | 'error',
  failingChecks: ReadinessPayload['failing_checks'] = [],
): ReadinessPayload {
  return {
    status,
    checks: [
      {
        name: 'active_model',
        status: failingChecks.includes('active_model') ? 'error' : 'ok',
      },
      {
        name: 'index',
        status: failingChecks.includes('index') ? 'error' : 'ok',
      },
      {
        name: 'backend',
        status: failingChecks.includes('backend') ? 'error' : 'ok',
      },
    ],
    failing_checks: failingChecks,
  };
}

describe('StreamableHttpHost — endpoints', () => {
  let stop: (() => Promise<void>) | undefined;
  const originalMetricsExport = process.env.KB_METRICS_EXPORT;

  afterEach(async () => {
    if (stop) {
      await stop();
      stop = undefined;
    }
    if (originalMetricsExport === undefined) delete process.env.KB_METRICS_EXPORT;
    else process.env.KB_METRICS_EXPORT = originalMetricsExport;
  });

  it('GET /health returns 200 JSON {"status":"ok"} without auth', async () => {
    const started = await startHost({});
    stop = started.stop;
    const res = await request(started.port, { path: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok' });
  });

  it('requires bearer auth for GET /ready', async () => {
    const started = await startHost({
      readinessProbe: async () => readyPayload('ok'),
    });
    stop = started.stop;

    const missing = await request(started.port, { path: '/ready' });
    expect(missing.statusCode).toBe(401);

    const wrong = await request(started.port, {
      path: '/ready',
      headers: { Authorization: 'Bearer not-the-real-token-not-the-real-tok' },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('rejects a same-length wrong bearer token on GET /ready (reaches the constant-time compare)', async () => {
    const started = await startHost({
      readinessProbe: async () => readyPayload('ok'),
    });
    stop = started.stop;

    // Equal length to VALID_TOKEN but one byte different, so it passes the fast
    // `provided.length !== authTokenBuf.length` guard in verifyBearer and
    // reaches `timingSafeEqual`. The other wrong-token cases differ in length
    // and never exercise the constant-time comparison, so a regression that
    // accepted any equal-length token would otherwise go undetected.
    const sameLengthWrong = `${VALID_TOKEN.slice(0, -1)}X`;
    expect(sameLengthWrong.length).toBe(VALID_TOKEN.length);
    expect(sameLengthWrong).not.toBe(VALID_TOKEN);
    const res = await request(started.port, {
      path: '/ready',
      headers: { Authorization: `Bearer ${sameLengthWrong}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('serves authenticated readiness JSON when model, index, and backend are ready', async () => {
    const started = await startHost({
      readinessProbe: async () => readyPayload('ok'),
    });
    stop = started.stop;

    const res = await request(started.port, {
      path: '/ready',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toEqual(readyPayload('ok'));
  });

  it('returns 503 readiness JSON with failing check names when a dependency is not ready', async () => {
    const started = await startHost({
      readinessProbe: async () => readyPayload('error', ['backend']),
    });
    stop = started.stop;

    const res = await request(started.port, {
      path: '/ready',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual(readyPayload('error', ['backend']));
  });

  it('#1121 — GET /ready fails fast with a bounded 503 when the probe exceeds the deadline', async () => {
    // A readiness probe that never resolves (simulating a cold/hung embedding
    // backend whose embedQuery is bounded only by the ~2min KB_EMBED_TIMEOUT_MS).
    const started = await startHost({
      readinessTimeoutMs: 80,
      readinessProbe: () => new Promise<ReadinessPayload>(() => {}),
    });
    stop = started.stop;

    const requestStart = Date.now();
    const res = await request(started.port, {
      path: '/ready',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    const elapsed = Date.now() - requestStart;

    expect(res.statusCode).toBe(503);
    // Well under KB_EMBED_TIMEOUT_MS; generous upper bound to avoid CI flakiness.
    expect(elapsed).toBeLessThan(2_000);
    const body = JSON.parse(res.body) as ReadinessPayload;
    expect(body.status).toBe('error');
    expect(body.failing_checks).toEqual(['active_model', 'index', 'backend']);
    expect(body.reason).toMatch(/deadline/i);

    // Acceptance: the inFlight slot is released once the deadline fires, so the
    // stuck probe does not count against the graceful-shutdown drain.
    expect(started.host.getRuntimeStats().in_flight_requests).toBe(0);
  });

  it('#1121 — a healthy probe under the deadline still returns ready', async () => {
    const started = await startHost({
      readinessTimeoutMs: 1_000,
      readinessProbe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return readyPayload('ok');
      },
    });
    stop = started.stop;

    const res = await request(started.port, {
      path: '/ready',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual(readyPayload('ok'));
    expect(started.host.getRuntimeStats().in_flight_requests).toBe(0);
  });

  it('applies the same origin gate to /ready as MCP routes', async () => {
    const started = await startHost({
      allowedOrigins: ['https://app.example'],
      readinessProbe: async () => readyPayload('ok'),
    });
    stop = started.stop;

    const res = await request(started.port, {
      path: '/ready',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        Origin: 'https://evil.example',
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it('serves authenticated OpenMetrics text at GET /metrics when enabled', async () => {
    process.env.KB_METRICS_EXPORT = 'on';
    const started = await startHost({
      metricsExporter: async () => '# TYPE kb_server_uptime_ms gauge\nkb_server_uptime_ms 5\n# EOF\n',
    });
    stop = started.stop;

    const unauthenticated = await request(started.port, { path: '/metrics' });
    expect(unauthenticated.statusCode).toBe(401);

    const authenticated = await request(started.port, {
      path: '/metrics',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(authenticated.statusCode).toBe(200);
    expect(authenticated.headers['content-type']).toMatch(/openmetrics-text/);
    expect(authenticated.body).toContain('kb_server_uptime_ms 5');
  });

  it('request without Authorization gets 401 with WWW-Authenticate', async () => {
    const started = await startHost({});
    stop = started.stop;
    const res = await request(started.port, { method: 'POST', path: '/mcp' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
  });

  it('returns Retry-After when repeated failed auth enters backoff', async () => {
    const started = await startHost({
      authBackoff: {
        failureThreshold: 1,
        backoffMs: 1_000,
        maxEntries: 4,
      },
    });
    stop = started.stop;

    const first = await request(started.port, { method: 'POST', path: '/mcp' });
    expect(first.statusCode).toBe(401);
    expect(first.headers['retry-after']).toBe('1');

    const blocked = await request(started.port, { method: 'POST', path: '/mcp' });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('1');
    expect(blocked.body).toBe('Too Many Authentication Attempts');

    const authenticated = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(authenticated.statusCode).toBe(400);
    expect(authenticated.body).toContain('Parse error');
  });

  it('exposes process-lifetime HTTP transport counters', async () => {
    const started = await startHost({
      allowedOrigins: ['https://app.example'],
    });
    stop = started.stop;

    const initial = started.host.getRuntimeStats();
    expect(initial).toMatchObject({
      transport: 'http',
      sessions_opened: 0,
      sessions_closed: 0,
      current_sessions: 0,
      in_flight_requests: 0,
      requests_total: 0,
      auth_failures: 0,
      origin_denials: 0,
      host_denials: 0,
      last_error: null,
    });

    await request(started.port, { path: '/health' });
    await request(started.port, { method: 'POST', path: '/mcp' });
    await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        Origin: 'https://evil.example',
      },
    });

    const { client, transport } = await connectClient(started.port);
    await expect(client.listTools()).resolves.toEqual(
      expect.objectContaining({ tools: expect.any(Array) }),
    );
    await waitFor(() => started.host.sessionCount === 1);
    await transport.terminateSession();
    await client.close();
    await waitFor(() => started.host.sessionCount === 0, 20000);

    await sendMalformedHttpRequest(started.port);
    await waitFor(() => started.host.getRuntimeStats().last_error !== null);

    const stats = started.host.getRuntimeStats();
    expect(stats.transport).toBe('http');
    expect(stats.sessions_opened).toBe(1);
    expect(stats.sessions_closed).toBe(1);
    expect(stats.current_sessions).toBe(0);
    expect(stats.in_flight_requests).toBe(0);
    expect(stats.requests_total).toBeGreaterThanOrEqual(4);
    expect(stats.response_status_buckets['2xx']).toBeGreaterThanOrEqual(2);
    expect(stats.response_status_buckets['4xx']).toBeGreaterThanOrEqual(2);
    expect(stats.auth_failures).toBe(1);
    expect(stats.origin_denials).toBe(1);
    expect(stats.host_denials).toBe(0);
    expect(stats.last_error?.message).toEqual(expect.any(String));

    // #892 — the per-status latency histogram is fed from the same request
    // finalize() path, so each status class' histogram count mirrors its
    // response-bucket counter and the totals reconcile with requests_total.
    const durations = stats.request_duration_ms ?? {};
    let histogramTotal = 0;
    for (const bucket of ['1xx', '2xx', '3xx', '4xx', '5xx'] as const) {
      const row = durations[bucket];
      const observed = row?.count ?? 0;
      expect(observed).toBe(stats.response_status_buckets[bucket]);
      histogramTotal += observed;
      if (row !== undefined) {
        // Every recorded request lands in exactly one bucket, so the bucket
        // counts sum back to `count`, and the (real, non-negative) durations
        // accumulate into a finite `sum_ms` — a broken finalize() plumbing
        // (dropped/NaN duration) would violate one of these invariants.
        expect(row.buckets.reduce((a, b) => a + b, 0)).toBe(row.count);
        expect(Number.isFinite(row.sum_ms)).toBe(true);
        expect(row.sum_ms).toBeGreaterThanOrEqual(0);
      }
    }
    expect(histogramTotal).toBe(stats.requests_total);
    expect(durations['2xx']?.count).toBeGreaterThanOrEqual(2);
  });

  it('preflight OPTIONS from listed origin gets streamable HTTP CORS headers', async () => {
    const started = await startHost({
      allowedOrigins: ['http://localhost:5173'],
    });
    stop = started.stop;
    const res = await request(started.port, {
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-methods']).toMatch(/DELETE/);
    expect(res.headers['access-control-allow-headers']).toMatch(/Mcp-Session-Id/);
  });

  it('absent Mcp-Session-Id with non-initialize POST returns 400', async () => {
    const started = await startHost({});
    stop = started.stop;
    const res = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('No valid session id');
  });

  it('malformed JSON returns a JSON-RPC parse error instead of 500', async () => {
    const started = await startHost({});
    stop = started.stop;
    const res = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: '{"jsonrpc":"2.0",',
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe(-32700);
  });

  it('supports a stateful streamable HTTP session across multiple requests', async () => {
    const started = await startHost({});
    stop = started.stop;
    const { client, transport } = await connectClient(started.port);
    try {
      const sessionId = transport.sessionId;
      expect(sessionId).toMatch(UUID_REGEX);
      const first = await client.listTools();
      const second = await client.listTools();
      expect(first.tools.map((tool) => tool.name)).toContain('echo');
      expect(second.tools.map((tool) => tool.name)).toContain('echo');
      expect(transport.sessionId).toBe(sessionId);
    } finally {
      await client.close();
    }
  });

  it('second client initialize mints an independent session', async () => {
    const started = await startHost({});
    stop = started.stop;
    const first = await connectClient(started.port);
    const second = await connectClient(started.port);
    try {
      expect(first.transport.sessionId).toMatch(UUID_REGEX);
      expect(second.transport.sessionId).toMatch(UUID_REGEX);
      expect(second.transport.sessionId).not.toBe(first.transport.sessionId);
      await expect(first.client.listTools()).resolves.toEqual(
        expect.objectContaining({ tools: expect.any(Array) }),
      );
      await expect(second.client.listTools()).resolves.toEqual(
        expect.objectContaining({ tools: expect.any(Array) }),
      );
    } finally {
      await first.client.close();
      await second.client.close();
    }
  });

  it('keeps the session alive on client.close() without DELETE and cleans up on terminateSession() (#1516)', async () => {
    const started = await startHost({});
    stop = started.stop;
    const { client, transport } = await connectClient(started.port);
    await expect(client.listTools()).resolves.toEqual(
      expect.objectContaining({ tools: expect.any(Array) }),
    );
    await waitFor(() => started.host.sessionCount === 1);
    const sessionId = transport.sessionId!;
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started.host.sessionCount).toBe(1);
    const del = await request(started.port, {
      method: 'DELETE',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Mcp-Session-Id': sessionId,
      },
    });
    expect(del.statusCode).toBe(200);
    await waitFor(() => started.host.sessionCount === 0, 20000);
  });

  it('keeps the session alive when DELETE /mcp is rejected with HTTP 400 (#1571)', async () => {
    const started = await startHost({});
    stop = started.stop;
    const { client, transport } = await connectClient(started.port);
    try {
      await waitFor(() => started.host.sessionCount === 1);
      const sessionId = transport.sessionId!;
      const rejected = await request(started.port, {
        method: 'DELETE',
        path: '/mcp',
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          'Mcp-Session-Id': sessionId,
          'Mcp-Protocol-Version': '1999-01-01',
        },
      });
      expect(rejected.statusCode).toBe(400);
      expect(started.host.sessionCount).toBe(1);

      const ping = await request(started.port, {
        method: 'POST',
        path: '/mcp',
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Session-Id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
      });
      expect(ping.statusCode).toBe(200);
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close();
    }
  });

  // ---------------------------------------------------------------------
  // Issue #157 step 4 — host-owned warm-up fanout. Same shape as
  // SseHost.notify; tests directly populate the private sessions map so
  // the assertions don't need a live MCP roundtrip.
  // ---------------------------------------------------------------------

  it('notify is a no-op when no HTTP sessions are connected', async () => {
    const started = await startHost({});
    stop = started.stop;
    expect(started.host.sessionCount).toBe(0);
    await expect(started.host.notify('info', 'kb-test', 'hello')).resolves.toBeUndefined();
  });

  it('notify fans out sendLoggingMessage to every live session McpServer', async () => {
    const started = await startHost({});
    stop = started.stop;
    const sessionA = { sendLoggingMessage: jest.fn().mockResolvedValue(undefined) };
    const sessionB = { sendLoggingMessage: jest.fn().mockResolvedValue(undefined) };
    const sessions: Map<string, { transport: unknown; mcp: unknown }> =
      (started.host as unknown as { sessions: Map<string, { transport: unknown; mcp: unknown }> }).sessions;
    sessions.set('a', { transport: {}, mcp: sessionA });
    sessions.set('b', { transport: {}, mcp: sessionB });
    expect(started.host.sessionCount).toBe(2);

    await started.host.notify('info', 'kb-test', 'embedded 5/10 files');
    const expected = { level: 'info', logger: 'kb-test', data: 'embedded 5/10 files' };
    expect(sessionA.sendLoggingMessage).toHaveBeenCalledWith(expected);
    expect(sessionB.sendLoggingMessage).toHaveBeenCalledWith(expected);

    sessions.clear();
  });

  it('#796 notify filters each session by its logging/setLevel minimum', async () => {
    const started = await startHost({});
    stop = started.stop;
    const sessionA = { sendLoggingMessage: jest.fn().mockResolvedValue(undefined) };
    const sessionB = { sendLoggingMessage: jest.fn().mockResolvedValue(undefined) };
    const sessions: Map<string, { transport: unknown; mcp: unknown; minLevel?: string }> =
      (started.host as unknown as {
        sessions: Map<string, { transport: unknown; mcp: unknown; minLevel?: string }>;
      }).sessions;
    sessions.set('a', { transport: {}, mcp: sessionA });
    sessions.set('b', { transport: {}, mcp: sessionB });

    // Session A only wants warning and above; session B wants everything.
    expect(started.host.setSessionLevel('a', 'warning')).toBe(true);
    expect(started.host.setSessionLevel('b', 'debug')).toBe(true);

    await started.host.notify('info', 'kb-test', 'below A threshold');
    await started.host.notify('error', 'kb-test', 'above A threshold');

    // A: the info is dropped, only the error reaches it.
    expect(sessionA.sendLoggingMessage).toHaveBeenCalledTimes(1);
    expect(sessionA.sendLoggingMessage).toHaveBeenCalledWith({
      level: 'error',
      logger: 'kb-test',
      data: 'above A threshold',
    });
    // B: both notifications arrive.
    expect(sessionB.sendLoggingMessage).toHaveBeenCalledTimes(2);

    sessions.clear();
  });

  it('#796 setSessionLevel returns false for an unknown session', async () => {
    const started = await startHost({});
    stop = started.stop;
    expect(started.host.setSessionLevel('nope', 'error')).toBe(false);
  });

  it('notify swallows per-session errors so one bad client cannot poison the rest', async () => {
    const started = await startHost({});
    stop = started.stop;
    const happy = { sendLoggingMessage: jest.fn().mockResolvedValue(undefined) };
    const sad = {
      sendLoggingMessage: jest.fn().mockRejectedValue(new Error('client gone')),
    };
    const sessions: Map<string, { transport: unknown; mcp: unknown }> =
      (started.host as unknown as { sessions: Map<string, { transport: unknown; mcp: unknown }> }).sessions;
    sessions.set('happy', { transport: {}, mcp: happy });
    sessions.set('sad', { transport: {}, mcp: sad });

    await expect(
      started.host.notify('warning', 'kb-test', 'partial failure ok'),
    ).resolves.toBeUndefined();
    expect(happy.sendLoggingMessage).toHaveBeenCalled();
    expect(sad.sendLoggingMessage).toHaveBeenCalled();

    sessions.clear();
  });

  it('notifyResourceListChanged fans out to every live session McpServer', async () => {
    const started = await startHost({});
    stop = started.stop;
    const sessionA = { server: { sendResourceListChanged: jest.fn().mockResolvedValue(undefined) } };
    const sessionB = { server: { sendResourceListChanged: jest.fn().mockResolvedValue(undefined) } };
    const sessions: Map<string, { transport: unknown; mcp: unknown }> =
      (started.host as unknown as { sessions: Map<string, { transport: unknown; mcp: unknown }> }).sessions;
    sessions.set('a', { transport: {}, mcp: sessionA });
    sessions.set('b', { transport: {}, mcp: sessionB });

    await expect(started.host.notifyResourceListChanged()).resolves.toBeUndefined();
    expect(sessionA.server.sendResourceListChanged).toHaveBeenCalledTimes(1);
    expect(sessionB.server.sendResourceListChanged).toHaveBeenCalledTimes(1);

    sessions.clear();
  });

  it('notifyResourceListChanged no-ops when there are no live sessions', async () => {
    const started = await startHost({});
    stop = started.stop;

    await expect(started.host.notifyResourceListChanged()).resolves.toBeUndefined();
  });

  it('notifyResourceListChanged swallows per-session errors so one bad client cannot poison the rest', async () => {
    const started = await startHost({});
    stop = started.stop;
    const happy = { server: { sendResourceListChanged: jest.fn().mockResolvedValue(undefined) } };
    const sad = {
      server: { sendResourceListChanged: jest.fn().mockRejectedValue(new Error('client gone')) },
    };
    const sessions: Map<string, { transport: unknown; mcp: unknown }> =
      (started.host as unknown as { sessions: Map<string, { transport: unknown; mcp: unknown }> }).sessions;
    sessions.set('happy', { transport: {}, mcp: happy });
    sessions.set('sad', { transport: {}, mcp: sad });

    await expect(started.host.notifyResourceListChanged()).resolves.toBeUndefined();
    expect(happy.server.sendResourceListChanged).toHaveBeenCalledTimes(1);
    expect(sad.server.sendResourceListChanged).toHaveBeenCalledTimes(1);

    sessions.clear();
  });

  // ---------------------------------------------------------------------
  // Issue #750 — DNS-rebinding protection via Host-header allow-list.
  // ---------------------------------------------------------------------

  it('rejects a forged Host header with 403 when the allow-list is active', async () => {
    const started = await startHost({ allowedHosts: [`127.0.0.1:1`, 'localhost'] });
    stop = started.stop;
    expect(started.host.getRuntimeStats().host_denials).toBe(0);
    const res = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: 'attacker.example',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe('Host not allowed');
    expect(started.host.getRuntimeStats().host_denials).toBe(1);
  });

  it('accepts a request whose Host is on the allow-list', async () => {
    const started = await startHost({ allowedHosts: ['trusted.example'] });
    stop = started.stop;
    // Reaches auth (bad token -> 401) rather than the Host gate (403),
    // proving the Host check passed.
    const res = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: { Host: 'TRUSTED.example' },
    });
    expect(res.statusCode).toBe(401);
    expect(started.host.getRuntimeStats().host_denials).toBe(0);
  });

  it('rejects a request with no Host header when the allow-list is active', async () => {
    const started = await startHost({ allowedHosts: ['trusted.example'] });
    stop = started.stop;
    // Force an HTTP/1.0 request with no Host header via a raw socket; the
    // node http client always sets Host otherwise.
    const res = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: started.port }, () => {
        socket.write('POST /mcp HTTP/1.0\r\n\r\n');
      });
      const chunks: Buffer[] = [];
      socket.on('data', (c) => chunks.push(c));
      socket.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const statusLine = raw.split('\r\n', 1)[0] ?? '';
        const statusCode = Number(statusLine.split(' ')[1] ?? '0');
        const body = raw.slice(raw.indexOf('\r\n\r\n') + 4);
        resolve({ statusCode, body });
      });
      socket.on('error', reject);
    });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe('Host not allowed');
  });

  it('does not enforce Host validation when the allow-list is empty', async () => {
    const started = await startHost({});
    stop = started.stop;
    const res = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: { Host: 'anything.example' },
    });
    // No 403 Host gate; falls through to auth (missing token -> 401).
    expect(res.statusCode).toBe(401);
  });

  it('keeps /health reachable regardless of Host header', async () => {
    const started = await startHost({ allowedHosts: ['trusted.example'] });
    stop = started.stop;
    const res = await request(started.port, {
      path: '/health',
      headers: { Host: 'attacker.example' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok' });
  });

  it('keeps an active session alive when the optional GET /mcp SSE stream disconnects (#1516)', async () => {
    const started = await startHost({});
    stop = started.stop;
    const initRes = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'sse-disconnect-test', version: '1' },
        },
      }),
    });
    expect(initRes.statusCode).toBe(200);
    const sessionId = String(initRes.headers['mcp-session-id']);
    expect(started.host.sessionCount).toBe(1);

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: started.port,
          method: 'GET',
          path: '/mcp',
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            Accept: 'text/event-stream',
            'Mcp-Session-Id': sessionId,
          },
        },
        (res) => {
          expect(res.statusCode).toBe(200);
          res.destroy();
          resolve();
        },
      );
      req.on('error', reject);
      req.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started.host.sessionCount).toBe(1);

    const listRes = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.statusCode).toBe(200);
  });

  it('reclaims sessions abandoned without DELETE /mcp once the idle TTL elapses (#1516)', async () => {
    const started = await startHost({ maxSessions: 1, sessionIdleTimeoutMs: 120 });
    stop = started.stop;
    const { client } = await connectClient(started.port);
    await expect(client.listTools()).resolves.toEqual(
      expect.objectContaining({ tools: expect.any(Array) }),
    );
    await waitFor(() => started.host.sessionCount === 1);
    await client.close();

    // Still alive right after GET /mcp disconnects...
    expect(started.host.sessionCount).toBe(1);
    // ...and reclaimed once idle TTL expires, freeing the maxSessions=1 slot.
    await waitFor(() => started.host.sessionCount === 0, 2000);
    const second = await connectClient(started.port);
    try {
      await waitFor(() => started.host.sessionCount === 1);
      await second.transport.terminateSession();
      await waitFor(() => started.host.sessionCount === 0, 2000);
    } finally {
      await second.client.close();
    }
  });

  it('keeps an active session alive past the idle TTL while POST requests keep resetting it (#1516)', async () => {
    const started = await startHost({ sessionIdleTimeoutMs: 180 });
    stop = started.stop;
    const { client } = await connectClient(started.port);
    try {
      await waitFor(() => started.host.sessionCount === 1);
      for (let i = 0; i < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 90));
        await expect(client.listTools()).resolves.toEqual(
          expect.objectContaining({ tools: expect.any(Array) }),
        );
      }
      expect(started.host.sessionCount).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('rejects non-canonical Origin headers and echoes normalized Origin (#1516)', async () => {
    const started = await startHost({ allowedOrigins: ['https://allowed.example'] });
    stop = started.stop;
    for (const origin of [
      'https://allowed.example/evil',
      'https://user:pass@allowed.example',
      'https://allowed.example?x=1',
      'https://allowed.example#frag',
      'https://allowed.example:443',
      'https://allowed.example/',
    ]) {
      const res = await request(started.port, {
        method: 'OPTIONS',
        path: '/mcp',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }

    const ok = await request(started.port, {
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        Origin: 'HTTPS://ALLOWED.EXAMPLE',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(ok.statusCode).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe('https://allowed.example');
  });

  it('rejects malformed allowed origin "null" on both OPTIONS and POST (#1607)', async () => {
    const started = await startHost({ allowedOrigins: ['null'] });
    stop = started.stop;
    const preflight = await request(started.port, {
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        Origin: 'null',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(preflight.statusCode).toBe(403);
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    const post = await request(started.port, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Origin: 'null',
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(post.statusCode).toBe(403);
    expect(post.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('clamps sessionIdleTimeoutMs and readinessTimeoutMs above MAX_SETTIMEOUT_MS (#1607)', async () => {
    const started = await startHost({
      sessionIdleTimeoutMs: 2_147_483_648,
      readinessTimeoutMs: 2_147_483_648,
      readinessProbe: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { status: 'ok', checks: [], failing_checks: [] };
      },
    });
    stop = started.stop;
    const readyRes = await request(started.port, {
      method: 'GET',
      path: '/ready',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(readyRes.statusCode).toBe(200);

    const { client } = await connectClient(started.port);
    try {
      await waitFor(() => started.host.sessionCount === 1);
      await client.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(started.host.sessionCount).toBe(1);
    } finally {
      await client.close().catch(() => {});
    }
  });
});

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;


describe('StreamableHttpHost — session capacity', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => { await stop?.(); });

  const initialize = (port: number, headers: Record<string, string> = {}) => request(port, {
    method: 'POST', path: '/mcp',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cap-test', version: '1' } },
    }),
  });

  it('refuses excess sessions, keeps existing sessions usable, and frees capacity on DELETE', async () => {
    const factory = jest.fn(freshFactory());
    const started = await startHost({ maxSessions: 1, createMcpServer: factory });
    stop = started.stop;
    const { client, transport } = await connectClient(started.port);
    try {
      const refused = await initialize(started.port);
      expect(refused.statusCode).toBe(503);
      expect(refused.headers['retry-after']).toBe('1');
      expect(JSON.parse(refused.body).error.message).toContain('capacity');
      expect(factory).toHaveBeenCalledTimes(1);
      expect(started.host.getRuntimeStats().current_sessions).toBe(1);
      expect(await client.callTool({ name: 'echo', arguments: { text: 'still usable' } }))
        .toMatchObject({ content: [{ type: 'text', text: 'still usable' }] });
      await transport.terminateSession();
      await waitFor(() => started.host.sessionCount === 0);
      expect((await initialize(started.port)).statusCode).toBe(200);
      expect(started.host.sessionCount).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('reserves a slot while asynchronous initialization is still pending', async () => {
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const connecting = new Promise<void>((resolve) => { entered = resolve; });
    const server = freshFactory()();
    const connect = server.connect.bind(server);
    jest.spyOn(server, 'connect').mockImplementation(async (transport) => {
      entered();
      await pending;
      await connect(transport);
    });
    const factory = jest.fn(freshFactory()).mockImplementationOnce(() => server);
    const started = await startHost({ maxSessions: 1, createMcpServer: factory });
    stop = started.stop;
    const first = initialize(started.port);
    try {
      await connecting;
      expect(started.host.sessionCount).toBe(0);
      const results = await Promise.all(Array.from({ length: 3 }, () => initialize(started.port)));
      expect(results.map((r) => r.statusCode)).toEqual([503, 503, 503]);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      resume();
      expect((await first).statusCode).toBe(200);
    }
    expect(started.host.getRuntimeStats().current_sessions).toBe(1);
  });

  it.each(['factory', 'connect', 'request'] as const)('releases failed %s initialization capacity', async (failure) => {
    const firstServer = freshFactory()();
    const close = jest.spyOn(firstServer, 'close');
    if (failure === 'connect') jest.spyOn(firstServer, 'connect').mockRejectedValueOnce(new Error('connect failed'));
    const factory = jest.fn(freshFactory()).mockImplementationOnce(() => {
      if (failure === 'factory') throw new Error('factory failed');
      return firstServer;
    });
    const started = await startHost({ maxSessions: 1, createMcpServer: factory });
    stop = started.stop;
    const failed = await initialize(started.port, failure === 'request' ? { Accept: 'application/json' } : {});
    expect(failed.statusCode).toBe(failure === 'request' ? 406 : 500);
    expect(started.host.sessionCount).toBe(0);
    if (failure !== 'factory') expect(close).toHaveBeenCalled();
    expect((await initialize(started.port)).statusCode).toBe(200);
    expect(started.host.sessionCount).toBe(1);
  });

  it.each([undefined, 0])('leaves sessions unbounded with maxSessions=%s', async (maxSessions) => {
    const started = await startHost({ maxSessions });
    stop = started.stop;
    const responses = await Promise.all(Array.from({ length: 3 }, () => initialize(started.port)));
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(started.host.getRuntimeStats().current_sessions).toBe(3);
  });
});

// Issue #1029 — slow/abusive-client socket hardening. The bounds live in the
// shared BaseHttpHost.start(); exercised here via StreamableHttpHost and in
// sse.test.ts via SseHost so both subclasses are covered.
describe('socket hardening (issue #1029)', () => {
  let stopHost: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (stopHost) await stopHost();
    stopHost = undefined;
  });

  async function startWith(
    extra: Partial<{
      requestTimeoutMs: number;
      headersTimeoutMs: number;
      keepAliveTimeoutMs: number;
      maxConnections: number;
    }>,
  ): Promise<http.Server> {
    const host = new StreamableHttpHost({
      config: {
        transport: 'http',
        port: 0,
        bindAddr: '127.0.0.1',
        authToken: VALID_TOKEN,
        allowedOrigins: [],
        ...extra,
      },
      createMcpServer: freshFactory(),
    });
    const server = await host.start();
    stopHost = () => host.stop();
    return server;
  }

  it('applies the safe defaults to the listening server when config is unset', async () => {
    const server = await startWith({});
    expect(server.requestTimeout).toBe(DEFAULT_MCP_REQUEST_TIMEOUT_MS);
    expect(server.headersTimeout).toBe(DEFAULT_MCP_HEADERS_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBe(DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS);
    expect(server.maxConnections).toBe(DEFAULT_MCP_MAX_CONNECTIONS);
  });

  it('reflects explicit config values after start()', async () => {
    const server = await startWith({
      requestTimeoutMs: 12_345,
      headersTimeoutMs: 6_789,
      keepAliveTimeoutMs: 2_222,
      maxConnections: 7,
    });
    expect(server.requestTimeout).toBe(12_345);
    expect(server.headersTimeout).toBe(6_789);
    expect(server.keepAliveTimeout).toBe(2_222);
    expect(server.maxConnections).toBe(7);
  });

  it('honours a timeout of 0 as "disabled" (Node semantics)', async () => {
    const server = await startWith({ requestTimeoutMs: 0, headersTimeoutMs: 0 });
    expect(server.requestTimeout).toBe(0);
    expect(server.headersTimeout).toBe(0);
  });

  it('leaves the connection count uncapped when maxConnections is 0', async () => {
    const server = await startWith({ maxConnections: 0 });
    // A cap of 0 would refuse every connection; the hardening must skip the
    // assignment and leave Node's unbounded default in place.
    expect(server.maxConnections).not.toBe(0);
  });
});
