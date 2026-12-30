import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { runLogs } from './cli-logs.js';
import { runStats } from './cli-stats.js';
import { captureProcessOutput } from './cli-shared.js';
import {
  REDACTION_PLACEHOLDER,
  combineRedactionSummaries,
  emptyRedactionSummary,
  redactSecrets,
  type RedactionSummary,
} from './redaction.js';
import type { DoctorReport } from './cli-doctor-types.js';

const BUG_REPORT_SCHEMA_VERSION = 'kb.doctor.bug_report.v1';
const DEFAULT_LOG_LIMIT = 50;
const COMMAND_STDERR_TAIL_BYTES = 16 * 1024;
const COMMAND_STDERR_OVERLAP_BYTES = 64 * 1024;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export interface DoctorBugReportOptions {
  outputParentDir?: string;
  now?: Date;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  command?: string[];
  buildDoctorReport: () => Promise<DoctorReport>;
  runStats?: (args: string[]) => Promise<number>;
  runLogs?: (args: string[]) => Promise<number>;
}

export interface DoctorBugReportResult {
  schema_version: typeof BUG_REPORT_SCHEMA_VERSION;
  bundle_dir: string;
  created_at: string;
  files: string[];
  intended_directory_mode: '0700';
  intended_file_mode: '0600';
  redaction_summary: RedactionSummary;
}

interface WrittenFile {
  name: string;
  redaction: RedactionSummary;
}

interface CommandBundleResult {
  command: string[];
  exit_code: number;
  signal: NodeJS.Signals | null;
  duration_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
  stderr_tail: string;
  stderr_truncated: boolean;
}

export async function createDoctorBugReportBundle(
  options: DoctorBugReportOptions,
): Promise<DoctorBugReportResult> {
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();
  const parentDir = path.resolve(options.cwd ?? process.cwd(), options.outputParentDir ?? '.');
  const bundleDir = path.join(parentDir, `kb-bug-report-${formatBundleTimestamp(now)}`);
  await fsp.mkdir(bundleDir, { recursive: false, mode: PRIVATE_DIR_MODE });
  if (isPosixPermissionsSupported()) {
    await fsp.chmod(bundleDir, PRIVATE_DIR_MODE);
  }

  const written: WrittenFile[] = [];
  const writeJson = async (
    name: string,
    value: unknown,
    extraRedaction?: RedactionSummary,
  ): Promise<void> => {
    const redacted = redactJsonValue(value);
    const summary = extraRedaction === undefined
      ? redacted.redaction
      : combineRedactionSummaries(true, redacted.redaction, extraRedaction);
    await writePrivateUtf8File(
      bundleDir,
      name,
      `${JSON.stringify(redacted.value, null, 2)}\n`,
    );
    written.push({ name, redaction: summary });
  };
  const writeText = async (name: string, text: string): Promise<void> => {
    const redacted = redactBugReportText(text);
    await writePrivateUtf8File(bundleDir, name, redacted.text);
    written.push({ name, redaction: redacted.summary });
  };

  await writeJson('doctor.json', await options.buildDoctorReport());
  await writeCapturedJson(
    'stats.json',
    async () => captureProcessOutput(() => (options.runStats ?? runStats)(['--format=json'])),
    writeJson,
  );
  await writeCapturedJson(
    'logs-recent.json',
    async () => captureProcessOutput(() => (options.runLogs ?? runLogs)([
      'recent',
      `--limit=${DEFAULT_LOG_LIMIT}`,
      '--format=json',
    ])),
    writeJson,
  );
  await writeJson('runtime.json', buildRuntimeSummary(options.env ?? process.env));

  if (options.command !== undefined) {
    const commandResult = await runSupportCommand(options.command);
    await writeJson('command.json', commandResult.result, commandResult.stderrRedaction);
  }

  const manifestRedaction = combineRedactionSummaries(
    true,
    ...written.map((file) => file.redaction),
  );
  const manifest: DoctorBugReportResult = {
    schema_version: BUG_REPORT_SCHEMA_VERSION,
    bundle_dir: bundleDir,
    created_at: createdAt,
    files: [],
    intended_directory_mode: '0700',
    intended_file_mode: '0600',
    redaction_summary: manifestRedaction,
  };
  await writeText('README.md', buildReadme(createdAt, options.command !== undefined));
  manifest.files = [...written.map((file) => file.name), 'manifest.json'].sort((a, b) => a.localeCompare(b));
  await writePrivateUtf8File(
    bundleDir,
    'manifest.json',
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return manifest;
}

async function writePrivateUtf8File(
  bundleDir: string,
  relativePath: string,
  body: string,
): Promise<void> {
  const filePath = path.join(bundleDir, relativePath);
  await fsp.writeFile(filePath, body, { encoding: 'utf-8', mode: PRIVATE_FILE_MODE });
  if (isPosixPermissionsSupported()) {
    await fsp.chmod(filePath, PRIVATE_FILE_MODE);
  }
}

function isPosixPermissionsSupported(): boolean {
  return process.platform !== 'win32';
}

const SENSITIVE_JSON_KEY_RE =
  /(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|password|passwd|secret|cookie|authorization|auth[_-]?header|credentials?|(?:access|auth|refresh|session)[_-]?token|token[_-]?value|(?:^|[_-])jwt(?:$|[_-])|(?:^|[_-])(?:token|auth|pass|pwd)$)/i;

function isSensitiveJsonKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2');
  return SENSITIVE_JSON_KEY_RE.test(key) || SENSITIVE_JSON_KEY_RE.test(normalized);
}

function isSensitiveUrlParam(name: string): boolean {
  return /(?:api[_-]?key|key|token|secret|pass(?:word|wd)?|pwd|auth(?:orization)?|sig(?:nature)?|cred(?:ential)?s?|cookie|session|jwt|bearer|x[-_]amz[-_])/i
    .test(name);
}

function redactUrlParams(raw: string): { text: string; count: number } {
  let count = 0;
  const text = raw.replace(/([?&;#]|^)([^=&;#?]+)=([^&;#?\s]*)/g, (match, sep: string, key: string, value: string) => {
    if (value === '' || value === REDACTION_PLACEHOLDER) return match;
    if (!isSensitiveUrlParam(key)) return match;
    count++;
    return `${sep}${key}=${REDACTION_PLACEHOLDER}`;
  });
  return { text, count };
}

function redactBugReportUrls(input: string): { text: string; count: number } {
  let count = 0;
  const text = input.replace(
    /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s"'<>]+)/gi,
    (_match, scheme: string, rest: string) => {
      // Split off trailing sentence/wrapper punctuation so it is preserved.
      const trailingMatch = /[),.;\]]+$/.exec(rest);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      let body = trailing ? rest.slice(0, -trailing.length) : rest;

      // Redact username-only userinfo (`https://token@host/v1`) as well as user:pass@.
      const slashIdx = body.search(/[/?#;]/);
      const authority = slashIdx === -1 ? body : body.slice(0, slashIdx);
      const tail = slashIdx === -1 ? '' : body.slice(slashIdx);
      const atIdx = authority.lastIndexOf('@');
      if (atIdx !== -1) {
        const userinfo = authority.slice(0, atIdx);
        const host = authority.slice(atIdx + 1);
        if (userinfo !== '' && userinfo !== REDACTION_PLACEHOLDER) {
          count++;
          body = `${REDACTION_PLACEHOLDER}@${host}${tail}`;
        }
      }

      // Redact sensitive matrix/query/fragment parameters (`;jsessionid=...?key=...#sig=...`).
      const qOrH = body.search(/[?;#]/);
      if (qOrH !== -1) {
        const prefix = body.slice(0, qOrH);
        const sep = body[qOrH];
        const qhRest = body.slice(qOrH + 1);
        const hashIdx = sep === '?' ? qhRest.indexOf('#') : -1;
        if (hashIdx !== -1) {
          const q = redactUrlParams(qhRest.slice(0, hashIdx));
          const h = redactUrlParams(qhRest.slice(hashIdx + 1));
          count += q.count + h.count;
          body = `${prefix}?${q.text}#${h.text}`;
        } else {
          const part = redactUrlParams(qhRest);
          count += part.count;
          body = `${prefix}${sep}${part.text}`;
        }
      }
      return `${scheme}${body}${trailing}`;
    },
  );
  return { text, count };
}

function redactBugReportText(input: string): { text: string; summary: RedactionSummary } {
  const urls = redactBugReportUrls(input);
  const secrets = redactSecrets(urls.text);
  const summary = urls.count > 0
    ? combineRedactionSummaries(true, secrets.summary, {
        enabled: true,
        total: urls.count,
        by_type: { credential_url: urls.count },
      })
    : secrets.summary;
  return { text: secrets.text, summary };
}

function redactJsonValue(
  value: unknown,
  parentSensitive = false,
): { value: unknown; redaction: RedactionSummary } {
  if (typeof value === 'string') {
    if (parentSensitive) {
      if (value === '' || value === REDACTION_PLACEHOLDER) {
        return { value, redaction: emptyRedactionSummary(true) };
      }
      return {
        value: REDACTION_PLACEHOLDER,
        redaction: { enabled: true, total: 1, by_type: { json_secret: 1 } },
      };
    }
    const redacted = redactBugReportText(value);
    return { value: redacted.text, redaction: redacted.summary };
  }
  if (typeof value === 'number') {
    if (parentSensitive) {
      return {
        value: REDACTION_PLACEHOLDER,
        redaction: { enabled: true, total: 1, by_type: { json_secret: 1 } },
      };
    }
    return { value, redaction: emptyRedactionSummary(true) };
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => redactJsonValue(item, parentSensitive));
    return {
      value: items.map((item) => item.value),
      redaction: combineRedactionSummaries(true, ...items.map((item) => item.redaction)),
    };
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const summaries: RedactionSummary[] = [];
    for (const [entryKey, child] of Object.entries(value)) {
      const redacted = redactJsonValue(child, parentSensitive || isSensitiveJsonKey(entryKey));
      out[entryKey] = redacted.value;
      summaries.push(redacted.redaction);
    }
    return {
      value: out,
      redaction: combineRedactionSummaries(true, ...summaries),
    };
  }
  return { value, redaction: emptyRedactionSummary(true) };
}

async function writeCapturedJson(
  fileName: string,
  run: () => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  writeJson: (name: string, value: unknown, extraRedaction?: RedactionSummary) => Promise<void>,
): Promise<void> {
  const captured = await run();
  const parsed = parseJsonOrNull(captured.stdout);
  // Redact full stderr before tailing so a secret prefix just before the 16 KiB
  // cut cannot strip the context needed to recognize the trailing secret (#1504).
  const redactedStderr = redactBugReportText(captured.stderr);
  await writeJson(
    fileName,
    {
      command_exit_code: captured.exitCode,
      payload: parsed,
      parse_error: parsed === null && captured.stdout.trim() !== ''
        ? 'command did not emit valid JSON'
        : null,
      stderr_tail: tailString(redactedStderr.text, COMMAND_STDERR_TAIL_BYTES),
    },
    redactedStderr.summary,
  );
}

function parseJsonOrNull(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function buildRuntimeSummary(env: NodeJS.ProcessEnv): unknown {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    cwd: process.cwd(),
    package: readPackageMetadata(),
    env: summarizeEnv(env),
  };
}

function readPackageMetadata(): { name: string | null; version: string | null } {
  const candidates = [
    ...(process.argv[1] === undefined
      ? []
      : [
          path.join(path.dirname(process.argv[1]), '..', 'package.json'),
          path.join(path.dirname(process.argv[1]), 'package.json'),
        ]),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(requireText(candidate)) as { name?: string; version?: string };
      return { name: parsed.name ?? null, version: parsed.version ?? null };
    } catch {
      // Try the next likely package location.
    }
  }
  return { name: null, version: null };
}

function requireText(filePath: string): string {
  return readFileSync(filePath, 'utf-8');
}

function summarizeEnv(env: NodeJS.ProcessEnv): Array<{ name: string; value: string }> {
  const prefixes = [
    'KB_',
    'KNOWLEDGE_',
    'FAISS_',
    'EMBEDDING_',
    'OLLAMA_',
    'OPENAI_',
    'HUGGINGFACE_',
    'MCP_',
    'LOG_',
    'REINDEX_',
  ];
  return Object.keys(env)
    .filter((name) => prefixes.some((prefix) => name.startsWith(prefix)))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      value: redactEnvValue(name, env[name] ?? ''),
    }));
}

function redactEnvValue(name: string, value: string): string {
  if (isSensitiveEnvName(name)) return REDACTION_PLACEHOLDER;
  return redactBugReportText(value).text;
}

function isSensitiveEnvName(name: string): boolean {
  return /(?:API_?KEY|ADMIN_?KEY|ACCESS_?KEY|ACCESS_?TOKEN|AUTH_?TOKEN|REFRESH_?TOKEN|SESSION_?TOKEN|PRIVATE_?KEY|CLIENT_?SECRET|SECRET|PASSWORD|PASSWD|CREDENTIALS?|COOKIE|AUTHORIZATION|AUTH_?HEADER|(?:^|_)(?:TOKEN|AUTH|PASS|JWT)(?:$|_))/i
    .test(name);
}

async function runSupportCommand(
  command: string[],
): Promise<{ result: CommandBundleResult; stderrRedaction: RedactionSummary }> {
  if (command.length === 0) {
    throw new Error('bug-report support command is empty');
  }
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = command;
    const child = spawn(cmd, args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    const maxBufferedBytes = COMMAND_STDERR_TAIL_BYTES + COMMAND_STDERR_OVERLAP_BYTES;
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      stderrChunks.push(chunk);
      trimTailBuffers(stderrChunks, maxBufferedBytes);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      // Keep a bounded overlap window before the 16 KiB tail so secrets that
      // straddle the cut still carry their prefix when redacted (#1504).
      const rawStderrWindow = Buffer.concat(stderrChunks).toString('utf-8');
      const redactedStderr = redactBugReportText(rawStderrWindow);
      resolve({
        result: {
          command: redactCommandArguments(command),
          exit_code: code ?? 1,
          signal,
          duration_ms: Math.max(0, Date.now() - started),
          stdout_bytes: 0,
          stderr_bytes: stderrBytes,
          stderr_tail: tailString(redactedStderr.text, COMMAND_STDERR_TAIL_BYTES),
          stderr_truncated: stderrBytes > COMMAND_STDERR_TAIL_BYTES,
        },
        stderrRedaction: redactedStderr.summary,
      });
    });
  });
}

function redactCommandArguments(command: string[]): string[] {
  let redactNext = false;
  return command.map((arg) => {
    if (redactNext) {
      redactNext = false;
      return REDACTION_PLACEHOLDER;
    }

    if (arg === '-u' || arg === '--user') {
      redactNext = true;
      return arg;
    }
    if (/^-u.+/.test(arg) && !arg.startsWith('--')) {
      return `-u${REDACTION_PLACEHOLDER}`;
    }

    const equalsIndex = arg.indexOf('=');
    if (equalsIndex > 0) {
      const flag = arg.slice(0, equalsIndex);
      if (flag === '--user' || isSensitiveCommandValueFlag(flag)) {
        return `${flag}=${REDACTION_PLACEHOLDER}`;
      }
    }

    if (isSensitiveCommandValueFlag(arg)) {
      redactNext = true;
    }
    return redactBugReportText(arg).text;
  });
}

function isSensitiveCommandValueFlag(arg: string): boolean {
  const flag = arg.replace(/^-+/, '').toLowerCase();
  return /(?:^|[-_])(?:token|api[-_]?key|access[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|session[-_]?token|private[-_]?key|client[-_]?secret|secret|password|passwd|pass|credentials?|auth|auth[-_]?header|cookie|authorization|oauth2?[-_]?bearer|bearer|jwt)$/
    .test(flag);
}

function trimTailBuffers(chunks: Buffer[], maxBytes: number): void {
  let total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  while (total > maxBytes && chunks.length > 0) {
    const first = chunks[0];
    const excess = total - maxBytes;
    if (first.length <= excess) {
      chunks.shift();
      total -= first.length;
    } else {
      chunks[0] = first.subarray(excess);
      total -= excess;
    }
  }
}

function tailString(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf-8');
  if (buffer.length <= maxBytes) return text;
  return buffer.subarray(buffer.length - maxBytes).toString('utf-8');
}

function buildReadme(createdAt: string, includedCommand: boolean): string {
  return [
    '# kb doctor bug report',
    '',
    `Created: ${createdAt}`,
    '',
    'This support bundle contains redacted diagnostics for a local `kb` installation.',
    'It intentionally excludes knowledge-base note contents and raw API keys.',
    'KB names, filesystem paths, model names, and log metadata can still be sensitive.',
    '',
    'Included files:',
    '- `manifest.json` - bundle schema, file list, and redaction counts.',
    '- `doctor.json` - aggregate `kb doctor` health report.',
    '- `stats.json` - captured `kb stats --format=json` result or error metadata.',
    '- `logs-recent.json` - recent canonical log summaries when a log file is configured.',
    '- `runtime.json` - Node/package/platform and redacted relevant environment settings.',
    ...(includedCommand
      ? ['- `command.json` - optional support command exit metadata and redacted stderr tail.']
      : []),
    '',
  ].join('\n');
}

function formatBundleTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
