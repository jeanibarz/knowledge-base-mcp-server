// Injectable dependencies for runSearch and their production defaults.

import {
  FaissIndexManager,
} from './FaissIndexManager.js';
import {
  resolveActiveModel,
} from './model-resolution.js';
import {
  listKnowledgeBases,
  resolveKnowledgeBaseDir,
} from './kb-fs.js';
import {
  loadManagerForModel,
  loadWithJsonRetry,
} from './cli-shared.js';
import {
  type TimingPayload,
} from './timing-core.js';
import {
  LexicalIndex,
} from './lexical-index.js';
import {
  listLexicalKbs,
  runLexicalLeg,
} from './hybrid-retrieval.js';
import {
  writeMaybePagedOutput,
} from './cli-pager.js';
import {
  computeStaleness,
  type EffectiveSearchMode,
} from './search-core.js';

export interface RunSearchDeps {
  bootstrapLayout: typeof FaissIndexManager.bootstrapLayout;
  resolveActiveModel: typeof resolveActiveModel;
  loadManagerForModel: typeof loadManagerForModel;
  loadWithJsonRetry: typeof loadWithJsonRetry;
  writeOutput?: typeof writeMaybePagedOutput;
  computeStaleness?: typeof computeStaleness;
  listLexicalKbs?: typeof listLexicalKbs;
  listKnowledgeBases?: typeof listKnowledgeBases;
  resolveKnowledgeBaseDir?: typeof resolveKnowledgeBaseDir;
  loadLexicalIndex?: typeof LexicalIndex.load;
  loadFreshLexicalIndex?: typeof LexicalIndex.load;
  invalidateLexicalIndex?: (kbName: string, kbPath: string) => void | Promise<void>;
  runLexicalLeg?: typeof runLexicalLeg;
  onSearchTiming?: (record: {
    mode: EffectiveSearchMode;
    status: 'success' | 'error';
    totalMs: number;
    timing: TimingPayload;
  }) => void;
}

export const DEFAULT_RUN_SEARCH_DEPS: RunSearchDeps = {
  bootstrapLayout: FaissIndexManager.bootstrapLayout,
  resolveActiveModel,
  loadManagerForModel,
  loadWithJsonRetry,
  computeStaleness,
  listLexicalKbs,
  listKnowledgeBases,
  resolveKnowledgeBaseDir,
  runLexicalLeg,
};

export function createRunSearchDeps(overrides: Partial<RunSearchDeps> = {}): RunSearchDeps {
  return { ...DEFAULT_RUN_SEARCH_DEPS, ...overrides };
}
