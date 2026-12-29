import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it } from '@jest/globals';

const SCRIPT_PATH = path.resolve(process.cwd(), 'benchmarks', 'scripts', 'prefab_prefaces.mjs');

describe('benchmarks/scripts/prefab_prefaces.mjs CLI validation (#1574)', () => {
  it.each(['0', '-1', '1.5', 'abc', '9007199254740992', ''])(
    'exits non-zero for invalid --file-concurrency=%j',
    (value) => {
      const result = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          '--dataset=scifact',
          '--corpus=/nonexistent/corpus.jsonl',
          `--file-concurrency=${value}`,
        ],
        { encoding: 'utf8' },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('--file-concurrency must be a positive safe integer');
    },
  );
});
