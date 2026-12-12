// `kb doctor` argv parsing and help text.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.



export const DOCTOR_HELP = `kb doctor — aggregate model / index / backend health report

Usage:
  kb doctor [--format=md|json] [--reindex-trigger] [--endpoints] [--locks] [--kb-symlinks] [--llm] [--integrity|--slow]
  kb doctor --bug-report[=<dir>] [--include-command -- <cmd> [args...]]

Composes existing read-only checks (env vars, registered models, active
model, FAISS index presence + mtime, knowledge-base count, and embedding
backend readiness) into a single status report. Does NOT load the FAISS
store, embed KB documents, or start managed LLM services.

GPU / keep-alive: the embedding backend check may perform a tiny
model-specific smoke embedding (e.g. nomic-embed-text, ~323 MiB) that
briefly touches the GPU but unloads on its own keep-alive. The local LLM
chat-completion readiness probe for \`kb ask\` is NOT run by default: it
issues a chat completion that loads a full chat model onto the GPU and, on
Ollama, inherits OLLAMA_KEEP_ALIVE so the model can stay resident for the
keep-alive window (Ollama's OpenAI \`/v1/chat/completions\` endpoint ignores
per-request keep_alive/num_ctx, so there is no cheap in-probe unload).
Skipping it by default keeps a periodic \`kb doctor --format=json\` liveness
probe from pinning a chat model; pass --llm (or use --endpoints) to run it.

Report status is one of \`ok\`, \`warn\`, or \`error\`. The exit code is non-zero
when any required check fails, so \`kb doctor && kb search ...\` is a safe
gate from a script.

Options:
  --format=md|json      Output format (default: md). \`json\` emits the same
                        underlying report shape for agent shells.
  --reindex-trigger     Include focused reindex-trigger diagnostics
                        (also included in the aggregate report).
  --endpoints           Check only configured local bind/connect endpoint
                        readiness (MCP bind target, KB_DAEMON_URL,
                        Ollama embedding endpoint, KB_LLM_ENDPOINT/profile, and
                        the enabled relevance-gate KB_GATE_LLM_ENDPOINT). The
                        LLM endpoint checks issue a chat completion and load a
                        chat model on the GPU (subject to OLLAMA_KEEP_ALIVE).
  --llm                 Also run the local LLM chat-completion readiness probe
                        (kb ask endpoint) in the aggregate report. Off by
                        default because it loads a chat model on the GPU and,
                        on Ollama, inherits OLLAMA_KEEP_ALIVE, so a periodic
                        liveness probe would keep the model resident.
  --locks               Check only FAISS/model write-lock paths, including
                        owner metadata when available and stale-lock guidance.
  --kb-symlinks         Inventory symlinks under KB roots without following
                        symlink directories; classifies inside-root, escaping,
                        broken, and loop/error targets.
  --bug-report[=<dir>]  Write a timestamped redacted support bundle under
                        <dir> (default: current directory). Includes doctor,
                        stats, recent canonical logs, runtime metadata, and
                        a README. Does not include note contents or raw keys.
  --include-command -- <cmd> [args...]
                        With --bug-report, run a support command and record
                        exit code plus redacted stderr tail.
  --integrity           Include slow \`kb verify --integrity\` checks.
  --slow                Alias for --integrity.
  --help, -h            Show this help.

Examples:
  kb doctor
  kb doctor --format=json
  kb doctor && kb search "rollback"
  kb doctor --kb-symlinks
`;

export interface DoctorArgs {
  format: 'md' | 'json';
  reindexTrigger: boolean;
  endpoints: boolean;
  locks: boolean;
  kbSymlinks: boolean;
  /**
   * Issue #966 — opt in to the local LLM chat-completion readiness probe in
   * the aggregate report. Off by default so a periodic `kb doctor` liveness
   * probe never loads (and, under OLLAMA_KEEP_ALIVE, pins) a chat model.
   */
  llm: boolean;
  integrity: boolean;
  bugReport: {
    outputParentDir?: string;
    includeCommand: boolean;
    command?: string[];
  } | null;
}

export function parseDoctorArgs(rest: string[]): DoctorArgs {
  const out: DoctorArgs = {
    format: 'md',
    reindexTrigger: false,
    endpoints: false,
    locks: false,
    kbSymlinks: false,
    llm: false,
    integrity: false,
    bugReport: null,
  };
  let sawBugReport = false;
  for (let i = 0; i < rest.length; i++) {
    const raw = rest[i];
    if (raw === '--') {
      if (out.bugReport?.includeCommand !== true) {
        throw new Error('unexpected "--"; use --include-command before command arguments');
      }
      const command = rest.slice(i + 1);
      if (command.length === 0) throw new Error('missing command after "--"');
      out.bugReport.command = command;
      break;
    }
    if (raw.startsWith('--format=')) {
      const value = raw.slice('--format='.length);
      if (value !== 'md' && value !== 'json') {
        throw new Error(`invalid --format: ${raw}`);
      }
      out.format = value;
      continue;
    }
    if (raw === '--reindex-trigger') {
      out.reindexTrigger = true;
      continue;
    }
    if (raw === '--endpoints') {
      out.endpoints = true;
      continue;
    }
    if (raw === '--locks') {
      out.locks = true;
      continue;
    }
    if (raw === '--kb-symlinks') {
      out.kbSymlinks = true;
      continue;
    }
    if (raw === '--llm') {
      out.llm = true;
      continue;
    }
    if (raw === '--bug-report' || raw.startsWith('--bug-report=')) {
      sawBugReport = true;
      const outputParentDir = raw.includes('=')
        ? raw.slice('--bug-report='.length)
        : undefined;
      if (outputParentDir === '') throw new Error('empty --bug-report value');
      out.bugReport = {
        outputParentDir,
        includeCommand: out.bugReport?.includeCommand ?? false,
        command: out.bugReport?.command,
      };
      continue;
    }
    if (raw === '--include-command') {
      out.bugReport = {
        outputParentDir: out.bugReport?.outputParentDir,
        includeCommand: true,
        command: out.bugReport?.command,
      };
      continue;
    }
    if (raw === '--integrity' || raw === '--slow') {
      out.integrity = true;
      continue;
    }
    if (raw.startsWith('--')) throw new Error(`unknown flag: ${raw}`);
    throw new Error(`unexpected argument: ${JSON.stringify(raw)}`);
  }
  if (out.bugReport?.includeCommand === true && out.bugReport.command === undefined) {
    throw new Error('--include-command requires "--" followed by a command');
  }
  if (out.bugReport?.includeCommand === true && !sawBugReport) {
    throw new Error('--include-command requires --bug-report');
  }
  if (out.bugReport !== null && out.endpoints) {
    throw new Error('--bug-report cannot be combined with --endpoints');
  }
  if (out.bugReport !== null && out.locks) {
    throw new Error('--bug-report cannot be combined with --locks');
  }
  if (out.bugReport !== null && out.kbSymlinks) {
    throw new Error('--bug-report cannot be combined with --kb-symlinks');
  }
  const focused = [
    out.endpoints ? '--endpoints' : null,
    out.locks ? '--locks' : null,
    out.kbSymlinks ? '--kb-symlinks' : null,
  ].filter((flag): flag is string => flag !== null);
  if (focused.length > 1) {
    throw new Error(`${focused.join(' and ')} cannot be combined`);
  }
  return out;
}
