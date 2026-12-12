const warnMock = jest.fn();
jest.mock('./logger.js', () => ({
  logger: { warn: (...a: unknown[]) => warnMock(...a), info: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));

import { BackgroundRefreshCoordinator } from './retrieve-refresh.js';
import { resolveRetrieveRefreshMode } from './config/retrieval.js';

describe('BackgroundRefreshCoordinator (#1228)', () => {
  beforeEach(() => warnMock.mockReset());

  it('a burst joins the in-flight run with no rerun; the next trigger after it starts a new one', async () => {
    const c = new BackgroundRefreshCoordinator();
    let release!: () => void;
    const run = jest.fn(() => new Promise<void>((r) => { release = r; }));
    c.trigger('m', run);
    c.trigger('m', run);
    c.trigger('m', run);
    expect(c.isRefreshing('m')).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await c.idle();
    expect(run).toHaveBeenCalledTimes(1);
    expect(c.isRefreshing('m')).toBe(false);
    c.trigger('m', run);
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await c.idle();
  });

  it('settled() reports success or the failure of the run, even after it finished', async () => {
    const c = new BackgroundRefreshCoordinator();
    await c.settled('m');
    let release!: () => void;
    c.trigger('m', () => new Promise<void>((r) => { release = r; }));
    let done = false;
    const w = c.settled('m').then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    release();
    await w;
    expect(done).toBe(true);
  });

  it('keys are independent', async () => {
    const c = new BackgroundRefreshCoordinator();
    const run = jest.fn().mockResolvedValue(undefined);
    c.trigger('a', run);
    c.trigger('b', run);
    await c.idle();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('logs failures instead of throwing and allows a later run', async () => {
    const c = new BackgroundRefreshCoordinator();
    c.trigger('m', () => Promise.reject(new Error('boom')));
    await expect(c.idle()).resolves.toBeUndefined();
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('boom'));
    const run = jest.fn().mockResolvedValue(undefined);
    c.trigger('m', run);
    await c.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('BackgroundRefreshCoordinator.settled outcomes (#1228)', () => {
  it('reports ok for a successful run and the error for a failed one', async () => {
    const c = new BackgroundRefreshCoordinator();
    c.trigger('ok', () => Promise.resolve());
    await expect(c.settled('ok')).resolves.toEqual({ ok: true });
    const boom = new Error('boom');
    c.trigger('bad', () => Promise.reject(boom));
    await expect(c.settled('bad')).resolves.toEqual({ ok: false, error: boom });
    // Still reported after the run has already finished and left the in-flight map.
    await c.idle();
    await expect(c.settled('bad')).resolves.toEqual({ ok: false, error: boom });
  });
});

describe('BackgroundRefreshCoordinator pending follow-up (RFC 022)', () => {
  beforeEach(() => warnMock.mockReset());

  function gated() {
    const releases: Array<() => void> = [];
    const run = jest.fn(() => new Promise<void>((r) => { releases.push(r); }));
    return { run, releases };
  }

  it('a followUp trigger during an in-flight run starts exactly one follow-up after it settles', async () => {
    const c = new BackgroundRefreshCoordinator();
    const first = gated();
    const follow = gated();
    c.trigger('m', first.run);
    c.trigger('m', follow.run, { followUp: true });
    expect(c.hasPending('m')).toBe(true);
    expect(follow.run).not.toHaveBeenCalled();
    first.releases[0]();
    await new Promise((r) => setImmediate(r));
    // Handed over without a gap: still refreshing, pending consumed, follow-up running.
    expect(c.isRefreshing('m')).toBe(true);
    expect(c.hasPending('m')).toBe(false);
    expect(follow.run).toHaveBeenCalledTimes(1);
    follow.releases[0]();
    await c.idle();
    expect(first.run).toHaveBeenCalledTimes(1);
    expect(follow.run).toHaveBeenCalledTimes(1);
    expect(c.isRefreshing('m')).toBe(false);
  });

  it('many followUp triggers coalesce into one follow-up run', async () => {
    const c = new BackgroundRefreshCoordinator();
    const first = gated();
    const follow = gated();
    c.trigger('m', first.run);
    for (let i = 0; i < 5; i += 1) c.trigger('m', follow.run, { followUp: true });
    first.releases[0]();
    await new Promise((r) => setImmediate(r));
    follow.releases[0]();
    await c.idle();
    expect(follow.run).toHaveBeenCalledTimes(1);
  });

  it('a followUp trigger on an idle key just starts a run and leaves nothing pending', async () => {
    const c = new BackgroundRefreshCoordinator();
    const run = jest.fn().mockResolvedValue(undefined);
    c.trigger('m', run, { followUp: true });
    expect(c.hasPending('m')).toBe(false);
    await c.idle();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('plain (read) triggers never set pending, so existing join behavior is unchanged', async () => {
    const c = new BackgroundRefreshCoordinator();
    const first = gated();
    const other = jest.fn().mockResolvedValue(undefined);
    c.trigger('m', first.run);
    c.trigger('m', other);
    expect(c.hasPending('m')).toBe(false);
    first.releases[0]();
    await c.idle();
    expect(other).not.toHaveBeenCalled();
  });

  it('runs the follow-up even when the in-flight run failed, and never throws', async () => {
    const c = new BackgroundRefreshCoordinator();
    let fail!: (e: Error) => void;
    c.trigger('m', () => new Promise<void>((_, rej) => { fail = rej; }));
    const follow = jest.fn().mockResolvedValue(undefined);
    c.trigger('m', follow, { followUp: true });
    fail(new Error('first failed'));
    await expect(c.idle()).resolves.toBeUndefined();
    expect(follow).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('first failed'));
    await expect(c.settled('m')).resolves.toEqual({ ok: true });
  });

  it('a followUp trigger during the follow-up queues one more (bounded at one pending)', async () => {
    const c = new BackgroundRefreshCoordinator();
    const a = gated();
    const b = gated();
    const d = gated();
    c.trigger('m', a.run);
    c.trigger('m', b.run, { followUp: true });
    a.releases[0]();
    await new Promise((r) => setImmediate(r));
    c.trigger('m', d.run, { followUp: true });
    c.trigger('m', d.run, { followUp: true });
    b.releases[0]();
    await new Promise((r) => setImmediate(r));
    d.releases[0]();
    await c.idle();
    expect(b.run).toHaveBeenCalledTimes(1);
    expect(d.run).toHaveBeenCalledTimes(1);
  });
});

describe('resolveRetrieveRefreshMode', () => {
  it.each([
    [undefined, 'sync'], ['', 'sync'], ['sync', 'sync'], ['ASYNC', 'async'], [' off ', 'off'], ['bogus', 'sync'],
  ])('%j -> %s', (raw, expected) => {
    expect(resolveRetrieveRefreshMode({ KB_RETRIEVE_REFRESH_MODE: raw })).toBe(expected);
  });
});