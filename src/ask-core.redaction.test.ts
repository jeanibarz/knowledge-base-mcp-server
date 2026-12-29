import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as path from 'path';
import {
  executeAsk,
  packAskContext,
  redactOutboundMessages,
  resolveOutboundRedactionEnabled,
  type AskExecutionArgs,
  type RunAskCoreDeps,
} from './ask-core.js';
import { AnswerCache } from './ask-answer-cache.js';
import { logger } from './logger.js';
import { nowMs } from './timing-core.js';

const ELIGIBLE_SOURCE = path.join(process.cwd(), 'package.json');

// A fake GitHub personal-access token shaped to match redactSecrets'
// provider_token pattern. It must never survive to the outbound payload nor
// appear in any log argument on the remote path.
const FAKE_SECRET = 'ghp_FAKE000111222333444555666777888999';

function buildDeps(capture: { messages?: Array<{ role: string; content: string }> }): RunAskCoreDeps {
  const manager = {
    modelDir: '/tmp/kb-ask-redact-model',
    initialize: jest.fn(async () => {}),
    updateIndex: jest.fn(async () => {}),
    similaritySearch: jest.fn(async () => [
      {
        // Chunk text carries a leaked credential straight from the index.
        pageContent: `Deploy notes: export GITHUB_TOKEN=${FAKE_SECRET} then run.`,
        metadata: { knowledgeBase: 'ops', relativePath: 'deploy.md', source: ELIGIBLE_SOURCE },
        score: 0.9,
      },
    ]),
  };
  return {
    bootstrapLayout: jest.fn(async () => {}),
    resolveActiveModel: jest.fn(async () => 'ollama__nomic-embed-text-latest'),
    loadManagerForModel: jest.fn(async () => manager as never),
    loadReadOnlyIndex: jest.fn(async () => {}),
    withWriteLock: jest.fn(async <T>(_resource: string, action: () => Promise<T>) => action()) as RunAskCoreDeps['withWriteLock'],
    callChatCompletion: jest.fn(async (options: Parameters<RunAskCoreDeps['callChatCompletion']>[0]) => {
      capture.messages = options.messages as Array<{ role: string; content: string }>;
      return { content: 'ok', model: 'remote-model', raw: {} };
    }),
  };
}

function baseArgs(): AskExecutionArgs {
  return {
    question: 'How do we deploy?',
    // An explicit endpoint routes resolveLlmTarget through createExternalProfile
    // (FS-free, mode 'external') so the test never touches the filesystem.
    endpoint: 'http://127.0.0.1:9999/v1/chat/completions',
    k: 4,
    contextBudgetTokens: 2000,
    refresh: false,
    timing: true,
  };
}

describe('outbound redaction (#650)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.KB_LLM_PROVIDER;
    delete process.env.KB_ASK_REDACT_OUTBOUND;
    delete process.env.KB_LLM_ENDPOINT;
    delete process.env.KB_OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it('scrubs the outbound payload on the remote path and logs only a count', async () => {
    process.env.KB_LLM_PROVIDER = 'openrouter';
    const infoSpy = jest.spyOn(logger, 'info');
    const capture: { messages?: Array<{ role: string; content: string }> } = {};
    const deps = buildDeps(capture);

    const result = await executeAsk(baseArgs(), deps, nowMs());

    // The transmitted prompt is redacted, secret gone.
    const userMessage = capture.messages!.find((m) => m.role === 'user')!;
    expect(userMessage.content).toContain('[REDACTED]');
    expect(userMessage.content).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(capture.messages)).not.toContain(FAKE_SECRET);

    // Count-only summary surfaces on the result and timing.
    expect(result.redaction.enabled).toBe(true);
    expect(result.redaction.total).toBeGreaterThanOrEqual(1);
    expect(result.timing?.outbound_redactions).toBe(result.redaction.total);

    // A log line records the count but never the secret.
    expect(infoSpy).toHaveBeenCalled();
    const loggedRedaction = infoSpy.mock.calls.find((call) =>
      String(call[0]).includes('redacted'),
    );
    expect(loggedRedaction).toBeDefined();
    expect(loggedRedaction!.join(' ')).toContain('1');
    for (const call of infoSpy.mock.calls) {
      expect(call.map(String).join(' ')).not.toContain(FAKE_SECRET);
    }
  });

  it('leaves the local path untouched and does not redact', async () => {
    // KB_LLM_PROVIDER unset → local provider → redaction off by default.
    const infoSpy = jest.spyOn(logger, 'info');
    const capture: { messages?: Array<{ role: string; content: string }> } = {};
    const deps = buildDeps(capture);

    const result = await executeAsk(baseArgs(), deps, nowMs());

    const userMessage = capture.messages!.find((m) => m.role === 'user')!;
    expect(userMessage.content).toContain(FAKE_SECRET);
    expect(userMessage.content).not.toContain('[REDACTED]');
    expect(result.redaction.enabled).toBe(false);
    expect(result.redaction.total).toBe(0);

    const loggedRedaction = infoSpy.mock.calls.find((call) =>
      String(call[0]).includes('redacted'),
    );
    expect(loggedRedaction).toBeUndefined();
  });

  it('honors an explicit opt-in on the local path', async () => {
    process.env.KB_ASK_REDACT_OUTBOUND = 'on';
    const capture: { messages?: Array<{ role: string; content: string }> } = {};
    const deps = buildDeps(capture);

    const result = await executeAsk(baseArgs(), deps, nowMs());

    const userMessage = capture.messages!.find((m) => m.role === 'user')!;
    expect(userMessage.content).toContain('[REDACTED]');
    expect(userMessage.content).not.toContain(FAKE_SECRET);
    expect(result.redaction.enabled).toBe(true);
    expect(result.redaction.total).toBeGreaterThanOrEqual(1);
  });

  it('scrubs on a remote --endpoint even without an openrouter provider (#1348)', async () => {
    // No KB_LLM_PROVIDER: the resolved endpoint itself must flip the flag.
    // This also pins the hoisted cache-key resolution to the same endpoint —
    // the key input and the actual scrub decision must agree (#1346 review).
    const capture: { messages?: Array<{ role: string; content: string }> } = {};
    const deps = buildDeps(capture);

    const args = { ...baseArgs(), endpoint: 'https://llm.example.com/v1/chat/completions' };
    const result = await executeAsk(args, deps, nowMs());

    const userMessage = capture.messages!.find((m) => m.role === 'user')!;
    expect(userMessage.content).toContain('[REDACTED]');
    expect(userMessage.content).not.toContain(FAKE_SECRET);
    expect(result.redaction.enabled).toBe(true);
    expect(result.redaction.total).toBeGreaterThanOrEqual(1);
  });
});

describe('resolveOutboundRedactionEnabled', () => {
  it('defaults ON for a remote provider and OFF for local', () => {
    expect(resolveOutboundRedactionEnabled({ KB_LLM_PROVIDER: 'openrouter' } as NodeJS.ProcessEnv)).toBe(true);
    expect(resolveOutboundRedactionEnabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it('lets an explicit value win for any provider', () => {
    // Remote user opts out.
    expect(
      resolveOutboundRedactionEnabled({ KB_LLM_PROVIDER: 'openrouter', KB_ASK_REDACT_OUTBOUND: 'off' } as NodeJS.ProcessEnv),
    ).toBe(false);
    // Local user opts in.
    expect(resolveOutboundRedactionEnabled({ KB_ASK_REDACT_OUTBOUND: 'true' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('ignores blank/garbage values and falls back to provider remoteness', () => {
    expect(resolveOutboundRedactionEnabled({ KB_ASK_REDACT_OUTBOUND: '   ' } as NodeJS.ProcessEnv)).toBe(false);
    expect(
      resolveOutboundRedactionEnabled({ KB_LLM_PROVIDER: 'openrouter', KB_ASK_REDACT_OUTBOUND: 'maybe' } as NodeJS.ProcessEnv),
    ).toBe(true);
  });
});

describe('redactOutboundMessages', () => {
  const messages = [
    { role: 'system' as const, content: 'no secrets here' },
    { role: 'user' as const, content: `token is ${FAKE_SECRET}` },
  ];

  it('passes messages through verbatim with a disabled summary when off', () => {
    const out = redactOutboundMessages(messages, false);
    expect(out.messages).toBe(messages);
    expect(out.summary.enabled).toBe(false);
    expect(out.summary.total).toBe(0);
  });

  it('scrubs every message and returns a combined count when on', () => {
    const out = redactOutboundMessages(messages, true);
    expect(out.summary.enabled).toBe(true);
    expect(out.summary.total).toBeGreaterThanOrEqual(1);
    expect(out.messages[1].content).toContain('[REDACTED]');
    expect(out.messages[1].content).not.toContain(FAKE_SECRET);
    // The original array is not mutated.
    expect(messages[1].content).toContain(FAKE_SECRET);
  });
});

describe('resolveOutboundRedactionEnabled — remote endpoint detection (issue #1348)', () => {
  // A non-OpenRouter remote endpoint must count as remote just like
  // KB_LLM_PROVIDER=openrouter does: prompts bound for it leave the machine.
  it('defaults ON for a non-loopback KB_LLM_ENDPOINT without openrouter', () => {
    expect(
      resolveOutboundRedactionEnabled({ KB_LLM_ENDPOINT: 'https://llm.example.com/v1/chat/completions' } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      resolveOutboundRedactionEnabled({ KB_LLM_ENDPOINT: 'http://192.168.1.20:8080/v1/chat/completions' } as NodeJS.ProcessEnv),
    ).toBe(true);
  });

  it('accepts an explicit resolved endpoint (covers the --endpoint flag)', () => {
    expect(
      resolveOutboundRedactionEnabled({} as NodeJS.ProcessEnv, 'https://llm.example.com/v1/chat/completions'),
    ).toBe(true);
  });

  it('stays OFF for loopback, mock, and non-http endpoints', () => {
    const off = [
      'http://127.0.0.1:8080/v1/chat/completions',
      'http://localhost:11434/v1/chat/completions',
      'http://[::1]:8080/v1/chat/completions',
      'mock://kb-llm-fake/v1/chat/completions',
    ];
    for (const endpoint of off) {
      expect(
        resolveOutboundRedactionEnabled({ KB_LLM_ENDPOINT: endpoint } as NodeJS.ProcessEnv),
      ).toBe(false);
    }
  });

  it('lets an explicit override win over endpoint remoteness', () => {
    expect(
      resolveOutboundRedactionEnabled(
        { KB_LLM_ENDPOINT: 'https://llm.example.com/x', KB_ASK_REDACT_OUTBOUND: 'off' } as NodeJS.ProcessEnv,
      ),
    ).toBe(false);
    expect(
      resolveOutboundRedactionEnabled(
        { KB_LLM_ENDPOINT: 'http://127.0.0.1:8080/x', KB_ASK_REDACT_OUTBOUND: 'on' } as NodeJS.ProcessEnv,
      ),
    ).toBe(true);
  });
});

describe('answer-cache redaction summary and truncation slack (#1570)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it('preserves redaction.enabled=true on answer-cache hits', async () => {
    const fsp = await import('fs/promises');
    const os = await import('os');
    const indexPath = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-redaction-cache-'));
    try {
      process.env.KB_ASK_REDACT_OUTBOUND = 'on';
      const capture: { messages?: Array<{ role: string; content: string }> } = {};
      const answerCache = new AnswerCache({ enabled: true, indexPath });
      const deps = { ...buildDeps(capture), answerCache };
      const args = baseArgs();

      const miss = await executeAsk(args, deps, nowMs());
      expect(miss.timing?.cache).toBe('miss');
      expect(miss.redaction.enabled).toBe(true);

      const hit = await executeAsk(args, deps, nowMs());
      expect(hit.timing?.cache).toBe('hit');
      expect(hit.redaction.enabled).toBe(true);
    } finally {
      await fsp.rm(indexPath, { recursive: true, force: true });
    }
  });

  it('reserves 1-char header-newline slack when truncating plain-text chunks', () => {
    const baseMeta = { path: 'a.md' };
    const baseHeader = `Snippet 1\nScore: 0.1\nMetadata: ${JSON.stringify(baseMeta)}\nContent:`;
    const padLen = (4 - (baseHeader.length % 4)) % 4;
    const meta = { path: `${'a'.repeat(1 + padLen)}.md` };
    const header = `Snippet 1\nScore: 0.1\nMetadata: ${JSON.stringify(meta)}\nContent:`;
    expect(header.length % 4).toBe(0);

    const budgetTokens = header.length / 4 + 10;
    const packed = packAskContext(
      [
        {
          content: 'w'.repeat(200),
          metadata: meta,
          score: 0.1,
        },
      ],
      budgetTokens,
    );
    expect(packed.payload.included_chunks).toBe(1);
    expect(packed.payload.truncated_chunks).toBe(1);
    expect(packed.payload.excluded_chunks).toBe(0);
  });
});
