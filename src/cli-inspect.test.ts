import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { makeTempDir } from './test-support/tempdir.js';

const cliPath = path.join(process.cwd(), 'build', 'cli.js');

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

let tempDir: string;
let kbRoot: string;
let faissPath: string;
let notePath: string;

beforeEach(async () => {
  tempDir = await makeTempDir('kb-inspect-');
  kbRoot = path.join(tempDir, 'knowledge-bases');
  faissPath = path.join(tempDir, 'faiss');
  const docsDir = path.join(kbRoot, 'alpha', 'docs');
  await fsp.mkdir(docsDir, { recursive: true });
  notePath = path.join(docsDir, 'note.md');
  await fsp.writeFile(notePath, [
    '---',
    'tags:',
    '  - ops',
    'title: Inspectable note',
    'status: active',
    '---',
    '',
    '# Runbook',
    '',
    'Restart workers when queue lag exceeds five minutes.',
    '',
    'Escalate if lag keeps growing after restart.',
  ].join('\n'), 'utf-8');
});

afterEach(async () => {
  await fsp.rm(tempDir, { recursive: true, force: true });
});

function runInspect(args: string[], extraEnv: Record<string, string> = {}): RunResult {
  const result = spawnSync('node', [cliPath, 'inspect', ...args], {
    env: {
      ...process.env,
      LOG_FILE: '',
      KB_LOG_FORMAT: 'text',
      KNOWLEDGE_BASES_ROOT_DIR: kbRoot,
      FAISS_INDEX_PATH: faissPath,
      EXTRACTION_TEXT_CACHE_DIR: path.join(tempDir, 'extraction-cache'),
      KB_CONTEXTUAL_RETRIEVAL: '',
      KB_LLM_FAKE: '',
      KB_INGEST_SECRET_SCAN: '',
      KB_CHUNK_SIZE: '80',
      KB_CHUNK_OVERLAP: '0',
      ...extraEnv,
    },
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return {
    code: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('kb inspect', () => {
  it('emits chunking diagnostics for a KB-relative path as JSON', () => {
    const result = runInspect(['alpha/docs/note.md', '--format=json']);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body).toMatchObject({
      schema_version: 'kb.inspect.v1',
      knowledgeBase: 'alpha',
      relativePath: 'alpha/docs/note.md',
      read_only: true,
      splitter: {
        type: 'markdown',
        chunk_size: 80,
        chunk_overlap: 0,
      },
      secret_scan: {
        verdict: 'disabled',
      },
      quarantine: {
        present: false,
      },
      contextual_preface: {
        generation_skipped: true,
        sidecar_exists: false,
      },
    });
    expect(body.path).toBe(notePath);
    expect(body.frontmatter.tags).toEqual(['ops']);
    expect(body.frontmatter.lifted_keys).toEqual(expect.arrayContaining(['status', 'title']));
    expect(body.chunks.length).toBeGreaterThan(0);
    expect(body.chunks[0]).toEqual(expect.objectContaining({
      chunk_index: 0,
      chars: expect.any(Number),
      bytes: expect.any(Number),
      normalized_text_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
  });

  it('accepts kb:// references and local filesystem paths inside the KB root', () => {
    const uriResult = runInspect(['kb://alpha/docs/note.md', '--json']);
    const localResult = runInspect([notePath, '--json']);

    expect(uriResult.code).toBe(0);
    expect(localResult.code).toBe(0);
    expect(JSON.parse(uriResult.stdout).relativePath).toBe('alpha/docs/note.md');
    expect(JSON.parse(localResult.stdout).relativePath).toBe('alpha/docs/note.md');
  });

  it('reports markdown splitter for .markdown files and keeps .ipynb inspection read-only (#1351)', async () => {
    const markdownPath = path.join(path.dirname(notePath), 'guide.markdown');
    await fsp.writeFile(markdownPath, '# Heading\n\nBody paragraph.\n', 'utf-8');
    const mdRes = runInspect(['alpha/docs/guide.markdown', '--json']);
    expect(mdRes.code).toBe(0);
    expect(JSON.parse(mdRes.stdout).splitter.type).toBe('markdown');

    const ipynbPath = path.join(path.dirname(notePath), 'nb.ipynb');
    await fsp.writeFile(
      ipynbPath,
      JSON.stringify({ nbformat: 4, cells: [{ cell_type: 'markdown', source: ['# Hi'] }] }),
      'utf-8',
    );
    const cacheDir = path.join(path.dirname(notePath), '..', '..', '..', 'inspect-ipynb-cache');
    const nbRes = runInspect(['alpha/docs/nb.ipynb', '--json'], {
      EXTRACTION_TEXT_CACHE_DIR: cacheDir,
    });
    expect(nbRes.code).toBe(0);
    expect(JSON.parse(nbRes.stdout).loader.extraction_cache).toMatchObject({
      applies: true,
      may_write_on_miss: false,
    });
    await expect(fsp.readdir(cacheDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports secret-detected files as an inspect verdict instead of crashing', async () => {
    await fsp.writeFile(notePath, [
      '# Secret fixture',
      '',
      'token=abcDEF1234567890abcDEF1234567890',
    ].join('\n'), 'utf-8');

    const result = runInspect(['alpha/docs/note.md', '--json'], {
      KB_INGEST_SECRET_SCAN: 'on',
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.secret_scan).toMatchObject({
      enabled: true,
      verdict: 'secret_detected',
      error_code: 'KB_INGEST_SECRET_DETECTED',
      // #1125: inspect mirrors ingest's whole-body pass, so a secret that
      // fits in one chunk is now reported at both 'chunk' and 'file'.
      locations: ['chunk', 'file'],
    });
    expect(body.secret_scan.categories).toContain('key_value_secret');
  });

  it('reports a secret torn across a chunk boundary via the whole-body pass (#1125)', async () => {
    // A 103-char JWT with no separators; at chunk size 50 the splitter tears
    // it so no single chunk matches the jwt pattern. Only the whole-body
    // 'file' pass can flag it — if cli-inspect dropped that pass this would
    // report "clean", diverging from what ingest actually quarantines.
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.vJ8eQhVZl2w5uXqO78Fpm_4ZcYc8-Ma5zJ5PpQ'; // pragma: allowlist secret gitleaks:allow
    await fsp.writeFile(notePath, jwt, 'utf-8');

    const result = runInspect(['alpha/docs/note.md', '--json'], {
      KB_INGEST_SECRET_SCAN: 'on',
      KB_CHUNK_SIZE: '50',
      KB_CHUNK_OVERLAP: '0',
    });

    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.secret_scan).toMatchObject({
      enabled: true,
      verdict: 'secret_detected',
      error_code: 'KB_INGEST_SECRET_DETECTED',
    });
    expect(body.secret_scan.categories).toContain('jwt');
    expect(body.secret_scan.locations).toContain('file');
  });

  it('reads quarantine state without mutating it', async () => {
    const source = await fsp.readFile(notePath);
    const sourceSha = crypto.createHash('sha256').update(source).digest('hex');
    const manifestDir = path.join(kbRoot, 'alpha', '.index');
    await fsp.mkdir(manifestDir, { recursive: true });
    const record = {
      schema_version: 'ingest-quarantine.v1',
      reason: 'secret_detected',
      relative_path: 'docs/note.md',
      source_sha256: sourceSha,
      error_category: 'secret_detected',
      error_code: 'KB_INGEST_SECRET_DETECTED',
      error_fingerprint: `sha256:${'a'.repeat(64)}`,
      first_seen_at: '2026-06-13T10:00:00.000Z',
      last_attempted_at: '2026-06-13T10:00:00.000Z',
      retry_count: 1,
      next_retry_at: '2026-06-13T11:00:00.000Z',
      ack: false,
      dead_lettered_at: null,
      message: 'secret-like content detected in alpha/docs/note.md',
    };
    await fsp.writeFile(path.join(manifestDir, 'quarantine.jsonl'), `${JSON.stringify(record)}\n`, 'utf-8');

    const result = runInspect(['alpha/docs/note.md', '--json']);

    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.quarantine).toMatchObject({
      present: true,
      source_sha256_matches: true,
      record: {
        relative_path: 'docs/note.md',
        error_category: 'secret_detected',
      },
    });
    await expect(fsp.readFile(path.join(manifestDir, 'quarantine.jsonl'), 'utf-8'))
      .resolves.toBe(`${JSON.stringify(record)}\n`);
  });

  it('reports model-scoped provider records separately from the KB-wide record (#1258)', async () => {
    const manifestDir = path.join(kbRoot, 'alpha', '.index');
    await fsp.mkdir(manifestDir, { recursive: true });
    const record = {
      schema_version: 'ingest-quarantine.v1',
      relative_path: 'docs/note.md',
      model_id: 'openai__candidate',
      source_sha256: null,
      error_category: 'provider',
      error_code: 'PROVIDER_TIMEOUT',
      error_fingerprint: `sha256:${'b'.repeat(64)}`,
      first_seen_at: '2026-06-13T10:00:00.000Z',
      last_attempted_at: '2026-06-13T10:00:00.000Z',
      retry_count: 1,
      next_retry_at: '2026-06-13T11:00:00.000Z',
      ack: false,
      dead_lettered_at: null,
      message: 'embedding provider timed out',
    };
    await fsp.writeFile(path.join(manifestDir, 'quarantine.jsonl'), `${JSON.stringify(record)}\n`, 'utf-8');

    const result = runInspect(['alpha/docs/note.md', '--json']);

    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.quarantine).toMatchObject({
      present: false,
      record: null,
      model_records: [{ model_id: 'openai__candidate', error_code: 'PROVIDER_TIMEOUT' }],
    });
  });

  it('does not generate contextual-preface sidecars during inspection', async () => {
    const result = runInspect(['alpha/docs/note.md', '--json'], {
      KB_CONTEXTUAL_RETRIEVAL: 'on',
      KB_LLM_FAKE: '1',
    });

    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.contextual_preface).toMatchObject({
      enabled: true,
      generation_skipped: true,
      sidecar_exists: false,
    });
    await expect(fsp.stat(path.join(faissPath, '.contextual-prefaces')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('loads cache-backed formats without writing extracted-text cache misses', async () => {
    const csvPath = path.join(kbRoot, 'alpha', 'docs', 'table.csv');
    await fsp.writeFile(csvPath, 'name,value\nqueue,42\nworker,7\n', 'utf-8');

    const result = runInspect(['alpha/docs/table.csv', '--json']);

    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, any>;
    expect(body.loader.extraction_cache).toMatchObject({
      applies: true,
      may_write_on_miss: false,
      entry_count_before: 0,
      entry_count_after: 0,
      changed_during_inspect: false,
    });
    await expect(fsp.stat(path.join(tempDir, 'extraction-cache')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('computes non-null boundaries for overlapping chunks (#1611)', async () => {
    const overlapNote = path.join(kbRoot, 'alpha', 'docs', 'overlap.md');
    await fsp.writeFile(
      overlapNote,
      Array.from({ length: 12 }, (_, i) => `Sentence number ${i} carries unique wording alpha${i} beta${i}.`).join(' '),
      'utf-8',
    );
    const result = runInspect(['alpha/docs/overlap.md', '--json'], {
      KB_CHUNK_SIZE: '140',
      KB_CHUNK_OVERLAP: '50',
    });
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as {
      chunks: Array<{ start_char: number | null; end_char: number | null; lines: object | null }>;
    };
    expect(body.chunks.length).toBeGreaterThan(2);
    expect(body.chunks.every((c) => c.start_char !== null && c.end_char !== null && c.lines !== null)).toBe(true);
  });
});
