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
    const release = await properLockfile.lock(faissDir, { lockfilePath: lockPath });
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
});
