'use strict';

// Issue #1413 — Jest-only stand-in for `signal-exit` (pulled in by
// `proper-lockfile`).
//
// `proper-lockfile/lib/lockfile.js` registers a top-level `onExit(...)` callback
// at module evaluation time. Inside Jest, every `jest.resetModules()` reload
// re-evaluates `proper-lockfile` and `signal-exit@3` against the same test
// file's `process` EventEmitter while resetting `signal-exit`'s module-local
// `loaded` flag. Each reload therefore appends another 18 POSIX signal listeners
// (SIGABRT, SIGALRM, SIGHUP, SIGINT, SIGTERM, ...) and re-wraps `process.emit`
// and `process.reallyExit`, triggering MaxListenersExceededWarning.
//
// This shim mirrors `src/test-support/uuid-shim.ts`: it never ships in `build/`
// (production resolves the real `signal-exit` package). Under Jest, it stores a
// single callback registry on `process` via a Symbol key so repeated
// `jest.resetModules()` reloads attach at most one `'exit'` listener and zero
// POSIX signal listeners, and `jest.setup.cjs` drains all registered disposers
// in `afterAll` so listeners and closures are released when each test file ends.

const STATE_KEY = Symbol.for('kb.jest.signalExitState');
const DISPOSERS_KEY = Symbol.for('kb.jest.signalExitDisposers');

function getState() {
  let state = process[STATE_KEY];
  if (!state) {
    const callbacks = new Set();
    const afterCallbacks = new Set();
    const onProcessExit = (code) => {
      for (const cb of [...callbacks]) {
        try {
          cb(code, null);
        } catch {
          // Best-effort exit cleanup, matching signal-exit.
        }
      }
      for (const cb of [...afterCallbacks]) {
        try {
          cb(code, null);
        } catch {
          // Best-effort exit cleanup, matching signal-exit.
        }
      }
    };
    state = {
      callbacks,
      afterCallbacks,
      loaded: false,
      load() {
        if (state.loaded) return;
        state.loaded = true;
        process.on('exit', onProcessExit);
      },
      unload() {
        if (!state.loaded) return;
        state.loaded = false;
        process.off('exit', onProcessExit);
      },
    };
    process[STATE_KEY] = state;
  }
  return state;
}

function getDisposers() {
  if (!Array.isArray(process[DISPOSERS_KEY])) {
    process[DISPOSERS_KEY] = [];
  }
  return process[DISPOSERS_KEY];
}

function signalExitShim(cb, opts) {
  if (typeof cb !== 'function') {
    throw new TypeError('a callback must be provided for exit handler');
  }
  const state = getState();
  const bucket = opts && opts.alwaysLast ? state.afterCallbacks : state.callbacks;
  state.load();
  bucket.add(cb);

  const disposers = getDisposers();
  let disposed = false;
  const remove = () => {
    if (disposed) return;
    disposed = true;
    bucket.delete(cb);
    const idx = disposers.indexOf(remove);
    if (idx !== -1) disposers.splice(idx, 1);
    if (state.callbacks.size === 0 && state.afterCallbacks.size === 0) {
      state.unload();
    }
  };
  disposers.push(remove);
  return remove;
}

signalExitShim.onExit = signalExitShim;
signalExitShim.load = () => getState().load();
signalExitShim.unload = () => getState().unload();
signalExitShim.signals = () => [];

module.exports = signalExitShim;
