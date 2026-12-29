import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { FaissIndexManager } from './FaissIndexManager.js';
import { COMMITTED_SNAPSHOT_MAX_ENTRIES, IndexRefreshController } from './mcp-index-refresh.js';

describe('IndexRefreshController committed snapshot cache (#1356)', () => {
  let root: string;
  let createReadOnlyManager: jest.Mock<(modelId: string) => Promise<FaissIndexManager>>;
  let controller: IndexRefreshController;

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-snapshot-lru-'));
    createReadOnlyManager = jest.fn(async (modelId: string) => (
      { modelId, hasLoadedIndex: true } as unknown as FaissIndexManager
    ));
    controller = new IndexRefreshController({
      getActiveWarmup: () => null,
      createReadOnlyManager,
    });
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  /** A manager stub whose `index` symlink points at a committed version directory. */
  async function committedManager(modelId: string): Promise<FaissIndexManager> {
    const modelDir = path.join(root, modelId);
    await fsp.mkdir(path.join(modelDir, 'index.v1'), { recursive: true });
    await fsp.symlink('index.v1', path.join(modelDir, 'index'));
    return { modelId, modelDir } as unknown as FaissIndexManager;
  }

  const loadsFor = (modelId: string) =>
    createReadOnlyManager.mock.calls.filter(([id]) => id === modelId).length;

  it('evicts the least recently used model once the cap is exceeded', async () => {
    const managers: FaissIndexManager[] = [];
    for (let i = 0; i <= COMMITTED_SNAPSHOT_MAX_ENTRIES; i++) {
      managers.push(await committedManager(`model-${i}`));
    }
    for (const manager of managers) await controller['getCommittedSnapshot'](manager);
    expect(controller['committedSnapshots'].size).toBe(COMMITTED_SNAPSHOT_MAX_ENTRIES);

    // model-0 was evicted (reloads); the newest model is still cached (no reload).
    await controller['getCommittedSnapshot'](managers[0]);
    expect(loadsFor('model-0')).toBe(2);
    await controller['getCommittedSnapshot'](managers[COMMITTED_SNAPSHOT_MAX_ENTRIES]);
    expect(loadsFor(`model-${COMMITTED_SNAPSHOT_MAX_ENTRIES}`)).toBe(1);
    expect(controller['committedSnapshots'].size).toBe(COMMITTED_SNAPSHOT_MAX_ENTRIES);
  });

  it('keeps a recently read model and evicts the next-oldest instead', async () => {
    const managers: FaissIndexManager[] = [];
    for (let i = 0; i < COMMITTED_SNAPSHOT_MAX_ENTRIES; i++) {
      managers.push(await committedManager(`model-${i}`));
    }
    for (const manager of managers) await controller['getCommittedSnapshot'](manager);

    await controller['getCommittedSnapshot'](managers[0]); // touch: model-0 is now newest
    const extra = await committedManager('model-extra');
    await controller['getCommittedSnapshot'](extra); // evicts model-1, not model-0

    await controller['getCommittedSnapshot'](managers[0]);
    expect(loadsFor('model-0')).toBe(1);
    await controller['getCommittedSnapshot'](managers[1]);
    expect(loadsFor('model-1')).toBe(2);
  });

  it('resolves absolute index symlink targets without prefixing modelDir (#1574)', async () => {
    const modelDir = path.join(root, 'abs-model');
    const externalTarget = path.join(root, 'external-indexes', 'index.v9');
    await fsp.mkdir(modelDir, { recursive: true });
    await fsp.mkdir(externalTarget, { recursive: true });
    await fsp.symlink(externalTarget, path.join(modelDir, 'index'));
    const manager = { modelId: 'abs-model', modelDir } as unknown as FaissIndexManager;

    const snapshot = await controller['getCommittedSnapshot'](manager);
    expect(snapshot).not.toBeNull();
    expect(loadsFor('abs-model')).toBe(1);
  });
});
