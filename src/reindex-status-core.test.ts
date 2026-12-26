import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { spawn, type ChildProcess } from 'child_process';
import * as fsp from 'fs/promises';
import fsDefault from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// FAISS_INDEX_PATH is read at module load, so every test resets modules and
// imports the SUT after pointing the env at a temp dir.
const originalEnv = {
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
  KNOWLEDGE_BASES_ROOT_DIR: process.env.KNOWLEDGE_BASES_ROOT_DIR,
  KB_CONTEXTUAL_RETRIEVAL: process.env.KB_CONTEXTUAL_RETRIEVAL,
  KB_LOG_FORMAT: process.env.KB_LOG_FORMAT,
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('computeReindexStatus (RFC 022 M3)', () => {
  let tempDir: string;
  let faissDir: string;
  let modelDir: string;
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-reindex-status-'));
    faissDir = path.join(tempDir, 'faiss');
    modelDir = path.join(faissDir, 'models', 'fake__test');
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.mkdir(path.join(tempDir, 'kbs', 'notes'), { recursive: true });
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.KNOWLEDGE_BASES_ROOT_DIR = path.join(tempDir, 'kbs');
    process.env.KB_LOG_FORMAT = 'text';
    delete process.env.KB_CONTEXTUAL_RETRIEVAL;
    jest.resetModules();
  });

  afterEach(async () => {
    await Promise.all(
      children.splice(0).map(async (child) => {
        if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
          const exited = new Promise<void>((resolve) => {
            child.once('exit', () => resolve());
          });
          child.kill('SIGKILL');
          let timer: ReturnType<typeof setTimeout> | undefined;
          const guard = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2_000);
            timer.unref();
          });
          try {
            await Promise.race([exited, guard]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
        child.unref();
      }),
    );
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  async function status(overrides: Record<string, unknown> = {}): Promise<any> {
    const { computeReindexStatus } = await import('./reindex-status-core.js');
    return computeReindexStatus({
      modelId: 'fake__test',
      modelDir,
      mutationRefresh: { refreshing: false, pending: false },
      ...overrides,
    } as any);
  }

  /** Every file under tempDir with its content and mtime, to prove a call is read-only. */
  async function snapshotTree(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out[`${full}/`] = String((await fsp.stat(full)).mtimeMs);
          await walk(full);
        } else {
          const st = await fsp.stat(full);
          out[full] = `${st.mtimeMs}:${await fsp.readFile(full, 'utf-8')}`;
        }
      }
    };
    await walk(tempDir);
    return out;
  }

  function spawnSleeper(): number {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    children.push(child);
    return child.pid!;
  }

  it('reports an idle model: no lock, no run, no refresh, no summary', async () => {
    const result = await status();
    expect(result.schema_version).toBe('reindex-status.v1');
    expect(result.model_id).toBe('fake__test');
    expect(result.write_lock).toEqual({ held: false, holder: null });
    expect(result.reindex_run).toBeNull();
    expect(result.mutation_refresh).toEqual({ refreshing: false, pending: false, state: 'idle' });
    expect(result.last_index_update).toBeNull();
    expect(result.contextual_progress).toBeNull();
  });

  it('reports a lock held by a foreign process with a sanitized owner', async () => {
    const pid = spawnSleeper();
    const startedAt = new Date(Date.now() - 42_000);
    await fsp.mkdir(path.join(modelDir, '.kb-write.lock'));
    await fsp.writeFile(
      path.join(modelDir, '.kb-write.lock.owner.json'),
      JSON.stringify({
        pid,
        hostname: os.hostname(),
        started_at: startedAt.toString(),
        program: '/opt/secret-dir/kb-reindex',
        command: 'node kb-reindex --api-key=hunter2', // pragma: allowlist secret gitleaks:allow
      }),
    );

    const result = await status();

    expect(result.write_lock.held).toBe(true);
    const owner = result.write_lock.holder.owner;
    expect(owner).toMatchObject({ pid, command: 'kb-reindex', pid_alive: true });
    expect(owner.started_at).toBe(startedAt.toISOString().replace(/\.\d+Z$/, '.000Z'));
    expect(owner.held_for_seconds).toBeGreaterThanOrEqual(41);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('secret-dir');
  });

  it('does not treat an abandoned lock directory with a stale heartbeat as held', async () => {
    const lockDir = path.join(modelDir, '.kb-write.lock');
    await fsp.mkdir(lockDir);
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lockDir, old, old);
    expect((await status()).write_lock.held).toBe(false);
  });

  it('reports a pending background mutation refresh', async () => {
    expect((await status({ mutationRefresh: { refreshing: true, pending: false } })).mutation_refresh)
      .toEqual({ refreshing: true, pending: false, state: 'refreshing' });
    expect((await status({ mutationRefresh: { refreshing: true, pending: true } })).mutation_refresh)
      .toEqual({ refreshing: true, pending: true, state: 'refreshing_with_pending' });
  });

  it('reports a live reindex run and the last index update summary without echoing warning messages', async () => {
    await fsp.writeFile(
      path.join(faissDir, '.reindex.run.json'),
      JSON.stringify({
        schema_version: 'reindex-run.v1',
        pid: process.pid,
        started_at: new Date(Date.now() - 7_000).toISOString(),
        kbs_in_scope: ['notes'],
        hostname: os.hostname(),
      }),
    );
    const result = await status({
      lastIndexUpdate: {
        status: 'partial',
        scope: 'global',
        model_id: 'fake__test',
        started_at: '2026-01-02T03:04:05Z',
        finished_at: 'not a date',
        duration_ms: 1500,
        files_scanned: 10,
        files_changed: 3,
        files_unchanged: 7,
        files_skipped: 0,
        chunks_attempted: 9,
        chunks_added: 9,
        index_mutated: true,
        saved: true,
        sidecars_written: true,
        warning_count: 2,
        warnings: [
          { code: 'KB_REFRESH_NOT_QUIESCENT', message: '/home/user/private.md changed' },
          { code: 'KB_REFRESH_NOT_QUIESCENT', message: 'again' },
        ],
        failure_count: 0,
        failures: [],
      },
    });

    expect(result.reindex_run).toMatchObject({ pid: process.pid, kbs_in_scope: ['notes'] });
    expect(result.reindex_run.elapsed_seconds).toBeGreaterThanOrEqual(7);
    expect(result.last_index_update).toMatchObject({
      status: 'partial',
      started_at: '2026-01-02T03:04:05.000Z',
      finished_at: null,
      files_changed: 3,
      warning_count: 2,
      warning_codes: ['KB_REFRESH_NOT_QUIESCENT'],
    });
    expect(JSON.stringify(result)).not.toContain('private.md');
  });

  it('includes the contextual-preface rollup only when contextual retrieval is enabled, scoped by KB', async () => {
    process.env.KB_CONTEXTUAL_RETRIEVAL = 'on';
    await fsp.mkdir(path.join(tempDir, 'kbs', 'other'), { recursive: true });
    const scoped = await status({ knowledgeBaseName: 'notes' });
    expect(scoped.contextual_progress).toMatchObject({ files_indexed: 0, files_pending: 0 });
    expect(scoped.contextual_progress.knowledge_bases.map((k: any) => k.knowledge_base)).toEqual(['notes']);
    const all = await status();
    expect(all.contextual_progress.knowledge_bases.map((k: any) => k.knowledge_base)).toEqual(['notes', 'other']);
  });

  it('rejects traversal and unknown knowledge_base_name with KB_NOT_FOUND (no zero row)', async () => {
    process.env.KB_CONTEXTUAL_RETRIEVAL = 'on';
    await fsp.mkdir(path.join(tempDir, 'outside', 'sub'), { recursive: true });
    for (const name of ['../outside/sub', 'missing-kb', '/etc']) {
      await expect(status({ knowledgeBaseName: name })).rejects.toMatchObject({ code: 'KB_NOT_FOUND' });
    }
  });

  it('caps the KB list, flags truncation and keeps totals over every KB', async () => {
    process.env.KB_CONTEXTUAL_RETRIEVAL = 'on';
    for (let i = 0; i < 35; i += 1) {
      await fsp.mkdir(path.join(tempDir, 'kbs', `kb-${String(i).padStart(2, '0')}`), { recursive: true });
    }
    const progress = (await status()).contextual_progress;
    expect(progress.truncated).toBe(true);
    expect(progress.knowledge_base_count).toBe(36);
    expect(progress.knowledge_bases).toHaveLength(32);
    const scoped = (await status({ knowledgeBaseName: 'notes' })).contextual_progress;
    expect(scoped).toMatchObject({ truncated: false, knowledge_base_count: 1 });
  });

  it('reads only the scoped KB sidecars', async () => {
    process.env.KB_CONTEXTUAL_RETRIEVAL = 'on';
    const { readContextualSidecarStatuses } = await import('./contextual-preface.js');
    const readdir = jest.spyOn(fsDefault, 'readdir');
    await readContextualSidecarStatuses(['notes']);
    const walked = readdir.mock.calls.map((c) => String(c[0]));
    expect(walked.some((p) => p.endsWith(`${path.sep}.contextual-prefaces`))).toBe(true);
    expect(walked.filter((p) => p.includes(`.contextual-prefaces${path.sep}`) && !p.endsWith(`${path.sep}notes`))).toEqual([]);
    readdir.mockRestore();
  });

  it('falls back to the persisted summary on disk, and reports the holder without the duplicated reindex run', async () => {
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    const persisted = {
      status: 'ok', scope: null, model_id: 'fake__test', started_at: null, finished_at: null,
      duration_ms: 5, files_scanned: 1, files_changed: 1, files_unchanged: 0, files_skipped: 0,
      chunks_attempted: 1, chunks_added: 1, index_mutated: true, saved: true, sidecars_written: true,
      warning_count: 0, warnings: [], failure_count: 0, failures: [],
    };
    const spy = jest.spyOn(FaissIndexManager, 'readPersistedIndexUpdateSummary').mockResolvedValue(persisted as any);
    const result = await status();
    expect(spy).toHaveBeenCalledWith('fake__test');
    expect(result.last_index_update).toMatchObject({ status: 'ok', files_changed: 1 });
    spy.mockRestore();
  });

  it('prefers a newer persisted summary on disk over an older cached in-process summary', async () => {
    const { FaissIndexManager } = await import('./FaissIndexManager.js');
    const cached = {
      status: 'ok', scope: 'global', model_id: 'fake__test',
      started_at: '2026-01-01T10:00:00.000Z', finished_at: '2026-01-01T10:01:00.000Z',
      duration_ms: 60_000, files_scanned: 5, files_changed: 1, files_unchanged: 4, files_skipped: 0,
      chunks_attempted: 2, chunks_added: 2, index_mutated: true, saved: true, sidecars_written: true,
      warning_count: 0, warnings: [], failure_count: 0, failures: [],
    };
    const newerPersisted = {
      ...cached,
      started_at: '2026-01-01T10:05:00.000Z',
      finished_at: '2026-01-01T10:15:00.000Z',
      files_scanned: 20,
      files_changed: 12,
      chunks_added: 40,
    };
    const spy = jest.spyOn(FaissIndexManager, 'readPersistedIndexUpdateSummary')
      .mockResolvedValueOnce(newerPersisted as any);
    const newerResult = await status({ lastIndexUpdate: cached });
    expect(newerResult.last_index_update).toMatchObject({
      finished_at: '2026-01-01T10:15:00.000Z',
      files_changed: 12,
      chunks_added: 40,
    });

    const olderPersisted = {
      ...cached,
      started_at: '2026-01-01T09:00:00.000Z',
      finished_at: '2026-01-01T09:01:00.000Z',
      files_changed: 99,
    };
    spy.mockResolvedValueOnce(olderPersisted as any);
    const cachedWins = await status({ lastIndexUpdate: cached });
    expect(cachedWins.last_index_update).toMatchObject({
      finished_at: '2026-01-01T10:01:00.000Z',
      files_changed: 1,
    });
    spy.mockRestore();
  });

  it('modifies no files, and leaves a dead reindex run-state file in place', async () => {
    process.env.KB_CONTEXTUAL_RETRIEVAL = 'on';
    const deadPid = spawnSleeper();
    children[0].kill('SIGKILL');
    await new Promise((resolve) => children[0].once('exit', resolve));
    const runFile = path.join(faissDir, '.reindex.run.json');
    await fsp.writeFile(
      runFile,
      JSON.stringify({
        schema_version: 'reindex-run.v1',
        pid: deadPid,
        started_at: new Date().toISOString(),
        kbs_in_scope: ['notes'],
        hostname: os.hostname(),
      }),
    );
    await fsp.writeFile(path.join(modelDir, '.kb-write.lock.owner.json'), JSON.stringify({ pid: deadPid }));
    await fsp.mkdir(path.join(modelDir, '.kb-write.lock'));
    const before = await snapshotTree();

    const result = await status();

    expect(result.reindex_run).toBeNull();
    expect(result.write_lock.holder.owner.pid_alive).toBe(false);
    expect(await snapshotTree()).toEqual(before);
    await expect(fsp.stat(runFile)).resolves.toBeDefined();
    await expect(fsp.stat(path.join(faissDir, '.reindex.progress.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
