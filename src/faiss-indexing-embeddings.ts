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
export const SQ8_TRAINING_SAMPLE_SIZE = 10_000;

/**
 * Picks an evenly strided, deterministic sample of at most `maxSamples` items
 * spanning the whole list. SQ8 learns per-dimension min/max from its training
 * vectors, so a sample drawn from the entire corpus (rather than only the
 * first insert batch, which is often one KB or one file type) keeps later
 * batches from being clipped to the first batch's value range.
 */
export function selectTrainingSample<T>(items: readonly T[], maxSamples: number): T[] {
  if (items.length <= maxSamples) return [...items];
  const sample: T[] = [];
  for (let i = 0; i < maxSamples; i += 1) {
    sample.push(items[Math.floor((i * items.length) / maxSamples)]);
  }
  return sample;
}
