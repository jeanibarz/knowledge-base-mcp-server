/** @type {import('ts-jest').JestConfigWithTsJest} */

// Issue #222 - the spawn-the-binary E2E suite under `src/e2e/` boots
// `build/index.js` as a child process per test and adds seconds of
// wall-time to a run that is otherwise milliseconds. It is opt-in:
// default `npm test` excludes it via `testPathIgnorePatterns`, while
// `KB_RUN_E2E=1 npm test` (or `KB_RUN_E2E=1 jest src/e2e`) drops the
// exclusion and runs the suite. The tests themselves also `describe.skip`
// when the gate is off, so a contributor who narrows to a specific file
// (`jest --runTestsByPath src/e2e/mcp-binary.e2e.test.ts`) without the
// env var still sees a clean "skipped" line rather than an opaque hang.
const e2eEnabled = process.env.KB_RUN_E2E === '1';

const baseTestMatch = [
  '**/src/**/*.test.ts',
  '**/benchmarks/**/*.test.ts',
  '**/tests/stress/**/*.test.ts',
];

const serialTestMatchFromPath = (pathPattern) => {
  const relativePath = pathPattern
    .replace(/^<rootDir>\//, '')
    .replace(/\/$/, '');

  return pathPattern.endsWith('/')
    ? `**/${relativePath}/**/*.test.ts`
    : `**/${relativePath}`;
};

const serialTestPathPatterns = [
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
  ...(e2eEnabled ? ['<rootDir>/src/e2e/'] : []),
];

const serialTestMatch = serialTestPathPatterns.map(serialTestMatchFromPath);

const babelTransformPackagePattern = [
  '@langchain/community',
  'fast-check',
  'mdast-util-[^/]+',
  'micromark[^/]*',
  'unist-util-[^/]+',
  'character-entities',
  'decode-named-character-reference',
  'dequal',
  'devlop',
].join('|');

const baseConfig = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Issue #661 — `jest.setTimeout(30000)` lifts the per-test timeout so
  // coverage-instrumented runs don't trip Jest's 5s default on the slower
  // Node 20 CI runner (see jest.setup.cjs). Loaded into BOTH projects; the
  // project-level `testTimeout` key is silently ignored under `projects`.
  setupFilesAfterEnv: ['<rootDir>/jest.setup.cjs'],
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    // uuid@14 (nested under @langchain/community 1.x) is ESM-only; jest's CJS
    // runtime can't parse it. Map to the CJS shim — see test-support/uuid-shim.ts.
    '^uuid$': '<rootDir>/src/test-support/uuid-shim.ts',
    // Issue #1413 — proper-lockfile registers a top-level signal-exit@3 hook on
    // every module evaluation; route through a worker-wide singleton bridge so
    // jest.resetModules() does not pile POSIX signal listeners onto `process`.
    '^signal-exit$': '<rootDir>/src/test-support/signal-exit-shim.cjs',
  },
  transform: {
    // Issue #984 / #1355 — @langchain/community's dist .cjs keeps lazy
    // `await import('faiss-node')` calls, and mdast-util-from-markdown (+ its
    // micromark/unist graph) and fast-check@5 are pure ESM; jest's CJS runtime
    // cannot service them without --experimental-vm-modules (which breaks 153
    // other tests process-wide). Transform just these allowlisted packages via
    // babel-jest.
    [`node_modules/(?:${babelTransformPackagePattern})/.+\\.[cm]?js$`]: [
      'babel-jest',
      {
        plugins: [
          '@babel/plugin-transform-dynamic-import',
          '@babel/plugin-transform-modules-commonjs',
        ],
      },
    ],
    '^.+\\.ts$': [
      'ts-jest',
      {
        useESM: true,
      },
    ],
  },
  transformIgnorePatterns: [`/node_modules/(?!(?:${babelTransformPackagePattern})/)`],
};

// Issue #661 — coverage is opt-in via `--coverage` (wired into
// `npm run check`/CI as `npm run test:coverage`), keeping the inner-loop
// `npm test` fast since instrumentation adds noticeable runtime. With a
// multi-`projects` config Jest aggregates coverage globally and enforces
// the threshold from this root object, so these keys live here rather than
// inside `baseConfig`. The denominator is the shippable `src/` tree: test
// files, fixtures, property-test helpers, the spawn-the-binary `e2e/`
// harness, and type declarations are excluded so untested *product* code is
// what moves the numbers.
const coverageConfig = {
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/**/__fixtures__/**',
    '!src/**/__property-tests__/**',
    '!src/**/__mocks__/**',
    '!src/test-support/**',
    '!src/e2e/**',
    '!src/**/*.d.ts',
  ],
  coveragePathIgnorePatterns: [
    '/node_modules/',
    '<rootDir>/build/',
    '<rootDir>/benchmarks/',
  ],
  coverageReporters: ['text-summary', 'lcov', 'json-summary'],
  // V8 coverage keeps Node 24 from re-transpiling untested ESM files and
  // rejecting `import.meta` during coverage collection.
  coverageProvider: 'v8',
  // Baseline measured 2026-06-16 (`jest --coverage`):
  // statements 74.24% · branches 64.41% · functions 79.81% · lines 76.37%.
  // Floors sit a few points under each so the gate catches regressions
  // without flaking on run-to-run jitter — raise them as coverage climbs.
  coverageThreshold: {
    global: {
      statements: 70,
      branches: 60,
      functions: 75,
      lines: 72,
    },
  },
};

export default {
  // Root-level coverage collection uses the root transform, not only the
  // per-project transforms, when instrumenting untested source files.
  ...baseConfig,
  ...coverageConfig,
  // Issue #661 — `--coverage` instrumentation roughly doubles
  // execution time, and a few tests lazily `import()` heavy modules
  // (e.g. FaissIndexManager + its faiss/langchain graph) on first use.
  // Under coverage on the slower Node 20 CI runner that first instrumented
  // import can exceed Jest's 5s default, so raise the ceiling. `testTimeout`
  // is a global-only option (Jest rejects it inside a `projects[]` entry),
  // so it lives here. This only lifts the cap — fast, uninstrumented
  // `npm test` runs are unaffected since they still finish well under it.
  testTimeout: 30000,
  // Issue #1180 — sandbox HOME, the knowledge-base root, the index directory
  // and kb configuration env for the whole run (see jest.global-setup.cjs).
  // Global-only: it must run in the parent process so workers and the child
  // processes tests spawn inherit the sandboxed environment.
  globalSetup: '<rootDir>/jest.global-setup.cjs',
  globalTeardown: '<rootDir>/jest.global-teardown.cjs',
  projects: [
    {
      ...baseConfig,
      displayName: 'parallel',
      testMatch: baseTestMatch,
      testPathIgnorePatterns: [
        '/node_modules/',
        ...serialTestPathPatterns,
        ...(e2eEnabled ? [] : ['<rootDir>/src/e2e/']),
      ],
    },
    {
      ...baseConfig,
      displayName: 'serial',
      testMatch: serialTestMatch,
      testPathIgnorePatterns: [
        '/node_modules/',
        ...(e2eEnabled ? [] : ['<rootDir>/src/e2e/']),
      ],
    },
  ],
};
