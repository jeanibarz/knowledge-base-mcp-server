// Aggregate `kb doctor` report builder: runs every probe and folds the results into a `DoctorReport`.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { parseModelId } from './model-id.js';
import { listRegisteredModels, resolveActiveModel } from './model-resolution.js';
import { listIncompleteModelStates } from './model-storage-layout.js';
import { FAISS_INDEX_PATH } from './config/paths.js';
import { createNeverRunIndexUpdateSummary, FaissIndexManager, type IndexUpdateSummary } from './FaissIndexManager.js';
import { formatAgeHours } from './age-budget.js';
import { summarizeDenseSearchLatency, type KbStatsPayload } from './kb-stats.js';
import { defaultAnswerCache, type AnswerCache } from './ask-answer-cache.js';
import { llmCallMetrics, providerCallMetrics, type LlmCallMetrics, type ProviderCallMetrics } from './metrics-recording.js';
import { searchLatencyMetrics, type SearchLatencyMetrics } from './search-latency-metrics.js';
import { providerBreakerRegistry, type ProviderBreakerRegistry } from './provider-breaker.js';
import { resolveFlatSearchP95AdvisoryMs } from './config/indexing.js';
import { tryReadDaemonStatsPayload } from './cli-stats.js';
import { validateConfigEnv, type ConfigValidateReport } from './config/schema.js';
import { integrityExitCode, verifyIntegrity } from './cli-verify.js';
import { type StatfsFn } from './disk-preflight.js';
import { HealthStatus, DoctorEmbeddingCanaryReport, DoctorReport } from './cli-doctor-types.js';
import { PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD, defaultBackendHealthCheck, formatErrorRate, formatProviderCircuitDetail, readBackendHealth } from './cli-doctor-provider.js';
import type { BackendHealthCheck } from './cli-doctor-provider.js';
import { defaultLlmEndpointProbe, readLlmEndpointHealth } from './cli-doctor-llm.js';
import type { LlmEndpointProbe } from './cli-doctor-llm.js';
import { computeAgeBudgetsByKb, computeQuarantineCountsByKb, computeStaleCountsByKb, describeMissingIndexPointer, readIndexHealth } from './cli-doctor-index.js';
import { formatExtractionCacheCheckDetail, readDiskSpaceHealth, readExtractionCacheHealth, readIndexSecurity } from './cli-doctor-storage.js';
import { readEmbeddingCanaryHealth } from './cli-doctor-canary.js';
import { formatIndexUpdateAttentionDetail, formatIndexUpdateCheckDetail, indexUpdateCheckStatus } from './cli-doctor-index-update.js';
import { readConfiguredGateLlmEndpointHealth } from './cli-doctor-endpoints.js';
import { readRerankerHealth } from './cli-doctor-reranker.js';
import { detectSymlinkedCheckoutPath, git, readGitState, readPackageVersion, resolvePackageRoot } from './cli-doctor-environment.js';
import { formatReindexTriggerCheckDetail, readReindexTriggerHealth } from './cli-doctor-reindex-trigger.js';

type DoctorDaemonStatsPayload = Pick<KbStatsPayload, 'dense_search_latency'>;

export interface BuildDoctorReportOptions {
  backendHealthCheck?: BackendHealthCheck;
  packageRoot?: string;
  invokedPath?: string | null;
  packageVersion?: string;
  lastIndexUpdateSummary?: IndexUpdateSummary;
  /**
   * Issue #210 — test seam for the provider-call telemetry registry.
   * Production callers leave this undefined so the process-wide
   * singleton is read.
   */
  providerCallMetrics?: ProviderCallMetrics;
  /** Issue #831 — test seam for chat-completion telemetry. */
  llmCallMetrics?: LlmCallMetrics;
  /** Issue #859 — test seam for answer-cache telemetry. */
  answerCache?: AnswerCache;
  /** Issue #747 — test seam for the shared provider circuit breaker registry. */
  providerBreaker?: ProviderBreakerRegistry;
  /** Issue #604 — test seam for daemon-served search latency telemetry. */
  searchMetrics?: SearchLatencyMetrics;
  /** Issue #604 — test seam for daemon stats telemetry captured out of process. */
  daemonStatsPayload?: () => Promise<DoctorDaemonStatsPayload | null>;
  /**
   * Issue #388 — test seam for the local LLM endpoint readiness check.
   * Production callers leave this undefined so the doctor performs a
   * short, read-only probe without starting any services.
   */
  llmEndpointProbe?: LlmEndpointProbe;
  /**
   * Issue #966 — run the local LLM chat-completion readiness probe (both the
   * `kb ask` endpoint and the relevance-gate endpoint). Defaults to `true`
   * for library/test callers; the `kb doctor` CLI passes `false` unless
   * `--llm` is given, so a periodic liveness probe never loads (and, under
   * OLLAMA_KEEP_ALIVE, pins) a chat model on the GPU. When `false` the
   * report resolves the configured endpoints for display but issues no chat
   * completion, and the check status is `'skipped'` (non-failing).
   */
  probeLlmChat?: boolean;
  /** Run the slow `kb verify --integrity` audit and fold it into status. */
  integrity?: boolean;
  /**
   * Issue #886 — test seam for the disk-space preflight statfs probe.
   * Production callers leave this undefined so the doctor reads the real
   * filesystem via `fs.promises.statfs`, matching the reindex guard.
   */
  diskSpaceStatfs?: StatfsFn;
  /**
   * Issue #886 — test seam: precomputed FAISS index footprint in bytes.
   * When set, skips walking `$FAISS_INDEX_PATH`; production callers leave it
   * undefined so the check walks the index tree exactly as the guard does.
   */
  diskSpaceCurrentBytes?: number;
  /** Test seam for the embedding canary drift check. */
  embeddingCanaryCheck?: (
    modelId: string | null,
    provider: string | null,
    modelName: string | null,
    binaryPath: string | null,
  ) => Promise<DoctorEmbeddingCanaryReport>;
}

export async function buildDoctorReport(
  options: BuildDoctorReportOptions = {},
): Promise<DoctorReport> {
  const checks: DoctorReport['checks'] = [];
  const configValidation = validateConfigEnv(process.env);
  checks.push({
    name: 'config',
    status: configValidation.status,
    detail: formatConfigValidationCheckDetail(configValidation),
  });
  let activeModelId: string | null = null;
  let activeProvider: string | null = null;
  let activeModelName: string | null = null;

  try {
    await FaissIndexManager.bootstrapLayout();
    checks.push({ name: 'layout', status: 'ok', detail: 'index layout bootstrap succeeded' });
  } catch (err) {
    checks.push({ name: 'layout', status: 'error', detail: (err as Error).message });
  }

  try {
    activeModelId = await resolveActiveModel();
    const model = (await listRegisteredModels()).find((m) => m.model_id === activeModelId);
    const parsed = parseModelId(activeModelId);
    activeProvider = parsed.provider;
    activeModelName = model?.model_name ?? parsed.slugBody;
    checks.push({ name: 'active_model', status: 'ok', detail: activeModelId });
  } catch (err) {
    const status = 'error';
    checks.push({ name: 'active_model', status, detail: (err as Error).message });
  }

  let index: DoctorReport['index'];
  let indexReadError: string | null = null;
  try {
    index = await readIndexHealth(activeModelId);
  } catch (err) {
    indexReadError = (err as Error).message;
    index = {
      path: FAISS_INDEX_PATH,
      binary_path: null,
      version: null,
      mtime: null,
      type: null,
      factory: null,
      storage: {
        active_version_bytes: null,
        inactive_version_count: 0,
        inactive_version_bytes: 0,
        total_version_bytes: 0,
        retention_previous_versions: 0,
      },
    };
  }
  const missingPointerDetail = indexReadError === null && index.binary_path === null && activeModelId !== null
    ? await describeMissingIndexPointer(activeModelId)
    : null;
  checks.push({
    name: 'index',
    status: index.binary_path === null ? 'error' : 'ok',
    detail: indexReadError !== null
      ? `index health probe failed: ${indexReadError}`
      : index.binary_path === null
        ? (missingPointerDetail ?? 'active model index is not built')
        : `${index.version ?? 'unknown'} at ${index.mtime ?? 'unknown mtime'}`,
  });
  const indexSecurity = await readIndexSecurity(activeModelId, index.binary_path);
  const indexSecurityWarningCount = indexSecurity.entries
    .reduce((sum, entry) => sum + entry.warnings.length, 0);
  checks.push({
    name: 'index_security',
    status: indexSecurityWarningCount > 0 ? 'warn' : 'ok',
    detail: indexSecurityWarningCount === 0
      ? 'FAISS index boundary permissions look safe'
      : `${indexSecurityWarningCount} FAISS index boundary permission warning(s)`,
  });
  const embeddingCanary = await (
    options.embeddingCanaryCheck ?? readEmbeddingCanaryHealth
  )(activeModelId, activeProvider, activeModelName, index.binary_path);
  checks.push({
    name: 'embedding_canary',
    status: embeddingCanary.status === 'warn' || embeddingCanary.status === 'error'
      ? embeddingCanary.status
      : 'ok',
    detail: embeddingCanary.detail,
  });
  const extractionCache = await readExtractionCacheHealth();
  checks.push({
    name: 'extraction_cache',
    status: extractionCache.error_count > 0 ? 'warn' : 'ok',
    detail: formatExtractionCacheCheckDetail(extractionCache),
  });

  const lastIndexUpdate = options.lastIndexUpdateSummary
    ?? (await FaissIndexManager.readPersistedIndexUpdateSummary(activeModelId))
    ?? createNeverRunIndexUpdateSummary(activeModelId);
  const indexUpdateStatus = indexUpdateCheckStatus(lastIndexUpdate);
  checks.push({
    name: 'index_update',
    status: indexUpdateStatus,
    detail: formatIndexUpdateCheckDetail(lastIndexUpdate),
  });

  const staleResult = await computeStaleCountsByKb(
    activeModelId,
    index.mtime === null ? null : Date.parse(index.mtime),
  );
  const staleCounts = staleResult.stale_counts_by_kb;
  const staleTotal = Object.values(staleCounts)
    .reduce((sum, row) => sum + row.modified_files + row.new_files, 0);
  const enumerationFailureCount = staleResult.filesystem.enumeration_failures.failure_count;
  const indexUpdateNeedsAttention = indexUpdateStatus !== 'ok';
  checks.push({
    name: 'staleness',
    status: staleTotal === 0 && enumerationFailureCount === 0 && !indexUpdateNeedsAttention
      ? 'ok'
      : 'warn',
    detail: [
      staleTotal === 0
        ? 'no modified or new ingestable files detected'
        : `${staleTotal} modified/new ingestable file(s) detected`,
      ...(enumerationFailureCount === 0
        ? []
        : [`${enumerationFailureCount} filesystem enumeration failure(s)`]),
      ...(indexUpdateNeedsAttention
        ? [formatIndexUpdateAttentionDetail(lastIndexUpdate)]
        : []),
    ].join('; '),
  });

  const quarantineCounts = await computeQuarantineCountsByKb(Object.keys(staleCounts));
  const quarantineTotal = Object.values(quarantineCounts).reduce((sum, count) => sum + count, 0);
  checks.push({
    name: 'INGEST_QUARANTINE_NONZERO',
    status: quarantineTotal === 0 ? 'ok' : 'warn',
    detail: quarantineTotal === 0
      ? 'no quarantined ingest files detected'
      : `${quarantineTotal} quarantined ingest file(s) detected`,
  });

  const ageBudgetResult = await computeAgeBudgetsByKb(
    Object.keys(staleCounts),
  );
  if (
    Object.keys(ageBudgetResult.byKb).length > 0 ||
    ageBudgetResult.configErrors.length > 0
  ) {
    const breaches = Object.entries(ageBudgetResult.byKb)
      .filter(([, row]) => row.breach);
    if (ageBudgetResult.configErrors.length > 0) {
      const summary = ageBudgetResult.configErrors
        .map((e) => `${e.env_var}=${JSON.stringify(e.raw_value)}`)
        .join(', ');
      checks.push({
        name: 'age_budget',
        status: 'error',
        detail: `malformed age-budget config: ${summary}`,
      });
    } else if (breaches.length > 0) {
      const summary = breaches
        .map(([kb, row]) =>
          `kb=${kb}, age=${formatAgeHours(row.current_age_hours)}h, ` +
          `budget=${row.configured_hours}h`,
        )
        .join('; ');
      checks.push({
        name: 'age_budget',
        status: 'warn',
        detail: `${breaches.length} KB age-budget breach(es): ${summary}`,
      });
    } else {
      const configured = Object.keys(ageBudgetResult.byKb).length;
      checks.push({
        name: 'age_budget',
        status: 'ok',
        detail: `no breaches across ${configured} KB(s) with configured budgets`,
      });
    }
  }

  const incompleteModels = await listIncompleteModelStates();
  const staleIncompleteModels = incompleteModels.filter((m) => m.status === 'stale_interrupted');
  checks.push({
    name: 'incomplete_models',
    status: staleIncompleteModels.length > 0 ? 'warn' : 'ok',
    detail: staleIncompleteModels.length === 0
      ? 'no stale incomplete model directories detected'
      : `${staleIncompleteModels.length} stale incomplete model director${staleIncompleteModels.length === 1 ? 'y' : 'ies'} detected`,
  });

  // Issue #886 — surface the disk-space condition the reindex guard
  // (`assertSufficientDiskSpace`, #645) enforces, so `kb doctor` is loud
  // about a machine where a nightly reindex is guaranteed to be refused
  // instead of reporting OK and leaving the operator to discover it only
  // after the burned run. The estimate reuses the SAME estimator, margin,
  // and factor as the guard; it must never disagree with `kb reindex`.
  const diskSpace = await readDiskSpaceHealth({
    statfs: options.diskSpaceStatfs,
    currentBytes: options.diskSpaceCurrentBytes,
  });
  checks.push({
    name: 'disk_space',
    status: diskSpace.status,
    detail: diskSpace.detail,
  });

  const backend = await readBackendHealth(
    activeProvider,
    activeModelName,
    options.backendHealthCheck ?? defaultBackendHealthCheck,
  );
  // Issue #204 — the `fake` provider is functionally healthy (no network,
  // no key, deterministic vectors) but must not silently power production.
  // Surface the active fake provider as WARN so `kb doctor` is loud about
  // it without forcing a non-zero exit code.
  const backendIsFake = activeProvider === 'fake';
  checks.push({
    name: 'backend',
    status: !backend.healthy ? 'error' : (backendIsFake ? 'warn' : 'ok'),
    detail: backend.detail,
  });

  // Issue #966 — the LLM chat-completion readiness probe loads a chat model
  // on the GPU (and, on Ollama, pins it for OLLAMA_KEEP_ALIVE). Skip it unless
  // explicitly opted in so a periodic `kb doctor` liveness probe cannot pin a
  // chat model. When skipped the endpoints are still resolved for display.
  const probeLlmChat = options.probeLlmChat ?? true;
  const llmEndpoint = await readLlmEndpointHealth(
    options.llmEndpointProbe ?? defaultLlmEndpointProbe,
    probeLlmChat,
  );
  checks.push({
    name: 'llm_endpoint',
    // A skipped probe is not a failure; keep the aggregate exit code clean so
    // `kb doctor && kb search` still gates on real health.
    status: llmEndpoint.status === 'skipped' ? 'ok' : llmEndpoint.status,
    detail: llmEndpoint.detail,
  });
  const gateLlmEndpoint = await readConfiguredGateLlmEndpointHealth(
    options.llmEndpointProbe ?? defaultLlmEndpointProbe,
    probeLlmChat,
  );
  checks.push({
    name: 'gate_llm_endpoint',
    status: gateLlmEndpoint.status === 'error' ? 'warn' : 'ok',
    detail: gateLlmEndpoint.detail,
  });

  const reranker = await readRerankerHealth();
  checks.push({
    name: 'reranker',
    status: reranker.status,
    detail: reranker.detail,
  });

  const metricsSource = options.providerCallMetrics ?? providerCallMetrics;
  const providerCalls = metricsSource.snapshot();
  const llmMetricsSource = options.llmCallMetrics ?? llmCallMetrics;
  const llmCalls = llmMetricsSource.snapshot();
  const answerCacheSource = options.answerCache ?? defaultAnswerCache;
  const answerCache = await answerCacheSource.stats();
  // Issue #210 — only emit the row when at least one call has been
  // observed; otherwise the doctor on a fresh process would always show
  // a noisy "no telemetry yet" line.
  if (Object.keys(providerCalls).length > 0) {
    const breaches = Object.entries(providerCalls)
      .filter(([, row]) => row.count > 0
        && row.errors / row.count > PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD);
    if (breaches.length > 0) {
      const summary = breaches
        .map(([modelId, row]) =>
          `model=${modelId}, errors=${row.errors}/${row.count}` +
          ` (${formatErrorRate(row.errors, row.count)})`,
        )
        .join('; ');
      checks.push({
        name: 'provider_calls',
        status: 'warn',
        detail: `${breaches.length} model(s) over ` +
          `${formatErrorRate(PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD * 100, 100)}` +
          ` error rate: ${summary}`,
      });
    } else {
      const totals = Object.values(providerCalls)
        .reduce((sum, row) => sum + row.count, 0);
      checks.push({
        name: 'provider_calls',
        status: 'ok',
        detail: `${totals} call(s) across ${Object.keys(providerCalls).length}` +
          ' model(s) within error budget',
      });
    }
  }

  // Issue #747 — surface any tripped provider breaker before users hit
  // failing searches. Breakers are process-local, so a one-shot `kb doctor`
  // usually sees an empty snapshot; only emit the row when at least one
  // breaker has tracked a call, mirroring the provider_calls row above.
  const providerCircuits = (options.providerBreaker ?? providerBreakerRegistry).snapshot();
  if (providerCircuits.length > 0) {
    const tripped = providerCircuits.filter((c) => c.state !== 'closed');
    if (tripped.length > 0) {
      const summary = tripped
        .map((c) => formatProviderCircuitDetail(c))
        .join('; ');
      checks.push({
        name: 'provider_circuit',
        status: 'warn',
        detail: `${tripped.length} provider breaker(s) not closed: ${summary}`,
      });
    } else {
      checks.push({
        name: 'provider_circuit',
        status: 'ok',
        detail: `${providerCircuits.length} provider breaker(s) tracked, all closed`,
      });
    }
  }

  const searchMetricsSource = options.searchMetrics ?? searchLatencyMetrics;
  const daemonStats = await (options.daemonStatsPayload ?? (() => tryReadDaemonStatsPayload()))();
  const denseSearchLatency = daemonStats?.dense_search_latency
    ?? (
      index.type === null
        ? null
        : summarizeDenseSearchLatency(
            searchMetricsSource.snapshot(),
            index.type,
            resolveFlatSearchP95AdvisoryMs(),
          )
    );
  if (denseSearchLatency?.advisory !== null && denseSearchLatency?.advisory !== undefined) {
    checks.push({
      name: 'flat_search_latency',
      status: 'warn',
      detail: denseSearchLatency.advisory.message,
    });
  }

  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const invokedPath = options.invokedPath ?? process.argv[1] ?? null;
  const cli = {
    version: options.packageVersion ?? await readPackageVersion(packageRoot),
    package_root: packageRoot,
    invoked_path: invokedPath,
    symlinked_checkout_path: detectSymlinkedCheckoutPath(packageRoot, invokedPath),
  };
  const git = await readGitState(packageRoot);
  const reindexTrigger = await readReindexTriggerHealth(index.mtime);
  checks.push({
    name: 'reindex_trigger',
    status: reindexTrigger.status,
    detail: formatReindexTriggerCheckDetail(reindexTrigger),
  });

  const integrity = options.integrity === true ? await verifyIntegrity({ modelId: activeModelId }) : null;
  if (integrity !== null) {
    const findingCount = integrity.findings.length;
    checks.push({
      name: 'integrity',
      status: integrity.status === 'corruption'
        ? 'error'
        : integrity.status === 'drift'
          ? 'warn'
          : 'ok',
      detail: integrity.status === 'clean'
        ? 'deep integrity audit found no drift'
        : `${findingCount} integrity finding(s); verify exit code ${integrityExitCode(integrity)}`,
    });
  }

  const status = summarizeStatus(checks);
  return {
    status,
    checks,
    active_model: {
      model_id: activeModelId,
      provider: activeProvider,
      model_name: activeModelName,
    },
    index,
    index_security: indexSecurity,
    embedding_canary: embeddingCanary,
    extraction_cache: extractionCache,
    stale_counts_by_kb: staleCounts,
    filesystem: staleResult.filesystem,
    quarantine_counts_by_kb: quarantineCounts,
    age_budgets: ageBudgetResult.byKb,
    age_budget_config_errors: ageBudgetResult.configErrors,
    incomplete_models: incompleteModels,
    disk_space: diskSpace,
    backend,
    llm_endpoint: llmEndpoint,
    gate_llm_endpoint: gateLlmEndpoint,
    reranker,
    cli,
    git,
    last_index_update: lastIndexUpdate,
    reindex_trigger: reindexTrigger,
    provider_calls: providerCalls,
    llm_calls: llmCalls,
    answer_cache: answerCache,
    provider_circuits: providerCircuits,
    dense_search_latency: denseSearchLatency,
    integrity,
  };
}

function summarizeStatus(checks: DoctorReport['checks']): HealthStatus {
  if (checks.some((c) => c.status === 'error')) return 'error';
  if (checks.some((c) => c.status === 'warn')) return 'warn';
  return 'ok';
}

function formatConfigValidationCheckDetail(report: ConfigValidateReport): string {
  if (report.status === 'ok') {
    return `configuration schema validation passed (${report.counts.ok} finding(s))`;
  }
  const problems = report.findings
    .filter((finding) => finding.status !== 'ok')
    .map((finding) => `${finding.name}: ${finding.message}`)
    .slice(0, 8);
  const omitted = report.counts.warn + report.counts.error - problems.length;
  return [
    `configuration schema validation ${report.status}`,
    problems.join('; '),
    omitted > 0 ? `(${omitted} additional finding(s) omitted)` : '',
  ].filter((part) => part !== '').join(': ');
}
