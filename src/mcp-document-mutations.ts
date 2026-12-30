import type { CallToolResult, TextContent } from '@modelcontextprotocol/sdk/types.js';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';
import { ActiveModelResolutionError } from './model-resolution.js';
import { FAISS_INDEX_PATH, KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import { auditEnabled, recordMutation, sha256OfFileOrNull } from './audit-log.js';
import { toError } from './error-utils.js';
import { KBError, type KBErrorCode } from './errors.js';
import {
  activeModelResolutionErrorResult,
  mcpErrorContent,
} from './mcp-error-content.js';
import { resolveKbPath, resolveKnowledgeBaseDir } from './kb-fs.js';
import { KNOWN_INDEX_LEDGER_FILES } from './index-ledger-files.js';
import { assertKbWritePolicyAllowsMutation } from './kb-write-policy.js';
import { logger } from './logger.js';
import { WriteLockContentionError, withWriteLock } from './write-lock.js';
import { attachWriteLockHolder } from './write-lock-holder.js';
import { createFileAtomically } from './file-mutation.js';
import { syncDirectoryBestEffort, writeFileAtomicDurable } from './file-utils.js';
import { deadSourceGuard } from './deleted-sources.js';
import type { MutationIndexStatus } from './retrieve-refresh.js';
import type { WriteLockHolderInfo } from './errors.js';
import type { CanonicalLogInput } from './canonical-log.js';

interface AddDocumentSnapshot {
  existed: boolean;
  content?: Buffer;
  mode?: number;
}

interface RollbackStatus {
  attempted: true;
  succeeded: boolean;
  message: string;
}

interface DocumentMutationTestHooks {
  afterAddDocumentSnapshot?: () => void | Promise<void>;
}

let documentMutationTestHooks: DocumentMutationTestHooks = {};

export function __setDocumentMutationTestHooksForTests(
  hooks: DocumentMutationTestHooks,
): () => void {
  const previous = documentMutationTestHooks;
  documentMutationTestHooks = hooks;
  return () => {
    documentMutationTestHooks = previous;
  };
}

class AddDocumentRollbackError extends Error {
  readonly originalError: Error;
  readonly rollback: RollbackStatus;

  constructor(originalError: Error, rollback: RollbackStatus) {
    super(`indexing failed after writing document: ${originalError.message}`, {
      cause: originalError,
    });
    this.name = 'AddDocumentRollbackError';
    this.originalError = originalError;
    this.rollback = rollback;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface DocumentMutationHandlerContext {
  getActiveManagerForMutation(): Promise<FaissIndexManager>;
  withCanonicalTool<T extends CallToolResult>(
    base: Omit<CanonicalLogInput, 'process' | 'took_ms'>,
    operation: () => Promise<T>,
    enrich?: (result: T) => Partial<CanonicalLogInput>,
  ): Promise<T>;
  knowledgeBasesRootDir?: string;
  /**
   * RFC 022 — queue one background refresh (with a coalesced follow-up if one
   * is already running) for the manager's model. Returns the resulting state.
   */
  scheduleBackgroundRefresh(manager: FaissIndexManager): 'refreshing' | 'queued';
}

/**
 * Lock-acquisition budget for the try-lock of an RFC 022 mutation: about
 * 350 ms in total, enough to ride out a brief CLI/MCP write (~280 ms) but
 * short enough that a long reindex degrades to accepted-pending quickly.
 */
const MUTATION_TRY_LOCK_RETRIES = { retries: 3, factor: 2, minTimeout: 50, maxTimeout: 200 };

const DOCUMENT_WRITE_LOCK_OPTS: Omit<properLockfile.LockOptions, 'lockfilePath'> = {
  stale: 30_000,
  retries: { retries: 50, factor: 1.2, minTimeout: 25, maxTimeout: 250 },
};

interface WrittenFileFingerprint {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
}

// Lock aliases to the same physical document together. For a missing leaf,
// canonicalize the nearest existing ancestor so symlinked parent directories
// also converge before the digest is derived.
async function canonicalDocumentPathForLock(documentPath: string): Promise<string> {
  let candidate = path.resolve(documentPath);
  const missingSegments: string[] = [];
  while (true) {
    try {
      const canonicalPath = await fsp.realpath(candidate);
      return path.join(canonicalPath, ...missingSegments);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      missingSegments.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

function documentWriteLockPaths(canonicalDocumentPath: string): {
  lockTargetPath: string;
  lockfilePath: string;
} {
  const digest = crypto.createHash('sha256').update(canonicalDocumentPath).digest('hex');
  const lockRoot = path.join(FAISS_INDEX_PATH, 'document-write-locks');
  const lockTargetPath = path.join(lockRoot, digest);
  return {
    lockTargetPath,
    lockfilePath: `${lockTargetPath}.lock`,
  };
}

async function withDocumentWriteLock<T>(
  documentPath: string,
  action: (lockedCanonicalPath: string) => Promise<T>,
): Promise<T> {
  const canonicalDocumentPath = await canonicalDocumentPathForLock(documentPath);
  const { lockTargetPath, lockfilePath } = documentWriteLockPaths(canonicalDocumentPath);
  const lockRoot = path.dirname(lockTargetPath);
  await fsp.mkdir(lockRoot, { recursive: true });
  let release: () => Promise<void>;
  try {
    // proper-lockfile keys by the first argument; this synthetic per-document
    // target may not exist yet, so skip realpath resolution.
    release = await properLockfile.lock(lockTargetPath, {
      ...DOCUMENT_WRITE_LOCK_OPTS,
      realpath: false,
      lockfilePath,
    });
  } catch (error: unknown) {
    throw new Error(
      `Could not acquire document write lock for ${JSON.stringify(path.basename(documentPath))}: ${(error as Error).message}`,
    );
  }
  try {
    return await action(canonicalDocumentPath);
  } finally {
    await release().catch(() => {});
  }
}

async function fingerprintWrittenFile(documentPath: string): Promise<WrittenFileFingerprint | null> {
  try {
    const stat = await fsp.stat(documentPath, { bigint: true });
    if (!stat.isFile()) return null;
    return {
      dev: stat.dev,
      ino: stat.ino,
      ctimeNs: stat.ctimeNs,
      mtimeNs: stat.mtimeNs,
      size: stat.size,
    };
  } catch (error: unknown) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function sameWrittenFileFingerprint(
  left: WrittenFileFingerprint | null,
  right: WrittenFileFingerprint | null,
): boolean {
  return left !== null && right !== null &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.ctimeNs === right.ctimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.size === right.size;
}

const ADD_PENDING_HINT =
  'Write accepted; embeddings update when the current index refresh finishes. ' +
  'Retrieval may not return this content until then; requery later.';

const DELETE_PENDING_HINT =
  'File deleted while another writer holds the index lock. Orphan vectors are hidden from ' +
  'retrieval immediately and will be purged by the next index refresh. Pass wait: true to ' +
  'serialize the delete behind the lock instead.';

/**
 * Runs `fn` under the model write lock with the short try-lock budget. Returns
 * `{ acquired: false }` (without running `fn`) when the lock is contended, so
 * the caller can take the accepted-pending path. Errors thrown by `fn` itself
 * propagate unchanged.
 */
async function tryWithWriteLock<T>(
  resource: string,
  fn: () => Promise<T>,
  retries: typeof MUTATION_TRY_LOCK_RETRIES = MUTATION_TRY_LOCK_RETRIES,
): Promise<{ acquired: true; value: T } | { acquired: false; error: WriteLockContentionError }> {
  let entered = false;
  try {
    const value = await withWriteLock(resource, async () => {
      entered = true;
      const key = path.resolve(resource);
      lockedMutationsInFlight.set(key, (lockedMutationsInFlight.get(key) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const left = (lockedMutationsInFlight.get(key) ?? 1) - 1;
        if (left <= 0) lockedMutationsInFlight.delete(key);
        else lockedMutationsInFlight.set(key, left);
      }
    }, { retries });
    return { acquired: true, value };
  } catch (error: unknown) {
    if (!entered && error instanceof WriteLockContentionError) {
      return { acquired: false, error };
    }
    throw error;
  }
}

async function holderOf(error: WriteLockContentionError): Promise<WriteLockHolderInfo | undefined> {
  return (await attachWriteLockHolder(error)).holder;
}

/**
 * Locked add/delete operations of this process currently holding each model's
 * write lock. Distinguishes "another parallel mutation holds it" (short, worth
 * queueing for) from any other in-process holder (trigger watcher, background
 * refresh, reindex tool), which can hold the lock for hours and must degrade
 * quickly.
 */
const lockedMutationsInFlight = new Map<string, number>();

/**
 * Budget used when the lock is held by another mutation of THIS process (for example other
 * in-flight mutations, each holding it for an embed of a few hundred ms):
 * about 5 s, enough for a handful of parallel writes to queue instead of
 * degrading to accepted-pending.
 */
const SELF_HELD_LOCK_RETRIES = { retries: 20, factor: 1, minTimeout: 250, maxTimeout: 250 };

/**
 * Runs `fn` under the model write lock for an RFC 022 mutation. First a short
 * try-lock. If that is contended because another add/delete of this very
 * process holds the lock (ordinary self-contention between parallel writes,
 * no live reindex run), wait longer for it. Any other holder (foreign process,
 * live reindex, or an in-process watcher/background refresh), or a lock that
 * outlasts that wait, yields `{ acquired: false }` so the caller takes the
 * accepted-pending path.
 */
async function runUnderMutationLock<T>(
  resource: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false; holder?: WriteLockHolderInfo }> {
  const first = await tryWithWriteLock(resource, fn);
  if (first.acquired) return first;
  let holder = await holderOf(first.error);
  if (
    (lockedMutationsInFlight.get(path.resolve(resource)) ?? 0) > 0 &&
    holder?.owner?.pid === process.pid &&
    holder.reindex === undefined
  ) {
    const second = await tryWithWriteLock(resource, fn, SELF_HELD_LOCK_RETRIES);
    if (second.acquired) return second;
    holder = (await holderOf(second.error)) ?? holder;
  }
  return { acquired: false, holder };
}

export interface AddDocumentArgs {
  knowledge_base_name: string;
  path: string;
  content: string;
}

export interface DeleteDocumentArgs {
  knowledge_base_name: string;
  path: string;
  /** Take the write lock (full retry budget) and delete synchronously, as before RFC 022. */
  wait?: boolean;
}

function addDocumentRollbackErrorContent(error: AddDocumentRollbackError): TextContent {
  const code: KBErrorCode = error.originalError instanceof KBError
    ? error.originalError.code
    : 'INTERNAL';
  return {
    type: 'text',
    text: JSON.stringify({
      error: {
        code,
        message: error.message,
        rollback: error.rollback,
      },
    }),
  };
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isDirectoryPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EISDIR' || code === 'ERR_FS_EISDIR';
}

function isEexistError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST';
}

interface CreateFallbackResult {
  targetPath: string;
  snapshot: AddDocumentSnapshot;
  fingerprint: WrittenFileFingerprint | null;
}

type ReplaceExistingResult =
  | { kind: 'missing' }
  | { kind: 'outside_or_non_file' }
  | ({ kind: 'replaced' } & CreateFallbackResult);

async function replaceExistingFileWithSnapshot(
  kbDir: string,
  documentPath: string,
  content: string,
  lockedCanonicalPath: string,
  options: { captureSnapshot?: boolean } = {},
): Promise<ReplaceExistingResult> {
  const captureSnapshot = options.captureSnapshot ?? true;
  const kbReal = await fsp.realpath(kbDir);
  const kbPrefix = kbReal.endsWith(path.sep) ? kbReal : `${kbReal}${path.sep}`;
  let target: string;
  try {
    target = await fsp.realpath(documentPath);
  } catch (err: unknown) {
    if (isMissingPathError(err)) return { kind: 'missing' };
    throw err;
  }
  if (!target.startsWith(kbPrefix)) {
    return { kind: 'outside_or_non_file' };
  }

  const replaceUnderTargetLock = async (): Promise<ReplaceExistingResult> => {
    let currentTarget: string;
    let stat: Awaited<ReturnType<typeof fsp.stat>>;
    let previousContent: Buffer | undefined;
    try {
      currentTarget = await fsp.realpath(documentPath);
      if (currentTarget !== target || !currentTarget.startsWith(kbPrefix)) {
        return { kind: 'outside_or_non_file' };
      }
      await assertKbWritePolicyAllowsMutation(kbDir, documentPath, {
        surface: 'mcp',
        operation: 'rewrite',
      });
      stat = await fsp.stat(target);
      if (!stat.isFile()) {
        return { kind: 'outside_or_non_file' };
      }
      if (captureSnapshot) {
        previousContent = await fsp.readFile(target);
      }
    } catch (statError: unknown) {
      if (isMissingPathError(statError)) return { kind: 'missing' };
      throw statError;
    }
    await writeFileAtomicDurable(target, content, { encoding: 'utf-8', mode: stat.mode });
    if (target !== documentPath) deadSourceGuard.invalidate(target);
    await syncDirectoryBestEffort(path.dirname(documentPath));
    return {
      kind: 'replaced',
      targetPath: target,
      snapshot: {
        existed: true,
        ...(previousContent === undefined ? {} : { content: previousContent }),
        mode: stat.mode,
      },
      fingerprint: await fingerprintWrittenFile(target),
    };
  };

  // Serialize against writers targeting the resolved symlink target directly
  // (e.g. `other.md`) without self-deadlocking when we already hold it.
  const targetCanonical = await canonicalDocumentPathForLock(target);
  if (targetCanonical === lockedCanonicalPath) {
    return replaceUnderTargetLock();
  }
  return withDocumentWriteLock(target, replaceUnderTargetLock);
}

async function resolveExistingParentAnchor(
  parentDir: string,
): Promise<{ real: string; missingSegments: string[] }> {
  const missingSegments: string[] = [];
  let candidate = parentDir;
  while (true) {
    try {
      return { real: await fsp.realpath(candidate), missingSegments };
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
      const parent = path.dirname(candidate);
      if (parent === candidate) throw error;
      missingSegments.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

async function resolveSafeCreateDocumentPath(
  kbDir: string,
  documentPath: string,
  initialAnchor: { real: string; missingSegments: string[] },
  displayPath: string,
): Promise<string> {
  const kbReal = await fsp.realpath(kbDir);
  const kbPrefix = kbReal.endsWith(path.sep) ? kbReal : `${kbReal}${path.sep}`;
  const currentAnchor = await resolveExistingParentAnchor(path.dirname(documentPath));
  const insideKb = currentAnchor.real === kbReal || currentAnchor.real.startsWith(kbPrefix);
  const movedSameDepth =
    currentAnchor.missingSegments.length === initialAnchor.missingSegments.length &&
    currentAnchor.real !== initialAnchor.real;
  if (!insideKb || movedSameDepth) {
    throw new KBError(
      'PERMISSION_DENIED',
      `Document path resolves outside the knowledge base or moved while waiting for lock: ${JSON.stringify(displayPath)}`,
    );
  }
  return path.join(currentAnchor.real, ...currentAnchor.missingSegments, path.basename(documentPath));
}

async function writeDocumentCreateNoOverwrite(
  kbDir: string,
  documentPath: string,
  content: string,
  lockedCanonicalPath: string,
): Promise<CreateFallbackResult | null> {
  try {
    await createFileAtomically(documentPath, content, {
      kbDir,
      surface: 'mcp',
      operation: 'create',
    });
    await syncDirectoryBestEffort(path.dirname(documentPath));
    return null;
  } catch (error: unknown) {
    if (!isEexistError(error)) throw error;
    await assertKbWritePolicyAllowsMutation(kbDir, documentPath, {
      surface: 'mcp',
      operation: 'rewrite',
    });
    // A non-locking writer may have created the target between our existence
    // check and hard-link. When rewrite is allowed, snapshot the resolved
    // regular file under its own write lock before replacing it atomically so
    // locked-path rollback restores the concurrent write instead of deleting it
    // (or overwriting a concurrently modified symlink target).
    const replaced = await replaceExistingFileWithSnapshot(
      kbDir,
      documentPath,
      content,
      lockedCanonicalPath,
    );
    if (replaced.kind !== 'replaced') {
      throw error;
    }
    return {
      targetPath: replaced.targetPath,
      snapshot: replaced.snapshot,
      fingerprint: replaced.fingerprint,
    };
  }
}

function isTopLevelIndexLedgerCollision(relativePath: string): boolean {
  if (path.dirname(relativePath) !== '.') {
    return false;
  }
  const baseLower = path.basename(relativePath).toLowerCase();
  for (const ledger of KNOWN_INDEX_LEDGER_FILES) {
    if (ledger.toLowerCase() === baseLower) {
      return true;
    }
  }
  return false;
}

async function collectExistingAncestorDirs(parentDir: string, stopDir: string): Promise<Set<string>> {
  const existing = new Set<string>();
  let current = parentDir;
  while (current.startsWith(stopDir) && current !== path.dirname(current)) {
    try {
      const stat = await fsp.stat(current);
      if (stat.isDirectory()) {
        existing.add(current);
      }
    } catch (error: unknown) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
    if (current === stopDir) {
      break;
    }
    current = path.dirname(current);
  }
  return existing;
}

async function pruneDirsCreatedForDocument(
  parentDir: string,
  stopDir: string,
  existingDirs: Set<string>,
): Promise<void> {
  let current = parentDir;
  while (current !== stopDir && current.startsWith(stopDir)) {
    if (existingDirs.has(current)) {
      break;
    }
    try {
      await fsp.rmdir(current);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        // Already gone is equivalent to a successful cleanup for this path.
      } else if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        break;
      } else {
        throw error;
      }
    }
    current = path.dirname(current);
  }
}

async function rollbackAddDocumentWrite(options: {
  documentPath: string;
  kbDir: string;
  snapshot: AddDocumentSnapshot;
  existingDirs: Set<string>;
}): Promise<RollbackStatus> {
  const { documentPath, kbDir, snapshot, existingDirs } = options;
  try {
    if (snapshot.existed) {
      await fsp.writeFile(documentPath, snapshot.content ?? Buffer.alloc(0));
      if (snapshot.mode !== undefined) {
        await fsp.chmod(documentPath, snapshot.mode);
      }
      deadSourceGuard.invalidate(documentPath);
      return {
        attempted: true,
        succeeded: true,
        message: 'restored previous document content',
      };
    }

    await fsp.unlink(documentPath);
    deadSourceGuard.invalidate(documentPath);
    await pruneDirsCreatedForDocument(path.dirname(documentPath), kbDir, existingDirs);
    return {
      attempted: true,
      succeeded: true,
      message: 'removed newly written document',
    };
  } catch (error: unknown) {
    const err = toError(error);
    return {
      attempted: true,
      succeeded: false,
      message: err.message,
    };
  }
}

function leftModifiedFileRollback(): RollbackStatus {
  logger.warn(
    'add_document rollback skipped: the file was changed by a later accepted write; leaving it as is',
  );
  return {
    attempted: true,
    succeeded: true,
    message: 'left the document untouched: it was changed by a later accepted write',
  };
}

async function restoreIndexAfterAddDocumentRollback(
  manager: FaissIndexManager,
  rollback: RollbackStatus,
): Promise<RollbackStatus> {
  if (!rollback.succeeded) {
    return rollback;
  }

  const summary = manager.getLastIndexUpdateSummary();
  if (!summary.index_mutated) {
    return rollback;
  }

  try {
    if (summary.saved) {
      await manager.updateIndex(undefined, { force: true });
      return {
        ...rollback,
        message: `${rollback.message}; rebuilt FAISS index from rolled-back files`,
      };
    }

    await manager.reloadPersistedIndex();
    return {
      ...rollback,
      message: `${rollback.message}; reloaded previous FAISS index state`,
    };
  } catch (error: unknown) {
    const err = toError(error);
    return {
      attempted: true,
      succeeded: false,
      message: `${rollback.message}; FAISS index restore failed: ${err.message}`,
    };
  }
}

export async function handleAddDocument(
  args: AddDocumentArgs,
  context: DocumentMutationHandlerContext,
): Promise<CallToolResult> {
  return context.withCanonicalTool({
    tool: 'add_document',
    kb_scope: args.knowledge_base_name,
  }, async () => {
    const knowledgeBasesRootDir = context.knowledgeBasesRootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
    const auditing = auditEnabled();
    let documentPath = '';
    let beforeHash: string | null = null;
    let writePerformed = false;
    let indexingFailed = false;
    let deferredRefresh = false;

    const auditOnExit = async (error?: Error): Promise<void> => {
      if (!auditing) return;
      const afterHash = documentPath !== ''
        ? await sha256OfFileOrNull(documentPath)
        : null;
      await recordMutation({
        surface: 'mcp.add_document',
        operation: 'add',
        kb: args.knowledge_base_name,
        relative_path: args.path,
        before_sha256: beforeHash,
        after_sha256: afterHash,
        write_performed: writePerformed,
        refresh_requested: true,
        refresh_status: writePerformed ? (deferredRefresh ? 'skipped' : 'ok') : (indexingFailed ? 'failed' : null),
        decision_flags: { content_bytes: Buffer.byteLength(args.content, 'utf-8') },
        error: error?.message,
      });
    };

    try {
      const manager = await context.getActiveManagerForMutation();

      // Everything before the filesystem write: path resolution and the write
      // policy boundary. Identical on the locked and the lock-free path.
      const checkWritePolicyAtTarget = async (kbDir: string): Promise<'create' | 'rewrite'> => {
        let documentExists = false;
        try {
          await fsp.access(documentPath);
          documentExists = true;
        } catch (accessErr: unknown) {
          if (!isMissingPathError(accessErr)) throw accessErr;
        }
        const operation: 'create' | 'rewrite' = documentExists ? 'rewrite' : 'create';
        await assertKbWritePolicyAllowsMutation(kbDir, documentPath, {
          surface: 'mcp',
          operation,
        });
        return operation;
      };

      const prepareWrite = async (): Promise<{ kbDir: string }> => {
        documentPath = await resolveKbPath(
          knowledgeBasesRootDir,
          args.knowledge_base_name,
          args.path,
          { mustExist: false },
        );
        if (auditing) {
          beforeHash = await sha256OfFileOrNull(documentPath);
        }
        const kbDir = await resolveKnowledgeBaseDir(
          knowledgeBasesRootDir,
          args.knowledge_base_name,
        );
        await checkWritePolicyAtTarget(kbDir);
        return { kbDir };
      };

      const writeAndIndexUnderLock = async (): Promise<void> => {
        const { kbDir } = await prepareWrite();
        const initialParentAnchor = await resolveExistingParentAnchor(path.dirname(documentPath));
        const writtenHash = crypto.createHash('sha256').update(args.content, 'utf-8').digest('hex');
        const written = await withDocumentWriteLock(documentPath, async (lockedCanonicalPath) => {
          // Re-check existence and write policy under the document lock so a
          // policy flip while waiting cannot bypass the preflight check.
          await checkWritePolicyAtTarget(kbDir);
          let existingDirs = await collectExistingAncestorDirs(path.dirname(documentPath), kbDir);
          let rollbackKbDir = kbDir;
          await documentMutationTestHooks.afterAddDocumentSnapshot?.();
          let operation = await checkWritePolicyAtTarget(kbDir);
          let rollbackPath = documentPath;
          let snapshot: AddDocumentSnapshot = { existed: false };
          let fingerprint: WrittenFileFingerprint | null = null;
          if (operation === 'rewrite') {
            // Snapshot right before atomic replacement under the resolved target
            // lock so a file created or updated by a non-locking writer after
            // preflight is restored instead of unlinked (or reverted stale).
            const replaced = await replaceExistingFileWithSnapshot(
              kbDir,
              documentPath,
              args.content,
              lockedCanonicalPath,
            );
            if (replaced.kind === 'replaced') {
              rollbackPath = replaced.targetPath;
              snapshot = replaced.snapshot;
              fingerprint = replaced.fingerprint;
            } else if (replaced.kind === 'outside_or_non_file') {
              throw new KBError(
                'PERMISSION_DENIED',
                `Document path resolves outside the knowledge base or is not a regular file: ${JSON.stringify(args.path)}`,
              );
            } else {
              // Target disappeared between checkWritePolicyAtTarget and realpath;
              // re-check create policy and take the no-overwrite create path.
              await assertKbWritePolicyAllowsMutation(kbDir, documentPath, {
                surface: 'mcp',
                operation: 'create',
              });
              operation = 'create';
            }
          }
          if (operation === 'create') {
            const safeCreatePath = await resolveSafeCreateDocumentPath(
              kbDir,
              documentPath,
              initialParentAnchor,
              args.path,
            );
            const kbReal = await fsp.realpath(kbDir);
            existingDirs = await collectExistingAncestorDirs(path.dirname(safeCreatePath), kbReal);
            rollbackKbDir = kbReal;
            rollbackPath = safeCreatePath;
            const fallback = await writeDocumentCreateNoOverwrite(
              kbDir,
              safeCreatePath,
              args.content,
              lockedCanonicalPath,
            );
            if (fallback !== null) {
              rollbackPath = fallback.targetPath;
              snapshot = fallback.snapshot;
              fingerprint = fallback.fingerprint;
            } else {
              fingerprint = await fingerprintWrittenFile(rollbackPath);
            }
          }
          deadSourceGuard.invalidate(documentPath);
          return {
            existingDirs,
            rollbackKbDir,
            rollbackPath,
            snapshot,
            fingerprint,
          };
        });
        try {
          await manager.updateIndex(args.knowledge_base_name);
        } catch (error: unknown) {
          indexingFailed = true;
          const originalError = toError(error);
          // A lock-free add or delete (RFC 022) may have replaced or removed this
          // file while we embedded. Undo only our own write: never overwrite or
          // resurrect a change that was accepted after it. Lock the resolved
          // rollback path directly so symlink-fallback restores serialize with
          // writers modifying the target (e.g. `other.md`).
          const fileRollback = await withDocumentWriteLock(written.rollbackPath, async () => {
            const unchanged = (await sha256OfFileOrNull(written.rollbackPath)) === writtenHash &&
              sameWrittenFileFingerprint(
                written.fingerprint,
                await fingerprintWrittenFile(written.rollbackPath),
              );
            if (!unchanged) return leftModifiedFileRollback();
            return rollbackAddDocumentWrite({
              documentPath: written.rollbackPath,
              kbDir: written.rollbackKbDir,
              snapshot: written.snapshot,
              existingDirs: written.existingDirs,
            });
          });
          const rollback = await restoreIndexAfterAddDocumentRollback(manager, fileRollback);
          throw new AddDocumentRollbackError(originalError, rollback);
        }
        writePerformed = true;
      };

      // RFC 022: the filesystem is the source of truth and the index is derived
      // state. Without the lock, write the file atomically (a concurrent walk
      // never sees a torn file) and leave the embed to a background refresh; the
      // hash sidecar still holds the old hash (or none), so the next walk of
      // this file re-embeds it. No rollback: the accepted write is never undone.
      const writeWithoutLock = async (): Promise<void> => {
        const { kbDir } = await prepareWrite();
        const initialParentAnchor = await resolveExistingParentAnchor(path.dirname(documentPath));
        await withDocumentWriteLock(documentPath, async (lockedCanonicalPath) => {
          // Like the locked fsp.writeFile, write THROUGH an in-KB symlink instead of
          // replacing the link: resolveKbPath already proved its target is inside
          // the KB (and refuses dangling links). Re-verify containment, file type,
          // and write policy under the document lock (reusing
          // replaceExistingFileWithSnapshot without reading an unused rollback
          // snapshot) so a symlink swap while waiting cannot overwrite outside
          // the KB or non-regular files (#1588).
          const replaced = await replaceExistingFileWithSnapshot(
            kbDir,
            documentPath,
            args.content,
            lockedCanonicalPath,
            { captureSnapshot: false },
          );
          if (replaced.kind === 'outside_or_non_file') {
            throw new KBError(
              'PERMISSION_DENIED',
              `Document path resolves outside the knowledge base or is not a regular file: ${JSON.stringify(args.path)}`,
            );
          }
          if (replaced.kind === 'missing') {
            const safeCreatePath = await resolveSafeCreateDocumentPath(
              kbDir,
              documentPath,
              initialParentAnchor,
              args.path,
            );
            await assertKbWritePolicyAllowsMutation(kbDir, safeCreatePath, {
              surface: 'mcp',
              operation: 'create',
            });
            await writeDocumentCreateNoOverwrite(kbDir, safeCreatePath, args.content, lockedCanonicalPath);
          }
          deadSourceGuard.invalidate(documentPath);
        });
        writePerformed = true;
      };

      let pending: { state: 'refreshing' | 'queued'; holder?: WriteLockHolderInfo } | undefined;
      const attempt = await runUnderMutationLock(manager.modelDir, writeAndIndexUnderLock);
      if (!attempt.acquired) {
        await writeWithoutLock();
        deferredRefresh = true;
        pending = {
          state: context.scheduleBackgroundRefresh(manager),
          holder: attempt.holder,
        };
      }

      await auditOnExit();
      const indexStatus: MutationIndexStatus | undefined = pending === undefined
        ? undefined
        : { refresh_mode: 'background', state: pending.state, hint: ADD_PENDING_HINT };
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            knowledge_base_name: args.knowledge_base_name,
            path: args.path,
            absolute_path: documentPath,
            indexed: pending === undefined,
            ...(indexStatus === undefined ? {} : { index_status: indexStatus }),
            ...(pending?.holder === undefined ? {} : { lock_holder: pending.holder }),
          }, null, 2),
        }],
      };
    } catch (error: unknown) {
      if (error instanceof ActiveModelResolutionError) {
        await auditOnExit(error);
        return activeModelResolutionErrorResult(error);
      }
      if (error instanceof AddDocumentRollbackError) {
        logger.error('Error adding document:', error);
        if (error.stack) {
          logger.error(error.stack);
        }
        await auditOnExit(error);
        return { content: [addDocumentRollbackErrorContent(error)], isError: true };
      }
      const err = toError(error);
      logger.error('Error adding document:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      await auditOnExit(err);
      return { content: [mcpErrorContent(await attachWriteLockHolder(err))], isError: true };
    }
  });
}

export async function handleDeleteDocument(
  args: DeleteDocumentArgs,
  context: Omit<DocumentMutationHandlerContext, 'scheduleBackgroundRefresh'>,
): Promise<CallToolResult> {
  return context.withCanonicalTool({
    tool: 'delete_document',
    kb_scope: args.knowledge_base_name,
  }, async () => {
    const knowledgeBasesRootDir = context.knowledgeBasesRootDir ?? KNOWLEDGE_BASES_ROOT_DIR;
    const auditing = auditEnabled();
    let documentPath = '';
    let sidecarPath = '';
    let beforeHash: string | null = null;
    let writePerformed = false;

    const auditOnExit = async (error?: Error): Promise<void> => {
      if (!auditing) return;
      const afterHash = documentPath !== ''
        ? await sha256OfFileOrNull(documentPath)
        : null;
      await recordMutation({
        surface: 'mcp.delete_document',
        operation: 'delete',
        kb: args.knowledge_base_name,
        relative_path: args.path,
        before_sha256: beforeHash,
        after_sha256: afterHash,
        write_performed: writePerformed,
        refresh_requested: false,
        refresh_status: null,
        decision_flags: { sidecar_path: sidecarPath },
        error: error?.message,
      });
    };

    try {
      const manager = await context.getActiveManagerForMutation();
      const deleteFiles = async (): Promise<void> => {
        const kbDir = await resolveKnowledgeBaseDir(
          knowledgeBasesRootDir,
          args.knowledge_base_name,
        );
        documentPath = await resolveKbPath(
          knowledgeBasesRootDir,
          args.knowledge_base_name,
          args.path,
          { mustExist: false },
        );
        if (auditing) {
          beforeHash = await sha256OfFileOrNull(documentPath);
        }
        await assertKbWritePolicyAllowsMutation(kbDir, documentPath, {
          surface: 'mcp',
          operation: 'delete',
        });
        const relativePath = path.relative(kbDir, documentPath);
        sidecarPath = isTopLevelIndexLedgerCollision(relativePath)
          ? ''
          : path.join(
            kbDir,
            '.index',
            path.dirname(relativePath),
            path.basename(relativePath),
          );
        let initialParentReal: string | null = null;
        try {
          initialParentReal = await fsp.realpath(path.dirname(documentPath));
        } catch (parentErr: unknown) {
          if (!isMissingPathError(parentErr)) throw parentErr;
        }
        await withDocumentWriteLock(documentPath, async () => {
          // Re-verify the parent directory still resolves inside kbReal and
          // matches the pre-lock canonical parent so a parent symlink swap
          // while waiting on the document lock cannot delete outside the KB
          // or redirect deletion into another directory (#1589).
          const kbReal = await fsp.realpath(kbDir);
          const kbPrefix = kbReal.endsWith(path.sep) ? kbReal : `${kbReal}${path.sep}`;
          let parentReal: string;
          try {
            parentReal = await fsp.realpath(path.dirname(documentPath));
          } catch (parentErr: unknown) {
            if (isMissingPathError(parentErr)) {
              throw new KBError(
                'VALIDATION',
                `Document not found in knowledge base "${args.knowledge_base_name}": ${JSON.stringify(args.path)}`,
              );
            }
            throw parentErr;
          }
          const parentInsideKb = parentReal === kbReal || parentReal.startsWith(kbPrefix);
          if (!parentInsideKb || (initialParentReal !== null && parentReal !== initialParentReal)) {
            throw new KBError(
              'PERMISSION_DENIED',
              `Document path resolves outside the knowledge base or moved while waiting for lock: ${JSON.stringify(args.path)}`,
            );
          }
          const safeTargetPath = path.join(parentReal, path.basename(documentPath));
          await assertKbWritePolicyAllowsMutation(kbDir, safeTargetPath, {
            surface: 'mcp',
            operation: 'delete',
          });
          try {
            await fsp.rm(safeTargetPath);
          } catch (rmError: unknown) {
            if (isMissingPathError(rmError)) {
              throw new KBError(
                'VALIDATION',
                `Document not found in knowledge base "${args.knowledge_base_name}": ${JSON.stringify(args.path)}`,
              );
            }
            if (isDirectoryPathError(rmError)) {
              throw new KBError(
                'VALIDATION',
                `Path is a directory, not a document in knowledge base "${args.knowledge_base_name}": ${JSON.stringify(args.path)}`,
              );
            }
            throw rmError;
          }
          deadSourceGuard.invalidate(documentPath);
          if (sidecarPath !== '') {
            await fsp.rm(sidecarPath, { force: true });
          }
        });
        writePerformed = true;
      };

      // RFC 022 §5: the delete is unconditional filesystem truth and never
      // touches the index, so under contention it can proceed without the
      // lock. `wait: true` keeps the pre-RFC behavior (full lock budget, then
      // REFRESH_LOCK_BUSY) for callers that must know the delete is serialized
      // behind any in-flight index write.
      let pendingHolder: { holder?: WriteLockHolderInfo } | undefined;
      if (args.wait === true) {
        await withWriteLock(manager.modelDir, deleteFiles);
      } else {
        const attempt = await runUnderMutationLock(manager.modelDir, deleteFiles);
        if (!attempt.acquired) {
          await deleteFiles();
          pendingHolder = { holder: attempt.holder };
        }
      }

      await auditOnExit();
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            knowledge_base_name: args.knowledge_base_name,
            path: args.path,
            absolute_path: documentPath,
            sidecar_path: sidecarPath === '' ? null : sidecarPath,
            deleted: true,
            ...(pendingHolder === undefined
              ? {}
              : {
                indexed: false,
                hint: DELETE_PENDING_HINT,
                ...(pendingHolder.holder === undefined ? {} : { lock_holder: pendingHolder.holder }),
              }),
            faiss_orphan_vectors: 'Orphan vectors are hidden from retrieval immediately and purged by the next index refresh.',
          }, null, 2),
        }],
      };
    } catch (error: unknown) {
      if (error instanceof ActiveModelResolutionError) {
        await auditOnExit(error);
        return activeModelResolutionErrorResult(error);
      }
      const err = toError(error);
      logger.error('Error deleting document:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      await auditOnExit(err);
      return { content: [mcpErrorContent(await attachWriteLockHolder(err))], isError: true };
    }
  });
}
