// Integration test for `bin/kb` — spawned as a child process so we exercise
// the actual chmod, shebang, ESM resolution, and env-var inheritance.
//
// Slow tests (each spawn is ~150-400 ms cold-start), so we keep the matrix
// minimal: argv parsing, list, model-mismatch error path. The full search
// path against a real FAISS index is out of scope (would require a real
// embedding provider or extensive mocking that doesn't survive child-process
// boundaries).

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Jest runs from the project root; the built CLI lives at build/cli.js.
// Avoiding import.meta.url here because ts-jest's emit doesn't support it
// under the project's tsconfig module setting.
const cliPath = path.join(process.cwd(), 'build', 'cli.js');

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface HelpManifestForTest {
  commands: Array<{
    name: string;
    summary: string;
    options: Array<{ flags: string[]; value: string | null; description: string }>;
  }>;
}

function runCli(args: string[], env: Record<string, string> = {}, input?: string): RunResult {
  const result = spawnSync('node', [cliPath, ...args], {
    env: { PATH: process.env.PATH ?? '', KB_LOG_FORMAT: 'text', ...env },
    encoding: 'utf-8',
    input,
  });
  if (result.error) throw result.error;
  return {
    code: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('kb CLI — argv parsing and dispatch', () => {
  it('--help exits 0 with usage text and a clean Available commands list', () => {
    const r = runCli(['--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('kb — knowledge-base CLI');
    expect(r.stdout).toContain('Available commands:');
    // Each subcommand appears as a top-level entry in the new clean list.
    for (const sub of [
      'list',
      'ls',
      'search',
      'open',
      'cite',
      'related',
      'backup',
      'restore',
      'cache',
      'serve',
      'ask',
      'remember',
      'research',
      'capture',
      'config',
      'import-url',
      'inspect',
      'compare',
      'diff-index',
      'diagnose',
      'doctor',
      'logs',
      'stats',
      'eval',
      'eval-gate',
      'feedback',
      'explain',
      'stale-check',
      'superseded',
      'tags',
      'tag',
      'promote',
      'quarantine',
      'verify',
      'where',
      'models',
      'llm',
      'reindex',
      'completion',
    ]) {
      expect(r.stdout).toMatch(new RegExp(`\\n  ${sub.replace('-', '\\-')}\\s`));
    }
    // The hint pointing users at per-command help.
    expect(r.stdout).toContain('kb <command> --help');
  });

  // Per-subcommand `--help` interception (regression: every subcommand used
  // to fail with "unknown flag: --help" or write a one-line usage to stderr
  // and exit 2). The central interceptor in cli.ts now answers --help / -h
  // for every registered subcommand on stdout with exit 0.
  describe.each([
    ['list', 'kb list'],
    ['ls', 'kb ls'],
    ['search', 'kb search'],
    ['open', 'kb open'],
    ['cite', 'kb cite'],
    ['related', 'kb related'],
    ['backup', 'kb backup'],
    ['restore', 'kb restore'],
    ['cache', 'kb cache'],
    ['serve', 'kb serve'],
    ['ask', 'kb ask'],
    ['remember', 'kb remember'],
    ['research', 'kb research'],
    ['capture', 'kb capture'],
    ['import-url', 'kb import-url'],
    ['compare', 'kb compare'],
    ['diff-index', 'kb diff-index'],
    ['diagnose', 'kb diagnose'],
    ['doctor', 'kb doctor'],
    ['logs', 'kb logs'],
    ['stats', 'kb stats'],
    ['eval', 'kb eval'],
    ['eval-gate', 'kb eval-gate'],
    ['feedback', 'kb feedback'],
    ['explain', 'kb explain'],
    ['stale-check', 'kb stale-check'],
    ['superseded', 'kb superseded'],
    ['tag', 'kb tag'],
    ['promote', 'kb promote'],
    ['quarantine', 'kb quarantine'],
    ['verify', 'kb verify'],
    ['where', 'kb where'],
    ['models', 'kb models'],
    ['llm', 'kb llm'],
    ['reindex', 'kb reindex'],
    ['completion', 'kb completion'],
  ])('kb %s --help', (sub, marker) => {
    it('exits 0 with detailed help on stdout', () => {
      const long = runCli([sub, '--help']);
      expect(long.code).toBe(0);
      expect(long.stderr).toBe('');
      expect(long.stdout).toContain(marker);
      expect(long.stdout).toContain('Usage:');

      const short = runCli([sub, '-h']);
      expect(short.code).toBe(0);
      expect(short.stdout).toBe(long.stdout);
    });
  });

  it('kb help (no args) prints the top-level help', () => {
    const r = runCli(['help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('kb — knowledge-base CLI');
    expect(r.stdout).toContain('Available commands:');
  });

  it('dispatches kb related through the built CLI', () => {
    const r = runCli(['related', 'alpha/docs/deploy.md']);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('kb related: expected a chunk id or kb:// URI');
  });

  it('kb help --format=json emits a stable command manifest (#383)', () => {
    const r = runCli(['help', '--format=json']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const manifest = JSON.parse(r.stdout) as {
      schema_version: string;
      command: string;
      usage: string[];
      commands: Array<{
        name: string;
        summary: string;
        usage: string[];
        options: Array<{ flags: string[]; value: string | null; description: string }>;
        stability: string;
      }>;
      environment: Array<{ name: string; description: string }>;
      exit_codes: Array<{ code: number; description: string }>;
      stability: string;
    };

    expect(manifest.schema_version).toBe('kb.help.v1');
    expect(manifest.command).toBe('kb');
    expect(manifest.usage).toContain('kb <command> [options]');
    expect(manifest.stability).toBe('stable');
    expect(manifest.environment).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'KNOWLEDGE_BASES_ROOT_DIR' }),
      expect.objectContaining({ name: 'KB_LLM_ENDPOINT' }),
      expect.objectContaining({ name: 'LOG_FILE' }),
      expect.objectContaining({ name: 'KB_LOG_FORMAT' }),
      expect.objectContaining({
        name: 'OLLAMA_*',
        description: expect.stringContaining('Provider-specific config'),
      }),
      expect.objectContaining({
        name: 'OPENAI_*',
        description: expect.stringContaining('Provider-specific config'),
      }),
      expect.objectContaining({
        name: 'HUGGINGFACE_*',
        description: expect.stringContaining('Provider-specific config'),
      }),
    ]));
    expect(manifest.environment.find((entry) => entry.name === 'KB_LLM_ENDPOINT')?.description)
      .toBe('OpenAI-compatible endpoint used by `kb ask`.');
    expect(manifest.exit_codes).toEqual(expect.arrayContaining([
      { code: 0, description: 'success (results found or empty)' },
      { code: 2, description: 'argv / env / model-resolution error' },
    ]));
    const names = manifest.commands.map((command) => command.name);
    expect(names).toEqual([
      'init',
      'list',
      'ls',
      'search',
      'open',
      'cite',
      'related',
      'backup',
      'restore',
      'cache',
      'serve',
      'ask',
      'remember',
      'research',
      'capture',
      'config',
      'import-url',
      'inspect',
      'compare',
      'diff-index',
      'diagnose',
      'doctor',
      'logs',
      'stats',
      'eval',
      'eval-gate',
      'feedback',
      'explain',
      'stale-check',
      'superseded',
      'tags',
      'tag',
      'promote',
      'quarantine',
      'verify',
      'where',
      'models',
      'llm',
      'reindex',
      'completion',
    ]);
    for (const command of manifest.commands) {
      for (const option of command.options) {
        for (const flag of option.flags) {
          expect(`${command.name}:${flag}`).toMatch(/^[a-z0-9-]+:--?$|^[a-z0-9-]+:--?[A-Za-z0-9][A-Za-z0-9-]*$/);
        }
      }
    }
    const search = manifest.commands.find((command) => command.name === 'search');
    expect(search).toMatchObject({
      summary: 'Semantic search across one or all knowledge bases.',
      stability: 'stable',
    });
    expect(search?.usage).toContain('kb search <query> [options]');
    expect(search?.options).toEqual(expect.arrayContaining([
      expect.objectContaining({
        flags: ['--format'],
        value: 'md|json|vimgrep|compact',
      }),
      expect.objectContaining({
        flags: ['--help', '-h'],
        value: null,
      }),
    ]));
    const llm = manifest.commands.find((command) => command.name === 'llm');
    expect(llm?.options).toEqual(expect.arrayContaining([
      expect.objectContaining({
        flags: ['--profile'],
        value: '<name>',
      }),
      expect.objectContaining({
        flags: ['--runner-arg'],
        value: '<arg>',
      }),
      expect.objectContaining({
        flags: ['--all'],
        value: null,
      }),
    ]));
    const completion = manifest.commands.find((command) => command.name === 'completion');
    expect(completion).toMatchObject({
      summary: 'Generate shell completions for bash, zsh, fish, or powershell.',
      usage: ['kb completion bash', 'kb completion zsh', 'kb completion fish', 'kb completion powershell'],
    });
  });

  it('kb completion bash is generated from the command and option manifest (#389)', () => {
    const r = runCli(['completion', 'bash']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('complete -F _kb kb');
    expect(r.stdout).toContain('help');
    expect(r.stdout).toContain('list');
    expect(r.stdout).toContain('search');
    expect(r.stdout).toContain('cite');
    expect(r.stdout).toContain('reindex');
    expect(r.stdout).toContain('completion');
    expect(r.stdout).toContain('bash');
    expect(r.stdout).toContain('zsh');
    expect(r.stdout).toContain('fish');
    expect(r.stdout).toContain('recent show');
    expect(r.stdout).toContain('set-active');
    expect(r.stdout).toContain('--mode=hybrid');
    expect(r.stdout).toContain('--format=json');
    expect(r.stdout).toContain('--threshold=auto');
  });

  it('kb completion bash completes enum values after Bash splits on equals (#389)', () => {
    const script = runCli(['completion', 'bash']).stdout;
    const result = spawnSync('bash', ['-c', [
      'eval "$KB_COMPLETION_SCRIPT"',
      'COMP_WORDS=(kb search --mode hy)',
      'COMP_CWORD=3',
      "COMP_LINE='kb search --mode=hy'",
      'COMP_POINT=${#COMP_LINE}',
      '_kb',
      'printf "%s\\n" "${COMPREPLY[@]}"',
    ].join('\n')], {
      env: { PATH: process.env.PATH ?? '', KB_COMPLETION_SCRIPT: script },
      encoding: 'utf-8',
    });
    if (result.error) throw result.error;

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim().split('\n')).toContain('hybrid');
  });

  it('kb completion zsh and fish include command-local flags and enum values (#389)', () => {
    const zsh = runCli(['completion', 'zsh']);
    expect(zsh.code).toBe(0);
    expect(zsh.stderr).toBe('');
    expect(zsh.stdout).toContain('#compdef kb');
    expect(zsh.stdout).toContain('search:Semantic search across one or all knowledge bases.');
    expect(zsh.stdout).toContain("_values 'shell' bash zsh fish powershell");
    expect(zsh.stdout).toContain('recent');
    expect(zsh.stdout).toContain('--mode=hybrid');
    expect(zsh.stdout).toContain('--threshold=auto');

    const fish = runCli(['completion', 'fish']);
    expect(fish.code).toBe(0);
    expect(fish.stderr).toBe('');
    expect(fish.stdout).toContain('complete -c kb -f');
    expect(fish.stdout).toContain("-a 'search'");
    expect(fish.stdout).toContain("__fish_seen_subcommand_from completion' -a 'bash zsh fish powershell'");
    expect(fish.stdout).toContain("__fish_seen_subcommand_from logs' -a 'recent show'");
    expect(fish.stdout).toContain("-l 'mode' -a 'dense lexical hybrid auto'");
    expect(fish.stdout).toContain("-l 'format' -a 'md json vimgrep compact'");
    expect(fish.stdout).toContain("-l 'threshold' -a 'auto'");
    expect(fish.stdout).toContain("-l 'review-status' -a 'approved needs-review'");
  });

  it('kb completion covers every manifest command, flag, and enum value (#389)', () => {
    const manifest = JSON.parse(runCli(['help', '--format=json']).stdout) as HelpManifestForTest;
    const bash = runCli(['completion', 'bash']);
    const zsh = runCli(['completion', 'zsh']);
    const fish = runCli(['completion', 'fish']);

    expect(bash.code).toBe(0);
    expect(zsh.code).toBe(0);
    expect(fish.code).toBe(0);

    for (const command of manifest.commands) {
      expect(bash.stdout).toContain(`${command.name})`);
      expect(zsh.stdout).toContain(`${command.name}:`);
      expect(zsh.stdout).toContain(`${command.name})`);
      expect(fish.stdout).toContain(`-a '${command.name}'`);

      for (const option of command.options) {
        for (const flag of option.flags) {
          if (flag === '--') continue;
          expect(bash.stdout).toContain(flag);
          expect(zsh.stdout).toContain(flag);
          if (flag.startsWith('--')) {
            expect(fish.stdout).toContain(`-l '${flag.slice(2)}'`);
          } else if (/^-[A-Za-z0-9]$/.test(flag)) {
            expect(fish.stdout).toContain(`-s '${flag.slice(1)}'`);
          }
        }
      }
    }
  });

  it('kb completion rejects unsupported shells without printing a script (#389)', () => {
    const r = runCli(['completion', 'tcsh']);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain("unsupported shell 'tcsh'");
  });

  it('kb completion powershell emits a Register-ArgumentCompleter script (#1025)', () => {
    const r = runCli(['completion', 'powershell']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('Register-ArgumentCompleter -Native -CommandName kb');
    expect(r.stdout).toContain("'completion'");
    expect(r.stdout).toContain('System.Management.Automation.CompletionResult');
  });

  it('kb help <command> mirrors `kb <command> --help`', () => {
    const a = runCli(['help', 'search']);
    const b = runCli(['search', '--help']);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(a.stdout).toBe(b.stdout);
  });

  it('feedback add/list/promote records ledger rows and writes eval fixtures', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-feedback-cli-'));
    const kbRoot = path.join(tempDir, 'kbs');
    const fixturePath = path.join(tempDir, 'fixtures', 'feedback.yml');
    await fsp.mkdir(path.join(kbRoot, 'ops'), { recursive: true });
    const env = { KNOWLEDGE_BASES_ROOT_DIR: kbRoot };

    const add = runCli([
      'feedback',
      'add',
      '--kb=ops',
      '--query=rollback',
      '--source=runbooks/deploy.md',
      '--relevance=2',
      '--group=procedure',
      '--format=json',
    ], env);

    expect(add.code).toBe(0);
    const ledger = await fsp.readFile(
      path.join(kbRoot, 'ops', '.index', 'relevance-feedback.jsonl'),
      'utf-8',
    );
    expect(JSON.parse(ledger.trim())).toMatchObject({
      kb: 'ops',
      query: 'rollback',
      source: 'runbooks/deploy.md',
      relevance: 2,
      groups: ['procedure'],
    });

    const list = runCli(['feedback', 'list', '--kb=ops', '--query=rollback', '--format=json'], env);
    expect(list.code).toBe(0);
    const listPayload = JSON.parse(list.stdout) as { entries: Array<{ source: string }> };
    expect(listPayload.entries).toEqual([
      expect.objectContaining({ source: 'runbooks/deploy.md' }),
    ]);

    const promote = runCli([
      'feedback',
      'promote',
      '--kb=ops',
      '--query=rollback',
      `--fixture=${fixturePath}`,
      '--yes',
      '--format=json',
    ], env);
    expect(promote.code).toBe(0);
    const fixtureText = await fsp.readFile(fixturePath, 'utf-8');
    expect(fixtureText).toContain('query: rollback');
    expect(fixtureText).toContain('source: runbooks/deploy.md');
    expect(fixtureText).toContain('groups:');
  });

  it('kb help <command> --format=json emits only the selected command manifest (#383)', () => {
    const r = runCli(['help', 'search', '--format=json']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const payload = JSON.parse(r.stdout) as {
      schema_version: string;
      command: {
        name: string;
        summary: string;
        usage: string[];
        options: Array<{ flags: string[]; value: string | null; description: string }>;
        stability: string;
      };
    };

    expect(payload.schema_version).toBe('kb.help.v1');
    expect(payload.command.name).toBe('search');
    expect(payload.command.usage).toContain('kb search <query> [options]');
    expect(payload.command.options).toEqual(expect.arrayContaining([
      expect.objectContaining({
        flags: ['--kb'],
        value: '<name>',
      }),
      expect.objectContaining({
        flags: ['--format'],
        value: 'md|json|vimgrep|compact',
      }),
    ]));
    expect(payload.command.stability).toBe('stable');
  });

  it('kb help <command> --format=json handles wrapped usage and examples safely (#383)', () => {
    const r = runCli(['help', 'promote', '--format=json']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const payload = JSON.parse(r.stdout) as {
      command: {
        usage: string[];
        options: Array<{ flags: string[]; value: string | null; description: string }>;
      };
    };

    expect(payload.command.usage).toEqual(expect.arrayContaining([
      'kb promote --kb=<name> --query=<topic> [--k=<int>] [--format=md|json]',
      'kb promote --kb=<name> --path=<rel.md>',
      '[--review-status=approved|needs-review]',
      '[--format=md|json] [--yes]',
    ]));
    const reviewStatusOptions = payload.command.options.filter((option) => (
      option.flags.includes('--review-status')
    ));
    expect(reviewStatusOptions).toHaveLength(1);
    expect(reviewStatusOptions[0]).toMatchObject({
      value: '<value>',
      description: expect.stringContaining('New review status'),
    });
    expect(payload.command.options).not.toEqual(expect.arrayContaining([
      expect.objectContaining({
        value: 'approved --last-verified-at=now --yes',
      }),
    ]));
  });

  it('kb help unknown-cmd exits 2 with a stderr error', () => {
    const r = runCli(['help', 'not-a-real-command']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'not-a-real-command'");
    expect(r.stdout).toBe('');
  });

  it('kb help unknown-cmd --format=json keeps the existing error contract (#383)', () => {
    const r = runCli(['help', 'not-a-real-command', '--format=json']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'not-a-real-command'");
    expect(r.stdout).toBe('');
  });

  it('kb help --format rejects unsupported formats and unknown flags (#383)', () => {
    const invalidFormat = runCli(['help', '--format=yaml']);
    expect(invalidFormat.code).toBe(2);
    expect(invalidFormat.stderr).toContain('invalid --format: --format=yaml');
    expect(invalidFormat.stdout).toBe('');

    const unknownFlag = runCli(['help', 'search', '--bogus']);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain('unknown flag: --bogus');
    expect(unknownFlag.stdout).toBe('');
  });

  it('--help anywhere in argv intercepts before the subcommand runs', () => {
    // Even when the user fat-fingers extra args, --help wins: no spawn,
    // no index load, no stderr noise.
    const r = runCli(['search', 'some-query', '--help']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('kb search');
    expect(r.stdout).toContain('Usage:');
  });

  it('no args exits 0 with usage text', () => {
    const r = runCli([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('kb — knowledge-base CLI');
  });

  it('--version exits 0 with package version', () => {
    const r = runCli(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  // Regression: 0.2.0 had a driver guard `argv[1].endsWith('/cli.js')` that
  // failed under the npm-install-g symlink (argv[1] is `.../bin/kb`, not
  // `.../cli.js`), causing `kb` to silently exit 0 without running anything.
  // Reproduce by invoking through a symlink.
  it('runs main() when invoked through a symlink (regression for 0.2.0 npm-i-g bug)', async () => {
    const linkPath = path.join(os.tmpdir(), `kb-symlink-${process.pid}-${Date.now()}`);
    await fsp.symlink(cliPath, linkPath);
    try {
      const r = spawnSync('node', [linkPath, '--version'], {
        env: { PATH: process.env.PATH ?? '' },
        encoding: 'utf-8',
      });
      expect(r.status).toBe(0);
      expect((r.stdout ?? '').trim()).toMatch(/^\d+\.\d+\.\d+/);
    } finally {
      await fsp.unlink(linkPath).catch(() => {});
    }
  });

  it('unknown subcommand exits 2 with help', () => {
    const r = runCli(['notacommand']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown subcommand 'notacommand'");
    expect(r.stderr).not.toContain('Did you mean');
  });

  it('unknown subcommand suggests the nearest registered command', () => {
    const r = runCli(['serach']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown subcommand 'serach'");
    expect(r.stderr).toContain('Did you mean kb search?');
    expect(r.stderr).toContain('Available commands:');
  });

  it('kb help unknown command suggests the nearest registered command', () => {
    const r = runCli(['help', 'docter']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'docter'");
    expect(r.stderr).toContain('Did you mean kb help doctor?');
    expect(r.stdout).toBe('');
  });

  it('unknown long flags suggest the nearest flag for that subcommand', () => {
    const r = runCli(['search', 'rollback', '--formt=json']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('kb search: unknown flag: --formt=json');
    expect(r.stderr).toContain('Did you mean --format?');
    expect(r.stdout).toBe('');
  });

  it('search without query (and no --stdin) exits 2', () => {
    const r = runCli(['search']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('missing <query>');
  });

  it('emits a canonical event for a kb subcommand invocation (#216)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-canonical-'));
    const logFile = path.join(tempDir, 'canonical.log');

    try {
      const r = runCli(['search'], {
        KB_LOG_FORMAT: 'canonical',
        LOG_FILE: logFile,
      });

      expect(r.code).toBe(2);
      expect(r.stderr).toContain('missing <query>');
      const lines = (await fsp.readFile(logFile, 'utf-8')).trim().split('\n');
      expect(lines).toHaveLength(1);
      const event = JSON.parse(lines[0]);
      expect(event).toMatchObject({
        schema_version: 'kb-canonical.v1',
        process: 'cli',
        cmd: 'kb search',
        error: {
          code: 'EXIT_2',
          category: 'input',
        },
      });
      expect(typeof event.request_id).toBe('string');
      expect(typeof event.took_ms).toBe('number');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('emits query-cache telemetry on the top-level kb search canonical event', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-search-cache-log-'));
    const logFile = path.join(tempDir, 'canonical.log');
    const kbRoot = path.join(tempDir, 'kb');
    const faissDir = path.join(tempDir, '.faiss');
    const modelId = 'fake__bag-256d';

    try {
      await fsp.mkdir(path.join(kbRoot, 'ops'), { recursive: true });
      await fsp.writeFile(path.join(kbRoot, 'ops', 'cache.md'), 'alpha cache telemetry runbook\n');
      await fsp.mkdir(path.join(faissDir, 'models', modelId), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', modelId, 'model_name.txt'), 'bag-256d');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), modelId);

      const r = runCli([
        'search',
        'alpha cache',
        '--refresh',
        '--format=json',
        '--timing',
        '--no-freshness',
      ], {
        KNOWLEDGE_BASES_ROOT_DIR: kbRoot,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'fake',
        KB_FAKE_DIM: '32',
        KB_LOG_FORMAT: 'canonical',
        LOG_FILE: logFile,
      });

      expect(r.code).toBe(0);
      const payload = JSON.parse(r.stdout);
      expect(payload.query_cache).toMatchObject({
        enabled: true,
        outcome: 'miss',
        model_id: modelId,
      });
      const events = (await fsp.readFile(logFile, 'utf-8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const searchEvent = events.find((event) => event.cmd === 'kb search');
      expect(searchEvent).toMatchObject({
        process: 'cli',
        cmd: 'kb search',
        cache: 'miss',
        query_cache: {
          enabled: true,
          outcome: 'miss',
          model_id: modelId,
        },
      });
      expect(JSON.stringify(searchEvent)).not.toContain('alpha cache');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  describe('kb search surfaces the canonical request_id (#1197)', () => {
    async function withSearchFixture<T>(
      fn: (ctx: { env: Record<string, string>; logFile: string }) => Promise<T>,
      logFormat: 'canonical' | 'text' = 'canonical',
    ): Promise<T> {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-request-id-'));
      const logFile = path.join(tempDir, 'canonical.log');
      const kbRoot = path.join(tempDir, 'kb');
      const faissDir = path.join(tempDir, '.faiss');
      const modelId = 'fake__bag-256d';
      try {
        await fsp.mkdir(path.join(kbRoot, 'ops'), { recursive: true });
        await fsp.writeFile(path.join(kbRoot, 'ops', 'a.md'), 'alpha request id runbook\n');
        await fsp.mkdir(path.join(faissDir, 'models', modelId), { recursive: true });
        await fsp.writeFile(path.join(faissDir, 'models', modelId, 'model_name.txt'), 'bag-256d');
        await fsp.writeFile(path.join(faissDir, 'active.txt'), modelId);
        return await fn({
          env: {
            KNOWLEDGE_BASES_ROOT_DIR: kbRoot,
            FAISS_INDEX_PATH: faissDir,
            EMBEDDING_PROVIDER: 'fake',
            KB_FAKE_DIM: '32',
            KB_LOG_FORMAT: logFormat,
            LOG_FILE: logFile,
          },
          logFile,
        });
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }

    async function readSearchEvent(logFile: string): Promise<{ request_id: string }> {
      const events = (await fsp.readFile(logFile, 'utf-8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const matches = events.filter((event) => event.cmd === 'kb search');
      expect(matches).toHaveLength(1);
      return matches[0];
    }

    it('puts the log line request_id in the JSON failure envelope', async () => {
      await withSearchFixture(async ({ env, logFile }) => {
        const r = runCli(['search', 'alpha', '--kb=nope', '--format=json'], env);
        expect(r.code).toBe(2);
        const payload = JSON.parse(r.stdout);
        expect(payload.error.code).toBe('KB_NOT_FOUND');
        const event = await readSearchEvent(logFile);
        expect(payload.request_id).toBe(event.request_id);
      });
    });

    it('prints the request_id on stderr for a non-JSON failure', async () => {
      await withSearchFixture(async ({ env, logFile }) => {
        const r = runCli(['search', 'alpha', '--kb=nope'], env);
        expect(r.code).toBe(2);
        const event = await readSearchEvent(logFile);
        expect(r.stderr).toContain(`  request_id: ${event.request_id}\n`);
      });
    });

    it('includes the same request_id in --timing --format=json on success', async () => {
      await withSearchFixture(async ({ env, logFile }) => {
        const r = runCli(
          ['search', 'alpha', '--refresh', '--format=json', '--timing', '--no-freshness'],
          env,
        );
        expect(r.code).toBe(0);
        const payload = JSON.parse(r.stdout);
        const event = await readSearchEvent(logFile);
        expect(payload.request_id).toBe(event.request_id);
      });
    });

    it('omits request_id on success without --timing', async () => {
      await withSearchFixture(async ({ env }) => {
        const r = runCli(['search', 'alpha', '--refresh', '--format=json', '--no-freshness'], env);
        expect(r.code).toBe(0);
        expect(JSON.parse(r.stdout)).not.toHaveProperty('request_id');
      });
    });

    it('leaves output unchanged when canonical logging is disabled', async () => {
      await withSearchFixture(async ({ env }) => {
        const failure = runCli(['search', 'alpha', '--kb=nope', '--format=json'], env);
        expect(failure.code).toBe(2);
        expect(JSON.parse(failure.stdout)).not.toHaveProperty('request_id');
        const human = runCli(['search', 'alpha', '--kb=nope'], env);
        expect(human.stderr).not.toContain('request_id');
        const timed = runCli(
          ['search', 'alpha', '--refresh', '--format=json', '--timing', '--no-freshness'],
          env,
        );
        expect(JSON.parse(timed.stdout)).not.toHaveProperty('request_id');
      }, 'text');
    });
  });

  it('dispatches kb logs through the built CLI with default deps (#387)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-logs-'));
    const logFile = path.join(tempDir, 'canonical.log');

    try {
      await fsp.writeFile(logFile, [
        JSON.stringify({
          schema_version: 'kb-canonical.v1',
          ts: '2026-05-18T20:00:00.000Z',
          request_id: 'req-cli-1',
          process: 'cli',
          cmd: 'kb search',
          query_sha256: 'old',
          took_ms: 10,
        }),
        JSON.stringify({
          schema_version: 'kb-canonical.v1',
          ts: '2026-05-18T20:01:00.000Z',
          request_id: 'req-cli-2',
          process: 'cli',
          cmd: 'kb search',
          query_sha256: 'new',
          result_count: 2,
          took_ms: 20,
        }),
      ].join('\n'));

      const recent = runCli(['logs', 'recent', '--limit=1', '--format=json', `--file=${logFile}`]);
      expect(recent.code).toBe(0);
      expect(recent.stderr).toBe('');
      const payload = JSON.parse(recent.stdout) as {
        schema_version: string;
        result_count: number;
        events: Array<{ request_id: string; query_sha256: string }>;
      };
      expect(payload.schema_version).toBe('kb.logs.v1');
      expect(payload.result_count).toBe(1);
      expect(payload.events).toEqual([
        expect.objectContaining({ request_id: 'req-cli-2', query_sha256: 'new' }),
      ]);

      const shown = runCli([
        'logs',
        'show',
        '--query-sha=old',
        '--format=json',
        `--file=${logFile}`,
      ]);
      expect(shown.code).toBe(0);
      expect(JSON.parse(shown.stdout).events).toEqual([
        expect.objectContaining({ request_id: 'req-cli-1', query_sha256: 'old' }),
      ]);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('search with bogus flag exits 2', () => {
    const r = runCli(['search', 'q', '--zzz=1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown flag');
    expect(r.stderr).not.toContain('Did you mean');
  });

  it('search accepts dash-prefixed queries as positional input', () => {
    const r = runCli(['search', '-x', '--format=json']);
    expect(r.stderr).not.toContain('unknown flag: -x');
  });

  it('search with invalid --threshold exits 2', () => {
    const r = runCli(['search', 'q', '--threshold=notanumber']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('invalid --threshold');
  });

  it('search with --daemon is accepted and falls back to direct mode when no daemon is listening', () => {
    const r = runCli(['search', 'q', '--daemon']);
    expect(r.stderr).not.toContain('unknown flag');
  });

  it('search --daemon prints a stderr fallback notice when the daemon is unreachable', () => {
    const r = runCli(['search', 'q', '--daemon'], { KB_DAEMON_URL: 'http://127.0.0.1:17798' });
    expect(r.stderr).toContain('daemon unavailable at http://127.0.0.1:17798/');
    expect(r.stderr).toMatch(/fell back after \d+ms/);
  });

  it('search ignores --daemon appearing after -- (#1611)', () => {
    const r = runCli(['search', '--', '--daemon'], { KB_DAEMON_URL: 'http://127.0.0.1:17798' });
    expect(r.stderr).not.toContain('daemon unavailable');
  });

  it('serve status exits 3 with a notice when no daemon is reachable', () => {
    const r = runCli(['serve', 'status'], { KB_DAEMON_URL: 'http://127.0.0.1:17798' });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('no daemon reachable at http://127.0.0.1:17798/');
  });

  it('search with --threshold=auto is accepted by the parser', () => {
    // Parser must accept the literal "auto"; the call still fails downstream
    // (no model registered in this test env) but never with an "invalid
    // --threshold" parse error.
    const r = runCli(['search', 'q', '--threshold=auto']);
    expect(r.stderr).not.toContain('invalid --threshold');
  });

  it('search with --group-by-source is accepted by the parser', () => {
    const r = runCli(['search', 'q', '--group-by-source']);
    expect(r.stderr).not.toContain('unknown flag');
  });

  it('explain without query exits 2', () => {
    const r = runCli(['explain']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('missing <query>');
  });

  it('explain with bogus flag exits 2', () => {
    const r = runCli(['explain', 'q', '--zzz=1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown flag');
  });

  it('explain with --include-content but no --repro-bundle exits 2', () => {
    const r = runCli(['explain', 'q', '--include-content']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--include-content requires --repro-bundle');
  });

  it('research without action dispatches to the research handler and exits 2', () => {
    const r = runCli(['research']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("kb research: expected subcommand 'plan' or 'collect'");
  });
});

describe('kb remember', () => {
  it('creates a new markdown note from stdin with a slugified title', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-create-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });

      const r = runCli(
        ['remember', '--kb=project', '--title=Daily Meeting Notes', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '# Daily Meeting Notes\n\nDecision log.\n',
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"action": "create"');
      expect(r.stdout).toContain('"path": "daily-meeting-notes.md"');
      await expect(fsp.readFile(path.join(rootDir, 'project', 'daily-meeting-notes.md'), 'utf-8'))
        .resolves.toBe('# Daily Meeting Notes\n\nDecision log.\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an existing slug on create', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-overwrite-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });
      const notePath = path.join(rootDir, 'project', 'daily-meeting-notes.md');
      await fsp.writeFile(notePath, 'original', 'utf-8');

      const r = runCli(
        ['remember', '--kb=project', '--title=Daily Meeting Notes', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'replacement',
      );

      expect(r.code).toBe(1);
      expect(r.stderr).toContain('refusing to overwrite');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('original');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('appends stdin to an existing KB-relative note', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-append-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'notes', 'status.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(notePath, '# Status\n\nExisting.\n', 'utf-8');

      const r = runCli(
        ['remember', '--kb=project', '--append=notes/status.md', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '\nAppended.\n',
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"action": "append"');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('# Status\n\nExisting.\n\nAppended.\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('suggests likely targets without reading stdin or writing note files', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-suggest-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'project');
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'research-plan.md'), '# Research Plan\n\nExisting note.\n', 'utf-8');

      const r = runCli(
        ['remember', '--suggest', '--kb=project', '--title=Research Plan'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Likely existing targets');
      expect(r.stdout).toContain('research-plan.md');
      await expect(fsp.access(path.join(kbDir, 'research-plan.md.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('caches suggest headings under the KB index directory', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-suggest-cache-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'project');
      const notePath = path.join(kbDir, 'planning.md');
      const cachePath = path.join(kbDir, '.index', 'remember-suggest-heading-cache.json');
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.writeFile(notePath, '# Research Plan\n\nExisting note.\n', 'utf-8');

      const r = runCli(
        ['remember', '--suggest', '--kb=project', '--title=Research Plan'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('planning.md');
      const cache = JSON.parse(await fsp.readFile(cachePath, 'utf-8'));
      expect(cache.schema_version).toBe('remember-suggest-heading-cache.v1');
      expect(cache.entries['planning.md'].firstHeading).toBe('Research Plan');
      expect(cache.entries['planning.md'].pathTokens).toEqual(['planning']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('uses a valid warm suggest heading cache without rereading note headings', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-suggest-warm-cache-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'project');
      const notePath = path.join(kbDir, 'planning.md');
      const cachePath = path.join(kbDir, '.index', 'remember-suggest-heading-cache.json');
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      await fsp.writeFile(notePath, '# Unrelated\n\nExisting note.\n', 'utf-8');
      const stat = await fsp.stat(notePath);
      await fsp.writeFile(cachePath, JSON.stringify({
        schema_version: 'remember-suggest-heading-cache.v1',
        entries: {
          'planning.md': {
            relativePath: 'planning.md',
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            firstHeading: 'Research Plan',
            pathTokens: ['planning'],
          },
        },
      }, null, 2), 'utf-8');

      const r = runCli(
        ['remember', '--suggest', '--kb=project', '--title=Research Plan'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('planning.md (heading: Research Plan)');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('warns and rebuilds when the suggest heading cache is corrupt', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-suggest-corrupt-cache-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'project');
      const cachePath = path.join(kbDir, '.index', 'remember-suggest-heading-cache.json');
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'research-plan.md'), '# Research Plan\n\nExisting note.\n', 'utf-8');
      await fsp.writeFile(cachePath, '{not json', 'utf-8');

      const r = runCli(
        ['remember', '--suggest', '--kb=project', '--title=Research Plan'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stderr).toContain('ignoring invalid suggest heading cache');
      expect(r.stdout).toContain('research-plan.md');
      const cache = JSON.parse(await fsp.readFile(cachePath, 'utf-8'));
      expect(cache.entries['research-plan.md'].firstHeading).toBe('Research Plan');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects traversal and absolute append paths before writing', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-path-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'safe.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(notePath, 'safe', 'utf-8');

      const traversal = runCli(
        ['remember', '--kb=project', '--append=../outside.md', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'bad',
      );
      expect(traversal.code).toBe(1);
      expect(traversal.stderr).toContain('escapes KB root');

      const absolute = runCli(
        ['remember', '--kb=project', `--append=${path.join(tempDir, 'outside.md')}`, '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'bad',
      );
      expect(absolute.code).toBe(1);
      expect(absolute.stderr).toContain('escapes KB root');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('safe');
      await expect(fsp.access(path.join(tempDir, 'outside.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('plain --append preserves file permissions while appending', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-append-mode-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'private.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(notePath, '# Private\n', 'utf-8');
      await fsp.chmod(notePath, 0o600);

      const r = runCli(
        ['remember', '--kb=project', '--append=private.md', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '\nAppended.\n',
      );

      expect(r.code).toBe(0);
      expect((await fsp.stat(notePath)).mode & 0o777).toBe(0o600);
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('# Private\n\nAppended.\n');
    } finally {
      await fsp.chmod(path.join(tempDir, 'kbs', 'project', 'private.md'), 0o600).catch(() => {});
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('appends at the end of a named section, not at EOF', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'notes', 'flows.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(
        notePath,
        '# Top\n\n## OSS gate flow\n\nFirst note.\n\n### Sub\n\nSub note.\n\n## Cross-references\n\nLinks.\n',
        'utf-8',
      );

      const r = runCli(
        [
          'remember',
          '--kb=project',
          '--append=notes/flows.md',
          '--append-section=## OSS gate flow',
          '--stdin',
          '--yes',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'Newer note.\n',
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"action": "append-section"');
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toBe(
        '# Top\n\n## OSS gate flow\n\nFirst note.\n\n### Sub\n\nSub note.\n\nNewer note.\n\n## Cross-references\n\nLinks.\n',
      );
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('errors when the named heading is missing without falling back to EOF', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-missing-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'notes.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      const original = '# Top\n\nbody\n';
      await fsp.writeFile(notePath, original, 'utf-8');

      const r = runCli(
        [
          'remember',
          '--kb=project',
          '--append=notes.md',
          '--append-section=## Nope',
          '--stdin',
          '--yes',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'should not land\n',
      );

      expect(r.code).toBe(1);
      expect(r.stderr).toContain('heading not found');
      expect(r.stderr).toContain('Available headings');
      // The file must be byte-identical when the heading is missing.
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe(original);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('does not match a heading hidden inside a fenced code block', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-fence-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'fenced.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      const original = '# Real\n\n```\n## Trick\n```\n';
      await fsp.writeFile(notePath, original, 'utf-8');

      const r = runCli(
        ['remember', '--kb=project', '--append=fenced.md', '--append-section=## Trick', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'X',
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('heading not found');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe(original);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('does not accumulate blank lines on repeated --append-section writes', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-rep-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'rep.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(notePath, '## Foo\n\nbody\n\n## Bar\n\nbar\n', 'utf-8');

      for (const text of ['first', 'second', 'third']) {
        const r = runCli(
          ['remember', '--kb=project', '--append=rep.md', '--append-section=## Foo', '--stdin', '--yes'],
          { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
          text,
        );
        expect(r.code).toBe(0);
      }
      const after = await fsp.readFile(notePath, 'utf-8');
      // Single blank line separates each appended block — never two.
      expect(after).toBe(
        '## Foo\n\nbody\n\nfirst\n\nsecond\n\nthird\n\n## Bar\n\nbar\n',
      );
      expect(/\n\n\n/.test(after)).toBe(false);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects --append-section without --append', async () => {
    const r = runCli(
      ['remember', '--kb=project', '--append-section=## Foo', '--stdin', '--yes'],
      {},
      'x',
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--append-section requires --append');
  });

  it('errors on duplicate headings without --occurrence and disambiguates with it', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-dup-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'dup.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(
        notePath,
        '## Foo\n\nfirst\n\n## Foo\n\nsecond\n',
        'utf-8',
      );

      const ambiguous = runCli(
        ['remember', '--kb=project', '--append=dup.md', '--append-section=## Foo', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'X',
      );
      expect(ambiguous.code).toBe(1);
      expect(ambiguous.stderr).toContain('appears 2 times');

      const second = runCli(
        [
          'remember',
          '--kb=project',
          '--append=dup.md',
          '--append-section=## Foo',
          '--occurrence=2',
          '--stdin',
          '--yes',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'Picked.\n',
      );
      expect(second.code).toBe(0);
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toBe('## Foo\n\nfirst\n\n## Foo\n\nsecond\n\nPicked.\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses empty stdin under --append-section', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-empty-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'a.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      const original = '## Foo\n\nbody\n';
      await fsp.writeFile(notePath, original, 'utf-8');

      const r = runCli(
        ['remember', '--kb=project', '--append=a.md', '--append-section=## Foo', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '   \n',
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('empty content');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe(original);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves frontmatter byte-identical when appending into a section', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-fm-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'fm.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(
        notePath,
        '---\ntitle: Notes\ntags: [a, b]\n---\n## Foo\n\nbody\n',
        'utf-8',
      );

      const r = runCli(
        ['remember', '--kb=project', '--append=fm.md', '--append-section=## Foo', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'Added.',
      );
      expect(r.code).toBe(0);
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toBe('---\ntitle: Notes\ntags: [a, b]\n---\n## Foo\n\nbody\n\nAdded.\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves target file permissions when appending into a section', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-section-mode-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const notePath = path.join(rootDir, 'project', 'private.md');
      await fsp.mkdir(path.dirname(notePath), { recursive: true });
      await fsp.writeFile(notePath, '## Private\n\nbody\n', 'utf-8');
      await fsp.chmod(notePath, 0o600);

      const r = runCli(
        ['remember', '--kb=project', '--append=private.md', '--append-section=## Private', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'Added.',
      );

      expect(r.code).toBe(0);
      expect((await fsp.stat(notePath)).mode & 0o777).toBe(0o600);
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('## Private\n\nbody\n\nAdded.\n');
    } finally {
      await fsp.chmod(path.join(tempDir, 'kbs', 'project', 'private.md'), 0o600).catch(() => {});
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects write argv errors without touching stdin content', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-argv-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });

      const noYes = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'draft',
      );
      expect(noYes.code).toBe(2);
      expect(noYes.stderr).toContain('writes require --yes');

      const unknown = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes', '--bogus'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'draft',
      );
      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toContain('unknown flag');
      await expect(fsp.access(path.join(rootDir, 'project', 'draft.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed similarity flags before reading stdin (exit 2)', () => {
    const cases: Array<{ flag: string; pattern: RegExp }> = [
      { flag: '--similar-threshold=0', pattern: /--similar-threshold must be a positive number/ },
      { flag: '--similar-threshold=abc', pattern: /--similar-threshold must be a positive number/ },
      { flag: '--similar-k=0', pattern: /--similar-k must be a positive integer/ },
      { flag: '--similar-k=2.5', pattern: /--similar-k must be a positive integer/ },
      { flag: '--format=yaml', pattern: /--format must be md or json/ },
    ];
    for (const { flag, pattern } of cases) {
      const r = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes', flag],
        {},
        'draft',
      );
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(pattern);
    }
  });

  it('--force together with --no-check-similar is rejected (force has no guard to override)', () => {
    // The guard is on by default, so a bare --force is meaningful. Only the
    // explicit "guard off + force on" combo is incoherent — it would mask
    // an agent typo where the user thought --force enabled the guard.
    const r = runCli(
      ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes', '--no-check-similar', '--force'],
      {},
      'draft',
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--force has no effect without --check-similar');
  });

  it('--check-similar (explicit) with no model registered exits 2 with an actionable hint', async () => {
    // Strict mode: the user asked for the guard by name, so an unconfigured
    // index must surface as a hard error (NFR-004). The write must NOT
    // happen — the preflight runs before the create branch.
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-checksim-nomodel-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });

      const r = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes', '--check-similar'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'this content should never reach the filesystem',
      );

      expect(r.code).toBe(2);
      await expect(fsp.access(path.join(rootDir, 'project', 'draft.md')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('default-on guard with no model registered degrades to a warning and writes anyway', async () => {
    // Implicit guard fires by default but a fresh install has no model
    // registered. We must NOT block writes for a config issue the user
    // didn't gate on the guard — emit a one-line stderr warning and
    // proceed. NFR-004 strict path is preserved under explicit --check-similar.
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-default-degrade-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });

      const r = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'fresh install body',
      );

      expect(r.code).toBe(0);
      expect(r.stderr).toContain('similarity guard skipped');
      expect(r.stderr).toContain('--no-check-similar');
      expect(r.stdout).toContain('"action": "create"');
      await expect(fsp.readFile(path.join(rootDir, 'project', 'draft.md'), 'utf-8'))
        .resolves.toBe('fresh install body');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--no-check-similar bypasses the guard silently with no warning', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-no-check-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'project'), { recursive: true });

      const r = runCli(
        ['remember', '--kb=project', '--title=Draft', '--stdin', '--yes', '--no-check-similar'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        'silent path',
      );

      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('"action": "create"');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson writes to agent-task-lessons by default and tags the JSON summary', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-default-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      // Note: agent-task-lessons KB does NOT exist yet — --lesson must
      // auto-create it so agents don't need a separate mkdir step.
      await fsp.mkdir(rootDir, { recursive: true });

      const body =
        '## Mistake\n\nForgot to recheck PR state.\n\n' +
        '## Why it happened\n\nAssumed CI was green.\n\n' +
        '## Better next time\n\nAlways re-fetch PR state.\n';

      const r = runCli(
        ['remember', '--lesson', '--title=Recheck PR state before follow-up pushes', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"knowledge_base_name": "agent-task-lessons"');
      expect(r.stdout).toContain('"action": "create"');
      expect(r.stdout).toContain('"lesson": true');
      expect(r.stdout).toContain('"write_performed": true');
      const written = await fsp.readFile(
        path.join(rootDir, 'agent-task-lessons', 'recheck-pr-state-before-follow-up-pushes.md'),
        'utf-8',
      );
      expect(written).toBe(body);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson respects an explicit --kb override', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-kb-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(path.join(rootDir, 'team-lessons'), { recursive: true });

      const body =
        '## Mistake\n\nA.\n\n## Why it happened\n\nB.\n\n## Better next time\n\nC.\n';

      const r = runCli(
        ['remember', '--lesson', '--kb=team-lessons', '--title=Pick canary regions', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"knowledge_base_name": "team-lessons"');
      await expect(fsp.access(path.join(rootDir, 'team-lessons', 'pick-canary-regions.md'))).resolves.toBeUndefined();
      // Default lesson KB must NOT be created when the caller named another.
      await expect(fsp.access(path.join(rootDir, 'agent-task-lessons')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson with empty stdin emits a JSON skeleton and exits 2 without writing', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-empty-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      const r = runCli(
        ['remember', '--lesson', '--title=Anything', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '   \n  \n',
      );

      expect(r.code).toBe(2);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(parsed.action).toBe('lesson-validation');
      expect(parsed.write_performed).toBe(false);
      expect(parsed.empty_input).toBe(true);
      expect(parsed.missing_sections).toEqual(['Mistake', 'Why it happened', 'Better next time']);
      expect(parsed.skeleton).toContain('## Mistake');
      expect(parsed.skeleton).toContain('## Why it happened');
      expect(parsed.skeleton).toContain('## Better next time');
      // No note must land on disk.
      await expect(fsp.access(path.join(rootDir, 'agent-task-lessons', 'anything.md')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson lists missing sections when only some are present', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-partial-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      // Only "Mistake" is present; the other two are missing.
      const body = '## Mistake\n\nForgot the thing.\n\n## Notes\n\nMisc.\n';

      const r = runCli(
        ['remember', '--lesson', '--title=Partial', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(2);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(parsed.action).toBe('lesson-validation');
      expect(parsed.empty_input).toBe(false);
      expect(parsed.missing_sections).toEqual(['Why it happened', 'Better next time']);
      expect(parsed.found_sections).toEqual(['Mistake']);
      await expect(fsp.access(path.join(rootDir, 'agent-task-lessons', 'partial.md')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson validation tolerates trailing punctuation and the "Mistakes" plural', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-aliases-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      const body =
        '## Mistakes:\n\nA.\n\n' +
        '## why it happened\n\nB.\n\n' +
        '## Better next time.\n\nC.\n';

      const r = runCli(
        ['remember', '--lesson', '--title=Tolerant', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"action": "create"');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson rejects required-section headings at the wrong level (H1 / H3)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-level-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      // All three required headings exist textually but at the wrong level.
      // The skeleton, docs, and downstream tooling all agree on H2 — anything
      // else must NOT count toward the validator's required-sections set.
      const body =
        '# Mistake\n\nA.\n\n' +
        '### Why it happened\n\nB.\n\n' +
        '#### Better next time\n\nC.\n';

      const r = runCli(
        ['remember', '--lesson', '--title=Wrong-level', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(2);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(parsed.action).toBe('lesson-validation');
      expect(parsed.missing_sections).toEqual(['Mistake', 'Why it happened', 'Better next time']);
      expect(parsed.found_sections).toEqual([]);
      await expect(fsp.access(path.join(rootDir, 'agent-task-lessons', 'wrong-level.md')))
        .rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson does not match a heading hidden inside a fenced code block', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-fence-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      // The "Mistake" heading lives inside a code fence — must NOT count
      // toward the required-sections check.
      const body =
        '## Why it happened\n\nB.\n\n' +
        '## Better next time\n\nC.\n\n' +
        '```\n## Mistake\n```\n';

      const r = runCli(
        ['remember', '--lesson', '--title=Fenced', '--stdin', '--yes'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        body,
      );

      expect(r.code).toBe(2);
      const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
      expect(parsed.missing_sections).toEqual(['Mistake']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson with --format=md prints a human-readable skeleton on validation failure', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remember-lesson-md-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(rootDir, { recursive: true });

      const r = runCli(
        ['remember', '--lesson', '--title=Anything', '--stdin', '--yes', '--format=md'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
        '',
      );

      expect(r.code).toBe(2);
      expect(r.stdout).toContain('kb remember --lesson');
      expect(r.stdout).toContain('## Mistake');
      expect(r.stdout).toContain('## Why it happened');
      expect(r.stdout).toContain('## Better next time');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--lesson rejects --append (lessons are create-only)', async () => {
    const r = runCli(
      ['remember', '--lesson', '--append=foo.md', '--stdin', '--yes'],
      {},
      'body',
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--lesson is for new lesson notes');
  });
});

describe('kb capture', () => {
  async function makeKb(prefix: string): Promise<{ tempDir: string; rootDir: string; faissDir: string; notePath: string }> {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const rootDir = path.join(tempDir, 'kbs');
    const faissDir = path.join(tempDir, '.faiss');
    const notePath = path.join(rootDir, 'project', 'snapshots.md');
    await fsp.mkdir(path.dirname(notePath), { recursive: true });
    await fsp.writeFile(notePath, '# Snapshots\n', 'utf-8');
    return { tempDir, rootDir, faissDir, notePath };
  }

  it('appends a fenced block with $ command line and note header', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-basic-');
    try {
      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--note=Snapshot 1', '--', 'echo', 'hello'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"action": "capture"');
      expect(r.stdout).toContain('"truncated": false');
      expect(r.stdout).toContain('"path": "snapshots.md"');
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toBe(
        '# Snapshots\n' +
        '\n' +
        '### Snapshot 1\n' +
        '\n' +
        '$ echo hello\n' +
        '```\n' +
        'hello\n' +
        '```\n',
      );
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves target file permissions when appending captured output', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-mode-');
    try {
      await fsp.chmod(notePath, 0o600);

      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'echo', 'private'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect((await fsp.stat(notePath)).mode & 0o777).toBe(0o600);
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toContain('private\n');
    } finally {
      await fsp.chmod(notePath, 0o600).catch(() => {});
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('auto-detects json language hint from a .json positional arg', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-lang-');
    try {
      const dataPath = path.join(tempDir, 'data.json');
      await fsp.writeFile(dataPath, '{"k":1}\n', 'utf-8');

      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'cat', dataPath],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('```json\n');
      expect(after).toContain('{"k":1}');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('escapes backticks in stdout by widening the fence', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-fence-');
    try {
      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'printf', '```inner```\n'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('\n````\n```inner```\n````\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts common secrets in captured stdout by default', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-redact-');
    try {
      const dataPath = path.join(tempDir, 'secrets.txt');
      await fsp.writeFile(
        dataPath,
        [
          'Authorization: Bearer bearer-token-that-should-not-persist',
          'Cookie: sessionid=abc123; theme=light',
          'OPENAI_API_KEY=sk-testtoken000000000000000000',
          '{"access_token":"json-token-that-should-not-persist"}',
          'dsn=https://user:pass@example.com/path',
          'normal cookies and bread baking',
          '',
        ].join('\n'),
        'utf-8',
      );

      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'cat', dataPath],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const summary = JSON.parse(r.stdout) as {
        redaction_summary: { enabled: boolean; total: number; by_type: Record<string, number> };
      };
      expect(summary.redaction_summary.enabled).toBe(true);
      expect(summary.redaction_summary.total).toBe(5);
      expect(summary.redaction_summary.by_type).toEqual({
        authorization_header: 1,
        cookie_header: 1,
        dotenv_secret: 1,
        json_secret: 1,
        credential_url: 1,
      });

      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('Authorization: Bearer [REDACTED]');
      expect(after).toContain('Cookie: [REDACTED]');
      expect(after).toContain('OPENAI_API_KEY=[REDACTED]');
      expect(after).toContain('"access_token":"[REDACTED]"');
      expect(after).toContain('dsn=https://[REDACTED]@example.com/path');
      expect(after).toContain('normal cookies and bread baking');
      expect(after).not.toContain('bearer-token-that-should-not-persist');
      expect(after).not.toContain('sessionid=abc123');
      expect(after).not.toContain('sk-testtoken000000000000000000');
      expect(after).not.toContain('json-token-that-should-not-persist');
      expect(after).not.toContain('user:pass@example.com');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts secrets from the displayed command line by default', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-redact-command-');
    try {
      const r = runCli(
        [
          'capture',
          '--kb=project',
          '--append=snapshots.md',
          '--',
          'printf',
          'Authorization: Bearer command-token-that-should-not-persist\n',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('Authorization: Bearer [REDACTED]');
      expect(after).not.toContain('command-token-that-should-not-persist');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts prefixed secret keys in captured stdout and displayed command lines', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-prefixed-redact-');
    try {
      const r = runCli(
        [
          'capture',
          '--kb=project',
          '--append=snapshots.md',
          '--',
          'sh',
          '-c',
          'MY_PASSWORD=command-secret printf \'{"DATABASE_PASSWORD":"json-secret"}\\n\'',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const summary = JSON.parse(r.stdout) as {
        redaction_summary: { enabled: boolean; total: number; by_type: Record<string, number> };
      };
      expect(summary.redaction_summary).toEqual({
        enabled: true,
        total: 3,
        by_type: {
          json_secret: 2,
          key_value_secret: 1,
        },
      });
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('MY_PASSWORD=[REDACTED]');
      expect(after).toContain('"DATABASE_PASSWORD":"[REDACTED]"');
      expect(after).not.toContain('command-secret');
      expect(after).not.toContain('json-secret');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves raw captured stdout when --no-redact is passed', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-no-redact-');
    try {
      const r = runCli(
        [
          'capture',
          '--kb=project',
          '--append=snapshots.md',
          '--no-redact',
          '--',
          'sh',
          '-c',
          'MY_PASSWORD=raw-command-secret printf safe-output',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      const summary = JSON.parse(r.stdout) as {
        redaction_summary: { enabled: boolean; total: number; by_type: Record<string, number> };
      };
      expect(summary.redaction_summary).toEqual({
        enabled: false,
        total: 0,
        by_type: {},
      });
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('MY_PASSWORD=raw-command-secret');
      expect(after).toContain('safe-output');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('truncates at --max-bytes and records the elision count', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-trunc-');
    try {
      const r = runCli(
        [
          'capture', '--kb=project', '--append=snapshots.md', '--max-bytes=4',
          '--', 'printf', 'abcdefghij',
        ],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('"truncated": true');
      expect(r.stdout).toContain('"bytes_elided": 6');
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('abcd\n... (truncated, 6 bytes elided)\n');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses non-zero exit unless --allow-fail is passed', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-fail-');
    try {
      const before = await fsp.readFile(notePath, 'utf-8');
      const fail = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'sh', '-c', 'echo hi; exit 3'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(fail.code).toBe(1);
      expect(fail.stderr).toContain('command exited 3');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe(before);

      const allow = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--allow-fail', '--', 'sh', '-c', 'echo hi; exit 3'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(allow.code).toBe(0);
      expect(allow.stdout).toContain('"exit_code": 3');
      const after = await fsp.readFile(notePath, 'utf-8');
      expect(after).toContain('hi');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('refuses to write an empty fence when stdout is empty', async () => {
    const { tempDir, rootDir, faissDir, notePath } = await makeKb('kb-cli-capture-empty-');
    try {
      const before = await fsp.readFile(notePath, 'utf-8');
      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'true'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('produced no stdout');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe(before);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects traversal in --append before spawning the command', async () => {
    const { tempDir, rootDir, faissDir } = await makeKb('kb-cli-capture-path-');
    try {
      const r = runCli(
        ['capture', '--kb=project', '--append=../outside.md', '--', 'printf', 'x'],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('escapes KB root');
      await expect(fsp.access(path.join(tempDir, 'outside.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects argv errors (missing --kb / missing command after --)', async () => {
    const noKb = runCli(['capture', '--append=snapshots.md', '--', 'printf', 'x']);
    expect(noKb.code).toBe(2);
    expect(noKb.stderr).toContain('missing --kb');

    const noCmd = runCli(['capture', '--kb=project', '--append=snapshots.md']);
    expect(noCmd.code).toBe(2);
    expect(noCmd.stderr).toContain('missing command after "--"');

    const badMax = runCli(['capture', '--kb=project', '--append=snapshots.md', '--max-bytes=abc', '--', 'printf', 'x']);
    expect(badMax.code).toBe(2);
    expect(badMax.stderr).toContain('invalid --max-bytes');
  });
});

describe('kb list', () => {
  it('returns KB names one per line, dot-prefixed entries filtered', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'engineering'));
      await fsp.mkdir(path.join(tempDir, 'personal'));
      await fsp.mkdir(path.join(tempDir, '.faiss'));

      const r = runCli(['list'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });
      expect(r.code).toBe(0);
      const names = r.stdout.trim().split('\n').sort();
      expect(names).toEqual(['engineering', 'personal']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('returns 1 when KNOWLEDGE_BASES_ROOT_DIR does not exist', () => {
    const r = runCli(['list'], {
      KNOWLEDGE_BASES_ROOT_DIR: '/nonexistent/kb/dir/never/exists',
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('kb list:');
  });
});

describe('kb list --describe (#140)', () => {
  it('prints two-column name + heading description from README.md', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-describe-'));
    try {
      const eng = path.join(tempDir, 'engineering');
      const personal = path.join(tempDir, 'personal');
      await fsp.mkdir(eng);
      await fsp.mkdir(personal);
      await fsp.writeFile(
        path.join(eng, 'README.md'),
        '# Engineering notes\n\nlonger details below\n',
      );
      // personal: no README — should print the bare name with no trailing space.

      const r = runCli(['list', '--describe'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      expect(r.code).toBe(0);
      const lines = r.stdout.trimEnd().split('\n').sort();
      expect(lines).toHaveLength(2);
      const engLine = lines.find((l) => l.startsWith('engineering'));
      const personalLine = lines.find((l) => l.startsWith('personal'));
      expect(engLine).toMatch(/^engineering\s{3,}Engineering notes$/);
      expect(personalLine).toBe('personal');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('-v is an alias for --describe', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-v-'));
    try {
      const kb = path.join(tempDir, 'k');
      await fsp.mkdir(kb);
      await fsp.writeFile(path.join(kb, 'README.md'), '# only-kb\n');

      const r = runCli(['list', '-v'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('only-kb');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--format=json --describe emits an array of {name, description}', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-json-'));
    try {
      const eng = path.join(tempDir, 'engineering');
      const personal = path.join(tempDir, 'personal');
      await fsp.mkdir(eng);
      await fsp.mkdir(personal);
      await fsp.writeFile(path.join(eng, 'README.md'), '# Engineering notes\n');

      const r = runCli(['list', '--describe', '--format=json'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout) as Array<{ name: string; description: string }>;
      const byName = new Map(parsed.map((item) => [item.name, item.description]));
      expect(byName.get('engineering')).toBe('Engineering notes');
      expect(byName.get('personal')).toBe('');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--format=json without --describe emits {name}-only objects', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-json-namesonly-'));
    try {
      await fsp.mkdir(path.join(tempDir, 'a'));

      const r = runCli(['list', '--format=json'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      expect(r.code).toBe(0);
      const parsed = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toEqual({ name: 'a' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('--describe surfaces non-default .kb-policy.json in text and JSON outputs', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-policy-'));
    try {
      const locked = path.join(tempDir, 'locked');
      const open = path.join(tempDir, 'open');
      await fsp.mkdir(locked);
      await fsp.mkdir(open);
      await fsp.writeFile(path.join(locked, 'README.md'), '# Locked shelf\n');
      await fsp.writeFile(
        path.join(locked, '.kb-policy.json'),
        JSON.stringify({ mutations: 'deny', reason: 'cron managed' }),
        'utf-8',
      );

      const env = {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      };
      const textRes = runCli(['list', '--describe'], env);
      expect(textRes.code).toBe(0);
      expect(textRes.stdout).toContain('Locked shelf [read-only] (cron managed)');

      const jsonRes = runCli(['list', '--describe', '--format=json'], env);
      expect(jsonRes.code).toBe(0);
      const items = JSON.parse(jsonRes.stdout) as Array<Record<string, unknown>>;
      const byName = new Map(items.map((item) => [item.name as string, item]));
      expect(byName.get('locked')).toEqual({
        name: 'locked',
        description: 'Locked shelf',
        write_policy: { mutations: 'deny', reason: 'cron managed' },
      });
      expect(byName.get('open')).toEqual({
        name: 'open',
        description: '',
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown options with exit code 2', () => {
    const r = runCli(['list', '--bogus'], {
      KNOWLEDGE_BASES_ROOT_DIR: '/tmp',
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown option '--bogus'");
  });

  it('rejects invalid --format values with exit code 2', () => {
    const r = runCli(['list', '--format=xml'], {
      KNOWLEDGE_BASES_ROOT_DIR: '/tmp',
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('invalid --format');
  });

  it('plain `kb list` is unchanged (one bare name per line, no description)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-list-plain-'));
    try {
      const eng = path.join(tempDir, 'engineering');
      await fsp.mkdir(eng);
      await fsp.writeFile(path.join(eng, 'README.md'), '# would-be-description\n');

      const r = runCli(['list'], {
        KNOWLEDGE_BASES_ROOT_DIR: tempDir,
        FAISS_INDEX_PATH: path.join(tempDir, '.faiss'),
      });

      expect(r.code).toBe(0);
      expect(r.stdout.trimEnd().split('\n')).toEqual(['engineering']);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('kb search — active-model resolution (RFC 013 §4.7)', () => {
  // RFC 013 supersedes the RFC-012 §4.7 model-mismatch check: each model lives
  // in its own ${PATH}/models/<id>/ subdir, so env-vs-active divergence no
  // longer collapses two models into one vector space. The new failure mode
  // is "no model registered" — CLI exits 2 with an explicit hint.

  it('exits 2 with "No model registered" when FAISS_INDEX_PATH has no models/', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-noreg-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(kbDir);

      const r = runCli(['search', 'hello'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('No model registered');
      expect(r.stderr).toContain('kb models add');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('exits 2 when --model=<id> names a non-registered model', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-badmodel-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      // Seed a registered model so the env-derived path works,
      // but pass --model=<other> that isn't on disk.
      const realId = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(faissDir, 'models', realId), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', realId, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), realId);
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(kbDir);

      const r = runCli(['search', 'hello', '--model=ollama__not-registered'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not registered');
      expect(r.stderr).toContain('ollama__not-registered');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models list shows "(no models registered)" when models/ is empty', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-empty-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const r = runCli(['models', 'list'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('(no models registered');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models list shows registered models with active marker', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-list-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const id = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), id);

      const r = runCli(['models', 'list'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(id);
      expect(r.stdout).toContain('huggingface');
      expect(r.stdout).toContain('BAAI/bge-small-en-v1.5');
      // Active marker (leading *).
      expect(r.stdout).toMatch(/\*\s+huggingface__/);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models list --format=json emits a stable empty model inventory', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-list-json-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });

      const r = runCli(['models', 'list', '--format=json'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });

      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({
        schema_version: 'kb.models.list.v1',
        active_model_id: null,
        models: [],
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models gc requires --dry-run because v1 does not delete', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-gc-required-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });

      const r = runCli(['models', 'gc'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });

      expect(r.code).toBe(2);
      expect(r.stderr).toContain('dry-run only');
      expect(r.stderr).toContain('--dry-run');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models gc --dry-run plans active, inactive, incomplete, and hazard states as JSON', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-gc-json-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const activeByFile = 'huggingface__BAAI-bge-small-en-v1.5';
      const activeByEnv = 'ollama__nomic-embed-text-latest';
      const inactiveHazard = 'openai__text-embedding-3-small';
      const incomplete = 'ollama__stale-partial';
      for (const [id, name] of [
        [activeByFile, 'BAAI/bge-small-en-v1.5'],
        [activeByEnv, 'nomic-embed-text:latest'],
        [inactiveHazard, 'text-embedding-3-small'],
      ] as const) {
        await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
        await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), name);
        await fsp.writeFile(path.join(faissDir, 'models', id, 'payload.bin'), 'payload');
      }
      await fsp.mkdir(path.join(faissDir, 'models', inactiveHazard, 'index.v1'), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', inactiveHazard, 'index.v1', 'faiss.index'), 'index');
      await fsp.symlink('index.v1', path.join(faissDir, 'models', inactiveHazard, 'index'));
      await fsp.mkdir(path.join(faissDir, 'models', inactiveHazard, 'faiss.index'), { recursive: true });

      await fsp.mkdir(path.join(faissDir, 'models', incomplete), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', incomplete, '.adding'), '999999999\n');
      await fsp.writeFile(path.join(faissDir, 'models', incomplete, 'partial.bin'), 'partial');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), `${activeByFile}\n`);

      const r = runCli(['models', 'gc', '--dry-run', '--format=json'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        KB_ACTIVE_MODEL: activeByEnv,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });

      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      const payload = JSON.parse(r.stdout) as {
        schema_version: string;
        dry_run: boolean;
        models_root: string;
        active_file: { model_id: string | null; status: string };
        active_env_model_id: string | null;
        total_bytes: number;
        reclaimable_bytes: number;
        models: Array<{
          model_id: string;
          provider: string | null;
          model_name: string | null;
          registered: boolean;
          active_by_file: boolean;
          active_by_env: boolean;
          incomplete_status: string | null;
          incomplete_detail: string | null;
          hazards: string[];
          proposed_action: string;
          bytes: number;
        }>;
      };

      expect(payload.schema_version).toBe('kb.models.gc.v1');
      expect(payload.dry_run).toBe(true);
      expect(payload.models_root).toBe(path.join(faissDir, 'models'));
      expect(payload.active_file).toEqual({ status: 'valid', model_id: activeByFile });
      expect(payload.active_env_model_id).toBe(activeByEnv);

      const byId = new Map(payload.models.map((model) => [model.model_id, model]));
      expect(byId.get(activeByFile)).toMatchObject({
        provider: 'huggingface',
        model_name: 'BAAI/bge-small-en-v1.5',
        registered: true,
        active_by_file: true,
        active_by_env: false,
        proposed_action: 'keep-active',
      });
      expect(byId.get(activeByEnv)).toMatchObject({
        provider: 'ollama',
        model_name: 'nomic-embed-text:latest',
        registered: true,
        active_by_file: false,
        active_by_env: true,
        proposed_action: 'keep-active',
      });
      expect(byId.get(inactiveHazard)?.proposed_action).toBe('would-remove');
      expect(byId.get(inactiveHazard)?.hazards).toContain('downgrade-hazard');
      expect(byId.get(incomplete)).toMatchObject({
        provider: 'ollama',
        model_name: null,
        registered: false,
        incomplete_status: 'stale_interrupted',
        incomplete_detail: 'previous kb models add writer pid 999999999 is no longer running',
        proposed_action: 'review-incomplete',
      });
      expect(byId.get(incomplete)?.hazards).toContain('incomplete-stale_interrupted');
      expect(payload.total_bytes).toBe(payload.models.reduce((sum, model) => sum + model.bytes, 0));
      expect(payload.reclaimable_bytes).toBe(byId.get(inactiveHazard)?.bytes);

      for (const id of [activeByFile, activeByEnv, inactiveHazard, incomplete]) {
        await expect(fsp.access(path.join(faissDir, 'models', id))).resolves.toBeUndefined();
      }
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models gc --dry-run maps active-file fallbacks and incomplete states', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-gc-edges-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const legacyActive = 'ollama__nomic-embed-text';
      const liveIncomplete = 'ollama__live-partial';
      const unknownIncomplete = 'ollama__unknown-partial';
      await fsp.mkdir(path.join(faissDir, 'models', legacyActive), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', legacyActive, 'model_name.txt'), 'nomic-embed-text');
      await fsp.mkdir(path.join(faissDir, 'models', liveIncomplete), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', liveIncomplete, '.adding'), `${process.pid}\n`);
      await fsp.mkdir(path.join(faissDir, 'models', unknownIncomplete), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', unknownIncomplete, 'partial.bin'), 'partial');

      const env = {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      };
      const absent = runCli(['models', 'gc', '--dry-run', '--format=json'], env);
      expect(absent.code).toBe(0);
      const absentPayload = JSON.parse(absent.stdout) as {
        active_file: { status: string; model_id: string | null };
        active_env_model_id: string | null;
        models: Array<{
          model_id: string;
          active_by_env: boolean;
          incomplete_status: string | null;
          proposed_action: string;
        }>;
      };
      const absentById = new Map(absentPayload.models.map((model) => [model.model_id, model]));
      expect(absentPayload.active_file).toEqual({ status: 'absent', model_id: null });
      expect(absentPayload.active_env_model_id).toBe(legacyActive);
      expect(absentById.get(legacyActive)).toMatchObject({
        active_by_env: true,
        proposed_action: 'keep-active',
      });
      expect(absentById.get(liveIncomplete)).toMatchObject({
        incomplete_status: 'in_progress',
        proposed_action: 'keep-in-progress',
      });
      expect(absentById.get(unknownIncomplete)).toMatchObject({
        incomplete_status: 'unknown',
        proposed_action: 'inspect-incomplete',
      });

      await fsp.writeFile(path.join(faissDir, 'active.txt'), '\n');
      const empty = runCli(['models', 'gc', '--dry-run', '--format=json'], env);
      expect(empty.code).toBe(0);
      const emptyPayload = JSON.parse(empty.stdout) as {
        active_file: { status: string; model_id: string | null };
        active_env_model_id: string | null;
      };
      expect(emptyPayload.active_file).toEqual({ status: 'empty', model_id: null });
      expect(emptyPayload.active_env_model_id).toBe(legacyActive);

      await fsp.writeFile(path.join(faissDir, 'active.txt'), '../bad\n');
      const malformed = runCli(['models', 'gc', '--dry-run', '--format=json'], env);
      expect(malformed.code).toBe(0);
      const malformedPayload = JSON.parse(malformed.stdout) as {
        active_file: { status: string; model_id: string | null };
        active_env_model_id: string | null;
      };
      expect(malformedPayload.active_file).toEqual({ status: 'malformed', model_id: null });
      expect(malformedPayload.active_env_model_id).toBeNull();

      const whitespaceEnv = runCli(['models', 'gc', '--dry-run', '--format=json'], {
        ...env,
        KB_ACTIVE_MODEL: '   ',
      });
      expect(whitespaceEnv.code).toBe(0);
      const whitespacePayload = JSON.parse(whitespaceEnv.stdout) as {
        active_env_model_id: string | null;
        models: Array<{ model_id: string; active_by_env: boolean; proposed_action: string }>;
      };
      const whitespaceById = new Map(whitespacePayload.models.map((model) => [model.model_id, model]));
      expect(whitespacePayload.active_env_model_id).toBe('   ');
      expect(whitespaceById.get(legacyActive)).toMatchObject({
        active_by_env: false,
        proposed_action: 'review-active-malformed',
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models gc --dry-run prints a text plan without deleting', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-models-gc-text-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const id = 'ollama__nomic-embed-text';
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'nomic-embed-text');

      const r = runCli(['models', 'gc', '--dry-run'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('Model cleanup dry-run');
      expect(r.stdout).toContain(id);
      expect(r.stdout).toContain('keep-active');
      expect(r.stdout).toContain('active-by-env');
      expect(r.stdout).toContain('Dry run only: no files were deleted.');
      await expect(fsp.access(path.join(faissDir, 'models', id))).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add exits 2 in non-TTY context without --yes (round-1 failure F9)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-noyes-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'sample', 'doc.md'), '# t\n\nbody');

      // spawnSync inherits a non-TTY stdin by default — perfect.
      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not a TTY');
      expect(r.stderr).toContain('--yes');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add --dry-run prints estimate without writing', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-dryrun-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'sample', 'doc.md'), '# t\n\nbody');

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--dry-run'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(r.code).toBe(0);
      expect(r.stderr).toContain('Adding model: ollama__nomic-embed-text');
      expect(r.stderr).toContain('Index type: flat');
      expect(r.stderr).toContain('Will embed:');
      expect(r.stderr).toContain('--dry-run');
      // No directory created.
      await expect(fsp.access(path.join(faissDir, 'models'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add accepts an SQ8 index type override', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-sq8-dryrun-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'sample', 'doc.md'), '# t\n\nbody');

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--index-type=SQ8', '--dry-run'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });

      expect(r.code).toBe(0);
      expect(r.stderr).toContain('Index type: sq8');
      await expect(fsp.access(path.join(faissDir, 'models'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add accepts an HNSW index type override', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-hnsw-dryrun-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'sample', 'doc.md'), '# t\n\nbody');

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--index-type=HNSW', '--dry-run'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });

      expect(r.code).toBe(0);
      expect(r.stderr).toContain('Index type: hnsw');
      await expect(fsp.access(path.join(faissDir, 'models'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add blocks while a live .adding writer PID still exists', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-live-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(tempDir, 'kb');
      const id = 'ollama__nomic-embed-text';
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, '.adding'), `${process.pid}\n`);

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--dry-run'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('already being added');
      expect(r.stderr).toContain(`pid ${process.pid}`);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add reports stale .adding sentinels but requires --recover and --yes before cleanup', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-stale-gate-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(tempDir, 'kb');
      const id = 'ollama__nomic-embed-text';
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, '.adding'), '999999999\n');

      const withoutRecover = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--yes'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(withoutRecover.code).toBe(2);
      expect(withoutRecover.stderr).toContain('stale/interrupted');
      expect(withoutRecover.stderr).toContain('--recover --yes');

      const withoutYes = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--recover'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(withoutYes.code).toBe(2);
      expect(withoutYes.stderr).toContain('Pass both --recover and --yes');
      await expect(fsp.access(path.join(faissDir, 'models', id, '.adding'))).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add refuses --recover for malformed .adding sentinels', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-malformed-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(tempDir, 'kb');
      const id = 'ollama__nomic-embed-text';
      await fsp.mkdir(path.join(kbDir, 'sample'), { recursive: true });
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, '.adding'), '{not-json');

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--recover', '--yes'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('cannot be recovered automatically');
      await expect(fsp.readFile(path.join(faissDir, 'models', id, '.adding'), 'utf-8'))
        .resolves.toBe('{not-json');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models add --recover --yes deletes a stale incomplete dir before retrying', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-add-recover-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(tempDir, 'kb');
      const id = 'ollama__nomic-embed-text';
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, '.adding'), JSON.stringify({
        schema_version: 'kb.model-adding.v1',
        model_id: id,
        provider: 'ollama',
        model_name: 'nomic-embed-text',
        pid: 999999999,
        started_at: '2026-05-11T10:00:00.000Z',
      }));
      await fsp.writeFile(path.join(faissDir, 'models', id, 'old-partial-file'), 'old');
      await fsp.mkdir(path.join(kbDir, 'alpha', '.index'), { recursive: true });
      const providerRecord = (modelId: string) => JSON.stringify({
        schema_version: 'ingest-quarantine.v1',
        relative_path: `${modelId}.md`,
        model_id: modelId,
        source_sha256: null,
        error_category: 'provider',
        error_code: 'PROVIDER_TIMEOUT',
        error_fingerprint: `sha256:${'0'.repeat(64)}`,
        first_seen_at: '2026-05-11T10:00:00.000Z',
        last_attempted_at: '2026-05-11T10:00:00.000Z',
        retry_count: 1,
        next_retry_at: '2999-01-01T00:00:00.000Z',
        ack: false,
        dead_lettered_at: null,
        message: 'embedding provider timed out',
      });
      await fsp.writeFile(
        path.join(kbDir, 'alpha', '.index', 'quarantine.jsonl'),
        `${providerRecord(id)}\n${providerRecord('openai__other')}\n`,
      );

      const r = runCli(['models', 'add', 'ollama', 'nomic-embed-text', '--recover', '--yes'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'ollama',
        OLLAMA_MODEL: 'nomic-embed-text',
      });
      expect(r.code).toBe(0);
      expect(r.stderr).toContain('Recovered stale incomplete model');
      expect(r.stderr).toContain(`Successfully added ${id}`);
      // Issue #1258 — recovery drops the failed add's provider records for this
      // model only, so the retry does not skip those files.
      const remaining = (await fsp.readFile(path.join(kbDir, 'alpha', '.index', 'quarantine.jsonl'), 'utf-8'))
        .trim().split('\n').map((line) => JSON.parse(line) as { model_id?: string });
      expect(remaining.map((record) => record.model_id)).toEqual(['openai__other']);
      await expect(fsp.access(path.join(faissDir, 'models', id, 'old-partial-file')))
        .rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsp.access(path.join(faissDir, 'models', id, '.adding')))
        .rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fsp.readFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'utf-8'))
        .resolves.toBe('nomic-embed-text');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models set-active exits 2 for non-registered model_id', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-setactive-bad-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const r = runCli(['models', 'set-active', 'ollama__not-registered'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not registered');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models set-active updates active.txt for a registered model', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-setactive-ok-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const idA = 'huggingface__BAAI-bge-small-en-v1.5';
      const idB = 'ollama__nomic-embed-text-latest';
      for (const [id, name] of [[idA, 'BAAI/bge-small-en-v1.5'], [idB, 'nomic-embed-text:latest']] as const) {
        await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
        await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), name);
      }
      await fsp.writeFile(path.join(faissDir, 'active.txt'), idA);

      const r = runCli(['models', 'set-active', idB], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(0);
      expect((await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).trim()).toBe(idB);
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models remove refuses to remove the active model', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remove-active-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const id = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), id);

      const r = runCli(['models', 'remove', id, '--yes'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('refusing to remove the active model');
      // Directory still on disk AND its model_name.txt is byte-identical —
      // a regression that "refused" but partially wiped state would pass
      // the bare existence check; insist on full preservation.
      expect((await fsp.stat(path.join(faissDir, 'models', id))).isDirectory()).toBe(true);
      expect(
        await fsp.readFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'utf-8'),
      ).toBe('BAAI/bge-small-en-v1.5');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb models remove --yes deletes a non-active registered model', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-remove-ok-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const idA = 'huggingface__BAAI-bge-small-en-v1.5';
      const idB = 'ollama__nomic-embed-text-latest';
      for (const [id, name] of [[idA, 'BAAI/bge-small-en-v1.5'], [idB, 'nomic-embed-text:latest']] as const) {
        await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
        await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), name);
      }
      await fsp.writeFile(path.join(faissDir, 'active.txt'), idA);

      const r = runCli(['models', 'remove', idB, '--yes'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(0);
      await expect(fsp.access(path.join(faissDir, 'models', idB))).rejects.toMatchObject({ code: 'ENOENT' });
      // Active model untouched.
      await expect(fsp.access(path.join(faissDir, 'models', idA))).resolves.toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb compare exits 2 when model_a == model_b after resolution', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-compare-same-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const id = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(faissDir, 'models', id), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', id, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), id);

      const r = runCli(['compare', 'hello', id, id], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('resolve to the same id');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb compare exits 2 when one of the models is not registered', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-compare-bad-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      const idA = 'huggingface__BAAI-bge-small-en-v1.5';
      await fsp.mkdir(path.join(faissDir, 'models', idA), { recursive: true });
      await fsp.writeFile(path.join(faissDir, 'models', idA, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
      await fsp.writeFile(path.join(faissDir, 'active.txt'), idA);

      const r = runCli(['compare', 'hello', idA, 'ollama__not-registered'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('not registered');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('kb compare argv parse: missing positionals exits 2', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-compare-argv-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      const r = runCli(['compare', 'only-one'], {
        KNOWLEDGE_BASES_ROOT_DIR: path.join(tempDir, 'kb'),
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('expected <query> <model_a> <model_b>');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('migrates a 0.2.x layout (model_name.txt + faiss.index dir) on first kb invocation', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-migrate-'));
    try {
      const faissDir = path.join(tempDir, '.faiss');
      await fsp.mkdir(faissDir, { recursive: true });
      // Seed a 0.2.x layout: ${faissDir}/faiss.index/{...} + ${faissDir}/model_name.txt.
      const oldIndexDir = path.join(faissDir, 'faiss.index');
      await fsp.mkdir(oldIndexDir, { recursive: true });
      await fsp.writeFile(path.join(oldIndexDir, 'faiss.index'), 'old-bytes');
      await fsp.writeFile(path.join(oldIndexDir, 'docstore.json'), '{"doc":"old"}');
      await fsp.writeFile(path.join(faissDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');

      const kbDir = path.join(tempDir, 'kb');
      await fsp.mkdir(kbDir);

      // `kb models list` triggers bootstrapLayout but does NOT load FaissStore
      // (which would fail on the test's fake "old-bytes" content and run the
      // corrupt-recovery wipe). This isolates migration assertions.
      const r = runCli(['models', 'list'], {
        KNOWLEDGE_BASES_ROOT_DIR: kbDir,
        FAISS_INDEX_PATH: faissDir,
        EMBEDDING_PROVIDER: 'huggingface',
        HUGGINGFACE_API_KEY: 'test-key',
      });
      expect(r.code).toBe(0);

      // Old layout migrated. The migrated `faiss.index` must be a directory
      // (the modern langchain layout — turning it into a regular file would
      // break load on the next start, but pass a bare existence check).
      const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
      const migratedIndexDir = path.join(faissDir, 'models', migratedId, 'faiss.index');
      expect((await fsp.stat(migratedIndexDir)).isDirectory()).toBe(true);
      expect(await fsp.readFile(path.join(migratedIndexDir, 'faiss.index'), 'utf-8')).toBe('old-bytes');
      expect(await fsp.readFile(path.join(migratedIndexDir, 'docstore.json'), 'utf-8')).toBe('{"doc":"old"}');
      expect((await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).trim()).toBe(migratedId);
      // model_name.txt moved into models/<id>/.
      expect(await fsp.readFile(path.join(faissDir, 'models', migratedId, 'model_name.txt'), 'utf-8'))
        .toBe('BAAI/bge-small-en-v1.5');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});
