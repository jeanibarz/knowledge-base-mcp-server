// `kb doctor --kb-symlinks` inventory report and formatter.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { inventoryKbSymlinks, type KbSymlinkInventory } from './kb-fs.js';
import { HealthStatus } from './cli-doctor-types.js';

export interface DoctorKbSymlinksReport {
  schema_version: 'kb.doctor.kb_symlinks.v1';
  status: HealthStatus;
  inventory: KbSymlinkInventory;
}

export async function buildDoctorKbSymlinksReport(): Promise<DoctorKbSymlinksReport> {
  const inventory = await inventoryKbSymlinks(KNOWLEDGE_BASES_ROOT_DIR);
  const status: HealthStatus = inventory.summary.scan_error_count > 0
    ? 'error'
    : inventory.summary.escaping > 0 ||
      inventory.summary.broken > 0 ||
      inventory.summary.loop_or_error > 0
      ? 'warn'
      : 'ok';
  return {
    schema_version: 'kb.doctor.kb_symlinks.v1',
    status,
    inventory,
  };
}

export function formatDoctorKbSymlinksMarkdown(report: DoctorKbSymlinksReport): string {
  const lines: string[] = [];
  const summary = report.inventory.summary;
  lines.push(`Status: ${report.status.toUpperCase()}`);
  lines.push(`KB root: ${report.inventory.root_dir}`);
  lines.push(`KB root realpath: ${report.inventory.root_realpath ?? '<unresolved>'}`);
  lines.push(
    `Symlinks: ${summary.total} total, ${summary.inside_root} inside-root, ` +
      `${summary.escaping} escaping, ${summary.broken} broken, ` +
      `${summary.loop_or_error} loop/error`,
  );
  if (summary.scan_error_count > 0) {
    lines.push(`Scan errors: ${summary.scan_error_count}`);
    for (const error of report.inventory.scan_errors) {
      const code = error.code ?? 'unknown';
      lines.push(`  ERROR ${error.path} (${code}) ${error.message}`);
    }
  }
  if (report.inventory.symlinks.length === 0) {
    lines.push('Examples: (none)');
  } else {
    lines.push(`Examples (capped at ${summary.sample_limit}):`);
    for (const link of report.inventory.symlinks) {
      const resolved = link.resolved_target ?? '<unresolved>';
      const target = link.link_target ?? '<unreadable>';
      const error = link.error_message === null
        ? ''
        : `; ${link.error_code ?? 'unknown'} ${link.error_message}`;
      lines.push(
        `  ${link.classification} ${link.relative_path} -> ${target} ` +
          `(resolved=${resolved}${error})`,
      );
    }
  }
  return lines.join('\n') + '\n';
}
