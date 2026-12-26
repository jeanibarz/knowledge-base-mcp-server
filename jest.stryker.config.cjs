/** @type {import('ts-jest').JestConfigWithTsJest} */

// Issue #651 — a dedicated, single-project Jest config for Stryker mutation
// testing. The main `jest.config.js` uses a multi-`projects` layout plus a
// global `coverageThreshold`; Stryker's jest-runner drives Jest with only the
// tests related to each mutant, so those coverage floors would "fail" every
// mutant run and the `projects` indirection confuses the runner. This config
// mirrors the ESM/ts-jest transform from `baseConfig` but flattens it to one
// project, drops coverage gating, and scopes `testMatch` to the focused unit
// tests that cover the curated `mutate` set in stryker.conf.json.
//
// Issue #1076 — the langchain-1.x accommodations from `jest.config.js` (uuid
// ESM shim + @langchain/community CJS transform) must be mirrored here too:
// the stryker-scope tests load langchain transitively, and without them the
// dry run dies on `require('uuid')` before any mutant runs (nightly broken
// since the #981 dep refresh).
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.cjs'],
  // Issue #1180 — hermetic HOME / knowledge-base root / index dir / kb env.
  globalSetup: '<rootDir>/jest.global-setup.cjs',
  globalTeardown: '<rootDir>/jest.global-teardown.cjs',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    // uuid@14 (nested under @langchain/community 1.x) is ESM-only; jest's CJS
    // runtime can't parse it. Map to the CJS shim — see test-support/uuid-shim.ts.
    '^uuid$': '<rootDir>/src/test-support/uuid-shim.ts',
    // Issue #1413 — mirror jest.config.js so signal-exit stays a worker-wide singleton.
    '^signal-exit$': '<rootDir>/src/test-support/signal-exit-shim.cjs',
  },
  transform: {
    // Issue #984 — @langchain/community's dist .cjs keeps lazy
    // `await import('faiss-node')` calls; jest's CJS runtime cannot service
    // real dynamic imports without --experimental-vm-modules. Transform just
    // this package so import() becomes require().
    'node_modules/@langchain/community/.+\\.[cm]?js$': [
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
  transformIgnorePatterns: ['/node_modules/(?!@langchain/community/)'],
  testMatch: [
    '**/src/chunk-id.test.ts',
    '**/src/redaction.test.ts',
    '**/src/secret-scanner.test.ts',
    '**/src/lexical-bm25.test.ts',
    '**/src/hybrid-retrieval.test.ts',
    '**/src/injection-guard.test.ts',
    '**/src/sensitivity-policy.test.ts',
    '**/src/kb-write-policy.test.ts',
    '**/src/relevance-judge.test.ts',
  ],
  testTimeout: 30000,
};
