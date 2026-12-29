import type { CallToolResult, TextContent } from '@modelcontextprotocol/sdk/types.js';
import { AskExecutionError } from './ask-core.js';
import { attachCanonicalError } from './canonical-log.js';
import { RerankerConfigError } from './config/reranker.js';
import { ActiveModelResolutionError, KBError, WriteLockContentionError } from './errors.js';

/**
 * Format an error as the structured JSON `TextContent` payload returned by
 * MCP tool handlers. Shared by `KnowledgeBaseServer` and
 * `mcp-document-mutations` so error envelopes stay identical across tools.
 */
export function mcpErrorContent(error: Error): TextContent {
  const code = error instanceof KBError
    ? error.code
    : error instanceof WriteLockContentionError
      ? error.code
    : error instanceof ActiveModelResolutionError
      ? 'ACTIVE_MODEL_UNRESOLVED'
    : error instanceof AskExecutionError && error.failure !== undefined
      ? error.failure.code
    : error instanceof RerankerConfigError
      ? error.code
      : 'INTERNAL';
  const failure = error instanceof AskExecutionError ? error.failure : undefined;
  return {
    type: 'text',
    text: JSON.stringify({
      error: {
        code,
        message: error.message,
        ...(failure !== undefined ? {
          category: failure.category,
          next_action: failure.next_action,
        } : {}),
        ...(error instanceof WriteLockContentionError && error.holder !== undefined
          ? { lock_holder: error.holder }
          : {}),
      },
    }),
  };
}

/**
 * Standard plain-text MCP error result for `ActiveModelResolutionError`,
 * preserving operator-facing guidance without a stack trace.
 */
export function activeModelResolutionErrorResult(error: ActiveModelResolutionError): CallToolResult {
  return attachCanonicalError(
    {
      content: [{ type: 'text', text: error.message }],
      isError: true,
    },
    { code: 'ACTIVE_MODEL_UNRESOLVED', category: 'configuration' },
  );
}
