// mcp-progress-reporter.ts
import { type ServerNotification, type ServerRequest } from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';

// Issue #795 — the SDK hands every tool callback a per-request `extra`
// (RequestHandlerExtra) as its second argument. We thread it through the tool
// wrapper so long-running handlers can emit `notifications/progress` when the
// client opted in via `_meta.progressToken`.
export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/** Coarse progress update a handler feeds to {@link createProgressReporter}. */
export interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

/**
 * Emits an ordered `notifications/progress` frame per call, or a strict no-op
 * when the client did not opt in. Returns once the frame has been dispatched.
 */
export type ProgressReporter = (update: ProgressUpdate) => Promise<void>;

/**
 * Issue #795 — build a progress reporter bound to the current request. When
 * the client did NOT supply `_meta.progressToken` this is a strict no-op, so
 * calls that don't opt in behave exactly as before (the MCP spec forbids
 * unsolicited progress frames). Otherwise each call emits an ordered
 * `notifications/progress` frame; a monotonic guard drops any non-increasing
 * update so the wire stream always carries strictly increasing `progress`.
 * A failed dispatch is swallowed (debug-logged) — progress is best-effort and
 * must never fail the underlying tool call.
 */
export function createProgressReporter(extra?: ToolExtra): ProgressReporter {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || progressToken === null) {
    return async () => {};
  }
  let last = Number.NEGATIVE_INFINITY;
  return async ({ progress, total, message }) => {
    if (!(progress > last)) return;
    last = progress;
    try {
      await extra!.sendNotification({
        method: 'notifications/progress',
        params: {
          progressToken,
          progress,
          ...(total !== undefined ? { total } : {}),
          ...(message !== undefined ? { message } : {}),
        },
      });
    } catch (err) {
      logger.debug(`Unable to emit MCP progress notification: ${toError(err).message}`);
    }
  };
}
