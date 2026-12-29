import * as path from 'path';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { listKnowledgeBases, resolveKnowledgeBaseDir } from './kb-fs.js';
import {
  ackIngestQuarantineEntry,
  clearIngestQuarantine,
  forceRetryIngestQuarantineEntry,
  listIngestQuarantine,
  removeIngestQuarantineEntry,
  removeIngestQuarantineForModel,
  type IngestQuarantineRecord,
} from './ingest-quarantine.js';

export const QUARANTINE_HELP = `kb quarantine — inspect and manage ingest quarantine entries

Usage:
  kb quarantine list [--kb=<name>] [--reason=<reason>] [--format=md|json]
  kb quarantine clear --kb=<name> --path=<relative-path> [--model=<id>]
  kb quarantine clear --kb=<name> --all [--model=<id>]
  kb quarantine retry --kb=<name> --path=<relative-path> [--model=<id>]
  kb quarantine ack --kb=<name> --path=<relative-path> [--model=<id>]

Options:
  --kb=<name>           Knowledge base name. Required for mutating commands.
  --path=<rel>          KB-relative quarantined file path.
  --reason=<reason>     With list, show only entries matching a quarantine
                        reason such as secret_detected.
  --model=<id>          Narrow clear/retry/ack to one embedding model's
                        entries. Provider failures are quarantined per model;
                        without --model the command acts on every entry for
                        the path (all models and KB-wide), and clear --all
                        removes every entry in the KB.
  --all                 With clear, remove every entry in the KB (or, with
                        --model, every entry of that model).
  --format=md|json      Output format for list (default: md).
  --help, -h            Show this help.

Examples:
  kb quarantine list
  kb quarantine list --kb=work --format=json
  kb quarantine retry --kb=work --path=drafts/bad.md
`;

export interface RunQuarantineDeps {
  listKnowledgeBases: (rootDir: string) => Promise<string[]>;
  resolveKnowledgeBaseDir?: (rootDir: string, kbName: string) => Promise<string>;
  listIngestQuarantine: (kbPath: string) => Promise<IngestQuarantineRecord[]>;
  removeIngestQuarantineEntry: (kbPath: string, relativePath: string, modelId?: string) => Promise<boolean>;
  clearIngestQuarantine: (kbPath: string) => Promise<number>;
  removeIngestQuarantineForModel: (kbPath: string, modelId: string) => Promise<number>;
  forceRetryIngestQuarantineEntry: (
    kbPath: string,
    relativePath: string,
    now?: Date,
    modelId?: string,
  ) => Promise<IngestQuarantineRecord | null>;
  ackIngestQuarantineEntry: (
    kbPath: string,
    relativePath: string,
    modelId?: string,
  ) => Promise<IngestQuarantineRecord | null>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_DEPS: RunQuarantineDeps = {
  listKnowledgeBases,
  resolveKnowledgeBaseDir,
  listIngestQuarantine,
  removeIngestQuarantineEntry,
  clearIngestQuarantine,
  removeIngestQuarantineForModel,
  forceRetryIngestQuarantineEntry,
  ackIngestQuarantineEntry,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

type QuarantineAction = 'list' | 'clear' | 'retry' | 'ack';

interface QuarantineArgs {
  action: QuarantineAction;
  kb?: string;
  path?: string;
  reason?: string;
  model?: string;
  all: boolean;
  format: 'md' | 'json';
}

export async function runQuarantine(
  rest: string[],
  deps: RunQuarantineDeps = DEFAULT_DEPS,
): Promise<number> {
  let parsed: QuarantineArgs;
  try {
    parsed = parseQuarantineArgs(rest);
  } catch (err) {
    deps.stderr(`kb quarantine: ${(err as Error).message}\n`);
    return 2;
  }

  try {
    if (parsed.action === 'list') {
      const rows = await listRows(parsed.kb, parsed.reason, deps);
      if (parsed.format === 'json') {
        deps.stdout(`${JSON.stringify({ entries: rows }, null, 2)}\n`);
      } else {
        deps.stdout(formatQuarantineMarkdown(rows));
      }
      return 0;
    }

    if (parsed.kb === undefined) throw new Error('--kb is required');
    const kbPath = await resolveQuarantineKbPath(parsed.kb, deps);
    if (parsed.action === 'clear' && parsed.all) {
      const cleared =
        parsed.model === undefined
          ? await deps.clearIngestQuarantine(kbPath)
          : await deps.removeIngestQuarantineForModel(kbPath, parsed.model);
      deps.stdout(`Cleared ${cleared} quarantined entr${cleared === 1 ? 'y' : 'ies'} from ${parsed.kb}.\n`);
      return 0;
    }
    if (parsed.path === undefined) throw new Error('--path is required');

    if (parsed.action === 'clear') {
      const removed = await deps.removeIngestQuarantineEntry(kbPath, parsed.path, parsed.model);
      if (!removed) {
        deps.stderr(`kb quarantine: no entry for ${parsed.kb}/${parsed.path}\n`);
        return 1;
      }
      deps.stdout(`Cleared ${parsed.kb}/${parsed.path}.\n`);
      return 0;
    }
    if (parsed.action === 'retry') {
      const record = await deps.forceRetryIngestQuarantineEntry(kbPath, parsed.path, undefined, parsed.model);
      if (record === null) {
        deps.stderr(`kb quarantine: no entry for ${parsed.kb}/${parsed.path}\n`);
        return 1;
      }
      deps.stdout(`Retry scheduled for ${parsed.kb}/${parsed.path}.\n`);
      return 0;
    }
    const record = await deps.ackIngestQuarantineEntry(kbPath, parsed.path, parsed.model);
    if (record === null) {
      deps.stderr(`kb quarantine: no entry for ${parsed.kb}/${parsed.path}\n`);
      return 1;
    }
    deps.stdout(`Acked ${parsed.kb}/${parsed.path}; next refresh may retry it.\n`);
    return 0;
  } catch (err) {
    deps.stderr(`kb quarantine: ${(err as Error).message}\n`);
    return 1;
  }
}

export function parseQuarantineArgs(rest: string[]): QuarantineArgs {
  const [actionRaw, ...args] = rest;
  if (actionRaw === undefined) throw new Error('missing action: list, clear, retry, or ack');
  if (actionRaw !== 'list' && actionRaw !== 'clear' && actionRaw !== 'retry' && actionRaw !== 'ack') {
    throw new Error(`unknown action: ${actionRaw}`);
  }
  const out: QuarantineArgs = {
    action: actionRaw,
    all: false,
    format: 'md',
  };
  for (const raw of args) {
    if (raw.startsWith('--kb=')) {
      const value = raw.slice('--kb='.length);
      if (value === '') throw new Error('empty --kb value');
      out.kb = value;
      continue;
    }
    if (raw.startsWith('--path=')) {
      const value = raw.slice('--path='.length);
      if (value === '') throw new Error('empty --path value');
      out.path = value;
      continue;
    }
    if (raw.startsWith('--reason=')) {
      const value = raw.slice('--reason='.length);
      if (value === '') throw new Error('empty --reason value');
      out.reason = value;
      continue;
    }
    if (raw.startsWith('--model=')) {
      const value = raw.slice('--model='.length);
      if (value === '') throw new Error('empty --model value');
      out.model = value;
      continue;
    }
    if (raw === '--all') {
      out.all = true;
      continue;
    }
    if (raw.startsWith('--format=')) {
      const value = raw.slice('--format='.length);
      if (value !== 'md' && value !== 'json') throw new Error(`invalid --format: ${raw}`);
      out.format = value;
      continue;
    }
    if (raw.startsWith('--')) throw new Error(`unknown flag: ${raw}`);
    throw new Error(`unexpected argument: ${JSON.stringify(raw)}`);
  }
  if (out.action !== 'list' && out.format !== 'md') {
    throw new Error('--format is only supported with list');
  }
  if (out.action !== 'list' && out.reason !== undefined) {
    throw new Error('--reason is only supported with list');
  }
  if (out.action === 'list' && out.model !== undefined) {
    throw new Error('--model is only supported with clear, retry, and ack');
  }
  if (out.all && out.path !== undefined) {
    throw new Error('--all and --path cannot be combined');
  }
  if (out.action !== 'clear' && out.all) {
    throw new Error('--all is only supported with clear');
  }
  if (out.action !== 'list') {
    if (out.kb === undefined) throw new Error('--kb is required');
    if (!(out.action === 'clear' && out.all) && out.path === undefined) {
      throw new Error('--path is required');
    }
  }
  return out;
}

/** A listed record; `model_id` is null for KB-wide entries. */
export type QuarantineRow = Omit<IngestQuarantineRecord, 'model_id'> & { kb: string; model_id: string | null };

async function resolveQuarantineKbPath(kbName: string, deps: RunQuarantineDeps): Promise<string> {
  if (
    kbName.length === 0 ||
    kbName.startsWith('.') ||
    kbName.includes('\0') ||
    path.isAbsolute(kbName) ||
    kbName.includes('/') ||
    kbName.includes('\\')
  ) {
    throw new Error(`invalid knowledge base name: ${JSON.stringify(kbName)}`);
  }
  if (deps.resolveKnowledgeBaseDir !== undefined) {
    return deps.resolveKnowledgeBaseDir(KNOWLEDGE_BASES_ROOT_DIR, kbName);
  }
  return path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName);
}

async function listRows(
  kb: string | undefined,
  reason: string | undefined,
  deps: RunQuarantineDeps,
): Promise<QuarantineRow[]> {
  const kbNames = kb === undefined ? await deps.listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR) : [kb];
  const rows: QuarantineRow[] = [];
  for (const kbName of kbNames) {
    const kbPath = kb !== undefined
      ? await resolveQuarantineKbPath(kbName, deps)
      : path.join(KNOWLEDGE_BASES_ROOT_DIR, kbName);
    const records = await deps.listIngestQuarantine(kbPath);
    for (const record of records) {
      if (reason !== undefined && (record.reason ?? record.error_code) !== reason) continue;
      rows.push({ kb: kbName, ...record, model_id: record.model_id ?? null });
    }
  }
  rows.sort((a, b) => `${a.kb}/${a.relative_path}`.localeCompare(`${b.kb}/${b.relative_path}`));
  return rows;
}

export function formatQuarantineMarkdown(
  rows: ReadonlyArray<Omit<IngestQuarantineRecord, 'model_id'> & { kb: string; model_id?: string | null }>,
): string {
  if (rows.length === 0) return 'No quarantined ingest files.\n';
  const lines = [
    '| KB | Model | Path | Reason | Category | Code | Retries | Next retry | Ack |',
    '| --- | --- | --- | --- | --- | --- | ---: | --- | --- |',
  ];
  for (const row of rows) {
    lines.push(
      `| ${escapeCell(row.kb)} | ${escapeCell(row.model_id ?? '(all models)')} | ` +
        `${escapeCell(row.relative_path)} | ` +
        `${escapeCell(row.reason ?? '')} | ` +
        `${escapeCell(row.error_category)} | ${escapeCell(row.error_code)} | ` +
        `${row.retry_count} | ${escapeCell(row.next_retry_at)} | ${row.ack ? 'yes' : 'no'} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function escapeCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}
