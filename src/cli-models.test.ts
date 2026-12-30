import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { formatAddCostAndWallTime } from './cli-models.js';
import { classifyOpenAiEndpoint } from './cost-estimates.js';
import { makeTempDir } from './test-support/tempdir.js';

// Issue #1267 — `kb models add openai <model>` must only quote OpenAI pricing
// and hosted-API wall time when OPENAI_BASE_URL actually points at OpenAI.

describe('classifyOpenAiEndpoint', () => {
  it.each([
    'https://api.openai.com/v1',
    'https://API.OpenAI.com/v1/',
    'https://api.openai.com./v1',
  ])('treats %s as the hosted OpenAI API', (url) => {
    expect(classifyOpenAiEndpoint(url)).toBe('hosted');
  });

  it.each([
    'http://127.0.0.1:18102/v1',
    'http://127.5.0.1:8080/v1',
    'http://localhost:8080/v1',
    'http://tei.localhost/v1',
    'http://[::1]:8080/v1',
    'http://0.0.0.0:8080/v1',
    'http://10.0.0.5/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.255/v1',
    'http://192.168.1.20:8080/v1',
    'http://169.254.1.1/v1',
    'http://[fd12:3456::1]/v1',
    'http://[fe80::1]/v1',
    'http://[::ffff:127.0.0.1]:8080/v1',
    'http://[::ffff:192.168.1.5]:8080/v1',
    'http://gpu-box.local:8080/v1',
    'http://host.docker.internal:8080/v1',
  ])('treats %s as a local/self-hosted endpoint', (url) => {
    expect(classifyOpenAiEndpoint(url)).toBe('local');
  });

  it.each([
    'https://openrouter.ai/api/v1',
    'https://my-gateway.example.com/openai/v1',
    'https://api.openai.com.evil.example/v1',
    'https://notapi.openai.com/v1',
    'http://172.32.0.1/v1',
    'http://8.8.8.8/v1',
    'http://[::ffff:8.8.8.8]:8080/v1',
    'http://[fc::1]/v1',
    'http://[fd::1]/v1',
    'http://[fe8::1]/v1',
    'not a url',
  ])('treats %s as a custom (non-OpenAI, non-local) endpoint', (url) => {
    expect(classifyOpenAiEndpoint(url)).toBe('custom');
  });
});

describe('formatAddCostAndWallTime', () => {
  // ~417k tokens / ~2084 chunks — the TEI measurement from issue #1267.
  const base = { modelName: 'Qwen/Qwen3-Embedding-0.6B', estTokens: 417_000, estChunks: 2084 };

  it('quotes OpenAI pricing and hosted wall time for api.openai.com', () => {
    const out = formatAddCostAndWallTime({
      ...base,
      provider: 'openai',
      modelName: 'text-embedding-3-small',
      openaiBaseUrl: 'https://api.openai.com/v1',
    });
    expect(out).toBe(
      'Estimated cost: ~$0.0083 (OpenAI text-embedding-3-small at $0.02/1M tokens)\n' +
      'See provider pricing: https://openai.com/api/pricing\n' +
      'Estimated wall time: ~6.9 min (HTTP latency dominated)\n',
    );
  });

  it('prints no OpenAI price or hosted wall time for a loopback TEI endpoint', () => {
    const out = formatAddCostAndWallTime({
      ...base,
      provider: 'openai',
      openaiBaseUrl: 'http://127.0.0.1:18102/v1',
    });
    expect(out).toContain('Cost: local/self-hosted endpoint (no OpenAI pricing)');
    expect(out).not.toMatch(/\$|openai\.com\/api\/pricing|HTTP latency dominated|6\.9 min/);
    expect(out).toContain('Estimated wall time: not estimated');
  });

  it('points a third-party OpenAI-compatible host at its own pricing', () => {
    const out = formatAddCostAndWallTime({
      ...base,
      provider: 'openai',
      openaiBaseUrl: 'https://openrouter.ai/api/v1',
    });
    expect(out).toContain('OpenAI pricing does not apply');
    expect(out).not.toMatch(/\$|HTTP latency dominated/);
  });

  it('keeps the existing lines for huggingface and ollama regardless of OPENAI_BASE_URL', () => {
    const local = 'http://127.0.0.1:18102/v1';
    expect(formatAddCostAndWallTime({ ...base, provider: 'huggingface', openaiBaseUrl: local })).toBe(
      'Cost: free tier (rate-limited). See https://huggingface.co/docs/inference-providers/pricing\n' +
      'Estimated wall time: ~10.4 min (HTTP latency dominated)\n',
    );
    expect(formatAddCostAndWallTime({ ...base, provider: 'ollama', openaiBaseUrl: local })).toBe(
      'Cost: free (Ollama is local).\n' +
      'Estimated wall time: ~1.7 min (HTTP latency dominated)\n',
    );
  });
});

// Issue #1486 — `kb models remove` must fail closed whenever
// `resolveActiveModel()` throws anything other than NO_MODEL_REGISTERED, and
// `kb models list` must warn on stderr instead of silently swallowing errors.
describe('runModels active-model error handling (#1486)', () => {
  const ORIGINAL_ENV = { ...process.env };
  let tempDir: string;
  let faissDir: string;
  let kbDir: string;

  const MODEL_ID = 'openai__text-embedding-3-small';
  const MODEL_NAME = 'text-embedding-3-small';

  beforeEach(async () => {
    tempDir = await makeTempDir('kb-cli-models-1486-');
    faissDir = path.join(tempDir, '.faiss');
    kbDir = path.join(tempDir, 'kb');
    await fsp.mkdir(path.join(faissDir, 'models', MODEL_ID), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', MODEL_ID, 'model_name.txt'), MODEL_NAME);
    await fsp.mkdir(kbDir, { recursive: true });
    process.env.FAISS_INDEX_PATH = faissDir;
    process.env.KNOWLEDGE_BASES_ROOT_DIR = kbDir;
    process.env.EMBEDDING_PROVIDER = 'huggingface';
    process.env.HUGGINGFACE_MODEL_NAME = 'BAAI/bge-small-en-v1.5';
    delete process.env.KB_ACTIVE_MODEL;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.dontMock('./model-resolution.js');
    for (const key of Object.keys(process.env)) {
      if (!(key in ORIGINAL_ENV)) delete process.env[key];
    }
    Object.assign(process.env, ORIGINAL_ENV);
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  async function invokeModels(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = '';
    let stderr = '';
    const outSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const errSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    try {
      jest.resetModules();
      const { runModels } = await import('./cli-models.js');
      const code = await runModels(args);
      return { code, stdout, stderr };
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  it('remove refuses to delete when active.txt is malformed', async () => {
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../corrupt\n');

    const res = await invokeModels(['remove', MODEL_ID, '--yes']);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain('cannot determine active model');
    expect(res.stderr).toContain('active.txt is malformed');
    expect(
      await fsp.readFile(path.join(faissDir, 'models', MODEL_ID, 'model_name.txt'), 'utf-8'),
    ).toBe(MODEL_NAME);
  });

  it('remove refuses to delete when active.txt names an unregistered target even with --force-incomplete', async () => {
    await fsp.writeFile(path.join(faissDir, 'active.txt'), MODEL_ID);
    await fsp.writeFile(path.join(faissDir, 'models', MODEL_ID, '.adding'), `${process.pid}\n`);

    const res = await invokeModels(['remove', MODEL_ID, '--force-incomplete', '--yes']);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain('cannot determine active model');
    expect(res.stderr).toContain('not registered on disk');
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();
  });

  it('remove refuses to delete when KB_ACTIVE_MODEL is invalid or unregistered', async () => {
    process.env.KB_ACTIVE_MODEL = '../invalid';
    const invalidRes = await invokeModels(['remove', MODEL_ID, '--yes']);
    expect(invalidRes.code).toBe(2);
    expect(invalidRes.stderr).toContain('cannot determine active model');
    expect(invalidRes.stderr).toContain('not a valid model_id');
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();

    process.env.KB_ACTIVE_MODEL = 'ollama__missing-model';
    const unregRes = await invokeModels(['remove', MODEL_ID, '--yes']);
    expect(unregRes.code).toBe(2);
    expect(unregRes.stderr).toContain('cannot determine active model');
    expect(unregRes.stderr).toContain('is not registered');
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();
  });

  it('remove refuses to delete with exit 1 when reading active.txt throws EISDIR', async () => {
    // Directory at active.txt deterministically triggers EISDIR even when running as root.
    await fsp.mkdir(path.join(faissDir, 'active.txt'));

    const res = await invokeModels(['remove', MODEL_ID, '--yes']);

    expect(res.code).toBe(1);
    expect(res.stderr).toContain('cannot determine active model');
    expect(res.stderr).toMatch(/EISDIR|illegal operation on a directory/i);
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();
  });

  it('remove refuses to delete with exit 1 when resolveActiveModel throws an unexpected I/O error', async () => {
    const ioErr = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    jest.resetModules();
    const actual = await import('./model-resolution.js');
    jest.doMock('./model-resolution.js', () => ({
      ...actual,
      resolveActiveModel: jest.fn(async () => { throw ioErr; }),
    }));

    const res = await invokeModels(['remove', MODEL_ID, '--yes']);

    expect(res.code).toBe(1);
    expect(res.stderr).toContain('cannot determine active model');
    expect(res.stderr).toContain('EIO');
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();
  });

  it('remove still deletes a non-active model when no active model is configured', async () => {
    // active.txt absent, KB_ACTIVE_MODEL unset, and env-derived huggingface model is unregistered.
    const res = await invokeModels(['remove', MODEL_ID, '--yes']);

    expect(res.code).toBe(0);
    expect(res.stderr).toContain(`Removed ${MODEL_ID}.`);
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('list stays silent on stderr when no active model is registered', async () => {
    const res = await invokeModels(['list', '--format=json']);

    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toMatchObject({
      active_model_id: null,
      models: [expect.objectContaining({ model_id: MODEL_ID, active: false })],
    });
  });

  it('list warns on stderr while still listing models when active.txt is malformed or unreadable', async () => {
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../corrupt\n');
    const corruptRes = await invokeModels(['list', '--format=json']);
    expect(corruptRes.code).toBe(0);
    expect(corruptRes.stderr).toContain('warning: could not resolve active model');
    expect(corruptRes.stderr).toContain('active.txt is malformed');
    expect(JSON.parse(corruptRes.stdout)).toMatchObject({
      active_model_id: null,
      models: [expect.objectContaining({ model_id: MODEL_ID, active: false })],
    });

    await fsp.rm(path.join(faissDir, 'active.txt'));
    await fsp.mkdir(path.join(faissDir, 'active.txt'));
    const dirRes = await invokeModels(['list', '--format=json']);
    expect(dirRes.code).toBe(0);
    expect(dirRes.stderr).toContain('warning: could not resolve active model');
    expect(dirRes.stderr).toMatch(/EISDIR|illegal operation on a directory/i);
    expect(JSON.parse(dirRes.stdout)).toMatchObject({
      active_model_id: null,
      models: [expect.objectContaining({ model_id: MODEL_ID, active: false })],
    });
  });

  it('remove refuses to delete a model named by active.txt even when KB_ACTIVE_MODEL overrides it (#1543)', async () => {
    const otherId = 'ollama__nomic-embed-text-latest';
    await fsp.mkdir(path.join(faissDir, 'models', otherId), { recursive: true });
    await fsp.writeFile(path.join(faissDir, 'models', otherId, 'model_name.txt'), 'nomic-embed-text:latest');
    await fsp.writeFile(path.join(faissDir, 'active.txt'), `${MODEL_ID}\n`);
    process.env.KB_ACTIVE_MODEL = otherId;

    const res = await invokeModels(['remove', MODEL_ID, '--yes']);

    expect(res.code).toBe(2);
    expect(res.stderr).toContain('active.txt names it');
    await expect(fsp.access(path.join(faissDir, 'models', MODEL_ID))).resolves.toBeUndefined();
  });

  it('add does not overwrite malformed active.txt after building a model (#1543)', async () => {
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../corrupt\n');
    jest.resetModules();
    jest.doMock('./FaissIndexManager.js', () => ({
      FaissIndexManager: class {
        static async bootstrapLayout() { return undefined; }
        async initialize() { return undefined; }
        async updateIndex() { return undefined; }
      },
    }));
    try {
      const res = await invokeModels(['add', 'ollama', 'nomic-embed-text:latest', '--yes']);
      expect(res.code).toBe(0);
      expect(res.stderr).toContain('leaving active model unchanged');
      expect(res.stderr).not.toContain('Marked ');
      expect(await fsp.readFile(path.join(faissDir, 'active.txt'), 'utf-8')).toBe('../corrupt\n');
    } finally {
      jest.dontMock('./FaissIndexManager.js');
    }
  });

  it('gc --dry-run marks models review-active-malformed when active.txt is malformed (#1612)', async () => {
    await fsp.writeFile(path.join(faissDir, 'active.txt'), '../corrupt\n');

    const res = await invokeModels(['gc', '--dry-run', '--format=json']);

    expect(res.code).toBe(0);
    const plan = JSON.parse(res.stdout) as {
      active_file: { status: string; model_id: string | null };
      reclaimable_bytes: number;
      models: Array<{ model_id: string; proposed_action: string; hazards: string[] }>;
    };
    expect(plan.active_file).toEqual({ status: 'malformed', model_id: null });
    expect(plan.reclaimable_bytes).toBe(0);
    expect(plan.models[0]).toMatchObject({
      model_id: MODEL_ID,
      proposed_action: 'review-active-malformed',
      hazards: expect.arrayContaining(['active-file-malformed']),
    });
  });
});
