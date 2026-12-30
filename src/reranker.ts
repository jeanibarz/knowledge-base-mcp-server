import { createHash } from 'crypto';
import type { Document } from '@langchain/core/documents';
import { emitCanonicalLog, type CanonicalProcess, type CanonicalSearchMode } from './canonical-log.js';
import {
  DEFAULT_RERANK_BATCH_SIZE,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_TOP_N,
  isRerankSkippedForDomain,
  KB_RERANK_CACHE_ENABLED,
  MAX_RERANK_BATCH_SIZE,
  normalizeRerankDomain,
  parseRerankBatchSize,
  parseRerankFlag,
  parseRerankTopN,
  parseSkipRerankDomains,
  resolveRerankerConfig,
  RerankerConfigError,
  type RerankOverride,
  type RerankerConfig,
} from './config/reranker.js';
import { LruMap } from './disk-cache-utils.js';
import { updateHashWithLengthPrefixedFields } from './query-cache.js';
import { DiskTieredRerankScoreCache, normalizeRerankQuery } from './rerank-cache-disk.js';
import { logger } from './logger.js';
import { rerankMetrics } from './metrics-recording.js';
import type { RerankScoreCache } from './rerank-types.js';

export {
  DEFAULT_RERANK_BATCH_SIZE,
  DEFAULT_RERANK_MODEL,
  DEFAULT_RERANK_TOP_N,
  isRerankSkippedForDomain,
  MAX_RERANK_BATCH_SIZE,
  normalizeRerankDomain,
  parseRerankBatchSize,
  parseRerankFlag,
  parseRerankTopN,
  parseSkipRerankDomains,
  resolveRerankerConfig,
  RerankerConfigError,
  type RerankOverride,
  type RerankerConfig,
};

export interface Reranker {
  id: string;
  /** Optional cache-key discriminator (e.g., quantization/dtype variant); defaults to `id`. */
  cacheKeyId?: string;
  rerank(query: string, candidates: string[]): Promise<number[]>;
}

/**
 * Derive the rerank score-cache model discriminator, incorporating the active
 * execution/quantization settings (`KB_RERANK_DEVICE`, `KB_RERANK_DTYPE`) so
 * switching between quantized CPU and full-precision GPU does not collide on
 * cached cross-encoder scores.
 */
export function rerankCacheModelId(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const device = env.KB_RERANK_DEVICE?.trim() ?? '';
  const dtype = env.KB_RERANK_DTYPE?.trim() ?? '';
  const variant = device
    ? `${device}:${dtype || 'default'}`
    : 'quantized';
  return `${model}@${variant}`;
}

export interface RerankableDocument extends Document {
  score?: number;
  rerankScore?: number;
}

export type { RerankScoreCache } from './rerank-types.js';

export interface RerankFusedResultsInput<T extends RerankableDocument> {
  query: string;
  fused: readonly T[];
  k: number;
  topN: number;
  reranker: Reranker;
  cache?: RerankScoreCache;
}

export interface RerankFusedResultsOutput<T extends RerankableDocument> {
  results: T[];
  degraded: boolean;
  degradeReason: string | null;
  model: string;
  candidatesIn: number;
  cacheHits: number;
  tookMs: number;
}

export interface ApplyRerankerInput<T extends RerankableDocument> {
  query: string;
  results: readonly T[];
  k: number;
  override?: RerankOverride;
  config?: RerankerConfig;
  process?: CanonicalProcess;
  searchMode?: CanonicalSearchMode;
  kbScope?: string | null;
}

export class InMemoryRerankScoreCache implements RerankScoreCache {
  private readonly values: LruMap<string, number>;

  constructor(options: { maxEntries: number } = { maxEntries: 512 }) {
    this.values = new LruMap<string, number>(options.maxEntries);
  }

  get(modelId: string, query: string, candidateText: string): number | null {
    const key = rerankCacheKey(modelId, query, candidateText);
    const value = this.values.get(key);
    return value === undefined || !Number.isFinite(value) ? null : value;
  }

  set(modelId: string, query: string, candidateText: string, score: number): void {
    if (!Number.isFinite(score)) return;
    const key = rerankCacheKey(modelId, query, candidateText);
    this.values.set(key, score);
  }
}

// #646: when KB_RERANK_CACHE is enabled, the global cache gains a persistent
// disk tier (L1 memory + disk) so cross-encoder scores survive process exit and
// warm cold `kb` CLI invocations. Otherwise it stays the in-process LRU, which
// leaves no on-disk artifacts. Both implement the synchronous RerankScoreCache
// interface, so rerankFusedResults is unaffected by the choice.
export const globalRerankScoreCache: RerankScoreCache = KB_RERANK_CACHE_ENABLED
  ? new DiskTieredRerankScoreCache()
  : new InMemoryRerankScoreCache();

const providerCache = new Map<string, Promise<Reranker>>();
const warnedDegradeReasons = new Set<string>();

type RerankerFactory = (config: RerankerConfig) => Promise<Reranker>;

let rerankerFactory: RerankerFactory = async (config) => TransformersJsReranker.create(config.model);

export function setRerankerFactoryForTests(factory: RerankerFactory | null): () => void {
  const previous = rerankerFactory;
  rerankerFactory = factory ?? (async (config) => TransformersJsReranker.create(config.model));
  providerCache.clear();
  return () => {
    rerankerFactory = previous;
    providerCache.clear();
  };
}

export async function getDefaultReranker(config: RerankerConfig): Promise<Reranker> {
  const providerKey = rerankCacheModelId(config.model);
  let promise = providerCache.get(providerKey);
  if (promise === undefined) {
    promise = rerankerFactory(config);
    providerCache.set(providerKey, promise);
    promise.catch(() => {
      if (providerCache.get(providerKey) === promise) providerCache.delete(providerKey);
    });
  }
  return promise;
}

export async function applyRerankerIfEnabled<T extends RerankableDocument>(
  input: ApplyRerankerInput<T>,
): Promise<RerankFusedResultsOutput<T>> {
  const config = input.config ?? resolveRerankerConfig(process.env, input.override, input.kbScope ?? undefined);
  // RFC 020 §9 skip-rerank fallback, enforced here as the single execution seam
  // so it holds even when a caller resolved `config` without the domain: a KB on
  // KB_RERANK_SKIP_DOMAINS is never reranked. Treated as a disable (not a
  // degrade) — the cross-encoder simply does not run for this corpus.
  const skippedForDomain = input.kbScope != null && isRerankSkippedForDomain(process.env, input.kbScope);
  if (!config.enabled || skippedForDomain || input.results.length === 0) {
    rerankMetrics.recordSkipped(skippedForDomain ? 'skip_domain' : (!config.enabled ? 'disabled' : 'no_candidates'));
    return {
      results: input.results.slice(0, input.k),
      degraded: false,
      degradeReason: null,
      model: config.model,
      candidatesIn: 0,
      cacheHits: 0,
      tookMs: 0,
    };
  }

  const startedAt = Date.now();
  let out: RerankFusedResultsOutput<T>;
  try {
    const reranker = await getDefaultReranker(config);
    out = await rerankFusedResults({
      query: input.query,
      fused: input.results,
      k: input.k,
      topN: config.topN,
      reranker,
      cache: globalRerankScoreCache,
    });
  } catch (err) {
    out = {
      results: input.results.slice(0, input.k),
      degraded: true,
      degradeReason: (err as Error).message,
      model: config.model,
      candidatesIn: Math.min(config.topN, input.results.length),
      cacheHits: 0,
      tookMs: Date.now() - startedAt,
    };
  }

  if (out.degraded) {
    // Issue #1019 — the cross-encoder threw and we fell back to the fused
    // order. Count every such degradation on `/metrics` (warnOnce only logs
    // the first occurrence of each unique reason).
    rerankMetrics.recordDegraded();
    if (out.degradeReason !== null) warnOnce(out.degradeReason, out.model);
  }
  rerankMetrics.recordInvocation({
    latencyMs: out.tookMs,
    candidatesIn: out.candidatesIn,
    cacheHits: out.cacheHits,
  });
  if (input.process !== undefined) {
    emitRerankStageLog({
      process: input.process,
      query: input.query,
      kbScope: input.kbScope ?? null,
      searchMode: input.searchMode ?? 'hybrid',
      output: out,
    });
  }
  return out;
}

export async function rerankFusedResults<T extends RerankableDocument>(
  input: RerankFusedResultsInput<T>,
): Promise<RerankFusedResultsOutput<T>> {
  const startedAt = Date.now();
  if (!Number.isInteger(input.k) || input.k < 1) {
    throw new Error(`rerankFusedResults: invalid k=${input.k}; expected a positive integer`);
  }
  if (!Number.isInteger(input.topN) || input.topN < 1) {
    throw new Error(`rerankFusedResults: invalid topN=${input.topN}; expected a positive integer`);
  }

  const rerankCount = Math.min(input.topN, input.fused.length);
  const block = input.fused.slice(0, rerankCount);
  const tail = input.fused.slice(rerankCount);
  const scores = new Array<number>(block.length);
  const misses: Array<{ index: number; text: string }> = [];
  let cacheHits = 0;

  const cacheModelId = input.reranker.cacheKeyId ?? input.reranker.id;

  block.forEach((candidate, index) => {
    const text = candidate.pageContent;
    const cached = input.cache?.get(cacheModelId, input.query, text) ?? null;
    if (cached === null) {
      misses.push({ index, text });
    } else {
      scores[index] = cached;
      cacheHits += 1;
    }
  });

  try {
    if (misses.length > 0) {
      const freshScores = await input.reranker.rerank(input.query, misses.map((m) => m.text));
      if (freshScores.length !== misses.length) {
        throw new Error(`reranker returned wrong-length score array: expected ${misses.length} scores, got ${freshScores.length}`);
      }
      freshScores.forEach((score, idx) => {
        if (!Number.isFinite(score)) {
          throw new Error(`reranker returned non-finite score at index ${idx}`);
        }
        const miss = misses[idx];
        scores[miss.index] = score;
        input.cache?.set(cacheModelId, input.query, miss.text, score);
      });
    }
  } catch (err) {
    return {
      results: input.fused.slice(0, input.k) as T[],
      degraded: true,
      degradeReason: (err as Error).message,
      model: input.reranker.id,
      candidatesIn: rerankCount,
      cacheHits,
      tookMs: Date.now() - startedAt,
    };
  }

  const reranked = block
    .map((candidate, index) => ({
      candidate: { ...candidate, rerankScore: scores[index] } as T,
      originalIndex: index,
    }))
    .sort((a, b) => {
      const byScore = (b.candidate.rerankScore as number) - (a.candidate.rerankScore as number);
      return byScore !== 0 ? byScore : a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.candidate);

  return {
    results: [...reranked, ...tail].slice(0, input.k) as T[],
    degraded: false,
    degradeReason: null,
    model: input.reranker.id,
    candidatesIn: rerankCount,
    cacheHits,
    tookMs: Date.now() - startedAt,
  };
}

export function emitRerankStageLog<T extends RerankableDocument>(input: {
  process: CanonicalProcess;
  query: string;
  kbScope: string | null;
  searchMode: CanonicalSearchMode;
  output: RerankFusedResultsOutput<T>;
}): void {
  emitCanonicalLog({
    process: input.process,
    tool: input.process === 'mcp' ? 'rerank.stage' : undefined,
    cmd: input.process === 'cli' ? 'rerank.stage' : undefined,
    query: input.query,
    kb_scope: input.kbScope,
    search_mode: input.searchMode,
    result_count: input.output.results.length,
    took_ms: input.output.tookMs,
    rerank: {
      model: input.output.model,
      candidates_in: input.output.candidatesIn,
      cache_hits: input.output.cacheHits,
      degraded: input.output.degraded,
      degrade_reason: input.output.degradeReason,
    },
  });
}

function warnOnce(reason: string, model: string): void {
  const key = `${model}:${reason}`;
  if (warnedDegradeReasons.has(key)) return;
  warnedDegradeReasons.add(key);
  logger.warn(`reranker ${model} degraded to fused order: ${reason}`);
}

function rerankCacheKey(modelId: string, query: string, candidateText: string): string {
  const candidateHash = createHash('sha256').update(candidateText, 'utf-8').digest('hex');
  return updateHashWithLengthPrefixedFields(createHash('sha256'), [
    modelId,
    normalizeRerankQuery(query),
    candidateHash,
  ]).digest('hex');
}

interface TransformersModule {
  AutoTokenizer: {
    from_pretrained(model: string): Promise<Tokenizer>;
  };
  AutoModelForSequenceClassification: {
    from_pretrained(model: string, options?: Record<string, unknown>): Promise<SequenceClassificationModel>;
  };
}

type Tokenizer = (
  text: string[],
  options: {
    text_pair: string[];
    padding: boolean;
    truncation: boolean;
  },
) => unknown;

type SequenceClassificationModel = ((inputs: unknown) => Promise<SequenceClassifierOutput>) & {
  config?: SequenceClassifierConfig;
};

interface SequenceClassifierOutput {
  logits?: {
    data?: ArrayLike<number>;
    dims?: number[];
  };
}

interface SequenceClassifierConfig {
  id2label?: Record<string, string>;
  label2id?: Record<string, number>;
}

export const RERANK_ADDON_MISSING_MESSAGE =
  'KB_RERANK=on needs the optional package @huggingface/transformers: ' +
  'install it next to the server (global install: npm install -g @huggingface/transformers; ' +
  'local install: npm install @huggingface/transformers; ' +
  'npx: add -p @huggingface/transformers, e.g. npx -y -p @jeanibarz/knowledge-base-mcp-server@latest ' +
  '-p @huggingface/transformers knowledge-base-mcp-server)';

// Matches only when the *missing specifier itself* is the add-on. Node's message for a
// nested miss ("Cannot find package 'onnxruntime-node' imported from
// .../@huggingface/transformers/...") must not match.
const MISSING_TRANSFORMERS_RE = /Cannot find (?:package|module) '@huggingface\/transformers'/;

/**
 * @huggingface/transformers is an optional peer dependency (#1176), so a
 * default install does not ship it. Turn the bare module-resolution error into
 * an actionable one; any other import failure is rethrown untouched.
 */
export async function loadTransformers(
  importer: () => Promise<unknown> = () => import('@huggingface/transformers'),
): Promise<TransformersModule> {
  try {
    return (await importer()) as TransformersModule;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    const message = err instanceof Error ? err.message : String(err);
    if (
      (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
      MISSING_TRANSFORMERS_RE.test(message)
    ) {
      throw new Error(RERANK_ADDON_MISSING_MESSAGE, { cause: err });
    }
    throw err;
  }
}

class TransformersJsReranker implements Reranker {
  private constructor(
    readonly id: string,
    readonly cacheKeyId: string,
    private readonly tokenizer: Tokenizer,
    private readonly model: SequenceClassificationModel,
    // #746 — 0 keeps the single-call path; >0 sub-batches inference to bound peak memory.
    private readonly batchSize: number,
  ) {}

  static async create(model: string): Promise<TransformersJsReranker> {
    const mod = await loadTransformers();
    // Opt-in GPU execution (RTX 3090): set KB_RERANK_DEVICE=cuda KB_RERANK_DTYPE=fp32
    // with onnxruntime's CUDA EP + cuDNN on LD_LIBRARY_PATH. ~60x faster than the
    // default CPU quantized path on long-document cross-encoding. Defaults to the
    // original quantized CPU behavior when unset.
    const device = process.env.KB_RERANK_DEVICE?.trim();
    const dtype = process.env.KB_RERANK_DTYPE?.trim();
    const modelOptions: Record<string, unknown> = device
      ? { device, ...(dtype ? { dtype } : {}) }
      : { quantized: true };
    const [tokenizer, classifier] = await Promise.all([
      mod.AutoTokenizer.from_pretrained(model),
      mod.AutoModelForSequenceClassification.from_pretrained(model, modelOptions),
    ]);
    return new TransformersJsReranker(
      model,
      rerankCacheModelId(model, process.env),
      tokenizer,
      classifier,
      parseRerankBatchSize(),
    );
  }

  async rerank(query: string, candidates: string[]): Promise<number[]> {
    // #746 — sub-batch the candidate list when KB_RERANK_BATCH_SIZE is set, so
    // peak tokenizer/activation memory is bounded by the batch size rather than
    // the full top-N. Disabled (0) falls back to a single call for all misses.
    return scoreInSubBatches(candidates, this.batchSize, (slice) => this.scoreBatch(query, slice));
  }

  private async scoreBatch(query: string, candidates: string[]): Promise<number[]> {
    const inputs = this.tokenizer(
      candidates.map(() => query),
      {
        text_pair: candidates,
        padding: true,
        truncation: true,
      },
    );
    const output = await this.model(inputs);
    return scoresFromSequenceClassifierOutput(output, this.model.config);
  }
}

/**
 * Score `candidates` through the cross-encoder in fixed-size sub-batches (#746).
 *
 * When `batchSize <= 0` (disabled) or the candidate count already fits in a
 * single batch, `runBatch` is invoked exactly once with the full list —
 * preserving the original single-call behavior and today's GPU throughput.
 * Otherwise the list is sliced into `ceil(n / batchSize)` contiguous chunks,
 * each scored in order, and the per-chunk scores are concatenated. This is
 * order-preserving and deterministic: it changes only peak memory and call
 * shape, never the relative ranking. Padding is applied per-slice, so a smaller
 * batch may pad to a shorter max length, but that does not reorder scores for
 * the same query.
 */
export async function scoreInSubBatches(
  candidates: string[],
  batchSize: number,
  runBatch: (slice: string[]) => Promise<number[]>,
): Promise<number[]> {
  if (candidates.length === 0) return [];
  if (!Number.isInteger(batchSize) || batchSize <= 0 || candidates.length <= batchSize) {
    return runBatch(candidates);
  }
  const scores: number[] = [];
  for (let start = 0; start < candidates.length; start += batchSize) {
    const slice = candidates.slice(start, start + batchSize);
    const sliceScores = await runBatch(slice);
    if (sliceScores.length !== slice.length) {
      throw new Error(
        `reranker sub-batch returned wrong-length score array: expected ${slice.length} scores, got ${sliceScores.length}`,
      );
    }
    for (const score of sliceScores) scores.push(score);
  }
  return scores;
}

export function scoresFromSequenceClassifierOutput(
  output: SequenceClassifierOutput,
  config: SequenceClassifierConfig = {},
): number[] {
  const logits = output.logits;
  const data = logits?.data;
  const dims = logits?.dims;
  if (data === undefined || dims === undefined || dims.length < 2) {
    throw new Error('reranker returned unparseable logits');
  }

  const batchSize = dims[0];
  const labelCount = dims[dims.length - 1];
  if (!Number.isInteger(batchSize) || batchSize < 1 || !Number.isInteger(labelCount) || labelCount < 1) {
    throw new Error(`reranker returned invalid logits shape: ${JSON.stringify(dims)}`);
  }
  if (data.length !== batchSize * labelCount) {
    throw new Error(`reranker returned logits shape ${JSON.stringify(dims)} but data length ${data.length}`);
  }

  const scores: number[] = [];
  const positiveLabelIndex = labelCount === 1 ? 0 : findPositiveLabelIndex(config, labelCount);
  for (let batchIndex = 0; batchIndex < batchSize; batchIndex += 1) {
    const row = Array.from(
      { length: labelCount },
      (_, labelIndex) => Number(data[batchIndex * labelCount + labelIndex]),
    );
    if (!row.every(Number.isFinite)) {
      throw new Error(`reranker returned non-finite logits at batch index ${batchIndex}`);
    }
    scores.push(labelCount === 1 ? row[0] : softmax(row)[positiveLabelIndex]);
  }
  return scores;
}

function findPositiveLabelIndex(config: SequenceClassifierConfig, labelCount: number): number {
  for (const [label, index] of Object.entries(config.label2id ?? {})) {
    if (index >= 0 && index < labelCount && isPositiveLabel(label)) return index;
  }
  for (const [rawIndex, label] of Object.entries(config.id2label ?? {})) {
    const index = Number(rawIndex);
    if (Number.isInteger(index) && index >= 0 && index < labelCount && isPositiveLabel(label)) return index;
  }
  return labelCount === 2 ? 1 : labelCount - 1;
}

function isPositiveLabel(label: string): boolean {
  return /^(positive|relevant|entailment|true|yes|label_1|1)$/i.test(label.trim());
}

function softmax(values: number[]): number[] {
  const maxValue = Math.max(...values);
  const exps = values.map((value) => Math.exp(value - maxValue));
  const sum = exps.reduce((acc, value) => acc + value, 0);
  return exps.map((value) => value / sum);
}
