// Markdown renderer for the aggregate `DoctorReport`.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { formatAgeBudgetBreachRow, formatAgeHours } from './age-budget.js';
import { quantileFromBuckets } from './metrics-recording.js';
import { formatIntegrityMarkdown } from './cli-verify.js';
import { DoctorReport } from './cli-doctor-types.js';
import { formatBoundedCounts, formatBytes, formatNullableBoolean } from './cli-doctor-format-helpers.js';
import { formatSimilarity } from './cli-doctor-canary.js';
import { formatLastIndexUpdate } from './cli-doctor-index-update.js';
import { formatReindexTriggerFreshness } from './cli-doctor-reindex-trigger.js';
import { PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD, formatProviderCircuitDetail } from './cli-doctor-provider.js';

export function formatDoctorMarkdown(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`Status: ${report.status.toUpperCase()}`);
  lines.push('');
  lines.push(`Active model: ${report.active_model.model_id ?? '<unresolved>'}`);
  if (report.active_model.provider !== null && report.active_model.model_name !== null) {
    lines.push(`Provider/model: ${report.active_model.provider} / ${report.active_model.model_name}`);
  }
  lines.push(`Index: ${report.index.binary_path ?? '<not built>'}`);
  lines.push(`Index version: ${report.index.version ?? '<unknown>'}`);
  lines.push(`Index type: ${report.index.type ?? '<unknown>'}`);
  lines.push(`Index factory: ${report.index.factory ?? '<unknown>'}`);
  lines.push(`Index mtime: ${report.index.mtime ?? '<none>'}`);
  lines.push(
    `Index storage: ${formatBytes(report.index.storage.total_version_bytes)} total ` +
      `(${formatBytes(report.index.storage.active_version_bytes)} active, ` +
      `${formatBytes(report.index.storage.inactive_version_bytes)} inactive across ` +
      `${report.index.storage.inactive_version_count} retained inactive version(s); ` +
      `retention=${report.index.storage.retention_previous_versions})`,
  );
  lines.push('Embedding canary:');
  lines.push(`  status: ${report.embedding_canary.status}`);
  lines.push(`  canary_id: ${report.embedding_canary.canary_id ?? '<not recorded>'}`);
  lines.push(`  recorded_at: ${report.embedding_canary.recorded_at ?? '<not recorded>'}`);
  lines.push(
    `  cosine: ${report.embedding_canary.similarity === null
      ? 'n/a'
      : formatSimilarity(report.embedding_canary.similarity)} ` +
      `(threshold=${report.embedding_canary.threshold})`,
  );
  lines.push(`  detail: ${report.embedding_canary.detail}`);
  if (report.embedding_canary.next_action !== null) {
    lines.push(`  next_action: ${report.embedding_canary.next_action}`);
  }
  lines.push('Extracted-text cache:');
  lines.push(`  path: ${report.extraction_cache.cache_dir}`);
  lines.push(
    `  entries: ${report.extraction_cache.entry_count}, ` +
    `bytes=${formatBytes(report.extraction_cache.total_bytes)}, ` +
    `exists=${report.extraction_cache.exists ? 'yes' : 'no'}`,
  );
  lines.push(
    `  oldest: ${report.extraction_cache.oldest_mtime ?? 'n/a'}, ` +
    `newest: ${report.extraction_cache.newest_mtime ?? 'n/a'}`,
  );
  lines.push(`  ignored non-cache entries: ${report.extraction_cache.ignored_entry_count}`);
  if (report.extraction_cache.errors.length === 0) {
    lines.push('  errors: (none)');
  } else {
    for (const err of report.extraction_cache.errors) {
      lines.push(`  ERROR ${err.path}: ${err.message}`);
    }
  }
  lines.push('FAISS index security:');
  for (const entry of report.index_security.entries) {
    const mode = entry.mode_octal === null ? 'mode=n/a' : `mode=${entry.mode_octal}`;
    const uid = entry.uid === null ? 'uid=n/a' : `uid=${entry.uid}`;
    const marker = entry.warnings.length === 0 ? 'ok' : `WARN ${entry.warnings.join('; ')}`;
    lines.push(`  ${entry.name}: ${entry.path} (${mode}, ${uid}) ${marker}`);
  }
  if (report.index_security.permission_check === 'skipped') {
    lines.push('  permissions: skipped on this platform');
  }
  if (report.index_security.ownership_check === 'skipped') {
    lines.push('  ownership: skipped on this platform');
  }
  lines.push(`Last index update: ${formatLastIndexUpdate(report.last_index_update)}`);
  lines.push('Reindex trigger:');
  lines.push(
    `  path: ${report.reindex_trigger.path} (${report.reindex_trigger.path_source})`,
  );
  lines.push(
    `  poll: ${report.reindex_trigger.enabled ? `${report.reindex_trigger.poll_ms}ms` : 'disabled'} ` +
    `(${report.reindex_trigger.poll_ms_source})`,
  );
  const triggerFile = report.reindex_trigger.trigger_file;
  const triggerMtime = triggerFile.mtime ?? 'none';
  const triggerAge = triggerFile.age_ms === null ? 'n/a' : `${Math.round(triggerFile.age_ms / 1000)}s`;
  lines.push(
    `  trigger file: ${triggerFile.exists ? triggerFile.kind : 'missing'}, ` +
    `mtime=${triggerMtime}, age=${triggerAge}`,
  );
  lines.push(
    `  parent: ${report.reindex_trigger.parent.path} ` +
    `(exists=${report.reindex_trigger.parent.exists ? 'yes' : 'no'}, ` +
    `writable=${formatNullableBoolean(report.reindex_trigger.parent.writable)})`,
  );
  lines.push(`  freshness: ${formatReindexTriggerFreshness(report.reindex_trigger)}`);
  lines.push(
    `  KB_FS_WATCH: ${report.reindex_trigger.kb_fs_watch_enabled ? 'on' : 'off'} ` +
    '(independent per-file watcher)',
  );
  if (report.reindex_trigger.warnings.length === 0) {
    lines.push('  warnings: (none)');
  } else {
    for (const warning of report.reindex_trigger.warnings) {
      lines.push(`  WARN ${warning}`);
    }
  }
  lines.push(`  note: ${report.reindex_trigger.limitation}`);
  lines.push('Disk space (reindex preflight):');
  lines.push(`  status: ${report.disk_space.status}`);
  lines.push(`  path: ${report.disk_space.path}`);
  const diskAvailable = report.disk_space.statfs_checked
    ? formatBytes(report.disk_space.available_bytes)
    : 'n/a (statfs unavailable)';
  lines.push(
    `  free: ${diskAvailable}, ` +
    `required: ${formatBytes(report.disk_space.required_bytes)} ` +
    `(estimate ${formatBytes(report.disk_space.estimated_bytes)} × ` +
    `factor ${report.disk_space.estimate_factor} + ` +
    `${formatBytes(report.disk_space.margin_bytes)} margin)`,
  );
  lines.push(`  detail: ${report.disk_space.detail}`);
  if (report.disk_space.next_action !== null) {
    lines.push(`  next_action: ${report.disk_space.next_action}`);
  }
  lines.push(`Backend: ${report.backend.healthy ? 'ok' : 'error'} — ${report.backend.detail}`);
  lines.push('LLM endpoint:');
  lines.push(`  status: ${report.llm_endpoint.status}`);
  lines.push(`  source: ${report.llm_endpoint.endpoint_source}`);
  lines.push(`  profile: ${report.llm_endpoint.profile_name ?? '<unresolved>'} (${report.llm_endpoint.profile_mode ?? 'n/a'})`);
  if (report.llm_endpoint.unit_name !== null) {
    lines.push(`  unit: ${report.llm_endpoint.unit_name}`);
  }
  if (report.llm_endpoint.managed_by !== null) {
    lines.push(`  managed_by: ${report.llm_endpoint.managed_by}`);
  }
  lines.push(`  endpoint: ${report.llm_endpoint.endpoint ?? '<unresolved>'}`);
  lines.push(`  health_url: ${report.llm_endpoint.health_url ?? '<unresolved>'}`);
  lines.push(`  health_ok: ${report.llm_endpoint.health_ok ? 'yes' : 'no'}`);
  lines.push(`  chat_ok: ${report.llm_endpoint.chat_ok ? 'yes' : 'no'}`);
  lines.push(`  detail: ${report.llm_endpoint.detail}`);
  if (report.llm_endpoint.next_action !== null) {
    lines.push(`  next_action: ${report.llm_endpoint.next_action}`);
  }
  lines.push('Gate LLM endpoint:');
  lines.push(`  status: ${report.gate_llm_endpoint.status}`);
  lines.push(`  configured: ${report.gate_llm_endpoint.configured ? 'yes' : 'no'}`);
  lines.push(`  source: ${report.gate_llm_endpoint.source}`);
  lines.push(`  endpoint: ${report.gate_llm_endpoint.target ?? '<unconfigured>'}`);
  lines.push(`  detail: ${report.gate_llm_endpoint.detail}`);
  lines.push('Reranker:');
  lines.push(`  enabled: ${report.reranker.enabled ? 'yes' : 'no'}`);
  lines.push(`  model: ${report.reranker.model}`);
  lines.push(`  top_n: ${report.reranker.top_n}`);
  lines.push(`  status: ${report.reranker.status}`);
  lines.push(`  cache_path: ${report.reranker.cache_path ?? '<not found>'}`);
  lines.push(`  detail: ${report.reranker.detail}`);
  lines.push(`kb version: ${report.cli.version}`);
  if (report.cli.symlinked_checkout_path !== null) {
    lines.push(`Linked checkout: ${report.cli.symlinked_checkout_path}`);
  }
  if (report.git !== null) {
    lines.push(
      `Git: ${report.git.branch ?? '<unknown>'} ${report.git.head ?? '<unknown>'} ` +
      `vs origin/main ${report.git.origin_main ?? '<unknown>'} (${report.git.relation})`,
    );
  }
  if (report.integrity !== null) {
    lines.push('');
    lines.push('Integrity:');
    for (const line of formatIntegrityMarkdown(report.integrity).trimEnd().split('\n')) {
      lines.push(`  ${line}`);
    }
  }
  lines.push('');
  lines.push('Stale counts by KB:');
  const names = Object.keys(report.stale_counts_by_kb).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) {
    lines.push('  (no knowledge bases found)');
  } else {
    for (const name of names) {
      const row = report.stale_counts_by_kb[name];
      lines.push(`  ${name}: ${row.modified_files} modified, ${row.new_files} new`);
    }
  }
  lines.push('');
  lines.push('Filesystem enumeration:');
  const enumerationFailures = report.filesystem.enumeration_failures;
  if (enumerationFailures.failure_count === 0) {
    lines.push('  0 failures');
  } else {
    lines.push(`  ${enumerationFailures.failure_count} failure(s); stale counts may be partial`);
    for (const failure of enumerationFailures.failures) {
      const code = failure.code === null ? 'unknown' : failure.code;
      lines.push(`  ${failure.kbName}: ${failure.path} (${code}) ${failure.message}`);
    }
  }
  lines.push('');
  lines.push('Ingest quarantine by KB:');
  const quarantineNames = Object.keys(report.quarantine_counts_by_kb).sort((a, b) => a.localeCompare(b));
  if (quarantineNames.length === 0) {
    lines.push('  (no knowledge bases found)');
  } else {
    for (const name of quarantineNames) {
      lines.push(`  ${name}: ${report.quarantine_counts_by_kb[name]} quarantined`);
    }
  }
  lines.push('');
  lines.push('Age budgets:');
  const budgetNames = Object.keys(report.age_budgets).sort((a, b) => a.localeCompare(b));
  if (budgetNames.length === 0 && report.age_budget_config_errors.length === 0) {
    lines.push('  (no budgets configured)');
  } else {
    for (const name of budgetNames) {
      const row = report.age_budgets[name];
      const age = formatAgeHours(row.current_age_hours);
      const ageDisplay = age === null ? 'never indexed' : `${age}h`;
      if (row.breach) {
        const breachRow = formatAgeBudgetBreachRow({
          kb: name,
          configuredHours: row.configured_hours,
          currentAgeHours: row.current_age_hours,
          breach: true,
        });
        lines.push(`  ${breachRow ?? `${name}: age=${ageDisplay}, budget=${row.configured_hours}h, BREACH`}`);
      } else {
        lines.push(
          `  ${name}: age=${ageDisplay}, budget=${row.configured_hours}h, ok`,
        );
      }
    }
    for (const err of report.age_budget_config_errors) {
      lines.push(`  CONFIG_ERROR: ${err.env_var}=${JSON.stringify(err.raw_value)}`);
    }
  }
  lines.push('');
  lines.push('Provider calls:');
  const providerModelIds = Object.keys(report.provider_calls).sort((a, b) => a.localeCompare(b));
  if (providerModelIds.length === 0) {
    lines.push('  (no provider calls observed)');
  } else {
    for (const modelId of providerModelIds) {
      const row = report.provider_calls[modelId];
      const errorMarker = row.count > 0
        && row.errors / row.count > PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD
        ? ', WARN'
        : '';
      const tokens = row.tokens_in === null
        ? 'tokens=n/a'
        : `tokens=${row.tokens_in}`;
      lines.push(
        `  model=${modelId} calls=${row.count} errors=${row.errors}` +
        ` p50=${row.latency_ms.p50}ms p95=${row.latency_ms.p95}ms` +
        ` p99=${row.latency_ms.p99}ms ${tokens}${errorMarker}`,
      );
    }
  }
  lines.push('');
  lines.push('LLM calls:');
  const llmCalls = Object.entries(report.llm_calls ?? {})
    .filter((entry): entry is [string, NonNullable<typeof entry[1]>] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  if (llmCalls.length === 0) {
    lines.push('  (no LLM calls observed)');
  } else {
    for (const [operation, row] of llmCalls) {
      const p95 = quantileFromBuckets(row.latency_ms.buckets, row.latency_ms.count, 0.95);
      const promptTokens = row.prompt_tokens === null ? 'n/a' : String(row.prompt_tokens);
      const completionTokens = row.completion_tokens === null ? 'n/a' : String(row.completion_tokens);
      lines.push(
        `  operation=${operation} calls=${row.count} errors=${row.errors} ` +
        `p95=${p95}ms prompt_tokens=${promptTokens} completion_tokens=${completionTokens} ` +
        `attempts=${row.attempts ?? row.count} ` +
        `retries=${row.retries ?? Math.max(0, (row.attempts ?? row.count) - row.count)} ` +
        `cache_outcomes=${formatBoundedCounts(row.cache_outcomes)} ` +
        `answer_impact=${formatBoundedCounts(row.answer_impact)} ` +
        `attribution=${(row.attribution ?? [])
          .map((entry) => `${entry.provider}/${entry.model}:${entry.count}/${entry.attempts}/${entry.retries}`)
          .join(',') || 'none'}`,
      );
    }
  }
  lines.push('');
  if (report.answer_cache !== undefined) {
    const cache = report.answer_cache;
    lines.push(
      `Answer cache: hits=${cache.hits} misses=${cache.misses} writes=${cache.writes} ` +
      `outcomes=${formatBoundedCounts(cache.outcomes)} disk_size_bytes=${cache.disk_size_bytes}`,
    );
    lines.push('');
  }
  lines.push('Provider circuit breakers:');
  if (report.provider_circuits.length === 0) {
    lines.push('  (no provider breakers tracked)');
  } else {
    for (const circuit of report.provider_circuits) {
      const marker = circuit.state === 'closed' ? '' : ', WARN';
      lines.push(`  ${formatProviderCircuitDetail(circuit)}${marker}`);
    }
  }
  lines.push('');
  lines.push('Dense search latency:');
  if (report.dense_search_latency === null) {
    lines.push('  (no dense faiss_search latency observed)');
  } else {
    const row = report.dense_search_latency;
    lines.push(
      `  active_index=${row.active_index.type} factory=${row.active_index.factory} ` +
      `samples=${row.sample_count} p50=${row.p50_ms}ms p95=${row.p95_ms}ms ` +
      `threshold=${row.threshold_ms}ms`,
    );
    if (row.advisory !== null) {
      lines.push(`  HINT ${row.advisory.message}`);
      lines.push(`  docs: ${row.advisory.docs.join(', ')}`);
    }
  }
  lines.push('');
  lines.push('Incomplete model dirs:');
  if (report.incomplete_models.length === 0) {
    lines.push('  (none)');
  } else {
    for (const model of report.incomplete_models) {
      const recovery = model.recovery_command === null ? '' : `; recovery: ${model.recovery_command}`;
      lines.push(`  ${model.status} ${model.model_id}: ${model.detail}${recovery}`);
    }
  }
  lines.push('');
  lines.push('Checks:');
  for (const check of report.checks) {
    lines.push(`  ${check.status.toUpperCase().padEnd(5)} ${check.name}: ${check.detail}`);
  }
  return lines.join('\n') + '\n';
}
