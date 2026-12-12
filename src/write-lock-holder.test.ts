import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { FaissIndexManager } from './FaissIndexManager.js';
import type { DocumentMutationHandlerContext } from './mcp-document-mutations.js';

// FAISS_INDEX_PATH is read at module load, so every test resets modules and
// imports the SUT after pointing the env at a temp dir.
const originalEnv = {
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
  KB_LOG_FORMAT: process.env.KB_LOG_FORMAT,
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('write-lock holder reporting (RFC 022 M0)', () => {
  let tempDir: string;
  let modelDir: string;
  let kbRoot: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-lock-holder-'));
    modelDir = path.join(tempDir, 'faiss', 'models', 'fake__test');
    kbRoot = path.join(tempDir, 'kbs');
    await fsp.mkdir(path.join(kbRoot, 'notes'), { recursive: true });
    process.env.FAISS_INDEX_PATH = path.join(tempDir, 'faiss');
    process.env.KB_LOG_FORMAT = 'text';
    jest.resetModules();
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function context(manager: FaissIndexManager): DocumentMutationHandlerContext {
    return {
      knowledgeBasesRootDir: kbRoot,
      getActiveManagerForMutation: async () => manager,
      withCanonicalTool: async <T extends CallToolResult>(
        _base: unknown,
        operation: () => Promise<T>,
      ): Promise<T> => operation(),
      scheduleBackgroundRefresh: () => 'queued',
    };
  }

  function errorOf(result: CallToolResult): any {
    expect(result.isError).toBe(true);
    const content = result.content[0];
    if (content.type !== 'text') throw new Error('expected text content');
    return JSON.parse(content.text).error;
  }

  async function writeRunState(startedAt: string, extra: Record<string, unknown> = {}): Promise<void> {
    await fsp.mkdir(process.env.FAISS_INDEX_PATH!, { recursive: true });
    await fsp.writeFile(
      path.join(process.env.FAISS_INDEX_PATH!, '.reindex.run.json'),
      JSON.stringify({
        schema_version: 'reindex-run.v1',
        pid: process.pid,
        started_at: startedAt,
        kbs_in_scope: ['notes'],
        hostname: os.hostname(),
        ...extra,
      }),
    );
  }

  it('reduces a recorded program path to its basename and never surfaces the command', async () => {
    const { readWriteLockHolder } = await import('./write-lock-holder.js');
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.writeFile(
      path.join(modelDir, '.kb-write.lock.owner.json'),
      JSON.stringify({
        pid: process.pid,
        started_at: new Date().toISOString(),
        program: '/opt/private/dir/kb-reindex',
        command: 'node /opt/private/dir/kb-reindex --token=abc', // pragma: allowlist secret gitleaks:allow
      }),
    );
    const holder = await readWriteLockHolder(modelDir);
    expect(holder?.owner?.command).toBe('kb-reindex');
    expect(JSON.stringify(holder)).not.toContain('private');
    expect(JSON.stringify(holder)).not.toContain('--token');
  });

  it('add_document, delete_document and delete_document wait:true report the live lock owner and reindex run while the lock is held', async () => {
    const { withWriteLock } = await import('./write-lock.js');
    const { handleAddDocument, handleDeleteDocument } = await import('./mcp-document-mutations.js');
    const updateIndex = jest.fn(async () => undefined);
    const manager = { modelDir, updateIndex } as unknown as FaissIndexManager;
    await writeRunState(new Date(Date.now() - 5_000).toISOString());
    await fsp.writeFile(path.join(kbRoot, 'notes', 'gone.md'), 'bye');

    let releaseHolder!: () => void;
    const held = new Promise<void>((resolve) => { releaseHolder = resolve; });
    let lockAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => { lockAcquired = resolve; });
    const holder = withWriteLock(modelDir, async () => {
      lockAcquired();
      await held;
    });
    await acquired;

    const payloadOf = (result: CallToolResult): any => {
      expect(result.isError).not.toBe(true);
      const content = result.content[0];
      if (content.type !== 'text') throw new Error('expected text content');
      return JSON.parse(content.text);
    };
    const expectHolder = (lockHolder: any): void => {
      expect(lockHolder.owner).toMatchObject({
        pid: process.pid,
        pid_alive: true,
      });
      expect(typeof lockHolder.owner.command).toBe('string');
      expect(lockHolder.owner.held_for_seconds).toBeGreaterThanOrEqual(0);
      expect(lockHolder.reindex).toMatchObject({
        pid: process.pid,
        kbs_in_scope: ['notes'],
      });
      expect(lockHolder.reindex.elapsed_seconds).toBeGreaterThanOrEqual(5);
    };

    try {
      // Without `wait`, RFC 022 accepts the write and reports the holder in the success payload.
      const add = payloadOf(await handleAddDocument(
        { knowledge_base_name: 'notes', path: 'a.md', content: 'hello' },
        context(manager),
      ));
      expect(add.indexed).toBe(false);
      expectHolder(add.lock_holder);
      const del = payloadOf(await handleDeleteDocument(
        { knowledge_base_name: 'notes', path: 'gone.md' },
        context(manager),
      ));
      expect(del).toMatchObject({ deleted: true, indexed: false });
      expectHolder(del.lock_holder);
      // `wait: true` keeps the REFRESH_LOCK_BUSY failure, with the holder attached.
      await fsp.writeFile(path.join(kbRoot, 'notes', 'kept.md'), 'stay');
      const waited = errorOf(await handleDeleteDocument(
        { knowledge_base_name: 'notes', path: 'kept.md', wait: true },
        context(manager),
      ));
      expect(waited.code).toBe('REFRESH_LOCK_BUSY');
      expectHolder(waited.lock_holder);
      await expect(fsp.stat(path.join(kbRoot, 'notes', 'kept.md'))).resolves.toBeDefined();
      expect(updateIndex).not.toHaveBeenCalled();
    } finally {
      releaseHolder();
      await holder;
    }
  }, 30_000);

  it('keeps the original error shape when there is no owner file and no run-state', async () => {
    const { WriteLockContentionError } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    const { mcpErrorContent } = await import('./mcp-error-content.js');
    const err = await attachWriteLockHolder(new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    }));
    const payload = JSON.parse(mcpErrorContent(err).text);
    expect(payload.error.code).toBe('REFRESH_LOCK_BUSY');
    expect(payload.error).not.toHaveProperty('lock_holder');
  });

  it('never masks the error when the owner file or run-state is corrupt, and ignores a stale run-state', async () => {
    const { WriteLockContentionError, writeLockOwnerPathFor } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.writeFile(writeLockOwnerPathFor(modelDir), '{not json');
    await writeRunState(new Date(Date.now() - 48 * 3_600_000).toISOString());
    const err = await attachWriteLockHolder(new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    }));
    expect(err.code).toBe('REFRESH_LOCK_BUSY');
    expect(err.holder).toBeUndefined();

    await fsp.writeFile(writeLockOwnerPathFor(modelDir), JSON.stringify({ pid: 'nope' }));
    await attachWriteLockHolder(err);
    expect(err.holder).toBeUndefined();
  });

  it('surfaces an owner file whose pid is dead or from another host, without arguments or secrets', async () => {
    const { WriteLockContentionError, writeLockOwnerPathFor } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    const { mcpErrorContent } = await import('./mcp-error-content.js');
    await fsp.mkdir(modelDir, { recursive: true });
    const secret = 'sk-live-0123456789'; // pragma: allowlist secret gitleaks:allow
    await fsp.writeFile(writeLockOwnerPathFor(modelDir), JSON.stringify({
      schema_version: 'kb.write-lock-owner.v1',
      pid: 2_147_483_000,
      command: `/usr/bin/node /opt/kb/build/cli.js reindex --api-key ${secret} OPENAI_API_KEY=${secret}`,
      program: 'cli.js',
      cwd: '/home/someone/private',
      hostname: 'some-other-host',
      started_at: '2026-01-01T00:00:00.000Z',
    }));
    const err = await attachWriteLockHolder(new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    }));
    const text = mcpErrorContent(err).text;
    const owner = JSON.parse(text).error.lock_holder.owner;
    expect(owner).toMatchObject({
      pid: 2_147_483_000,
      command: 'cli.js',
      started_at: '2026-01-01T00:00:00.000Z',
      pid_alive: null,
    });
    expect(text).not.toContain(secret);
    expect(text).not.toContain('/home/someone');
    expect(text).not.toContain('some-other-host');
  });

  it('surfaces only the recorded program field, never parsing argv (space-in-path and secret fragments)', async () => {
    const { WriteLockContentionError, writeLockOwnerPathFor } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    const { mcpErrorContent } = await import('./mcp-error-content.js');
    await fsp.mkdir(modelDir, { recursive: true });
    const secret = 'sk-live-SECRET123'; // pragma: allowlist secret gitleaks:allow
    const ownerPath = writeLockOwnerPathFor(modelDir);
    const make = () => new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    });
    // New-style file: `program` is trusted, `command` is ignored.
    await fsp.writeFile(ownerPath, JSON.stringify({
      pid: process.pid,
      command: `/usr/bin/node /Users/jane doe/${secret} dir/build/index.js --token ${secret}`,
      program: 'index.js',
      started_at: new Date().toISOString(),
    }));
    let text = mcpErrorContent(await attachWriteLockHolder(make())).text;
    expect(JSON.parse(text).error.lock_holder.owner.command).toBe('index.js');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('jane');
    // Old-style file (no `program`): command is null, nothing leaks.
    await fsp.writeFile(ownerPath, JSON.stringify({
      pid: process.pid,
      command: `node ${secret}`,
      started_at: new Date().toISOString(),
    }));
    text = mcpErrorContent(await attachWriteLockHolder(make())).text;
    expect(JSON.parse(text).error.lock_holder.owner.command).toBeNull();
    expect(text).not.toContain(secret);
  });

  it('the lock writer records a program field that is a bare name', async () => {
    const { withWriteLock, writeLockOwnerPathFor } = await import('./write-lock.js');
    await withWriteLock(modelDir, async () => {
      const owner = JSON.parse(await fsp.readFile(writeLockOwnerPathFor(modelDir), 'utf-8'));
      expect(owner.program).toBe(path.basename(process.argv[1] ?? process.argv0));
      expect(owner.program).not.toContain('/');
    });
  });

  it('does not follow symlinks, block on FIFOs, or read oversized owner files', async () => {
    const { WriteLockContentionError, writeLockOwnerPathFor } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    await fsp.mkdir(modelDir, { recursive: true });
    const ownerPath = writeLockOwnerPathFor(modelDir);
    const make = () => new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    });
    const valid = JSON.stringify({ pid: process.pid, program: 'x', started_at: new Date().toISOString() });

    const target = path.join(tempDir, 'target.json');
    await fsp.writeFile(target, valid);
    await fsp.symlink(target, ownerPath);
    expect((await attachWriteLockHolder(make())).holder).toBeUndefined();
    await fsp.rm(ownerPath);

    await fsp.writeFile(ownerPath, valid + ' '.repeat(70 * 1024));
    expect((await attachWriteLockHolder(make())).holder).toBeUndefined();
    await fsp.rm(ownerPath);

    const { execFileSync } = await import('child_process');
    execFileSync('mkfifo', [ownerPath]);
    const t0 = Date.now();
    expect((await attachWriteLockHolder(make())).holder).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('normalizes timestamps and bounds echoed run-state fields, without deleting the run-state file', async () => {
    const { WriteLockContentionError } = await import('./write-lock.js');
    const { attachWriteLockHolder } = await import('./write-lock-holder.js');
    const started = new Date(Date.now() - 3_000);
    await writeRunState(started.toString(), {
      kbs_in_scope: Array.from({ length: 40 }, () => 'k'.repeat(1000)),
    });
    const err = await attachWriteLockHolder(new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    }));
    expect(err.holder?.reindex?.started_at).toBe(new Date(Date.parse(started.toString())).toISOString());
    expect(err.holder?.reindex?.kbs_in_scope).toHaveLength(32);
    expect(err.holder?.reindex?.kbs_in_scope[0]).toHaveLength(128);

    // A stale run-state is ignored but left on disk (the error path has no side effects).
    const runFile = path.join(process.env.FAISS_INDEX_PATH!, '.reindex.run.json');
    await writeRunState(new Date(Date.now() - 48 * 3_600_000).toISOString());
    expect((await attachWriteLockHolder(new WriteLockContentionError({
      resource: modelDir,
      lockPath: path.join(modelDir, '.kb-write.lock'),
      causeMessage: 'held',
    }))).holder).toBeUndefined();
    await expect(fsp.stat(runFile)).resolves.toBeTruthy();

    // Garbage timestamps are dropped, not echoed.
    const { readWriteLockHolder } = await import('./write-lock-holder.js');
    await writeRunState('not-a-date <script>');
    expect(await readWriteLockHolder(modelDir)).toBeUndefined();
  });
});
