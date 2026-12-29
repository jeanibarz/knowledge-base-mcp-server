// Issue #1348 — direct unit coverage for the shared outbound-redaction
// resolver. Call-site integration (kb ask / judge / preface / decompose) is
// covered in ask-core.redaction.test.ts, relevance-judge.test.ts,
// contextual-preface.test.ts, and query-decomposition.test.ts.
import { describe, expect, it } from '@jest/globals';
import {
  isRemoteLlmEndpoint,
  redactOutboundLlmMessages,
  resolveLlmOutboundRedactionDefaultFromEnv,
  resolveLlmOutboundRedactionEnabled,
} from './outbound-redaction.js';

describe('isRemoteLlmEndpoint', () => {
  it.each([
    'https://openrouter.ai/api/v1/chat/completions',
    'http://llm.example.com:8080/v1/chat/completions',
    'https://10.0.0.5/v1/chat/completions',
    'http://127.example.com/v1/chat/completions',
  ])('treats non-loopback http(s) %s as remote', (endpoint) => {
    expect(isRemoteLlmEndpoint(endpoint)).toBe(true);
  });

  it.each([
    'http://127.0.0.1:8080/v1/chat/completions',
    'http://127.1.2.3:8080/v1/chat/completions',
    'https://localhost:8080/v1/chat/completions',
    'http://kb.localhost/v1/chat/completions',
    'http://0.0.0.0:8091/v1/chat/completions',
    'http://[::1]:8091/v1/chat/completions',
  ])('treats loopback %s as local', (endpoint) => {
    expect(isRemoteLlmEndpoint(endpoint)).toBe(false);
  });

  it.each([undefined, null, '', '   ', 'not a url', 'mock://llm/chat'])(
    'treats %j as local (no egress)',
    (endpoint) => {
      expect(isRemoteLlmEndpoint(endpoint)).toBe(false);
    },
  );
});

describe('resolveLlmOutboundRedactionDefaultFromEnv', () => {
  const remote = 'https://llm.example.com/v1/chat/completions';
  it.each<[string, Record<string, string>, boolean]>([
    ['nothing set', {}, false],
    ['openrouter provider', { KB_LLM_PROVIDER: 'openrouter' }, true],
    ['remote KB_LLM_ENDPOINT', { KB_LLM_ENDPOINT: remote }, true],
    ['remote KB_GATE_LLM_ENDPOINT', { KB_GATE_LLM_ENDPOINT: remote }, true],
    ['remote KB_DECOMPOSE_LLM_ENDPOINT', { KB_DECOMPOSE_LLM_ENDPOINT: remote }, true],
    ['loopback KB_LLM_ENDPOINT', { KB_LLM_ENDPOINT: 'http://127.0.0.1:8080/v1/chat/completions' }, false],
    ['127.example.com KB_LLM_ENDPOINT', { KB_LLM_ENDPOINT: 'http://127.example.com/v1/chat/completions' }, true],
  ])('%s -> %s', (_label, env, expected) => {
    expect(resolveLlmOutboundRedactionDefaultFromEnv(env)).toBe(expected);
  });
});

describe('resolveLlmOutboundRedactionEnabled', () => {
  it('explicit on wins even for a loopback endpoint', () => {
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'on' },
        'http://127.0.0.1:8080/v1/chat/completions',
      ),
    ).toBe(true);
  });

  it('explicit off wins even for a remote provider and endpoint', () => {
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'off', KB_LLM_PROVIDER: 'openrouter' },
        'https://openrouter.ai/api/v1/chat/completions',
      ),
    ).toBe(false);
  });

  it('defaults on for a remote provider when the flag is unset', () => {
    expect(resolveLlmOutboundRedactionEnabled({ KB_LLM_PROVIDER: 'openrouter' })).toBe(true);
  });

  it('defaults on for a non-loopback endpoint even with the local provider', () => {
    expect(
      resolveLlmOutboundRedactionEnabled({}, 'https://llm.example.com/v1/chat/completions'),
    ).toBe(true);
  });

  it('defaults off for the local provider with a loopback endpoint', () => {
    expect(
      resolveLlmOutboundRedactionEnabled({}, 'http://127.0.0.1:8080/v1/chat/completions'),
    ).toBe(false);
  });

  it('fails closed on unrecognized flag values for both remote and local endpoints (#1572)', () => {
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'banana' },
        'https://llm.example.com/v1/chat/completions',
      ),
    ).toBe(true);
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'maybe' },
        'http://127.0.0.1:8080/v1/chat/completions',
      ),
    ).toBe(true);
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'tru' },
        'http://127.0.0.1:8080/v1/chat/completions',
      ),
    ).toBe(true);
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'yes' },
        'http://127.0.0.1:8080/v1/chat/completions',
      ),
    ).toBe(true);
    expect(
      resolveLlmOutboundRedactionEnabled(
        { KB_ASK_REDACT_OUTBOUND: 'off' },
        'http://127.0.0.1:8080/v1/chat/completions',
      ),
    ).toBe(false);
  });
});

describe('redactOutboundLlmMessages', () => {
  it('returns an unchanged copy when disabled', () => {
    const messages = [{ role: 'user', content: 'token=raw-value-123' }];
    const result = redactOutboundLlmMessages(messages, false);
    expect(result).not.toBe(messages);
    expect(result[0].content).toBe('token=raw-value-123');
  });

  it('scrubs message content but preserves other fields when enabled', () => {
    const result = redactOutboundLlmMessages(
      [
        { role: 'system', content: 'no secrets here' },
        {
          role: 'user',
          content: 'use OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz in the snippet', // pragma: allowlist secret gitleaks:allow
        },
      ],
      true,
    );
    expect(result[0]).toEqual({ role: 'system', content: 'no secrets here' });
    expect(result[1].role).toBe('user');
    expect(result[1].content).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz');
    expect(result[1].content).toContain('[REDACTED]');
  });
});
