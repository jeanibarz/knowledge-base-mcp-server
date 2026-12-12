// src/e2e/mcp-binary.e2e.test.ts
//
// Issue #222 — v0 of the spawn-the-binary MCP-client end-to-end harness.
//
// These tests boot the real `build/index.js` over stdio (the same way
// every production MCP client launches it) and drive the server through
// `@modelcontextprotocol/sdk`'s `Client` + `StdioClientTransport`. They
// are the FIRST tests in the repo that exercise the binary itself; all
// 30+ in-process Jest tests stop short of `process.spawn`.
//
// The original v0 suite covered only handlers that do not need an embedder
// (`tools/list`, `list_knowledge_bases`, `list_models`). Retrieval parity now
// uses the deterministic fake provider and a temp active model registration so
// `retrieve_knowledge` can run through the real binary without network.
//
// The suite is gated behind `KB_RUN_E2E=1` (also enforced by
// `jest.config.js` testPathIgnorePatterns) so the default `npm test`
// inner-loop stays fast and stays buildless. Anyone running this suite
// must first `npm run build`; the harness asserts the binary exists and
// fails loudly otherwise.

import { spawnSync } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
  startMcpBinaryHarness,
  parseToolJsonText,
  type E2eHarness,
} from './test-fixtures.js';
import { withWriteLock } from '../write-lock.js';

const RUN_E2E = process.env.KB_RUN_E2E === '1';
const REPO_ROOT = path.resolve(process.cwd());
const CLI_BINARY = path.join(REPO_ROOT, 'build', 'cli.js');
const FAKE_PARITY_MODEL_ID = 'fake__parity-32d';
const FAKE_PARITY_MODEL_NAME = 'parity-32d';

interface RetrievalIdentity {
  chunkId: string;
  source: string;
  relativePath: string;
  knowledgeBase: string;
  chunkIndex: number;
}

interface CliSearchPayload {
  results: Array<{
    chunk_id?: unknown;
    metadata?: {
      source?: unknown;
      relativePath?: unknown;
      knowledgeBase?: unknown;
      chunkIndex?: unknown;
    };
  }>;
}

function parseCliSearchPayload(stdout: string): CliSearchPayload {
  const payload = JSON.parse(stdout) as { results?: unknown };
  if (!Array.isArray(payload.results)) {
    throw new Error(`Expected CLI search JSON with results[], got: ${stdout}`);
  }
  return payload as CliSearchPayload;
}

function identityFromCliResult(result: CliSearchPayload['results'][number]): RetrievalIdentity {
  const chunkId = result.chunk_id;
  const metadata = result.metadata;
  if (
    typeof chunkId !== 'string' ||
    !metadata ||
    typeof metadata.source !== 'string' ||
    typeof metadata.relativePath !== 'string' ||
    typeof metadata.knowledgeBase !== 'string' ||
    typeof metadata.chunkIndex !== 'number'
  ) {
    throw new Error(`CLI result is missing stable identity fields: ${JSON.stringify(result)}`);
  }
  return {
    chunkId,
    source: metadata.source,
    relativePath: metadata.relativePath,
    knowledgeBase: metadata.knowledgeBase,
    chunkIndex: metadata.chunkIndex,
  };
}

function extractMcpMarkdownText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const first = content?.[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error(`Expected first content block to be text, got: ${JSON.stringify(result)}`);
  }
  return first.text;
}

function parseMcpRetrievalIdentities(markdown: string): RetrievalIdentity[] {
  const sourceBlocks = [...markdown.matchAll(/\*\*Source:\*\* \[([^\]]+)\]\([^)]+\)[\s\S]*?```json\n([\s\S]*?)\n```/g)];
  return sourceBlocks.map((match) => {
    const chunkId = match[1];
    const metadata = JSON.parse(match[2]) as {
      source?: unknown;
      relativePath?: unknown;
      knowledgeBase?: unknown;
      chunkIndex?: unknown;
    };
    if (
      typeof metadata.source !== 'string' ||
      typeof metadata.relativePath !== 'string' ||
      typeof metadata.knowledgeBase !== 'string' ||
      typeof metadata.chunkIndex !== 'number'
    ) {
      throw new Error(`MCP metadata block is missing stable identity fields: ${match[2]}`);
    }
    return {
      chunkId,
      source: metadata.source,
      relativePath: metadata.relativePath,
      knowledgeBase: metadata.knowledgeBase,
      chunkIndex: metadata.chunkIndex,
    };
  });
}

function runKbCliSearch(
  harness: E2eHarness,
  args: string[],
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [CLI_BINARY, 'search', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? '',
      KNOWLEDGE_BASES_ROOT_DIR: harness.knowledgeBasesRootDir,
      FAISS_INDEX_PATH: harness.faissIndexPath,
      REINDEX_TRIGGER_POLL_MS: '0',
      EMBEDDING_PROVIDER: 'fake',
      KB_FAKE_DIM: '32',
    },
  });
}

(RUN_E2E ? describe : describe.skip)('mcp-binary E2E (spawn build/index.js over stdio)', () => {
  jest.setTimeout(30_000);

  let harness: E2eHarness | undefined;

  afterEach(async () => {
    if (harness) {
      await harness.shutdown();
      harness = undefined;
    }
  });

  it('initializes and returns the expected tool catalog via tools/list', async () => {
    harness = await startMcpBinaryHarness({
      extraEnv: { EMBEDDING_PROVIDER: 'fake' },
    });

    const result = await harness.client.listTools();
    const toolNames = result.tools.map((tool) => tool.name).sort();

    // The set of MCP tools is the production wire-shape contract — every
    // production client (Claude Desktop, Codex CLI, Cursor, Continue,
    // Cline) ingests this list and offers each tool to the agent. A
    // silent rename or removal would be a breaking change for every
    // downstream user. Pin the set explicitly so a regression here
    // forces an intentional update of the assertion.
    expect(toolNames).toEqual([
      'add_document',
      'ask_knowledge',
      'delete_document',
      'diff_index',
      'export_citations',
      'find_related',
      'kb_stats',
      'list_facets',
      'list_knowledge_bases',
      'list_models',
      'recommend_knowledge_base',
      'reindex_knowledge_base',
      'reindex_status',
      'retrieve_knowledge',
    ]);

    // Sanity-check that descriptions survived JSON-RPC serialisation —
    // the server-side `mcp.tool(name, description, …)` API is one of the
    // surfaces a hand-rolled wire-shape regression (e.g. swapping
    // arguments) would silently break.
    for (const tool of result.tools) {
      expect(typeof tool.description).toBe('string');
      expect(tool.description!.length).toBeGreaterThan(0);
    }
  });

  it('list_knowledge_bases returns the names of seeded KBs and filters dot-prefixed entries', async () => {
    harness = await startMcpBinaryHarness({
      knowledgeBases: {
        alpha: { files: { 'note.md': '# alpha\n\nfirst KB' } },
        beta: { files: { 'doc.md': '# beta\n\nsecond KB' } },
      },
    });

    // Hidden entries (`.`-prefixed) must be filtered — the server uses
    // them for FAISS sidecars (`.faiss`) and the reindex trigger
    // (`.reindex-trigger`). Drop one in to assert the filter survives
    // serialisation through the wire path, not just the unit test for
    // `listKnowledgeBases()`.
    const fsp = await import('fs/promises');
    const path = await import('path');
    await fsp.mkdir(path.join(harness.knowledgeBasesRootDir, '.hidden-kb'), {
      recursive: true,
    });

    const result = await harness.client.callTool({
      name: 'list_knowledge_bases',
      arguments: {},
    });

    expect(result.isError).toBeFalsy();
    const payload = parseToolJsonText(result as Parameters<typeof parseToolJsonText>[0]);
    expect(Array.isArray(payload)).toBe(true);
    expect([...(payload as string[])].sort()).toEqual(['alpha', 'beta']);
  });

  it('list_models returns an empty array for a fresh KB tree with no registered models', async () => {
    // Pin the fake provider AND a syntactically valid but unregistered
    // KB_ACTIVE_MODEL. Without this the spawned server's startup warm-up
    // calls resolveActiveModel({registerFirstModel:true}) and registers
    // the env-derived default model — racing this assertion and producing
    // a non-empty list on CI (#1262). Setting KB_ACTIVE_MODEL skips the
    // first-run registration branch; the unregistered id then fails
    // resolution in warm-up (warned, swallowed) and in handleListModels
    // (caught → activeId=null), so [] is deterministic under any provider.
    harness = await startMcpBinaryHarness({
      extraEnv: {
        EMBEDDING_PROVIDER: 'fake',
        KB_ACTIVE_MODEL: 'fake__e2e-unregistered',
      },
    });

    const result = await harness.client.callTool({
      name: 'list_models',
      arguments: {},
    });

    expect(result.isError).toBeFalsy();
    const payload = parseToolJsonText(result as Parameters<typeof parseToolJsonText>[0]);
    expect(payload).toEqual([]);
  });

  it('indexes and retrieves real PDF text over stdio when PDF ingest is enabled', async () => {
    harness = await startMcpBinaryHarness({
      activeModel: {
        modelId: FAKE_PARITY_MODEL_ID,
        modelName: FAKE_PARITY_MODEL_NAME,
      },
      extraEnv: {
        EMBEDDING_PROVIDER: 'fake',
        KB_FAKE_DIM: '32',
        KB_INGEST_ENABLED: 'true',
        INGEST_EXTRA_EXTENSIONS: '.pdf',
      },
      knowledgeBases: { pdf: { files: {} } },
    });
    await fsp.copyFile(
      path.join(REPO_ROOT, 'src', '__fixtures__', 'sample.pdf'),
      path.join(harness.knowledgeBasesRootDir, 'pdf', 'sample.pdf'),
    );

    const reindex = await harness.client.callTool({
      name: 'reindex_knowledge_base',
      arguments: { knowledge_base_name: 'pdf' },
    });
    expect(reindex.isError).toBeFalsy();

    const result = await harness.client.callTool({
      name: 'retrieve_knowledge',
      arguments: {
        query: 'Hello loader test from issue 46',
        knowledge_base_name: 'pdf',
        gate: 'off',
      },
    });
    expect(result.isError).toBeFalsy();
    const markdown = extractMcpMarkdownText(result);
    expect(markdown).toContain('Hello loader test from issue 46');
    expect(markdown).toContain('sample.pdf');
  });

  it('keeps binary CLI search and MCP retrieve_knowledge dense results aligned on stable chunk identities', async () => {
    harness = await startMcpBinaryHarness({
      activeModel: {
        modelId: FAKE_PARITY_MODEL_ID,
        modelName: FAKE_PARITY_MODEL_NAME,
      },
      extraEnv: {
        EMBEDDING_PROVIDER: 'fake',
        KB_FAKE_DIM: '32',
      },
      knowledgeBases: {
        parity: {
          files: {
            'alpha.md': '# Alpha\n\nalpha retrieval parity apple banana anchor\n',
            'beta.md': '# Beta\n\nbeta retrieval parity orange grape anchor\n',
          },
        },
      },
    });

    const cli = runKbCliSearch(harness, [
      'alpha retrieval parity apple',
      '--refresh',
      '--kb=parity',
      '--format=json',
      '--no-freshness',
      '--no-gate',
    ]);
    expect(cli.status).toBe(0);
    const cliPayload = parseCliSearchPayload(String(cli.stdout));
    const cliIdentities = cliPayload.results.map(identityFromCliResult);
    expect(cliIdentities.length).toBeGreaterThan(0);

    const mcpResult = await harness.client.callTool({
      name: 'retrieve_knowledge',
      arguments: {
        query: 'alpha retrieval parity apple',
        knowledge_base_name: 'parity',
        search_mode: 'dense',
        gate: 'off',
      },
    });
    expect(mcpResult.isError).toBeFalsy();
    const mcpIdentities = parseMcpRetrievalIdentities(extractMcpMarkdownText(mcpResult));

    expect(mcpIdentities).toEqual(cliIdentities);
  });

  // Issue #1401 — a deleted document must stop surfacing in retrieval at once
  // (query-time guard) and be purged from the index by the next refresh.
  it('stops returning a document after delete_document and purges its vectors on refresh', async () => {
    harness = await startMcpBinaryHarness({
      activeModel: {
        modelId: FAKE_PARITY_MODEL_ID,
        modelName: FAKE_PARITY_MODEL_NAME,
      },
      extraEnv: {
        EMBEDDING_PROVIDER: 'fake',
        KB_FAKE_DIM: '32',
      },
      knowledgeBases: {
        purge: {
          files: {
            'keep.md': '# Keep\n\nkeep document about sourdough starter hydration\n',
            'drop.md': '# Drop\n\ndrop document about retired launch codes\n',
          },
        },
      },
    });
    const search = (): string[] => {
      const run = runKbCliSearch(harness as E2eHarness, [
        'drop document about retired launch codes',
        '--refresh',
        '--kb=purge',
        '--format=json',
        '--no-freshness',
        '--no-gate',
      ]);
      expect(run.status).toBe(0);
      return parseCliSearchPayload(String(run.stdout)).results.map((result) =>
        path.basename(String(result.metadata?.source)),
      );
    };
    expect(search()).toEqual(expect.arrayContaining(['keep.md', 'drop.md']));

    const mcpRetrieve = async (): Promise<string> => extractMcpMarkdownText(
      await (harness as E2eHarness).client.callTool({
        name: 'retrieve_knowledge',
        arguments: {
          query: 'drop document about retired launch codes',
          knowledge_base_name: 'purge',
          search_mode: 'dense',
          gate: 'off',
        },
      }),
    );
    expect(await mcpRetrieve()).toContain('drop.md');

    const deleted = await harness.client.callTool({
      name: 'delete_document',
      arguments: { knowledge_base_name: 'purge', path: 'drop.md' },
    });
    expect(deleted.isError).toBeFalsy();

    // Hidden immediately, before any refresh purged the vector...
    const afterDelete = await mcpRetrieve();
    expect(afterDelete).toContain('keep.md');
    expect(afterDelete).not.toContain('drop.md');
    // ...and still hidden, now for good, once a refresh has purged it.
    expect(search()).toEqual(['keep.md']);
    const sidecars = await fsp.readdir(path.join(harness.knowledgeBasesRootDir, 'purge', '.index'));
    expect(sidecars.filter((name) => name.startsWith('drop.md'))).toEqual([]);
  });

  // Issue #1178 — a truly empty index directory (no models/, no active.txt)
  // must not block the first search: the server registers the env-derived
  // model on startup and the first dense retrieve succeeds.
  it('serves a dense retrieve_knowledge from an empty index directory (first run, fake provider)', async () => {
    harness = await startMcpBinaryHarness({
      knowledgeBases: {
        notes: { files: { 'deploy.md': '# Deploy\n\nHow to perform a rollback of a bad release.' } },
      },
      extraEnv: { EMBEDDING_PROVIDER: 'fake' },
    });

    const result = await harness.client.callTool({
      name: 'retrieve_knowledge',
      arguments: { query: 'rollback', knowledge_base_name: 'notes', gate: 'off' },
    });
    expect(result.isError).toBeFalsy();
    expect(extractMcpMarkdownText(result)).toContain('rollback');
    expect(await fsp.readdir(path.join(harness.faissIndexPath, 'models'))).toHaveLength(1);
    expect((await fsp.readFile(path.join(harness.faissIndexPath, 'active.txt'), 'utf-8')).trim())
      .toMatch(/^fake__/);
  });

  // RFC 022 M1/M2 — a writer holds the per-model lock (as a reindex would):
  // add_document is accepted with indexed:false, and once the lock frees the
  // server's background follow-up refresh makes the document retrievable.
  it('add_document under a held write lock is accepted, then indexed by the background refresh; delete honors wait', async () => {
    harness = await startMcpBinaryHarness({
      activeModel: { modelId: FAKE_PARITY_MODEL_ID, modelName: FAKE_PARITY_MODEL_NAME },
      extraEnv: {
        EMBEDDING_PROVIDER: 'fake',
        KB_FAKE_DIM: '32',
        // Reads never refresh, so only the mutation's follow-up can index the new file.
        KB_RETRIEVE_REFRESH_MODE: 'off',
      },
      knowledgeBases: { rfc022: { files: { 'seed.md': '# Seed\n\nseed document about gardening tomatoes\n' } } },
    });
    const callJson = async (name: string, args: Record<string, unknown>) => {
      const result = await harness!.client.callTool({ name, arguments: args });
      return { result, text: (result.content as Array<{ text: string }>)[0].text };
    };
    const retrieve = async (query: string): Promise<string> => {
      const result = await harness!.client.callTool({
        name: 'retrieve_knowledge',
        arguments: { query, knowledge_base_name: 'rfc022', gate: 'off', search_mode: 'dense' },
      });
      expect(result.isError).toBeFalsy();
      return extractMcpMarkdownText(result);
    };

    expect((await harness.client.callTool({ name: 'reindex_knowledge_base', arguments: {} })).isError).toBeFalsy();
    expect(await retrieve('gardening tomatoes')).toContain('seed.md');

    // Uncontended add keeps the synchronous contract.
    const sync = await callJson('add_document', {
      knowledge_base_name: 'rfc022', path: 'sync.md', content: '# Sync\n\nsynchronous zebra crossing note\n',
    });
    expect(JSON.parse(sync.text)).toMatchObject({ indexed: true });
    expect(await retrieve('synchronous zebra crossing')).toContain('sync.md');

    const modelDir = path.join(harness.faissIndexPath, 'models', FAKE_PARITY_MODEL_ID);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let acquired!: () => void;
    const gotLock = new Promise<void>((resolve) => { acquired = resolve; });
    const holder = withWriteLock(modelDir, async () => { acquired(); await held; });
    await gotLock;
    let released = false;
    try {
      const added = await callJson('add_document', {
        knowledge_base_name: 'rfc022', path: 'pending.md', content: '# Pending\n\nasync quokka habitat note\n',
      });
      expect(added.result.isError).toBeFalsy();
      const addedPayload = JSON.parse(added.text);
      expect(addedPayload.indexed).toBe(false);
      expect(addedPayload.index_status).toMatchObject({ refresh_mode: 'background' });
      expect(['refreshing', 'queued']).toContain(addedPayload.index_status.state);
      await expect(fsp.readFile(path.join(harness.knowledgeBasesRootDir, 'rfc022', 'pending.md'), 'utf-8'))
        .resolves.toContain('quokka');
      // Not retrievable while the lock holder blocks the embed.
      expect(await retrieve('async quokka habitat')).not.toContain('pending.md');

      // delete without wait goes through under contention ...
      const del = await callJson('delete_document', { knowledge_base_name: 'rfc022', path: 'sync.md' });
      expect(JSON.parse(del.text)).toMatchObject({ deleted: true, indexed: false });
      await expect(fsp.stat(path.join(harness.knowledgeBasesRootDir, 'rfc022', 'sync.md')))
        .rejects.toMatchObject({ code: 'ENOENT' });
      // ... while wait: true keeps REFRESH_LOCK_BUSY and the file.
      const waited = await callJson('delete_document', { knowledge_base_name: 'rfc022', path: 'seed.md', wait: true });
      expect(waited.result.isError).toBe(true);
      expect(JSON.parse(waited.text).error.code).toBe('REFRESH_LOCK_BUSY');
      await expect(fsp.stat(path.join(harness.knowledgeBasesRootDir, 'rfc022', 'seed.md'))).resolves.toBeDefined();

      release();
      released = true;
      await holder;

      let found = '';
      for (let attempt = 0; attempt < 40 && !found.includes('pending.md'); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        found = await retrieve('async quokka habitat');
      }
      expect(found).toContain('pending.md');
    } finally {
      if (!released) {
        release();
        await holder;
      }
    }
    // No lock left behind: the next synchronous write is indexed inline again.
    const after = await callJson('add_document', {
      knowledge_base_name: 'rfc022', path: 'after.md', content: '# After\n\nlater platypus burrow note\n',
    });
    expect(JSON.parse(after.text)).toMatchObject({ indexed: true });
  }, 90_000);
});
