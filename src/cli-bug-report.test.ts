import { describe, expect, it } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createDoctorBugReportBundle } from './cli-bug-report.js';
import type { DoctorReport } from './cli-doctor.js';

function minimalDoctorReport(): DoctorReport {
  return {
    status: 'ok',
    checks: [],
    active_model: { model_id: 'fake__model', provider: 'fake', model_name: 'model' },
    index: {
      path: '/tmp/faiss',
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
    },
    index_security: {
      permission_check: 'checked',
      ownership_check: 'checked',
      entries: [],
    },
    embedding_canary: {
      status: 'skipped',
      canary_id: null,
      recorded_at: null,
      dimensions: null,
      similarity: null,
      threshold: 0.999,
      detail: 'embedding canary skipped because the active model index is not built',
      next_action: null,
    },
    extraction_cache: {
      cache_dir: '/tmp/faiss/extracted-text',
      exists: false,
      entry_count: 0,
      total_bytes: 0,
      oldest_mtime: null,
      newest_mtime: null,
      ignored_entry_count: 0,
      error_count: 0,
      errors: [],
    },
    stale_counts_by_kb: {},
    filesystem: {
      enumeration_failures: { failure_count: 0, failures: [] },
    },
    quarantine_counts_by_kb: {},
    age_budgets: {},
    age_budget_config_errors: [],
    incomplete_models: [],
    disk_space: {
      status: 'ok',
      path: '/tmp/.faiss',
      current_bytes: 0,
      estimate_factor: 1.5,
      estimated_bytes: 0,
      available_bytes: 1_000_000_000,
      margin_bytes: 536_870_912,
      required_bytes: 536_870_912,
      sufficient: true,
      warn_headroom_factor: 2,
      statfs_checked: true,
      detail: 'disk space ok',
      next_action: null,
    },
    backend: { provider: 'fake', healthy: true, detail: 'ok' },
    llm_endpoint: {
      status: 'ok',
      endpoint: null,
      health_url: null,
      endpoint_source: 'unresolved',
      profile_name: null,
      profile_mode: null,
      managed_by: null,
      unit_name: null,
      health_ok: false,
      chat_ok: false,
      detail: 'not configured',
      next_action: null,
    },
    gate_llm_endpoint: {
      name: 'gate_llm_endpoint',
      kind: 'http',
      status: 'skipped',
      configured: false,
      target: null,
      source: 'not_configured',
      detail: 'not configured',
    },
    reranker: {
      enabled: false,
      model: 'reranker',
      top_n: 40,
      status: 'ok',
      cache_path: null,
      detail: 'off',
    },
    cli: {
      version: 'test',
      package_root: '/tmp/repo',
      invoked_path: null,
      symlinked_checkout_path: null,
    },
    git: null,
    last_index_update: {
      status: 'never_run',
      scope: null,
      model_id: null,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 0,
      files_changed: 0,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 0,
      chunks_added: 0,
      index_mutated: false,
      saved: false,
      sidecars_written: false,
      warning_count: 0,
      warnings: [],
      failure_count: 0,
      failures: [],
    },
    reindex_trigger: {
      status: 'ok',
      enabled: false,
      poll_ms: 0,
      poll_ms_source: 'default',
      poll_ms_raw: null,
      path: '/tmp/trigger',
      path_source: 'default',
      path_raw: null,
      kb_fs_watch_enabled: false,
      trigger_file: {
        exists: false,
        kind: 'missing',
        mtime: null,
        age_ms: null,
        size_bytes: null,
        stat_error: null,
      },
      parent: {
        path: '/tmp',
        exists: true,
        writable: true,
        access_error: null,
      },
      freshness: {
        index_mtime: null,
        trigger_mtime: null,
        trigger_newer_than_index: null,
      },
      warnings: [],
      limitation: 'test',
    },
    provider_calls: {},
    provider_circuits: [],
    dense_search_latency: null,
    integrity: null,
  };
}

describe('doctor bug-report bundle', () => {
  it('writes a timestamped redacted support bundle without raw secrets', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-test-'));
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        now: new Date('2026-05-22T01:02:03.000Z'),
        env: {
          OPENAI_API_KEY: 'sk-proj-secretsecretsecretsecret',
          KB_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions',
        },
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => {
          process.stdout.write('{"stats_secret":"Bearer abcdefghijklmnop"}\n');
          return 0;
        },
        runLogs: async () => {
          process.stdout.write('{"events":[{"authorization":"Bearer abcdefghijklmnop"}]}\n');
          return 0;
        },
      });

      expect(path.basename(result.bundle_dir)).toBe('kb-bug-report-20260522T010203Z');
      expect(result.files).toEqual([
        'doctor.json',
        'logs-recent.json',
        'manifest.json',
        'README.md',
        'runtime.json',
        'stats.json',
      ]);
      expect(result.intended_directory_mode).toBe('0700');
      expect(result.intended_file_mode).toBe('0600');
      const runtime = await fsp.readFile(path.join(result.bundle_dir, 'runtime.json'), 'utf-8');
      expect(runtime).toContain('"name": "OPENAI_API_KEY"');
      expect(runtime).toContain('[REDACTED]');
      const bundleText = await readBundleText(result.bundle_dir, result.files);
      expect(bundleText).not.toContain('sk-proj-secretsecretsecretsecret');
      expect(bundleText).not.toContain('abcdefghijklmnop');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  const itOnPosix = process.platform === 'win32' ? it.skip : it;

  itOnPosix('creates the bundle directory 0700 and files 0600', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-perms-'));
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => 0,
        runLogs: async () => 0,
      });

      expect(modeOf(await fsp.stat(result.bundle_dir))).toBe('0700');
      for (const file of result.files) {
        expect(modeOf(await fsp.stat(path.join(result.bundle_dir, file)))).toBe('0600');
      }

      const manifest = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'manifest.json'), 'utf-8'),
      ) as {
        intended_directory_mode: string;
        intended_file_mode: string;
      };
      expect(manifest.intended_directory_mode).toBe('0700');
      expect(manifest.intended_file_mode).toBe('0600');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('records optional command exit metadata and redacted stderr tail only', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-cmd-'));
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => 0,
        runLogs: async () => 0,
        command: [
          process.execPath,
          '-e',
          'console.log(Buffer.from("cmF3IHN0ZG91dCBzZWNyZXQ=", "base64").toString("utf8")); console.error("Authorization: Bearer abcdefghijklmnop"); process.exit(7)',
          '--',
          '--token',
          'plainsecret123456789',
          '--api-key=anothersecret123456789',
        ],
      });

      expect(result.files).toContain('command.json');
      const commandText = await fsp.readFile(path.join(result.bundle_dir, 'command.json'), 'utf-8');
      const command = JSON.parse(commandText) as {
        command: string[];
        exit_code: number;
        stderr_tail: string;
        stdout_bytes: number;
      };
      expect(command.exit_code).toBe(7);
      expect(command.stdout_bytes).toBe(0);
      expect(command.command).toContain('[REDACTED]');
      expect(command.command).toContain('--api-key=[REDACTED]');
      expect(commandText).not.toContain('raw stdout secret');
      expect(commandText).not.toContain('plainsecret123456789');
      expect(commandText).not.toContain('anothersecret123456789');
      expect(command.stderr_tail).toContain('Authorization: Bearer [REDACTED]');
      expect(command.stderr_tail).not.toContain('abcdefghijklmnop');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('closes env, JSON-key, tail-boundary, and flag redaction bypasses (#1504)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-bypasses-'));
    const boundarySecret = 'BoundarySecretToken987654321';
    const kbCreds = ['kb-creds', 'plain', '888'].join('-');
    const stderrPrefix = `${'x'.repeat(200)}Authorization: Bearer ${boundarySecret}`;
    const stderrSuffix = 'y'.repeat(16 * 1024 - 10);
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        env: {
          OPENAI_TOKEN: 'openai-token-plain-111',
          HUGGINGFACE_TOKEN: 'hf-token-plain-222',
          OLLAMA_TOKEN: 'ollama-token-plain-333',
          KB_API_TOKEN: 'kb-api-token-plain-444',
          MCP_TOKEN: 'mcp-token-plain-555',
          KB_AUTH: 'kb-auth-plain-666',
          KB_PASS: 'kb-pass-plain-777',
          KB_CREDENTIALS: kbCreds,
          KB_MAX_TOKENS: '512',
        },
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => {
          process.stdout.write(JSON.stringify({
            password: 'stats-plain-password-99',
            api_key: 'stats-plain-api-key-88',
          }));
          process.stderr.write(`${stderrPrefix}${stderrSuffix}`);
          return 0;
        },
        runLogs: async () => {
          process.stdout.write(JSON.stringify({
            events: [{ token: 'log-plain-token-abc123' }],
          }));
          return 0;
        },
        command: [
          process.execPath,
          '-e',
          `process.stderr.write(${JSON.stringify(`${stderrPrefix}${stderrSuffix}`)});`,
          '--',
          '--credentials=super-creds-value-123',
          '--auth',
          'super-auth-value-456',
          '--pass',
          'super-pass-value-789',
        ],
      });

      const runtime = await fsp.readFile(path.join(result.bundle_dir, 'runtime.json'), 'utf-8');
      expect(runtime).toContain('"name": "KB_MAX_TOKENS"');
      expect(runtime).toContain('"value": "512"');
      const bundleText = await readBundleText(result.bundle_dir, result.files);
      for (const secret of [
        'openai-token-plain-111',
        'hf-token-plain-222',
        'ollama-token-plain-333',
        'kb-api-token-plain-444',
        'mcp-token-plain-555',
        'kb-auth-plain-666',
        'kb-pass-plain-777',
        kbCreds,
        'stats-plain-password-99',
        'stats-plain-api-key-88',
        'log-plain-token-abc123',
        boundarySecret,
        'super-creds-value-123',
        'super-auth-value-456',
        'super-pass-value-789',
      ]) {
        expect(bundleText).not.toContain(secret);
      }
      const command = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'command.json'), 'utf-8'),
      ) as { command: string[] };
      expect(command.command).toContain('--credentials=[REDACTED]');
      expect(command.command).toContain('--auth');
      expect(command.command).toContain('--pass');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts array items and numeric values under sensitive JSON keys while preserving counts (#1531)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-json-arrays-'));
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => {
          process.stdout.write(JSON.stringify({
            credentials: ['plain-cred', '', '[REDACTED]'],
            token: 123456789,
            nested_tokens: { api_key: [987654321, ['nested-plain-cred']] },
            max_tokens: 512,
            token_count: 42,
            auth_enabled: true,
          }));
          return 0;
        },
        runLogs: async () => {
          process.stdout.write(JSON.stringify({
            events: [
              {
                authorization: ['log-array-secret'],
                secret: 0,
                password: null,
                auth: true,
              },
            ],
          }));
          return 0;
        },
      });

      const stats = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'stats.json'), 'utf-8'),
      ) as { payload: Record<string, unknown> };
      expect(stats.payload).toEqual({
        credentials: ['[REDACTED]', '', '[REDACTED]'],
        token: '[REDACTED]',
        nested_tokens: { api_key: ['[REDACTED]', ['[REDACTED]']] },
        max_tokens: 512,
        token_count: 42,
        auth_enabled: true,
      });

      const logs = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'logs-recent.json'), 'utf-8'),
      ) as { payload: { events: Array<Record<string, unknown>> } };
      expect(logs.payload.events[0]).toEqual({
        authorization: ['[REDACTED]'],
        secret: '[REDACTED]',
        password: null,
        auth: true,
      });

      const bundleText = await readBundleText(result.bundle_dir, result.files);
      expect(bundleText).not.toContain('plain-cred');
      expect(bundleText).not.toContain('123456789');
      expect(bundleText).not.toContain('987654321');
      expect(bundleText).not.toContain('nested-plain-cred');
      expect(bundleText).not.toContain('log-array-secret');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('propagates sensitivity into objects nested under sensitive keys and arrays (#1552)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-nested-sensitive-'));
    try {
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        buildDoctorReport: async () => minimalDoctorReport(),
        runStats: async () => {
          process.stdout.write(JSON.stringify({
            credentials: [{ name: 'db', value: 'plain-in-array-object' }],
            auth: { user: 'alice', nested: { detail: 'plain-in-nested-object' } },
          }));
          return 0;
        },
        runLogs: async () => 0,
      });

      const stats = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'stats.json'), 'utf-8'),
      ) as { payload: Record<string, unknown> };
      expect(stats.payload).toEqual({
        credentials: [{ name: '[REDACTED]', value: '[REDACTED]' }],
        auth: { user: '[REDACTED]', nested: { detail: '[REDACTED]' } },
      });
      const bundleText = await readBundleText(result.bundle_dir, result.files);
      expect(bundleText).not.toContain('plain-in-array-object');
      expect(bundleText).not.toContain('plain-in-nested-object');
      expect(bundleText).not.toContain('alice');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts user-only URL creds, URL query/fragment params, camelCase keys, and -u flags (#1573)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-urls-camel-'));
    try {
      const report = minimalDoctorReport();
      report.llm_endpoint.endpoint = 'https://urltok123@llm.example/v1?key=qsecret456#sig=fsecret789';
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        env: {
          OPENAI_BASE_URL: 'https://envtok123@proxy.example/v1?api_key=envq456#signature=envf789',
        },
        buildDoctorReport: async () => report,
        runStats: async () => {
          process.stdout.write(JSON.stringify({
            bearerToken: 'camel-bearer-secret-111',
            dbPass: 'camel-pass-secret-222',
            passWord: 'mixed-password-secret-333',
            userPassWord: 'mixed-user-password-secret-444',
            passWd: 'mixed-passwd-secret-555', // pragma: allowlist secret gitleaks:allow
            maxTokens: 512,
            tokenCount: 12,
          }));
          return 0;
        },
        runLogs: async () => 0,
        command: [
          process.execPath,
          '-e',
          'process.exit(0)',
          '--',
          '-u',
          'alice:curlpass123',
          '-ubob:attachedpass456',
          '--user=carol:eqpass789',
        ],
      });

      const bundleText = await readBundleText(result.bundle_dir, result.files);
      for (const secret of [
        'urltok123',
        'qsecret456',
        'fsecret789',
        'envtok123',
        'envq456',
        'envf789',
        'camel-bearer-secret-111',
        'camel-pass-secret-222',
        'mixed-password-secret-333',
        'mixed-user-password-secret-444',
        'mixed-passwd-secret-555',
        'curlpass123',
        'attachedpass456',
        'eqpass789',
      ]) {
        expect(bundleText).not.toContain(secret);
      }
      const stats = JSON.parse(
        await fsp.readFile(path.join(result.bundle_dir, 'stats.json'), 'utf-8'),
      ) as { payload: Record<string, unknown> };
      expect(stats.payload).toEqual({
        bearerToken: '[REDACTED]',
        dbPass: '[REDACTED]',
        passWord: '[REDACTED]',
        userPassWord: '[REDACTED]',
        passWd: '[REDACTED]',
        maxTokens: 512,
        tokenCount: 12,
      });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('redacts matrix params, extra JSON keys, OPENAI_ADMIN_KEY, and --oauth2-bearer (#1612)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bug-report-1612-'));
    try {
      const report = minimalDoctorReport();
      report.llm_endpoint.endpoint = 'https://example.com/app;jsessionid=jsess-test-1612?token=qtok-test-1612#sig=sig-test-1612';
      const result = await createDoctorBugReportBundle({
        outputParentDir: tempDir,
        buildDoctorReport: async () => report,
        env: {
          OPENAI_ADMIN_KEY: 'admin-key-test-1612',
          OPENAI_BASE_URL: 'https://example.com/x;foo=bar?api_key=qkey-test-1612',
          OPENAI_ORGANIZATION: 'https://tok;v=1@example.com/path;jsessionid=org-jsess-1612',
        },
        runStats: async () => {
          process.stdout.write(JSON.stringify({
            accessKey: 'ak-test-1612',
            tokenValue: 'tv-test-1612',
            jwt: 'jwt-test-1612',
            authHeader: 'ah-test-1612',
            safeField: 'keep-me',
          }));
          return 0;
        },
        runLogs: async () => 0,
        command: [
          process.execPath,
          '-e',
          'process.exit(0)',
          '--',
          '--oauth2-bearer',
          'oauth-bearer-test-1612',
        ],
        now: new Date('2026-06-20T12:00:00.000Z'),
      });
      const bundleText = await readBundleText(result.bundle_dir, result.files);
      for (const secret of [
        'admin-key-test-1612',
        'jsess-test-1612',
        'qtok-test-1612',
        'sig-test-1612',
        'qkey-test-1612',
        'tok;v=1',
        'org-jsess-1612',
        'oauth-bearer-test-1612',
        'ak-test-1612',
        'tv-test-1612',
        'jwt-test-1612',
        'ah-test-1612',
      ]) {
        expect(bundleText).not.toContain(secret);
      }
      expect(bundleText).toContain('keep-me');
      expect(bundleText).toContain('foo=bar');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});

async function readBundleText(bundleDir: string, files: string[]): Promise<string> {
  const contents = await Promise.all(
    files.map((file) => fsp.readFile(path.join(bundleDir, file), 'utf-8')),
  );
  return contents.join('\n');
}

function modeOf(stats: { mode: number }): string {
  return (stats.mode & 0o777).toString(8).padStart(4, '0');
}
