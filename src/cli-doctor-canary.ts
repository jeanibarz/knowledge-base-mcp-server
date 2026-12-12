// Embedding canary drift probe.
// Split out of cli-doctor.ts (issue #1356); behaviour is unchanged.

import * as path from 'path';
import { createEmbeddingsClient } from './embedding-provider.js';
import { EmbeddingProvider } from './model-id.js';
import { EMBEDDING_CANARY_COSINE_WARN_THRESHOLD, EMBEDDING_CANARY_ID, createEmbeddingCanaryFingerprint, cosineSimilarity, readIndexIntegrityManifest } from './faiss-store-layout.js';
import { DoctorEmbeddingCanaryReport } from './cli-doctor-types.js';

export async function readEmbeddingCanaryHealth(
  activeModelId: string | null,
  provider: string | null,
  modelName: string | null,
  binaryPath: string | null,
): Promise<DoctorEmbeddingCanaryReport> {
  const base = (): Omit<DoctorEmbeddingCanaryReport, 'status' | 'detail'> => ({
    canary_id: null,
    recorded_at: null,
    dimensions: null,
    similarity: null,
    threshold: EMBEDDING_CANARY_COSINE_WARN_THRESHOLD,
    next_action: null,
  });

  if (activeModelId === null || binaryPath === null) {
    return {
      ...base(),
      status: 'skipped',
      detail: 'embedding canary skipped because the active model index is not built',
    };
  }

  let manifest: Awaited<ReturnType<typeof readIndexIntegrityManifest>>;
  try {
    manifest = await readIndexIntegrityManifest(path.dirname(binaryPath));
  } catch (err) {
    return {
      ...base(),
      status: 'error',
      detail: `could not read embedding canary manifest: ${(err as Error).message}`,
      next_action: 'Run kb verify --integrity, then rebuild the affected index if the manifest is corrupt.',
    };
  }
  const canary = manifest?.embedding_canary;
  if (canary === undefined) {
    return {
      ...base(),
      status: 'not_recorded',
      detail: 'embedding canary not recorded for this index; rebuild the index to capture a canary fingerprint',
      next_action: 'Run a forced reindex with this version before relying on drift detection for this model.',
    };
  }

  if (
    canary.canary_id !== EMBEDDING_CANARY_ID ||
    !Array.isArray(canary.vector) ||
    canary.vector.length === 0 ||
    canary.dimensions !== canary.vector.length
  ) {
    return {
      ...base(),
      status: 'warn',
      canary_id: typeof canary.canary_id === 'string' ? canary.canary_id : null,
      recorded_at: typeof canary.captured_at === 'string' ? canary.captured_at : null,
      dimensions: typeof canary.dimensions === 'number' ? canary.dimensions : null,
      detail: 'embedding canary metadata is invalid or was written with an unsupported canary id',
      next_action: 'Rebuild the index with the current CLI; see docs/operations/switching-embedding-models.md for model-switch validation steps.',
    };
  }

  if (provider === null || modelName === null || !isEmbeddingsProvider(provider)) {
    return {
      ...base(),
      status: 'error',
      canary_id: canary.canary_id,
      recorded_at: canary.captured_at,
      dimensions: canary.dimensions,
      detail: 'embedding canary could not run because the active embedding provider is unresolved',
      next_action: 'Fix the active model metadata, then rerun kb doctor.',
    };
  }

  try {
    const embeddings = await createEmbeddingsClient({ provider, modelName });
    const current = await createEmbeddingCanaryFingerprint(embeddings);
    const similarity = cosineSimilarity(canary.vector, current.vector);
    if (similarity === null) {
      return {
        ...base(),
        status: 'warn',
        canary_id: canary.canary_id,
        recorded_at: canary.captured_at,
        dimensions: canary.dimensions,
        detail: `embedding canary dimensions are incompatible: recorded=${canary.vector.length}, current=${current.vector.length}`,
        next_action: 'Review docs/operations/switching-embedding-models.md, then rebuild or switch back to a matching embedding model.',
      };
    }
    const common = {
      canary_id: canary.canary_id,
      recorded_at: canary.captured_at,
      dimensions: canary.dimensions,
      similarity,
      threshold: EMBEDDING_CANARY_COSINE_WARN_THRESHOLD,
    };
    if (similarity < EMBEDDING_CANARY_COSINE_WARN_THRESHOLD) {
      return {
        ...common,
        status: 'warn',
        detail: `embedding canary drift detected: cosine=${formatSimilarity(similarity)} below threshold=${EMBEDDING_CANARY_COSINE_WARN_THRESHOLD}`,
        next_action: 'Review docs/operations/switching-embedding-models.md, then rebuild the index for the intended model or restore the original embedding backend.',
      };
    }
    return {
      ...common,
      status: 'ok',
      detail: `embedding canary matches persisted fingerprint: cosine=${formatSimilarity(similarity)}`,
      next_action: null,
    };
  } catch (err) {
    return {
      ...base(),
      status: 'error',
      canary_id: canary.canary_id,
      recorded_at: canary.captured_at,
      dimensions: canary.dimensions,
      detail: `embedding canary re-embed failed: ${(err as Error).message}`,
      next_action: 'Fix embedding provider credentials/connectivity, then rerun kb doctor.',
    };
  }
}

function isEmbeddingsProvider(value: string): value is EmbeddingProvider | 'fake' {
  return value === 'huggingface' ||
    value === 'ollama' ||
    value === 'openai' ||
    value === 'fake';
}

export function formatSimilarity(value: number): string {
  return value.toFixed(6);
}
