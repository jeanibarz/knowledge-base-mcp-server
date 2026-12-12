# RFC 023 — Semantic Content Hash: Stop Re-Embedding on Tool-Owned Frontmatter

**Status:** Accepted — implementing in #1398
**Author:** @gundestrup (proposed in #1316)
**Depends on:** frontmatter-lift whitelist (`src/frontmatter-lift.ts`),
change detection via `source_sha256` chunk manifests
**Composes with:** RFC 017 (contextual retrieval — prefaces inherit the
same staleness signal), the KBM-flow curation-tool workflow that
motivates it
**Tracks:** removing the re-embed amplifier that turns cheap metadata
stamps into minutes-long index holds
**Prior art:** flagged in issue #1228 ("Related / separable") —
upstream agreed it is the real amplifier and deferred it for design

> The original proposal text is kept below. Where the implementation
> review found that the proposal's premise differs from the code, the
> section says so under **Review finding**, and the final design is in
> **Implementation notes** at the end.

## Problem

Change detection hashes **whole source-file bytes** (`source_sha256`
in `<kb>/.index/*.chunks.json`, and the plain-text hash sidecar
`<kb>/.index/<file>`). Any byte change marks the file changed and
re-chunks + re-embeds it.

But a growing class of writes is **tool-owned metadata stamps**:
`kbm.freshness`, `kbm.link_check`, `document_id`, curation-workflow
annotations inserted by companion tools (e.g. KBM-flow). These keys are
*not* in the frontmatter lift whitelist — `frontmatter-lift.ts` drops
them — so they produce **byte-identical embeddings**. The file
"changed" in exactly the bytes that don't reach the vector.

Production impact (from #1228): a curation tool stamping frontmatter on
~600 files forced whole-corpus re-embeds, turning routine stamps into
100–1200 s `updateIndex` lock holds — and, before `async` retrieve
mode, multi-minute reads. The cost is paid in the worst currency:
embedding latency and lock hold time, for zero vector change.

**Review finding.** Two statements above need refining against the code:

1. The lift does not drop every non-whitelisted key. It drops
   non-string values (a nested `kbm:` map, lists) but diverts every
   other *string-valued* key — `document_id: abc`, a flat
   `kbm.freshness: 2026-01-01` — into `frontmatter.extras`, which is
   stored on every chunk's metadata.
2. A nested-map stamp is therefore already cheap today: the chunk
   manifest is identical, so the file takes the existing metadata-only
   path (no embedding). The expensive case is the *string-valued* stamp:
   `extras` is part of each chunk's `metadataHash`, so the stable-prefix
   comparison fails and, because FAISS cannot delete vectors, the whole
   index is rebuilt and every file in every KB is re-embedded. That is
   the amplifier behind the 100–1200 s holds.

## Goal

Change detection should answer "would the stored chunks differ?", not
"did the file bytes differ?". Introduce a **semantic content hash**
computed over the parts of the source that actually end up in the
stored documents:

```
semantic_hash = sha256(
  parsed_body_text
  + chunk metadata that is stored (tags, lifted frontmatter, sibling PDF path, path)
  + chunking/config inputs
)
```

Writes that only touch frontmatter that is dropped hash identically →
file counts as unchanged → no re-chunk, no re-embed, no lock hold.

## Design

### 1. Hash input definition

The input must be *exactly* what determines the stored chunk text and
metadata — no more (misses would skip real changes), no less (extra
bytes reintroduce the amplifier):

- **Body** — the parsed document text actually chunked (post
  frontmatter strip).
- **Stored chunk metadata** — everything `buildChunkDocuments` attaches
  to every chunk: `tags`, the lifted `frontmatter`, `pdf_path`,
  `relativePath`, `knowledgeBase`, `extension`.
- **Chunker/config inputs** — `chunk_size`, `chunk_overlap`, splitter
  kind, retrieval-view config, and a hash-format version.
- **Explicitly excluded:** frontmatter that the lift drops entirely, and
  `extras` while it cannot be observed (see Implementation notes).

**Review finding.** The proposal says whitelisted frontmatter is
"prepended into embedded text". It is not: the text sent to the
embedder is `embeddingText(doc)` = optional contextual preface + the
chunk's `pageContent` (`src/contextual-preface.ts`), and `pageContent`
comes from the frontmatter-stripped body. Frontmatter reaches the vector
store only as stored metadata, which is returned in results and
used by filters.

### 2. The whitelist question — the real design risk

The dangerous failure is **too broad**: hashing a field that doesn't
reach the vector reintroduces the amplifier for that field; **too
narrow** is worse — silently missing real content changes means stale
vectors that *look* fresh. Design constraints:

- Derive the hashed set from the chunk-construction code path, not from
  a hand-maintained list that drifts. Implemented by factoring
  `prepareIndexSource` out of `buildChunkDocuments`: both the chunk
  builder and `computeSemanticSourceHash` read the same prepared
  source, including the same shared per-chunk metadata object. Adding a
  metadata field to chunks therefore changes the hash automatically.
- There is no second whitelist to keep in sync: the only deliberate
  exclusion is `extras` (below), and it is expressed as a conditional on
  an existing config flag, not as a key list.

### 3. Migration — avoiding the one-time re-embed

**Review finding.** The proposal claims there is no way to avoid a
one-time full re-embed. There is: a stored byte hash that still matches
the file proves the file is unchanged since it was indexed, so its
semantic hash can be computed from the *current* bytes and stored with
no embedding at all. Upgrading therefore costs zero re-embeds:

| Stored manifest | Bytes vs. stored `source_sha256` | Action |
| --- | --- | --- |
| has `semantic_sha256` | same | unchanged (fast path, no parse) |
| has `semantic_sha256` | different, semantic hash equal | no chunk/embed; advance byte hash + manifest |
| has `semantic_sha256` | different, semantic hash differs | re-embed (normal path) |
| no `semantic_sha256` | same | unchanged; **backfill** `semantic_sha256` only if re-chunking today reproduces the stored chunks (manifest rewrite only), else leave it absent |
| no `semantic_sha256` | different | re-embed (normal path); new manifest carries a semantic hash |

The backfill must not vouch for chunks it did not build. The stored chunks
reflect the file and settings of indexing time (for example a different
`KB_CHUNK_SIZE`), while the semantic hash is computed from today's file and
settings. So the backfill re-chunks the file (no embedding, no LLM, no secret
scan) and records `semantic_sha256` only when every stored chunk's
`chunkIndex`/`textHash`/`metadataHash` matches. With contextual retrieval on,
`metadataHash` also contains the stored preface, which cannot be reproduced
without the LLM, so stored metadata cannot be verified (a sibling PDF may have
appeared since indexing, for example). The backfill therefore records no hash
at all in that case: **contextual-on corpora get no zero-cost migration**; each
file re-embeds once on its first real change, exactly as before this RFC. A
mismatch leaves the field absent and the next real change re-embeds, as today.

The backfill runs once per KB per model: after a clean pass the KB name
is recorded in `<model dir>/semantic-backfill.json`, so later refreshes
never read manifests of unchanged files. A pass that was deferred or
failed is not recorded and simply repeats (the work is idempotent). The
dual-field layout (`source_sha256` + `semantic_sha256`) also keeps
rollback safe: an older binary ignores the new field and keeps using the
byte hash. The only residue of a downgrade/upgrade cycle is that a
manifest rewritten by the older binary lacks the semantic hash, so the
next real change to that file re-embeds it once (last table row).

### 4. Interaction with contextual prefaces

**Review finding.** The proposal says the semantic hash should feed
`document_hash`. It already does not need to: `document_hash` is
`sha256(body)` of the frontmatter-stripped body
(`src/file-ingest.ts`, `contextualPrefaceSha256(body)`), so a
frontmatter-only write never invalidates a preface sidecar, and the
sidecar also validates `chunk_hash`, generator, model and chunk
size/overlap. A test pins this (a stamp reuses the cached prefaces:
`llm_calls=0`). Feeding the semantic hash into `document_hash` would
*invalidate every existing sidecar* on upgrade and would add metadata
changes (a title edit) to the preface cache key although the preface
prompt does not depend on them. So `document_hash` is intentionally
unchanged: one definition of "semantic" for the vector store, the
existing body hash for prefaces. In the new flow a semantically
unchanged file is not chunked at all, so the preface cache is not even
consulted.

### 5. Failure mode guard

If parsing fails (malformed frontmatter, oversized text, any exception),
`computeSemanticSourceHash` returns `undefined`: no semantic hash is
stored, and a file with a stored semantic hash whose new bytes yield
`undefined` is treated as changed. A parse failure fails *closed*
(re-embed), never silently skips a real edit. Non-markdown sources
(`.pdf`, `.html`, `.txt`, ...) also return `undefined` and keep the
byte hash: their text comes from loaders (some expensive) and rarely
carry tool-owned frontmatter.

## Explicitly out of scope

- **Selective re-embed of unchanged chunks** (chunk-level semantic
  hashing) — bigger win, bigger design; file-level first.
- **Frontmatter whitelist changes themselves** — what `kbm.*` means is
  the curation tool's contract, not this RFC.
- **The original #1228 lock semantics** — solved separately
  (`async` mode + RFC 022).
- **The lexical index** (`src/lexical-index.ts`) keeps its own byte-hash
  staleness check.

## Acceptance

- A write that only touches dropped frontmatter (nested `kbm:` map) or
  `extras` (`document_id`, flat `kbm.*` strings) produces
  `files_unchanged` for that source, with zero embedding calls and no
  FAISS save.
- A body edit still re-embeds.
- An edit to tags or whitelisted (lifted) frontmatter still re-embeds.
- Malformed frontmatter → whole-byte fallback → file re-embedded.
- Migration: a manifest without `semantic_sha256` and unchanged bytes is
  backfilled without re-embedding; the first stamp afterwards is free.

## Implementation notes

**What is hashed.** `computeSemanticSourceHash(filePath, content, kb)` in
`src/file-ingest.ts` returns `sha256(stableJson({ v, body, metadata,
frontmatter, chunking, views, extras_wire_visible }))`, where `body` and
`metadata` come from `prepareIndexSource`, the same function
`buildChunkDocuments` uses. `source` (an absolute path) is omitted;
`relativePath` identifies the file.

**Metadata that is stored but not embedded.** Chunk metadata reaches
search results and filters (`tags`, `extension`, `path_glob`, lifted
frontmatter facets). If such a field changed and the hash ignored it,
stored metadata would go stale and filters would return wrong answers.
So the hash covers everything that ends up in the stored document
(`pageContent` + metadata) and excludes only what is dropped entirely.
In particular `title`, `status`, `tags`, `kb_policy`, `contradicted_by`,
etc. are all hashed and still trigger a re-embed when edited.

**The one conditional exclusion: `frontmatter.extras`.** `extras`
(unknown string-valued keys) is stored but, unlike every other metadata
field, it is (a) never embedded, (b) never part of a filter or facet —
the predicate-pushdown sidecar explicitly skips it
(`extractFrontmatterScalars`), and (c) stripped from every response
unless `FRONTMATTER_EXTRAS_WIRE_VISIBLE=true` (RFC 011 §7.1 R1). It is
also exactly where `document_id` and flat `kbm.*` stamps land, so
hashing it would keep the amplifier for the very keys the issue names.
The hash therefore includes `extras` only when
`FRONTMATTER_EXTRAS_WIRE_VISIBLE` is on, and records that flag in the
hash input. Consequences, stated plainly:

- With the flag off (default), stored `extras` of a semantically
  unchanged file can lag behind the file. Responses strip them, and the
  `kb explain --repro-bundle` / `kb diagnose` bundles apply the same
  stripping (they previously wrote raw metadata, `extras` included).
- The flag value used for the stored hashes is recorded in
  `<model dir>/semantic-backfill.json` (`extras_wire_visible`). When the
  current process's value differs from the record (or there is no record),
  stored semantic equality is ignored for that refresh, so changed files
  take the normal re-embed path (which re-stores `extras`) and the record is
  then updated. Processes with different values therefore degrade to the
  byte-hash behaviour instead of serving stale `extras`. A file whose bytes
  are unchanged is never re-read (the byte-hash fast path), so its stored
  `extras` refresh at its next real edit. Operators who flip the flag and
  want `extras` current immediately should run `kb reindex` (or the `reindex_knowledge_base` tool), which forces a rebuild.
- Stamps that are non-string (a nested `kbm:` map) never enter `extras`
  at all and were already embedding-free; they now also skip chunking.

**What the hash does not capture** (unchanged from the byte-hash
behaviour, called out so it is not mistaken for a regression): a sibling
PDF appearing next to an unchanged `.md` changes `pdf_path` but not the
file's bytes, so the byte-hash fast path does not notice it; the PDF is
part of the semantic hash, so the next edit of the note picks it up.
Chunking-config changes likewise only matter when a file's bytes change.

**Flow in `updateIndex`.** (1) The scan computes the byte hash as
before; equal to the stored sidecar → unchanged, no parse. (2) Changed
markdown files with a stored `semantic_sha256`, whose manifest agrees
with the sidecar (`manifest.source_sha256 == stored hash`), are loaded
once and hashed under bounded concurrency; equal → queued as
metadata-only updates (they reuse the existing path that writes hash
sidecars and manifests without a FAISS save) and counted in
`files_unchanged`. (3) Everything else goes through extraction as
before, reusing the already-loaded content, and its new manifest carries
`semantic_sha256` (also on the full-rebuild and empty-index fallback
paths). (4) The one-time backfill described above.

**Manifest schema.** `semantic_sha256` is an optional field on
`kb.chunk-manifest.v1`; a malformed value invalidates the manifest
(fail closed → full rebuild on next change). No schema bump.

**Rollout.** No flag. Cost on upgrade: one read + parse of each
markdown file per KB per model (no embedding, no FAISS save), plus a
manifest rewrite for each file; steady state adds one manifest read and
one parse per *byte-changed* markdown file.

**Not triggered by stamps.** A frontmatter stamp does not, and is not meant
to, pick up changes to settings that affect stored chunks only at index time:
`KB_CONTEXTUAL_RETRIEVAL`, `KB_EMBEDDING_TASK_PREFIXES`, and retries of
chunks whose preface generation failed (null prefaces). Those apply on the
next real edit of a file; use `kb reindex --with-context` to apply them to
the whole corpus.

**One source for chunks and hash.** `buildChunkDocumentsWithSemanticHash`
computes the hash from the same prepared source the chunks are built from,
before the (slow) preface wait, so sibling-PDF detection cannot differ
between the two. The pre-check compares via `computeSemanticSourceHash` on
the freshly loaded content; the hash stored for a re-embedded file always
comes from the build itself.
