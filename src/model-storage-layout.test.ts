import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const originalEnv = {
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
  EMBEDDING_PROVIDER: process.env.EMBEDDING_PROVIDER,
  HUGGINGFACE_MODEL_NAME: process.env.HUGGINGFACE_MODEL_NAME,
  OLLAMA_MODEL: process.env.OLLAMA_MODEL,
  OPENAI_MODEL_NAME: process.env.OPENAI_MODEL_NAME,
  KB_ACTIVE_MODEL: process.env.KB_ACTIVE_MODEL,
};

afterEach(() => {
  for (const k of Object.keys(originalEnv) as Array<keyof typeof originalEnv>) {
    const v = originalEnv[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const REGISTERED_ID = 'huggingface__BAAI-bge-small-en-v1.5';

async function seedRegistered(faissDir: string, modelId = REGISTERED_ID, modelName = 'BAAI/bge-small-en-v1.5'): Promise<void> {
  const dir = path.join(faissDir, 'models', modelId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'model_name.txt'), modelName);
}

describe('model-storage-layout: writeActiveModelAtomic / robust reader', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-active-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
    delete process.env.KB_ACTIVE_MODEL;
  });

  it('writes and reads back the active model id', async () => {
    jest.resetModules();
    const { writeActiveModelAtomic, activeFileExists } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);
    await writeActiveModelAtomic(REGISTERED_ID);
    expect(await activeFileExists()).toBe(true);
    expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe(REGISTERED_ID);
  });

  it('refuses to write an invalid model_id (would corrupt active.txt)', async () => {
    jest.resetModules();
    const { writeActiveModelAtomic } = await import('./model-storage-layout.js');
    await expect(writeActiveModelAtomic('Invalid Model')).rejects.toThrow(/invalid model_id/i);
  });

  it('stores per-model index type and defaults old models to flat', async () => {
    jest.resetModules();
    const { readStoredIndexType, writeIndexTypeAtomic } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);

    expect(await readStoredIndexType(REGISTERED_ID)).toBe('flat');

    await writeIndexTypeAtomic(REGISTERED_ID, 'sq8');
    expect(await fsp.readFile(path.join(faissDir, 'models', REGISTERED_ID, 'index-type.txt'), 'utf-8'))
      .toBe('sq8\n');
    expect(await readStoredIndexType(REGISTERED_ID)).toBe('sq8');
  });
});

describe('model-storage-layout: isRegisteredModel', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-registered-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
  });

  it('returns false when models/<id>/ is missing', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns false when model_name.txt is missing (just a directory)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    await fsp.mkdir(path.join(faissDir, 'models', REGISTERED_ID), { recursive: true });
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns false and readStoredModelName returns null when model_name.txt is empty or whitespace-only (#1568)', async () => {
    jest.resetModules();
    const { isRegisteredModel, readStoredModelName } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir, REGISTERED_ID, '   \n\t  ');
    expect(await readStoredModelName(REGISTERED_ID)).toBeNull();
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns false when .adding sentinel is present (mid-add)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);
    await fsp.writeFile(path.join(faissDir, 'models', REGISTERED_ID, '.adding'), `${process.pid}\n`);
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns true for a fully-set-up model', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(true);
  });

  it('returns false on ENOTDIR when models root is a file (#1544)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    await fsp.writeFile(path.join(faissDir, 'models'), 'not-a-directory');
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('rethrows non-ENOENT/ENOTDIR stat errors such as ELOOP (#1544)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-storage-layout.js');
    const modelsDir = path.join(faissDir, 'models');
    const modelPath = path.join(modelsDir, REGISTERED_ID);
    await fsp.mkdir(modelsDir, { recursive: true });
    await fsp.symlink(modelPath, modelPath);
    await expect(isRegisteredModel(REGISTERED_ID)).rejects.toMatchObject({ code: 'ELOOP' });
  });
});

describe('model-storage-layout: .adding sentinel + classifyIncompleteModelState', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-registered-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
  });

  it('writes and reads structured .adding sentinel metadata', async () => {
    jest.resetModules();
    const {
      buildAddingSentinelMetadata,
      readAddingSentinel,
      writeAddingSentinel,
    } = await import('./model-storage-layout.js');
    await fsp.mkdir(path.join(faissDir, 'models', REGISTERED_ID), { recursive: true });

    const metadata = buildAddingSentinelMetadata({
      modelId: REGISTERED_ID,
      provider: 'huggingface',
      modelName: 'BAAI/bge-small-en-v1.5',
      pid: 123,
      startedAt: new Date('2026-05-11T10:00:00.000Z'),
    });
    await writeAddingSentinel(metadata);

    expect(await readAddingSentinel(REGISTERED_ID)).toMatchObject({
      kind: 'metadata',
      metadata,
    });
  });

  it('classifies live, dead, legacy PID, and malformed .adding sentinels conservatively', async () => {
    jest.resetModules();
    const {
      buildAddingSentinelMetadata,
      classifyIncompleteModelState,
      writeAddingSentinel,
    } = await import('./model-storage-layout.js');

    await fsp.mkdir(path.join(faissDir, 'models', REGISTERED_ID), { recursive: true });
    await writeAddingSentinel(buildAddingSentinelMetadata({
      modelId: REGISTERED_ID,
      provider: 'huggingface',
      modelName: 'BAAI/bge-small-en-v1.5',
      pid: 123,
      startedAt: new Date('2026-05-11T10:00:00.000Z'),
    }));
    await expect(classifyIncompleteModelState(REGISTERED_ID, () => true))
      .resolves.toMatchObject({ status: 'in_progress', pid: 123, recovery_command: null });
    await expect(classifyIncompleteModelState(REGISTERED_ID, () => false))
      .resolves.toMatchObject({
        status: 'stale_interrupted',
        pid: 123,
        provider: 'huggingface',
        model_name: 'BAAI/bge-small-en-v1.5',
        recovery_command: 'kb models add huggingface BAAI/bge-small-en-v1.5 --recover --yes',
      });

    const legacyId = 'ollama__nomic-embed-text';
    await fsp.mkdir(path.join(faissDir, 'models', legacyId), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', legacyId, '.adding'), '456\n');
    await expect(classifyIncompleteModelState(legacyId, () => false))
      .resolves.toMatchObject({ status: 'stale_interrupted', pid: 456, provider: 'ollama' });

    const malformedId = 'openai__text-embedding-3-small';
    await fsp.mkdir(path.join(faissDir, 'models', malformedId), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', malformedId, '.adding'), '{not-json');
    await expect(classifyIncompleteModelState(malformedId, () => false))
      .resolves.toMatchObject({ status: 'unknown', pid: null, recovery_command: null });
  });
});

describe('model-storage-layout: resolveFaissIndexBinaryPath (HNSW-aware, #1351)', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-bin-path-'));
    process.env.FAISS_INDEX_PATH = faissDir;
  });

  afterEach(async () => {
    await fsp.rm(faissDir, { recursive: true, force: true });
  });

  it('resolves index.vN/hnsw.index for an HNSW model with index-type.txt=hnsw', async () => {
    jest.resetModules();
    const { resolveFaissIndexBinaryPath, writeIndexTypeAtomic } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);
    await writeIndexTypeAtomic(REGISTERED_ID, 'hnsw');

    const modelRoot = path.join(faissDir, 'models', REGISTERED_ID);
    const versionDir = path.join(modelRoot, 'index.v0');
    await fsp.mkdir(versionDir, { recursive: true });
    await fsp.writeFile(path.join(versionDir, 'hnsw.index'), 'hnsw-bytes');
    await fsp.symlink('index.v0', path.join(modelRoot, 'index'));

    const expected = path.join(await fsp.realpath(versionDir), 'hnsw.index');
    await expect(resolveFaissIndexBinaryPath(REGISTERED_ID)).resolves.toBe(expected);
  });

  it('falls back to hnsw.index when index-type.txt is absent', async () => {
    jest.resetModules();
    const { resolveFaissIndexBinaryPath } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);

    const modelRoot = path.join(faissDir, 'models', REGISTERED_ID);
    const versionDir = path.join(modelRoot, 'index.v1');
    await fsp.mkdir(versionDir, { recursive: true });
    await fsp.writeFile(path.join(versionDir, 'hnsw.index'), 'hnsw-bytes');
    await fsp.symlink('index.v1', path.join(modelRoot, 'index'));

    const expected = path.join(await fsp.realpath(versionDir), 'hnsw.index');
    await expect(resolveFaissIndexBinaryPath(REGISTERED_ID)).resolves.toBe(expected);
  });

  it('prefers versioned index -> index.vN/hnsw.index over stale legacy faiss.index/faiss.index when index-type.txt is absent (#1351)', async () => {
    jest.resetModules();
    const { resolveFaissIndexBinaryPath } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);

    const modelRoot = path.join(faissDir, 'models', REGISTERED_ID);
    const legacyDir = path.join(modelRoot, 'faiss.index');
    await fsp.mkdir(legacyDir, { recursive: true });
    await fsp.writeFile(path.join(legacyDir, 'faiss.index'), 'stale-legacy-bytes');

    const versionDir = path.join(modelRoot, 'index.v2');
    await fsp.mkdir(versionDir, { recursive: true });
    await fsp.writeFile(path.join(versionDir, 'hnsw.index'), 'active-hnsw-bytes');
    await fsp.symlink('index.v2', path.join(modelRoot, 'index'));

    const expected = path.join(await fsp.realpath(versionDir), 'hnsw.index');
    await expect(resolveFaissIndexBinaryPath(REGISTERED_ID)).resolves.toBe(expected);
  });

  it('resolves index.vN/faiss.index for a FAISS model and returns null when empty', async () => {
    jest.resetModules();
    const { resolveFaissIndexBinaryPath } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);

    const modelRoot = path.join(faissDir, 'models', REGISTERED_ID);
    const versionDir = path.join(modelRoot, 'index.v0');
    await fsp.mkdir(versionDir, { recursive: true });
    await fsp.symlink('index.v0', path.join(modelRoot, 'index'));

    // Empty version dir: neither faiss.index nor hnsw.index exists.
    await expect(resolveFaissIndexBinaryPath(REGISTERED_ID)).resolves.toBeNull();

    await fsp.writeFile(path.join(versionDir, 'faiss.index'), 'faiss-bytes');
    const expected = path.join(await fsp.realpath(versionDir), 'faiss.index');
    await expect(resolveFaissIndexBinaryPath(REGISTERED_ID)).resolves.toBe(expected);
  });

  it('rejects partial same-id directory and serializes concurrent registerFirstModelIfPristine calls (#1512)', async () => {
    jest.resetModules();
    const { registerFirstModelIfPristine, modelsRoot } = await import('./model-storage-layout.js');

    // Case 1: incomplete directory with the same modelId (no model_name.txt or .adding) is non-pristine.
    await fsp.mkdir(path.join(modelsRoot(), 'ollama__model-a'), { recursive: true });
    await expect(registerFirstModelIfPristine('ollama__model-a', 'model-a')).resolves.toBe(false);
    await expect(
      fsp.stat(path.join(modelsRoot(), 'ollama__model-a', 'model_name.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Case 2: concurrent pristine registrations serialize under the root write lock.
    await fsp.rm(faissDir, { recursive: true, force: true });
    const [resA, resB] = await Promise.all([
      registerFirstModelIfPristine('ollama__model-a', 'model-a'),
      registerFirstModelIfPristine('ollama__model-b', 'model-b'),
    ]);
    expect([resA, resB].filter(Boolean)).toHaveLength(1);
    const dirs = (await fsp.readdir(modelsRoot())).filter((d) => d.startsWith('ollama__'));
    expect(dirs).toHaveLength(1);
  });

  it('ignores ENOTDIR in readStoredIndexType and resolves absolute in-dir index symlinks in readModelIndexStorage (#1610)', async () => {
    jest.resetModules();
    const {
      modelsRoot,
      readModelIndexStorage,
      readStoredIndexType,
    } = await import('./model-storage-layout.js');

    const fileModelId = 'ollama__file-not-dir';
    await fsp.mkdir(modelsRoot(), { recursive: true });
    await fsp.writeFile(path.join(modelsRoot(), fileModelId), 'not a dir', 'utf-8');
    await expect(readStoredIndexType(fileModelId)).resolves.toBe('flat');

    const absModelId = 'ollama__abs-symlink';
    const absModelDir = path.join(modelsRoot(), absModelId);
    const v1Dir = path.join(absModelDir, 'index.v1');
    await fsp.mkdir(v1Dir, { recursive: true });
    await fsp.writeFile(path.join(v1Dir, 'faiss.index'), 'abc', 'utf-8');
    await fsp.symlink(v1Dir, path.join(absModelDir, 'index'), 'dir');

    const storage = await readModelIndexStorage(absModelId);
    expect(storage.active_version).toBe('index.v1');
    expect(storage.versions).toEqual([{ version: 'index.v1', bytes: 3, active: true }]);

    // Absolute symlink escaping the model directory must not be treated as active.
    const outsideDir = path.join(faissDir, 'index.v9');
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.rm(path.join(absModelDir, 'index'));
    await fsp.symlink(outsideDir, path.join(absModelDir, 'index'), 'dir');
    const escapedStorage = await readModelIndexStorage(absModelId);
    expect(escapedStorage.active_version).toBeNull();
    expect(escapedStorage.versions).toEqual([{ version: 'index.v1', bytes: 3, active: false }]);
  });
});
