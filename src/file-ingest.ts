// src/file-ingest.ts
//
// Issue #179 — per-file embedding helpers extracted out of the
// `FaissIndexManager.updateIndex` loop. Three pieces live here:
//
//   1. `buildChunkDocuments(filePath, content, knowledgeBaseName)` —
//      run the markdown / recursive splitter, attach the wire-shape
//      metadata (source, relativePath, knowledgeBase, extension,
//      chunkIndex, tags, lifted frontmatter, sibling PDF path).
//   2. `writeSidecarHashes(pendingHashWrites)` — atomically rename
//      tmp files into `<kb>/.index/...` under the cross-model sidecar
//      lock. Recreates the parent dir if a peer's `purgeStaleSidecars`
//      raced and rmrf'd it between the loop's pre-pass `mkdir` and
//      this write.
//   3. `normalizeChunkTextForEmbedding(text)` — canonicalize chunk text
//      for exact duplicate embedding compaction during indexing.
//
// The class still owns the loop orchestration and `addDocumentsToIndex`
// (which mutates `this.faissIndex`); these helpers are pure / I/O-only
// so they're testable on their own and don't carry per-instance state.

import * as fsp from 'fs/promises';
import * as crypto from 'crypto';
import * as path from 'path';
import { Document } from '@langchain/core/documents';
import { MarkdownTextSplitter, RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { resolveChunkSize } from './config/indexing.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { isContextualRetrievalEnabled } from './config/contextual-preface.js';
import { resolveContextualPrefaces, sha256 as contextualPrefaceSha256 } from './contextual-preface.js';
import { handleFsOperationError } from './error-utils.js';
import { writeFileAtomicDurable } from './file-utils.js';
import { parseFrontmatter, parseFrontmatterStrict } from './frontmatter.js';
import { detectSiblingPdfPath, liftFrontmatter, type LiftedFrontmatter } from './frontmatter-lift.js';
import { FRONTMATTER_EXTRAS_WIRE_VISIBLE } from './config/retrieval.js';
import { applyExtractedTextLimit } from './loaders.js';
import { logger } from './logger.js';
import { buildRetrievalViewDocuments, resolveRetrievalViews } from './retrieval-views.js';
import { assertNoIngestSecrets, type SecretScanInput } from './secret-scanner.js';
import { withSidecarLock } from './write-lock.js';

export interface PendingSidecarWrite {
  /** Absolute path of the sidecar file under `<kb>/.index/`. */
  path: string;
  /** SHA-256 hex digest of the embedded source file. */
  hash: string;
}

export const CHUNK_MANIFEST_SCHEMA_VERSION = 'kb.chunk-manifest.v1';

export interface ChunkManifestEntry {
  chunkIndex: number;
  textHash: string;
  metadataHash: string;
  vectorDocstoreId: string;
}

export interface ChunkManifest {
  schema_version: typeof CHUNK_MANIFEST_SCHEMA_VERSION;
  source_sha256: string;
  /**
   * RFC 023 — hash of what determines the stored vectors/metadata (see
   * `computeSemanticSourceHash`). Optional: absent on manifests written
   * before RFC 023, on non-markdown sources, and when the semantic hash
   * could not be computed (fail closed to the byte hash).
   */
  semantic_sha256?: string;
  chunks: ChunkManifestEntry[];
}

export interface PendingChunkManifestWrite {
  /** Absolute path of the chunk manifest sidecar under `<kb>/.index/`. */
  path: string;
  manifest: ChunkManifest;
}

export interface BuildChunkDocumentsOptions {
  /**
   * Diagnostic callers can disable contextual-preface resolution so they do
   * not call the LLM or write contextual sidecars. Default preserves ingest.
   */
  generateContextualPrefaces?: boolean;
  /**
   * Diagnostic callers can inspect a file that would be quarantined and report
   * the secret verdict separately. Default preserves ingest.
   */
  enforceSecretScan?: boolean;
  /**
   * Optional slot-pool checkout passed through to `resolveContextualPrefaces`
   * so multi-file indexing pins one file per `llama-server` slot for prefix reuse.
   */
  acquireContextualSlot?: () => Promise<{ slotId: number; release: () => void }>;
}

export function normalizeChunkTextForEmbedding(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map(normalizeJsonValue);
  }
  if (isJsonObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = normalizeJsonValue(value[key]);
    }
    return sorted;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  return null;
}

function stableJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeJsonValue(value));
}

export function buildChunkManifest(
  documents: ReadonlyArray<Document>,
  sourceHash: string,
  semanticHash?: string,
): ChunkManifest {
  return {
    schema_version: CHUNK_MANIFEST_SCHEMA_VERSION,
    source_sha256: sourceHash,
    ...(semanticHash !== undefined ? { semantic_sha256: semanticHash } : {}),
    chunks: documents.map((document, index) => {
      const chunkIndex = typeof document.metadata?.chunkIndex === 'number'
        ? document.metadata.chunkIndex
        : index;
      const textHash = sha256Hex(normalizeChunkTextForEmbedding(document.pageContent));
      const metadataHash = sha256Hex(stableJsonStringify(document.metadata ?? {}));
      return {
        chunkIndex,
        textHash,
        metadataHash,
        vectorDocstoreId: sha256Hex(`${chunkIndex}\0${textHash}\0${metadataHash}`),
      };
    }),
  };
}

function isChunkManifestEntry(value: unknown): value is ChunkManifestEntry {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.chunkIndex === 'number' &&
    Number.isSafeInteger(value.chunkIndex) &&
    value.chunkIndex >= 0 &&
    typeof value.textHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.textHash) &&
    typeof value.metadataHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.metadataHash) &&
    typeof value.vectorDocstoreId === 'string' &&
    /^[0-9a-f]{64}$/.test(value.vectorDocstoreId)
  );
}

export function isChunkManifest(value: unknown): value is ChunkManifest {
  if (!isJsonObject(value)) return false;
  return (
    value.schema_version === CHUNK_MANIFEST_SCHEMA_VERSION &&
    typeof value.source_sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.source_sha256) &&
    (value.semantic_sha256 === undefined ||
      (typeof value.semantic_sha256 === 'string' && /^[0-9a-f]{64}$/.test(value.semantic_sha256))) &&
    Array.isArray(value.chunks) &&
    value.chunks.every(isChunkManifestEntry)
  );
}

export async function readChunkManifest(manifestPath: string): Promise<ChunkManifest | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(manifestPath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return isChunkManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function countStableChunkPrefix(
  previous: ChunkManifest,
  next: ChunkManifest,
): number {
  const limit = Math.min(previous.chunks.length, next.chunks.length);
  let stablePrefix = 0;
  for (; stablePrefix < limit; stablePrefix += 1) {
    const previousChunk = previous.chunks[stablePrefix];
    const nextChunk = next.chunks[stablePrefix];
    if (
      previousChunk.chunkIndex !== nextChunk.chunkIndex ||
      previousChunk.textHash !== nextChunk.textHash ||
      previousChunk.metadataHash !== nextChunk.metadataHash
    ) {
      break;
    }
  }
  return stablePrefix;
}

/**
 * RFC 011 §5.4.2-aware chunk builder. Markdown files use the markdown
 * splitter (heading-aware); everything else (PDF text via pdf-parse,
 * HTML via html-to-text, structure-aware loaders like `.csv` / `.tsv` /
 * `.ipynb`, operator-supplied extensions like `.json`) goes through the
 * recursive character splitter — the per-cell blocks a `.ipynb` notebook
 * emits are blank-line separated so cell boundaries are preferred splits.
 *
 * Each emitted `Document` carries the wire-shape metadata
 * `retrieve_knowledge` projects: `source`, `relativePath` (POSIX-form,
 * KNOWLEDGE_BASES_ROOT_DIR-relative, used by `path_glob` filters),
 * `knowledgeBase`, `extension`, `chunkIndex`, `tags`, plus optional
 * `frontmatter` (whitelisted) and `pdf_path` (sibling-PDF detection
 * for `.md`, RFC 011 §5.3.4).
 */
/**
 * Everything `buildChunkDocuments` derives from a source file before it runs
 * the splitter: the parsed body, tags, lifted frontmatter and the
 * per-chunk metadata shared by every chunk. It is the single place that
 * decides what reaches the stored document, and both the chunk builder and
 * `computeSemanticSourceHash` (RFC 023) read it, so the change-detection
 * hash cannot drift from what is actually embedded and stored.
 */
interface PreparedIndexSource {
  isMarkdown: boolean;
  body: string;
  /** False when the frontmatter fence/YAML is malformed (strict parse throws). */
  frontmatterSafeForLlm: boolean;
  liftedFrontmatter: LiftedFrontmatter | undefined;
  relativePath: string;
  /** Metadata identical on every chunk (everything except chunkIndex and the preface). */
  sharedMetadata: Record<string, unknown>;
}

function prepareIndexSource(
  filePath: string,
  content: string,
  knowledgeBaseName: string,
): PreparedIndexSource {
  const ext = path.extname(filePath).toLowerCase();
  const isMarkdown = ext === '.md' || ext === '.markdown';
  const boundedContent = applyExtractedTextLimit(filePath, content);
  const { tags, body, frontmatter } = parseFrontmatter(boundedContent);
  // The tolerant ingestion parser deliberately keeps malformed documents
  // indexable, but an unparseable policy cannot be trusted at an LLM boundary.
  // Validate separately so malformed frontmatter fails closed without
  // changing the parser's legacy body-preservation behavior.
  let frontmatterSafeForLlm = true;
  try {
    parseFrontmatterStrict(boundedContent);
  } catch {
    frontmatterSafeForLlm = false;
  }
  const relativePath = path
    .relative(KNOWLEDGE_BASES_ROOT_DIR, filePath)
    .split(path.sep)
    .join('/');

  // RFC 011 §5.4.2: whitelist the known frontmatter keys and divert any
  // other string-valued keys into `extras`. Non-string-valued keys are
  // dropped (FAILSAFE YAML produces strings, arrays, or maps — the last
  // two are not whitelisted and have no safe scalar representation here).
  const liftedFrontmatter: LiftedFrontmatter | undefined = frontmatterSafeForLlm
    ? liftFrontmatter(frontmatter, filePath)
    : { kb_policy: { no_llm_context: true } };

  // RFC 011 §5.3.4: detect a sibling PDF for `.md` / `.markdown` files. Once per
  // file, before the splitter loop; attached to every chunk via the metadata
  // spread below.
  const pdfPath = isMarkdown
    ? detectSiblingPdfPath(filePath, knowledgeBaseName)
    : undefined;

  return {
    isMarkdown,
    body,
    frontmatterSafeForLlm,
    liftedFrontmatter,
    relativePath,
    sharedMetadata: {
      source: filePath,
      relativePath,
      knowledgeBase: knowledgeBaseName,
      extension: ext,
      tags,
      ...(liftedFrontmatter !== undefined ? { frontmatter: liftedFrontmatter } : {}),
      ...(pdfPath !== undefined ? { pdf_path: pdfPath } : {}),
    },
  };
}

export const SEMANTIC_HASH_VERSION = 1;

/** RFC 023 — semantic hashing applies to markdown sources only. */
export function isMarkdownSource(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.md' || ext === '.markdown';
}

/**
 * RFC 023 — hash of what determines the stored chunks of a markdown file:
 * the parsed body (post frontmatter strip), the chunk metadata that
 * `buildChunkDocuments` attaches (tags, lifted frontmatter, sibling PDF
 * path, path/KB/extension), and the chunking/view configuration. It is
 * derived from the same `prepareIndexSource` the chunk builder uses.
 *
 * Frontmatter that the lift drops (non-string values such as a nested
 * `kbm:` map, `tags` duplicates) is absent from the prepared source and so
 * from the hash. `frontmatter.extras` (unknown string-valued keys) IS
 * stored on the chunk but is never embedded, never filterable, and is
 * stripped from every response unless `FRONTMATTER_EXTRAS_WIRE_VISIBLE` is
 * on, so it is only hashed when that flag is on (see RFC 023
 * "Implementation notes").
 *
 * Returns `undefined` — callers fall back to the whole-byte hash — for
 * non-markdown sources and whenever parsing or limits fail (fail closed).
 */
export function computeSemanticSourceHash(
  filePath: string,
  content: string,
  knowledgeBaseName: string,
  options: { extrasWireVisible?: boolean; contextualRetrieval?: boolean } = {},
): string | undefined {
  try {
    if (!isMarkdownSource(filePath)) return undefined;
    return semanticHashOfPreparedSource(
      prepareIndexSource(filePath, content, knowledgeBaseName),
      options.extrasWireVisible ?? FRONTMATTER_EXTRAS_WIRE_VISIBLE,
      options.contextualRetrieval ?? isContextualRetrievalEnabled(),
    );
  } catch {
    return undefined;
  }
}

function semanticHashOfPreparedSource(
  prepared: PreparedIndexSource,
  extrasWireVisible: boolean,
  contextualRetrieval: boolean,
): string | undefined {
  if (!prepared.isMarkdown || !prepared.frontmatterSafeForLlm) return undefined;

  // `source` is an absolute path (a KB root move purges sidecars separately);
  // `relativePath` already identifies the file.
  const { source: _source, frontmatter, ...metadata } = prepared.sharedMetadata;
  void _source;
  let hashedFrontmatter: unknown = frontmatter;
  if (
    !extrasWireVisible &&
    typeof frontmatter === 'object' &&
    frontmatter !== null &&
    'extras' in frontmatter
  ) {
    const { extras: _extras, ...rest } = frontmatter as LiftedFrontmatter;
    void _extras;
    hashedFrontmatter = Object.keys(rest).length > 0 ? rest : undefined;
  }
  const { chunkSize, chunkOverlap } = resolveChunkSize();
  return sha256Hex(
    stableJsonStringify({
      v: SEMANTIC_HASH_VERSION,
      body: prepared.body,
      metadata,
      frontmatter: hashedFrontmatter,
      chunking: { chunkSize, chunkOverlap, splitter: 'markdown' },
      views: resolveRetrievalViews(),
      extras_wire_visible: extrasWireVisible,
      // Keep the pre-RFC-023-fix hash stable while the feature is off; the
      // property appears only when contextual prefaces can alter embeddings.
      ...(contextualRetrieval ? { contextual_retrieval: true } : {}),
    }),
  );
}

export interface ChunkDocumentsWithSemanticHash {
  documents: Document[];
  /** Semantic hash of the SAME prepared source the documents were built from. */
  semanticHash: string | undefined;
}

export async function buildChunkDocuments(
  filePath: string,
  content: string,
  knowledgeBaseName: string,
  options: BuildChunkDocumentsOptions = {},
): Promise<Document[]> {
  return (await buildChunkDocumentsWithSemanticHash(filePath, content, knowledgeBaseName, options))
    .documents;
}

export async function buildChunkDocumentsWithSemanticHash(
  filePath: string,
  content: string,
  knowledgeBaseName: string,
  options: BuildChunkDocumentsOptions = {},
): Promise<ChunkDocumentsWithSemanticHash> {
  const generateContextualPrefaces = options.generateContextualPrefaces ?? true;
  const enforceSecretScan = options.enforceSecretScan ?? true;
  const { chunkSize, chunkOverlap } = resolveChunkSize();
  const prepared = prepareIndexSource(filePath, content, knowledgeBaseName);
  const { isMarkdown, body, liftedFrontmatter, relativePath, sharedMetadata } = prepared;
  // Hashed before the (slow) preface wait, from the very source the chunks
  // are built from, so sibling-PDF detection cannot differ between the two.
  const semanticHash = semanticHashOfPreparedSource(
    prepared,
    FRONTMATTER_EXTRAS_WIRE_VISIBLE,
    generateContextualPrefaces && isContextualRetrievalEnabled(),
  );
  const splitter = isMarkdown
    ? new MarkdownTextSplitter({
        chunkSize,
        chunkOverlap,
        keepSeparator: false,
      })
    : new RecursiveCharacterTextSplitter({
        chunkSize,
        chunkOverlap,
      });

  const documents = await splitter.createDocuments(
    [body],
    [{ source: filePath }],
  );

  const secretScanInputs: SecretScanInput[] = documents.map((document, chunkIndex) => ({
    content: document.pageContent,
    chunkIndex,
    location: 'chunk',
  }));
  // Issue #1125: the per-chunk scan above only ever sees one post-split
  // chunk at a time, so a single secret long enough to be divided across a
  // chunk boundary (a JWT, an Azure `AccountKey=` value, a long
  // high-entropy token) is no longer present whole in any chunk and evades
  // every pattern. Scan the whole, pre-split body once more under
  // location:'file' to catch a boundary-torn secret. This adds exactly one
  // extra scan pass per ingested file and carries no chunkIndex.
  secretScanInputs.unshift({ content: body, location: 'file' });
  if (liftedFrontmatter !== undefined) {
    secretScanInputs.push({
      content: JSON.stringify(liftedFrontmatter),
      location: 'frontmatter',
    });
  }
  if (enforceSecretScan) {
    assertNoIngestSecrets(secretScanInputs, {
      relativePath,
      knowledgeBaseName,
    });
  }

  // RFC 017 — contextual-retrieval prefaces. Gated off by default; when
  // enabled, we call the LLM once per eligible chunk (cached) to produce a
  // short context paragraph that gets prepended for embedding only. Chunks
  // excluded by kb_policy.no_llm_context receive no preface and never reach
  // the LLM. The `pageContent` returned here stays byte-identical; the preface lives
  // on `metadata.contextual_preface` for `FaissStoreAdapter` and
  // `LexicalIndex.refresh` to consume via the shared `embeddingText`
  // helper. When the feature is off, no LLM calls fire and the metadata
  // field is absent.
  let prefaces: (string | null)[] = [];
  if (generateContextualPrefaces && isContextualRetrievalEnabled() && documents.length > 0) {
    try {
      prefaces = await resolveContextualPrefaces({
        source: filePath,
        knowledgeBaseName,
        // documentHash is computed from the SAME buffer the splitter saw
        // — not re-read from disk — so a concurrent edit cannot pair a
        // stale hash with fresh chunks at the cache layer.
        documentHash: contextualPrefaceSha256(body),
        documentBody: body,
        chunks: documents.map((doc) => doc.pageContent),
        metadata: { frontmatter: liftedFrontmatter ?? {} },
        ...(options.acquireContextualSlot !== undefined
          ? { acquireContextualSlot: options.acquireContextualSlot }
          : {}),
      });
    } catch (err) {
      // resolveContextualPrefaces is engineered to never throw on
      // LLM-side failure (each chunk returns null instead). A throw here
      // is unexpected — log and degrade to non-contextual rather than
      // failing the ingest of this file.
      logger.warn(
        `RFC 017: contextual-preface resolution threw unexpectedly for ${filePath}; embedding verbatim: ${(err as Error).message}`,
      );
      prefaces = [];
    }
  }

  for (let i = 0; i < documents.length; i += 1) {
    const preface = prefaces[i];
    documents[i].metadata = {
      ...documents[i].metadata,
      ...sharedMetadata,
      chunkIndex: i,
      ...(typeof preface === 'string' && preface.length > 0 ? { contextual_preface: preface } : {}),
    };
  }
  return {
    documents: buildRetrievalViewDocuments(documents, resolveRetrievalViews()),
    semanticHash,
  };
}

/**
 * Durable sidecar-hash write batch (issue #902). Each sidecar is written
 * via `writeFileAtomicDurable`: a per-write unique tmp name, fsync of the
 * tmp file, atomic rename, then a parent-dir sync. The unique tmp name
 * closes the fixed-`${target}.tmp` collision race — two writers racing the
 * same target in the sidecar lock's fail-open window (see `withSidecarLock`)
 * no longer interleave bytes into one shared tmp path — and the fsync closes
 * the durability gap so a crash cannot leave a torn or lost sidecar that
 * would drive a wrong re-embed decision on the next reindex.
 *
 * If `mkdir` fails (a peer purged the parent) it's recreated first. The
 * whole batch runs under `withSidecarLock` so a concurrent
 * `purgeStaleSidecars` cross-model can't rmrf `<kb>/.index/` between the
 * pre-write `mkdir` and the rename.
 *
 * On a *caught* error `writeFileAtomicDurable` unlinks its own unique tmp
 * and the original FS error propagates via `handleFsOperationError`. A hard
 * crash (SIGKILL / power loss) between the tmp open and the rename can still
 * leave a uniquely-named `.kb-tmp.*` orphan in `<kb>/.index/` — but that same
 * crash also leaves the pending-commit journal in `save-started`, and the
 * next startup's `recoverPendingSidecarCommit` rmrf's the whole `.index/` via
 * `purgeStaleSidecars`, reaping the orphan. The unique name (vs the old fixed
 * `${target}.tmp`, which collided under concurrency) is the deliberate trade
 * that makes the sidecar lock's fail-open window safe.
 */
export async function writeSidecarHashes(
  pendingHashWrites: ReadonlyArray<PendingSidecarWrite>,
): Promise<void> {
  if (pendingHashWrites.length === 0) return;
  await withSidecarLock(async () => {
    await Promise.all(
      pendingHashWrites.map(async ({ path: target, hash }) => {
        try {
          // Recreate the parent if a peer purged it between the
          // pre-loop mkdir and now. mkdir({ recursive: true }) is a
          // no-op when the dir already exists.
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await writeFileAtomicDurable(target, hash, { encoding: 'utf-8' });
        } catch (error) {
          handleFsOperationError('write file hash metadata to', target, error);
        }
      }),
    );
  });
}

export async function writeChunkManifests(
  pendingManifestWrites: ReadonlyArray<PendingChunkManifestWrite>,
): Promise<void> {
  if (pendingManifestWrites.length === 0) return;
  await withSidecarLock(async () => {
    await Promise.all(
      pendingManifestWrites.map(async ({ path: target, manifest }) => {
        try {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          // Durable + collision-safe (issue #902): unique tmp name, fsync,
          // atomic rename, parent-dir sync — same rationale as
          // `writeSidecarHashes`.
          await writeFileAtomicDurable(target, JSON.stringify(manifest), {
            encoding: 'utf-8',
            mode: 0o600,
          });
        } catch (error) {
          handleFsOperationError('write chunk manifest to', target, error);
        }
      }),
    );
  });
}
