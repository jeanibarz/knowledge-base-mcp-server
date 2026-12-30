import { describe, expect, it, jest } from '@jest/globals';
// Default import (not `* as fsp`) yields the mutable exports object so
// jest.spyOn can intercept `rename` (#1346 concurrent-temp-path regression).
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  assertProfileName,
  createExternalProfile,
  createManagedProfile,
  listProfiles,
  readActiveProfileName,
  readProfile,
  removeProfile,
  writeActiveProfile,
  writeLease,
  writeProfile,
} from './llm-profiles.js';

describe('llm-profiles', () => {
  it('stores external profiles and active profile state', async () => {
    await withTempLlmState(async () => {
      const profile = await createExternalProfile('local-research-agent', 'http://127.0.0.1:8080', 'local-research-agent');
      await writeProfile(profile);
      await writeActiveProfile(profile.name);

      expect(await readActiveProfileName()).toBe('local-research-agent');
      expect(await readProfile('local-research-agent')).toMatchObject({
        mode: 'external',
        endpoint: 'http://127.0.0.1:8080/v1/chat/completions',
        managed_by: 'local-research-agent',
      });
      expect(await listProfiles()).toHaveLength(1);
    });
  });

  it('stores managed profiles with a model fingerprint and lease', async () => {
    await withTempLlmState(async (dir) => {
      const modelPath = path.join(dir, 'model.gguf');
      await fsp.writeFile(modelPath, 'model-bytes', 'utf-8');
      const profile = await createManagedProfile({
        name: 'qwen',
        runnerBin: '/bin/llama-server',
        modelPath,
        port: 8091,
        ctx: 32768,
      });
      await writeProfile(profile);
      await writeLease(profile, { cliVersion: '0.0.0', binPath: '/bin/kb', installRoot: '/pkg' });

      expect(profile.unit_name).toBe('kb-llm@qwen.service');
      expect(profile.model_fingerprint.size).toBe('model-bytes'.length);
      expect(await readProfile('qwen')).toMatchObject({ mode: 'managed', port: 8091 });

      await removeProfile('qwen');
      expect(await readProfile('qwen')).toBeNull();
    });
  });

  it('uses a unique temp path per concurrent write to the same target (#1346)', async () => {
    await withTempLlmState(async () => {
      const profile = await createExternalProfile('p', 'http://127.0.0.1:8080');
      const tmpPaths: string[] = [];
      const renameSpy = jest.spyOn(fsp, 'rename').mockImplementation(async (tmp) => {
        tmpPaths.push(String(tmp));
      });
      try {
        await Promise.all([
          writeActiveProfile('alpha'),
          writeActiveProfile('beta'),
          writeProfile(profile),
          writeProfile(profile),
        ]);
      } finally {
        renameSpy.mockRestore();
      }
      // A PID-only `.${pid}.tmp` name makes concurrent same-process writers
      // share one temp file — each write must get its own.
      expect(new Set(tmpPaths).size).toBe(tmpPaths.length);
      expect(tmpPaths).toHaveLength(4);
    });
  });

  it('rejects dot-prefixed and double-dot profile names while allowing single interior dots (#1517)', () => {
    for (const bad of ['.', '..', '.hidden', 'a..b']) {
      expect(() => assertProfileName(bad)).toThrow(/invalid LLM profile name/);
    }
    expect(() => assertProfileName('v1.2_local-1')).not.toThrow();
  });

  it('rejects a JSON null profile with a structured error instead of TypeError (#1608)', async () => {
    await withTempLlmState(async (dir) => {
      const profilesDir = path.join(dir, 'config', 'profiles');
      await fsp.mkdir(profilesDir, { recursive: true });
      await fsp.writeFile(path.join(profilesDir, 'null-profile.json'), 'null', 'utf-8');
      await expect(readProfile('null-profile')).rejects.toThrow(
        'invalid LLM profile: expected a JSON object',
      );
    });
  });
});

async function withTempLlmState(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-llm-profile-test-'));
  const oldConfig = process.env.KB_LLM_CONFIG_DIR;
  const oldState = process.env.KB_LLM_STATE_DIR;
  process.env.KB_LLM_CONFIG_DIR = path.join(dir, 'config');
  process.env.KB_LLM_STATE_DIR = path.join(dir, 'state');
  try {
    await fn(dir);
  } finally {
    if (oldConfig === undefined) delete process.env.KB_LLM_CONFIG_DIR;
    else process.env.KB_LLM_CONFIG_DIR = oldConfig;
    if (oldState === undefined) delete process.env.KB_LLM_STATE_DIR;
    else process.env.KB_LLM_STATE_DIR = oldState;
    await fsp.rm(dir, { recursive: true, force: true });
  }
}
