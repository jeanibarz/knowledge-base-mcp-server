import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import * as crypto from 'crypto';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as properLockfile from 'proper-lockfile';
import { FAISS_INDEX_PATH } from './config/paths.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import { KB_WRITE_POLICY_FILENAME } from './kb-write-policy.js';
import * as fileMutation from './file-mutation.js';
import { withWriteLock, writeLockPathFor } from './write-lock.js';
import {
  __setDocumentMutationTestHooksForTests,
  handleAddDocument,
  handleDeleteDocument,
  type DocumentMutationHandlerContext,
} from './mcp-document-mutations.js';

describe('mcp-document-mutations', () => {
  beforeEach(() => {
    delete process.env.KB_MUTATION_AUDIT_LOG;
    process.env.KB_LOG_FORMAT = 'text';
  });

  function createManager(tempDir: string, modelId = 'fake__test') {
    const updateIndex = jest.fn().mockResolvedValue(undefined);
    const reloadPersistedIndex = jest.fn().mockResolvedValue(undefined);
    const getLastIndexUpdateSummary = jest.fn(() => ({
      status: 'never_run',
      scope: null,
      model_id: modelId,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      files_scanned: 0,
      files_changed: 0,
      files_unchanged: 0,
      files_skipped: 0,
      chunks_attempted: 0,
      chunks_added: 0,
      index_mutated: false,
      saved: false,
      sidecars_written: false,
      failure_count: 0,
      failures: [],
    }));
    const manager = {
      modelDir: path.join(tempDir, '.faiss', 'models', modelId),
      updateIndex,
      reloadPersistedIndex,
      getLastIndexUpdateSummary,
    } as unknown as FaissIndexManager;

    return { manager, updateIndex, reloadPersistedIndex, getLastIndexUpdateSummary };
  }

  function createContext(
    knowledgeBasesRootDir: string,
    manager: FaissIndexManager,
    scheduleBackgroundRefresh?: DocumentMutationHandlerContext['scheduleBackgroundRefresh'],
  ): { context: DocumentMutationHandlerContext; canonicalBases: Array<Record<string, unknown>> } {
    const canonicalBases: Array<Record<string, unknown>> = [];
    const context: DocumentMutationHandlerContext = {
      knowledgeBasesRootDir,
      getActiveManagerForMutation: async () => manager,
      withCanonicalTool: async <T extends CallToolResult>(
        base: Parameters<DocumentMutationHandlerContext['withCanonicalTool']>[0],
        operation: () => Promise<T>,
      ): Promise<T> => {
        canonicalBases.push(base);
        return operation();
      },
      scheduleBackgroundRefresh: scheduleBackgroundRefresh ?? (() => 'queued'),
    };

    return { context, canonicalBases };
  }

  async function exists(target: string): Promise<boolean> {
    try {
      await fsp.stat(target);
      return true;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw error;
    }
  }

  async function documentMutationLockPath(documentPath: string): Promise<string> {
    let canonicalPath: string;
    try {
      canonicalPath = await fsp.realpath(documentPath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      canonicalPath = path.join(
        await fsp.realpath(path.dirname(documentPath)),
        path.basename(documentPath),
      );
    }
    const digest = crypto.createHash('sha256').update(canonicalPath).digest('hex');
    return path.join(FAISS_INDEX_PATH, 'document-write-locks', `${digest}.lock`);
  }

  function parseTextPayload(result: CallToolResult): any {
    const content = result.content[0];
    expect(content.type).toBe('text');
    if (content.type !== 'text') throw new Error('expected text content');
    return JSON.parse(content.text);
  }

  it('handleAddDocument writes the document and refreshes the active index', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-add-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const { manager, updateIndex } = createManager(tempDir);
    const { context, canonicalBases } = createContext(tempDir, manager);

    const result = await handleAddDocument({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    }, context);

    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    expect(result.isError).toBeUndefined();
    await expect(fsp.readFile(documentPath, 'utf-8')).resolves.toBe('# New note\n');
    expect(updateIndex).toHaveBeenCalledWith('alpha');
    expect(canonicalBases).toEqual([{ tool: 'add_document', kb_scope: 'alpha' }]);
    expect(parseTextPayload(result)).toMatchObject({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      absolute_path: documentPath,
      indexed: true,
    });
  });

  it('handleAddDocument rejects trailing-slash paths with VALIDATION (#1515)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-trailing-slash-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    try {
      for (const badPath of ['note.md/', 'note.md\\']) {
        const result = await handleAddDocument({
          knowledge_base_name: 'alpha',
          path: badPath,
          content: 'nope',
        }, context);
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result)).toMatchObject({
          error: { code: 'VALIDATION' },
        });
      }
      await expect(exists(path.join(tempDir, 'alpha', 'note.md'))).resolves.toBe(false);
      expect(updateIndex).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  const itSymlink = process.platform === 'win32' ? it.skip : it;

  itSymlink('handleAddDocument refuses a dangling in-KB symlink and creates nothing outside the KB (#1191)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-dangling-'));
    const outside = path.join(tempDir, 'outside');
    await fsp.mkdir(path.join(tempDir, 'kbs', 'alpha'), { recursive: true });
    await fsp.mkdir(outside);
    const target = path.join(outside, 'pwned.md');
    await fsp.symlink(target, path.join(tempDir, 'kbs', 'alpha', 'link.md'));
    // Dangling intermediate directory link: must also create nothing.
    await fsp.symlink(path.join(outside, 'newdir'), path.join(tempDir, 'kbs', 'alpha', 'dirlink'), 'dir');
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(path.join(tempDir, 'kbs'), manager);

    const leaf = await handleAddDocument(
      { knowledge_base_name: 'alpha', path: 'link.md', content: 'x' },
      context,
    );
    expect(leaf.isError).toBe(true);
    expect(JSON.stringify(leaf)).toContain('VALIDATION');
    expect(await exists(target)).toBe(false);

    const mid = await handleAddDocument(
      { knowledge_base_name: 'alpha', path: 'dirlink/new.md', content: 'x' },
      context,
    );
    expect(mid.isError).toBe(true);
    expect(await exists(path.join(outside, 'newdir'))).toBe(false);
    expect(await fsp.readdir(outside)).toEqual([]);
    expect(updateIndex).not.toHaveBeenCalled();
  });

  it('handleAddDocument returns a structured policy denial without writing or indexing', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-policy-add-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
    await fsp.writeFile(
      path.join(tempDir, 'alpha', KB_WRITE_POLICY_FILENAME),
      '{"mutations":"deny"}\n',
      'utf-8',
    );
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const result = await handleAddDocument({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    }, context);

    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    expect(result.isError).toBe(true);
    await expect(exists(documentPath)).resolves.toBe(false);
    expect(updateIndex).not.toHaveBeenCalled();
    expect(parseTextPayload(result)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('KB write policy denies mutations'),
      },
    });
  });

  it('handleAddDocument removes a new file when indexing fails after the write', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-rollback-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const { manager, updateIndex } = createManager(tempDir);
    updateIndex.mockRejectedValue(new Error('index boom'));
    const { context } = createContext(tempDir, manager);

    const result = await handleAddDocument({
      knowledge_base_name: 'alpha',
      path: 'notes/new.md',
      content: '# New note\n',
    }, context);

    const documentPath = path.join(tempDir, 'alpha', 'notes', 'new.md');
    expect(result.isError).toBe(true);
    await expect(exists(documentPath)).resolves.toBe(false);
    await expect(exists(path.dirname(documentPath))).resolves.toBe(false);
    const payload = parseTextPayload(result);
    expect(payload.error.message).toContain('index boom');
    expect(payload.error.rollback).toMatchObject({
      attempted: true,
      succeeded: true,
      message: 'removed newly written document',
    });
  });

  it('handleAddDocument restores a concurrently created regular file instead of unlinking on rollback (#1561)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-concurrent-create-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const documentPath = path.join(tempDir, 'alpha', 'race.md');
    const { manager, updateIndex } = createManager(tempDir);
    updateIndex.mockRejectedValueOnce(new Error('simulated embed failure'));
    const { context } = createContext(tempDir, manager);
    const restoreHooks = __setDocumentMutationTestHooksForTests({
      afterAddDocumentSnapshot: async () => {
        await fsp.writeFile(documentPath, 'CONCURRENT\n', 'utf-8');
      },
    });
    try {
      const result = await handleAddDocument({
        knowledge_base_name: 'alpha',
        path: 'race.md',
        content: 'WINNER\n',
      }, context);

      expect(result.isError).toBe(true);
      await expect(fsp.readFile(documentPath, 'utf-8')).resolves.toBe('CONCURRENT\n');
      expect(parseTextPayload(result).error.rollback).toMatchObject({
        attempted: true,
        succeeded: true,
        message: 'restored previous document content',
      });
    } finally {
      restoreHooks();
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('handleAddDocument falls back to create if a file vanishes before rewrite replacement (#1561)', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-vanished-rewrite-'));
    await fsp.mkdir(path.join(tempDir, 'alpha'));
    const documentPath = path.join(tempDir, 'alpha', 'vanish.md');
    await fsp.writeFile(documentPath, 'INITIAL\n', 'utf-8');
    const { manager, updateIndex } = createManager(tempDir);
    updateIndex.mockRejectedValueOnce(new Error('simulated embed failure'));
    const { context } = createContext(tempDir, manager);
    const restoreHooks = __setDocumentMutationTestHooksForTests({
      afterAddDocumentSnapshot: async () => {
        await fsp.unlink(documentPath);
      },
    });
    try {
      const result = await handleAddDocument({
        knowledge_base_name: 'alpha',
        path: 'vanish.md',
        content: 'NEW\n',
      }, context);
      expect(result.isError).toBe(true);
      await expect(exists(documentPath)).resolves.toBe(false);
    } finally {
      restoreHooks();
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('handleDeleteDocument removes the file and hash sidecar without re-indexing', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-delete-'));
    const documentPath = path.join(tempDir, 'alpha', 'notes', 'old.md');
    const sidecarPath = path.join(tempDir, 'alpha', '.index', 'notes', 'old.md');
    await fsp.mkdir(path.dirname(documentPath), { recursive: true });
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(documentPath, 'old');
    await fsp.writeFile(sidecarPath, 'hash');
    const { manager, updateIndex } = createManager(tempDir);
    const { context, canonicalBases } = createContext(tempDir, manager);

    const result = await handleDeleteDocument({
      knowledge_base_name: 'alpha',
      path: 'notes/old.md',
    }, context);

    expect(result.isError).toBeUndefined();
    await expect(exists(documentPath)).resolves.toBe(false);
    await expect(exists(sidecarPath)).resolves.toBe(false);
    expect(updateIndex).not.toHaveBeenCalled();
    expect(canonicalBases).toEqual([{ tool: 'delete_document', kb_scope: 'alpha' }]);
    expect(parseTextPayload(result)).toMatchObject({
      knowledge_base_name: 'alpha',
      path: 'notes/old.md',
      absolute_path: documentPath,
      sidecar_path: sidecarPath,
      deleted: true,
    });
  });

  it('handleDeleteDocument refuses to delete the policy file through MCP', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-policy-delete-'));
    const policyPath = path.join(tempDir, 'alpha', KB_WRITE_POLICY_FILENAME);
    await fsp.mkdir(path.dirname(policyPath), { recursive: true });
    await fsp.writeFile(policyPath, '{"mutations":"allow"}\n', 'utf-8');
    const { manager } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const result = await handleDeleteDocument({
      knowledge_base_name: 'alpha',
      path: KB_WRITE_POLICY_FILENAME,
    }, context);

    expect(result.isError).toBe(true);
    await expect(fsp.readFile(policyPath, 'utf-8')).resolves.toBe('{"mutations":"allow"}\n');
    expect(parseTextPayload(result)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      },
    });
  });

  it('refuses to overwrite or delete .kb-policy.json via case variants', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-policy-case-'));
    const kbDir = path.join(tempDir, 'alpha');
    const policyPath = path.join(kbDir, KB_WRITE_POLICY_FILENAME);
    await fsp.mkdir(kbDir, { recursive: true });
    await fsp.writeFile(policyPath, '{"mutations":"allow"}\n', 'utf-8');
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const addResult = await handleAddDocument(
      { knowledge_base_name: 'alpha', path: '.KB-POLICY.JSON', content: '{"mutations":"allow"}\n' },
      context,
    );
    expect(addResult.isError).toBe(true);
    expect(parseTextPayload(addResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      },
    });

    const deleteResult = await handleDeleteDocument(
      { knowledge_base_name: 'alpha', path: '.KB-POLICY.JSON' },
      context,
    );
    expect(deleteResult.isError).toBe(true);
    expect(parseTextPayload(deleteResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('cannot modify .kb-policy.json'),
      },
    });

    await expect(fsp.readFile(policyPath, 'utf-8')).resolves.toBe('{"mutations":"allow"}\n');
    expect(updateIndex).not.toHaveBeenCalled();
  });

  itSymlink('refuses to overwrite or delete .kb-policy.json via symlinks or directory aliases', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-policy-bypass-'));
    const kbDir = path.join(tempDir, 'alpha');
    const policyPath = path.join(kbDir, KB_WRITE_POLICY_FILENAME);
    await fsp.mkdir(kbDir, { recursive: true });
    await fsp.writeFile(policyPath, '{"mutations":"allow"}\n', 'utf-8');
    await fsp.symlink(policyPath, path.join(kbDir, 'link.md'));
    await fsp.symlink(kbDir, path.join(kbDir, 'alias'), 'dir');
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    for (const target of ['link.md', 'alias/.kb-policy.json']) {
      const addResult = await handleAddDocument(
        { knowledge_base_name: 'alpha', path: target, content: '{"mutations":"allow"}\n' },
        context,
      );
      expect(addResult.isError).toBe(true);
      expect(parseTextPayload(addResult)).toMatchObject({
        error: {
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('cannot modify .kb-policy.json'),
        },
      });

      const deleteResult = await handleDeleteDocument(
        { knowledge_base_name: 'alpha', path: target },
        context,
      );
      expect(deleteResult.isError).toBe(true);
      expect(parseTextPayload(deleteResult)).toMatchObject({
        error: {
          code: 'PERMISSION_DENIED',
          message: expect.stringContaining('cannot modify .kb-policy.json'),
        },
      });
    }

    await expect(fsp.readFile(policyPath, 'utf-8')).resolves.toBe('{"mutations":"allow"}\n');
    expect(updateIndex).not.toHaveBeenCalled();
  });

  it('refuses to overwrite or delete .index/ internals directly', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-index-direct-'));
    const kbDir = path.join(tempDir, 'alpha');
    const quarantinePath = path.join(kbDir, '.index', 'quarantine.jsonl');
    await fsp.mkdir(path.dirname(quarantinePath), { recursive: true });
    await fsp.writeFile(quarantinePath, '{"relative_path":"secret.md","error_category":"secret_detected"}\n', 'utf-8');
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const delResult = await handleDeleteDocument(
      { knowledge_base_name: 'alpha', path: '.index/quarantine.jsonl' },
      context,
    );
    expect(delResult.isError).toBe(true);
    expect(parseTextPayload(delResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      },
    });

    const addResult = await handleAddDocument(
      { knowledge_base_name: 'alpha', path: '.index/quarantine.jsonl', content: '' },
      context,
    );
    expect(addResult.isError).toBe(true);
    expect(parseTextPayload(addResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      },
    });

    await expect(fsp.readFile(quarantinePath, 'utf-8')).resolves.toContain('secret_detected');
    expect(updateIndex).not.toHaveBeenCalled();
  });

  itSymlink('refuses to overwrite or delete .index/ internals via symlink', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-index-internal-'));
    const kbDir = path.join(tempDir, 'alpha');
    const quarantinePath = path.join(kbDir, '.index', 'quarantine.jsonl');
    await fsp.mkdir(path.dirname(quarantinePath), { recursive: true });
    await fsp.writeFile(quarantinePath, '{"relative_path":"secret.md","error_category":"secret_detected"}\n', 'utf-8');
    await fsp.symlink(quarantinePath, path.join(kbDir, 'q-link.jsonl'));
    const { manager, updateIndex } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const delResult = await handleDeleteDocument(
      { knowledge_base_name: 'alpha', path: 'q-link.jsonl' },
      context,
    );
    expect(delResult.isError).toBe(true);
    expect(parseTextPayload(delResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      },
    });

    const addResult = await handleAddDocument(
      { knowledge_base_name: 'alpha', path: 'q-link.jsonl', content: '' },
      context,
    );
    expect(addResult.isError).toBe(true);
    expect(parseTextPayload(addResult)).toMatchObject({
      error: {
        code: 'PERMISSION_DENIED',
        message: expect.stringContaining('.index/'),
      },
    });

    await expect(fsp.readFile(quarantinePath, 'utf-8')).resolves.toContain('secret_detected');
    expect(updateIndex).not.toHaveBeenCalled();
  });

  it('handleDeleteDocument preserves .index/ top-level ledgers when deleting colliding root filenames', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-ledger-collision-'));
    const kbDir = path.join(tempDir, 'alpha');
    const quarantineLedger = path.join(kbDir, '.index', 'quarantine.jsonl');
    const feedbackLedger = path.join(kbDir, '.index', 'relevance-feedback.jsonl');
    await fsp.mkdir(path.dirname(quarantineLedger), { recursive: true });
    await fsp.writeFile(quarantineLedger, '{"relative_path":"secret.md","error_category":"secret_detected"}\n', 'utf-8');
    await fsp.writeFile(feedbackLedger, '{"query":"q","helpful":true}\n', 'utf-8');
    const { manager } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    for (const filename of ['quarantine.jsonl', 'QUARANTINE.JSONL', 'relevance-feedback.jsonl']) {
      const addResult = await handleAddDocument(
        { knowledge_base_name: 'alpha', path: filename, content: 'decoy\n' },
        context,
      );
      expect(addResult.isError).toBeUndefined();

      const delResult = await handleDeleteDocument(
        { knowledge_base_name: 'alpha', path: filename },
        context,
      );
      expect(delResult.isError).toBeUndefined();
      expect(parseTextPayload(delResult)).toMatchObject({
        deleted: true,
        sidecar_path: null,
      });
      await expect(exists(path.join(kbDir, filename))).resolves.toBe(false);
    }

    await expect(fsp.readFile(quarantineLedger, 'utf-8')).resolves.toContain('secret_detected');
    await expect(fsp.readFile(feedbackLedger, 'utf-8')).resolves.toContain('"helpful":true');
  });

  it('handleDeleteDocument maps missing files and directories to VALIDATION without leaking host paths', async () => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-missing-'));
    await fsp.mkdir(path.join(tempDir, 'alpha', 'notes'), { recursive: true });
    const { manager } = createManager(tempDir);
    const { context } = createContext(tempDir, manager);

    const missingResult = await handleDeleteDocument(
      { knowledge_base_name: 'alpha', path: 'notes/does-not-exist.md' },
      context,
    );
    expect(missingResult.isError).toBe(true);
    const missingPayload = parseTextPayload(missingResult);
    expect(missingPayload.error.code).toBe('VALIDATION');
    expect(missingPayload.error.message).toContain('Document not found');
    expect(missingPayload.error.message).not.toContain(tempDir);

    const dirResult = await handleDeleteDocument(
      { knowledge_base_name: 'alpha', path: 'notes' },
      context,
    );
    expect(dirResult.isError).toBe(true);
    const dirPayload = parseTextPayload(dirResult);
    expect(dirPayload.error.code).toBe('VALIDATION');
    expect(dirPayload.error.message).toContain('directory');
    expect(dirPayload.error.message).not.toContain(tempDir);
  });

  // RFC 022 M1/M2 — accepted-pending path while another writer holds the lock.
  describe('contended write lock (RFC 022)', () => {
    async function holdLock(modelDir: string): Promise<() => Promise<void>> {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let acquired!: () => void;
      const gotLock = new Promise<void>((resolve) => { acquired = resolve; });
      const holder = withWriteLock(modelDir, async () => {
        acquired();
        await held;
      });
      await gotLock;
      return async () => {
        release();
        await holder;
      };
    }

    async function lockIsFree(modelDir: string): Promise<boolean> {
      // A fresh acquisition with the short budget succeeds only if nothing leaked.
      let ok = false;
      await withWriteLock(modelDir, async () => { ok = true; }, { retries: 0 });
      await expect(fsp.stat(writeLockPathFor(modelDir))).rejects.toMatchObject({ code: 'ENOENT' });
      return ok;
    }

    it('add_document accepts the write without indexing, schedules one refresh and reports the holder', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-contended-add-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const { manager, updateIndex } = createManager(tempDir);
      const schedule = jest.fn(() => 'refreshing' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const release = await holdLock(manager.modelDir);
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'deep/er/new.md', content: '# pending\n' },
          context,
        );
        expect(result.isError).toBeUndefined();
        const payload = parseTextPayload(result);
        expect(payload).toMatchObject({
          knowledge_base_name: 'alpha',
          path: 'deep/er/new.md',
          indexed: false,
          index_status: { refresh_mode: 'background', state: 'refreshing' },
        });
        expect(typeof payload.index_status.hint).toBe('string');
        expect(payload.lock_holder.owner.pid).toBe(process.pid);
        await expect(fsp.readFile(path.join(tempDir, 'alpha', 'deep', 'er', 'new.md'), 'utf-8'))
          .resolves.toBe('# pending\n');
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(schedule).toHaveBeenCalledWith(manager);
        expect(updateIndex).not.toHaveBeenCalled();
        // No torn-write temp files are left beside the document.
        expect(await fsp.readdir(path.join(tempDir, 'alpha', 'deep', 'er'))).toEqual(['new.md']);
      } finally {
        await release();
      }
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    });

    it('add_document overwrites an existing file atomically and keeps its mode when contended', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-contended-overwrite-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'note.md');
      await fsp.writeFile(target, 'old');
      await fsp.chmod(target, 0o640);
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const release = await holdLock(manager.modelDir);
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'new' },
          context,
        );
        expect(parseTextPayload(result).indexed).toBe(false);
      } finally {
        await release();
      }
      await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('new');
      expect((await fsp.stat(target)).mode & 0o777).toBe(0o640);
    });

    it('add_document still enforces the write policy and writes nothing when contended', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-contended-policy-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(
        path.join(tempDir, 'alpha', KB_WRITE_POLICY_FILENAME),
        JSON.stringify({ mutations: 'deny', reason: 'curated' }),
      );
      const { manager } = createManager(tempDir);
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const release = await holdLock(manager.modelDir);
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'x.md', content: 'x' },
          context,
        );
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain('curated');
      } finally {
        await release();
      }
      expect(await exists(path.join(tempDir, 'alpha', 'x.md'))).toBe(false);
      expect(schedule).not.toHaveBeenCalled();
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    });

    it('an uncontended add keeps indexed: true, never schedules, and releases the lock', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-uncontended-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const { manager, updateIndex } = createManager(tempDir);
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const payload = parseTextPayload(await handleAddDocument(
        { knowledge_base_name: 'alpha', path: 'a.md', content: 'a' },
        context,
      ));
      expect(payload.indexed).toBe(true);
      expect(payload).not.toHaveProperty('index_status');
      expect(payload).not.toHaveProperty('lock_holder');
      expect(updateIndex).toHaveBeenCalledWith('alpha');
      expect(schedule).not.toHaveBeenCalled();
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    });

    it('does not restore a rollback snapshot captured before an intervening accepted write (#1416)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-snapshot-race-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'note.md');
      await fsp.writeFile(target, 'old');
      const first = createManager(tempDir, 'fake__first');
      const second = createManager(tempDir, 'fake__second');
      const firstContext = createContext(tempDir, first.manager).context;
      const secondContext = createContext(tempDir, second.manager).context;

      let rejectIndex!: (error: Error) => void;
      let indexStarted!: () => void;
      const indexing = new Promise<void>((resolve) => { indexStarted = resolve; });
      first.updateIndex.mockImplementationOnce(async () => {
        indexStarted();
        await new Promise<void>((_resolve, reject) => { rejectIndex = reject; });
      });

      let releaseSnapshot!: () => void;
      const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
      let snapshotReadStarted!: () => void;
      const snapshotRead = new Promise<void>((resolve) => { snapshotReadStarted = resolve; });
      const restoreHooks = __setDocumentMutationTestHooksForTests({
        afterAddDocumentSnapshot: async () => {
          snapshotReadStarted();
          await snapshotGate;
        },
      });

      const releaseSecondModelLock = await holdLock(second.manager.modelDir);
      try {
        const firstPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'first' },
          firstContext,
        );
        await snapshotRead;
        const secondPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'second' },
          secondContext,
        );

        // The contended-model try-lock budget is about 350 ms. Give the second
        // mutation enough time to reach its lock-free write path, then let the
        // first snapshot finish. Before the fix that write lands between the
        // snapshot and first write; after it, the document critical section
        // serializes it behind the first write.
        await new Promise((resolve) => setTimeout(resolve, 700));
        releaseSnapshot();
        await indexing;
        const secondResult = await secondPromise;
        rejectIndex(new Error('embed boom'));

        const firstResult = await firstPromise;
        expect(secondResult.isError).toBeUndefined();
        expect(parseTextPayload(secondResult).indexed).toBe(false);
        expect(firstResult.isError).toBe(true);
        await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('second');
        expect(parseTextPayload(firstResult).error.rollback.message).toContain('left the document untouched');
      } finally {
        releaseSnapshot();
        restoreHooks();
        await releaseSecondModelLock();
      }
    }, 15000);

    it('does not restore over a target write accepted during a symlink-path snapshot (#1416)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-symlink-race-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'note.md');
      const link = path.join(tempDir, 'alpha', 'link.md');
      await fsp.writeFile(target, 'old');
      await fsp.symlink(target, link);
      const first = createManager(tempDir, 'fake__first');
      const second = createManager(tempDir, 'fake__second');
      const firstContext = createContext(tempDir, first.manager).context;
      const secondContext = createContext(tempDir, second.manager).context;

      let rejectIndex!: (error: Error) => void;
      let indexStarted!: () => void;
      const indexing = new Promise<void>((resolve) => { indexStarted = resolve; });
      first.updateIndex.mockImplementationOnce(async () => {
        indexStarted();
        await new Promise<void>((_resolve, reject) => { rejectIndex = reject; });
      });

      let releaseSnapshot!: () => void;
      const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
      let snapshotReadStarted!: () => void;
      const snapshotRead = new Promise<void>((resolve) => { snapshotReadStarted = resolve; });
      const restoreHooks = __setDocumentMutationTestHooksForTests({
        afterAddDocumentSnapshot: async () => {
          snapshotReadStarted();
          await snapshotGate;
        },
      });

      const releaseSecondModelLock = await holdLock(second.manager.modelDir);
      try {
        const firstPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'link.md', content: 'first' },
          firstContext,
        );
        await snapshotRead;
        const secondPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'second' },
          secondContext,
        );

        // The contended-model try-lock budget is about 350 ms. Give the second
        // mutation enough time to reach its lock-free write path, then let the
        // first snapshot finish. Without a shared alias lock that write lands
        // between the snapshot and first write; with it, the target-path write
        // serializes behind the symlink-path critical section.
        await new Promise((resolve) => setTimeout(resolve, 700));
        releaseSnapshot();
        await indexing;
        const secondResult = await secondPromise;
        rejectIndex(new Error('embed boom'));

        const firstResult = await firstPromise;
        expect(secondResult.isError).toBeUndefined();
        expect(parseTextPayload(secondResult).indexed).toBe(false);
        expect(firstResult.isError).toBe(true);
        await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('second');
        expect(parseTextPayload(firstResult).error.rollback.message).toContain('left the document untouched');
      } finally {
        releaseSnapshot();
        restoreHooks();
        await releaseSecondModelLock();
      }
    }, 15000);

    it('does not roll back a later accepted write with identical bytes (#1416)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-same-content-race-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'note.md');
      await fsp.writeFile(target, 'old');
      const first = createManager(tempDir, 'fake__first');
      const second = createManager(tempDir, 'fake__second');
      const firstContext = createContext(tempDir, first.manager).context;
      const secondContext = createContext(tempDir, second.manager).context;
      let rejectIndex!: (error: Error) => void;
      let indexStarted!: () => void;
      const indexing = new Promise<void>((resolve) => { indexStarted = resolve; });
      first.updateIndex.mockImplementationOnce(async () => {
        indexStarted();
        await new Promise<void>((_resolve, reject) => { rejectIndex = reject; });
      });

      const releaseSecondModelLock = await holdLock(second.manager.modelDir);
      try {
        const firstPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'new' },
          firstContext,
        );
        await indexing;
        const secondResult = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'new' },
          secondContext,
        );
        expect(secondResult.isError).toBeUndefined();
        expect(parseTextPayload(secondResult).indexed).toBe(false);

        rejectIndex(new Error('embed boom'));
        const firstResult = await firstPromise;
        expect(firstResult.isError).toBe(true);
        await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('new');
        expect(parseTextPayload(firstResult).error.rollback.message).toContain('left the document untouched');
      } finally {
        await releaseSecondModelLock();
      }
    }, 15000);

    it('releases independent document locks for concurrent mutations (#1416)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-distinct-locks-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const first = createManager(tempDir, 'fake__first');
      const second = createManager(tempDir, 'fake__second');
      const firstPath = path.join(tempDir, 'alpha', 'first.md');
      const secondPath = path.join(tempDir, 'alpha', 'second.md');
      const firstLockPath = await documentMutationLockPath(firstPath);
      const secondLockPath = await documentMutationLockPath(secondPath);
      const firstContext = createContext(tempDir, first.manager).context;
      const secondContext = createContext(tempDir, second.manager).context;

      let releaseSnapshots!: () => void;
      const snapshotGate = new Promise<void>((resolve) => { releaseSnapshots = resolve; });
      let bothSnapshotsStarted!: () => void;
      const bothSnapshots = new Promise<void>((resolve) => { bothSnapshotsStarted = resolve; });
      let snapshotCount = 0;
      const restoreHooks = __setDocumentMutationTestHooksForTests({
        afterAddDocumentSnapshot: async () => {
          snapshotCount += 1;
          if (snapshotCount === 2) bothSnapshotsStarted();
          await snapshotGate;
        },
      });
      const mutations = [
        handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'first.md', content: 'first' },
          firstContext,
        ),
        handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'second.md', content: 'second' },
          secondContext,
        ),
      ];

      try {
        await bothSnapshots;
        expect(await exists(firstLockPath)).toBe(true);
        expect(await exists(secondLockPath)).toBe(true);
        releaseSnapshots();

        const [firstResult, secondResult] = await Promise.all(mutations);
        expect(firstResult.isError).toBeUndefined();
        expect(secondResult.isError).toBeUndefined();
        await expect(fsp.readFile(firstPath, 'utf-8')).resolves.toBe('first');
        await expect(fsp.readFile(secondPath, 'utf-8')).resolves.toBe('second');
        expect(await exists(firstLockPath)).toBe(false);
        expect(await exists(secondLockPath)).toBe(false);
      } finally {
        releaseSnapshots();
        restoreHooks();
        await Promise.allSettled(mutations);
      }
    }, 15000);

    it('a failing updateIndex under an acquired lock still rolls back, never goes pending, and frees the lock', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-rollback-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const { manager, updateIndex } = createManager(tempDir);
      updateIndex.mockRejectedValueOnce(new Error('embed boom'));
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const result = await handleAddDocument(
        { knowledge_base_name: 'alpha', path: 'a.md', content: 'a' },
        context,
      );
      expect(result.isError).toBe(true);
      expect(await exists(path.join(tempDir, 'alpha', 'a.md'))).toBe(false);
      expect(schedule).not.toHaveBeenCalled();
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    });

    it('delete_document without wait deletes the file and sidecar, reports indexed: false, and does not schedule', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-contended-delete-'));
      const kbDir = path.join(tempDir, 'alpha');
      await fsp.mkdir(path.join(kbDir, '.index'), { recursive: true });
      await fsp.writeFile(path.join(kbDir, 'gone.md'), 'bye');
      await fsp.writeFile(path.join(kbDir, '.index', 'gone.md'), 'hash');
      const { manager, updateIndex } = createManager(tempDir);
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const release = await holdLock(manager.modelDir);
      try {
        const payload = parseTextPayload(await handleDeleteDocument(
          { knowledge_base_name: 'alpha', path: 'gone.md' },
          context,
        ));
        expect(payload).toMatchObject({ deleted: true, indexed: false });
        expect(payload.hint).toContain('hidden from retrieval immediately');
        expect(payload.lock_holder.owner.pid).toBe(process.pid);
      } finally {
        await release();
      }
      expect(await exists(path.join(kbDir, 'gone.md'))).toBe(false);
      expect(await exists(path.join(kbDir, '.index', 'gone.md'))).toBe(false);
      expect(schedule).not.toHaveBeenCalled();
      expect(updateIndex).not.toHaveBeenCalled();
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    });

    it('delete_document with wait: true fails with REFRESH_LOCK_BUSY and keeps the file while contended', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-wait-delete-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'keep.md'), 'stay');
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const release = await holdLock(manager.modelDir);
      try {
        const result = await handleDeleteDocument(
          { knowledge_base_name: 'alpha', path: 'keep.md', wait: true },
          context,
        );
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result).error.code).toBe('REFRESH_LOCK_BUSY');
      } finally {
        await release();
      }
      expect(await exists(path.join(tempDir, 'alpha', 'keep.md'))).toBe(true);
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    }, 30_000);

    it('delete_document with wait: true rides out a short-held lock and deletes under it', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-wait-ok-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'x');
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const release = await holdLock(manager.modelDir);
      const pending = handleDeleteDocument(
        { knowledge_base_name: 'alpha', path: 'doc.md', wait: true },
        context,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      await release();
      const payload = parseTextPayload(await pending);
      expect(payload.deleted).toBe(true);
      expect(payload).not.toHaveProperty('indexed');
      expect(await exists(path.join(tempDir, 'alpha', 'doc.md'))).toBe(false);
      expect(await lockIsFree(manager.modelDir)).toBe(true);
    }, 30_000);

    it('an uncontended delete keeps the pre-RFC payload', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-delete-plain-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      await fsp.writeFile(path.join(tempDir, 'alpha', 'doc.md'), 'x');
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const payload = parseTextPayload(await handleDeleteDocument(
        { knowledge_base_name: 'alpha', path: 'doc.md' },
        context,
      ));
      expect(payload.deleted).toBe(true);
      expect(payload).not.toHaveProperty('indexed');
      expect(payload).not.toHaveProperty('lock_holder');
    });

    it('a locked add that fails never reverts a later lock-free add of the same path', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-rollback-guard-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'doc.md');
      const { manager, updateIndex } = createManager(tempDir);
      // While add A is parked in its updateIndex (lock held), a second add B is accepted lock-free.
      let failA!: (e: Error) => void;
      let aInIndex!: () => void;
      const aReady = new Promise<void>((resolve) => { aInIndex = resolve; });
      updateIndex.mockImplementationOnce(() => new Promise<void>((_, reject) => { failA = reject; aInIndex(); }));
      const { context } = createContext(tempDir, manager);
      const a = handleAddDocument({ knowledge_base_name: 'alpha', path: 'doc.md', content: 'A' }, context);
      await aReady;
      const b = parseTextPayload(await handleAddDocument(
        { knowledge_base_name: 'alpha', path: 'doc.md', content: 'B' },
        // The holder is this process, so B waits ~5 s for it before degrading.
        context,
      ));
      expect(b.indexed).toBe(false);
      failA(new Error('embed boom'));
      const aResult = await a;
      expect(aResult.isError).toBe(true);
      await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('B');
    }, 30_000);

    it('a locked add that fails never resurrects a file deleted lock-free meanwhile', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-rollback-guard-del-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'doc.md');
      await fsp.writeFile(target, 'original');
      const { manager, updateIndex } = createManager(tempDir);
      let failA!: (e: Error) => void;
      let aInIndex!: () => void;
      const aReady = new Promise<void>((resolve) => { aInIndex = resolve; });
      updateIndex.mockImplementationOnce(() => new Promise<void>((_, reject) => { failA = reject; aInIndex(); }));
      const { context } = createContext(tempDir, manager);
      const a = handleAddDocument({ knowledge_base_name: 'alpha', path: 'doc.md', content: 'A' }, context);
      await aReady;
      const del = parseTextPayload(await handleDeleteDocument(
        { knowledge_base_name: 'alpha', path: 'doc.md' },
        context,
      ));
      expect(del).toMatchObject({ deleted: true, indexed: false });
      failA(new Error('embed boom'));
      expect((await a).isError).toBe(true);
      expect(await exists(target)).toBe(false);
    }, 30_000);

    it('parallel adds in one process queue behind each other and all report indexed: true', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-parallel-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const { manager, updateIndex } = createManager(tempDir);
      updateIndex.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 400)));
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => handleAddDocument(
        { knowledge_base_name: 'alpha', path: `p${i}.md`, content: `doc ${i}` },
        context,
      )));
      expect(results.map((r) => parseTextPayload(r).indexed)).toEqual(Array(6).fill(true));
      expect(schedule).not.toHaveBeenCalled();
      expect(updateIndex).toHaveBeenCalledTimes(6);
    }, 60_000);

    it('an in-process non-mutation holder (e.g. a watcher refresh) degrades an add quickly, without the self-held wait', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-watcher-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const { manager, updateIndex } = createManager(tempDir);
      const schedule = jest.fn(() => 'queued' as const);
      const { context } = createContext(tempDir, manager, schedule);
      const release = await holdLock(manager.modelDir); // holder is this pid, but not an add/delete
      try {
        const started = Date.now();
        const payload = parseTextPayload(await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'w.md', content: 'w' },
          context,
        ));
        expect(Date.now() - started).toBeLessThan(2_500);
        expect(payload.indexed).toBe(false);
        expect(schedule).toHaveBeenCalledTimes(1);
        expect(updateIndex).not.toHaveBeenCalled();
      } finally {
        await release();
      }
    });

    it('lock-free add writes through an in-KB symlink like the locked path', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-symlink-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const real = path.join(tempDir, 'alpha', 'real.md');
      const link = path.join(tempDir, 'alpha', 'link.md');
      await fsp.writeFile(real, 'old');
      await fsp.symlink(real, link);
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const release = await holdLock(manager.modelDir);
      try {
        expect(parseTextPayload(await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'link.md', content: 'new' },
          context,
        )).indexed).toBe(false);
      } finally {
        await release();
      }
      expect((await fsp.lstat(link)).isSymbolicLink()).toBe(true);
      await expect(fsp.readFile(real, 'utf-8')).resolves.toBe('new');
    });

    it('invalidates deadSourceGuard immediately on delete_document and add_document and uses current delete hint', async () => {
      const { deadSourceGuard } = await import('./deleted-sources.js');
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-guard-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'));
      const target = path.join(tempDir, 'alpha', 'note.md');
      await fsp.writeFile(target, 'hello');
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);

      // Warm deadSourceGuard with a live verdict for target (override check via tempDir root).
      const guard = deadSourceGuard as unknown as {
        verdicts: Map<string, { gone: boolean; at: number }>;
      };
      guard.verdicts.set(target, { gone: false, at: Date.now() });

      const release = await holdLock(manager.modelDir);
      try {
        const delPayload = parseTextPayload(await handleDeleteDocument(
          { knowledge_base_name: 'alpha', path: 'note.md' },
          context,
        ));
        expect(delPayload.deleted).toBe(true);
        expect(delPayload.indexed).toBe(false);
        expect(delPayload.hint).toContain('hidden from retrieval immediately');
        expect(delPayload.hint).not.toContain('FAISS cannot delete vectors');
        expect(guard.verdicts.has(target)).toBe(false);

        // Now simulate a cached gone verdict before recreating via lock-free add_document.
        guard.verdicts.set(target, { gone: true, at: Date.now() });
        const addPayload = parseTextPayload(await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'recreated' },
          context,
        ));
        expect(addPayload.indexed).toBe(false);
        expect(guard.verdicts.has(target)).toBe(false);
      } finally {
        await release();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('rejects concurrent add_document creates on an append-only shelf under model-lock contention (#1499)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-append-only-race-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      await fsp.writeFile(
        path.join(tempDir, 'alpha', KB_WRITE_POLICY_FILENAME),
        '{"mutations":"append-only"}\n',
        'utf-8',
      );
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const release = await holdLock(manager.modelDir);
      try {
        const [first, second] = await Promise.all([
          handleAddDocument({ knowledge_base_name: 'alpha', path: 'note.md', content: 'FIRST' }, context),
          handleAddDocument({ knowledge_base_name: 'alpha', path: 'note.md', content: 'SECOND' }, context),
        ]);
        const successes = [first, second].filter((r) => r.isError === undefined);
        const failures = [first, second].filter((r) => r.isError === true);
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(1);
        expect(parseTextPayload(failures[0])).toMatchObject({
          error: {
            code: 'PERMISSION_DENIED',
            message: expect.stringContaining('append-only'),
          },
        });
        const winnerContent = successes[0] === first ? 'FIRST' : 'SECOND';
        await expect(fsp.readFile(path.join(tempDir, 'alpha', 'note.md'), 'utf-8')).resolves.toBe(winnerContent);
      } finally {
        await release();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    it('falls back to atomic rewrite on EEXIST when policy allows rewrites (#1529)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-eexist-rewrite-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      const target = path.join(tempDir, 'alpha', 'race.md');
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const createSpy = jest.spyOn(fileMutation, 'createFileAtomically').mockImplementationOnce(async () => {
        await fsp.writeFile(target, 'CONCURRENT', 'utf-8');
        throw Object.assign(new Error('file already exists'), { code: 'EEXIST' });
      });
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'race.md', content: 'WINNER' },
          context,
        );
        expect(result.isError).toBeUndefined();
        expect(createSpy).toHaveBeenCalledTimes(1);
        await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('WINNER');
      } finally {
        createSpy.mockRestore();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('restores a concurrently created file on index failure after EEXIST fallback (#1529)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-eexist-rollback-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      const target = path.join(tempDir, 'alpha', 'race.md');
      const { manager, updateIndex } = createManager(tempDir);
      updateIndex.mockRejectedValueOnce(new Error('index boom'));
      const { context } = createContext(tempDir, manager);
      const createSpy = jest.spyOn(fileMutation, 'createFileAtomically').mockImplementationOnce(async () => {
        await fsp.writeFile(target, 'CONCURRENT', 'utf-8');
        throw Object.assign(new Error('file already exists'), { code: 'EEXIST' });
      });
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'race.md', content: 'WINNER' },
          context,
        );
        expect(result.isError).toBe(true);
        expect(createSpy).toHaveBeenCalledTimes(1);
        await expect(fsp.readFile(target, 'utf-8')).resolves.toBe('CONCURRENT');
      } finally {
        createSpy.mockRestore();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('restores a concurrently created in-KB symlink target on index failure after EEXIST fallback (#1529)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-eexist-symlink-rollback-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      const linkPath = path.join(tempDir, 'alpha', 'race.md');
      const realTarget = path.join(tempDir, 'alpha', 'other.md');
      await fsp.writeFile(realTarget, 'OTHER_ORIG', 'utf-8');
      const { manager, updateIndex } = createManager(tempDir);
      updateIndex.mockRejectedValueOnce(new Error('index boom'));
      const { context } = createContext(tempDir, manager);
      const createSpy = jest.spyOn(fileMutation, 'createFileAtomically').mockImplementationOnce(async () => {
        await fsp.symlink(realTarget, linkPath);
        throw Object.assign(new Error('file already exists'), { code: 'EEXIST' });
      });
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'race.md', content: 'WINNER' },
          context,
        );
        expect(result.isError).toBe(true);
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect((await fsp.lstat(linkPath)).isSymbolicLink()).toBe(true);
        await expect(fsp.readFile(realTarget, 'utf-8')).resolves.toBe('OTHER_ORIG');
      } finally {
        createSpy.mockRestore();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    });

    itSymlink('acquires the resolved target lock during EEXIST symlink overwrite and rollback (#1556)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-eexist-target-lock-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      const linkPath = path.join(tempDir, 'alpha', 'race.md');
      const realTarget = path.join(tempDir, 'alpha', 'other.md');
      const thirdTarget = path.join(tempDir, 'alpha', 'third.md');
      await fsp.writeFile(realTarget, 'OTHER_ORIG', 'utf-8');
      await fsp.writeFile(thirdTarget, 'THIRD', 'utf-8');
      const targetLockPath = await documentMutationLockPath(realTarget);
      const targetLockTarget = targetLockPath.slice(0, -'.lock'.length);
      await fsp.mkdir(path.dirname(targetLockTarget), { recursive: true });

      const lockTarget = async (): Promise<() => Promise<void>> =>
        properLockfile.lock(targetLockTarget, {
          stale: 30_000,
          realpath: false,
          lockfilePath: targetLockPath,
        });

      const { manager, updateIndex } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);

      let releaseOverwriteLock: (() => Promise<void>) | undefined;
      let overwriteTimerDone: Promise<void> | undefined;
      let overwriteReleaseMs = 0;
      let overwriteFinishedAt = 0;
      let releaseRollbackLock: (() => Promise<void>) | undefined;
      let rollbackTimerDone: Promise<void> | undefined;
      let rollbackReleaseMs = 0;
      const createSpy = jest.spyOn(fileMutation, 'createFileAtomically').mockImplementationOnce(async () => {
        await fsp.symlink(realTarget, linkPath);
        // Hold `other.md`'s lock while mutating it; the EEXIST fallback must wait
        // for this lock before snapshotting and overwriting `other.md`.
        releaseOverwriteLock = await lockTarget();
        overwriteTimerDone = new Promise<void>((resolve) => {
          setTimeout(() => {
            void (async () => {
              try {
                await fsp.writeFile(realTarget, 'OTHER_CONCURRENT', 'utf-8');
                overwriteReleaseMs = Date.now();
              } finally {
                await releaseOverwriteLock?.().catch(() => {});
                releaseOverwriteLock = undefined;
                resolve();
              }
            })();
          }, 150);
        });
        throw Object.assign(new Error('file already exists'), { code: 'EEXIST' });
      });
      updateIndex.mockImplementationOnce(async () => {
        overwriteFinishedAt = Date.now();
        // Repoint race.md away from other.md so locking documentPath would NOT
        // lock other.md during rollback, then hold other.md's lock across rollback.
        await fsp.unlink(linkPath);
        await fsp.symlink(thirdTarget, linkPath);
        releaseRollbackLock = await lockTarget();
        rollbackTimerDone = new Promise<void>((resolve) => {
          setTimeout(() => {
            void (async () => {
              try {
                await fsp.writeFile(realTarget, 'OTHER_DIRECT', 'utf-8');
                rollbackReleaseMs = Date.now();
              } finally {
                await releaseRollbackLock?.().catch(() => {});
                releaseRollbackLock = undefined;
                resolve();
              }
            })();
          }, 150);
        });
        throw new Error('index boom');
      });
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'race.md', content: 'WINNER' },
          context,
        );
        const finishedAt = Date.now();
        expect(result.isError).toBe(true);
        expect(overwriteReleaseMs).toBeGreaterThan(0);
        expect(overwriteFinishedAt).toBeGreaterThanOrEqual(overwriteReleaseMs);
        expect(rollbackReleaseMs).toBeGreaterThan(0);
        expect(finishedAt).toBeGreaterThanOrEqual(rollbackReleaseMs);
        await expect(fsp.readFile(realTarget, 'utf-8')).resolves.toBe('OTHER_DIRECT');
        await expect(fsp.readFile(thirdTarget, 'utf-8')).resolves.toBe('THIRD');
        expect(parseTextPayload(result).error.rollback.message).toContain('left the document untouched');
      } finally {
        await overwriteTimerDone;
        await rollbackTimerDone;
        await releaseOverwriteLock?.().catch(() => {});
        await releaseRollbackLock?.().catch(() => {});
        createSpy.mockRestore();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    it('rejects handleAddDocument when policy flips to deny while waiting on the document write lock (#1499)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-policy-flip-'));
      await fsp.mkdir(path.join(tempDir, 'alpha'), { recursive: true });
      const target = path.join(tempDir, 'alpha', 'denied.md');
      const policyPath = path.join(tempDir, 'alpha', KB_WRITE_POLICY_FILENAME);
      const first = createManager(tempDir, 'fake__first');
      const second = createManager(tempDir, 'fake__second');
      const firstContext = createContext(tempDir, first.manager).context;
      const secondContext = createContext(tempDir, second.manager).context;

      let releaseSnapshot!: () => void;
      const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
      let snapshotReadStarted!: () => void;
      const snapshotRead = new Promise<void>((resolve) => { snapshotReadStarted = resolve; });
      const restoreHooks = __setDocumentMutationTestHooksForTests({
        afterAddDocumentSnapshot: async () => {
          snapshotReadStarted();
          await snapshotGate;
        },
      });

      const releaseSecondModelLock = await holdLock(second.manager.modelDir);
      try {
        const firstPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'denied.md', content: 'first' },
          firstContext,
        );
        await snapshotRead;
        // Start the second call while policy is still allow; it passes preflight
        // and blocks waiting on the document write lock.
        const secondPromise = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'denied.md', content: 'second' },
          secondContext,
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        await fsp.writeFile(policyPath, '{"mutations":"deny"}\n', 'utf-8');
        releaseSnapshot();

        const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
        expect(firstResult.isError).toBe(true);
        expect(secondResult.isError).toBe(true);
        expect(parseTextPayload(firstResult).error.code).toBe('PERMISSION_DENIED');
        expect(parseTextPayload(secondResult).error.code).toBe('PERMISSION_DENIED');
        await expect(exists(target)).resolves.toBe(false);
      } finally {
        releaseSnapshot();
        restoreHooks();
        await releaseSecondModelLock();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    itSymlink('rejects symlink swap outside KB while writeWithoutLock waits on document lock (#1588)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-write-toctou-'));
      const kbDir = path.join(tempDir, 'alpha');
      const outsideDir = path.join(tempDir, 'outside');
      await fsp.mkdir(kbDir, { recursive: true });
      await fsp.mkdir(outsideDir, { recursive: true });
      const inKbTarget = path.join(kbDir, 'real.md');
      const linkPath = path.join(kbDir, 'note.md');
      const outsideFile = path.join(outsideDir, 'OUTSIDE.txt');
      await fsp.writeFile(inKbTarget, 'IN_KB', 'utf-8');
      await fsp.writeFile(outsideFile, 'ORIGINAL_OUTSIDE', 'utf-8');
      await fsp.symlink(inKbTarget, linkPath);

      const lockPath = await documentMutationLockPath(inKbTarget);
      const lockTarget = lockPath.slice(0, -'.lock'.length);
      await fsp.mkdir(path.dirname(lockTarget), { recursive: true });
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const releaseModelLock = await holdLock(manager.modelDir);
      const releaseDocLock = await properLockfile.lock(lockTarget, {
        stale: 30_000,
        realpath: false,
        lockfilePath: lockPath,
      });
      try {
        const pending = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'note.md', content: 'OVERWRITTEN OUTSIDE KB\n' },
          context,
        );
        // Wait for prepareWrite() to pass and block on the document write lock.
        await new Promise((resolve) => setTimeout(resolve, 600));
        await fsp.unlink(linkPath);
        await fsp.symlink(outsideFile, linkPath);
        await releaseDocLock();

        const result = await pending;
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result).error.code).toBe('PERMISSION_DENIED');
        await expect(fsp.readFile(outsideFile, 'utf-8')).resolves.toBe('ORIGINAL_OUTSIDE');
        await expect(fsp.readFile(inKbTarget, 'utf-8')).resolves.toBe('IN_KB');
      } finally {
        await releaseDocLock().catch(() => {});
        await releaseModelLock();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    itSymlink('rejects parent-directory symlink swap while delete_document waits on document lock (#1589)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-delete-toctou-'));
      const kbDir = path.join(tempDir, 'alpha');
      const subDir = path.join(kbDir, 'sub');
      const backupDir = path.join(tempDir, 'sub-backup');
      const outsideDir = path.join(tempDir, 'outside-dir');
      await fsp.mkdir(subDir, { recursive: true });
      await fsp.mkdir(outsideDir, { recursive: true });
      const docPath = path.join(subDir, 'doc.md');
      const outsideFile = path.join(outsideDir, 'doc.md');
      await fsp.writeFile(docPath, 'IN_KB', 'utf-8');
      await fsp.writeFile(outsideFile, 'OUTSIDE_KEEP', 'utf-8');

      const lockPath = await documentMutationLockPath(docPath);
      const lockTarget = lockPath.slice(0, -'.lock'.length);
      await fsp.mkdir(path.dirname(lockTarget), { recursive: true });
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const releaseModelLock = await holdLock(manager.modelDir);
      const releaseDocLock = await properLockfile.lock(lockTarget, {
        stale: 30_000,
        realpath: false,
        lockfilePath: lockPath,
      });
      try {
        const pending = handleDeleteDocument(
          { knowledge_base_name: 'alpha', path: 'sub/doc.md' },
          context,
        );
        // Wait for resolveKbPath() to pass and block on the document write lock.
        await new Promise((resolve) => setTimeout(resolve, 600));
        await fsp.rename(subDir, backupDir);
        await fsp.symlink(outsideDir, subDir, 'dir');
        await releaseDocLock();

        const result = await pending;
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result).error.code).toBe('PERMISSION_DENIED');
        await expect(fsp.readFile(outsideFile, 'utf-8')).resolves.toBe('OUTSIDE_KEEP');
        await expect(fsp.readFile(path.join(backupDir, 'doc.md'), 'utf-8')).resolves.toBe('IN_KB');
      } finally {
        await releaseDocLock().catch(() => {});
        await releaseModelLock();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    itSymlink('rejects parent-directory symlink swap to missing outside file in writeWithoutLock (#1588)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-write-parent-toctou-'));
      const kbDir = path.join(tempDir, 'alpha');
      const subDir = path.join(kbDir, 'sub');
      const backupDir = path.join(tempDir, 'sub-backup');
      const outsideDir = path.join(tempDir, 'outside-dir');
      await fsp.mkdir(subDir, { recursive: true });
      await fsp.mkdir(outsideDir, { recursive: true });
      const docPath = path.join(subDir, 'note.md');
      const outsideFile = path.join(outsideDir, 'note.md');
      await fsp.writeFile(docPath, 'IN_KB', 'utf-8');

      const lockPath = await documentMutationLockPath(docPath);
      const lockTarget = lockPath.slice(0, -'.lock'.length);
      await fsp.mkdir(path.dirname(lockTarget), { recursive: true });
      const { manager } = createManager(tempDir);
      const { context } = createContext(tempDir, manager);
      const releaseModelLock = await holdLock(manager.modelDir);
      const releaseDocLock = await properLockfile.lock(lockTarget, {
        stale: 30_000,
        realpath: false,
        lockfilePath: lockPath,
      });
      try {
        const pending = handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'sub/note.md', content: 'PWNED_OUTSIDE\n' },
          context,
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        await fsp.rename(subDir, backupDir);
        await fsp.symlink(outsideDir, subDir, 'dir');
        await releaseDocLock();

        const result = await pending;
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result).error.code).toBe('PERMISSION_DENIED');
        await expect(exists(outsideFile)).resolves.toBe(false);
        await expect(fsp.readFile(path.join(backupDir, 'note.md'), 'utf-8')).resolves.toBe('IN_KB');
      } finally {
        await releaseDocLock().catch(() => {});
        await releaseModelLock();
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);

    itSymlink('preserves pre-existing empty symlink-target directory on create rollback (#1588)', async () => {
      const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kb-mcp-mutations-rollback-linkdir-'));
      const kbDir = path.join(tempDir, 'alpha');
      const realDir = path.join(kbDir, 'realdir');
      const linkDir = path.join(kbDir, 'linkdir');
      await fsp.mkdir(realDir, { recursive: true });
      await fsp.symlink(realDir, linkDir, 'dir');

      const { manager, updateIndex } = createManager(tempDir);
      updateIndex.mockRejectedValueOnce(new Error('index boom'));
      const { context } = createContext(tempDir, manager);
      try {
        const result = await handleAddDocument(
          { knowledge_base_name: 'alpha', path: 'linkdir/note.md', content: 'TEMP' },
          context,
        );
        expect(result.isError).toBe(true);
        expect(parseTextPayload(result).error.rollback.succeeded).toBe(true);
        await expect(exists(path.join(realDir, 'note.md'))).resolves.toBe(false);
        await expect(exists(realDir)).resolves.toBe(true);
        expect((await fsp.lstat(linkDir)).isSymbolicLink()).toBe(true);
      } finally {
        await fsp.rm(tempDir, { recursive: true, force: true });
      }
    }, 15000);
  });
});
