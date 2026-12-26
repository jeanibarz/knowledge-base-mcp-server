import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

const configRoot = path.resolve(__dirname, '..');

describe('Jest serial project configuration', () => {
  it('keeps both projects aligned across E2E modes', () => {
    const serialPathPatterns = [
      '<rootDir>/src/FaissIndexManager.test.ts',
      '<rootDir>/src/KnowledgeBaseServer.test.ts',
      '<rootDir>/src/cli-doctor.test.ts',
      '<rootDir>/src/docstore-cas.integration.test.ts',
      '<rootDir>/src/docstore-cas.test.ts',
      '<rootDir>/src/recursive-fs-watch.test.ts',
      '<rootDir>/src/reindex-runner.test.ts',
      '<rootDir>/src/transport/http.test.ts',
      '<rootDir>/src/transport/sse.test.ts',
      '<rootDir>/src/triggerWatcher.test.ts',
      '<rootDir>/src/write-lock.test.ts',
      '<rootDir>/tests/stress/',
    ];
    const serialTestMatch = [
      '**/src/FaissIndexManager.test.ts',
      '**/src/KnowledgeBaseServer.test.ts',
      '**/src/cli-doctor.test.ts',
      '**/src/docstore-cas.integration.test.ts',
      '**/src/docstore-cas.test.ts',
      '**/src/recursive-fs-watch.test.ts',
      '**/src/reindex-runner.test.ts',
      '**/src/transport/http.test.ts',
      '**/src/transport/sse.test.ts',
      '**/src/triggerWatcher.test.ts',
      '**/src/write-lock.test.ts',
      '**/tests/stress/**/*.test.ts',
    ];

    for (const e2eEnabled of [false, true]) {
      const config = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          "const { default: config } = await import('./jest.config.js'); console.log(JSON.stringify(config.projects.map(({ displayName, testMatch, testPathIgnorePatterns }) => ({ displayName, testMatch, testPathIgnorePatterns }))));",
        ],
        {
          encoding: 'utf8',
          cwd: configRoot,
          env: { ...process.env, KB_RUN_E2E: e2eEnabled ? '1' : '0' },
        },
      );
      const projects = JSON.parse(config) as Array<{
        displayName: string;
        testMatch: string[];
        testPathIgnorePatterns: string[];
      }>;
      const parallel = projects.find(({ displayName }) => displayName === 'parallel');
      const serial = projects.find(({ displayName }) => displayName === 'serial');
      const expectedSerialTestMatch = [
        ...serialTestMatch,
        ...(e2eEnabled ? ['**/src/e2e/**/*.test.ts'] : []),
      ];

      expect(serial?.testMatch).toEqual(expectedSerialTestMatch);
      expect(serial?.testPathIgnorePatterns).toEqual([
        '/node_modules/',
        ...(e2eEnabled ? [] : ['<rootDir>/src/e2e/']),
      ]);
      expect(parallel?.testPathIgnorePatterns).toEqual([
        '/node_modules/',
        ...serialPathPatterns,
        '<rootDir>/src/e2e/',
      ]);
    }
  });

  it('routes signal-exit through the worker-wide singleton shim in Jest and Stryker configs (#1413)', () => {
    const mapped = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "const { default: jestCfg } = await import('./jest.config.js'); const { createRequire } = await import('node:module'); const req = createRequire(import.meta.url); const strykerCfg = req('./jest.stryker.config.cjs'); console.log(JSON.stringify({ jest: jestCfg.moduleNameMapper['^signal-exit$'], stryker: strykerCfg.moduleNameMapper['^signal-exit$'] }));",
      ],
      { encoding: 'utf8', cwd: configRoot },
    );
    expect(JSON.parse(mapped)).toEqual({
      jest: '<rootDir>/src/test-support/signal-exit-shim.cjs',
      stryker: '<rootDir>/src/test-support/signal-exit-shim.cjs',
    });
  });

  it('does not accumulate process signal listeners or emit MaxListenersExceededWarning across repeated proper-lockfile reloads (#1413)', async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning);
    };
    const trackedSignals: NodeJS.Signals[] = ['SIGABRT', 'SIGALRM', 'SIGHUP', 'SIGINT', 'SIGTERM'];
    const before = Object.fromEntries(trackedSignals.map((sig) => [sig, process.listenerCount(sig)]));

    process.on('warning', onWarning);
    try {
      for (let i = 0; i < 15; i += 1) {
        jest.resetModules();
        await import('proper-lockfile');
      }
      // Allow any async process.emitWarning ticks to flush before asserting.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }

    const after = Object.fromEntries(trackedSignals.map((sig) => [sig, process.listenerCount(sig)]));
    expect(after).toEqual(before);
    expect(warnings.filter((w) => w.name === 'MaxListenersExceededWarning')).toEqual([]);
  });
});
