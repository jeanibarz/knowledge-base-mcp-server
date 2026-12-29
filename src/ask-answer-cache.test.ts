import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  AnswerCache,
  ANSWER_CACHE_SCHEMA_VERSION,
  answerCacheDir,
  computeAnswerCacheKey,
  defaultAnswerCache,
  fingerprintPackedSnippets,
  normalizeAnswerCacheQuery,
  sha256Hex,
  type AnswerCacheKeyInput,
} from './ask-answer-cache.js';

// Independent ground-truth walk of the answer-cache dir, reimplemented here so
// accounting assertions cross-check the cache's running total against a
// separate scan (never against the production size function it reconciles with).
async function rescanAnswerDiskSizeBytes(indexPath: string): Promise<number> {
  const dir = answerCacheDir(indexPath);
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return 0;
  }
  let total = 0;
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    try {
      total += (await fsp.stat(path.join(dir, name))).size;
    } catch {
      // raced with an eviction/removal — not counted
    }
  }
  return total;
}

function baseKeyInput(): AnswerCacheKeyInput {
  return {
    query: 'What changed in the deploy?',
    embeddingModel: 'ollama__nomic-embed-text-latest',
    llmProfile: 'env',
    llmEndpoint: 'http://127.0.0.1:8080/v1/chat/completions',
    llmModel: 'local-model',
    redactionEnabled: false,
    temperature: 0.2,
    systemPrompt: 'system',
    context: [
      { chunk_id: 'ops/deploys.md#L10-L18', content_sha256: sha256Hex('snippet-a') },
    ],
  };
}

describe('answer cache key (#656)', () => {
  it('is deterministic for identical inputs', () => {
    expect(computeAnswerCacheKey(baseKeyInput())).toBe(computeAnswerCacheKey(baseKeyInput()));
  });

  it('normalizes whitespace and unicode in the query', () => {
    const a = computeAnswerCacheKey({ ...baseKeyInput(), query: '  What   changed in the deploy? ' });
    const b = computeAnswerCacheKey(baseKeyInput());
    expect(a).toBe(b);
    expect(normalizeAnswerCacheQuery('  a\t b  ')).toBe('a b');
  });

  it.each([
    ['query', { query: 'something else' }],
    ['embedding model', { embeddingModel: 'other-model' }],
    ['llm profile', { llmProfile: 'other' }],
    ['llm endpoint', { llmEndpoint: 'http://127.0.0.1:9000/v1/chat/completions' }],
    // #1346 — switching the configured model or toggling outbound redaction
    // changes what the LLM saw, so a cached answer must not carry over.
    ['llm model', { llmModel: 'acme/other-model' }],
    ['outbound redaction state', { redactionEnabled: true }],
    ['temperature', { temperature: 0.7 }],
    ['system prompt', { systemPrompt: 'different' }],
    ['task context', { taskContext: 'now with task context' }],
  ])('changes when the %s changes', (_label, override) => {
    expect(computeAnswerCacheKey({ ...baseKeyInput(), ...override }))
      .not.toBe(computeAnswerCacheKey(baseKeyInput()));
  });

  it('changes when the retrieved-context fingerprint changes', () => {
    const changed = computeAnswerCacheKey({
      ...baseKeyInput(),
      context: [{ chunk_id: 'ops/deploys.md#L10-L18', content_sha256: sha256Hex('snippet-b') }],
    });
    expect(changed).not.toBe(computeAnswerCacheKey(baseKeyInput()));
  });

  it('fingerprints packed snippets by chunk id and content hash', () => {
    expect(fingerprintPackedSnippets([
      { chunkId: 'c1', text: 'hello' },
      { chunkId: null, text: 'world' },
    ])).toEqual([
      { chunk_id: 'c1', content_sha256: sha256Hex('hello') },
      { chunk_id: null, content_sha256: sha256Hex('world') },
    ]);
  });
});

describe('AnswerCache storage (#656)', () => {
  let dir: string;
  const itPosixNonRoot =
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)
      ? it.skip
      : it;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-answer-cache-'));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('round-trips an answer when enabled', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const key = computeAnswerCacheKey(baseKeyInput());
    expect(await cache.get(key)).toBeNull();
    expect((await cache.stats()).corruptions).toBe(0);
    await cache.set(key, { answer: 'cached answer', model: 'qwen3' });
    expect(await cache.get(key)).toEqual({ answer: 'cached answer', model: 'qwen3' });
    const stats = await cache.stats();
    expect(stats.writes).toBe(1);
    expect(stats.hits).toBe(1);
    expect(stats.outcomes).toEqual({ hit: 1, miss: 1, not_applicable: 0 });
    expect(stats.disk_size_bytes).toBeGreaterThan(0);
  });

  it('stores entries under the cache root as 64-hex .json files', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const key = computeAnswerCacheKey(baseKeyInput());
    await cache.set(key, { answer: 'a', model: null });
    const entries = await fsp.readdir(answerCacheDir(dir));
    expect(entries).toContain(`${key}.json`);
    const stored = JSON.parse(await fsp.readFile(path.join(answerCacheDir(dir), `${key}.json`), 'utf-8'));
    expect(stored.schema_version).toBe(ANSWER_CACHE_SCHEMA_VERSION);
    expect(stored.key).toBe(key);
  });

  it('is a no-op when disabled', async () => {
    const cache = new AnswerCache({ enabled: false, indexPath: dir });
    const key = computeAnswerCacheKey(baseKeyInput());
    await cache.set(key, { answer: 'a', model: null });
    expect(await cache.get(key)).toBeNull();
    expect(await fsp.readdir(answerCacheDir(dir)).catch(() => [])).toEqual([]);
    expect((await cache.stats()).outcomes).toEqual({ hit: 0, miss: 0, not_applicable: 1 });
  });

  it('drops and misses on a corrupt entry', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const key = computeAnswerCacheKey(baseKeyInput());
    await fsp.mkdir(answerCacheDir(dir), { recursive: true });
    const file = path.join(answerCacheDir(dir), `${key}.json`);
    await fsp.writeFile(file, '{not valid json', 'utf-8');
    expect(await cache.get(key)).toBeNull();
    await expect(fsp.access(file)).rejects.toBeDefined();
    expect((await cache.stats()).corruptions).toBe(1);
  });

  itPosixNonRoot('TS-CACHE-830: treats transient disk read errors as misses without evicting the entry', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const key = computeAnswerCacheKey(baseKeyInput());
    await cache.set(key, { answer: 'cached answer', model: 'qwen3' });
    const file = path.join(answerCacheDir(dir), `${key}.json`);
    const original = await fsp.readFile(file);
    await fsp.chmod(file, 0o000);
    try {
      expect(await cache.get(key)).toBeNull();
      expect((await cache.stats()).corruptions).toBe(0);
    } finally {
      if (await fsp.access(file).then(() => true).catch(() => false)) {
        await fsp.chmod(file, 0o600);
      }
    }
    expect(await fsp.readFile(file)).toEqual(original);
  });

  it('evicts oldest entries when over the disk cap', async () => {
    const keyOld = computeAnswerCacheKey({ ...baseKeyInput(), query: 'old' });
    const keyNew = computeAnswerCacheKey({ ...baseKeyInput(), query: 'new' });

    // Size the cap to exactly one entry so the second write evicts the first.
    const probe = new AnswerCache({ enabled: true, indexPath: dir });
    await probe.set(keyOld, { answer: 'old answer', model: null });
    const oldEntry = path.join(answerCacheDir(dir), `${keyOld}.json`);
    const entrySize = (await fsp.stat(oldEntry)).size;
    const oldTimestamp = new Date(Date.now() - 60_000);
    await fsp.utimes(oldEntry, oldTimestamp, oldTimestamp);

    const cache = new AnswerCache({ enabled: true, indexPath: dir, diskMaxBytes: entrySize });
    await cache.set(keyNew, { answer: 'new answer', model: null });

    expect(await cache.get(keyOld)).toBeNull();
    expect(await cache.get(keyNew)).toEqual({ answer: 'new answer', model: null });
  });

  it('amortizes the disk scan across writes instead of rescanning on every set (#1122)', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const cacheDir = answerCacheDir(dir);
    const readdirSpy = jest.spyOn(fsp, 'readdir');
    try {
      for (let index = 0; index < 40; index += 1) {
        await cache.set(
          computeAnswerCacheKey({ ...baseKeyInput(), query: `q-${index}` }),
          { answer: `answer-${index}`, model: null },
        );
      }
      // The disk cap's size scan reads the cache directory. Under the old
      // scan-on-every-write behavior this fired on all 40 writes; the amortized
      // total reconciles at most once across a sub-interval run.
      const scans = readdirSpy.mock.calls.filter((call) => call[0] === cacheDir).length;
      expect(scans).toBeLessThanOrEqual(1);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('keeps incremental byte accounting aligned with a ground-truth rescan (#1122)', async () => {
    const cache = new AnswerCache({ enabled: true, indexPath: dir });
    const k1 = computeAnswerCacheKey({ ...baseKeyInput(), query: 'q1' });
    const k2 = computeAnswerCacheKey({ ...baseKeyInput(), query: 'q2' });

    await cache.set(k1, { answer: 'first', model: null });
    expect((await cache.stats()).disk_size_bytes).toBe(await rescanAnswerDiskSizeBytes(dir));

    // Overwriting the same key must apply a size delta, not double-count.
    await cache.set(k1, { answer: 'first rewritten with a much longer answer body', model: 'm' });
    expect((await cache.stats()).disk_size_bytes).toBe(await rescanAnswerDiskSizeBytes(dir));

    await cache.set(k2, { answer: 'second', model: null });
    expect((await cache.stats()).disk_size_bytes).toBe(await rescanAnswerDiskSizeBytes(dir));
  });

  it('reconciles out-of-band drift to ground truth within a bounded number of scans (#1122)', async () => {
    // A large cap so the run stays about accounting/reconcile, not eviction.
    const cache = new AnswerCache({ enabled: true, indexPath: dir, diskMaxBytes: 64 * 1024 * 1024 });
    const cacheDir = answerCacheDir(dir);

    const seedKey = computeAnswerCacheKey({ ...baseKeyInput(), query: 'seed' });
    await cache.set(seedKey, { answer: 'seed answer', model: null });
    // Remove the seed entry behind the cache's back: the running total now
    // overcounts by the seed's bytes until a reconcile corrects it.
    await fsp.rm(path.join(cacheDir, `${seedKey}.json`));

    const readdirSpy = jest.spyOn(fsp, 'readdir');
    // Drive well past the 64-write reconcile interval so the periodic rescan
    // fires and corrects the stale total.
    for (let index = 0; index < 80; index += 1) {
      await cache.set(
        computeAnswerCacheKey({ ...baseKeyInput(), query: `fill-${index}` }),
        { answer: `fill answer ${index}`, model: null },
      );
    }
    const scans = readdirSpy.mock.calls.filter((call) => call[0] === cacheDir).length;
    readdirSpy.mockRestore();

    // The periodic reconcile fired at least once across the interval yet stayed
    // bounded (not once per write), and corrected the drifted total: without the
    // reconcile the running total would still overcount the removed seed entry.
    expect(scans).toBeGreaterThanOrEqual(1);
    expect(scans).toBeLessThanOrEqual(3);
    expect((await cache.stats()).disk_size_bytes).toBe(await rescanAnswerDiskSizeBytes(dir));
  });

  it('defaults to disabled (opt-in)', () => {
    expect(defaultAnswerCache.enabled).toBe(false);
  });

  it('does not unlink another writer tmp file when failing to acquire the lock (#1511)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-answer-cache-tmp-race-'));
    const cacheDir = answerCacheDir(dir);
    await fsp.mkdir(cacheDir, { recursive: true });
    const properLockfile = await import('proper-lockfile');
    const release = await properLockfile.lock(cacheDir, {
      lockfilePath: path.join(cacheDir, '.kb-answer-cache.lock'),
      stale: 30_000,
    });
    const fixedNow = 1_700_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedNow);
    const cache = new AnswerCache({ indexPath: dir, enabled: true });
    const key = computeAnswerCacheKey(baseKeyInput());
    const predictableTmp = path.join(cacheDir, `${key}.json.${process.pid}.${fixedNow}.tmp`);
    await fsp.writeFile(predictableTmp, 'in-flight-writer-a', 'utf-8');
    try {
      await cache.set(key, { answer: 'writer-b', model: null });
      await expect(fsp.readFile(predictableTmp, 'utf-8')).resolves.toBe('in-flight-writer-a');
    } finally {
      nowSpy.mockRestore();
      await release().catch(() => undefined);
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
