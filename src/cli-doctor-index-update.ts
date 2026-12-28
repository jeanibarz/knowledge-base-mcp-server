// Last-index-update summary status and detail formatting.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { type IndexUpdateSummary } from './faiss-index-update-summary.js';
import { HealthStatus } from './cli-doctor-types.js';

export function indexUpdateCheckStatus(summary: IndexUpdateSummary): HealthStatus {
  if (summary.status === 'failed') return 'error';
  if (
    summary.status === 'partial' ||
    summary.failure_count > 0 ||
    summary.warning_count > 0 ||
    summary.files_skipped > 0
  ) return 'warn';
  return 'ok';
}

export function formatIndexUpdateCheckDetail(summary: IndexUpdateSummary): string {
  if (summary.status === 'never_run') {
    return 'no completed index update recorded';
  }
  const scope = summary.scope ?? '<unknown scope>';
  return `latest index update is ${summary.status} (scope=${scope}, ${formatIndexUpdateCounts(summary)})`;
}

export function formatIndexUpdateAttentionDetail(summary: IndexUpdateSummary): string {
  return `latest index update is ${summary.status} with ${formatIndexUpdateCounts(summary)}`;
}

function formatIndexUpdateCounts(summary: IndexUpdateSummary): string {
  return [
    `${summary.failure_count} failure(s)`,
    ...(summary.warning_count > 0 ? [`${summary.warning_count} warning(s)`] : []),
    ...(summary.files_skipped > 0 ? [`${summary.files_skipped} skipped file(s)`] : []),
  ].join(', ');
}

export function formatLastIndexUpdate(summary: IndexUpdateSummary): string {
  if (summary.status === 'never_run') {
    return 'never run in this process';
  }
  const scope = summary.scope ?? '<unknown scope>';
  const duration = summary.duration_ms === null ? '<unknown duration>' : `${summary.duration_ms}ms`;
  return `${summary.status} (${scope}, ${duration}, ${summary.files_changed} changed, ` +
    `${summary.files_unchanged} unchanged, ${summary.files_skipped} skipped)`;
}
