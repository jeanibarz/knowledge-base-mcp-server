import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';

const originalEnv = {
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
  EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER,
};

describe('layout-bootstrap (#1351)', () => {
  let tempDir: string;
  let faissDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-layout-bootstrap-'));
    faissDir = path.join(tempDir, '.faiss');
    await fsp.mkdir(faissDir, { recursive: true });
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
  });

  afterEach(async () => {
    if (originalEnv.FAISS_INDEX_PATH === undefined) delete process.env.FAISS_INDEX_PATH;
    else process.env.FAISS_INDEX_PATH = originalEnv.FAISS_INDEX_PATH;
    if (originalEnv.EMBEDDING_PROVIDER === undefined) delete process.env.EMBEDDING_PROVIDER;
    else process.env.EMBEDDING_PROVIDER = originalEnv.EMBEDDING_PROVIDER;
    jest.resetModules();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it('clears the cached bootstrap promise on rejection so a subsequent retry succeeds', async () => {
    // 0.2.x layout missing model_name.txt -> first call rejects with MigrationRefusedError.
    const oldIndexDir = path.join(faissDir, 'faiss.index');
    await fsp.mkdir(oldIndexDir, { recursive: true });
    await fsp.writeFile(path.join(oldIndexDir, 'faiss.index'), 'legacy-bytes');

    jest.resetModules();
    const { bootstrapLayout, MigrationRefusedError } = await import('./layout-bootstrap.js');

    await expect(bootstrapLayout()).rejects.toBeInstanceOf(MigrationRefusedError);

    // Operator repairs the missing model_name.txt; a retry in the same process must succeed.
    await fsp.writeFile(path.join(faissDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    await expect(bootstrapLayout()).resolves.toBeUndefined();

    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(migratedId);
    expect(await fsp.readFile(path.join(faissDir, 'models', migratedId, 'model_name.txt'), 'utf-8'))
      .toBe('BAAI/bge-small-en-v1.5');
  });

  it('does not delete root model_name.txt on lock-fallthrough while a peer holds .kb-migration.lock', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(targetDir, { recursive: true });
    const oldModelFile = path.join(faissDir, 'model_name.txt');
    await fsp.writeFile(oldModelFile, 'BAAI/bge-small-en-v1.5');
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), modelId);

    const lockPath = path.join(faissDir, '.kb-migration.lock');
    const targetPath = path.join(faissDir, '.kb-migration.lock.target');
    await fsp.mkdir(targetPath, { recursive: true });
    const release = await properLockfile.lock(targetPath, { lockfilePath: lockPath });
    try {
      jest.resetModules();
      const { bootstrapLayout } = await import('./layout-bootstrap.js');
      await bootstrapLayout();

      // Without holding .kb-migration.lock, straggler cleanup must NOT run.
      expect(await fsp.readFile(oldModelFile, 'utf-8')).toBe('BAAI/bge-small-en-v1.5');
    } finally {
      await release();
    }
  });

  it('keeps root model_name.txt when models/ exists but active.txt or target model_name.txt is missing', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(targetDir, { recursive: true });
    const oldModelFile = path.join(faissDir, 'model_name.txt');
    await fsp.writeFile(oldModelFile, 'BAAI/bge-small-en-v1.5');

    // Case 1: neither active.txt nor target model_name.txt exists (mid-migration crash).
    jest.resetModules();
    let mod = await import('./layout-bootstrap.js');
    await mod.bootstrapLayout();
    expect(await fsp.readFile(oldModelFile, 'utf-8')).toBe('BAAI/bge-small-en-v1.5');

    // Case 2: active.txt exists, but target model_name.txt is still missing.
    await fsp.writeFile(path.join(faissDir, 'active.txt'), modelId);
    mod.__resetBootstrapForTests();
    await mod.bootstrapLayout();
    expect(await fsp.readFile(oldModelFile, 'utf-8')).toBe('BAAI/bge-small-en-v1.5');

    // Case 3: once active.txt AND target model_name.txt exist while holding lock, straggler is removed.
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    jest.resetModules();
    mod = await import('./layout-bootstrap.js');
    await mod.bootstrapLayout();
    await expect(fsp.access(oldModelFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a traversal EMBEDDING_PROVIDER before creating directories or moving the legacy index (#1498)', async () => {
    const oldIndexDir = path.join(faissDir, 'faiss.index');
    const oldModelFile = path.join(faissDir, 'model_name.txt');
    const escapedDir = path.join(tempDir, 'escaped-dir__my-model');
    await fsp.mkdir(oldIndexDir, { recursive: true });
    await fsp.writeFile(path.join(oldIndexDir, 'faiss.index'), 'legacy-bytes');
    await fsp.writeFile(oldModelFile, 'my-model');
    process.env.EMBEDDING_PROVIDER = '../../escaped-dir';

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    const { InvalidModelIdError } = await import('./model-id.js');

    await expect(bootstrapLayout()).rejects.toBeInstanceOf(InvalidModelIdError);
    expect(await fsp.readFile(path.join(oldIndexDir, 'faiss.index'), 'utf-8')).toBe('legacy-bytes');
    expect(await fsp.readFile(oldModelFile, 'utf-8')).toBe('my-model');
    await expect(fsp.access(escapedDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(path.join(faissDir, 'models'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not collide in proper-lockfile when withWriteLock(FAISS_INDEX_PATH) overlaps bootstrapLayout (#1546)', async () => {
    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    const { withWriteLock, writeLockPathFor } = await import('./write-lock.js');
    const writeLockPath = writeLockPathFor(faissDir);
    const migrationLockPath = path.join(faissDir, '.kb-migration.lock');

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      await withWriteLock(faissDir, async () => {
        // Hold withWriteLock across the 5s proper-lockfile update interval while
        // acquiring and releasing the migration lock in the middle. Pre-fix, both
        // shared locks[FAISS_INDEX_PATH], so releasing bootstrapLayout deleted the
        // map entry and the subsequent updateLock tick threw TypeError.
        await bootstrapLayout();
        await new Promise((resolve) => setTimeout(resolve, 5_500));
      });
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    expect(uncaught).toEqual([]);
    await expect(fsp.stat(writeLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(migrationLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 15_000);

  it('defaults empty or whitespace EMBEDDING_PROVIDER to huggingface during migration (#1568)', async () => {
    const oldIndexDir = path.join(faissDir, 'faiss.index');
    await fsp.mkdir(oldIndexDir, { recursive: true });
    await fsp.writeFile(path.join(oldIndexDir, 'faiss.index'), 'legacy-bytes');
    await fsp.writeFile(path.join(faissDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    process.env.EMBEDDING_PROVIDER = '   ';

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await bootstrapLayout();

    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(migratedId);
    expect(await fsp.readFile(path.join(faissDir, 'models', migratedId, 'model_name.txt'), 'utf-8'))
      .toBe('BAAI/bge-small-en-v1.5');
  });

  it('completes an interrupted migration on retry after models/<id> was already created (#1568)', async () => {
    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    const oldIndexDir = path.join(faissDir, 'faiss.index');
    const oldModelFile = path.join(faissDir, 'model_name.txt');
    const targetDir = path.join(faissDir, 'models', migratedId);
    const blockingDir = path.join(targetDir, 'faiss.index');
    await fsp.mkdir(oldIndexDir, { recursive: true });
    await fsp.writeFile(path.join(oldIndexDir, 'faiss.index'), 'legacy-bytes');
    await fsp.writeFile(oldModelFile, 'BAAI/bge-small-en-v1.5');
    // Seed a non-empty target directory so the first rename fails after mkdir(models/<id>).
    await fsp.mkdir(blockingDir, { recursive: true });
    await fsp.writeFile(path.join(blockingDir, 'blocker'), 'x');

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).rejects.toThrow();
    await expect(fsp.access(path.join(faissDir, 'active.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Clear the blocker and retry: must finish moving faiss.index, model_name.txt, and writing active.txt.
    await fsp.rm(blockingDir, { recursive: true, force: true });
    await expect(bootstrapLayout()).resolves.toBeUndefined();
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(migratedId);
    expect(await fsp.readFile(path.join(targetDir, 'faiss.index', 'faiss.index'), 'utf-8'))
      .toBe('legacy-bytes');
    expect(await fsp.readFile(path.join(targetDir, 'model_name.txt'), 'utf-8'))
      .toBe('BAAI/bge-small-en-v1.5');
  });

  it('finalizes model_name.txt and active.txt when a prior crash already moved faiss.index (#1568)', async () => {
    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', migratedId);
    await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
    await fsp.writeFile(path.join(targetDir, 'faiss.index', 'faiss.index'), 'legacy-bytes');
    await fsp.writeFile(path.join(faissDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).resolves.toBeUndefined();
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(migratedId);
    expect(await fsp.readFile(path.join(targetDir, 'model_name.txt'), 'utf-8'))
      .toBe('BAAI/bge-small-en-v1.5');
  });

  it('does not race or throw on lock-fallthrough when models/ exists without active.txt (#1568)', async () => {
    const oldIndexDir = path.join(faissDir, 'faiss.index');
    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    await fsp.mkdir(oldIndexDir, { recursive: true });
    await fsp.mkdir(path.join(faissDir, 'models', migratedId), { recursive: true });

    const lockPath = path.join(faissDir, '.kb-migration.lock');
    const targetPath = path.join(faissDir, '.kb-migration.lock.target');
    await fsp.mkdir(targetPath, { recursive: true });
    const release = await properLockfile.lock(targetPath, { lockfilePath: lockPath });
    try {
      jest.resetModules();
      const { bootstrapLayout } = await import('./layout-bootstrap.js');
      await expect(bootstrapLayout()).resolves.toBeUndefined();
    } finally {
      await release();
    }
  });

  it('does not read active.txt when no legacy faiss.index or model_name.txt exists (#1568)', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    await fsp.mkdir(path.join(faissDir, 'models', modelId), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', modelId, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    // Unreadable directory active.txt must be left for callers (e.g. kb models list/remove).
    await fsp.mkdir(path.join(faissDir, 'active.txt'));

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).resolves.toBeUndefined();
  });

  it('restores active.txt when a prior crash moved both root files into a single models/<id>/ (#1581)', async () => {
    const migratedId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', migratedId);
    await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
    await fsp.writeFile(path.join(targetDir, 'faiss.index', 'faiss.index'), 'legacy-bytes');
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).resolves.toBeUndefined();
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(migratedId);
  });

  it('refuses to guess active.txt when multiple models/<id>/ exist without active.txt (#1581)', async () => {
    for (const [id, name] of [
      ['huggingface__BAAI-bge-small-en-v1.5', 'BAAI/bge-small-en-v1.5'],
      ['ollama__nomic-embed-text', 'nomic-embed-text'],
    ] as const) {
      const targetDir = path.join(faissDir, 'models', id);
      await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
      await fsp.writeFile(path.join(targetDir, 'model_name.txt'), name);
    }

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).resolves.toBeUndefined();
    await expect(fsp.access(path.join(faissDir, 'active.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not write active.txt when the sole model has an .adding sentinel or no legacy faiss.index (#1581)', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    await fsp.writeFile(path.join(targetDir, '.adding'), String(process.pid));

    jest.resetModules();
    let mod = await import('./layout-bootstrap.js');
    await expect(mod.bootstrapLayout()).resolves.toBeUndefined();
    await expect(fsp.access(path.join(faissDir, 'active.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    await fsp.unlink(path.join(targetDir, '.adding'));
    await fsp.rm(path.join(targetDir, 'faiss.index'), { recursive: true, force: true });
    mod.__resetBootstrapForTests();
    await expect(mod.bootstrapLayout()).resolves.toBeUndefined();
    await expect(fsp.access(path.join(faissDir, 'active.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('leaves an existing active.txt untouched even when a sole legacy model dir exists (#1581)', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');
    // An unreadable directory active.txt must remain untouched (lstat sees it exists).
    const activePath = path.join(faissDir, 'active.txt');
    await fsp.mkdir(activePath);

    jest.resetModules();
    const { bootstrapLayout } = await import('./layout-bootstrap.js');
    await expect(bootstrapLayout()).resolves.toBeUndefined();
    expect((await fsp.lstat(activePath)).isDirectory()).toBe(true);
  });

  it('does not write active.txt on lock-fallthrough when a peer holds .kb-migration.lock (#1581)', async () => {
    const modelId = 'huggingface__BAAI-bge-small-en-v1.5';
    const targetDir = path.join(faissDir, 'models', modelId);
    await fsp.mkdir(path.join(targetDir, 'faiss.index'), { recursive: true });
    await fsp.writeFile(path.join(targetDir, 'model_name.txt'), 'BAAI/bge-small-en-v1.5');

    const lockPath = path.join(faissDir, '.kb-migration.lock');
    const targetPath = path.join(faissDir, '.kb-migration.lock.target');
    await fsp.mkdir(targetPath, { recursive: true });
    const release = await properLockfile.lock(targetPath, { lockfilePath: lockPath });
    try {
      jest.resetModules();
      const { bootstrapLayout } = await import('./layout-bootstrap.js');
      await expect(bootstrapLayout()).resolves.toBeUndefined();
      await expect(fsp.access(path.join(faissDir, 'active.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await release();
    }
  });
});
