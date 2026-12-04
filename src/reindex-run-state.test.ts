import { describe, expect, it } from '@jest/globals';
import * as os from 'os';
import * as path from 'path';

import {
  isRunStateActiveSync,
  REINDEX_RUN_FILENAME,
  REINDEX_RUN_STALE_MS,
  runStateFilePath,
} from './reindex-run-state.js';

describe('reindex-run-state', () => {
  it('resolves .reindex.run.json under FAISS_INDEX_PATH', () => {
    expect(path.basename(runStateFilePath())).toBe(REINDEX_RUN_FILENAME);
  });

  it('treats a fresh same-host live PID as active', () => {
    const now = new Date();
    expect(
      isRunStateActiveSync(
        { pid: process.pid, started_at: now.toISOString(), hostname: os.hostname() },
        now,
        os.hostname(),
      ),
    ).toBe(true);
  });

  it('rejects aged-out, foreign-host, and non-positive PID states', () => {
    const now = new Date();
    const stale = new Date(now.getTime() - REINDEX_RUN_STALE_MS - 1_000).toISOString();
    expect(
      isRunStateActiveSync(
        { pid: process.pid, started_at: stale, hostname: os.hostname() },
        now,
        os.hostname(),
      ),
    ).toBe(false);
    expect(
      isRunStateActiveSync(
        { pid: process.pid, started_at: now.toISOString(), hostname: `${os.hostname()}-other` },
        now,
        os.hostname(),
      ),
    ).toBe(false);
    expect(
      isRunStateActiveSync(
        { pid: 0, started_at: now.toISOString(), hostname: os.hostname() },
        now,
        os.hostname(),
      ),
    ).toBe(false);
  });
});
