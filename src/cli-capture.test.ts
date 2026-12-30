import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const cliPath = path.join(process.cwd(), 'build', 'cli.js');

function runCli(args: string[], env: Record<string, string>): {
  code: number;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync('node', [cliPath, ...args], {
    env: { PATH: process.env.PATH ?? '', KB_LOG_FORMAT: 'text', ...env },
    encoding: 'utf-8',
  });
  if (result.error) throw result.error;
  return {
    code: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('kb capture write policy', () => {
  it('refuses to append and skips running the command when shelf mutations are denied', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-capture-policy-deny-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'project');
      const notePath = path.join(kbDir, 'snapshots.md');
      const markerPath = path.join(tempDir, 'side-effect.txt');
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.writeFile(notePath, '# Snapshots\n', 'utf-8');
      await fsp.writeFile(path.join(kbDir, '.kb-policy.json'), '{"mutations":"deny"}\n', 'utf-8');

      const r = runCli(
        ['capture', '--kb=project', '--append=snapshots.md', '--', 'sh', '-c', `touch "${markerPath}" && printf captured`],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );

      expect(r.code).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain('KB write policy denies mutations');
      await expect(fsp.readFile(notePath, 'utf-8')).resolves.toBe('# Snapshots\n');
      await expect(fsp.stat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects space-separated --note when followed by -- or another flag (#1352)', () => {
    const r1 = runCli(['capture', '--kb=project', '--note', '--', 'echo', 'hi'], {});
    expect(r1.code).toBe(2);
    expect(r1.stderr).toContain('--note requires a value');

    const r2 = runCli(['capture', '--kb=project', '--note', '--allow-fail', '--', 'echo', 'hi'], {});
    expect(r2.code).toBe(2);
    expect(r2.stderr).toContain('--note requires a value');
  });

  it('rejects --language values containing newlines or backticks (#1519)', () => {
    const r1 = runCli(['capture', '--kb=project', '--append=a.md', '--language=js\n```\nINJECTED', '--', 'echo', 'hi'], {});
    expect(r1.code).toBe(2);
    expect(r1.stderr).toContain('invalid --language');

    const r2 = runCli(['capture', '--kb=project', '--append=a.md', '--language=ts`bad', '--', 'echo', 'hi'], {});
    expect(r2.code).toBe(2);
    expect(r2.stderr).toContain('invalid --language');
  });

  it('rejects unsafe integer values for --max-bytes (#1553)', () => {
    const r = runCli(['capture', '--kb=project', '--append=a.md', '--max-bytes=1e308', '--', 'echo', 'hi'], {});
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('invalid --max-bytes');
  });

  it('checks --append target exists and is a regular file before executing the command (#1573)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-capture-preflight-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'alpha');
      const dirTarget = path.join(kbDir, 'dir.md');
      const markerPath = path.join(tempDir, 'side-effect.txt');
      await fsp.mkdir(dirTarget, { recursive: true });

      const missing = runCli(
        ['capture', '--kb=alpha', '--append=does-not-exist.md', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'EXECUTED')`],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(missing.code).toBe(1);
      await expect(fsp.stat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });

      const notFile = runCli(
        ['capture', '--kb=alpha', '--append=dir.md', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'EXECUTED')`],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(notFile.code).toBe(1);
      expect(notFile.stderr).toContain('append target is not a file');
      await expect(fsp.stat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('trims incomplete trailing UTF-8 sequences when truncating at --max-bytes (#1611)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-cli-capture-utf8-'));
    try {
      const rootDir = path.join(tempDir, 'kbs');
      const faissDir = path.join(tempDir, '.faiss');
      const kbDir = path.join(rootDir, 'alpha');
      const notePath = path.join(kbDir, 'out.md');
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.writeFile(notePath, '# Log\n', 'utf-8');

      // "abé" is 4 bytes (61 62 c3 a9); cutting at 3 bytes splits 'é'.
      const r = runCli(
        ['capture', '--kb=alpha', '--append=out.md', '--max-bytes=3', '--', process.execPath, '-e', "process.stdout.write('ab\\u00e9\\u{1F600}')"],
        { KNOWLEDGE_BASES_ROOT_DIR: rootDir, FAISS_INDEX_PATH: faissDir },
      );
      expect(r.code).toBe(0);
      const written = await fsp.readFile(notePath, 'utf-8');
      expect(written).not.toContain('\uFFFD');
      expect(written).toContain('ab');
      expect(written).toContain('truncated');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });
});
