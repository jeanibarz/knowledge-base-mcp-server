import { describe, expect, it } from '@jest/globals';
import { AskExecutionError } from './ask-core.js';
import {
  canonicalErrorFromToolResult,
  classifyCanonicalError,
} from './canonical-log.js';
import { RerankerConfigError } from './config/reranker.js';
import {
  ActiveModelResolutionError,
  KBError,
  WriteLockContentionError,
} from './errors.js';
import {
  activeModelResolutionErrorResult,
  mcpErrorContent,
} from './mcp-error-content.js';

describe('mcpErrorContent and canonical error classification (#1354)', () => {
  it('formats KBError, WriteLockContentionError, ActiveModelResolutionError, and generic Error', () => {
    const kbPayload = JSON.parse(mcpErrorContent(new KBError('VALIDATION', 'bad input')).text);
    expect(kbPayload).toEqual({ error: { code: 'VALIDATION', message: 'bad input' } });

    const lockErr = new WriteLockContentionError({
      resource: '/tmp/model',
      lockPath: '/tmp/model/.kb-write.lock',
      causeMessage: 'ELOCKED',
    });
    const lockPayload = JSON.parse(mcpErrorContent(lockErr).text);
    expect(lockPayload.error.code).toBe('REFRESH_LOCK_BUSY');

    const activeErr = new ActiveModelResolutionError('No active model');
    const activePayload = JSON.parse(mcpErrorContent(activeErr).text);
    expect(activePayload).toEqual({
      error: { code: 'ACTIVE_MODEL_UNRESOLVED', message: 'No active model' },
    });

    const rerankPayload = JSON.parse(
      mcpErrorContent(new RerankerConfigError('invalid topN')).text,
    );
    expect(rerankPayload.error.code).toBe('RERANK_CONFIG_INVALID');

    const askErr = new AskExecutionError('timed out', 5, {
      code: 'LLM_TIMEOUT',
      category: 'provider',
      message: 'timed out',
      next_action: 'retry',
    });
    const askPayload = JSON.parse(mcpErrorContent(askErr).text);
    expect(askPayload).toEqual({
      error: {
        code: 'LLM_TIMEOUT',
        message: 'timed out',
        category: 'provider',
        next_action: 'retry',
      },
    });

    const genericPayload = JSON.parse(mcpErrorContent(new Error('boom')).text);
    expect(genericPayload).toEqual({ error: { code: 'INTERNAL', message: 'boom' } });
  });

  it('builds a plain-text MCP error result for ActiveModelResolutionError', () => {
    const err = new ActiveModelResolutionError('Run kb models add first.');
    const result = activeModelResolutionErrorResult(err);
    expect(result).toEqual({
      content: [{ type: 'text', text: 'Run kb models add first.' }],
      isError: true,
    });
    expect(canonicalErrorFromToolResult(result)).toEqual({
      code: 'ACTIVE_MODEL_UNRESOLVED',
      category: 'configuration',
    });
  });

  it('classifies WriteLockContentionError and ActiveModelResolutionError consistently in canonical logs', () => {
    const lockErr = new WriteLockContentionError({
      resource: '/tmp/model',
      lockPath: '/tmp/model/.kb-write.lock',
      causeMessage: 'ELOCKED',
    });
    expect(classifyCanonicalError(lockErr)).toEqual({
      code: 'REFRESH_LOCK_BUSY',
      category: 'lock',
    });
    expect(canonicalErrorFromToolResult({
      isError: true,
      content: [mcpErrorContent(lockErr)],
    })).toEqual({
      code: 'REFRESH_LOCK_BUSY',
      category: 'lock',
    });

    const activeErr = new ActiveModelResolutionError('missing active model');
    expect(classifyCanonicalError(activeErr)).toEqual({
      code: 'ACTIVE_MODEL_UNRESOLVED',
      category: 'configuration',
    });
    expect(canonicalErrorFromToolResult({
      isError: true,
      content: [mcpErrorContent(activeErr)],
    })).toEqual({
      code: 'ACTIVE_MODEL_UNRESOLVED',
      category: 'configuration',
    });
  });
});
