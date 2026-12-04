import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as fsp from 'node:fs/promises';
import { runList } from './cli-list.js';
import { createRunSearchDeps, runSearch, type RunSearchDeps } from './cli-search.js';
import { captureProcessOutput, extractVerbosity, parseNonNegativeIntFlag, type Verbosity } from './cli-shared.js';
import { EXIT } from './cli-exit-codes.js';
import { createRunStatsDeps, runStats, type RunStatsDeps } from './cli-stats.js';
import {
  isMetricsExportEnabled,
  OPENMETRICS_CONTENT_TYPE,
} from './config/metrics-export.js';
import {
  daemonUrlFromEnv,
  daemonEndpointFromEnv,
  assertDaemonSocketPath,
  tryFetchDaemonHealth,
  type DaemonAdmissionHealth,
  type DaemonBuildHealth,
  type DaemonCommand,
  type DaemonEndpoint,
  type DaemonHealth,
  type DaemonOwnership,
  type DaemonPrewarmHealth,
  type DaemonRunResult,
} from './daemon-client.js';
import { isPidAlive } from './process-liveness.js';
import { readBuildInfo, type BuildInfo } from './build-info.js';
import {
  DaemonAdmissionGate,
  DAEMON_RETRY_AFTER_SECONDS,
  DRAIN_FORCE_EXIT_GRACE_MS,
  MAX_DAEMON_DRAIN_TIMEOUT_MS,
  resolveDaemonAdmissionConfig,
  resolveDaemonDrainTimeoutMs,
  type DaemonAdmissionConfig,
} from './daemon-admission.js';
import {
  formatKbStatsOpenMetrics,
  openMetricsFamilyName,
  openMetricsReference,
} from './prometheus-export.js';
import { searchLatencyMetrics, type SearchLatencyMode } from './search-latency-metrics.js';
import { searchStageDurationsFromTiming } from './timing-core.js';
import {
  computeKbStats,
  CorpusSizeCache,
  type ComputeCorpusSizes,
  type KbStatsPayload,
} from './kb-stats.js';
import { LexicalIndexCache } from './lexical-index-cache.js';
import type { LexicalIndex } from './lexical-index.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { resolveActiveModel } from './model-resolution.js';
import { modelDir, resolveFaissIndexBinaryPath } from './model-storage-layout.js';
import { listKnowledgeBases } from './kb-fs.js';
import { logger } from './logger.js';

export const SERVE_HELP = `kb serve — resident local daemon for warm CLI reads

Usage:
  kb serve [--host=127.0.0.1] [--port=17799] [--socket=/path/to/kb.sock] [--idle-timeout-ms=300000] [--warm]
  kb serve status [--json]
  kb serve stop [--json]

Starts a local JSON HTTP daemon used by \`kb search --daemon\`.
The daemon accepts read-only search/list/stats requests and exits after the
idle timeout.

\`kb serve status\` reports whether a daemon is reachable at the configured
URL along with its PID, idle timeout, supported commands, uptime, and the
build (version + commit) it is serving. \`kb serve status\` itself never starts
or stops a daemon; use \`kb serve stop\` to stop one. When \`kb search --daemon\`
cannot reach a daemon it prints a one-line notice to stderr and runs the search
directly.

\`kb serve stop\` gracefully stops the daemon reachable at the configured URL:
it reads the PID from \`GET /health\`, sends SIGTERM (triggering the daemon's
graceful drain), and polls \`/health\` until the daemon stops answering. It
signals only a daemon reachable over loopback or a Unix-domain socket, and only
when the reported PID is a live local process; a non-loopback URL is refused
(exit 2). If no daemon is running it reports that and exits 3.

Options:
  --host=<host>             Loopback host to bind (default: 127.0.0.1).
  --port=<port>             TCP port to bind (default: 17799; 0 for tests).
  --socket=<path>           Unix-domain socket to bind instead of TCP.
  --idle-timeout-ms=<ms>    Stop after this much idle time (default: 300000;
                            0 disables; max: 2147483647).
  --warm                    Pre-warm the active model, FAISS index, and
                            lexical indexes before the daemon reports ready.
  --json                    \`kb serve status\`: emit the daemon health JSON;
                            \`kb serve stop\`: emit the stop-result JSON.
  --quiet, -q               Suppress the "listening on" line (and the \`status\`
                            "start one with" hint), leaving only errors.
  --verbose, -v             Reserved for extra diagnostics.
  --help, -h                Show this help.

Environment:
  KB_DAEMON_URL             Daemon URL queried by \`kb serve status\` and
                            \`kb search --daemon\` (default
                            http://127.0.0.1:17799).
  KB_DAEMON_SOCKET          Unix-domain socket path queried by clients and
                            bound by \`kb serve\` when KB_DAEMON_URL is unset.
  KB_METRICS_EXPORT         Set to \`on\` to expose OpenMetrics text at
                            \`GET /metrics\` on the loopback daemon.
  KB_DAEMON_MAX_CONCURRENCY Max requests the daemon runs at once before
                            queueing (default 8).
  KB_DAEMON_QUEUE_MAX       Max requests queued beyond the concurrency cap
                            before the daemon replies 429 + Retry-After
                            (default 128; 0 rejects immediately when full).
  KB_DAEMON_PREWARM         Set to \`on\` to enable the same startup pre-warm
                            as \`kb serve --warm\`.

Exit codes:
  0   daemon started, \`kb serve status\` found a reachable daemon, or
      \`kb serve stop\` stopped the running daemon
  1   runtime error (includes \`kb serve stop\` failing to signal or confirm
      shutdown of the daemon)
  2   invalid arguments or environment (includes \`kb serve stop\` refusing a
      non-local daemon URL)
  3   \`kb serve status\`/\`kb serve stop\`: no daemon reachable at the
      configured URL (for \`stop\`, nothing to stop)
`;

/** Read-only commands the daemon accepts, advertised by \`GET /health\`. */
const DAEMON_COMMANDS: readonly DaemonCommand[] = ['search', 'list', 'stats'];

interface ServeArgs {
  host: string;
  port: number;
  socketPath: string | null;
  idleTimeoutMs: number;
  ownership: DaemonOwnership;
  warm: boolean;
}

export interface DaemonPrewarmResult {
  modelId: string;
  lexicalKbs: number;
}

export interface DaemonCommandHandlers {
  search: (args: string[]) => Promise<DaemonRunResult>;
  list: (args: string[]) => Promise<DaemonRunResult>;
  stats: (args: string[]) => Promise<DaemonRunResult>;
  prewarm?: () => Promise<DaemonPrewarmResult>;
}

export interface StartDaemonServerOptions extends Partial<ServeArgs> {
  handlers?: DaemonCommandHandlers;
  metricsHandler?: () => Promise<string>;
  /**
   * Admission-control bounds (issue #648). Defaults are resolved from
   * `KB_DAEMON_MAX_CONCURRENCY` / `KB_DAEMON_QUEUE_MAX`; tests pass an
   * explicit config so the cap/queue/429 behaviour is deterministic.
   */
  admission?: DaemonAdmissionConfig;
  /**
   * Build provenance surfaced on `/health` (issue #1020). Defaults to
   * `readBuildInfo()` resolved once at startup; tests inject a fixed value so
   * the health snapshot is deterministic.
   */
  buildInfo?: BuildInfo;
  /**
   * Socket-hardening bounds for the daemon's HTTP server (issue #1029). Unset
   * fields fall back to the `DEFAULT_DAEMON_*` constants via
   * `resolveDaemonHttpLimits`; tests pass explicit values to assert they are
   * applied to the listening server.
   */
  httpLimits?: Partial<DaemonHttpLimits>;
}

export interface DaemonCommandHandlerOptions {
  lexicalIndexLoader?: (kbName: string, kbPath: string) => Promise<LexicalIndex>;
  lexicalIndexFreshLoader?: (kbName: string, kbPath: string) => Promise<LexicalIndex>;
  lexicalIndexInvalidator?: (kbName: string, kbPath: string) => void | Promise<void>;
  denseIndexMetadataReader?: (modelId: string) => Promise<DenseIndexMetadata>;
  knowledgeBasesRootDir?: string;
  listKnowledgeBasesImpl?: typeof listKnowledgeBases;
  resolveActiveModelImpl?: typeof resolveActiveModel;
  loadManagerForModel?: RunSearchDeps['loadManagerForModel'];
  loadWithJsonRetry?: RunSearchDeps['loadWithJsonRetry'];
  runSearchImpl?: typeof runSearch;
  runListImpl?: typeof runList;
  runStatsImpl?: typeof runStats;
  /**
   * Issue #878 — underlying corpus-size enumeration wrapped by the daemon's
   * `CorpusSizeCache`. Tests inject a spy to assert consecutive scrapes walk
   * the corpus at most once. Defaults to the real `computeCorpusSizes`.
   */
  corpusSizeLoader?: ComputeCorpusSizes;
}

interface DenseIndexMetadata {
  path: string | null;
  mtimeMs: number;
  size: number;
}

export interface ResidentDaemon {
  server: http.Server;
  url: URL;
  stop: () => Promise<void>;
  closed: Promise<void>;
  /**
   * Admission gate (issue #648). Exposed so the shutdown path (issue #735)
   * can close it to new requests and await `whenIdle()` before stopping.
   */
  admission: DaemonAdmissionGate;
}

/**
 * Upper bound (ms) for `--idle-timeout-ms` / `idleTimeoutMs` (#1366). Node's
 * `setTimeout` stores the delay in a signed 32-bit integer, so any value above
 * `2^31 - 1` (~24.8 days) overflows and fires after 1ms instead.
 */
export const MAX_IDLE_TIMEOUT_MS = 2_147_483_647;

const DEFAULT_SERVE_ARGS: ServeArgs = {
  host: '127.0.0.1',
  port: 17799,
  socketPath: null,
  idleTimeoutMs: 300_000,
  ownership: 'manual',
  warm: false,
};

/**
 * Socket-hardening bounds for the resident daemon's HTTP server (issue #1029).
 * Like the remote HTTP/SSE host, the daemon was created with no explicit
 * requestTimeout / headersTimeout / keepAliveTimeout / maxConnections, so a
 * slow/abusive client could hold a connection — and an admission slot — open
 * indefinitely. These are applied explicitly in `startDaemonServer`.
 *
 * Timeout defaults mirror Node's own current defaults (defence-in-depth, not a
 * behaviour change). The daemon is a loopback read cache fronted by the
 * admission gate (default concurrency 8 / queue 128), so a connection cap of
 * 256 leaves generous headroom while bounding raw socket count. A timeout of
 * `0` disables that timeout; a `maxConnections` of `0` leaves the count
 * unbounded because the cap assignment is skipped (Node itself treats a literal
 * `maxConnections = 0` as refuse-all, so it must not be assigned).
 */
export const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 300_000;
export const DEFAULT_DAEMON_HEADERS_TIMEOUT_MS = 60_000;
export const DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_DAEMON_MAX_CONNECTIONS = 256;

export interface DaemonHttpLimits {
  requestTimeoutMs: number;
  headersTimeoutMs: number;
  keepAliveTimeoutMs: number;
  maxConnections: number;
}

/**
 * Resolve the effective daemon socket-hardening bounds, filling any unset
 * field with its `DEFAULT_DAEMON_*` constant. Exposed so tests and callers can
 * assert/override the applied values deterministically.
 */
export function resolveDaemonHttpLimits(
  overrides?: Partial<DaemonHttpLimits>,
): DaemonHttpLimits {
  return {
    requestTimeoutMs: overrides?.requestTimeoutMs ?? DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
    headersTimeoutMs: overrides?.headersTimeoutMs ?? DEFAULT_DAEMON_HEADERS_TIMEOUT_MS,
    keepAliveTimeoutMs: overrides?.keepAliveTimeoutMs ?? DEFAULT_DAEMON_KEEP_ALIVE_TIMEOUT_MS,
    maxConnections: overrides?.maxConnections ?? DEFAULT_DAEMON_MAX_CONNECTIONS,
  };
}

export async function runServe(rest: string[]): Promise<number> {
  // Issue #739 — resolve the shared --quiet/--verbose flags before dispatching.
  const { verbosity, rest: args } = extractVerbosity(rest);
  if (args[0] === 'status') {
    return runServeStatus(args.slice(1), verbosity);
  }
  if (args[0] === 'stop') {
    return runServeStop(args.slice(1), verbosity);
  }

  let parsed: ServeArgs;
  try {
    parsed = parseServeArgs(args);
  } catch (err) {
    process.stderr.write(`kb serve: ${(err as Error).message}\n`);
    return EXIT.USAGE;
  }

  let daemon: ResidentDaemon;
  try {
    daemon = await startDaemonServer(parsed);
  } catch (err) {
    process.stderr.write(`kb serve: ${(err as Error).message}\n`);
    return EXIT.INTERNAL;
  }

  // The "listening on" line is a non-essential status message; --quiet drops it
  // so a scripted `kb serve &` starts silently.
  if (verbosity !== 'quiet') {
    process.stdout.write(`kb serve: listening on ${daemon.url.href}\n`);
  }
  const drainTimeoutMs = resolveDaemonDrainTimeoutMs();
  let shuttingDown = false;
  const stop = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Hard backstop: a request wedged past the drain budget must never block
    // exit. Give `server.close()` a short grace beyond the drain window, then
    // force-exit with the success code (`kb serve` exits 0 on a clean stop).
    const forceExit = setTimeout(() => {
      process.exit(0);
    }, drainTimeoutMs + DRAIN_FORCE_EXIT_GRACE_MS);
    forceExit.unref();
    void gracefulDrain(daemon, drainTimeoutMs).finally(() => {
      clearTimeout(forceExit);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await daemon.closed;
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  return EXIT.OK;
}

/**
 * Graceful shutdown for the resident daemon (issue #735):
 *   1. close the admission gate so NEW requests are refused (503),
 *   2. wait — bounded by `drainTimeoutMs` — for in-flight requests to finish,
 *   3. if the wait timed out with work still in-flight, forcibly close open
 *      sockets so `server.close()` cannot hang on a wedged request,
 *   4. stop the server (closing the listening socket).
 * Exported so the SIGINT/SIGTERM handler and tests share one drain routine.
 */
export async function gracefulDrain(
  daemon: ResidentDaemon,
  drainTimeoutMs: number,
): Promise<void> {
  daemon.admission.close();
  const drained = await waitForInFlightDrain(daemon.admission, drainTimeoutMs);
  if (!drained) {
    // Budget exhausted with requests still in flight: sever the lingering
    // connections so the pending `server.close()` resolves. The outer
    // process-level force-exit remains the last-resort backstop.
    daemon.server.closeAllConnections?.();
  }
  await daemon.stop();
  // OTEL flush is intentionally NOT here: force-exit is drainTimeoutMs+1s and
  // shutdownOtel can take up to OTEL_SHUTDOWN_TIMEOUT_MS (2s). Flushing inside
  // gracefulDrain races process.exit mid-export. `kb serve` returns to
  // cli.ts which awaits shutdownOtel() after force-exit is cleared (issue #879).
}

/** Resolve to `true` once idle, or `false` if the bounded wait elapses first. */
function waitForInFlightDrain(
  admission: DaemonAdmissionGate,
  timeoutMs: number,
): Promise<boolean> {
  if (admission.inFlight === 0) return Promise.resolve(true);
  if (Number.isNaN(timeoutMs) || timeoutMs <= 0) return Promise.resolve(false);
  const boundedTimeoutMs = Math.min(timeoutMs, MAX_DAEMON_DRAIN_TIMEOUT_MS);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), boundedTimeoutMs);
    timer.unref();
    void admission.whenIdle().then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * `kb serve status` — a read-only lifecycle probe for the resident daemon.
 *
 * Queries `GET /health` at the configured `KB_DAEMON_URL` and reports
 * reachability without ever starting or stopping a daemon. Exit codes: 0
 * reachable, 2 bad argument/environment, 3 no daemon listening, 1 a daemon
 * answered with an unusable payload.
 */
export async function runServeStatus(args: string[], verbosity: Verbosity = 'normal'): Promise<number> {
  let json = false;
  for (const raw of args) {
    if (raw === '--json') {
      json = true;
      continue;
    }
    process.stderr.write(`kb serve status: unexpected argument: ${raw}\n`);
    return 2;
  }

  let url: URL;
  try {
    url = daemonUrlFromEnv();
  } catch (err) {
    process.stderr.write(`kb serve status: ${(err as Error).message}\n`);
    return 2;
  }

  let health: DaemonHealth | null;
  try {
    health = await tryFetchDaemonHealth();
  } catch (err) {
    // A daemon answered but its /health payload was unusable.
    process.stderr.write(`kb serve status: ${(err as Error).message}\n`);
    return 1;
  }

  if (health === null) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ reachable: false, url: url.href })}\n`);
    } else {
      process.stdout.write(`kb serve: no daemon reachable at ${url.href}\n`);
      // The "start one with" hint is a non-essential suggestion; --quiet omits
      // it, leaving just the primary reachability line.
      if (verbosity !== 'quiet') process.stdout.write('  start one with: kb serve\n');
    }
    return 3;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify({ reachable: true, url: url.href, daemon: health })}\n`);
  } else {
    process.stdout.write(formatServeStatus(health, url));
  }
  return 0;
}

/** Poll interval while `kb serve stop` waits for the daemon to drain and exit. */
export const SERVE_STOP_POLL_INTERVAL_MS = 100;
/**
 * Extra time `kb serve stop` waits beyond the daemon's own drain budget before
 * giving up. The daemon force-exits at `drainTimeoutMs + DRAIN_FORCE_EXIT_GRACE_MS`
 * (see `runServe`), so the stop deadline sits a margin past that worst case.
 */
export const SERVE_STOP_EXTRA_GRACE_MS = 2000;

/**
 * Injectable seams for {@link runServeStop}. Defaults use the real daemon
 * client, `process.kill`, and wall-clock timers; tests override them to drive
 * the signal/poll logic deterministically without a live process.
 */
export interface ServeStopDeps {
  endpointFromEnv?: (env?: NodeJS.ProcessEnv) => DaemonEndpoint;
  fetchHealth?: () => Promise<DaemonHealth | null>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  isPidAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

/**
 * `kb serve stop` — gracefully stop the resident daemon reachable at the
 * configured `KB_DAEMON_URL`.
 *
 * Reads the PID from `GET /health`, sends SIGTERM (triggering the daemon's
 * existing graceful drain), and polls `/health` until the daemon stops
 * answering. Safety (issue #1134): it only signals a daemon it can prove is
 * local — a loopback URL or a Unix-domain socket — and whose reported PID is a
 * live local process, so a misconfigured non-loopback `KB_DAEMON_URL` can never
 * make it signal an unrelated local process.
 *
 * Exit codes mirror the `kb serve` taxonomy: 0 stopped, 1 runtime error
 * (no PID, signal failed, or still reachable after the drain budget), 2 bad
 * argument / refusing a non-local daemon, 3 no daemon running.
 */
export async function runServeStop(
  args: string[],
  verbosity: Verbosity = 'normal',
  deps: ServeStopDeps = {},
): Promise<number> {
  let json = false;
  for (const raw of args) {
    if (raw === '--json') {
      json = true;
      continue;
    }
    process.stderr.write(`kb serve stop: unexpected argument: ${raw}\n`);
    return EXIT.USAGE;
  }

  const endpointFromEnv = deps.endpointFromEnv ?? daemonEndpointFromEnv;
  const fetchHealth = deps.fetchHealth ?? probeDaemonHealthForStop;
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const pidAlive = deps.isPidAlive ?? isPidAlive;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;

  let endpoint: DaemonEndpoint;
  try {
    endpoint = endpointFromEnv(process.env);
  } catch (err) {
    process.stderr.write(`kb serve stop: ${(err as Error).message}\n`);
    return EXIT.USAGE;
  }
  const urlHref = endpoint.url.href;

  // Safety (issue #1134): only signal a PID we can prove belongs to a local
  // daemon. A non-loopback KB_DAEMON_URL would make the reported PID refer to a
  // process on another host, while `process.kill(pid)` would signal whatever
  // LOCAL process happens to hold that number — so refuse rather than risk
  // killing an unrelated process.
  if (!isLocalDaemonEndpoint(endpoint)) {
    process.stderr.write(
      `kb serve stop: refusing to signal a non-local daemon at ${urlHref}; stop it on its own host instead\n`,
    );
    return EXIT.USAGE;
  }

  let health: DaemonHealth | null;
  try {
    health = await fetchHealth();
  } catch (err) {
    // A daemon answered but its /health payload was unusable.
    process.stderr.write(`kb serve stop: ${(err as Error).message}\n`);
    return EXIT.INTERNAL;
  }

  if (health === null) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ stopped: false, reachable: false, url: urlHref })}\n`);
    } else {
      process.stdout.write(`kb serve: no daemon running at ${urlHref}\n`);
    }
    // 3 — nothing to stop; mirrors `kb serve status`'s "no daemon reachable".
    return 3;
  }

  const pid = health.pid;
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    process.stderr.write(
      `kb serve stop: daemon at ${urlHref} did not report a usable pid; cannot signal it\n`,
    );
    return EXIT.INTERNAL;
  }

  // Defensive: a local daemon must actually be alive under that PID before we
  // signal it. If it is not, something other than our daemon answered /health.
  if (!pidAlive(pid)) {
    process.stderr.write(
      `kb serve stop: daemon at ${urlHref} reported pid ${pid}, which is not a live local process; refusing to signal\n`,
    );
    return EXIT.INTERNAL;
  }

  try {
    kill(pid, 'SIGTERM');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      // Raced the daemon's own exit — it is already gone.
      return reportStopped(pid, urlHref, json, verbosity);
    }
    process.stderr.write(
      `kb serve stop: failed to signal daemon pid ${pid}: ${(err as Error).message}\n`,
    );
    return EXIT.INTERNAL;
  }

  // Poll /health until the daemon stops answering, bounded by its drain budget
  // plus a grace margin (the daemon force-exits at drainTimeoutMs + grace).
  const timeoutMs = deps.timeoutMs
    ?? resolveDaemonDrainTimeoutMs() + DRAIN_FORCE_EXIT_GRACE_MS + SERVE_STOP_EXTRA_GRACE_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? SERVE_STOP_POLL_INTERVAL_MS;
  const deadlineAt = now() + timeoutMs;
  while (now() < deadlineAt) {
    let current: DaemonHealth | null;
    try {
      current = await fetchHealth();
    } catch {
      // An unusable payload mid-shutdown: keep waiting for the socket to close.
      current = health;
    }
    if (current === null) {
      return reportStopped(pid, urlHref, json, verbosity);
    }
    const remainingMs = deadlineAt - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  process.stderr.write(
    `kb serve stop: signaled daemon pid ${pid} but it was still reachable at ${urlHref} after ${timeoutMs}ms\n`,
  );
  return EXIT.INTERNAL;
}

/**
 * Probe `GET /health` for `kb serve stop`, resolving to `null` whenever nothing
 * is listening. `tryFetchDaemonHealth` already maps a refused TCP connection to
 * `null`, but a stopped daemon on a Unix-domain socket *unlinks* its socket
 * file, so the next probe fails with `ENOENT` — which the generic client
 * surfaces as a raw error rather than "unreachable". Treat that missing socket
 * as a stopped daemon so both the initial "nothing to stop" check and the
 * post-signal shutdown poll see the daemon disappear. A `DaemonProtocolError`
 * (a daemon answered with an unusable payload) still propagates.
 */
async function probeDaemonHealthForStop(): Promise<DaemonHealth | null> {
  try {
    return await tryFetchDaemonHealth({ env: process.env });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Whether the configured daemon endpoint is one `kb serve stop` can safely
 * signal: a Unix-domain socket (same host by construction) or a loopback TCP
 * URL. A non-loopback URL could resolve to another host whose PID must not be
 * mapped onto a local `process.kill`.
 */
function isLocalDaemonEndpoint(endpoint: DaemonEndpoint): boolean {
  if (endpoint.socketPath !== undefined) return true;
  const host = endpoint.url.hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function reportStopped(pid: number, urlHref: string, json: boolean, verbosity: Verbosity): number {
  if (json) {
    process.stdout.write(`${JSON.stringify({ stopped: true, pid, url: urlHref })}\n`);
  } else if (verbosity !== 'quiet') {
    // The confirmation line is non-essential; --quiet leaves only errors.
    process.stdout.write(`kb serve: stopped daemon (pid ${pid}) at ${urlHref}\n`);
  }
  return EXIT.OK;
}

function formatServeStatus(health: DaemonHealth, queriedUrl: URL): string {
  const lines = [`kb serve: daemon running at ${health.url ?? queriedUrl.href}`];
  if (health.pid !== undefined) lines.push(`  pid:          ${health.pid}`);
  if (health.uptime_ms !== undefined) {
    lines.push(`  uptime:       ${formatDuration(health.uptime_ms)}`);
  }
  if (health.idle_timeout_ms !== undefined) {
    lines.push(
      `  idle timeout: ${health.idle_timeout_ms === 0 ? 'disabled' : formatDuration(health.idle_timeout_ms)}`,
    );
  }
  if (health.ownership !== undefined) {
    lines.push(`  ownership:    ${health.ownership}`);
  }
  if (health.commands !== undefined) {
    lines.push(`  commands:     ${health.commands.join(', ')}`);
  }
  if (health.prewarm !== undefined) {
    lines.push(`  prewarm:      ${formatPrewarmStatus(health.prewarm)}`);
  }
  if (health.admission !== undefined) {
    lines.push(`  load:         ${formatAdmissionLoad(health.admission)}`);
  }
  if (health.build !== undefined) {
    lines.push(`  build:        ${formatBuildInfo(health.build)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Render the running build as `<version> (<short-commit>)`, matching the issue
 * #1020 goal of letting an operator confirm which build a resident daemon
 * serves. The commit is abbreviated to 12 chars (as elsewhere in the CLI)
 * unless it is the `unknown` sentinel from `build-info.ts`.
 */
function formatBuildInfo(build: DaemonBuildHealth): string {
  const commit = /^[0-9a-f]{7,40}$/i.test(build.commit) ? build.commit.slice(0, 12) : build.commit;
  return `${build.version} (${commit})`;
}

function formatAdmissionLoad(admission: DaemonAdmissionHealth): string {
  const base = `${admission.in_flight} in-flight, ${admission.rejected_total} rejected (cap ${admission.max_concurrency}, queue ${admission.queue_max})`;
  return admission.closed ? `${base} (closed)` : base;
}

function formatPrewarmStatus(prewarm: DaemonPrewarmHealth): string {
  if (!prewarm.enabled || prewarm.status === 'disabled') return 'disabled';
  if (prewarm.status === 'ready') {
    return `ready${prewarm.model_id ? ` (${prewarm.model_id}, lexical_kbs=${prewarm.lexical_kbs ?? 0})` : ''}`;
  }
  if (prewarm.status === 'failed') {
    return `failed${prewarm.error ? ` (${prewarm.error})` : ''}`;
  }
  return prewarm.status;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  return `${Math.round(seconds / 60)}m`;
}

export async function startDaemonServer(
  options: StartDaemonServerOptions = {},
): Promise<ResidentDaemon> {
  const parsed: ServeArgs = {
    host: options.host ?? DEFAULT_SERVE_ARGS.host,
    port: options.port ?? DEFAULT_SERVE_ARGS.port,
    socketPath: options.socketPath ?? socketPathFromEnv(process.env),
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_SERVE_ARGS.idleTimeoutMs,
    ownership: options.ownership ?? DEFAULT_SERVE_ARGS.ownership,
    warm: options.warm ?? DEFAULT_SERVE_ARGS.warm,
  };
  if (parsed.socketPath === null) assertLoopbackHost(parsed.host);
  else assertDaemonSocketPath(parsed.socketPath);
  assertValidIdleTimeoutMs(parsed.idleTimeoutMs);
  const handlers = options.handlers ?? createDaemonCommandHandlers();
  let prewarmHealth: DaemonPrewarmHealth = {
    enabled: parsed.warm,
    status: 'disabled',
  };
  if (parsed.warm) {
    prewarmHealth = await runDaemonPrewarm(handlers);
  }
  const baseMetricsHandler = options.metricsHandler ?? (() => defaultMetricsHandler(handlers));
  const admissionConfig = options.admission ?? resolveDaemonAdmissionConfig();
  const admission = new DaemonAdmissionGate(admissionConfig);
  // Always surface the daemon's admission gauge/counter on /metrics, even
  // when a custom metrics body is supplied, by splicing the lines in ahead
  // of the OpenMetrics `# EOF` terminator.
  const metricsHandler = async (): Promise<string> =>
    appendDaemonAdmissionMetrics(await baseMetricsHandler(), admission);
  let idleTimer: NodeJS.Timeout | undefined;
  const startedAt = Date.now();
  // Issue #1020 — resolve build provenance once at startup (readBuildInfo may
  // shell out to git) and serve it from the cached value on every /health hit.
  const buildInfo = options.buildInfo ?? readBuildInfo();
  let boundUrl = '';

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const buildHealth = (): DaemonHealth => ({
    status: 'ok',
    pid: process.pid,
    url: boundUrl,
    idle_timeout_ms: parsed.idleTimeoutMs,
    ownership: parsed.ownership,
    commands: [...DAEMON_COMMANDS],
    uptime_ms: Date.now() - startedAt,
    prewarm: prewarmHealth,
    admission: {
      in_flight: admission.inFlight,
      rejected_total: admission.rejectedTotal,
      max_concurrency: admissionConfig.maxConcurrency,
      queue_max: admissionConfig.queueMax,
      closed: admission.isClosed,
    },
    build: { version: buildInfo.version, commit: buildInfo.commit },
  });

  const server = http.createServer((req, res) => {
    // Issue #1124 — the idle-shutdown timer is re-armed from inside
    // `handleRequest`, and only for validated client work (`POST /v1/run`). The
    // unauthenticated `/health` and `/metrics` probes that monitoring setups
    // scrape continuously are deliberately NOT treated as activity, so they can
    // no longer postpone the `--idle-timeout-ms` reclaim indefinitely.
    void handleRequest(req, res, handlers, metricsHandler, buildHealth, admission, resetIdleTimer).catch((err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error(`kb serve: unhandled request error: ${error.message}`);
      if (!res.headersSent) {
        writeJson(res, 500, { error: 'internal_error' });
      }
    });
  });

  // Issue #1029 — bound slow/abusive clients at the socket layer before the
  // server starts listening, so a stuck connection can no longer hold an
  // admission slot open indefinitely.
  const httpLimits = resolveDaemonHttpLimits(options.httpLimits);
  server.requestTimeout = httpLimits.requestTimeoutMs;
  server.headersTimeout = httpLimits.headersTimeoutMs;
  server.keepAliveTimeout = httpLimits.keepAliveTimeoutMs;
  if (httpLimits.maxConnections > 0) {
    server.maxConnections = httpLimits.maxConnections;
  }

  server.on('close', () => {
    if (idleTimer) clearTimeout(idleTimer);
    resolveClosed();
  });

  if (parsed.socketPath !== null) {
    await prepareSocketPath(parsed.socketPath);
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    if (parsed.socketPath === null) server.listen(parsed.port, parsed.host);
    else server.listen(parsed.socketPath);
  });

  resetIdleTimer();
  if (parsed.socketPath !== null) {
    await fsp.chmod(parsed.socketPath, 0o600);
  }
  const url = parsed.socketPath === null
    ? daemonTcpUrl(server.address() as AddressInfo, parsed.host)
    : daemonSocketUrl(parsed.socketPath);
  boundUrl = url.href;
  return {
    server,
    url,
    stop: () => new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        cleanupSocketPath(parsed.socketPath).then(resolve, reject);
      });
    }),
    closed,
    admission,
  };

  function resetIdleTimer(): void {
    if (idleTimer) clearTimeout(idleTimer);
    if (parsed.idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      void new Promise<void>((resolve) => {
        server.close(() => {
          void cleanupSocketPath(parsed.socketPath).finally(resolve);
        });
      });
    }, parsed.idleTimeoutMs);
  }
}

export function parseServeArgs(rest: string[]): ServeArgs {
  const out = {
    ...DEFAULT_SERVE_ARGS,
    socketPath: socketPathFromEnv(process.env),
    warm: daemonPrewarmEnabledFromEnv(process.env),
  };
  for (const raw of rest) {
    if (raw.startsWith('--host=')) {
      out.host = raw.slice('--host='.length);
      continue;
    }
    if (raw.startsWith('--port=')) {
      const port = parseNonNegativeIntFlag(raw.slice('--port='.length));
      if (!Number.isInteger(port) || port > 65535) {
        throw new Error(`invalid --port: ${raw}`);
      }
      out.port = port;
      continue;
    }
    if (raw.startsWith('--socket=')) {
      const socketPath = raw.slice('--socket='.length);
      assertDaemonSocketPath(socketPath, '--socket');
      out.socketPath = socketPath;
      continue;
    }
    if (raw.startsWith('--idle-timeout-ms=')) {
      const idleTimeoutMs = parseNonNegativeIntFlag(raw.slice('--idle-timeout-ms='.length));
      if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
        throw new Error(
          `invalid --idle-timeout-ms: ${raw} (expected integer 0..${MAX_IDLE_TIMEOUT_MS})`,
        );
      }
      out.idleTimeoutMs = idleTimeoutMs;
      continue;
    }
    if (raw.startsWith('--owner=')) {
      const ownership = raw.slice('--owner='.length);
      if (ownership !== 'manual' && ownership !== 'autostart') {
        throw new Error(`invalid --owner: ${raw}`);
      }
      out.ownership = ownership;
      continue;
    }
    if (raw === '--warm') {
      out.warm = true;
      continue;
    }
    if (raw.startsWith('--')) throw new Error(`unknown flag: ${raw}`);
    throw new Error(`unexpected argument: ${raw}`);
  }
  if (out.socketPath === null) assertLoopbackHost(out.host);
  return out;
}

function daemonPrewarmEnabledFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = env.KB_DAEMON_PREWARM?.trim().toLowerCase();
  return raw === 'on' || raw === '1' || raw === 'true' || raw === 'yes';
}

function socketPathFromEnv(env: NodeJS.ProcessEnv): string | null {
  const raw = env.KB_DAEMON_SOCKET?.trim();
  if (raw === undefined || raw === '') return null;
  assertDaemonSocketPath(raw, 'KB_DAEMON_SOCKET');
  return raw;
}

function daemonTcpUrl(address: AddressInfo, host: string): URL {
  const hostForUrl = host.includes(':') ? `[${host}]` : host;
  return new URL(`http://${hostForUrl}:${address.port}`);
}

function daemonSocketUrl(socketPath: string): URL {
  return new URL(`unix://${socketPath}`);
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  try {
    const stat = await fsp.lstat(socketPath);
    if (!stat.isSocket()) {
      throw new Error(`socket path exists and is not a Unix-domain socket: ${socketPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }

  if (await unixSocketAcceptsConnections(socketPath)) {
    throw new Error(`socket path is already in use: ${socketPath}`);
  }
  await fsp.unlink(socketPath);
}

function unixSocketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ECONNREFUSED' || code === 'ENOENT') {
        resolve(false);
        return;
      }
      reject(err);
    });
  });
}

async function cleanupSocketPath(socketPath: string | null): Promise<void> {
  if (socketPath === null) return;
  try {
    await fsp.unlink(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export function createDaemonCommandHandlers(options: DaemonCommandHandlerOptions = {}): DaemonCommandHandlers {
  const cache = new LexicalIndexCache();
  const loadLexicalIndex = options.lexicalIndexLoader ?? cache.load.bind(cache);
  const loadFreshLexicalIndex = options.lexicalIndexFreshLoader ?? cache.loadFresh.bind(cache);
  const invalidateLexicalIndex = options.lexicalIndexInvalidator ?? cache.invalidate.bind(cache);
  const defaultSearchDeps = createRunSearchDeps();
  type SearchManager = Awaited<ReturnType<RunSearchDeps['loadManagerForModel']>>;
  const baseLoadManagerForModel = options.loadManagerForModel ?? defaultSearchDeps.loadManagerForModel;
  const baseLoadWithJsonRetry = options.loadWithJsonRetry ?? defaultSearchDeps.loadWithJsonRetry;
  const readDenseIndexMetadata = options.denseIndexMetadataReader ?? readCurrentDenseIndexMetadata;
  const managerCache = new Map<string, Promise<SearchManager>>();
  const loadedManagers = new WeakMap<object, DenseIndexMetadata>();
  const loadManagerForModel: RunSearchDeps['loadManagerForModel'] = async (modelId) => {
    const cached = managerCache.get(modelId);
    if (cached) return cached;
    const promise = baseLoadManagerForModel(modelId);
    managerCache.set(modelId, promise);
    try {
      return await promise;
    } catch (err) {
      if (managerCache.get(modelId) === promise) managerCache.delete(modelId);
      throw err;
    }
  };
  const loadWithJsonRetry: RunSearchDeps['loadWithJsonRetry'] = async (manager) => {
    const before = await readDenseIndexMetadata(manager.modelId);
    const loaded = loadedManagers.get(manager);
    if (loaded !== undefined && sameDenseIndexMetadata(loaded, before)) return;
    await baseLoadWithJsonRetry(manager);
    loadedManagers.set(manager, await readDenseIndexMetadata(manager.modelId));
  };
  const resolveActiveModelImpl = options.resolveActiveModelImpl ?? resolveActiveModel;
  const listKnowledgeBasesImpl = options.listKnowledgeBasesImpl ?? listKnowledgeBases;
  const knowledgeBasesRootDir = options.knowledgeBasesRootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
  const searchDeps: RunSearchDeps = createRunSearchDeps({
    resolveActiveModel: resolveActiveModelImpl,
    loadManagerForModel,
    loadWithJsonRetry,
    loadLexicalIndex,
    loadFreshLexicalIndex,
    invalidateLexicalIndex,
    onSearchTiming: (record) => {
      searchLatencyMetrics.record({
        mode: record.mode,
        status: record.status,
        totalMs: record.totalMs,
        stageDurationsMs: searchStageDurationsFromTiming(record.timing),
      });
    },
  });
  const runSearchImpl = options.runSearchImpl ?? runSearch;
  const runListImpl = options.runListImpl ?? runList;
  const runStatsImpl = options.runStatsImpl ?? runStats;
  // Issue #878 — reuse the daemon's warm resident store for `stats`/`/metrics`
  // instead of rebuilding a fresh FaissStore per scrape, and serve the
  // corpus-size enumeration (file counts + total_bytes_indexed) from a cache
  // keyed on the dense-index signature so a reindex refreshes it but repeated
  // scrapes do not re-walk + re-stat ~10k files. Live runtime counters
  // (search latency, admission gauges) are read fresh on every call.
  const statsDeps = createRunStatsDeps({
    resolveActiveModel: resolveActiveModelImpl,
    loadManagerForModel,
    loadWithJsonRetry,
    computeKbStats: createWarmCorpusStatsHandler({
      readDenseIndexMetadata,
      cache: new CorpusSizeCache(),
      // Undefined lets CorpusSizeCache.load fall back to the real
      // computeCorpusSizes; tests inject a spy via options.corpusSizeLoader.
      corpusSizeLoader: options.corpusSizeLoader,
    }),
  });
  return {
    search: async (args) => {
      const startedAt = Date.now();
      const result = await captureProcessOutput(() => runSearchImpl(args, searchDeps));
      if (result.exitCode !== 0) {
        searchLatencyMetrics.record({
          mode: requestedSearchModeFromArgs(args),
          status: 'error',
          totalMs: Date.now() - startedAt,
        });
      }
      return result;
    },
    list: async (args) => captureProcessOutput(() => runListImpl(args)),
    stats: async (args) => captureProcessOutput(() => runStatsImpl(args, statsDeps, { preferDaemon: false })),
    prewarm: async () => {
      const activeModelId = await resolveActiveModelImpl();
      const manager = await loadManagerForModel(activeModelId);
      await loadWithJsonRetry(manager);
      const kbNames = await listKnowledgeBasesImpl(knowledgeBasesRootDir);
      for (const kbName of kbNames) {
        await loadLexicalIndex(kbName, path.join(knowledgeBasesRootDir, kbName));
      }
      return { modelId: activeModelId, lexicalKbs: kbNames.length };
    },
  };
}

async function readCurrentDenseIndexMetadata(modelId: string): Promise<DenseIndexMetadata> {
  const activeVersionMetadata = await readActiveVersionIndexMetadata(modelId);
  if (activeVersionMetadata !== null) return activeVersionMetadata;
  const indexPath = await resolveFaissIndexBinaryPath(modelId);
  if (indexPath === null) return { path: null, mtimeMs: 0, size: 0 };
  try {
    const stat = await fsp.stat(indexPath);
    return { path: indexPath, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { path: null, mtimeMs: 0, size: 0 };
    throw err;
  }
}

async function readActiveVersionIndexMetadata(modelId: string): Promise<DenseIndexMetadata | null> {
  const symlinkPath = path.join(modelDir(modelId), 'index');
  let resolvedDir: string;
  try {
    const st = await fsp.lstat(symlinkPath);
    if (!st.isSymbolicLink()) return null;
    resolvedDir = await fsp.realpath(symlinkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  for (const filename of ['faiss.index', 'hnsw.index']) {
    const indexPath = path.join(resolvedDir, filename);
    try {
      const stat = await fsp.stat(indexPath);
      return { path: indexPath, mtimeMs: stat.mtimeMs, size: stat.size };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
  }
  return null;
}

function sameDenseIndexMetadata(a: DenseIndexMetadata, b: DenseIndexMetadata): boolean {
  return a.path === b.path && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

async function runDaemonPrewarm(handlers: DaemonCommandHandlers): Promise<DaemonPrewarmHealth> {
  if (handlers.prewarm === undefined) {
    return {
      enabled: true,
      status: 'failed',
      error: 'daemon handlers do not support prewarm',
      updated_at: new Date().toISOString(),
    };
  }
  try {
    const result = await handlers.prewarm();
    logger.info(
      `kb serve: prewarmed active model ${result.modelId} and ${result.lexicalKbs} lexical indexes`,
    );
    return {
      enabled: true,
      status: 'ready',
      model_id: result.modelId,
      lexical_kbs: result.lexicalKbs,
      updated_at: new Date().toISOString(),
    };
  } catch (err) {
    const error = (err as Error).message;
    logger.warn(`kb serve: startup prewarm failed; continuing with lazy loading: ${error}`);
    return {
      enabled: true,
      status: 'failed',
      error,
      updated_at: new Date().toISOString(),
    };
  }
}

function requestedSearchModeFromArgs(args: readonly string[]): SearchLatencyMode {
  const modeFlag = args.find((arg) => arg === '--mode' || arg.startsWith('--mode='));
  if (modeFlag === undefined) return 'dense';
  const raw = modeFlag === '--mode'
    ? args[args.indexOf(modeFlag) + 1]
    : modeFlag.slice('--mode='.length);
  if (raw === 'dense' || raw === 'lexical' || raw === 'hybrid' || raw === 'auto') {
    return raw;
  }
  return 'unknown';
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  handlers: DaemonCommandHandlers,
  metricsHandler: () => Promise<string>,
  buildHealth: () => DaemonHealth,
  admission: DaemonAdmissionGate,
  resetIdleTimer: () => void,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://placeholder'); // NOSONAR typescript:S5332 — parse-only base, never fetched
  } catch {
    writeJson(res, 400, { error: 'invalid_url' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    // Issue #1124 — health probes are NOT client work: do not re-arm the idle
    // timer, or a `kb serve status` cron / autostart health loop would keep the
    // daemon resident forever and defeat `--idle-timeout-ms`.
    writeJson(res, 200, buildHealth());
    return;
  }
  if (url.pathname === '/metrics') {
    // /metrics stays outside admission control: scraping must keep working
    // under load, which is exactly when the daemon_inflight / rejected
    // gauges matter most. Issue #1124 — like /health, a Prometheus scrape of
    // /metrics is not client work and must not postpone idle shutdown.
    await handleMetricsRequest(req, res, metricsHandler);
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/v1/run') {
    writeJson(res, 404, { error: 'not_found' });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    writeJson(res, 400, { error: 'invalid_json' });
    return;
  }

  const command = readDaemonCommand(payload);
  const args = readArgs(payload);
  if (command === null || args === null) {
    writeJson(res, 400, { error: 'invalid_request' });
    return;
  }
  if (command === 'search' && args.includes('--refresh')) {
    writeJson(res, 400, { error: 'read_only_daemon', message: 'kb serve does not run search --refresh' });
    return;
  }
  if (admission.isClosed) {
    // Graceful shutdown in progress (issue #735): refuse NEW work so the
    // daemon can drain its in-flight requests and exit. Health/metrics
    // probes above stay reachable.
    rejectDraining(res);
    return;
  }

  // Issue #1124 — a validated, admissible client command reached the daemon's
  // work endpoint; THIS is the real activity the idle timeout tracks, so re-arm
  // the timer here rather than for every inbound request. The unauthenticated
  // /health and /metrics probes handled above never reach this point, so a
  // status cron / autostart health loop / Prometheus scrape can no longer
  // postpone the operator's --idle-timeout-ms reclaim. Malformed or draining
  // requests (handled above with early returns) are likewise not counted.
  resetIdleTimer();

  const accepted = admission.run(async () => {
    try {
      writeJson(res, 200, await handlers[command](args));
    } catch (err) {
      writeJson(res, 500, {
        exitCode: 1,
        stdout: '',
        stderr: `kb serve: ${(err as Error).message}\n`,
      });
    }
  });
  if (accepted === null) {
    rejectOverloaded(res);
    return;
  }
  await accepted;
}

/**
 * Admission-control rejection (issue #648): the concurrency slots and the
 * bounded queue are both full, so shed load with a fast `429` and a
 * `Retry-After` hint rather than letting the backlog grow without limit.
 */
function rejectOverloaded(res: http.ServerResponse): void {
  res.setHeader('Retry-After', String(DAEMON_RETRY_AFTER_SECONDS));
  writeJson(res, 429, {
    error: 'too_many_requests',
    message: 'kb serve: daemon at capacity; retry after backoff',
  });
}

/**
 * Shutdown rejection (issue #735): the daemon is draining in-flight work on
 * SIGINT/SIGTERM and no longer admits new requests. Reply `503` and ask the
 * client to close the connection so the socket does not linger during exit.
 */
function rejectDraining(res: http.ServerResponse): void {
  res.setHeader('Connection', 'close');
  writeJson(res, 503, {
    error: 'draining',
    message: 'kb serve: daemon is shutting down; retry against a fresh daemon',
  });
}

function readDaemonCommand(payload: unknown): DaemonCommand | null {
  const command = (payload as { command?: unknown } | null)?.command;
  if (command === 'search' || command === 'list' || command === 'stats') return command;
  return null;
}

function readArgs(payload: unknown): string[] | null {
  const args = (payload as { args?: unknown } | null)?.args;
  if (!Array.isArray(args) || !args.every((item) => typeof item === 'string')) return null;
  return args;
}

function writeJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(`${JSON.stringify(payload)}\n`);
}

async function handleMetricsRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  metricsHandler: () => Promise<string>,
): Promise<void> {
  if (!isMetricsExportEnabled()) {
    writeJson(res, 404, { error: 'not_found' });
    return;
  }
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    writeJson(res, 405, { error: 'method_not_allowed' });
    return;
  }

  try {
    const body = await metricsHandler();
    res.writeHead(200, {
      'Content-Type': OPENMETRICS_CONTENT_TYPE,
      'Cache-Control': 'no-store',
    });
    if (method === 'GET') res.end(body);
    else res.end();
  } catch (err) {
    writeJson(res, 500, {
      error: 'metrics_unavailable',
      message: (err as Error).message,
    });
  }
}

/**
 * Splice the daemon admission-control metrics (issue #648) into an
 * OpenMetrics body ahead of its `# EOF` terminator. The counter family
 * name omits the `_total` suffix to match the convention in
 * prometheus-export.ts (`metricFamilyName`).
 */
export function appendDaemonAdmissionMetrics(
  body: string,
  gate: { inFlight: number; rejectedTotal: number },
): string {
  const inflight = openMetricsReference('kb_daemon_inflight');
  const rejected = openMetricsReference('kb_daemon_rejected_total');
  const lines = [
    `# HELP ${openMetricsFamilyName(inflight.name)} ${inflight.help}`,
    `# TYPE ${openMetricsFamilyName(inflight.name)} ${inflight.type}`,
    `kb_daemon_inflight ${gate.inFlight}`,
    `# HELP ${openMetricsFamilyName(rejected.name)} ${rejected.help}`,
    `# TYPE ${openMetricsFamilyName(rejected.name)} ${rejected.type}`,
    `kb_daemon_rejected_total ${gate.rejectedTotal}`,
  ];
  const eofMarker = '# EOF\n';
  if (body.endsWith(eofMarker)) {
    return `${body.slice(0, -eofMarker.length)}${lines.join('\n')}\n${eofMarker}`;
  }
  return `${body}${lines.join('\n')}\n`;
}

/**
 * Issue #878 — wrap `computeKbStats` so the corpus-size enumeration (file
 * counts + `total_bytes_indexed`) is served from `cache`, keyed on the
 * manager's dense-index signature (index path + mtime + size). A reindex
 * rewrites the index file, changing the signature and forcing a recompute;
 * repeated scrapes between reindexes reuse the cached counts. Exported so the
 * signature-to-recompute wiring is directly testable; the daemon binds it in
 * `createDaemonCommandHandlers`.
 */
export function createWarmCorpusStatsHandler(deps: {
  readDenseIndexMetadata: (modelId: string) => Promise<DenseIndexMetadata>;
  cache: CorpusSizeCache;
  corpusSizeLoader?: ComputeCorpusSizes;
  computeKbStatsImpl?: typeof computeKbStats;
}): RunStatsDeps['computeKbStats'] {
  const computeKbStatsImpl = deps.computeKbStatsImpl ?? computeKbStats;
  return async (manager, statsOptions) => {
    const meta = await deps.readDenseIndexMetadata(manager.modelId);
    const signature = JSON.stringify([meta.path, meta.mtimeMs, meta.size]);
    return computeKbStatsImpl(manager, {
      ...statsOptions,
      computeCorpusSizes: (kbNames) =>
        deps.cache.load(kbNames, signature, deps.corpusSizeLoader),
    });
  };
}

/**
 * Issue #878 — build the default `/metrics` body from the daemon's *warm*
 * command handlers so each scrape reuses the resident FaissStore and the
 * corpus-size cache. Previously this spun up a throwaway
 * `createDaemonCommandHandlers()` per request, forcing a full ~160 MB index
 * reload + ~10k stat syscalls on every Prometheus scrape.
 */
async function defaultMetricsHandler(handlers: DaemonCommandHandlers): Promise<string> {
  const result = await handlers.stats(['--format=json']);
  return formatStatsRunResultAsOpenMetrics(result);
}

export function formatStatsRunResultAsOpenMetrics(result: DaemonRunResult): string {
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || 'kb stats failed');
  }
  const payload = JSON.parse(result.stdout) as KbStatsPayload;
  return formatKbStatsOpenMetrics(payload);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk));
      if (Buffer.concat(chunks).byteLength > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function assertLoopbackHost(host: string): void {
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return;
  throw new Error(`refusing to bind non-loopback host: ${host}`);
}

function assertValidIdleTimeoutMs(idleTimeoutMs: number): void {
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > MAX_IDLE_TIMEOUT_MS) {
    throw new Error(
      `invalid idleTimeoutMs: ${idleTimeoutMs} (expected integer 0..${MAX_IDLE_TIMEOUT_MS})`,
    );
  }
}
