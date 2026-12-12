// `kb doctor` — aggregate read-only health report for local KB operations
// (issue #180). The command intentionally composes existing filesystem and
// model-resolution surfaces instead of loading the FAISS store or embedding
// documents.
//
// This file is the thin command entry (issue #1356): it parses argv, picks a
// report, and prints it. The probes, report builder, and formatters live in the
// `cli-doctor-*.ts` modules; their public names are re-exported below so
// existing importers keep working.

import { createDoctorBugReportBundle } from './cli-bug-report.js';
import { parseDoctorArgs } from './cli-doctor-args.js';
import type { DoctorArgs } from './cli-doctor-args.js';
import { buildEndpointReadinessReport, formatEndpointReadinessMarkdown } from './cli-doctor-endpoints.js';
import { buildDoctorLocksReport, formatDoctorLocksMarkdown } from './cli-doctor-locks.js';
import { buildDoctorKbSymlinksReport, formatDoctorKbSymlinksMarkdown } from './cli-doctor-symlinks.js';
import { buildDoctorReport } from './cli-doctor-report.js';
import { formatDoctorMarkdown } from './cli-doctor-format.js';
import { EXIT } from './cli-exit-codes.js';

export { DOCTOR_HELP, parseDoctorArgs } from './cli-doctor-args.js';
export type { DoctorArgs } from './cli-doctor-args.js';
export type {
  EndpointReadinessReport,
  BuildEndpointReadinessReportOptions,
} from './cli-doctor-endpoints.js';
export { buildEndpointReadinessReport, formatEndpointReadinessMarkdown } from './cli-doctor-endpoints.js';
export type {
  DoctorLockOwner,
  DoctorLockEntry,
  DoctorLocksReport,
} from './cli-doctor-locks.js';
export { buildDoctorLocksReport, formatDoctorLocksMarkdown } from './cli-doctor-locks.js';
export type { DoctorKbSymlinksReport } from './cli-doctor-symlinks.js';
export { buildDoctorKbSymlinksReport, formatDoctorKbSymlinksMarkdown } from './cli-doctor-symlinks.js';
export type { BuildDoctorReportOptions } from './cli-doctor-report.js';
export { buildDoctorReport } from './cli-doctor-report.js';
export { formatDoctorMarkdown } from './cli-doctor-format.js';
export type { BackendHealthCheck } from './cli-doctor-provider.js';
export { PROVIDER_CALL_ERROR_RATE_WARN_THRESHOLD } from './cli-doctor-provider.js';
export type { LlmEndpointProbe } from './cli-doctor-llm.js';
export { DOCTOR_DISK_SPACE_WARN_HEADROOM_FACTOR } from './cli-doctor-storage.js';

// Issue #1006 — the report shape lives in cli-doctor-types.ts (a leaf module) so
// cli-bug-report.ts can import it without statically importing this file.
export type {
  HealthStatus,
  EndpointHealthStatus,
  EmbeddingCanaryHealthStatus,
  EndpointReadinessEntry,
  DoctorIndexSecurityEntry,
  DoctorEmbeddingCanaryReport,
  DoctorReport,
} from './cli-doctor-types.js';

export async function runDoctor(rest: string[]): Promise<number> {
  let parsed: DoctorArgs;
  try {
    parsed = parseDoctorArgs(rest);
  } catch (err) {
    process.stderr.write(`kb doctor: ${(err as Error).message}\n`);
    return EXIT.USAGE;
  }

  if (parsed.endpoints) {
    const report = await buildEndpointReadinessReport();
    if (parsed.format === 'json') {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatEndpointReadinessMarkdown(report));
    }
    return report.status === 'error' ? EXIT.INTERNAL : EXIT.OK;
  }

  if (parsed.locks) {
    const report = await buildDoctorLocksReport();
    if (parsed.format === 'json') {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorLocksMarkdown(report));
    }
    return report.status === 'error' ? EXIT.INTERNAL : EXIT.OK;
  }

  if (parsed.kbSymlinks) {
    const report = await buildDoctorKbSymlinksReport();
    if (parsed.format === 'json') {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatDoctorKbSymlinksMarkdown(report));
    }
    return report.status === 'error' ? EXIT.INTERNAL : EXIT.OK;
  }

  if (parsed.bugReport !== null) {
    const result = await createDoctorBugReportBundle({
      outputParentDir: parsed.bugReport.outputParentDir,
      command: parsed.bugReport.command,
      buildDoctorReport: () =>
        buildDoctorReport({ integrity: parsed.integrity, probeLlmChat: parsed.llm }),
    });
    if (parsed.format === 'json') {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`Bug report bundle: ${result.bundle_dir}\n`);
    }
    return EXIT.OK;
  }

  const report = await buildDoctorReport({
    integrity: parsed.integrity,
    probeLlmChat: parsed.llm,
  });
  if (parsed.format === 'json') {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatDoctorMarkdown(report));
  }
  return report.status === 'error' ? EXIT.INTERNAL : EXIT.OK;
}