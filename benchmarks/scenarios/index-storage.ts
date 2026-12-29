import * as fsp from 'fs/promises';
import * as path from 'path';
import type { IndexStorageScenarioResult, ScenarioContext } from '../types.js';
import { prepareCorpus } from './external-corpus.js';

interface IndexStorageScenarioOptions {
  files?: number;
  targetChunksPerFile?: number;
  chunkSize?: number;
}

interface ManagerLike {
  initialize(): Promise<void>;
  updateIndex(knowledgeBaseName?: string): Promise<void>;
  readonly modelDir: string;
  readonly modelId: string;
}

/**
 * RFC 013 §4.13.3 / RFC 014 — on-disk storage scenario. After cold-index,
 * resolves the active versioned index binary via model-storage-layout.ts
 * (e.g. `${PATH}/models/<id>/index.vN/faiss.index`, with hnsw/legacy fallback),
 * sums it with the sibling `docstore.json`, and computes bytes/vector.
 */
export async function runIndexStorageScenario(
  context: ScenarioContext,
  options: IndexStorageScenarioOptions = {},
): Promise<IndexStorageScenarioResult> {
  const files = options.files ?? 100;
  const targetChunksPerFile = options.targetChunksPerFile ?? 5;

  const prepared = await prepareCorpus(
    context,
    { files, targetChunksPerFile, chunkSize: options.chunkSize },
    { files, seedOffset: 6, targetChunksPerFile },
  );
  const fixture = prepared.fixture;

  const stamp = Date.now();
  const { FaissIndexManager } = await import(
    new URL(`file://${path.join(context.buildRoot, 'FaissIndexManager.js')}?scenario=index-storage-${stamp}`).href,
  ) as {
    FaissIndexManager: new () => ManagerLike;
  };
  const { resolveFaissIndexBinaryPath } = await import(
    new URL(`file://${path.join(context.buildRoot, 'model-storage-layout.js')}?scenario=index-storage-${stamp}`).href,
  ) as {
    resolveFaissIndexBinaryPath(modelId: string): Promise<string | null>;
  };

  const manager = new FaissIndexManager();
  await manager.initialize();
  await manager.updateIndex(prepared.knowledgeBaseName);

  const activeIndexPath = await resolveFaissIndexBinaryPath(manager.modelId);
  return statIndexStorage(activeIndexPath, fixture.chunkCount);
}

/**
 * Stat the active dense index binary and its sibling `docstore.json`.
 * Exported for unit tests.
 */
export async function statIndexStorage(
  activeIndexPath: string | null,
  vectors: number,
): Promise<IndexStorageScenarioResult> {
  const vectorBytes = activeIndexPath ? await safeStatSize(activeIndexPath) : 0;
  const docstoreBytes = activeIndexPath
    ? await safeStatSize(path.join(path.dirname(activeIndexPath), 'docstore.json'))
    : 0;
  const totalBytes = vectorBytes + docstoreBytes;
  const bytesPerVector = vectors > 0
    ? Number((totalBytes / vectors).toFixed(2))
    : 0;

  return {
    vector_binary_bytes: vectorBytes,
    docstore_bytes: docstoreBytes,
    total_bytes: totalBytes,
    bytes_per_vector: bytesPerVector,
    vectors,
  };
}

async function safeStatSize(filePath: string): Promise<number> {
  try {
    const stat = await fsp.stat(filePath);
    return stat.size;
  } catch {
    return 0;
  }
}
