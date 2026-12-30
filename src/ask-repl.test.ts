import { describe, expect, it, jest } from '@jest/globals';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable, Writable } from 'stream';
import {
  buildHistoryContext,
  createReplSession,
  formatSourcesBlock,
  inputIsTty,
  parseReplLine,
  replCompleter,
  runAskRepl,
  type SaveTranscriptInput,
  type SaveTranscriptResult,
} from './ask-repl.js';
import { AnswerCache } from './ask-answer-cache.js';
import type { AskExecutionArgs, AskKnowledgeResult, RunAskCoreDeps } from './ask-core.js';
import type { ChatCompletionOptions, ChatCompletionResult } from './llm-client.js';

const ELIGIBLE_SOURCE = path.join(process.cwd(), 'package.json');

// --- fixtures (mirrors the manager/deps shape in ask-core.test.ts) ----------

function makeManager(source = ELIGIBLE_SOURCE): { similaritySearch: jest.Mock } & Record<string, unknown> {
  return {
    modelDir: '/tmp/kb-ask-repl-model',
    initialize: jest.fn(async () => {}),
    updateIndex: jest.fn(async () => {}),
    similaritySearch: jest.fn(async () => [
      {
        pageContent: 'The deploy switched the embedding model.',
        metadata: {
          knowledgeBase: 'ops',
          relativePath: 'deploys.md',
          source,
          loc: { lines: { from: 10, to: 18 } },
        },
        score: 0.1234,
      },
    ]),
  };
}

type ChatMock = jest.MockedFunction<(options: ChatCompletionOptions) => Promise<ChatCompletionResult>>;

function staticAnswer(content = 'A grounded answer.'): ChatMock {
  return jest.fn(async () => ({ content, model: 'qwen3', raw: {} })) as unknown as ChatMock;
}

function makeCoreDeps(manager: ReturnType<typeof makeManager>, call: ChatMock): RunAskCoreDeps {
  return {
    bootstrapLayout: jest.fn(async () => {}),
    resolveActiveModel: jest.fn(async () => 'ollama__nomic-embed-text-latest') as RunAskCoreDeps['resolveActiveModel'],
    loadManagerForModel: jest.fn(async () => manager as never),
    loadReadOnlyIndex: jest.fn(async () => {}),
    withWriteLock: (jest.fn(async <T>(_resource: string, action: () => Promise<T>) => action())) as RunAskCoreDeps['withWriteLock'],
    callChatCompletion: call as unknown as RunAskCoreDeps['callChatCompletion'],
    answerCache: new AnswerCache({ enabled: false }),
  };
}

function baseArgs(kb?: string): AskExecutionArgs {
  return {
    question: '',
    ...(kb !== undefined ? { kb } : {}),
    endpoint: 'http://127.0.0.1:9/v1/chat/completions',
    k: 8,
    contextBudgetTokens: 6000,
    refresh: false,
    timing: false,
  };
}

function scripted(lines: string[]): Readable {
  return Readable.from(lines.map((line) => `${line}\n`));
}

/**
 * A scripted stream that pretends to be a TTY so {@link runAskRepl} takes the
 * terminal (readline line-editing) branch. `setRawMode` is a no-op because the
 * mock stream has no real terminal to switch modes on.
 */
function scriptedTty(lines: string[]): Readable {
  const stream = scripted(lines) as Readable & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
  };
  stream.isTTY = true;
  stream.setRawMode = () => {};
  return stream;
}

function sink(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

interface ReplHarness {
  manager: ReturnType<typeof makeManager>;
  call: ChatMock;
  out: ReturnType<typeof sink>;
  err: ReturnType<typeof sink>;
}

async function runScript(
  lines: string[],
  options: {
    kb?: string;
    source?: string;
    call?: ChatMock;
    saveTranscript?: (input: SaveTranscriptInput) => Promise<SaveTranscriptResult>;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ReplHarness & { code: number }> {
  const manager = makeManager(options.source);
  const call = options.call ?? staticAnswer();
  const out = sink();
  const err = sink();
  const code = await runAskRepl({
    baseArgs: baseArgs(options.kb),
    coreDeps: makeCoreDeps(manager, call),
    input: scripted(lines),
    output: out.stream,
    errOutput: err.stream,
    env: options.env ?? { NO_COLOR: '1' },
    ...(options.saveTranscript !== undefined ? { saveTranscript: options.saveTranscript } : {}),
  });
  return { manager, call, out, err, code };
}

// --- pure helpers -----------------------------------------------------------

describe('parseReplLine', () => {
  it('treats non-slash lines as questions and blanks as empty', () => {
    expect(parseReplLine('what changed?')).toEqual({ type: 'question', text: 'what changed?' });
    expect(parseReplLine('   ')).toEqual({ type: 'empty' });
  });

  it('parses meta-commands with and without arguments', () => {
    expect(parseReplLine('/sources')).toEqual({ type: 'sources' });
    expect(parseReplLine('/kb ops')).toEqual({ type: 'kb', name: 'ops' });
    expect(parseReplLine('/kb')).toEqual({ type: 'kb', name: null });
    expect(parseReplLine('/save My Title')).toEqual({ type: 'save', title: 'My Title' });
    expect(parseReplLine('/save')).toEqual({ type: 'save' });
    expect(parseReplLine('/refresh')).toEqual({ type: 'refresh' });
    expect(parseReplLine('/reset')).toEqual({ type: 'reset' });
    expect(parseReplLine('/help')).toEqual({ type: 'help' });
    expect(parseReplLine('/exit')).toEqual({ type: 'exit' });
    expect(parseReplLine('/quit')).toEqual({ type: 'exit' });
  });

  it('flags unknown commands without confusing them for questions', () => {
    expect(parseReplLine('/bogus now')).toEqual({ type: 'unknown', command: 'bogus' });
  });
});

describe('buildHistoryContext', () => {
  it('returns empty for no history and bounds to the most recent turns', () => {
    expect(buildHistoryContext([], 6)).toBe('');
    const turns = Array.from({ length: 5 }, (_, i) => ({ question: `q${i}`, answer: `a${i}` }));
    const ctx = buildHistoryContext(turns, 2);
    expect(ctx).toContain('q3');
    expect(ctx).toContain('q4');
    expect(ctx).not.toContain('q0');
  });

  it('returns empty when limit is zero, negative, or NaN (#1562)', () => {
    const turns = [{ question: 'q1', answer: 'a1' }];
    expect(buildHistoryContext(turns, 0)).toBe('');
    expect(buildHistoryContext(turns, -2)).toBe('');
    expect(buildHistoryContext(turns, Number.NaN)).toBe('');
  });
});

describe('formatSourcesBlock', () => {
  it('lists citations, and reports none when empty', () => {
    const withCites = { citations: [{ knowledge_base: 'ops', path: 'deploys.md', score: 0.12, chunk_id: 'c1' }] } as AskKnowledgeResult;
    expect(formatSourcesBlock(withCites)).toContain('ops:deploys.md');
    const empty = { citations: [] } as unknown as AskKnowledgeResult;
    expect(formatSourcesBlock(empty)).toMatch(/none/);
  });
});

describe('createReplSession', () => {
  it('normalizes a blank KB to undefined', () => {
    expect(createReplSession('  ').kb).toBeUndefined();
    expect(createReplSession('ops').kb).toBe('ops');
  });
});

describe('replCompleter', () => {
  it('completes in-session /commands by prefix', () => {
    expect(replCompleter('/s')).toEqual([['/sources', '/save'], '/s']);
    expect(replCompleter('/ex')).toEqual([['/exit'], '/ex']);
  });

  it('offers no completion for free-text questions', () => {
    expect(replCompleter('what changed')).toEqual([[], 'what changed']);
  });

  it('returns no hits for an unrecognized /command prefix', () => {
    expect(replCompleter('/zzz')).toEqual([[], '/zzz']);
  });
});

describe('inputIsTty', () => {
  it('treats piped input as non-TTY and an isTTY stream as a TTY', () => {
    expect(inputIsTty(scripted(['x']))).toBe(false);
    expect(inputIsTty(scriptedTty(['x']))).toBe(true);
  });
});

// --- loop behavior ----------------------------------------------------------

describe('runAskRepl loop', () => {
  it('enables terminal line editing when stdin is a TTY', async () => {
    const out = sink();
    const err = sink();
    const manager = makeManager();
    const code = await runAskRepl({
      baseArgs: baseArgs('ops'),
      coreDeps: makeCoreDeps(manager, staticAnswer()),
      input: scriptedTty(['why did the deploy change?', '/exit']),
      output: out.stream,
      errOutput: err.stream,
      env: { NO_COLOR: '1' },
    });
    expect(code).toBe(0);
    // Terminal mode: readline echoes the edited line back to the chrome stream,
    // which the plain (non-TTY) reader never does. This proves the TTY branch
    // (history recall / left-right editing / TAB completion) is active.
    expect(err.text()).toContain('why did the deploy change?');
    expect(out.text()).toContain('A grounded answer.');
  });

  it('does not echo the typed line for non-TTY (piped) input', async () => {
    const h = await runScript(['why did the deploy change?', '/exit'], { kb: 'ops' });
    expect(h.code).toBe(0);
    // Non-TTY: plain line-at-a-time reading, so readline echoes nothing — the
    // pre-#1030 behavior, unchanged, for piped/redirected input.
    expect(h.err.text()).not.toContain('why did the deploy change?');
    expect(h.out.text()).toContain('A grounded answer.');
  });

  it('retrieves once and reuses evidence for follow-up turns', async () => {
    const h = await runScript(['first question', 'a follow up', '/exit'], { kb: 'ops' });
    expect(h.code).toBe(0);
    // Retrieval ran once; both turns answered (evidence reused on the follow-up).
    expect(h.manager.similaritySearch).toHaveBeenCalledTimes(1);
    expect(h.call).toHaveBeenCalledTimes(2);
    expect(h.out.text()).toContain('A grounded answer.');
  });

  it('drops follow-up history when its grounding source becomes protected', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-repl-policy-'));
    const source = path.join(tempDir, 'note.md');
    await fsp.writeFile(source, '# public source\n', 'utf-8');
    const seenMessages: string[] = [];
    const call = jest.fn(async (options: ChatCompletionOptions) => {
      seenMessages.push(options.messages.map((message) => String(message.content)).join('\n'));
      await options.beforeAttempt?.();
      if (seenMessages.length === 1) {
        await fsp.writeFile(source, [
          '---',
          'kb_policy:',
          '  no_llm_context: true',
          '---',
          'private source',
        ].join('\n'), 'utf-8');
      }
      return { content: 'A grounded answer.', model: 'qwen3', raw: {} };
    }) as unknown as ChatMock;

    try {
      const h = await runScript(['q1', 'q2', '/exit'], { kb: 'ops', source, call });
      expect(h.code).toBe(0);
      expect(seenMessages).toHaveLength(2);
      expect(seenMessages[1]).not.toContain('A: A grounded answer.');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('retains task-context provenance across refreshes', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-repl-history-provenance-'));
    const sourceA = path.join(tempDir, 'source-a.md');
    const sourceB = path.join(tempDir, 'source-b.md');
    await fsp.writeFile(sourceA, '# public source A\n', 'utf-8');
    await fsp.writeFile(sourceB, '# public source B\n', 'utf-8');
    const manager = makeManager(sourceA);
    let retrievalCount = 0;
    manager.similaritySearch.mockImplementation(async () => {
      const source = retrievalCount++ === 0 ? sourceA : sourceB;
      return [{
        pageContent: `retrieved from ${source}`,
        metadata: {
          knowledgeBase: 'ops',
          relativePath: path.basename(source),
          source,
        },
        score: 0.1234,
      }];
    });
    const seenMessages: string[] = [];
    const call = jest.fn(async (options: ChatCompletionOptions) => {
      seenMessages.push(options.messages.map((message) => String(message.content)).join('\n'));
      await options.beforeAttempt?.();
      if (seenMessages.length === 2) {
        await fsp.writeFile(sourceA, [
          '---',
          'kb_policy:',
          '  no_llm_context: true',
          '---',
          'private source A',
        ].join('\n'), 'utf-8');
      }
      return {
        content: `answer ${seenMessages.length} carries prior context`,
        model: 'qwen3',
        raw: {},
      };
    }) as unknown as ChatMock;
    const out = sink();
    const err = sink();

    try {
      const code = await runAskRepl({
        baseArgs: baseArgs('ops'),
        coreDeps: makeCoreDeps(manager, call),
        input: scripted(['q1', '/refresh', 'q2', 'q3', '/exit']),
        output: out.stream,
        errOutput: err.stream,
        env: { NO_COLOR: '1' },
      });
      expect(code).toBe(0);
      expect(seenMessages).toHaveLength(3);
      expect(seenMessages[2]).not.toContain('answer 2 carries prior context');
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('re-retrieves after /refresh', async () => {
    const h = await runScript(['q1', '/refresh', 'q2', '/exit'], { kb: 'ops' });
    expect(h.manager.similaritySearch).toHaveBeenCalledTimes(2);
    expect(h.err.text()).toMatch(/re-retrieves/);
  });

  it('re-retrieves after switching the KB with /kb', async () => {
    const h = await runScript(['q1', '/kb other', 'q2', '/exit'], { kb: 'ops' });
    expect(h.manager.similaritySearch).toHaveBeenCalledTimes(2);
    expect(h.err.text()).toContain('Switched to knowledge base: other');
  });

  it('preserves baseArgs.taskContext on turn 2+ and resets forceRescan on /kb switch (#1608)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-repl-1608-'));
    const source = path.join(tempDir, 'note.md');
    await fsp.writeFile(source, '# note\n', 'utf-8');
    const manager = makeManager(source);
    const updateIndex = jest.fn(async () => undefined);
    (manager as unknown as { updateIndex: typeof updateIndex }).updateIndex = updateIndex;
    const seenPrompts: string[] = [];
    const call = jest.fn(async (options: ChatCompletionOptions) => {
      seenPrompts.push(options.messages.map((m) => String(m.content)).join('\n'));
      return { content: 'answer', model: 'qwen3', raw: {} };
    }) as unknown as ChatMock;
    const out = sink();
    const err = sink();

    try {
      const code = await runAskRepl({
        baseArgs: { ...baseArgs('ops'), taskContext: 'IMPORTANT_CALLER_TASK_CONTEXT' },
        coreDeps: makeCoreDeps(manager, call),
        input: scripted(['q1', 'q2', '/refresh', '/kb other', 'q3', '/exit']),
        output: out.stream,
        errOutput: err.stream,
        env: { NO_COLOR: '1' },
      });
      expect(code).toBe(0);
      expect(seenPrompts).toHaveLength(3);
      expect(seenPrompts[0]).toContain('IMPORTANT_CALLER_TASK_CONTEXT');
      expect(seenPrompts[1]).toContain('IMPORTANT_CALLER_TASK_CONTEXT');
      expect(seenPrompts[1]).toContain('Earlier conversation');
      expect(updateIndex).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('clears stale session state and baseArgs.kbs when switching KBs with /kb (#1562)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-ask-repl-kb-switch-'));
    const source = path.join(tempDir, 'note.md');
    await fsp.writeFile(source, '# note\n', 'utf-8');
    const manager = makeManager(source);
    let callCount = 0;
    const seenPrompts: string[] = [];
    const call = jest.fn(async (options: ChatCompletionOptions) => {
      callCount += 1;
      seenPrompts.push(options.messages.map((m) => String(m.content)).join('\n'));
      return { content: callCount === 1 ? 'ANSWER_FROM_ALPHA' : 'ANSWER_FROM_BETA', model: 'qwen3', raw: {} };
    }) as unknown as ChatMock;
    const saveTranscript = jest.fn(async (input: SaveTranscriptInput): Promise<SaveTranscriptResult> => ({
      kb: input.kb,
      path: 'saved.md',
    }));
    const out = sink();
    const err = sink();

    try {
      const code = await runAskRepl({
        baseArgs: { ...baseArgs(undefined), kbs: ['alpha'] },
        coreDeps: makeCoreDeps(manager, call),
        input: scripted(['q1', '/kb beta', '/sources', '/save', 'q2', '/exit']),
        output: out.stream,
        errOutput: err.stream,
        env: { NO_COLOR: '1' },
        saveTranscript,
      });
      expect(code).toBe(0);
      expect(saveTranscript).not.toHaveBeenCalled();
      expect(err.text()).toContain('No sources yet');
      expect(err.text()).toContain('Nothing to save yet');
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]).not.toContain('ANSWER_FROM_ALPHA');
      expect(manager.similaritySearch).toHaveBeenCalledTimes(2);
      expect(manager.similaritySearch.mock.calls[0]?.[3]).toBeUndefined();
      expect(manager.similaritySearch.mock.calls[0]?.[6]).toEqual({ knowledgeBaseNames: ['alpha'] });
      expect(manager.similaritySearch.mock.calls[1]?.[3]).toBe('beta');
      expect(manager.similaritySearch.mock.calls[1]?.[6]).toBeUndefined();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('clears baseArgs.kbs whenever session.kb is active (#1562)', async () => {
    const manager = makeManager();
    const out = sink();
    const err = sink();
    const code = await runAskRepl({
      baseArgs: { ...baseArgs('alpha'), kbs: ['alpha'] },
      coreDeps: makeCoreDeps(manager, staticAnswer()),
      input: scripted(['q1', '/exit']),
      output: out.stream,
      errOutput: err.stream,
      env: { NO_COLOR: '1' },
    });
    expect(code).toBe(0);
    expect(manager.similaritySearch).toHaveBeenCalledTimes(1);
    expect(manager.similaritySearch.mock.calls[0]?.[3]).toBe('alpha');
    expect(manager.similaritySearch.mock.calls[0]?.[6]).toBeUndefined();
  });

  it('preserves session state when /kb names the already active KB (#1562)', async () => {
    const saveTranscript = jest.fn(async (input: SaveTranscriptInput): Promise<SaveTranscriptResult> => ({
      kb: input.kb,
      path: 'saved.md',
    }));
    const h = await runScript(['q1', '/kb ops', '/save', 'q2', '/exit'], { kb: 'ops', saveTranscript });
    expect(h.code).toBe(0);
    expect(h.err.text()).toContain('Already scoped to knowledge base: ops.');
    expect(h.manager.similaritySearch).toHaveBeenCalledTimes(1);
    expect(saveTranscript).toHaveBeenCalledTimes(1);
  });

  it('serves /sources from the last answer and handles unknown commands', async () => {
    const h = await runScript(['q1', '/sources', '/bogus', '/exit'], { kb: 'ops' });
    expect(h.err.text()).toContain('Sources:');
    expect(h.err.text()).toContain('ops:deploys.md');
    expect(h.err.text()).toContain('Unknown command: /bogus');
  });

  it('reports no sources before any question', async () => {
    const h = await runScript(['/sources', '/exit'], { kb: 'ops' });
    expect(h.err.text()).toContain('No sources yet');
    expect(h.manager.similaritySearch).not.toHaveBeenCalled();
  });

  it('/reset clears evidence and history so the next question re-retrieves', async () => {
    const h = await runScript(['q1', '/reset', 'q2', '/exit'], { kb: 'ops' });
    expect(h.err.text()).toContain('Session reset.');
    expect(h.manager.similaritySearch).toHaveBeenCalledTimes(2);
  });

  it('streams answer tokens to stdout when the endpoint streams', async () => {
    const streaming = jest.fn(async (options: ChatCompletionOptions) => {
      if (options.stream) {
        options.stream.onFirstToken?.();
        await options.stream.onToken('AN');
        await options.stream.onToken('SWER');
      }
      return { content: 'ANSWER', model: 'qwen3', raw: {} };
    }) as unknown as ChatMock;
    const h = await runScript(['q1', '/exit'], { kb: 'ops', call: streaming });
    // Streamed once (not double-written from the final content).
    expect(h.out.text()).toBe('ANSWER\n');
  });

  it('keeps the session alive when a turn fails', async () => {
    const flaky = jest.fn<(options: ChatCompletionOptions) => Promise<ChatCompletionResult>>()
      .mockRejectedValueOnce(new Error('llm offline'))
      .mockResolvedValueOnce({ content: 'recovered', model: 'qwen3', raw: {} }) as unknown as ChatMock;
    const h = await runScript(['q1', 'q2', '/exit'], { kb: 'ops', call: flaky });
    expect(h.code).toBe(0);
    expect(h.err.text()).toContain('ask failed: llm offline');
    expect(h.out.text()).toContain('recovered');
  });

  it('honors NO_COLOR by emitting no ANSI escapes in the chrome', async () => {
    const h = await runScript(['q1', '/exit'], { kb: 'ops', env: { NO_COLOR: '1' } });
    // eslint-disable-next-line no-control-regex
    expect(h.err.text()).not.toMatch(/\x1b\[/);
  });

  it('emits an ANSI prompt when color is enabled', async () => {
    const h = await runScript(['/exit'], { kb: 'ops', env: {} });
    // eslint-disable-next-line no-control-regex
    expect(h.err.text()).toMatch(/\x1b\[1m/);
  });
});

describe('runAskRepl /save', () => {
  it('persists the last exchange through the save callback', async () => {
    const saveTranscript = jest.fn(async (input: SaveTranscriptInput): Promise<SaveTranscriptResult> => ({
      kb: input.kb,
      path: 'ask-transcript.md',
    }));
    const h = await runScript(['q1', '/save', '/exit'], { kb: 'ops', saveTranscript });
    expect(saveTranscript).toHaveBeenCalledTimes(1);
    expect(saveTranscript.mock.calls[0]![0]).toMatchObject({ kb: 'ops', question: 'q1' });
    expect(h.err.text()).toContain('Saved transcript: ops:ask-transcript.md');
  });

  it('refuses /save without a knowledge base', async () => {
    const saveTranscript = jest.fn(async (input: SaveTranscriptInput): Promise<SaveTranscriptResult> => ({
      kb: input.kb,
      path: 'x.md',
    }));
    const h = await runScript(['q1', '/save', '/exit'], { saveTranscript });
    expect(saveTranscript).not.toHaveBeenCalled();
    expect(h.err.text()).toContain('needs a knowledge base');
  });

  it('refuses /save before any answer', async () => {
    const h = await runScript(['/save', '/exit'], { kb: 'ops' });
    expect(h.err.text()).toContain('Nothing to save yet');
  });
});
