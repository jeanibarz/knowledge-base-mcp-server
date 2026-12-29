import { describe, expect, it } from '@jest/globals';

import {
  parseProviderBreakerCooldownMs,
  parseProviderBreakerEnabled,
  parseProviderBreakerFailureThreshold,
  parseProviderCircuitKey,
  ProviderBreakerRegistry,
  ProviderCircuitOpenError,
} from './provider-breaker.js';

describe('ProviderBreakerRegistry', () => {
  it('opens after the configured consecutive failure threshold and fast-fails', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 2,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'embedding:ollama:http://localhost:11434:nomic';

    await expect(breaker.run(key, async () => {
      throw new Error('down once');
    })).rejects.toThrow('down once');
    await expect(breaker.run(key, async () => {
      throw new Error('down twice');
    })).rejects.toThrow('down twice');

    await expect(breaker.run(key, async () => 'must not run')).rejects.toMatchObject({
      name: 'ProviderCircuitOpenError',
      code: 'PROVIDER_UNAVAILABLE',
      key,
      retryAfterMs: 500,
    });
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'open',
      consecutive_failures: 2,
      opened_at_ms: 1_000,
    })]);

    now += 499;
    await expect(breaker.run(key, async () => 'still blocked')).rejects.toBeInstanceOf(ProviderCircuitOpenError);
  });

  it('allows one half-open probe after cooldown and closes on success', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    await expect(breaker.run(key, async () => {
      throw new Error('unavailable');
    })).rejects.toThrow('unavailable');
    now += 500;

    await expect(breaker.run(key, async () => 'ok')).resolves.toBe('ok');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'closed',
      consecutive_failures: 0,
      opened_at_ms: null,
    })]);
  });

  it('rejects a second concurrent half-open probe', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    await expect(breaker.run(key, async () => {
      throw new Error('unavailable');
    })).rejects.toThrow('unavailable');
    now += 500;

    let resolveProbe: (value: string) => void = () => {};
    const firstProbe = breaker.run(key, () => new Promise<string>((resolve) => {
      resolveProbe = resolve;
    }));

    await expect(breaker.run(key, async () => 'second probe')).rejects.toMatchObject({
      name: 'ProviderCircuitOpenError',
    });
    resolveProbe('ok');
    await expect(firstProbe).resolves.toBe('ok');
  });

  it('reopens when the half-open probe fails', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'embedding:openai:https://api.openai.com/v1/embeddings:text-embedding-3-small';

    await expect(breaker.run(key, async () => {
      throw new Error('down');
    })).rejects.toThrow('down');
    now += 500;
    await expect(breaker.run(key, async () => {
      throw new Error('probe failed');
    })).rejects.toThrow('probe failed');

    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'open',
      consecutive_failures: 2,
      opened_at_ms: 1_500,
    })]);
  });

  it('does not trip on failures the caller classifies as terminal', async () => {
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    await expect(breaker.run(key, async () => {
      throw new Error('bad request');
    }, { shouldRecordFailure: () => false })).rejects.toThrow('bad request');

    await expect(breaker.run(key, async () => 'still allowed')).resolves.toBe('still allowed');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'closed',
      consecutive_failures: 0,
    })]);
  });

  it('counts cumulative open transitions and reports remaining cooldown (issue #747)', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'embedding:ollama:http://localhost:11434:nomic';

    // First trip: closed -> open.
    await expect(breaker.run(key, async () => {
      throw new Error('down');
    })).rejects.toThrow('down');
    now += 200; // 300ms of the 500ms cooldown remains.
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'open',
      opened_total: 1,
      retry_after_ms: 300,
    })]);

    // Cooldown elapses, half-open probe fails: second open transition.
    now += 300;
    await expect(breaker.run(key, async () => {
      throw new Error('probe down');
    })).rejects.toThrow('probe down');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'open',
      opened_total: 2,
      retry_after_ms: 500,
    })]);
  });

  it('reports zero cooldown for closed breakers (issue #747)', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    await expect(breaker.run(key, async () => {
      throw new Error('down');
    })).rejects.toThrow('down');
    now += 500;
    await expect(breaker.run(key, async () => 'ok')).resolves.toBe('ok');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'closed',
      opened_total: 1,
      retry_after_ms: 0,
    })]);
  });

  it('keeps the circuit half-open when the probe fails with a non-provider error (#1346)', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 1,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    await expect(breaker.run(key, async () => {
      throw new Error('provider down');
    })).rejects.toThrow('provider down');
    now += 500;

    // The half-open probe throws a failure the caller does NOT attribute to the
    // provider (e.g. a local policy-guard or auth rejection). It must not be
    // counted as a healthy response — the circuit stays half-open so a real
    // provider outcome still decides the transition.
    await expect(breaker.run(key, async () => {
      throw new Error('caller-side abort');
    }, { shouldRecordFailure: () => false })).rejects.toThrow('caller-side abort');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'half-open',
      consecutive_failures: 1,
    })]);

    // A subsequent probe is still admitted (the previous one released its slot)
    // and a genuine success closes the circuit.
    await expect(breaker.run(key, async () => 'ok')).resolves.toBe('ok');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'closed',
      consecutive_failures: 0,
    })]);
  });

  it('records a single open transition when concurrent in-flight failures trip the threshold (#1346)', async () => {
    let now = 1_000;
    const breaker = new ProviderBreakerRegistry({
      failureThreshold: 2,
      cooldownMs: 500,
      now: () => now,
    });
    const key = 'embedding:ollama:http://localhost:11434:nomic';

    // Three actions admitted while closed, failed in order with a clock bump
    // before the third so a stale re-open would be visible in opened_at_ms.
    const releases: Array<() => void> = [];
    const hold = (msg: string) => () => new Promise<never>((_resolve, reject) => {
      releases.push(() => reject(new Error(msg)));
    });
    const first = breaker.run(key, hold('down once'));
    const second = breaker.run(key, hold('down twice'));
    const third = breaker.run(key, hold('down thrice'));

    releases[0]();
    await expect(first).rejects.toThrow('down once');
    releases[1]();
    await expect(second).rejects.toThrow('down twice');
    now += 100;
    releases[2]();
    await expect(third).rejects.toThrow('down thrice');

    // The second failure opened the circuit at t=1000 (advancing epoch); the
    // third started in the prior closed epoch and is ignored so it cannot bump
    // consecutive_failures, opened_total, or overwrite opened_at_ms.
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'open',
      consecutive_failures: 2,
      opened_total: 1,
      opened_at_ms: 1_000,
    })]);
  });

  it('ignores stale-epoch settlements and probe releases during half-open (#1567)', async () => {
    let now = 0;
    const breaker = new ProviderBreakerRegistry({
      enabled: true,
      failureThreshold: 2,
      cooldownMs: 1_000,
      now: () => now,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';

    const deferred = () => {
      let resolve!: (value: string) => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };

    const staleAbort = deferred();
    const staleFail = deferred();
    const staleOk = deferred();
    const pAbort = breaker.run(key, () => staleAbort.promise, { shouldRecordFailure: () => false });
    const pFail = breaker.run(key, () => staleFail.promise);
    const pOk = breaker.run(key, () => staleOk.promise);

    // Trip the circuit closed -> open at t=0.
    await expect(breaker.run(key, async () => { throw new Error('f1'); })).rejects.toThrow('f1');
    await expect(breaker.run(key, async () => { throw new Error('f2'); })).rejects.toThrow('f2');

    // Advance past cooldown and admit the single half-open probe.
    now = 1_000;
    const probe = deferred();
    const pProbe = breaker.run(key, () => probe.promise);
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      key,
      state: 'half-open',
      consecutive_failures: 2,
      opened_at_ms: 0,
      half_open_probe_in_flight: true,
      opened_total: 1,
    })]);

    // Pre-open non-provider failure must not release the active probe slot.
    staleAbort.reject(new Error('stale abort'));
    await expect(pAbort).rejects.toThrow('stale abort');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'half-open',
      half_open_probe_in_flight: true,
    })]);
    await expect(breaker.run(key, async () => 'second probe')).rejects.toBeInstanceOf(ProviderCircuitOpenError);

    // Pre-open failure must not reopen the half-open circuit.
    now = 3_000;
    staleFail.reject(new Error('stale fail'));
    await expect(pFail).rejects.toThrow('stale fail');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'half-open',
      consecutive_failures: 2,
      opened_at_ms: 0,
      half_open_probe_in_flight: true,
      opened_total: 1,
    })]);

    // Pre-open success must not close the half-open circuit.
    staleOk.resolve('stale ok');
    await expect(pOk).resolves.toBe('stale ok');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'half-open',
      consecutive_failures: 2,
      opened_at_ms: 0,
      half_open_probe_in_flight: true,
      opened_total: 1,
    })]);

    // Only the active half-open probe closes the circuit.
    probe.resolve('probe ok');
    await expect(pProbe).resolves.toBe('probe ok');
    expect(breaker.snapshot()).toEqual([expect.objectContaining({
      state: 'closed',
      consecutive_failures: 0,
      opened_at_ms: null,
      half_open_probe_in_flight: false,
      opened_total: 1,
    })]);
  });

  it('ignores settlements from permits acquired before reset() (#1567)', async () => {
    const breaker = new ProviderBreakerRegistry({ failureThreshold: 1, cooldownMs: 1_000 });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';
    let rejectBeforeReset!: (err: Error) => void;
    const beforeReset = breaker.run(key, () => new Promise<never>((_res, rej) => { rejectBeforeReset = rej; }));
    breaker.reset();
    rejectBeforeReset(new Error('late pre-reset failure'));
    await expect(beforeReset).rejects.toThrow('late pre-reset failure');
    expect(breaker.snapshot()).toEqual([]);
  });

  it('bypasses all state tracking when disabled', async () => {
    const breaker = new ProviderBreakerRegistry({
      enabled: false,
      failureThreshold: 1,
      cooldownMs: 500,
    });
    const key = 'llm:local:http://127.0.0.1:8080/v1/chat/completions:qwen';
    let calls = 0;

    for (let i = 0; i < 2; i += 1) {
      await expect(breaker.run(key, async () => {
        calls += 1;
        throw new Error('still called');
      })).rejects.toThrow('still called');
    }

    expect(calls).toBe(2);
    expect(breaker.snapshot()).toEqual([]);
  });
});

describe('provider breaker env parsing', () => {
  it('defaults on and accepts common off spellings', () => {
    expect(parseProviderBreakerEnabled(undefined)).toBe(true);
    expect(parseProviderBreakerEnabled('on')).toBe(true);
    expect(parseProviderBreakerEnabled('disabled')).toBe(false);
    expect(parseProviderBreakerEnabled('0')).toBe(false);
  });

  it('bounds numeric tuning values', () => {
    expect(parseProviderBreakerFailureThreshold(undefined)).toBe(3);
    expect(parseProviderBreakerFailureThreshold('2')).toBe(2);
    expect(parseProviderBreakerFailureThreshold('0')).toBe(1);
    expect(parseProviderBreakerCooldownMs(undefined)).toBe(30_000);
    expect(parseProviderBreakerCooldownMs('250')).toBe(250);
    expect(parseProviderBreakerCooldownMs('999999999')).toBe(3_600_000);
  });
});

describe('parseProviderCircuitKey (issue #747)', () => {
  it('extracts bounded {kind, provider} from real breaker keys', () => {
    expect(parseProviderCircuitKey('embedding:ollama:http://localhost:11434:nomic'))
      .toEqual({ kind: 'embedding', provider: 'ollama' });
    expect(parseProviderCircuitKey('llm:openrouter:https://openrouter.ai/api/v1/chat/completions:qwen'))
      .toEqual({ kind: 'llm', provider: 'openrouter' });
  });

  it('falls back to unknown kind for malformed keys', () => {
    expect(parseProviderCircuitKey('weird')).toEqual({ kind: 'unknown', provider: 'weird' });
    expect(parseProviderCircuitKey(':')).toEqual({ kind: 'unknown', provider: ':' });
  });
});
