import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const SCRIPT_PATH = path.join(process.cwd(), 'scripts', 'dogfood-hybrid.sh');

describe('scripts/dogfood-hybrid.sh (#1614)', () => {
  it('preserves empty TSV and pipe columns without shifting query/expected', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-dogfood-tsv-'));
    try {
      const kbStub = path.join(tmp, 'kb');
      await fsp.writeFile(
        kbStub,
        `#!/usr/bin/env bash
printf '{"results":[{"metadata":{"relativePath":"%s-hit.md"}}]}\n' "$2"
`,
        'utf-8',
      );
      await fsp.chmod(kbStub, 0o755);

      const queriesFile = path.join(tmp, 'queries.tsv');
      await fsp.writeFile(
        queriesFile,
        [
          '# comment line',
          'mykb\t\tmyquery\tmyquery-hit',
          'mykb\t\tinfoquery\t',
          'pipekb||pipequery|pipequery-hit',
        ].join('\n') + '\n',
        'utf-8',
      );

      const result = spawnSync('bash', [SCRIPT_PATH], {
        encoding: 'utf-8',
        env: { ...process.env, KB_BIN: kbStub, QUERIES_FILE: queriesFile },
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/\|\s*mykb\s*\|\s*\|\s*myquery\s*\|\s*myquery-hit\s*\|\s*@1\s*\|\s*@1\s*\|/);
      expect(result.stdout).toMatch(/\|\s*mykb\s*\|\s*\|\s*infoquery\s*\|\s*\|\s*—\s*\|\s*—\s*\|/);
      expect(result.stdout).toMatch(/\|\s*pipekb\s*\|\s*\|\s*pipequery\s*\|\s*pipequery-hit\s*\|\s*@1\s*\|\s*@1\s*\|/);
      expect(result.stdout).toContain('dense recall:    2 / 2 expected');
      expect(result.stdout).toContain('hybrid recall:   2 / 2 expected');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('exits 0 with an explicit message for a comment-only QUERIES_FILE', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-dogfood-empty-'));
    try {
      const kbStub = path.join(tmp, 'kb');
      await fsp.writeFile(kbStub, '#!/usr/bin/env bash\nexit 0\n', 'utf-8');
      await fsp.chmod(kbStub, 0o755);

      const queriesFile = path.join(tmp, 'empty.tsv');
      await fsp.writeFile(queriesFile, '# just a comment\n\n   # indented\n', 'utf-8');

      const result = spawnSync('bash', [SCRIPT_PATH], {
        encoding: 'utf-8',
        env: { ...process.env, KB_BIN: kbStub, QUERIES_FILE: queriesFile },
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('no queries found in QUERIES_FILE');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
