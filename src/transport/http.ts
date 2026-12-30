// src/transport/http.ts
//
// HTTP host that exposes the MCP server over streamable HTTP.
// Stage 2 of RFC 008: stdio remains the default transport; this module is
// only loaded when MCP_TRANSPORT=http.
//
// Surface:
//   GET    /health     unauthenticated JSON liveness probe
//   GET    /ready      authenticated model/index/backend readiness probe
//   POST   /mcp        initialize or per-session JSON-RPC POST
//   GET    /mcp        optional per-session SSE stream
//   DELETE /mcp        terminate a session
//   OPTIONS *          CORS preflight against MCP_ALLOWED_ORIGINS
//
// Issue #158 — most of the host (lifecycle, dispatch gates, auth, CORS,
// notify fanout, access log) lives in `BaseHttpHost`; this file owns the
// per-method routing on `/mcp`, the streamable-HTTP session bookkeeping
// (Mcp-Session-Id header), and the JSON-RPC error envelope.

import * as http from 'node:http';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { clampTimeoutMs } from '../config/provider.js';
import { logger } from '../logger.js';
import {
  BaseHttpHost,
  respond,
  type BaseHttpHostOptions,
} from './base-http-host.js';

const MCP_ENDPOINT = '/mcp';
const MAXIMUM_MESSAGE_SIZE_BYTES = 4 * 1024 * 1024;
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Reclaim sessions abandoned without DELETE /mcp after 30 minutes of inactivity,
// while letting brief GET /mcp SSE disconnects reconnect safely.
export const DEFAULT_HTTP_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface StreamableHttpHostOptions extends BaseHttpHostOptions {
  /** Idle TTL (ms) before a session with no open SSE stream or active POST is closed. */
  sessionIdleTimeoutMs?: number;
}

export class StreamableHttpHost extends BaseHttpHost<StreamableHTTPServerTransport> {
  private readonly sessionIdleTimeoutMs: number;
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeSessionActivity = new Map<string, number>();

  constructor(options: StreamableHttpHostOptions) {
    super(options);
    const configuredIdle = options.sessionIdleTimeoutMs;
    this.sessionIdleTimeoutMs =
      configuredIdle !== undefined && Number.isFinite(configuredIdle) && configuredIdle > 0
        ? clampTimeoutMs(configuredIdle, DEFAULT_HTTP_SESSION_IDLE_TIMEOUT_MS)
        : DEFAULT_HTTP_SESSION_IDLE_TIMEOUT_MS;
  }

  override async stop(): Promise<void> {
    for (const timer of this.idleTimers.values()) {
      clearTimeout(timer);
    }
    this.idleTimers.clear();
    this.activeSessionActivity.clear();
    await super.stop();
  }
  protected get logPrefix(): string {
    return 'http';
  }

  protected get transportKind(): 'http' {
    return 'http';
  }

  protected get bannerLabel(): string {
    return 'streamable HTTP';
  }

  protected corsAllowedMethods(): string {
    return 'GET, POST, DELETE, OPTIONS';
  }

  protected corsAllowedHeaders(): string {
    return 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID';
  }

  protected setExtraCorsResponseHeaders(res: http.ServerResponse): void {
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }

  protected async handleAuthenticatedRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<number> {
    const method = req.method ?? 'GET';

    if (url.pathname !== MCP_ENDPOINT) {
      // Only /mcp is routed past the auth gate; everything else 404s as
      // plain text (matches pre-#158 behaviour). The /health gate ran
      // earlier in BaseHttpHost.dispatch.
      respond(res, 404, 'Not Found');
      return 404;
    }

    // Long-lived GET /mcp SSE streams stay open for the life of the session
    // and must not increment `inFlight` (see BaseHttpHost.inFlight contract),
    // otherwise stop() blocks for the full SHUTDOWN_DRAIN_DEADLINE_MS before
    // tearing down sessions.
    const trackInFlight = method !== 'GET';
    if (trackInFlight) this.inFlight += 1;
    try {
      return await this.handleMcpRequest(req, res, method);
    } catch (err) {
      logger.error(`[http] error handling ${method} /mcp: ${(err as Error).message}`);
      if (!res.headersSent) {
        respondJsonRpcError(res, 500, -32603, 'Internal Server Error');
      }
      return res.statusCode || 500;
    } finally {
      if (trackInFlight) this.inFlight -= 1;
    }
  }

  private async handleMcpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
  ): Promise<number> {
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      res.setHeader('Allow', 'GET, POST, DELETE');
      respondJsonRpcError(res, 405, -32000, 'Method not allowed.');
      return 405;
    }

    const sessionIdResult = readSessionId(req);
    if (sessionIdResult.kind === 'multiple') {
      respondJsonRpcError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header must be a single value');
      return 400;
    }
    if (sessionIdResult.kind === 'malformed') {
      respondJsonRpcError(res, 400, -32000, 'Bad Request: malformed Mcp-Session-Id header');
      return 400;
    }
    const sessionId = sessionIdResult.sessionId;

    if (method === 'POST') {
      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        respondJsonRpcError(res, 400, -32700, `Parse error: ${(err as Error).message}`);
        return 400;
      }
      const isInitializationRequest = containsInitializeRequest(parsedBody);

      if (sessionId === null) {
        if (!isInitializationRequest) {
          respondJsonRpcError(
            res,
            400,
            -32000,
            'No valid session id; non-initialize method requires Mcp-Session-Id header',
          );
          return 400;
        }
        await this.handleInitializePost(req, res, parsedBody);
        return res.statusCode || 200;
      }

      const entry = this.sessions.get(sessionId);
      if (!entry || isInitializationRequest) {
        respondJsonRpcError(res, 404, -32001, 'Session not found');
        return 404;
      }
      this.beginSessionActivity(sessionId);
      try {
        await entry.transport.handleRequest(req, res, parsedBody);
      } finally {
        this.endSessionActivity(sessionId);
      }
      return res.statusCode || 200;
    }

    if (sessionId === null) {
      respondJsonRpcError(
        res,
        400,
        -32000,
        'No valid session id; non-initialize method requires Mcp-Session-Id header',
      );
      return 400;
    }

    const entry = this.sessions.get(sessionId);
    if (!entry) {
      respondJsonRpcError(res, 404, -32001, 'Session not found');
      return 404;
    }

    if (method === 'GET') {
      // Keep the session alive while the SSE stream is open, and start the idle
      // TTL (not an immediate close) when it disconnects so reconnects work
      // while abandoned sessions are still reclaimed without DELETE /mcp.
      this.beginSessionActivity(sessionId);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        this.endSessionActivity(sessionId);
      };
      res.once('close', release);
      try {
        await entry.transport.handleRequest(req, res);
      } catch (err) {
        release();
        throw err;
      }
      return res.statusCode || 200;
    }

    await entry.transport.handleRequest(req, res);
    if (method === 'DELETE' && res.statusCode >= 200 && res.statusCode < 300) {
      this.clearSessionTimers(sessionId);
      await entry.mcp.close();
    }
    return res.statusCode || 200;
  }

  private async handleInitializePost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedBody: unknown,
  ): Promise<void> {
    const releaseSlot = this.reserveSessionSlot();
    if (releaseSlot === null) {
      res.setHeader('Retry-After', '1');
      respondJsonRpcError(res, 503, -32000, 'Session capacity reached; retry later');
      return;
    }
    try {
      await this.initializeSession(req, res, parsedBody, releaseSlot);
    } finally {
      releaseSlot();
    }
  }

  private async initializeSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedBody: unknown,
    releaseSlot: () => void,
  ): Promise<void> {
    let transport!: StreamableHTTPServerTransport;
    const mcp = this.options.createMcpServer();
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        this.registerSession(sessionId, { transport, mcp });
        this.scheduleSessionIdleClose(sessionId);
        releaseSlot();
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        this.clearSessionTimers(transport.sessionId);
        this.unregisterSession(transport.sessionId);
      }
    };
    transport.onerror = (error) => {
      this.recordTransportError(error);
      logger.warn(`[http] transport error: ${error.message}`);
    };
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
      // The SDK rejects invalid initialize requests with an HTTP error instead
      // of throwing. Close those unregistered instances as well.
      if (!transport.sessionId) {
        await transport.close();
        await mcp.close();
      }
    } catch (err) {
      if (transport.sessionId) {
        this.clearSessionTimers(transport.sessionId);
        this.unregisterSession(transport.sessionId);
      }
      try {
        await transport.close();
      } catch {
        // best-effort cleanup
      }
      try {
        await mcp.close();
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
  }

  private beginSessionActivity(sessionId: string): void {
    const existingTimer = this.idleTimers.get(sessionId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.idleTimers.delete(sessionId);
    }
    this.activeSessionActivity.set(sessionId, (this.activeSessionActivity.get(sessionId) ?? 0) + 1);
  }

  private endSessionActivity(sessionId: string): void {
    const remaining = (this.activeSessionActivity.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      this.activeSessionActivity.set(sessionId, remaining);
      return;
    }
    this.activeSessionActivity.delete(sessionId);
    this.scheduleSessionIdleClose(sessionId);
  }

  private scheduleSessionIdleClose(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return;
    if ((this.activeSessionActivity.get(sessionId) ?? 0) > 0) return;
    const existingTimer = this.idleTimers.get(sessionId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId);
      void this.closeSession(sessionId);
    }, this.sessionIdleTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(sessionId, timer);
  }

  private clearSessionTimers(sessionId: string): void {
    const existingTimer = this.idleTimers.get(sessionId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.idleTimers.delete(sessionId);
    }
    this.activeSessionActivity.delete(sessionId);
  }

  private async closeSession(sessionId: string): Promise<void> {
    this.clearSessionTimers(sessionId);
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await this.closeEntry(sessionId, entry);
  }
}

// ---------------------------------------------------------------------------
// HTTP-only helpers — JSON-RPC error envelope, session-id header parsing,
// JSON body reader.
// ---------------------------------------------------------------------------

type SessionIdResult =
  | { kind: 'ok'; sessionId: string | null }
  | { kind: 'multiple' }
  | { kind: 'malformed' };

function readSessionId(req: http.IncomingMessage): SessionIdResult {
  const raw = req.headers['mcp-session-id'];
  if (raw === undefined) return { kind: 'ok', sessionId: null };
  if (Array.isArray(raw)) return { kind: 'multiple' };
  if (!UUID_SHAPE.test(raw)) return { kind: 'malformed' };
  return { kind: 'ok', sessionId: raw };
}

function containsInitializeRequest(parsedBody: unknown): boolean {
  const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  return messages.some((message) => isInitializeRequest(message));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAXIMUM_MESSAGE_SIZE_BYTES) {
      throw new Error('request body exceeds 4MB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) {
    throw new Error('request body is empty');
  }
  return JSON.parse(raw);
}

function respondJsonRpcError(
  res: http.ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // ignore
    }
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  }));
}
