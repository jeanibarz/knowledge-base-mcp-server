import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function makeFixture(): { dir: string; buildDir: string; cfgDir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kb-dotenv-'));
  const buildDir = path.join(dir, 'build');
  const cfgDir = path.join(buildDir, 'config');
  mkdirSync(buildDir, { recursive: true });
  cpSync(path.join(process.cwd(), 'build/load-dotenv.js'), path.join(buildDir, 'load-dotenv.js'));
  cpSync(path.join(process.cwd(), 'build/config'), cfgDir, { recursive: true });
  symlinkSync(path.join(process.cwd(), 'node_modules'), path.join(dir, 'node_modules'));
  return { dir, buildDir, cfgDir };
}

describe('load-dotenv', () => {
  it.each(['src/cli.ts', 'src/index.ts'])('%s imports ./load-dotenv.js before all other imports', (relPath) => {
    const full = path.join(process.cwd(), relPath);
    const lines = readFileSync(full, 'utf-8').split(/\r?\n/);
    const firstImport = lines.find((line) => line.startsWith('import '));
    expect(firstImport).toBe("import './load-dotenv.js';");
  });

  it('populates config/provider.js constants from .env before evaluation without overriding process env', () => {
    const { dir, buildDir, cfgDir } = makeFixture();
    try {
      writeFileSync(
        path.join(dir, '.env'),
        [
          'EMBEDDING_PROVIDER=openai',
          'OPENAI_BASE_URL=http://127.0.0.1:11438/v1',
          'OPENAI_API_KEY=local',
          'INDEXING_BATCH_SIZE=128',
        ].join('\n'),
        'utf-8',
      );
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import ${JSON.stringify(path.join(buildDir, 'load-dotenv.js'))};`
          + `const p = await import(${JSON.stringify(path.join(cfgDir, 'provider.js'))});`
          + 'console.log(JSON.stringify({'
          + 'provider: p.EMBEDDING_PROVIDER,'
          + 'base: p.OPENAI_BASE_URL,'
          + 'overridden: p.OPENAI_BASE_URL_OVERRIDDEN,'
          + 'key: process.env.OPENAI_API_KEY,'
          + 'batch: process.env.INDEXING_BATCH_SIZE,'
          + '}));',
        ],
        {
          env: { PATH: process.env.PATH ?? '', OPENAI_API_KEY: 'existing-key' },
          encoding: 'utf-8',
        },
      );
      expect(JSON.parse(out.trim())).toEqual({
        provider: 'openai',
        base: 'http://127.0.0.1:11438/v1',
        overridden: true,
        key: 'existing-key',
        batch: '128',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles missing .env cleanly', () => {
    const { dir, buildDir, cfgDir } = makeFixture();
    try {
      const out = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import ${JSON.stringify(path.join(buildDir, 'load-dotenv.js'))};`
          + `const p = await import(${JSON.stringify(path.join(cfgDir, 'provider.js'))});`
          + 'console.log(JSON.stringify({provider: p.EMBEDDING_PROVIDER, overridden: p.OPENAI_BASE_URL_OVERRIDDEN}));',
        ],
        {
          env: { PATH: process.env.PATH ?? '' },
          encoding: 'utf-8',
        },
      );
      expect(JSON.parse(out.trim())).toEqual({
        provider: 'huggingface',
        overridden: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
