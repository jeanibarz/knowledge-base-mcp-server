// src/transport/base-http-host.ts
//
// Issue #158 — shared HTTP host for `SseHost` and `StreamableHttpHost`.
// Both transports own a `node:http` server with the same shape:
//
//   1. CORS preflight short-circuits before auth.
//   2. /health is unauthenticated and origin-unchecked.
//   3. Origin allow-list (optional, present-only enforcement).
//   4. Bearer-token auth (constant-time compare).
//   5. Shutdown gate.
//   6. CORS response headers for accepted cross-origin calls.
//   7. Authenticated shared operator routes.
//   8. Subclass-specific path routing (the actually-different bit).
//
// Plus identical lifecycle (start / stop with drain), session bookkeeping
// (`sessionCount`, `notify` fanout), and observability (per-request access
// log line). The pre-extraction `sse.ts` and `http.ts` were ~70%
// byte-identical — every divergence now sits in a small set of subclass
// hooks rather than two parallel copies that drift.

import * as http from 'node:http';
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LoggingLevelSchema, type LoggingLevel } from '@modelcontextprotocol/sdk/types.js';

import {
  isMetricsExportEnabled,
  OPENMETRICS_CONTENT_TYPE,
} from '../config/metrics-export.js';
import {
  DEFAULT_MCP_AUTH_BACKOFF_MAX_ENTRIES,
  DEFAULT_MCP_AUTH_BACKOFF_MS,
  DEFAULT_MCP_AUTH_BACKOFF_THRESHOLD,
  DEFAULT_MCP_HEADERS_TIMEOUT_MS,
  DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_MCP_MAX_CONNECTIONS,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
  classifyOrigin,
  type AuthBackoffConfig,
  type TransportConfig,
} from '../transport-config.js';
import { clampTimeoutMs } from '../config/provider.js';
import { logger } from '../logger.js';
import { RemoteTransportLatencyMetrics } from '../metrics-recording.js';
import {
  emptyResponseStatusBuckets,
  responseStatusBucket,
  type RemoteTransportKind,
  type ResponseStatusBucket,
  type TransportRuntimeErrorSnapshot,
  type TransportRuntimeStatsSnapshot,
} from '../transport-runtime-stats.js';
import type { ReadinessPayload } from '../transport-readiness.js';

const HEALTH_ENDPOINT = '/health';
const READY_ENDPOINT = '/ready';
const SHUTDOWN_DRAIN_DEADLINE_MS = 10_000;
const SHUTDOWN_POLL_INTERVAL_MS = 50;

// Issue #1121 — fallback deadline for the `GET /ready` readiness probe when a
// caller does not supply `readinessTimeoutMs`. Mirrors the KB_READY_TIMEOUT_MS
// config default (src/config/provider.ts) so the probe is always bounded even
// if the host is constructed without an explicit timeout. Keeps the HTTP host
// free of a direct dependency on the embedding-provider config module.
const DEFAULT_READINESS_PROBE_TIMEOUT_MS = 5_000;

export interface BaseHttpHostOptions {
  config: TransportConfig;
  createMcpServer: () => McpServer;
  metricsExporter?: () => Promise<string>;
  readinessProbe?: () => Promise<ReadinessPayload>;
  // Issue #1121 — deadline (ms) bounding `readinessProbe`. On expiry GET /ready
  // returns a bounded 503 instead of blocking on a cold/hung backend (whose
  // embed call is bounded only by the far larger KB_EMBED_TIMEOUT_MS). Omitted
  // or non-positive -> DEFAULT_READINESS_PROBE_TIMEOUT_MS.
  readinessTimeoutMs?: number;
}

export interface BaseSessionEntry<TTransport> {
  transport: TTransport;
  mcp: McpServer;
  // #796 — per-session minimum log level requested by the client via
  // `logging/setLevel`. When unset the session receives every level the
  // server emits (byte-compatible with pre-#796 fanout behaviour).
  minLevel?: LoggingLevel;
}

// #796 — MCP log-level severity order (least → most severe), mirroring the
// SDK's `LoggingLevelSchema` option order. A message reaches a session only
// when its severity is at or above the session's requested minimum.
const LOG_LEVEL_SEVERITY = new Map<string, number>(
  LoggingLevelSchema.options.map((level, index) => [level, index]),
);

function sessionAcceptsLevel(
  minLevel: LoggingLevel | undefined,
  level: LoggingLevel,
): boolean {
  if (minLevel === undefined) return true;
  const messageSeverity = LOG_LEVEL_SEVERITY.get(level);
  const minSeverity = LOG_LEVEL_SEVERITY.get(minLevel);
  // An unknown level (should not happen — both are `LoggingLevel`) fails open
  // so a mapping gap never silently swallows a notification.
  if (messageSeverity === undefined || minSeverity === undefined) return true;
  return messageSeverity >= minSeverity;
}

interface AccessLog {
  ts: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  origin: string | null;
  auth_present: boolean;
}

interface AuthFailureState {
  failures: number;
  blockedUntilMs: number;
  lastSeenMs: number;
}

export abstract class BaseHttpHost<TTransport extends { close(): Promise<void> }> {
  protected readonly options: BaseHttpHostOptions;
  protected readonly sessions = new Map<string, BaseSessionEntry<TTransport>>();
  protected readonly originAllowList: ReadonlySet<string>;
  // Host-header allow-list for DNS-rebinding protection (issue #750). Empty
  // means the check is disabled. Entries are lowercased at construction so the
  // dispatch-time comparison is case-insensitive.
  protected readonly hostAllowList: ReadonlySet<string>;
  private readonly authTokenBuf: Buffer;
  private readonly authBackoff: AuthBackoffConfig;
  private readonly authFailureStates = new Map<string, AuthFailureState>();
  private sessionsOpened = 0;
  private sessionsClosed = 0;
  private initializingSessions = 0;
  private requestsTotal = 0;
  private readonly responseStatusBuckets: Record<ResponseStatusBucket, number> =
    emptyResponseStatusBuckets();
  // #892 — per-request latency histogram keyed by response status class. Fed
  // from the same `duration_ms` the access log already reports, so /metrics
  // can surface transport p50/p95/p99 without grepping access-log lines.
  private readonly requestDurationMetrics = new RemoteTransportLatencyMetrics();
  private authFailures = 0;
  private originDenials = 0;
  private hostDenials = 0;
  private lastError: TransportRuntimeErrorSnapshot | null = null;
  protected server?: http.Server;
  protected inFlight = 0;
  protected shuttingDown = false;

  constructor(options: BaseHttpHostOptions) {
    this.options = options;
    this.originAllowList = new Set(
      options.config.allowedOrigins.filter((origin) => !classifyOrigin(origin).malformed),
    );
    this.hostAllowList = new Set(
      (options.config.allowedHosts ?? []).map((host) => host.toLowerCase()),
    );
    // RFC 008 §6.3: compare as latin1 (1 byte == 1 codeunit) so an
    // attacker-supplied `Authorization` header is not silently re-encoded
    // via UTF-8 substitution (U+FFFD is 3 bytes and mutates length) before
    // the constant-time compare. The presence of a token under
    // `MCP_TRANSPORT=sse|http` is enforced at config load time; the
    // empty-string fallback here is defence-in-depth for refactor accidents.
    const token = options.config.authToken ?? '';
    this.authTokenBuf = Buffer.from(token, 'latin1');
    this.authBackoff = options.config.authBackoff ?? {
      failureThreshold: DEFAULT_MCP_AUTH_BACKOFF_THRESHOLD,
      backoffMs: DEFAULT_MCP_AUTH_BACKOFF_MS,
      maxEntries: DEFAULT_MCP_AUTH_BACKOFF_MAX_ENTRIES,
    };
  }

  // ---------------------------------------------------------------------------
  // Subclass hooks — the pieces that differ between SSE and streamable HTTP.
  // ---------------------------------------------------------------------------

  /** Short tag used in log lines (`sse`, `http`). */
  protected abstract get logPrefix(): string;

  /** Stable transport label used in stats payloads. */
  protected abstract get transportKind(): RemoteTransportKind;

  /** Human-readable transport label used in the start banner. */
  protected abstract get bannerLabel(): string;

  /** Comma-separated value for the preflight `Access-Control-Allow-Methods` header. */
  protected abstract corsAllowedMethods(): string;

  /** Comma-separated value for the preflight `Access-Control-Allow-Headers` header. */
  protected abstract corsAllowedHeaders(): string;

  /**
   * Subclass-extension point for non-default CORS response headers. The
   * common `Access-Control-Allow-Origin` + `Vary: Origin` pair is set by
   * the base class; HTTP additionally exposes `Mcp-Session-Id` so the
   * client can read it.
   */
  protected setExtraCorsResponseHeaders(_res: http.ServerResponse): void {
    // Default: no extras.
  }

  /**
   * Path-routing for authenticated, origin-allowed, not-shutting-down
   * requests. The `handlePreflight` / `handleHealth` short-circuits ran
   * first; this method owns everything from `inFlight` accounting through
   * the per-route handler. Returns the HTTP status used for the access log.
   *
   * Long-lived routes (SSE GET /sse) MUST NOT increment `inFlight` —
   * doing so would block `stop()`'s drain indefinitely. Each subclass
   * decides per-route.
   */
  protected abstract handleAuthenticatedRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<number>;

  // ---------------------------------------------------------------------------
  // Public surface — shared lifecycle, observability, fanout.
  // ---------------------------------------------------------------------------

  /**
   * Number of live sessions. Read-only — narrower than a session-list
   * export so callers cannot reach in to fan notifications out by hand.
   * Use `notify(...)` for that.
   */
  get sessionCount(): number {
    return this.sessions.size;
  }

  getRuntimeStats(): TransportRuntimeStatsSnapshot {
    return {
      transport: this.transportKind,
      sessions_opened: this.sessionsOpened,
      sessions_closed: this.sessionsClosed,
      current_sessions: this.sessions.size,
      in_flight_requests: this.inFlight,
      requests_total: this.requestsTotal,
      response_status_buckets: { ...this.responseStatusBuckets },
      auth_failures: this.authFailures,
      origin_denials: this.originDenials,
      host_denials: this.hostDenials,
      last_error: this.lastError === null ? null : { ...this.lastError },
      request_duration_ms: this.requestDurationMetrics.snapshot().request_duration_ms,
    };
  }

  /**
   * Issue #157 step 4 — fan a logging notification out across every live
   * session. The host owns the iteration so callers never see the session
   * list. Per-session errors are swallowed at debug level so a single
   * misbehaving client cannot poison the broadcast for the rest. Operates
   * against a snapshot of the values map to defend against
   * `transport.onclose` deletes mid-iteration.
   */
  async notify(
    level: LoggingLevel,
    logger_: string,
    data: string,
  ): Promise<void> {
    // #796 — respect the per-session minimum level chosen via
    // `logging/setLevel`. Sessions that never called it keep receiving
    // everything (`minLevel` undefined).
    await this.fanoutMcpServers(
      (target) => target.sendLoggingMessage({ level, logger: logger_, data }),
      'notify error',
      (entry) => sessionAcceptsLevel(entry.minLevel, level),
    );
  }

  async notifyResourceListChanged(): Promise<void> {
    await this.fanoutMcpServers(
      (target) => target.server.sendResourceListChanged(),
      'resources/list_changed notify error',
    );
  }

  /**
   * #796 — record the minimum log level a session wants to receive, in
   * response to a `logging/setLevel` request. Returns `false` when the
   * session is unknown (e.g. already closed) so the caller can no-op safely.
   */
  setSessionLevel(sessionId: string, level: LoggingLevel): boolean {
    const entry = this.sessions.get(sessionId);
    if (entry === undefined) return false;
    entry.minLevel = level;
    return true;
  }

  private async fanoutMcpServers(
    action: (target: McpServer) => Promise<void>,
    errorLabel: string,
    filter?: (entry: BaseSessionEntry<TTransport>) => boolean,
  ): Promise<void> {
    const entries = [...this.sessions.values()];
    const targets = (filter === undefined ? entries : entries.filter(filter))
      .map((entry) => entry.mcp);
    if (targets.length === 0) return;
    await Promise.all(
      targets.map(async (target) => {
        try {
          await action(target);
        } catch (err) {
          logger.debug(`[${this.logPrefix}] ${errorLabel}: ${(err as Error).message}`);
        }
      }),
    );
  }

  /**
   * Issue #1029 — bound slow/abusive clients at the socket layer. Without
   * these the server relies entirely on Node's implicit defaults, so a
   * slow-loris-style client can hold a connection (and a session-budget slot)
   * open indefinitely. Applied before `listen()` so the values are in force
   * for the very first accepted connection.
   *
   * A timeout of `0` disables that timeout (Node semantics); a `maxConnections`
   * of `0` leaves the connection count unbounded (no cap assigned).
   */
  private applyServerHardening(server: http.Server): void {
    const cfg = this.options.config;
    server.requestTimeout = cfg.requestTimeoutMs ?? DEFAULT_MCP_REQUEST_TIMEOUT_MS;
    server.headersTimeout = cfg.headersTimeoutMs ?? DEFAULT_MCP_HEADERS_TIMEOUT_MS;
    server.keepAliveTimeout = cfg.keepAliveTimeoutMs ?? DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS;
    const maxConnections = cfg.maxConnections ?? DEFAULT_MCP_MAX_CONNECTIONS;
    if (maxConnections > 0) {
      server.maxConnections = maxConnections;
    }
  }

  async start(): Promise<http.Server> {
    if (this.server) {
      throw new Error(`${this.constructor.name} already started`);
    }
    const server = http.createServer((req, res) => {
      void this.dispatch(req, res).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.recordTransportError(error);
        logger.error(`[${this.logPrefix}] unhandled dispatch error: ${error.message}`);
        if (!res.headersSent) {
          respond(res, 500, 'Internal Server Error');
        }
      });
    });
    this.applyServerHardening(server);
    server.on('clientError', (err, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        // best-effort
      }
      this.recordTransportError(err);
      logger.warn(`[${this.logPrefix}] clientError: ${err.message}`);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.options.config.port, this.options.config.bindAddr);
    });

    this.server = server;
    logger.info(
      `Knowledge Base MCP server running on ${this.bannerLabel} at http://${this.options.config.bindAddr}:${this.options.config.port} ` +
        `(allowed_origins=${this.options.config.allowedOrigins.length})`,
    );
    return server;
  }

  /**
   * Graceful shutdown:
   *   1. stop accepting new connections (server.close)
   *   2. poll-wait in-flight non-long-lived requests for up to
   *      SHUTDOWN_DRAIN_DEADLINE_MS
   *   3. close all active sessions (transport.close + mcp.close)
   *
   * Closing snapshots the entries map first to defend against concurrent
   * `transport.onclose` mutations. transport.close() chains into
   * Protocol._onclose, which nulls the protocol's _transport reference —
   * so the subsequent mcp.close() call routes through Protocol.close →
   * undefined?.close() = no-op. That keeps us safe from the recursion
   * pitfall while still giving the SDK a chance to run any future cleanup
   * that lives on McpServer rather than Protocol.
   */
  async stop(): Promise<void> {
    if (!this.server) return;
    this.shuttingDown = true;

    const server = this.server;
    const closePromise = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    const deadline = Date.now() + SHUTDOWN_DRAIN_DEADLINE_MS;
    while (this.inFlight > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SHUTDOWN_POLL_INTERVAL_MS));
    }
    if (this.inFlight > 0) {
      logger.warn(
        `[${this.logPrefix}] shutdown drain exceeded ${SHUTDOWN_DRAIN_DEADLINE_MS}ms with ${this.inFlight} in-flight; forcing close`,
      );
    }

    const live = [...this.sessions.entries()];
    for (const [sessionId, entry] of live) {
      await this.closeEntry(sessionId, entry);
    }
    this.sessions.clear();
    server.closeIdleConnections?.();
    await closePromise;
    this.server = undefined;
  }

  // ---------------------------------------------------------------------------
  // Dispatch pipeline — pre-auth gates, then delegates to the subclass.
  // ---------------------------------------------------------------------------

  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://placeholder'); // NOSONAR typescript:S5332 — parse-only base, never fetched
    } catch {
      const originHeader = headerValue(req.headers.origin);
      const authPresent = Boolean(req.headers.authorization);
      respond(res, 400, 'Bad Request');
      const durationMs = Date.now() - startedAt;
      const bucket = responseStatusBucket(400);
      this.requestsTotal += 1;
      this.responseStatusBuckets[bucket] += 1;
      this.requestDurationMetrics.record(bucket, durationMs);
      this.writeAccessLog({
        ts: new Date(startedAt).toISOString(),
        method,
        path: rawUrl,
        status: 400,
        duration_ms: durationMs,
        origin: originHeader,
        auth_present: authPresent,
      });
      return;
    }
    const path = url.pathname;
    const originHeader = headerValue(req.headers.origin);
    // Allow-list is normalized at config-parse time (parseAllowedOrigins);
    // normalize the incoming Origin too so operator-friendly input like a
    // trailing slash or mixed-case scheme matches the browser-sent form.
    // The raw header is kept for the access log and the CORS echo because
    // browsers compare Access-Control-Allow-Origin against their sent
    // Origin byte-exactly.
    const classifiedOrigin =
      originHeader !== null ? classifyOrigin(originHeader) : null;
    // Incoming browser Origin headers must already be in exact RFC 6454 origin
    // serialization (no userinfo, path, query, fragment, default port, or
    // trailing slash) and must not be malformed (e.g. literal "null", #1607).
    // Echo the normalized origin rather than the raw header.
    const canonicalRequestOrigin =
      originHeader !== null &&
      classifiedOrigin !== null &&
      !classifiedOrigin.malformed &&
      classifiedOrigin.normalized === originHeader.toLowerCase()
        ? classifiedOrigin.normalized
        : null;
    const authPresent = Boolean(req.headers.authorization);
    const clientAddress = this.clientAddress(req);

    const finalize = (status: number) => {
      const durationMs = Date.now() - startedAt;
      const bucket = responseStatusBucket(status);
      this.requestsTotal += 1;
      this.responseStatusBuckets[bucket] += 1;
      // #892 — record the already-computed request duration into the latency
      // histogram before it is handed to the access log, so no access-log
      // behaviour changes.
      this.requestDurationMetrics.record(bucket, durationMs);
      this.writeAccessLog({
        ts: new Date(startedAt).toISOString(),
        method,
        path,
        status,
        duration_ms: durationMs,
        origin: originHeader,
        auth_present: authPresent,
      });
    };

    // 1. CORS preflight short-circuits before auth.
    if (method === 'OPTIONS') {
      const status = this.handlePreflight(res, canonicalRequestOrigin);
      if (status === 403) this.originDenials += 1;
      finalize(status);
      return;
    }

    // 2. /health is unauthenticated and origin-unchecked.
    if (path === HEALTH_ENDPOINT) {
      finalize(this.handleHealth(method, res));
      return;
    }

    // 3. Origin allow-list. Missing Origin is treated as a non-browser
    //    caller and accepted; if Origin is present it must match canonical
    //    origin serialization and be in the allow-list.
    if (
      originHeader !== null &&
      (canonicalRequestOrigin === null || !this.originAllowList.has(canonicalRequestOrigin))
    ) {
      this.originDenials += 1;
      respond(res, 403, 'Origin not allowed');
      finalize(403);
      return;
    }

    // 3b. Host-header allow-list — DNS-rebinding protection (issue #750).
    //     Runs independently of the Origin check above so it also covers the
    //     no-Origin requests that the present-only Origin policy accepts. A
    //     browser tricked via DNS rebinding sends the attacker's hostname in
    //     the Host header, which will not match the loopback allow-list.
    //     Disabled (skipped) when the allow-list is empty (`MCP_ALLOWED_HOSTS=*`
    //     or no bind host derived). /health short-circuited earlier and stays
    //     reachable by infra probes with arbitrary Host headers.
    if (this.hostAllowList.size > 0 && !this.isAllowedHost(req.headers.host)) {
      this.hostDenials += 1;
      respond(res, 403, 'Host not allowed');
      finalize(403);
      return;
    }

    // 4. Bearer-token auth.
    const bearerValid = this.verifyBearer(req.headers.authorization);
    if (!bearerValid) {
      const activeBackoff = this.activeAuthBackoff(clientAddress, Date.now());
      if (activeBackoff !== null) {
        res.setHeader('Retry-After', String(activeBackoff.retryAfterSeconds));
        respond(res, 429, 'Too Many Authentication Attempts');
        finalize(429);
        return;
      }
      this.authFailures += 1;
      const backoff = this.recordAuthFailure(clientAddress, Date.now());
      if (backoff !== null) {
        res.setHeader('Retry-After', String(backoff.retryAfterSeconds));
      }
      res.setHeader('WWW-Authenticate', 'Bearer realm="knowledge-base-mcp"');
      respond(res, 401, 'Unauthorized');
      finalize(401);
      return;
    }
    this.clearAuthFailure(clientAddress);

    // 5. Shutdown gate — refuse new dispatch once stop() was called.
    if (this.shuttingDown) {
      res.setHeader('Retry-After', '0');
      respond(res, 503, 'Shutting down');
      finalize(503);
      return;
    }

    // 6. Apply CORS response headers for accepted cross-origin calls.
    if (canonicalRequestOrigin !== null) {
      this.setCorsResponseHeaders(res, canonicalRequestOrigin);
    }

    // 7. Shared operator routes. Kept behind the same auth/origin gates as
    // MCP routes so model and index state is not exposed anonymously.
    if (path === READY_ENDPOINT) {
      const readyStatus = await this.handleReady(method, res);
      finalize(readyStatus);
      return;
    }

    // 8. Optional OpenMetrics route. Kept behind the same auth/origin gates
    // as MCP routes so KB names and model ids are not exposed accidentally.
    if (path === '/metrics') {
      const metricsStatus = await this.handleMetricsExport(method, res);
      finalize(metricsStatus);
      return;
    }

    // 9. Subclass routing.
    const status = await this.handleAuthenticatedRequest(req, res, url);
    finalize(status);
  }

  // ---------------------------------------------------------------------------
  // Pre-auth gate handlers — shared shape; CORS bits parameterized by hooks.
  // ---------------------------------------------------------------------------

  private handlePreflight(
    res: http.ServerResponse,
    canonicalRequestOrigin: string | null,
  ): number {
    // Reject missing or non-canonical Origin headers as well as unlisted ones.
    if (canonicalRequestOrigin === null || !this.originAllowList.has(canonicalRequestOrigin)) {
      respond(res, 403, 'Origin not allowed');
      return 403;
    }
    this.setCorsResponseHeaders(res, canonicalRequestOrigin);
    res.setHeader('Access-Control-Allow-Methods', this.corsAllowedMethods());
    res.setHeader('Access-Control-Allow-Headers', this.corsAllowedHeaders());
    res.setHeader('Access-Control-Max-Age', '600');
    res.writeHead(204).end();
    return 204;
  }

  private handleHealth(method: string, res: http.ServerResponse): number {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      respond(res, 405, 'Method Not Allowed');
      return 405;
    }
    // RFC 008 §6.8: /health is unauthenticated and origin-unchecked; it
    // therefore must not leak any fingerprintable operator state (version,
    // uptime, or file-system paths). Detailed status is available through
    // the authenticated MCP channel.
    const body = JSON.stringify({ status: 'ok' });
    const buf = Buffer.from(body, 'utf8');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(200);
    if (method === 'GET') {
      res.end(buf);
    } else {
      res.end();
    }
    return 200;
  }

  private async handleMetricsExport(
    method: string,
    res: http.ServerResponse,
  ): Promise<number> {
    if (!isMetricsExportEnabled() || this.options.metricsExporter === undefined) {
      respond(res, 404, 'Not Found');
      return 404;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      respond(res, 405, 'Method Not Allowed');
      return 405;
    }

    this.inFlight += 1;
    try {
      const body = await this.options.metricsExporter();
      const buf = Buffer.from(body, 'utf8');
      res.setHeader('Content-Type', OPENMETRICS_CONTENT_TYPE);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(200);
      if (method === 'GET') {
        res.end(buf);
      } else {
        res.end();
      }
      return 200;
    } catch (err) {
      this.recordTransportError(err as Error);
      logger.warn(`[${this.logPrefix}] metrics export failed: ${(err as Error).message}`);
      respond(res, 500, 'Metrics unavailable');
      return 500;
    } finally {
      this.inFlight -= 1;
    }
  }

  private async handleReady(
    method: string,
    res: http.ServerResponse,
  ): Promise<number> {
    if (this.options.readinessProbe === undefined) {
      respond(res, 404, 'Not Found');
      return 404;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      respond(res, 405, 'Method Not Allowed');
      return 405;
    }

    // Issue #1121 — bound the probe with a fast deadline. The backend check
    // performs a live embedQuery (bounded only by the ~2min KB_EMBED_TIMEOUT_MS),
    // so against a cold/hung backend an unbounded await would hold this inFlight
    // slot — timing out the poller and delaying graceful-shutdown drain. Racing
    // against a timer makes /ready fail fast with a bounded 503, and the inFlight
    // slot is released as soon as the race settles (the probe keeps running in
    // the background, still bounded by KB_EMBED_TIMEOUT_MS).
    const timeoutMs =
      this.options.readinessTimeoutMs !== undefined &&
      Number.isFinite(this.options.readinessTimeoutMs) &&
      this.options.readinessTimeoutMs > 0
        ? clampTimeoutMs(this.options.readinessTimeoutMs, DEFAULT_READINESS_PROBE_TIMEOUT_MS)
        : DEFAULT_READINESS_PROBE_TIMEOUT_MS;

    this.inFlight += 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const probePromise = this.options.readinessProbe();
      // If the deadline wins the race, the probe promise stays pending and may
      // later settle; swallow a late rejection so it never surfaces as an
      // unhandledRejection after we have already responded.
      probePromise.catch(() => {});

      const timeoutPromise = new Promise<ReadinessPayload>((resolve) => {
        timer = setTimeout(() => resolve(readinessTimeoutPayload(timeoutMs)), timeoutMs);
        // Never keep the event loop alive solely for this timer.
        if (typeof timer.unref === 'function') timer.unref();
      });

      const payload = await Promise.race([probePromise, timeoutPromise]);
      if (payload.reason !== undefined) {
        logger.warn(`[${this.logPrefix}] readiness probe timed out: ${payload.reason}`);
      }
      const status = payload.status === 'ok' ? 200 : 503;
      writeJson(res, status, payload, method);
      return status;
    } catch (err) {
      this.recordTransportError(err as Error);
      logger.warn(`[${this.logPrefix}] readiness probe failed: ${(err as Error).message}`);
      const payload: ReadinessPayload = {
        status: 'error',
        checks: [
          { name: 'active_model', status: 'error' },
          { name: 'index', status: 'error' },
          { name: 'backend', status: 'error' },
        ],
        failing_checks: ['active_model', 'index', 'backend'],
      };
      writeJson(res, 503, payload, method);
      return 503;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.inFlight -= 1;
    }
  }

  protected setCorsResponseHeaders(res: http.ServerResponse, origin: string): void {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    this.setExtraCorsResponseHeaders(res);
  }

  /**
   * Constant-time bearer comparison. Length-mismatched tokens
   * short-circuit (the Node crypto API throws on unequal-length inputs);
   * the wrapper try/catch is belt-and-braces against a future refactor
   * losing the length check.
   */
  private verifyBearer(authHeader: string | undefined): boolean {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return false;
    }
    if (this.authTokenBuf.length === 0) {
      return false;
    }
    const provided = Buffer.from(authHeader.slice('Bearer '.length), 'latin1');
    if (provided.length !== this.authTokenBuf.length) {
      return false;
    }
    try {
      return timingSafeEqual(provided, this.authTokenBuf);
    } catch {
      return false;
    }
  }

  /**
   * DNS-rebinding Host check. A missing Host header is rejected while the
   * allow-list is active (HTTP/1.1 requires it; its absence is anomalous and
   * cannot be matched). Comparison is case-insensitive — hostnames are
   * case-insensitive and the allow-list is pre-lowercased.
   */
  private isAllowedHost(hostHeader: string | string[] | undefined): boolean {
    const value = headerValue(hostHeader);
    if (value === null) {
      return false;
    }
    return this.hostAllowList.has(value.toLowerCase());
  }

  private authBackoffEnabled(): boolean {
    return this.authBackoff.failureThreshold > 0 && this.authBackoff.backoffMs > 0;
  }

  private clientAddress(req: http.IncomingMessage): string {
    return req.socket.remoteAddress ?? 'unknown';
  }

  private activeAuthBackoff(
    clientAddress: string,
    nowMs: number,
  ): { retryAfterSeconds: number } | null {
    if (!this.authBackoffEnabled()) {
      return null;
    }
    const state = this.authFailureStates.get(clientAddress);
    if (state === undefined) {
      return null;
    }
    state.lastSeenMs = nowMs;
    if (state.blockedUntilMs <= nowMs) {
      if (state.blockedUntilMs > 0) {
        state.failures = 0;
        state.blockedUntilMs = 0;
      }
      return null;
    }
    return {
      retryAfterSeconds: Math.max(1, Math.ceil((state.blockedUntilMs - nowMs) / 1000)),
    };
  }

  private recordAuthFailure(
    clientAddress: string,
    nowMs: number,
  ): { retryAfterSeconds: number } | null {
    if (!this.authBackoffEnabled()) {
      return null;
    }
    let state = this.authFailureStates.get(clientAddress);
    if (state === undefined) {
      this.evictOldestAuthFailureStateIfNeeded();
      state = { failures: 0, blockedUntilMs: 0, lastSeenMs: nowMs };
      this.authFailureStates.set(clientAddress, state);
    }
    if (state.blockedUntilMs > 0 && state.blockedUntilMs <= nowMs) {
      state.failures = 0;
      state.blockedUntilMs = 0;
    }
    state.failures += 1;
    state.lastSeenMs = nowMs;
    if (state.failures < this.authBackoff.failureThreshold) {
      return null;
    }
    state.blockedUntilMs = nowMs + this.authBackoff.backoffMs;
    logger.warn(JSON.stringify({
      event: 'remote_auth_backoff',
      transport: this.transportKind,
      remote_address: clientAddress,
      failures: state.failures,
      backoff_ms: this.authBackoff.backoffMs,
    }));
    return {
      retryAfterSeconds: Math.max(1, Math.ceil(this.authBackoff.backoffMs / 1000)),
    };
  }

  private clearAuthFailure(clientAddress: string): void {
    this.authFailureStates.delete(clientAddress);
  }

  private evictOldestAuthFailureStateIfNeeded(): void {
    if (this.authFailureStates.size < this.authBackoff.maxEntries) {
      return;
    }
    let oldestAddress: string | null = null;
    let oldestSeenMs = Number.POSITIVE_INFINITY;
    for (const [address, state] of this.authFailureStates) {
      if (state.lastSeenMs < oldestSeenMs) {
        oldestAddress = address;
        oldestSeenMs = state.lastSeenMs;
      }
    }
    if (oldestAddress !== null) {
      this.authFailureStates.delete(oldestAddress);
    }
  }

  private writeAccessLog(entry: AccessLog): void {
    // JSON.stringify escapes control characters in any user-controllable
    // field (origin, path), so an adversarial header cannot break out of
    // the log envelope.
    const payload = JSON.stringify({ event: 'http_access', ...entry });
    logger.info(payload);
  }

  // ---------------------------------------------------------------------------
  // Session cleanup — shared shape, used by stop() and subclass code paths.
  // ---------------------------------------------------------------------------

  protected async closeEntry(sessionId: string, entry: BaseSessionEntry<TTransport>): Promise<void> {
    this.unregisterSession(sessionId);
    try {
      await entry.transport.close();
    } catch (err) {
      logger.warn(`[${this.logPrefix}] error closing transport: ${(err as Error).message}`);
    }
    try {
      await entry.mcp.close();
    } catch (err) {
      logger.warn(`[${this.logPrefix}] error closing mcp: ${(err as Error).message}`);
    }
  }

  protected registerSession(sessionId: string, entry: BaseSessionEntry<TTransport>): void {
    if (!this.sessions.has(sessionId)) {
      this.sessionsOpened += 1;
    }
    this.sessions.set(sessionId, entry);
  }

  /** Reserve before any asynchronous initialization so concurrent opens cannot oversubscribe. */
  protected reserveSessionSlot(): (() => void) | null {
    const maxSessions = this.options.config.maxSessions ?? 0;
    if (maxSessions > 0 && this.sessions.size + this.initializingSessions >= maxSessions) {
      return null;
    }
    this.initializingSessions += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.initializingSessions -= 1;
      }
    };
  }

  protected unregisterSession(sessionId: string): BaseSessionEntry<TTransport> | undefined {
    const entry = this.sessions.get(sessionId);
    if (entry !== undefined) {
      this.sessions.delete(sessionId);
      this.sessionsClosed += 1;
    }
    return entry;
  }

  protected recordTransportError(error: Error): void {
    this.lastError = {
      at: new Date().toISOString(),
      message: error.message,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers shared by both transports.
// ---------------------------------------------------------------------------

export function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function respond(res: http.ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // ignore
    }
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
}

// Issue #1121 — bounded-error payload returned when the readiness deadline
// fires before the probe resolves. All checks report `error` because a timeout
// yields no per-check result (identical to the probe-threw path); the `reason`
// field distinguishes a deadline expiry from an underlying probe failure.
function readinessTimeoutPayload(timeoutMs: number): ReadinessPayload {
  return {
    status: 'error',
    checks: [
      { name: 'active_model', status: 'error' },
      { name: 'index', status: 'error' },
      { name: 'backend', status: 'error' },
    ],
    failing_checks: ['active_model', 'index', 'backend'],
    reason: `readiness probe exceeded ${timeoutMs}ms deadline`,
  };
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  method: string,
): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(buf.length));
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(status);
  if (method === 'GET') {
    res.end(buf);
  } else {
    res.end();
  }
}
