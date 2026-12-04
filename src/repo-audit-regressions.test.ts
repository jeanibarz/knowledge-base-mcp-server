import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { FaissStore } from '@langchain/community/vectorstores/faiss';

import {
  DEFAULT_MCP_HEADERS_TIMEOUT_MS,
  DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_MCP_MAX_CONNECTIONS,
  DEFAULT_MCP_REQUEST_TIMEOUT_MS,
} from './transport-config.js';
import { StreamableHttpHost } from './transport/http.js';
import { startDaemonServer } from './cli-serve.js';
import { KnowledgeBaseServer } from './KnowledgeBaseServer.js';
import { resolveKnowledgeBaseDir } from './kb-fs.js';
import {
  daemonEndpointFromEnv,
  DaemonUnavailableError,
  fetchDaemonHealth,
  tryFetchDaemonHealth,
} from './daemon-client.js';
import {
  isAllowedProjectConfigKey,
  loadProjectConfig,
  ProjectConfigError,
} from './config/project-config.js';
import { CONFIG_SCHEMA } from './config/schema.js';
import { rewriteFrontmatter } from './frontmatter.js';
import {
  buildSnapshotNote,
  fetchUrlSnapshot,
  UrlSnapshotError,
} from './url-snapshot.js';
import { applyFrontmatterUpdates } from './cli-promote.js';
import {
  resolveConfinedIndexVersionPath,
  runDiffIndex,
} from './diff-index-core.js';
import { aggregateFacets, buildFacetsJsonPayload } from './facets-core.js';
import {
  forceRetryIngestQuarantineEntry,
  listIngestQuarantine,
  quarantineManifestPath,
  recordIngestFailure,
  shouldRetryIngest,
} from './ingest-quarantine.js';
import { runQuarantine } from './cli-quarantine.js';
import { runLlm } from './cli-llm.js';
import { runCompareEval } from './cli-eval-compare.js';
import { runStats } from './cli-stats.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import { FaissStoreAdapter } from './faiss-store-adapter.js';
import {
  applyRelevanceGate,
  __resetRelevanceGateVerdictCacheForTests,
} from './relevance-gate.js';
import { evaluateRetrievalCase } from './retrieval-eval.js';
import { runQueryDecomposition } from './query-decomposition.js';
import { parseKnowledgeBaseResourceUri } from './mcp-resources.js';
import { makeTempDir } from './test-support/tempdir.js';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  jest.restoreAllMocks();
  __resetRelevanceGateVerdictCacheForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('repository audit regressions', () => {
  describe('HTTP transport malformed req.url & GET /mcp shutdown drain', () => {
    it('returns 400 Bad Request on malformed req.url instead of unhandledRejection', async () => {
      const host = new StreamableHttpHost({
        config: {
          transport: 'http',
          port: 0,
          bindAddr: '127.0.0.1',
          authToken: 'a-very-secret-token-for-test-use-only',
          allowedOrigins: [],
          allowedHosts: ['127.0.0.1', 'localhost'],
          maxSessions: 16,
          requestTimeoutMs: DEFAULT_MCP_REQUEST_TIMEOUT_MS,
          headersTimeoutMs: DEFAULT_MCP_HEADERS_TIMEOUT_MS,
          keepAliveTimeoutMs: DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS,
          maxConnections: DEFAULT_MCP_MAX_CONNECTIONS,
        },
        createMcpServer: () => new McpServer({ name: 'test', version: '0.0.0' }),
      });

      const server = await host.start();
      const port = (server.address() as net.AddressInfo).port;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const rawResponse = await new Promise<string>((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
          });
          const chunks: Buffer[] = [];
          socket.on('data', (chunk) => chunks.push(chunk));
          socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
          socket.on('error', reject);
        });
        expect(rawResponse).toMatch(/^HTTP\/1\.1 400 Bad Request/);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await host.stop();
      }
    });

    it('returns 400 Bad Request on malformed req.url in kb serve daemon instead of unhandledRejection', async () => {
      const daemon = await startDaemonServer({
        host: '127.0.0.1',
        port: 0,
        idleTimeoutMs: 0,
        handlers: {
          search: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          list: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          stats: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        },
      });
      const port = Number(daemon.url.port);
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const rawResponse = await new Promise<string>((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1', () => {
            socket.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
          });
          const chunks: Buffer[] = [];
          socket.on('data', (chunk) => chunks.push(chunk));
          socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
          socket.on('error', reject);
        });
        expect(rawResponse).toMatch(/^HTTP\/1\.1 400 Bad Request/);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await daemon.stop();
      }
    });

    it('does not count an open GET /mcp SSE stream in inFlight or stall stop()', async () => {
      const token = 'a-very-secret-token-for-test-use-only';
      const host = new StreamableHttpHost({
        config: {
          transport: 'http',
          port: 0,
          bindAddr: '127.0.0.1',
          authToken: token,
          allowedOrigins: [],
          allowedHosts: [],
          maxSessions: 16,
          requestTimeoutMs: DEFAULT_MCP_REQUEST_TIMEOUT_MS,
          headersTimeoutMs: DEFAULT_MCP_HEADERS_TIMEOUT_MS,
          keepAliveTimeoutMs: DEFAULT_MCP_KEEP_ALIVE_TIMEOUT_MS,
          maxConnections: DEFAULT_MCP_MAX_CONNECTIONS,
        },
        createMcpServer: () => new McpServer({ name: 'test', version: '0.0.0' }),
      });
      const server = await host.start();
      const port = (server.address() as net.AddressInfo).port;
      let sseReq: http.ClientRequest | null = null;
      try {
        // Initialize a session directly via POST /mcp so we own the session's
        // single GET /mcp SSE stream deterministically (no race with SDK auto-SSE).
        const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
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
              clientInfo: { name: 'audit-test', version: '0.0.0' },
            },
          }),
        });
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();
        await initRes.text();

        // Open the long-lived GET /mcp SSE stream and wait for its 200 headers
        // so the server's GET /mcp handler is demonstrably open before we check
        // inFlight and invoke host.stop().
        await new Promise<void>((resolve, reject) => {
          sseReq = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/mcp',
              method: 'GET',
              headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'text/event-stream',
                'Mcp-Session-Id': sessionId!,
              },
            },
            (res) => {
              res.on('error', () => {});
              if (res.statusCode !== 200) {
                reject(new Error(`expected 200 SSE stream, got ${res.statusCode}`));
                return;
              }
              resolve();
            },
          );
          sseReq.on('error', (err) => {
            if (host.getRuntimeStats().current_sessions > 0) reject(err);
          });
          sseReq.end();
        });

        const stats = host.getRuntimeStats();
        expect(stats.current_sessions).toBe(1);
        expect(stats.in_flight_requests).toBe(0);

        const startedAt = Date.now();
        await host.stop();
        expect(Date.now() - startedAt).toBeLessThan(3_000);
      } finally {
        (sseReq as http.ClientRequest | null)?.destroy();
        await host.stop().catch(() => {});
      }
    });
  });

  describe('mcp-resources URI parsing & canonicalization', () => {
    it('preserves valid kb:// URIs while rejecting traversal escapes', () => {
      expect(() => parseKnowledgeBaseResourceUri('kb://alpha/../secret.md')).toThrow(/escapes KB root/);
      expect(parseKnowledgeBaseResourceUri('kb://alpha/docs/ok.md')).toEqual({
        kbName: 'alpha',
        relativePath: 'docs/ok.md',
      });
    });
  });

  describe('daemon-client Unix socket ENOENT, premature close, and IPv6', () => {
    it('brackets IPv6 KB_DAEMON_HOST cleanly', () => {
      const endpoint = daemonEndpointFromEnv({ KB_DAEMON_HOST: '::1', KB_DAEMON_PORT: '17799' });
      expect(endpoint.url.href).toBe('http://[::1]:17799/');
    });

    it('maps nonexistent Unix socket ENOENT to null in tryFetchDaemonHealth', async () => {
      if (process.platform === 'win32') return;
      const dir = await createTempDir('kb-sock-enoent-');
      const missingSock = path.join(dir, 'does-not-exist.sock');
      await expect(
        tryFetchDaemonHealth({ env: { KB_DAEMON_SOCKET: missingSock }, timeoutMs: 250 }),
      ).resolves.toBeNull();
    });

    it('rejects promptly with DaemonUnavailableError when Unix socket closes mid-response', async () => {
      if (process.platform === 'win32') return;
      const dir = await createTempDir('kb-sock-reset-');
      const sockPath = path.join(dir, 'reset.sock');
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
        res.write('{"partial":');
        res.socket?.destroy();
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      try {
        const startedAt = Date.now();
        await expect(
          fetchDaemonHealth({ env: { KB_DAEMON_SOCKET: sockPath }, timeoutMs: 500 }),
        ).rejects.toBeInstanceOf(DaemonUnavailableError);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('project-config allowlist and CONFIG_SCHEMA parity', () => {
    it('accepts every CONFIG_SCHEMA variable name', () => {
      const missing = CONFIG_SCHEMA.map((s) => s.name).filter((name) => !isAllowedProjectConfigKey(name));
      expect(missing).toEqual([]);
    });

    it('rejects dangerous non-KB env vars and non-finite numbers in .kbrc', async () => {
      const dir = await createTempDir('kb-projcfg-');
      await fsp.writeFile(
        path.join(dir, 'kb.config.yaml'),
        'NODE_OPTIONS: "--require=/tmp/evil.js"\n',
      );
      expect(() => loadProjectConfig(dir)).toThrow(ProjectConfigError);

      await fsp.writeFile(
        path.join(dir, 'kb.config.yaml'),
        'KB_RERANK_TOP_N: .inf\n',
      );
      expect(() => loadProjectConfig(dir)).toThrow(/finite numeric/);
    });
  });

  describe('js-yaml frontmatter single-line serialization (lineWidth: -1)', () => {
    it('keeps multi-word values on a single line in rewriteFrontmatter, buildSnapshotNote, and cli-promote', () => {
      const rewritten = rewriteFrontmatter(
        '---\ntitle: My Great Architecture RFC\n---\nBody\n',
        (fm) => ({ ...fm, status: 'verified' }),
      );
      expect(rewritten.newContent).toContain('title: My Great Architecture RFC\n');
      expect(rewritten.newContent).not.toContain('title: >-');

      const snap = buildSnapshotNote({
        title: 'My Great Architecture RFC',
        sourceUrl: 'https://example.com/rfc',
        fetchedAt: '2026-12-04T00:00:00.000Z',
        contentSha256: 'a'.repeat(64),
        contentType: 'text/html',
        httpStatus: 200,
        byteCount: 42,
        text: 'Hello world',
      });
      expect(snap).toContain('title: My Great Architecture RFC\n');
      expect(snap).not.toContain('title: >-');

      const promoted = applyFrontmatterUpdates(
        '---\ntitle: My Great Architecture RFC\n---\nBody\n',
        { tier: 'validated' },
      );
      expect(promoted.newContent).toContain('title: My Great Architecture RFC\n');
      expect(promoted.newContent).not.toContain('title: >-');
    });
  });

  describe('url-snapshot proxy:false SSRF bypass & empty DNS guard', () => {
    it('ignores HTTP_PROXY env var and connects directly via guardedLookup', async () => {
      let proxyHits = 0;
      const trapProxy = http.createServer((_req, res) => {
        proxyHits += 1;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('FROM_PROXY');
      });
      const targetServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('DIRECT_TARGET');
      });
      await new Promise<void>((resolve) => trapProxy.listen(0, '127.0.0.1', resolve));
      await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
      const proxyPort = (trapProxy.address() as net.AddressInfo).port;
      const targetPort = (targetServer.address() as net.AddressInfo).port;

      const prevHttpProxy = process.env.HTTP_PROXY;
      const prevHttpProxyLower = process.env.http_proxy;
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
      process.env.http_proxy = `http://127.0.0.1:${proxyPort}`;
      let lookupCalls = 0;
      try {
        const snap = await fetchUrlSnapshot(
          `http://direct.example.test:${targetPort}/note`,
          { maxBytes: 4096, timeoutMs: 2000, maxRedirects: 0, allowLocalNetwork: true },
          {
            lookup: async () => {
              lookupCalls += 1;
              return [{ address: '127.0.0.1', family: 4 }];
            },
          },
        );
        expect(snap.body.toString('utf-8')).toBe('DIRECT_TARGET');
        expect(proxyHits).toBe(0);
        expect(lookupCalls).toBeGreaterThanOrEqual(1);
      } finally {
        if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
        else process.env.HTTP_PROXY = prevHttpProxy;
        if (prevHttpProxyLower === undefined) delete process.env.http_proxy;
        else process.env.http_proxy = prevHttpProxyLower;
        await new Promise<void>((resolve) => trapProxy.close(() => resolve()));
        await new Promise<void>((resolve) => targetServer.close(() => resolve()));
      }
    });

    it('rejects cleanly with UrlSnapshotError when connection-time DNS returns []', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        await expect(
          fetchUrlSnapshot(
            'http://empty-dns.example.test/page',
            { maxBytes: 4096, timeoutMs: 2000, maxRedirects: 0, allowLocalNetwork: true },
            { lookup: async () => [] },
          ),
        ).rejects.toBeInstanceOf(UrlSnapshotError);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  describe('triggerWatcher native ESM execution', () => {
    it('defers to an active .reindex.run.json in native Node ESM (proving no CJS require error)', async () => {
      const faissDir = await createTempDir('kb-esm-defer-');
      const runStatePath = path.join(faissDir, '.reindex.run.json');
      await fsp.writeFile(
        runStatePath,
        JSON.stringify({
          schema_version: 'reindex-run.v1',
          pid: process.pid,
          started_at: new Date().toISOString(),
          kbs_in_scope: ['alpha'],
          hostname: os.hostname(),
        }),
        'utf-8',
      );
      const script = [
        'import { ReindexTriggerWatcher } from "./build/triggerWatcher.js";',
        'const w = new ReindexTriggerWatcher("/tmp/nonexistent-trigger-audit", async () => {}, 1000);',
        'console.log(JSON.stringify({ defer: w.shouldDeferToReindex() }));',
      ].join('\n');
      const activeStdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: { ...process.env, FAISS_INDEX_PATH: faissDir },
        encoding: 'utf-8',
      });
      expect(JSON.parse(activeStdout.trim())).toEqual({ defer: true });

      await fsp.unlink(runStatePath);
      const idleStdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: { ...process.env, FAISS_INDEX_PATH: faissDir },
        encoding: 'utf-8',
      });
      expect(JSON.parse(idleStdout.trim())).toEqual({ defer: false });
    });
  });

  describe('KnowledgeBaseServer startup warmup lock coordination', () => {
    it('awaits in-flight activeWarmupPromise before refreshSync acquires withWriteLock and clears it in finally', async () => {
      const modelDir = await createTempDir('kb-warmup-coord-');
      const server = new KnowledgeBaseServer();
      const events: string[] = [];
      let releaseWarmup!: () => void;
      const warmupBlocker = new Promise<void>((resolve) => {
        releaseWarmup = () => {
          events.push('warmup-done');
          resolve();
        };
      });
      const internals = server as unknown as {
        activeWarmupPromise: Promise<void> | null;
        warmActiveManager: () => Promise<void>;
        shutdown: () => Promise<void>;
        refreshForRetrieve: (
          manager: { modelDir: string; hasLoadedIndex: boolean; updateIndex: (kb?: string) => Promise<void> },
          kb: string | undefined,
          kbs: readonly string[] | undefined,
        ) => Promise<unknown>;
      };
      internals.activeWarmupPromise = warmupBlocker;

      const fakeManager = {
        modelDir,
        hasLoadedIndex: true,
        updateIndex: async () => {
          events.push('refresh-updateIndex');
        },
      };

      const refreshPromise = internals.refreshForRetrieve(fakeManager, 'alpha', undefined);
      await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([]);

      releaseWarmup();
      await refreshPromise;
      expect(events).toEqual(['warmup-done', 'refresh-updateIndex']);

      // Verify warmActiveManager clears activeWarmupPromise in finally even when warmup settles/fails.
      internals.activeWarmupPromise = Promise.resolve();
      await internals.warmActiveManager();
      expect(internals.activeWarmupPromise).toBeNull();
      await internals.shutdown();
    });
  });

  describe('diff-index-core confinement, empty-result stability, and __proto__ safety', () => {
    it('rejects absolute paths and traversal in resolveConfinedIndexVersionPath', () => {
      const modelDir = '/tmp/model-dir';
      expect(resolveConfinedIndexVersionPath('3', modelDir)).toBe(path.join(modelDir, 'index.v3'));
      expect(resolveConfinedIndexVersionPath('index.v12', modelDir)).toBe(path.join(modelDir, 'index.v12'));
      expect(() => resolveConfinedIndexVersionPath('/etc/passwd', modelDir)).toThrow(/version selector/);
      expect(() => resolveConfinedIndexVersionPath('../../etc', modelDir)).toThrow(/version selector/);
      expect(() => resolveConfinedIndexVersionPath('index.v1/../v2', modelDir)).toThrow(/version selector/);
    });

    it('reports stability_score=0 and churn_score=1 when one index returns empty results', async () => {
      const dir = await createTempDir('kb-diff-empty-');
      const v1 = path.join(dir, 'index.v1');
      const v2 = path.join(dir, 'index.v2');
      for (const v of [v1, v2]) {
        await fsp.mkdir(v, { recursive: true });
        await fsp.writeFile(path.join(v, 'faiss.index'), '');
        await fsp.writeFile(path.join(v, 'docstore.json'), '{}');
      }
      let current = v1;
      const report = await runDiffIndex({
        manager: {
          loadFromVersionDir: async (p) => { current = p; },
          similaritySearch: async () =>
            current === v1
              ? [{ pageContent: 'doc', metadata: { source: 'a.md', chunkIndex: 0 }, score: 0.1 }]
              : [],
        },
        before: v1,
        after: v2,
        queries: [{ query: 'test', kb: '__proto__' }],
        topK: 5,
        threshold: 1.5,
      });
      expect(report.queries[0].stability_score).toBe(0);
      expect(report.queries[0].churn_score).toBe(1);
      expect(report.summary.stable_queries).toBe(0);
      expect(report.summary.moved_queries).toBe(1);
      expect(Object.prototype.hasOwnProperty.call(report.summary.by_kb, '__proto__')).toBe(true);
      expect(JSON.parse(JSON.stringify(report)).summary.by_kb['__proto__']).toBeDefined();
    });

    it('handles __proto__ facet safely in facets-core without mutating prototype', () => {
      const agg = aggregateFacets([{ title: 'hello' }], ['__proto__', 'toString']);
      const payload = buildFacetsJsonPayload({ kbs: ['alpha'], notesScanned: 1, facets: agg });
      expect(Object.getPrototypeOf(payload.facets)).toBeNull();
      expect(JSON.parse(JSON.stringify(payload)).facets['__proto__']).toEqual([]);
    });
  });

  describe('ingest-quarantine dead-letter retry, null JSONL resilience, and CLI traversal', () => {
    it('unblocks dead-lettered entries on forceRetryIngestQuarantineEntry and ignores JSON null lines', async () => {
      const kbDir = await createTempDir('kb-quarantine-retry-');
      const t0 = new Date('2026-12-04T00:00:00.000Z');
      for (let i = 0; i < 5; i += 1) {
        await recordIngestFailure({
          kbPath: kbDir,
          relativePath: 'bad.md',
          sourceHash: 'abc',
          error: Object.assign(new Error('bad input'), { code: 'EINVAL' }),
          now: new Date(t0.getTime() + i * 60_000),
          maxRetries: 5,
        });
      }
      const before = await shouldRetryIngest(kbDir, 'bad.md', { now: new Date(t0.getTime() + 999_999_999), maxRetries: 5 });
      expect(before.retry).toBe(false);
      expect(before.reason).toBe('dead_lettered');

      const retried = await forceRetryIngestQuarantineEntry(kbDir, 'bad.md', new Date(t0.getTime() + 1_000_000));
      expect(retried).not.toBeNull();
      expect(retried?.retry_count).toBe(0);

      const after = await shouldRetryIngest(kbDir, 'bad.md', { now: new Date(t0.getTime() + 1_000_001), maxRetries: 5 });
      expect(after.retry).toBe(true);

      await fsp.appendFile(quarantineManifestPath(kbDir), 'null\n', 'utf-8');
      await expect(listIngestQuarantine(kbDir)).resolves.toHaveLength(1);
    });

    it('rejects traversal/escaping-symlink KB names while allowing valid mixed-case KB names in kb quarantine CLI', async () => {
      const rootDir = await createTempDir('kb-quarantine-cli-root-');
      const outsideDir = await createTempDir('kb-quarantine-cli-outside-');
      await fsp.mkdir(path.join(rootDir, 'Work'), { recursive: true });
      await fsp.symlink(outsideDir, path.join(rootDir, 'EscapeLink'));

      const makeRealDeps = () => {
        const stderr: string[] = [];
        const stdout: string[] = [];
        return {
          stderr,
          stdout,
          deps: {
            listKnowledgeBases: async () => ['Work'],
            resolveKnowledgeBaseDir: (_root: string, name: string) => resolveKnowledgeBaseDir(rootDir, name),
            listIngestQuarantine: async () => [],
            removeIngestQuarantineEntry: async () => false,
            clearIngestQuarantine: async () => 0,
            removeIngestQuarantineForModel: async () => 0,
            forceRetryIngestQuarantineEntry: async () => null,
            ackIngestQuarantineEntry: async () => null,
            stdout: (t: string) => { stdout.push(t); },
            stderr: (t: string) => { stderr.push(t); },
          },
        };
      };

      const traversal = makeRealDeps();
      expect(await runQuarantine(['list', '--kb=../../outside'], traversal.deps)).toBe(1);
      expect(traversal.stderr.join('')).toMatch(/invalid knowledge base name/);

      const symlinkEscape = makeRealDeps();
      expect(await runQuarantine(['list', '--kb=EscapeLink'], symlinkEscape.deps)).toBe(1);
      expect(symlinkEscape.stderr.join('')).toMatch(/escapes|outside|not found/i);

      const mixedCase = makeRealDeps();
      expect(await runQuarantine(['list', '--kb=Work', '--format=json'], mixedCase.deps)).toBe(0);
      expect(JSON.parse(mixedCase.stdout.join(''))).toEqual({ entries: [] });
    });
  });

  describe('CLI dispatcher, kb llm, kb eval --compare-index, and kb stats --kb', () => {
    it('does not treat -h / --help after -- as help for the outer kb subcommand', () => {
      // `kb capture` without --kb fails validation with exit 2 — previously
      // wantsHelp() saw `-h` after `--` and printed CAPTURE_HELP with exit 0!
      const result = spawnSync(process.execPath, ['build/cli.js', 'capture', '--', 'df', '-h'], {
        cwd: process.cwd(),
        encoding: 'utf-8',
      });
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/--kb/);
    });

    it('catches async subcommand errors inside runLlm instead of throwing uncaught', async () => {
      let stderr = '';
      jest.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
        stderr += chunk.toString();
        return true;
      });
      const code = await runLlm(['status', '--format=xml']);
      expect(code).toBe(1);
      expect(stderr).toContain('kb llm: invalid --format: --format=xml');
    });

    it('reads top-level ScoredDocument.score in kb eval --compare-index', async () => {
      const dir = await createTempDir('kb-eval-cmp-');
      const v1 = path.join(dir, 'index.v1');
      const v2 = path.join(dir, 'index.v2');
      for (const v of [v1, v2]) {
        await fsp.mkdir(v, { recursive: true });
        await fsp.writeFile(path.join(v, 'faiss.index'), '');
        await fsp.writeFile(path.join(v, 'docstore.json'), '{}');
      }
      let current = v1;
      const report = await runCompareEval({
        fixture: {
          gate: false,
          cases: [
            {
              name: 'c1',
              query: 'architecture',
              requiredSources: ['a.md'],
              forbiddenSources: [],
              expectedMetadata: [],
              stalePolicy: 'allow_stale',
              relevanceJudgments: [],
              k: 3,
              threshold: 1.5,
            },
          ],
        },
        before: v1,
        after: v2,
        defaultK: 3,
        defaultThreshold: 1.5,
        defaultMode: 'dense',
        manager: {
          loadFromVersionDir: async (p: string) => { current = p; },
          similaritySearch: async () => [
            {
              pageContent: 'text',
              metadata: { source: 'a.md', relativePath: 'a.md' },
              score: current === v1 ? 0.5 : 0.25,
            },
          ],
        } as unknown as FaissIndexManager,
      });
      expect(report.cases[0].before.top_scores).toEqual([0.5]);
      expect(report.cases[0].after.top_scores).toEqual([0.25]);
      expect(report.cases[0].changes.mean_score_delta).toBeCloseTo(-0.25);
    });

    it('forwards --kb to tryReadDaemonStatsPayload in runStats', async () => {
      const received: Array<{ timeoutMs?: number; kb?: string } | undefined> = [];
      const stdout: string[] = [];
      const code = await runStats(
        ['--kb=work', '--format=json'],
        {
          bootstrapLayout: async () => {},
          resolveActiveModel: async () => 'fake__test',
          loadManagerForModel: async () => { throw new Error('should not load locally'); },
          loadWithJsonRetry: async () => {},
          computeKbStats: async () => { throw new Error('should not compute locally'); },
          tryReadDaemonStatsPayload: async (opts) => {
            received.push(opts);
            return {
              schema_version: 'kb.stats.v1',
              generated_at: '2026-12-04T00:00:00.000Z',
              server: { version: '0.3.0', commit: 'abc1234', uptime_seconds: 1 },
              active_model: { id: 'fake__test', provider: 'fake', name: 'test', index_type: 'flat' },
              corpus: {
                knowledge_bases: 1,
                documents: 1,
                chunks: 1,
                total_bytes: 10,
                by_kb: [],
              },
              index: {
                active_version: 'index.v0',
                version_count: 1,
                disk_bytes: 10,
                mtime: null,
                vector_count: 1,
                dimensions: 4,
              },
              quarantine: { total: 0, dead_lettered: 0 },
              caches: {
                query_embedding: { entries: 0, hits: 0, misses: 0 },
                extraction_text: { entries: 0, disk_bytes: 0 },
              },
            } as unknown as Awaited<ReturnType<typeof import('./kb-stats.js').computeKbStats>>;
          },
          readBuildInfo: () => ({ version: '0.3.0', commit: 'abc1234', dirty: false }),
          stdout: (t) => { stdout.push(t); },
          stderr: () => {},
        },
        { preferDaemon: true },
      );
      expect(code).toBe(0);
      expect(received).toEqual([{ kb: 'work' }]);
    });
  });

  describe('FaissStoreAdapter empty/zero-k SIGABRT guard', () => {
    it('returns [] without calling native search when ntotal===0 or k<=0', async () => {
      const vectorSpy = jest.fn(async () => {
        throw new Error('native search should not be called');
      });
      const fakeStore = {
        index: { ntotal: () => 0, getDimension: () => 4 },
        docstore: { _docs: new Map() },
        similaritySearchVectorWithScore: vectorSpy,
      } as unknown as FaissStore;
      const adapter = FaissStoreAdapter.fromStore(fakeStore);
      const getQueryEmbedding = jest.fn(async () => ({
        embedding: [1, 0, 0, 0],
        status: 'miss' as const,
        telemetry: {
          enabled: false,
          outcome: 'miss' as const,
          model_id: 'fake__test',
          elapsed_ms: 0,
        },
      }));
      await expect(
        adapter.similaritySearchUsingBestPath({ query: 'q', k: 5, getQueryEmbedding }),
      ).resolves.toEqual([]);
      expect(vectorSpy).not.toHaveBeenCalled();
      expect(getQueryEmbedding).not.toHaveBeenCalled();

      const nonEmptyStore = {
        index: { ntotal: () => 2, getDimension: () => 4 },
        docstore: { _docs: new Map() },
        similaritySearchVectorWithScore: vectorSpy,
      } as unknown as FaissStore;
      const adapter2 = FaissStoreAdapter.fromStore(nonEmptyStore);
      await expect(
        adapter2.similaritySearchUsingBestPath({ query: 'q', k: 0, getQueryEmbedding }),
      ).resolves.toEqual([]);
      expect(vectorSpy).not.toHaveBeenCalled();
    });
  });

  describe('relevance-gate failed-judge caching & terminal rescue', () => {
    it('does not cache failed Stage B verdicts so subsequent queries retry once LLM recovers', async () => {
      let attemptCalls = 0;
      let failJudge = true;
      const fetchImpl: typeof fetch = (async (_url, init) => {
        attemptCalls += 1;
        if (failJudge) {
          return new Response('unavailable', { status: 503 });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userText = body.messages?.find((m) => m.role === 'user')?.content ?? '';
        const idMatch = /"id":\s*"([^"]+)"/.exec(userText);
        const candidateId = idMatch?.[1] ?? 'c1';
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overall: 'relevant',
                    decisions: [{ id: candidateId, keep: true, reason: 'matches' }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const input = {
        query: 'deploy runbook',
        taskContext: 'need exact steps for rolling back a production deployment safely',
        process: 'mcp' as const,
        candidates: [
          {
            pageContent: 'Production deployment rollback runbook steps',
            metadata: { source: 'src/relevance-gate.ts', chunkIndex: 0 },
            score: 0.2,
          },
        ],
        denseDistanceById: new Map([['src/relevance-gate.ts#0', 0.2]]),
        config: {
          enabled: true,
          scoreFloor: 0.95,
          judgeInputLimit: 5,
          judgeEndpoint: 'http://127.0.0.1:18080/v1/chat/completions',
          judgeModel: 'test-judge',
          judgeTimeoutMs: 5000,
          minTaskContextTokens: 4,
          emptyVerdictEnabled: true,
        },
        fetchImpl,
      };

      const first = await applyRelevanceGate(input);
      expect(first.verdict.judge.status).toBe('failed');
      const callsAfterFirst = attemptCalls;
      failJudge = false;
      const second = await applyRelevanceGate(input);
      expect(second.verdict.judge.status).toBe('succeeded');
      expect(attemptCalls).toBeGreaterThan(callsAfterFirst);
    });

    it('terminal rescue picks afterA1[0] instead of A1-dropped row and removes it from verdict.dropped', async () => {
      const fetchImpl: typeof fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overall: 'relevant',
                    verdicts: [
                      {
                        id: 'src/relevance-gate.ts#0',
                        decision: 'drop',
                        reason: 'production deployment rollback',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const farDoc = {
        pageContent: 'unrelated far away text',
        metadata: { source: 'src/cli.ts', chunkIndex: 0 },
        score: 1.5,
      };
      const nearDoc = {
        pageContent: 'production deployment rollback runbook details',
        metadata: { source: 'src/relevance-gate.ts', chunkIndex: 0 },
        score: 0.2,
      };
      const res = await applyRelevanceGate({
        query: 'deploy runbook',
        taskContext: 'need exact steps for rolling back a production deployment safely',
        process: 'mcp',
        candidates: [farDoc, nearDoc],
        denseDistanceById: new Map([
          ['src/cli.ts#0', 1.5],
          ['src/relevance-gate.ts#0', 0.2],
        ]),
        config: {
          enabled: true,
          scoreFloor: 0.95,
          judgeInputLimit: 5,
          judgeEndpoint: 'http://127.0.0.1:18080/v1/chat/completions',
          judgeModel: 'test-judge',
          judgeTimeoutMs: 5000,
          minTaskContextTokens: 4,
          emptyVerdictEnabled: true,
        },
        fetchImpl,
      });

      expect(res.results).toHaveLength(1);
      expect(res.results[0].metadata.source).toBe('src/relevance-gate.ts');
      expect(res.verdict.low_confidence).toBe(true);
      expect(res.verdict.output_count + res.verdict.dropped.length).toBe(res.verdict.input_count);
      expect(res.verdict.dropped.some((d) => d.id === 'src/relevance-gate.ts#0')).toBe(false);
    });
  });

  describe('retrieval-eval alphaNdcgAt deduplication & query-decomposition timeout rejection', () => {
    it('bounds alphaNdcgAtK to <= 1.0 when duplicate chunks of the same judged source appear', () => {
      const evaluated = evaluateRetrievalCase(
        {
          name: 'dup-chunks',
          query: 'deploy',
          requiredSources: ['runbooks/deploy.md'],
          forbiddenSources: [],
          expectedMetadata: [],
          stalePolicy: 'allow_stale',
          relevanceJudgments: [{ source: 'runbooks/deploy.md', relevance: 1, groups: ['procedure'] }],
          k: 3,
          threshold: 1.5,
        },
        [
          { pageContent: 'c1', metadata: { source: 'runbooks/deploy.md', chunkIndex: 0 }, score: 0.1 },
          { pageContent: 'c2', metadata: { source: 'runbooks/deploy.md', chunkIndex: 1 }, score: 0.2 },
          { pageContent: 'c3', metadata: { source: 'runbooks/deploy.md', chunkIndex: 2 }, score: 0.3 },
        ],
        {
          indexMtime: null,
          modifiedFiles: 0,
          newFiles: 0,
        },
      );
      expect(evaluated.diversityMetrics.intent?.alphaNdcgAtK).toBeLessThanOrEqual(1);
      expect(evaluated.diversityMetrics.intent?.alphaNdcgAtK).toBeCloseTo(1, 6);
    });

    it('does not leak unhandledRejection when provider rejects after deadline timeout', async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        const result = await runQueryDecomposition({
          query: 'how does X compare to Y',
          k: 3,
          budget: { maxSubqueries: 3, maxIterations: 2, maxTotalCandidates: 30, timeoutMs: 20 },
          provider: {
            name: 'local-llm',
            decompose: () =>
              new Promise((_resolve, reject) => {
                setTimeout(() => reject(new Error('late rejection after timeout')), 40);
              }),
            judgeSufficiency: async () => ({ sufficient: false, missingAspects: ['other'] }),
          },
          retrieveSubquery: async () => [],
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(result.trace.stopReason).toBe('timeout');
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });
});
