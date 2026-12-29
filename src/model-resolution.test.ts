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

describe('model-resolution: legacy env-derived model spec', () => {
  it('keeps the exact configured model name while deriving the safe id', async () => {
    jest.resetModules();
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-base-en-v1.5';

    const { computeLegacyEnvDerivedId, computeLegacyEnvModelSpec } = await import('./model-resolution.js');

    expect(computeLegacyEnvModelSpec()).toEqual({
      provider: 'huggingface',
      modelName: 'BAAI/bge-base-en-v1.5',
      modelId: 'huggingface__BAAI-bge-base-en-v1.5',
    });
    expect(computeLegacyEnvDerivedId()).toBe('huggingface__BAAI-bge-base-en-v1.5');
  });

  it('preserves slash and tag characters in the Ollama model name', async () => {
    jest.resetModules();
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.OLLAMA_MODEL = 'dengcao/Qwen3-Embedding-0.6B:Q8_0';

    const { computeLegacyEnvModelSpec } = await import('./model-resolution.js');

    expect(computeLegacyEnvModelSpec()).toEqual({
      provider: 'ollama',
      modelName: 'dengcao/Qwen3-Embedding-0.6B:Q8_0',
      modelId: 'ollama__dengcao-Qwen3-Embedding-0.6B-Q8_0',
    });
  });
});

describe('model-resolution: resolveActiveModel against writeActiveModelAtomic / robust reader', () => {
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
    const { resolveActiveModel } = await import('./model-resolution.js');
    const { writeActiveModelAtomic } = await import('./model-storage-layout.js');
    await seedRegistered(faissDir);
    await writeActiveModelAtomic(REGISTERED_ID);
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('robust reader strips trailing newline / CRLF', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    await fsp.writeFile(path.join(faissDir, 'active.txt'), `${REGISTERED_ID}\r\n`);
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('robust reader strips UTF-8 BOM', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(REGISTERED_ID, 'utf-8')]);
    await fsp.writeFile(path.join(faissDir, 'active.txt'), withBom);
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('falls through to env when active.txt is absent (RFC §4.7 step 4)', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir); // env-derived model is registered.
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('falls through to env when active.txt is empty / whitespace-only', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '   \n\r\n  ');
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('HARD-FAILS on regex-fail (round-2 failure N3 — not silent fallthrough)', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    await fsp.writeFile(path.join(faissDir, 'active.txt'), 'Invalid With Spaces');
    await expect(resolveActiveModel()).rejects.toThrow(/active\.txt is malformed/);
  });
});

describe('model-resolution: resolveActiveModel precedence (RFC §4.7)', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-active-prec-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
    delete process.env.KB_ACTIVE_MODEL;
  });

  it('explicitOverride wins over KB_ACTIVE_MODEL, active.txt, and env', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    const otherId = 'ollama__nomic-embed-text-latest';
    await seedRegistered(faissDir, REGISTERED_ID, 'BAAI/bge-small-en-v1.5');
    await seedRegistered(faissDir, otherId, 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), REGISTERED_ID);
    process.env.KB_ACTIVE_MODEL = REGISTERED_ID;
    expect(await resolveActiveModel({ explicitOverride: otherId })).toBe(otherId);
  });

  it('KB_ACTIVE_MODEL wins over active.txt', async () => {
    jest.resetModules();
    process.env.KB_ACTIVE_MODEL = 'ollama__nomic-embed-text-latest';
    const { resolveActiveModel } = await import('./model-resolution.js');
    const otherId = 'ollama__nomic-embed-text-latest';
    await seedRegistered(faissDir, REGISTERED_ID, 'BAAI/bge-small-en-v1.5');
    await seedRegistered(faissDir, otherId, 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), REGISTERED_ID);
    expect(await resolveActiveModel()).toBe(otherId);
  });

  it('active.txt wins over legacy env when both registered', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    const otherId = 'ollama__nomic-embed-text-latest';
    await seedRegistered(faissDir, REGISTERED_ID, 'BAAI/bge-small-en-v1.5');
    await seedRegistered(faissDir, otherId, 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), otherId);
    expect(await resolveActiveModel()).toBe(otherId);
  });

  it('legacy env fallback when no active.txt', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    expect(await resolveActiveModel()).toBe(REGISTERED_ID);
  });

  it('explicit override that is not registered → throws with hint', async () => {
    jest.resetModules();
    const {
      ActiveModelResolutionError,
      isNoActiveModelError,
      resolveActiveModel,
    } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    const err = await resolveActiveModel({ explicitOverride: 'ollama__not-here' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActiveModelResolutionError);
    expect(err).toMatchObject({ reason: 'OVERRIDE_UNREGISTERED' });
    expect(isNoActiveModelError(err)).toBe(false);
  });

  it('rejects path-traversal in explicitOverride before any FS lookup', async () => {
    jest.resetModules();
    const {
      ActiveModelResolutionError,
      isNoActiveModelError,
      resolveActiveModel,
    } = await import('./model-resolution.js');
    const err = await resolveActiveModel({ explicitOverride: 'ollama__../etc/passwd' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ActiveModelResolutionError);
    expect(err).toMatchObject({ reason: 'INVALID_OVERRIDE' });
    expect((err as Error).message).toMatch(/Invalid --model/);
    expect(isNoActiveModelError(err)).toBe(false);
  });

  it('classifies ActiveModelResolutionError reasons for env, active.txt, and no-model states', async () => {
    // NO_MODEL_REGISTERED (absent active.txt, no KB_ACTIVE_MODEL, unregistered env fallback)
    jest.resetModules();
    const modEmpty = await import('./model-resolution.js');
    const noModelErr = await modEmpty.resolveActiveModel().catch((e: unknown) => e);
    expect(noModelErr).toBeInstanceOf(modEmpty.ActiveModelResolutionError);
    expect(noModelErr).toMatchObject({ reason: 'NO_MODEL_REGISTERED' });
    expect(modEmpty.isNoActiveModelError(noModelErr)).toBe(true);
    expect(modEmpty.isNoActiveModelError(new modEmpty.ActiveModelResolutionError('untagged'))).toBe(false);
    expect(modEmpty.isNoActiveModelError(Object.assign(new Error('spoof'), { reason: 'NO_MODEL_REGISTERED' }))).toBe(false);
    expect(modEmpty.isNoActiveModelError({ reason: 'NO_MODEL_REGISTERED' })).toBe(false);
    expect(modEmpty.isNoActiveModelError(new Error('boom'))).toBe(false);

    // ACTIVE_FILE_MALFORMED
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../bad\n');
    await expect(modEmpty.resolveActiveModel()).rejects.toMatchObject({
      reason: 'ACTIVE_FILE_MALFORMED',
    });

    // ACTIVE_FILE_UNREGISTERED
    await fsp.writeFile(path.join(faissDir, 'active.txt'), 'ollama__missing-model\n');
    await expect(modEmpty.resolveActiveModel()).rejects.toMatchObject({
      reason: 'ACTIVE_FILE_UNREGISTERED',
    });

    // INVALID_ENV
    process.env.KB_ACTIVE_MODEL = '../bad';
    jest.resetModules();
    const modInvalidEnv = await import('./model-resolution.js');
    await expect(modInvalidEnv.resolveActiveModel()).rejects.toMatchObject({
      reason: 'INVALID_ENV',
    });

    // ENV_UNREGISTERED
    process.env.KB_ACTIVE_MODEL = 'ollama__missing-model';
    jest.resetModules();
    const modUnregEnv = await import('./model-resolution.js');
    await expect(modUnregEnv.resolveActiveModel()).rejects.toMatchObject({
      reason: 'ENV_UNREGISTERED',
    });
  });

  it('active.txt pointing at a stale incomplete model gives the recover command', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    const staleId = 'ollama__nomic-embed-text';
    await fsp.mkdir(path.join(faissDir, 'models', staleId), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'active.txt'), staleId);
    await fsp.writeFile(path.join(faissDir, 'models', staleId, '.adding'), JSON.stringify({
      schema_version: 'kb.model-adding.v1',
      model_id: staleId,
      provider: 'ollama',
      model_name: 'nomic-embed-text',
      pid: 999999999,
      started_at: '2026-05-11T10:00:00.000Z',
    }));

    await expect(resolveActiveModel()).rejects.toThrow(
      /kb models add ollama nomic-embed-text --recover --yes/,
    );
  });
});

describe('model-resolution: isRegisteredModel / listRegisteredModels', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-registered-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
  });

  it('returns false when models/<id>/ is missing', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-resolution.js');
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns false when model_name.txt is missing (just a directory)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-resolution.js');
    await fsp.mkdir(path.join(faissDir, 'models', REGISTERED_ID), { recursive: true });
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns false when .adding sentinel is present (mid-add)', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    await fsp.writeFile(path.join(faissDir, 'models', REGISTERED_ID, '.adding'), `${process.pid}\n`);
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(false);
  });

  it('returns true for a fully-set-up model', async () => {
    jest.resetModules();
    const { isRegisteredModel } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    expect(await isRegisteredModel(REGISTERED_ID)).toBe(true);
  });

  it('listRegisteredModels skips .adding entries', async () => {
    jest.resetModules();
    const { listRegisteredModels } = await import('./model-resolution.js');
    await seedRegistered(faissDir, REGISTERED_ID, 'BAAI/bge-small-en-v1.5');
    const otherId = 'ollama__nomic-embed-text-latest';
    await seedRegistered(faissDir, otherId, 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'models', otherId, '.adding'), `${process.pid}\n`);

    const models = await listRegisteredModels();
    expect(models.map((m) => m.model_id)).toEqual([REGISTERED_ID]);
  });

  it('listRegisteredModels skips entries with invalid slug names', async () => {
    jest.resetModules();
    const { listRegisteredModels } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    // Invalid slug — should be filtered.
    await fsp.mkdir(path.join(faissDir, 'models', 'NotASlug'), { recursive: true });

    const models = await listRegisteredModels();
    expect(models.map((m) => m.model_id)).toEqual([REGISTERED_ID]);
  });
});

describe('model-resolution: first-run registration (issue #1178)', () => {
  let faissDir: string;
  beforeEach(async () => {
    faissDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-firstrun-'));
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.OLLAMA_MODEL = 'nomic-embed-text';
    delete process.env.KB_ACTIVE_MODEL;
  });

  it('still fails without the opt-in flag and writes nothing', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await expect(resolveActiveModel()).rejects.toThrow(/No model registered/);
    await expect(fsp.readdir(path.join(faissDir, 'models'))).rejects.toThrow();
  });

  it('registers and pins the env-derived model on a pristine install', async () => {
    jest.resetModules();
    const { resolveActiveModel, listRegisteredModels } = await import('./model-resolution.js');
    expect(await resolveActiveModel({ registerFirstModel: true })).toBe('ollama__nomic-embed-text');
    expect((await listRegisteredModels()).map((m) => m.model_id)).toEqual(['ollama__nomic-embed-text']);
    expect((await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).trim()).toBe('ollama__nomic-embed-text');
    // idempotent, and plain resolution now succeeds
    expect(await resolveActiveModel({ registerFirstModel: true })).toBe('ollama__nomic-embed-text');
    expect(await resolveActiveModel()).toBe('ollama__nomic-embed-text');
  });

  it('does not register a second model when another is already registered', async () => {
    jest.resetModules();
    const { resolveActiveModel, listRegisteredModels } = await import('./model-resolution.js');
    await seedRegistered(faissDir);
    await expect(resolveActiveModel({ registerFirstModel: true })).rejects.toThrow(/No model registered/);
    expect((await listRegisteredModels()).map((m) => m.model_id)).toEqual([REGISTERED_ID]);
  });

  it('does not adopt the env model when another model is mid-add (.adding)', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    const dir = path.join(faissDir, 'models', REGISTERED_ID);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, '.adding'), '{}');
    await expect(resolveActiveModel({ registerFirstModel: true })).rejects.toThrow(/No model registered/);
  });

  it('leaves an existing active.txt untouched', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), REGISTERED_ID);
    await expect(resolveActiveModel({ registerFirstModel: true })).rejects.toThrow(/not registered/);
    await expect(fsp.stat(path.join(faissDir, 'models'))).rejects.toThrow();
  });

  it('does not register when an explicit override is given', async () => {
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');
    await expect(
      resolveActiveModel({ explicitOverride: REGISTERED_ID, registerFirstModel: true }),
    ).rejects.toThrow(/not registered/);
    await expect(fsp.stat(path.join(faissDir, 'models'))).rejects.toThrow();
  });

  it('does not validate legacy env vars when active.txt already exists (#1568)', async () => {
    await seedRegistered(faissDir, 'ollama__nomic-embed-text', 'nomic-embed-text');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), 'ollama__nomic-embed-text');
    process.env.EMBEDDING_PROVIDER = 'invalid provider!';
    jest.resetModules();
    const { resolveActiveModel } = await import('./model-resolution.js');

    await expect(resolveActiveModel({ registerFirstModel: true })).resolves.toBe(
      'ollama__nomic-embed-text',
    );
  });
});
