// mcp-canonical-tool.ts
import { type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  canonicalErrorFromToolResult,
  classifyCanonicalError,
  emitCanonicalLog,
  type CanonicalLogInput,
} from './canonical-log.js';

export async function withCanonicalTool<T extends CallToolResult>(
  base: Omit<CanonicalLogInput, 'process' | 'took_ms'>,
  operation: () => Promise<T>,
  enrich?: (result: T) => Partial<CanonicalLogInput>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await operation();
    const extra = enrich?.(result) ?? {};
    emitCanonicalLog({
      process: 'mcp',
      ...base,
      ...extra,
      took_ms: Date.now() - startedAt,
      error: extra.error ?? canonicalErrorFromToolResult(result),
    });
    return result;
  } catch (error: unknown) {
    emitCanonicalLog({
      process: 'mcp',
      ...base,
      took_ms: Date.now() - startedAt,
      error: classifyCanonicalError(error),
    });
    throw error;
  }
}
