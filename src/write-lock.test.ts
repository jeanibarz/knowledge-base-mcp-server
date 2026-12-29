import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';

// All env state is read at module load by config.ts → so each test resets
// modules and re-imports write-lock.ts after setting env. Pattern matches
// the rest of the suite.

const originalEnv = {
  FAISS_INDEX_PATH: process.env.FAISS_INDEX_PATH,
};

afterEach(() => {
  if (originalEnv.FAISS_INDEX_PATH === undefined) delete process.env.FAISS_INDEX_PATH;
  else process.env.FAISS_INDEX_PATH = originalEnv.FAISS_INDEX_PATH;
});

describe('withWriteLock', () => {
  let tempDir: string;
  let lockPath: string;
  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-write-lock-'));
    process.env.FAISS_INDEX_PATH = tempDir;
    lockPath = path.join(tempDir, '.kb-write.lock');
  });

  it('acquires the lock, runs fn, releases', async () => {
    jest.resetModules();
    const { writeLockMetrics } = await import('./metrics-recording.js');
    const { withWriteLock, writeLockOwnerPathFor } = await import('./write-lock.js');

    let observed: { lockedDuringFn: boolean; ownerPid: number | null } = {
      lockedDuringFn: false,
      ownerPid: null,
    };
    const result = await withWriteLock(tempDir, async () => {
      // Lock dir should exist while fn runs.
      observed.lockedDuringFn = await fsp
        .stat(lockPath)
        .then(() => true)
        .catch(() => false);
      const owner = JSON.parse(await fsp.readFile(writeLockOwnerPathFor(tempDir), 'utf-8')) as { pid: number };
      observed.ownerPid = owner.pid;
      return 'value';
    });
    expect(result).toBe('value');
    expect(observed.lockedDuringFn).toBe(true);
    expect(observed.ownerPid).toBe(process.pid);
    expect(writeLockMetrics.snapshot().wait.active_index).toMatchObject({ count: 1 });
    expect(writeLockMetrics.snapshot().hold.active_index).toMatchObject({ count: 1 });
    // Lock released after fn.
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(writeLockOwnerPathFor(tempDir))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies write-lock resources without exposing raw paths', async () => {
    jest.resetModules();
    const { writeLockResourceKindFor } = await import('./write-lock.js');

    expect(writeLockResourceKindFor(tempDir)).toBe('active_index');
    expect(writeLockResourceKindFor(path.join(tempDir, 'models', 'ollama__model'))).toBe('model_index');
    expect(writeLockResourceKindFor(path.join(os.tmpdir(), 'outside-kb-index'))).toBe('other');
  });

  it('serializes concurrent callers (second waits for the first)', async () => {
    jest.resetModules();
    const { withWriteLock } = await import('./write-lock.js');

    const events: string[] = [];
    const slow = withWriteLock(tempDir, async () => {
      events.push('slow:start');
      await new Promise((r) => setTimeout(r, 200));
      events.push('slow:end');
    });
    // Tiny gap so the slow one definitely owns the lock first.
    await new Promise((r) => setTimeout(r, 20));
    const fast = withWriteLock(tempDir, async () => {
      events.push('fast:start');
      events.push('fast:end');
    });
    await Promise.all([slow, fast]);
    // The fast one must observe slow:end before its own start.
    expect(events).toEqual(['slow:start', 'slow:end', 'fast:start', 'fast:end']);
  });

  it('reports lock ownership via isWriteLockHeld and assertWriteLockHeld', async () => {
    jest.resetModules();
    const { assertWriteLockHeld, isWriteLockHeld, withWriteLock } = await import('./write-lock.js');
    const otherDir = path.join(tempDir, 'other');

    expect(isWriteLockHeld(tempDir)).toBe(false);
    expect(() => assertWriteLockHeld(tempDir)).toThrow(/Expected write lock to be held/);

    await withWriteLock(tempDir, async () => {
      expect(isWriteLockHeld(tempDir)).toBe(true);
      expect(isWriteLockHeld(`${tempDir}/`)).toBe(true);
      expect(() => assertWriteLockHeld(tempDir)).not.toThrow();
      expect(isWriteLockHeld(otherDir)).toBe(false);
      expect(() => assertWriteLockHeld(otherDir)).toThrow(/Expected write lock to be held/);
    });

    expect(isWriteLockHeld(tempDir)).toBe(false);
  });

  it('allows nested acquisition for a resource held by the same async flow', async () => {
    jest.resetModules();
    const { withWriteLock, writeLockOwnerPathFor, writeLockPathFor } = await import('./write-lock.js');
    const events: string[] = [];

    await withWriteLock(tempDir, async () => {
      events.push('outer:start');
      await withWriteLock(tempDir, async () => {
        await expect(fsp.stat(writeLockPathFor(tempDir))).resolves.toBeTruthy();
        const owner = JSON.parse(
          await fsp.readFile(writeLockOwnerPathFor(tempDir), 'utf-8'),
        ) as { pid: number };
        expect(owner.pid).toBe(process.pid);
        events.push('inner');
      });
      await expect(fsp.stat(writeLockPathFor(tempDir))).resolves.toBeTruthy();
      events.push('outer:end');
    });

    expect(events).toEqual(['outer:start', 'inner', 'outer:end']);
  });

  it('releases the lock even if fn throws', async () => {
    jest.resetModules();
    const { withWriteLock } = await import('./write-lock.js');

    await expect(
      withWriteLock(tempDir, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    // No stranded lock.
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('surfaces exhausted contention as a structured error', async () => {
    jest.resetModules();
    const { withWriteLock, WriteLockContentionError } = await import('./write-lock.js');

    const release = await properLockfile.lock(tempDir, { lockfilePath: lockPath });
    try {
      await expect(withWriteLock(tempDir, async () => undefined))
        .rejects.toMatchObject({
          code: 'REFRESH_LOCK_BUSY',
          lockPath,
          resource: tempDir,
        });
      await expect(withWriteLock(tempDir, async () => undefined))
        .rejects.toBeInstanceOf(WriteLockContentionError);
    } finally {
      await release();
    }
  });

  it('isolates per-resource: two different resources do not contend (RFC 013 M1+M2 prep)', async () => {
    jest.resetModules();
    const { withWriteLock } = await import('./write-lock.js');

    const resA = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-write-lock-a-'));
    const resB = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-write-lock-b-'));

    const events: string[] = [];
    const a = withWriteLock(resA, async () => {
      events.push('a:start');
      await new Promise((r) => setTimeout(r, 100));
      events.push('a:end');
    });
    // B starts while A holds A's lock; different resource, must not block.
    await new Promise((r) => setTimeout(r, 10));
    const b = withWriteLock(resB, async () => {
      events.push('b:start');
      events.push('b:end');
    });
    await Promise.all([a, b]);
    // B's start must precede A's end (no contention across resources).
    const bStart = events.indexOf('b:start');
    const aEnd = events.indexOf('a:end');
    expect(bStart).toBeLessThan(aEnd);
  });
});

describe('withSidecarLock', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-sidecar-lock-'));
    process.env.FAISS_INDEX_PATH = tempDir;
  });

  it('acquires the shared sidecar lock, runs fn, releases', async () => {
    jest.resetModules();
    const { sidecarLockPathFor, withSidecarLock } = await import('./write-lock.js');
    const lockPath = sidecarLockPathFor();

    let lockedDuringFn = false;
    const result = await withSidecarLock(async () => {
      lockedDuringFn = await fsp
        .stat(lockPath)
        .then(() => true)
        .catch(() => false);
      return 'value';
    });

    expect(result).toBe('value');
    expect(lockedDuringFn).toBe(true);
    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('releases the shared sidecar lock even if fn throws', async () => {
    jest.resetModules();
    const { sidecarLockPathFor, withSidecarLock } = await import('./write-lock.js');
    const lockPath = sidecarLockPathFor();

    await expect(
      withSidecarLock(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    await expect(fsp.stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('canonicalizes symlink aliases for re-entrancy and isWriteLockHeld (#1512)', async () => {
    jest.resetModules();
    const { isWriteLockHeld, withWriteLock } = await import('./write-lock.js');
    const realDir = path.join(tempDir, 'real-model');
    const linkDir = path.join(tempDir, 'link-model');
    await fsp.mkdir(realDir, { recursive: true });
    await fsp.symlink(realDir, linkDir);

    const observed = await withWriteLock(realDir, async () => {
      const heldViaLink = isWriteLockHeld(linkDir);
      const inner = await withWriteLock(linkDir, async () => 're-entered');
      return { heldViaLink, inner };
    });

    expect(observed).toEqual({ heldViaLink: true, inner: 're-entered' });

    // Also handle creating a non-existent child directory under a symlinked parent.
    const nestedReal = path.join(realDir, 'child');
    const nestedLink = path.join(linkDir, 'child');
    const nestedObserved = await withWriteLock(nestedLink, async () => {
      const heldViaReal = isWriteLockHeld(nestedReal);
      const inner = await withWriteLock(nestedReal, async () => 'nested-re-entered');
      return { heldViaReal, inner };
    });
    expect(nestedObserved).toEqual({ heldViaReal: true, inner: 'nested-re-entered' });
  });

  it('does not collide in proper-lockfile when withWriteLock(FAISS_INDEX_PATH) overlaps withSidecarLock (#1545)', async () => {
    jest.resetModules();
    const { sidecarLockPathFor, withSidecarLock, withWriteLock, writeLockPathFor } = await import('./write-lock.js');
    const writeLockPath = writeLockPathFor(tempDir);
    const sidecarLockPath = sidecarLockPathFor();

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      await withWriteLock(tempDir, async () => {
        // Hold withWriteLock across the 5s proper-lockfile update interval while
        // acquiring and releasing withSidecarLock in the middle. Pre-fix, both
        // shared locks[FAISS_INDEX_PATH], so releasing withSidecarLock deleted
        // the map entry and the subsequent updateLock tick threw TypeError.
        await withSidecarLock(async () => {
          const [hasWrite, hasSidecar] = await Promise.all([
            fsp.stat(writeLockPath).then(() => true).catch(() => false),
            fsp.stat(sidecarLockPath).then(() => true).catch(() => false),
          ]);
          expect(hasWrite).toBe(true);
          expect(hasSidecar).toBe(true);
        });
        await new Promise((resolve) => setTimeout(resolve, 5_500));
      });
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    expect(uncaught).toEqual([]);
    await expect(fsp.stat(writeLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.stat(sidecarLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 15_000);
});
