import type { EmbeddingsInterface } from '@langchain/core/embeddings';
import { normalizeChunkTextForEmbedding } from './file-ingest.js';

// Per-indexing-operation embedding de-duplication. See `addDocumentsToIndex`.

export class IndexingEmbeddingDeduper implements EmbeddingsInterface {
  private readonly vectorsByNormalizedText = new Map<string, number[]>();

  constructor(private readonly delegate: EmbeddingsInterface) {}

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const normalizedTexts = texts.map(normalizeChunkTextForEmbedding);
    const missingTexts: string[] = [];
    const missingSet = new Set<string>();

    for (const normalizedText of normalizedTexts) {
      if (
        !this.vectorsByNormalizedText.has(normalizedText) &&
        !missingSet.has(normalizedText)
      ) {
        missingSet.add(normalizedText);
        missingTexts.push(normalizedText);
      }
    }

    if (missingTexts.length > 0) {
      const vectors = await this.delegate.embedDocuments(missingTexts);
      if (vectors.length !== missingTexts.length) {
        throw new Error(
          `Embedding provider returned ${vectors.length} vector(s) for ${missingTexts.length} document(s)`,
        );
      }
      for (let i = 0; i < missingTexts.length; i += 1) {
        this.vectorsByNormalizedText.set(missingTexts[i], vectors[i]);
      }
    }

    return normalizedTexts.map((normalizedText) => {
      const vector = this.vectorsByNormalizedText.get(normalizedText);
      if (vector === undefined) {
        throw new Error('Missing cached vector for normalized chunk text');
      }
      return vector;
    });
  }

  async embedQuery(text: string): Promise<number[]> {
    return this.delegate.embedQuery(text);
  }
}

/** Upper bound on documents used to train a new SQ8 quantizer. */
export const SQ8_TRAINING_SAMPLE_SIZE = 4096;

/**
 * Builds the flat, row-major training matrix for a new SQ8 quantizer from an
 * evenly strided, deterministic sample of at most `maxSamples` rows spanning
 * the whole list. SQ8 learns per-dimension min/max from its training vectors,
 * so a sample drawn from the entire corpus (rather than only the first insert
 * batch, which is often one KB or one file type) keeps later batches from
 * being clipped to the first batch's value range. faiss-node's `train` accepts
 * only a plain Array (a Float32Array throws), so the matrix is filled directly
 * into one number[] with no intermediate per-row copies; the 4096-row cap
 * bounds it (about 50 MB at 1536 dimensions).
 */
export function buildTrainingVectors(
  rows: readonly (readonly number[])[],
  maxSamples: number,
): number[] {
  const dimension = rows[0]?.length ?? 0;
  const count = Math.min(rows.length, maxSamples);
  const out: number[] = new Array<number>(count * dimension);
  for (let i = 0; i < count; i += 1) {
    const row = rows[Math.floor((i * rows.length) / count)];
    for (let d = 0; d < dimension; d += 1) out[i * dimension + d] = row[d];
  }
  return out;
}
