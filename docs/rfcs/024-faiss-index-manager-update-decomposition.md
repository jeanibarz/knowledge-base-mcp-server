# RFC 024 — Decompose `FaissIndexManager.updateIndex()` and Decouple Leaf Search Types

<!-- anchor-check: off -->

> Historical RFC draft: source line anchors refer to `origin/main` commit `9800f7f849719fe80bbf1698cdff8a35558a4b32` at drafting time and are not maintained as current-main anchors across subsequent decomposition PRs.

**Status:** Draft (v4 — converged after 2 critic rounds, empirical checks, and consensus attack)
**Date:** 2026-12-28
**Author:** Jean Ibarz (with Antigravity)
**Source finding:** `faiss-index-manager-update-decomp-7d95782f661d` (Architecture Health Check 2026-12-28, `/tmp/arch-health-report.md`, base commit `176514a254a6bd64b04e8778aa620eb9ade850e5`, re-verified at `9800f7f849719fe80bbf1698cdff8a35558a4b32`)
**Builds on:** Issue #1356 / PR #1407 (7 extracted `faiss-*` modules), RFC 014 (atomic versioned save), RFC 023 (semantic content hash), PR #1376 / #1420 (committed-index consistency), PR #1404 / #1421 (deleted-source purge)

---

## Problem

`src/FaissIndexManager.ts` is 3,218 total lines (2,542 non-comment, non-blank code LOC) — 2.28× larger than the second-largest production file (`src/ask-core.ts`, 1,409 total lines) and the repository's highest-churn hub (22 commits in the last 90 days, 31 runtime + 18 type-only import statements across production files under `src/`).

PR #1407 (issue #1356) moved ~600 lines into 7 `faiss-*` helper modules (`faiss-deleted-source-purge.ts`, `faiss-index-update-summary.ts`, `faiss-indexing-embeddings.ts`, `faiss-neighbor-context.ts`, `faiss-persistence.ts`, `faiss-search-windows.ts`, `faiss-sidecar-recovery.ts`) but intentionally left `updateIndex()` inside `FaissIndexManager.ts` because its sub-steps close over too much run state to move safely without a dedicated design.

Re-verification against `origin/main` (`9800f7f849719fe80bbf1698cdff8a35558a4b32`) confirms two structural issues:

1. **`updateIndex()` (`L1125–2820`, 1,696 lines including JSDoc; method body `L1131–2820` = 1,690 lines = 52.5% of the file) concentrates too many distinct responsibilities in one lexical closure:**
   - summary accumulation, failure/warning recording, progress emission, and quarantine tracking (`L1131–1220`, `L1454–1530`)
   - force / generation-token / freshness-manifest rebuild upgrade checks (`L1221–1332`)
   - KB discovery, `failedKbs` / `purgeExcludedKbs`, bounded concurrent scanning, quiescence checks, and docstore classification (`L1333–1850`)
   - RFC 023 semantic pre-check (`L1851–1913`) and one-time semantic backfill migration (`L2076–2135`)
   - three load + quiescence + chunk + quarantine-on-error loops with subtle behavioral differences (extraction `L1914–1973`, full rebuild `L2202–2291`, fallback build `L2375–2529`)
   - manifest prefix-diff & empty-chunk classification (`L1974–2075`)
   - non-quiescent deferral branches and recursive `this.updateIndex(undefined, opts)` handoff (`L2136–2201`)
   - deleted-source purge + `addDocumentsToIndex` + empty-store handling (`L2292–2374`)
   - atomic save + `pending-manifest.json` (`save-started` / `save-complete`) commit protocol, sidecar writes, and metadata sidecar refresh (`L2530–2680`) — while crash recovery (`recoverPendingSidecarCommit()`, `L608–649`) sits separately in `FaissIndexManager.ts`
   - orphan sidecar GC (`L2681–2716`), RFC 023 backfill stamp & freshness manifest write (`L2717–2767`), and catch rollback + summary persistence (`L2768–2820`)

2. **Ten production modules import `src/FaissIndexManager.ts` solely for leaf types or re-exported constants** (without referencing the `FaissIndexManager` class itself; 9 use `import type` / `{ type ... }` and 1 — `src/cli-search-args.ts` — imports runtime constant `MAX_NEIGHBOR_CONTEXT_WINDOW`), coupling high-fan-in modules (`src/search-core.ts`: 16 runtime / 6 type-only = 22; `src/cli-doctor-types.ts`: 14 runtime / 2 type-only = 16) to a churn=22 class module.

### Corrections to the Handoff (Verified Against `origin/main`)

| Handoff statement | Actual state at `9800f7f` | Impact on this RFC |
| --- | --- | --- |
| P1 extracts `SearchResultDocument`, `SimilaritySearchTiming`, and neighbor/update-summary types into a new leaf module. | `SearchResultDocument`, `NeighborContextOptions`, `NeighborContextChunk`, `MAX_NEIGHBOR_CONTEXT_WINDOW`, `MAX_NEIGHBOR_CONTEXT_CHUNKS` already live in `src/faiss-neighbor-context.ts`, and `IndexUpdateSummary*` / `createNeverRunIndexUpdateSummary` already live in `src/faiss-index-update-summary.ts` (PR #1407). `cli-doctor-types.ts:11` imports `IndexUpdateSummary` (not `SimilaritySearchTiming`). Moreover, `src/search-index-adapter.ts:6–12` already imports `QueryCacheLookupStatus`/`QueryCacheTelemetry` from `./query-cache.js` and defines `FaissSearchTimingSink` — a strict subset of `SimilaritySearchTiming`. | **Zero new files in P1:** define `SimilaritySearchTiming extends FaissSearchTimingSink` in `src/search-index-adapter.ts` (eliminating field duplication), leave the other 6 class-owned declarations in `FaissIndexManager.ts` (5 have zero external importers; `IndexUpdateProgress` is used only by class-importers `KnowledgeBaseServer.ts` and `cli-search-progress.ts`), and rewire the 10 leaf-only importers. |
| The 3 ingestion loops are identical duplicates. | They differ across **7 axes**: concurrency (`mapBounded` vs sequential), `semanticPrecheck` consumption, quiescence (`stat-and-hash` vs Loop 3 `hash-only` vs skipped when `fileHash === null`), `reportLoadProgress` (Loop 1 only), `loaderFailurePaths` guards (Loop 3 skips double-counting `files_skipped`/failures/quarantine yet still logs `load` errors; Loop 2 ignores `loaderFailurePaths` and can double-count Loop 1 failures), chunk-error logging (Loop 3 at `L2446–2453` emits **no** `logger.warn`), and Loop 3's re-hash / `shouldRetryIngest` / `'0'.repeat(64)` sentinel / skip-sidecar-on-null-hash contract (which still pushes to `successfulIndexedFiles`). | P2 extracts a **single-file** `loadAndChunkScannedFile` primitive returning a discriminated union (NOT a 7-flag batch-loop abstraction), leaving each loop's exact policy and Loop 1's two-phase `mapBounded` → sequential in-order reduction plainly visible at the call site. |
| Lines 1257, 1302, 2013, 2190 deletion logs are "stale"; line 1684 is a broad SHA-256 catch. | `FaissStoreAdapter.removeDocuments` (`src/faiss-store-adapter.ts:401–410`) supports native `removeIds` deletion for flat/SQ8 (PR #1404), while `HnswIndexAdapter.removeDocuments` (`src/hnsw-index-adapter.ts:242`) rebuilds in memory without re-embedding. Thus the comments/logs (`L1232,1257,1302,2013,2190`) are imprecise (modified-file/forced/filter updates currently use full rebuild rather than delete+append, with no post-PR-#1404 RFC weighing SQ8 drift/HNSW cost). Line `L1682` is `fsp.readFile(job.indexFilePath)` (`L1684` is `} catch {`); line `L2395–2398` is the broad `calculateSHA256` catch. | Both stay out of this behavior-preserving refactor and are recorded as explicit follow-ups (corrective issue for Loop 2/3 / broad catch / logs; follow-on RFC 025 evaluating delete+append for modified files). |
| Final phase drops `FaissIndexManager.ts` "below 1,500 LOC". | After keeping all three loops' caller logic inline (no 7-flag `ingestScannedFiles`), keeping `L2136–2201` inline (no `evaluateRebuildDeferral`), and keeping `prepareUpdatePlan()` (`L1221–1332`, 89 code LOC) inside `FaissIndexManager.ts`, exact re-summing leaves **~476 verbatim lines (~433 code LOC)** plus **~160–220 lines of helper-call glue** inside `updateIndex()` (`~635–695` total lines, `~560–620` code LOC). Outside `L1131–2820` (`1,033` code LOC baseline), deductions leave `~935–950` code LOC + `~99` (`prepareUpdatePlan`) + `~560–620` (`updateIndex`) = **`~1,594–1,669` non-comment code LOC** (vs `2,542` today). | Set realistic, honest CI ratchets (**`< 1,750` non-comment code LOC** and **`updateIndex() <= 750` AST total lines**, down from `2,542` and `1,690` respectively) instead of forcing contrived abstractions inside P4. Clearing `< 1,500` code LOC / `<= 350` `updateIndex()` lines is noted as achievable later via Follow-Up #1 (retiring Loop 2/3 drift) or extracting `addDocumentsToIndex()`/`similaritySearch()`. |

## Requirements

1. **Behavior-preserving:** No change to indexing semantics, quarantine backoff or `{ modelScoped: true }` scoping (`#1261`), RFC 023 semantic hashing/backfill, quiescence deferral (`forceReindex` vs `freshnessMismatchRebuild` `skipFreshnessManifestWrite` asymmetry), `pending-manifest.json` crash recovery (`#1345`), `indexSymlinkSwapped` ordering, `loadedPersistedGeneration` reload guard (`#1415`), `delegatedToGlobal` guard (`#1229`), deleted-source purge (`#1401/#1417`), orphan sidecar GC (`failedKbs` vs `purgeExcludedKbs`), freshness manifest writes (`complete: failure_count === 0`), or persisted `last-index-update.json` summaries.
2. **Compatibility:**
   - Keep all existing public exports and re-exports of `src/FaissIndexManager.ts` intact (including `progressiveFetchSizes` used by `benchmarks/predicate-pushdown.bench.ts:202,264` and `src/FaissIndexManager.test.ts:5615`, `MigrationRefusedError` used by `src/FaissIndexManager.test.ts:2903`, and the 4 symbols pinned by `FaissIndexManager.boundaries.test.ts`).
   - Keep all `FaissIndexManager` constructor/method signatures unchanged, including `__resetBootstrapForTests` and `__resetMetadataSidecarCacheForTests`.
3. **Downward-only dependencies, lazy providers, and zero cycles:**
   - No extracted `faiss-update-*` module or `search-index-adapter.ts` may import `FaissIndexManager.ts` (even via `import type`) or statically import `embedding-provider` / `embeddings-*`.
   - `faiss-update-commit.ts` must NOT import raw `purgeStaleKbSidecars` or `purgePersistedIndexStore` from `faiss-sidecar-recovery.ts` (it must invoke manager-wrapped callbacks to preserve `withSidecarLock` and cache/generation resets).
   - `src/no-runtime-import-cycles.test.ts` (runtime AND full-graph including `import type` and dynamic `import()`) and `src/non-cli-import-boundary.test.ts` stay green.
   - `node scripts/verify-lazy-imports.mjs` is wired into **both** `package.json` `check:fast` (run by CI `quality` job in `.github/workflows/test.yml`) **and** `check` (which duplicates `check:fast`'s command list rather than calling it) starting in P2 so transitive provider leaks are blocked permanently.
4. **Strict sequential delivery:** Four ordered, small, independently revertable PRs (`P1 → P2 → P3 → P4`), each gated on its adjacent predecessor reaching `origin/main`. Splitting scan/semantic extraction (`P3`) from commit/recovery extraction (`P4`) shrinks PR diff size and isolates crash-recovery rollback blast radius.
5. **No speculative behavioral changes:** Do not change Loop 2/3 semantics, do not enforce `assertWriteLockHeld` inside `updateIndex()`/`atomicSave()` (empirically `src/FaissIndexManager.test.ts` has 110 live `updateIndex(` calls + 2 comment/string hits vs only 3 `withWriteLock` references), and do not remove existing re-exports inside P1–P4.

### Non-Goals

- Extracting `addDocumentsToIndex()` (184 lines) or `similaritySearch()` (238 lines) — already extracted pure helpers in PR #1407.
- Changing `resolveFaissStoreForPersistence(faissIndex: unknown)` in `src/faiss-persistence.ts` or removing the `markIndexMutated` closure from `purgeDeletedSourceVectors()`.
- Pruning the 8 re-exports with zero `src/` production importers (`package.json` defines no `exports`/`types` map, and 2 of the 8 have benchmark/test consumers).
- Cleaning up unused imports `buildChunkDocuments` (`L13`) and `activeFileExists` (`L46`) unless incidentally removed by import trimming in P3/P4.
- Deduplicating `canonicalProcessFromArgv` against `write-lock.ts:233` `canonicalProcessKind()` (different matching semantics on `kb` vs `cli.ts`/`cli.mjs`).

### Tracked Follow-Ups (Outside This Behavior-Preserving RFC)

1. **Corrective issue — Loop 2/3 drift & broad SHA-256 catch:** Audit Loop 3 reachability (`src/FaissIndexManager.test.ts:2594,4132`, plus `purgedDeletedChunks > 0 && totalVectors() === 0` at `L2349–2360`), fix `L2395–2398` broad `calculateSHA256` catch, `'0'.repeat(64)` sentinel / `fileHash === null` quiescence skip, silent chunk error (`L2446–2453`), and Loop 2 double-counting/sequential execution/`reportLoadProgress`.
2. **Follow-on RFC 025 — Modified-file delete+append vs full rebuild:** Evaluate `removeDocuments` + `addDocumentsToIndex` against SQ8 quantizer drift, HNSW `O(remaining)` rebuild cost, and crash atomicity; update imprecise `"FAISS deletion is unsupported"` comments/logs (`L1232,1257,1302,2013,2190`) once decided.
3. **Small cleanup issue — `PENDING_SIDECAR_COMMIT_FILENAME` duplication:** Import the existing export from `src/pending-sidecar-commit.ts:13` in `src/cli-backup.ts:14` and `src/cli-restore.ts:16`.
4. **Small hardening issue — `assertWriteLockHeld` on `updateIndex()` / `atomicSave()`:** Extend P4's `assertWriteLockHeld` export from `src/write-lock.ts` to `updateIndex()`/`atomicSave()` after auditing unlocked test call sites (160 `updateIndex(` lines across `src/` and `tests/`).

## Design

### Target Module Architecture

All new/updated modules sit in `src/` with strict downward-only dependencies (zero `FaissIndexManager` edges, zero static embedding-provider edges, zero full-graph cycles):

```
  10 leaf-only consumers (search-core, cli-doctor-types, cli-search-format, ...)
        │
        ▼ (zero edge to FaissIndexManager)
  faiss-neighbor-context.ts       (existing — SearchResultDocument, NeighborContext*, MAX_*)
  faiss-index-update-summary.ts   (existing — IndexUpdateSummary*, createNeverRunIndexUpdateSummary)
  search-index-adapter.ts         (existing, extended in P1 — SimilaritySearchTiming extends FaissSearchTimingSink)

  FaissIndexManager.ts            (orchestrator; < 1,750 code LOC, updateIndex() <= 750 lines after P4)
    ├── faiss-update-reporter.ts  (NEW in P2 — narrow summary/quarantine/progress/deferral role helpers + scan types)
    ├── faiss-update-ingest.ts    (NEW in P2 — single-file loadAndChunkScannedFile, stillMatchesScan,
    │                                          changedDuringScanWarning, classifyManifestUpdate)
    ├── faiss-update-scan.ts      (NEW in P3 — KB discovery, totalFileCount, scan/quiescence, classify,
    │                                          RFC 023 semanticPrecheck + semanticBackfill)
    ├── faiss-update-commit.ts    (NEW in P4 — commit/recover orchestration for pending-manifest.json,
    │                                          cleanupOrphanSidecars, finalizeFreshnessAndBackfill)
    └── existing faiss-*.ts       (unchanged)
```

**Explicit ownership of `pending-manifest.json`, `semantic-backfill.json`, and recovery state:**
- `src/pending-sidecar-commit.ts`: journal schema, owner liveness, and atomic read/write/clear primitives (unchanged).
- `src/faiss-sidecar-recovery.ts`: stale per-KB sidecar purge, persisted-store purge, and `semantic-backfill.json` format/IO (`readSemanticBackfillRecord`, `writeSemanticBackfillDone`, unchanged).
- `src/faiss-update-commit.ts` (P4): **single orchestration owner** for the save+sidecar commit transaction (`commitIndexAndSidecars`) AND startup recovery (`recoverPendingSidecarCommit`), plus two separate post-commit functions (`cleanupOrphanSidecars` and `finalizeFreshnessAndBackfill`, sole caller of runtime `writeSemanticBackfillDone`).
- `src/FaissIndexManager.ts`: retains `this.faissIndex`, `this.loadedPersistedGeneration`, `this.metadataSidecarCache`, `this.metadataSidecarMissingLogged`, `this.hasViewDocumentsCache`, `this.neighborIdentityCache`, `readSemanticBackfillRecord()` wrapper (`L652–657`), `prepareUpdatePlan()` (`L1221–1332`), `addDocumentsToIndex()`, `purgeDeletedSourceVectors()`, `atomicSave()`, and inline deferral/delegation (`L2136–2201`).

**Verified module dependency table (zero transitive import of `FaissIndexManager`, `embedding-provider`, or `embeddings-*`):**

| Module | Local / builtin imports |
| --- | --- |
| `search-index-adapter.ts` (P1) | `type` only: `@langchain/core/documents`, `query-cache.js` (unchanged) |
| `faiss-update-reporter.ts` (P2) | `path`, `canonical-log.js`, `error-utils.js`, `faiss-index-update-summary.js`, `ingest-quarantine.js`, `logger.js`, `secret-scanner.js`, `type` from `model-id.js` (`IndexUpdateProgress` is defined here and re-exported by `FaissIndexManager.ts`) |
| `faiss-update-ingest.ts` (P2) | `fs/promises`, `@langchain/core/documents`, `error-utils.js`, `faiss-index-update-summary.js`, `file-ingest.js`, `file-utils.js`, `loaders.js`, `logger.js`, `type` from `faiss-update-reporter.js` |
| `faiss-update-scan.ts` (P3) | `fs/promises`, `path`, `@langchain/core/documents`, `bounded-concurrency.js`, `config/contextual-preface.js`, `config/ingest.js`, `config/paths.js`, `config/retrieval.js`, `deleted-sources.js`, `error-utils.js`, `faiss-index-update-summary.js`, `file-ingest.js`, `file-utils.js`, `ingest-quarantine.js`, `kb-fs.js`, `loaders.js`, `logger.js`, `type` from `search-index-adapter.js`, `faiss-update-ingest.js`, `faiss-update-reporter.js` (`readSemanticBackfillRecord` passed from `FaissIndexManager` or imported from `faiss-sidecar-recovery.js` — this design passes `semanticRecord` in from `FaissIndexManager.readSemanticBackfillRecord()` so `faiss-update-scan.ts` needs no `faiss-sidecar-recovery.js` import) |
| `faiss-update-commit.ts` (P4) | `fs/promises`, `bounded-concurrency.js`, `config/retrieval.js` (`FRONTMATTER_EXTRAS_WIRE_VISIBLE`), `deleted-sources.js`, `error-utils.js`, `faiss-sidecar-recovery.js` (runtime `writeSemanticBackfillDone` + `type SidecarPurgeReason`, `type PersistedStorePurgeReason`; boundary-pinned to **forbid** `purgeStaleKbSidecars` / `purgePersistedIndexStore`), `file-ingest.js`, `freshness-manifest.js`, `logger.js`, `pending-sidecar-commit.js`, `write-lock.js` (`assertWriteLockHeld`), `type` from `search-index-adapter.js`, `type` from `faiss-update-reporter.js`, `type` (`DiscoveredKbEntry`) from `faiss-update-scan.js`, `type` (`IndexUpdateFailureSummary`) from `faiss-index-update-summary.js` |

### P1 — Decouple Leaf-Only Importers via `search-index-adapter.ts`

1. In `src/search-index-adapter.ts`, extend `FaissSearchTimingSink` into `SimilaritySearchTiming` (moving `L270–291` from `FaissIndexManager.ts`).
2. Import and re-export `type { SimilaritySearchTiming }` from `src/search-index-adapter.js` inside `src/FaissIndexManager.ts` (a separate `import type` is required because `FaissIndexManager.ts:2880` still references `SimilaritySearchTiming` locally), and prune the now-unused `QueryCacheLookupStatus` and `QueryCacheTelemetry` type imports at `src/FaissIndexManager.ts:99` for hygiene (`eslint.config.js:39` sets `@typescript-eslint/no-unused-vars` to `'off'`, so this is cleanliness rather than a lint failure).
3. Rewire the **10 leaf-only production importers** so none import `FaissIndexManager.ts`:
   - `src/search-core.ts`, `src/advanced-retrieval.ts`, `src/cli-search-args.ts`, `src/mcp-retrieve-results.ts` → `./faiss-neighbor-context.js`
   - `src/cli-doctor-types.ts`, `src/cli-doctor-index-update.ts` → `./faiss-index-update-summary.js`
   - `src/cli-search-format.ts`, `src/cli-search-telemetry.ts` → `./search-index-adapter.js`
   - `src/mcp-retrieve-hybrid.ts`, `src/mcp-retrieve-knowledge.ts` → `./faiss-neighbor-context.js` + `./search-index-adapter.js`
4. Leave the other 6 declarations (`DEFAULT_REBUILD_PROGRESS_INTERVAL_FILES`, `FaissIndexManagerOptions`, `IndexUpdateProgress`, `UpdateIndexOptions`, `InitializeOptions`, `SimilaritySearchOptions`) and private `totalFileCount` (`L216–220`) in `FaissIndexManager.ts`.
5. Upgrade `src/FaissIndexManager.boundaries.test.ts`:
   - Replace naive `localImports()` with comment-stripping, clause-aware edge extraction (matching `isClauseTypeOnly` and `resolveSpecifier` in `src/no-runtime-import-cycles.test.ts`, covering `../`, dynamic `import()`, `require()`, and bare `import`).
   - Add `'search-index-adapter'` to `EXTRACTED_MODULES` and assert zero runtime local imports.
   - Add a repo-wide guard (skipping `NON_PRODUCTION_DIRS` = `e2e`, `__fixtures__`, `__property-tests__`) asserting **zero leaf-only production importers** of `FaissIndexManager.ts`: resolve specifiers to `src/FaissIndexManager.ts` (handles `../`), and aggregate imported bindings **per file across ALL value and `import type` clauses** (required because `KnowledgeBaseServer.ts:12–13` and `ask-core.ts:1–2` split imports across two statements, and 7 files use `import type { FaissIndexManager }`). Every file importing `FaissIndexManager.ts` must import the `FaissIndexManager` binding itself.

### P2 — Narrow Update Helpers, Single-File Ingestion Primitive, and CI Lazy-Import Gate

1. Add `src/faiss-update-reporter.ts` (~160–180 lines):
   - Shared data interfaces: `ScannedFileRef`, `IndexableScan`, `IngestedFileEntry` (`fileHash: string | null`), `MetadataOnlyFileUpdate`, `IndexUpdateProgress` (moved from `FaissIndexManager.ts:228–251` and re-exported from `FaissIndexManager.ts`).
   - `canonicalProcessFromArgv()` (moved from `FaissIndexManager.ts:189–191`).
   - `createRunSummaryRecorder(modelId, scope, startedAtMs)`: returns `{ summary, recordFailure, recordWarning }` (keep strictly thin — do not wrap scalar `summary` fields in getters/setters).
   - `createQuarantineReporter(modelId, snapshot)`: returns `{ recordFailure, recordSuccess }` (preserves `IngestSecretDetectedError` canonical log emission and `{ modelScoped?: boolean }`).
   - `createUpdateProgressEmitter(opts)`: returns `{ emit, reportScan, reportLoad, reportIndexed, getProcessedFiles }`.
   - `createDeferredPathTracker(refreshQuiesceMs, recordWarning, summary)`: returns `{ deferredPaths: Set<string>, recordDeferred(filePath, warning) }` (deduplicates across scan + Loops 1–3 via `deferredPaths.has(filePath)`).
   - Keep two distinctly named locals in `updateIndex()`:
     - `let hasPendingSave = false` (renamed from local `indexMutated`: *post-insert/purge mutation requiring `atomicSave()`*; never set solely when `this.faissIndex = null`).
     - `summary.index_mutated` (*pre-mutation rollback guard*: set synchronously right before clearing `this.faissIndex = null` in `prepareUpdatePlan()`/`requiresFullRebuild`, or *inside* `purgeDeletedSourceVectors()` / `addDocumentsToIndex()` via their `markIndexMutated` / `onMutating` callbacks at `L2300,2312,2489`; reset only on deferral/rollback; checked in `catch` when `!summary.saved`).

2. Add `src/faiss-update-ingest.ts` (~250–290 lines):
   ```ts
   export type QuiescenceCheck =
     | { mode: 'none' }
     | { mode: 'stat-and-hash'; refreshQuiesceMs: number; fileSize: number; mtimeMs: number; fileHash: string }
     | { mode: 'hash-only'; refreshQuiesceMs: number; fileHash: string };

   export type LoadAndChunkResult =
     | { kind: 'ok'; documents: Document[]; semanticHash: string | undefined }
     | { kind: 'deferred'; warning: IndexUpdateWarningSummary }
     | { kind: 'error'; phase: 'load' | 'indexing'; error: unknown };

   export function changedDuringScanWarning(
     relativePath: string,
     refreshQuiesceMs: number,
   ): IndexUpdateWarningSummary;

   export async function stillMatchesScan(scan: {
     filePath: string;
     relativePath: string;
     fileHash: string;
     fileSize: number;
     mtimeMs: number;
   }, refreshQuiesceMs: number): Promise<IndexUpdateWarningSummary | null>;

   export async function loadAndChunkScannedFile(
     scan: Pick<IndexableScan, 'knowledgeBaseName' | 'filePath' | 'relativePath'>,
     opts: {
       quiescence: QuiescenceCheck;
       // Mutable Map: consumed entries are .delete()d so prechecked bodies do not stay pinned in RAM.
       preloadedContent?: Map<string, { content: string }>;
     },
   ): Promise<LoadAndChunkResult>;

   export interface ManifestClassification {
     requiresFullRebuild: boolean;
     changedEntry?: IngestedFileEntry;
     metadataOnlyEntry?: MetadataOnlyFileUpdate;
     healEmptyEntry?: MetadataOnlyFileUpdate; // pushed unconditionally even when requiresFullRebuild is true (L2044–2054)
   }

   export async function classifyManifestUpdate(
     scan: IndexableScan,
     documents: Document[],
     semanticHash: string | undefined,
     opts: {
       rebuildFromEmptyIndex: boolean;
       forceReindex: boolean;
       isHealed: boolean;
       fileHasCommittedVectors: (scan: IndexableScan) => boolean;
     },
   ): Promise<ManifestClassification>;
   ```
   - `loadAndChunkScannedFile` still runs quiescence verification **even on `preloadedContent` hits** (`L1925–1928`).
   - **Call-site preservation rules (explicit in `updateIndex()`):**
     - **Loop 1 (extraction):** Two-phase — `mapBounded(extractionQueue, fsConcurrency, ...)` invokes `loadAndChunkScannedFile` (`preloadedContent: semanticPrecheck`, `stat-and-hash`); **then** a sequential `for` loop in input order updates `requiresFullRebuild ||= classification.requiresFullRebuild`, gates `changedEntry` / `metadataOnlyEntry` pushes on the **sticky run-level `!requiresFullRebuild`**, pushes `healEmptyEntry` unconditionally (`L2044–2054`), records failures/deferrals, increments `summary.chunks_attempted`, and calls `progress.reportLoad`.
     - **Loop 2 (full rebuild):** Sequential loop over `indexableScans` calling `loadAndChunkScannedFile` (`stat-and-hash`), preserving `deferredCountBeforeFullRebuild` rollback and existing `indexableScans` behavior.
     - **Loop 3 (fallback build):** Sequential loop explicitly keeping `deferredPaths.has(filePath)`, `calculateSHA256` broad catch (`L2395–2398`), `shouldRetryIngest`, `fileHash === null` → `{ mode: 'none' }` quiescence + `'0'.repeat(64)` manifest sentinel + skipping sidecar writes while still pushing `successfulIndexedFiles`, `!loaderFailurePaths.has(filePath)` failure-count guard, `logger.warn` on `load` error even when already failed, and **no** `logger.warn` on chunk error (`L2446–2453`).

3. **Doc anchor & CI lazy-import gate in P2:**
   - Update `docs/cli-json-contracts.md:2256` from `src/FaissIndexManager.ts:3029` to symbol anchor `src/FaissIndexManager.ts::FaissIndexManager.similaritySearch` (preventing `RANGE_EXCEEDS_FILE` failure in `docs:check-anchors --strict` as soon as P2 shrinks `FaissIndexManager.ts`).
   - Append `&& node scripts/verify-lazy-imports.mjs` to **both** `package.json` `check:fast` (already runs after `npm run build` in `.github/workflows/test.yml` `quality` job) **and** `package.json` `check` (which duplicates `check:fast`'s command list rather than invoking it) so transitive lazy-import protection is enforced on every PR and full local check.
4. **Tests & gate (P2):**
   - Add hermetic (safe for Jest `parallel`) `src/faiss-update-reporter.test.ts` and `src/faiss-update-ingest.test.ts` covering: `fsConcurrency > 1` determinism (input-order `failures[]` truncation, `changedFileDocuments`, `reportLoad`), `preloadedContent` `.delete()` + post-precheck deferral, `stat-and-hash`/`hash-only`/`none` modes, `classifyManifestUpdate` (incl. sticky `requiresFullRebuild` + unconditional `healPaths` empty-doc push), `hasPendingSave` vs `summary.index_mutated`, `IngestSecretDetectedError` canonical log, `{ modelScoped: true }` forwarding, `getProcessedFiles()`, and `recordDeferred` dedup.
   - Add `'faiss-update-reporter'` and `'faiss-update-ingest'` to `EXTRACTED_MODULES` in `src/FaissIndexManager.boundaries.test.ts`.
   - Verification gate: `npm run check:fast && npm run test:coverage && npm run test:chaos` (`check:fast` already runs build, lint, `typecheck:tests`, docs checks, and `verify-lazy-imports.mjs`; `test:chaos` is nightly-only in CI, so record its manual execution in the PR body).

### P3 — Extract Scan/Classification/RFC-023 Precheck & Backfill and `prepareUpdatePlan`

1. Add **`src/faiss-update-scan.ts`** (~410–440 lines) with complete TypeScript contracts:
   ```ts
   export interface DiscoveredKbEntry {
     knowledgeBaseName: string;
     knowledgeBasePath: string;
     filePaths: string[];
   }
   export interface EnumerationResult {
     knowledgeBaseFiles: DiscoveredKbEntry[];
     totalFiles: number;
     failedKbs: Set<string>;
     purgeExcludedKbs: Set<string>;
     // Preserves full failure_count (even past MAX_INDEX_UPDATE_FAILURES) and custom phase:'enumeration' + failure.code.
     enumerationFailureCount: number;
     enumerationFailures: IndexUpdateFailureSummary[];
   }
   export async function discoverAndEnumerateKbs(
     scopedKnowledgeBase: string | undefined,
   ): Promise<EnumerationResult>;

   export interface ScanClassifyInput {
     knowledgeBaseFiles: readonly DiscoveredKbEntry[];
     modelId: string;
     fsConcurrency: number;
     refreshQuiesceMs: number;
     forceReindex: boolean;
     rebuildFromEmptyIndex: boolean;
     // Distinct from empty iterable: fileHasCommittedVectors returns true when !hasLoadedIndex (L1711).
     hasLoadedIndex: boolean;
     docstoreEntries: () => Iterable<[string, Document]>;
     semanticBackfillDone: ReadonlySet<string>;
     quarantineSnapshot: IngestQuarantineSnapshot;
     quarantine: QuarantineReporter;
     progress: Pick<UpdateProgressEmitter, 'reportScan' | 'reportLoad'>;
     summary: Pick<IndexUpdateSummary, 'files_scanned' | 'files_skipped' | 'files_changed' | 'files_unchanged'>;
     recordFailure: (relativePath: string | null, phase: IndexUpdateFailureSummary['phase'], error: unknown) => void;
     recordDeferred: (filePath: string, warning: IndexUpdateWarningSummary) => void;
   }
   export interface ScanClassifyResult {
     anyFileProcessed: boolean;
     indexableScans: IndexableScan[];
     extractionJobs: IndexableScan[];
     healPaths: Set<string>;
     loaderFailurePaths: Set<string>;
     semanticBackfillKbs: Set<string>;
     semanticBackfillScans: IndexableScan[];
     // Shared lazy O(ntotal) cache reused by Loop 1's classifyManifestUpdate so docstore is scanned at most once.
     fileHasCommittedVectors: (scan: IndexableScan) => boolean;
   }
   export async function scanAndClassifyKbFiles(input: ScanClassifyInput): Promise<ScanClassifyResult>;

   export interface SemanticPrecheckResult {
     extractionQueue: IndexableScan[];
     semanticPrecheck: Map<string, { content: string }>;
     metadataOnlyFileUpdates: MetadataOnlyFileUpdate[];
     skippedFilePaths: string[]; // caller adjusts files_changed/files_unchanged, logs RFC 023 info, emits reportLoad
   }
   export async function runSemanticPrecheck(
     extractionJobs: readonly IndexableScan[],
     healPaths: ReadonlySet<string>,
     opts: { fsConcurrency: number; refreshQuiesceMs: number; enabled: boolean },
   ): Promise<SemanticPrecheckResult>;

   export interface SemanticBackfillResult {
     metadataOnlyFileUpdates: MetadataOnlyFileUpdate[];
     semanticBackfillIncomplete: boolean;
   }
   export async function runSemanticBackfill(
     semanticBackfillScans: readonly IndexableScan[],
     opts: { fsConcurrency: number; refreshQuiesceMs: number },
   ): Promise<SemanticBackfillResult>;
   ```
   - Also exports `totalFileCount` (moved from `FaissIndexManager.ts:216–220`).
   - Preserves scan-phase warning wording (`size or mtime changed`, `L1672`) separately from `changedDuringScanWarning` (`size, mtime, or hash changed`, `L1353–1359`).
   - `runSemanticBackfill` stays guarded by `!isContextualRetrievalEnabled()` and passes `{ generateContextualPrefaces: false, enforceSecretScan: false }`.
2. Extract **`prepareUpdatePlan(specificKnowledgeBase, opts, markIndexMutated)`** as a private method on `FaissIndexManager` (`L1221–1332`, zero 5-callback bag):
   - **Return contract:** returns `{ scopedKnowledgeBase, hadActiveIndexBeforeForce, shouldPurgePersistedIndexIfEmpty, rebuildReason, freshnessMismatchRebuild, skipFreshnessManifestWrite }` (and sets `runSummary.scope`); the caller copies these fields into mutable locals because `L2145/2164/2354–2355` reassign them later.
   - **Critical invariant:** `markIndexMutated()` MUST run synchronously right before each `this.faissIndex = null` (`L1251`, `L1295`), so any later throw (including `purgeStaleSidecars()` at `L1315` and `fsp.readdir` at `L1334`) triggers `reloadPersistedIndex()` in `updateIndex()`'s `catch`. Earlier read-only checks (`resolveActiveIndexFilePath()` at `L1250`, `fsp.stat()` at `L1278`, and `checkFreshnessManifest()` at `L1283`) stay *before* `markIndexMutated()` — the index has not been cleared yet, so no reload is needed if they fail.
3. Keep `L2136–2201` (non-quiescent deferral + scoped→global delegation) **inline** inside `updateIndex()` (no trivial `evaluateRebuildDeferral` tag-union helper).
4. Add hermetic `src/faiss-update-scan.test.ts`, add `'faiss-update-scan'` to `EXTRACTED_MODULES`, and run `npm run check:fast && npm run test:coverage && npm run test:chaos`.

### P4 — Extract Commit/Recovery Protocol, Lock Guard, Comment Cleanup, and Ratchets

1. Export `isWriteLockHeld(resource: string): boolean` and `assertWriteLockHeld(resource: string): void` from `src/write-lock.ts` backed by the existing `heldWriteLocks` `AsyncLocalStorage` (`src/write-lock.ts:47,101–103`).
2. Add **`src/faiss-update-commit.ts`** (~250–270 lines) with complete contracts and **explicit lock contracts on every exported entry point**:
   - **Lock precondition for all 4 exported functions:** caller **MUST** hold `withWriteLock(modelDir)` and **MUST NOT** hold `withSidecarLock` (`withSidecarLock` at `src/write-lock.ts:263` has no `AsyncLocalStorage` re-entrancy guard; `writeSidecarHashes`/`writeChunkManifests`/`removeOrphanSidecars` acquire it internally, and nesting stalls across retries before failing open at `L272–281` and losing serialization).
   ```ts
   export interface PendingCommitRecoveryCallbacks {
     resolveActiveIndexFilePath: () => Promise<string | null>;
     // Must invoke manager wrappers (withSidecarLock + loadedPersistedGeneration/cache resets), NOT raw helpers.
     purgePersistedIndexStore: (reason: PersistedStorePurgeReason) => Promise<void>;
     purgeStaleSidecars: (reason: SidecarPurgeReason) => Promise<void>;
   }
   // Calls assertWriteLockHeld(modelDir) at entry (sole prod caller FaissIndexManager.ts:481 holds withWriteLock).
   export async function recoverPendingSidecarCommit(
     modelDir: string,
     modelId: string,
     callbacks: PendingCommitRecoveryCallbacks,
   ): Promise<void>;

   export interface CommitIndexAndSidecarsInput {
     modelDir: string;
     modelId: string;
     hasPendingSave: boolean;
     hasLiveIndex: boolean;
     pendingHashWrites: Array<{ path: string; hash: string }>;
     pendingChunkManifestWrites: Array<{ path: string; manifest: ChunkManifest }>;
     successfulIndexedFiles: Array<{ knowledgeBasePath: string; relativePath: string }>;
     processedFiles: number;
     totalFiles: number;
   }
   export interface CommitIndexAndSidecarsCallbacks {
     atomicSave: (opts: { onCommitted?: () => Promise<void> }) => Promise<void>;
     refreshMetadataSidecar: () => Promise<void>;
     emitProgress: UpdateProgressEmitter['emit'];
     recordFailure: (relativePath: string | null, phase: IndexUpdateFailureSummary['phase'], error: unknown) => void;
     recordQuarantineSuccess: (kbPath: string, relativePath: string) => Promise<void>;
     // MUST mutate runSummary.saved = true immediately after atomicSave resolves and BEFORE sidecar writes run,
     // so a sidecarError throw never triggers a spurious reloadPersistedIndex() rollback.
     onSaved: () => void;
     onSidecarsWritten: (written: boolean) => void;
   }
   export async function commitIndexAndSidecars(
     input: CommitIndexAndSidecarsInput,
     callbacks: CommitIndexAndSidecarsCallbacks,
   ): Promise<void>;

   export async function cleanupOrphanSidecars(
     knowledgeBaseFiles: readonly DiscoveredKbEntry[],
     failedKbs: ReadonlySet<string>, // NOT purgeExcludedKbs
     adapter: SearchIndexAdapter | null,
     fsConcurrency: number,
   ): Promise<void>;

   export interface FinalizeFreshnessAndBackfillInput {
     modelDir: string;
     modelId: string;
     hasIndex: boolean;
     shouldPurgePersistedIndexIfEmpty: boolean;
     forceReindex: boolean;
     rebuildReason: PersistedStorePurgeReason;
     skipFreshnessManifestWrite: boolean;
     failureCount: number;
     semanticBackfillDone: ReadonlySet<string>;
     semanticBackfillKbs: ReadonlySet<string>;
     semanticFlagMatches: boolean;
     semanticBackfillIncomplete: boolean;
     deferredNonQuiescentCount: number;
     processedFiles: number;
     totalFiles: number;
   }
   export interface FinalizeFreshnessAndBackfillCallbacks {
     resolveActiveIndexFilePath: () => Promise<string | null>;
     purgePersistedIndexStore: (reason: PersistedStorePurgeReason) => Promise<void>;
     emitProgress: UpdateProgressEmitter['emit'];
   }
   // Sole caller of runtime writeSemanticBackfillDone (uses FRONTMATTER_EXTRAS_WIRE_VISIBLE).
   export async function finalizeFreshnessAndBackfill(
     input: FinalizeFreshnessAndBackfillInput,
     callbacks: FinalizeFreshnessAndBackfillCallbacks,
   ): Promise<void>;
   ```
   - Exact `#1345` ordering inside `commitIndexAndSidecars`: `save-started` manifest → `atomicSave({ onCommitted })` setting `indexSymlinkSwapped = true` **before** `save-complete` write → `callbacks.onSaved()` immediately after `atomicSave()` resolves (never inside `onCommitted`, because `loadedPersistedGeneration` updates after `onCommitted` returns!) → `finally` clears manifest only if `!faissStoreCommitted && shouldPersistPendingSidecarCommit && !indexSymlinkSwapped` → `writeSidecarHashes` + `writeChunkManifests` → best-effort `refreshMetadataSidecar()` → `callbacks.onSidecarsWritten(...)` → quarantine clearing → `clearPendingSidecarCommitManifest`.
   - Remove the redundant 5-line private wrapper `FaissIndexManager.writeSemanticBackfillDone` (`L659–664`). Keep `readSemanticBackfillRecord` wrapper (`L652–657`).
   - Clean up stale `withWriteLock` comments at `src/FaissIndexManager.ts:888–890,896–898` (note 27 live call sites across `src/`, 0 directly in `cli.ts`, referencing Follow-Up #4 for `updateIndex()`/`atomicSave()` runtime enforcement).
   - Expand `src/FaissIndexManager.boundaries.test.ts` to:
     - Pin `'faiss-update-commit'` in `EXTRACTED_MODULES`, and **forbid** importing `purgeStaleKbSidecars` or `purgePersistedIndexStore` from `./faiss-sidecar-recovery.js`.
     - Add AST-based ratchets using `ts.createSourceFile` AST/comment ranges (existing `typescript` `devDependency`; do **not** use raw `ts.createScanner(..., true)`, which mis-parses backticks inside JSDoc `L1127` as template literals):
       - `FaissIndexManager.ts` non-comment, non-blank code LOC `< 1,750` (baseline: `2,542`; expected: `~1,594–1,669`).
       - `FaissIndexManager.updateIndex` method span (signature to closing brace) `<= 750` lines (baseline: `1,690`; expected: `~635–695`).
   - Add hermetic `src/faiss-update-commit.test.ts` (wrapping `recoverPendingSidecarCommit` calls in `withWriteLock` and asserting unlocked calls throw; post-swap `save-complete` failure keeping `save-started` and `onSaved` uncalled; `sidecarError` calling `onSaved` before throwing so rollback is skipped; `cleanupOrphanSidecars` excluding `failedKbs` not `purgeExcludedKbs`; `finalizeFreshnessAndBackfill` guards) + regression tests for `forceReindex` vs `freshnessMismatchRebuild` deferral, `delegatedToGlobal` on nested throw, and `{ modelScoped: true }` on both insert paths.
   - Note: `jest.doMock('./pending-sidecar-commit.js', ...)` (`src/FaissIndexManager.test.ts:3085`) and the other 4 `jest.doMock` sites (`L1336,1910,2078,6788`) all use `jest.resetModules()` before `await import('./FaissIndexManager.js')`, so extracted modules remain intercepted.
   - Verification gate: `npm run check && npm run test:chaos` (`npm run check` runs the same command list as `check:fast` — including `verify-lazy-imports.mjs` — plus `test:coverage`; record `test:chaos` in the PR body).

### Honest Line-Count Budget (Re-summed After Consensus Attack at `9800f7f`)

| Region of `src/FaissIndexManager.ts` | Today (code LOC) | After P4 (est. code LOC) |
| --- | ---: | ---: |
| Outside `L1131–2820` (imports, re-exports, types, `initialize`, load/save, `addDocumentsToIndex`, `purgeDeletedSourceVectors`, `similaritySearch`, tail) | 1,033 | ~935–950 (`canonicalProcessFromArgv` −3, `totalFileCount` −5, `IndexUpdateProgress` −24, `SimilaritySearchTiming` −13 code, `recoverPendingSidecarCommit` −32 net, `writeSemanticBackfillDone` −6, imports net ~0 to −15) |
| `prepareUpdatePlan()` (`L1221–1332` + sig/return) | (inside `updateIndex`) | ~99 |
| `updateIndex()` verbatim-staying blocks (loops 1–3 caller logic, `L2136–2201` deferral, `addDocumentsToIndex` × 2 + catches, `catch`/`finally`) + ~160–220 lines helper-call glue | 1,509 | ~560–620 (~635–695 total lines incl. comments/blanks) |
| **Non-comment, non-blank code LOC** | **2,542** | **~1,594–1,669** (−34% to −37%; **clears `< 1,750` code LOC** and `updateIndex() <= 750` total lines) |

*(Note: Total lines including comments/blanks drop from `3,218` to roughly `~2,000–2,100`. Reaching `< 1,500` code LOC or `<= 350` lines on `updateIndex()` without contrived flag bags requires Follow-Up #1 — retiring/unifying Loop 2 and Loop 3 drift — or extracting `addDocumentsToIndex()`/`similaritySearch()`, both intentionally deferred out of this behavior-preserving refactor.)*

## Ordered Phase Plan

Strictly linear (`P1 → P2 → P3 → P4`), no DAG edges, no cycles, each PR merges to `main` before the next begins:

| Phase | `dependsOn` | Scope | Testable Outcome |
| --- | --- | --- | --- |
| **P1** | `[]` | Define `SimilaritySearchTiming extends FaissSearchTimingSink` in `src/search-index-adapter.ts`; re-export from `FaissIndexManager.ts` and prune unused `QueryCache*` imports (`L99`); rewire the 10 leaf-only production importers (`search-core.ts`, `cli-doctor-types.ts`, `advanced-retrieval.ts`, `cli-doctor-index-update.ts`, `cli-search-args.ts`, `cli-search-format.ts`, `cli-search-telemetry.ts`, `mcp-retrieve-hybrid.ts`, `mcp-retrieve-knowledge.ts`, `mcp-retrieve-results.ts`); upgrade `FaissIndexManager.boundaries.test.ts` with clause-aware `resolveSpecifier` checks and per-file repo-wide guard against leaf-only `FaissIndexManager` importers. | Zero leaf-only production importers of `FaissIndexManager.ts` remain; `npm run check:fast && npm test` passes. |
| **P2** | `["P1"]` | Add `src/faiss-update-reporter.ts` (narrow role helpers incl. `getProcessedFiles`, `recordDeferred`, `IndexUpdateProgress` re-exported from `FaissIndexManager.ts`, `canonicalProcessFromArgv`) and `src/faiss-update-ingest.ts` (`loadAndChunkScannedFile`, `stillMatchesScan`, `changedDuringScanWarning`, `classifyManifestUpdate`); split `hasPendingSave` vs `summary.index_mutated`; replace the 3 inline load/quiescence/chunk cores preserving all 7 asymmetries, Loop 1 two-phase reduction, and sticky `requiresFullRebuild`; convert `docs/cli-json-contracts.md:2256` to symbol anchor; wire `node scripts/verify-lazy-imports.mjs` into both `package.json` `check:fast` and `check`; add unit tests + boundary entries. | `updateIndex()` drops ~320–360 lines; `docs:check-anchors --strict` and `verify-lazy-imports.mjs` pass; `npm run check:fast && npm run test:coverage && npm run test:chaos` passes. |
| **P3** | `["P2"]` | Add `src/faiss-update-scan.ts` (`totalFileCount`, `discoverAndEnumerateKbs`, `scanAndClassifyKbFiles`, `runSemanticPrecheck`, `runSemanticBackfill`) with the full typed contracts above; extract private `prepareUpdatePlan` on `FaissIndexManager` calling `markIndexMutated()` synchronously before clearing `faissIndex`; keep `L2136–2201` inline; add unit tests + boundary entry. | `updateIndex()` drops another ~550–620 lines with zero new runtime/full-graph cycles; `npm run check:fast && npm run test:coverage && npm run test:chaos` passes. |
| **P4** | `["P3"]` | Export `isWriteLockHeld` / `assertWriteLockHeld` from `src/write-lock.ts`; add `src/faiss-update-commit.ts` (`recoverPendingSidecarCommit` asserting lock, `commitIndexAndSidecars` with `onSaved` before sidecars, `cleanupOrphanSidecars`, `finalizeFreshnessAndBackfill`) with explicit `withWriteLock` / no-`withSidecarLock` preconditions; remove dead `writeSemanticBackfillDone` wrapper (`L659–664`); clean up stale `L888–898` lock comments; forbid raw `purge*` imports in `faiss-update-commit.ts`; add `ts.createSourceFile` AST-based `< 1,750` code LOC and `updateIndex() <= 750` ratchets + unit/regression tests. | `FaissIndexManager.ts` is `< 1,750` non-comment code LOC and `updateIndex()` is `<= 750` lines (AST span); `npm run check && npm run test:chaos` passes. |

## Files to Change

- **RFC PR (this document only — no implementation code):**
  - `docs/rfcs/024-faiss-index-manager-update-decomposition.md`
- **P1:** `src/search-index-adapter.ts`, `src/FaissIndexManager.ts`, `src/search-core.ts`, `src/cli-doctor-types.ts`, `src/advanced-retrieval.ts`, `src/cli-doctor-index-update.ts`, `src/cli-search-args.ts`, `src/cli-search-format.ts`, `src/cli-search-telemetry.ts`, `src/mcp-retrieve-hybrid.ts`, `src/mcp-retrieve-knowledge.ts`, `src/mcp-retrieve-results.ts`, `src/FaissIndexManager.boundaries.test.ts`
- **P2:** create `src/faiss-update-reporter.ts`, `src/faiss-update-ingest.ts`, `src/faiss-update-reporter.test.ts`, `src/faiss-update-ingest.test.ts`; edit `src/FaissIndexManager.ts`, `src/FaissIndexManager.boundaries.test.ts`, `docs/cli-json-contracts.md`, `package.json`
- **P3:** create `src/faiss-update-scan.ts`, `src/faiss-update-scan.test.ts`; edit `src/FaissIndexManager.ts`, `src/FaissIndexManager.boundaries.test.ts`
- **P4:** create `src/faiss-update-commit.ts`, `src/faiss-update-commit.test.ts`; edit `src/write-lock.ts`, `src/FaissIndexManager.ts`, `src/FaissIndexManager.boundaries.test.ts`

## Edge Cases

1. **`indexSymlinkSwapped` & `onSaved` crash windows (#1345):** `indexSymlinkSwapped = true` set *before* `save-complete` write; `callbacks.onSaved()` sets `summary.saved = true` *immediately after* `atomicSave` resolves (never inside `onCommitted`, and *before* sidecar writes so a `sidecarError` throw never triggers a spurious `reloadPersistedIndex()` rollback); `finally` skips deleting manifest once `indexSymlinkSwapped` is true.
2. **Non-re-entrant `withSidecarLock` stall / lost-serialization risk:** `withWriteLock` (`src/write-lock.ts:47,101–103`) is re-entrant via `AsyncLocalStorage`, but `withSidecarLock` (`L263`) is NOT — nesting stalls across retries before failing open (`L272–281`) without serialization. Callers of `faiss-update-commit.ts` must hold `withWriteLock(modelDir)` and must NOT hold `withSidecarLock`.
3. **Synchronous `markIndexMutated()` in `prepareUpdatePlan()`:** Called right before each `this.faissIndex = null` (`L1251`, `L1295`); read-only checks (`resolveActiveIndexFilePath`, `fsp.stat`, `checkFreshnessManifest`) stay *before* it.
4. **Scoped-to-global delegation (#1229):** `delegatedToGlobal = true` stays inside `try/catch/finally` so even if the recursive `this.updateIndex(undefined, opts)` throws, the outer `finally` does not overwrite the nested `'failed'` summary.
5. **Loop 1 deterministic reduction & sticky flag:** Bounded concurrency runs only `loadAndChunkScannedFile`; reduction runs sequentially in input order, updating `requiresFullRebuild ||= classification.requiresFullRebuild`, gating `changedEntry`/`metadataOnlyEntry` on sticky `!requiresFullRebuild`, and keeping the `healPaths` empty-doc push unconditional.
6. **Loop 2 & Loop 3 exact asymmetries:** Loop 2 tracks `deferredCountBeforeFullRebuild` rollback and keeps existing `indexableScans` behavior; Loop 3 skips `deferredPaths`, guards double-counting with `!loaderFailurePaths.has(filePath)` (while still logging `load` failures), emits no `logger.warn` on chunk failure (`L2446–2453`), skips quiescence when `fileHash === null`, uses `'0'.repeat(64)` sentinel without writing sidecar/manifest, and still pushes `successfulIndexedFiles`.
7. **Manager cache & lock invariants (#90, #1401, #1415):** `recoverPendingSidecarCommit` MUST receive manager-bound `purgeStaleSidecars` and `purgePersistedIndexStore`, and asserts `assertWriteLockHeld(modelDir)`. `purgeDeletedSourceVectors()` stays on `FaissIndexManager`. `faiss-update-commit.ts` is boundary-forbidden from importing raw `purgeStaleKbSidecars`/`purgePersistedIndexStore`.
8. **Model-scoped insert quarantine (#1261):** Both primary and fallback `addDocumentsToIndex` catch blocks pass `{ modelScoped: true }`.
9. **Deferral, GC, and empty-index asymmetries:** `forceReindex` deferral leaves `skipFreshnessManifestWrite = false`; `freshnessMismatchRebuild` deferral sets `skipFreshnessManifestWrite = true`. `cleanupOrphanSidecars` excludes `failedKbs` (NOT `purgeExcludedKbs`). `metadataOnlyFileUpdates` flush even when `this.faissIndex === null`. `scanAndClassifyKbFiles` receives `hasLoadedIndex: boolean` distinct from an empty `docstoreEntries()` iterable.
10. **Doc anchors, lazy providers, and spies:** `docs/cli-json-contracts.md:2256` becomes a symbol anchor in P2; `verify-lazy-imports.mjs` runs in CI `check:fast` from P2 onward; existing `logger.*` spies (`FaissIndexManager.test.ts:454,589,4902,4941,4959`) and `jest.doMock` sites (`L1336,1910,2078,3085,6788`) stay green.

## Rollback / Failure Handling

- Every phase (`P1`–`P4`) is a single squash-merged, behavior-preserving PR with zero on-disk format changes, zero config changes, and zero public API removals. Reverting any phase PR (`git revert <merge-sha>`) restores the prior structure cleanly without migrating data or rebuilding indexes.
- Splitting `P3` (scan/semantic) from `P4` (commit/recovery) ensures a recovery regression can be reverted independently without unwinding `faiss-update-scan.ts`.
- No feature flag or shadow mode is used: every phase is reversible via a single PR revert and does not delete/migrate data, incur external spend, call third parties, or require new credentials/services.

## Alternatives Considered

1. **Single big-bang PR decomposing `updateIndex()` + decoupling types.** Rejected: obscures crash-recovery/quarantine regressions and makes rollback all-or-nothing.
2. **Extract `updateIndex()` into one monolithic `faiss-index-updater.ts`.** Rejected: moves the god function without improving cohesion.
3. **Pass `FaissIndexManager` (`this`) into helper modules.** Rejected: creates forbidden import cycles.
4. **New `src/faiss-index-types.ts` moving all 7 declarations from `L214–303`.** Rejected after Round 1: `src/search-index-adapter.ts` already defines `FaissSearchTimingSink` importing `query-cache.ts` types, and 5 of 7 declarations have zero external importers.
5. **26-field mutable `UpdateRunContext` + 7-flag `ingestScannedFiles` batch helper + standalone `faiss-update-semantic.ts`.** Rejected after Round 1 in favor of narrow role helpers, single-file `loadAndChunkScannedFile`, and folding RFC 023 precheck/backfill into `faiss-update-scan.ts`.
6. **Pure `evaluateRebuildDeferral` tag-union helper (`RebuildDeferralDecision`).** Rejected after Round 2 (`design-minimalist`): adds ~50 lines + ~40-line `switch` to replace ~66 lines inline without encapsulating side effects.
7. **Bundle scan and commit extraction in a single large P3 PR.** Rejected after Round 2 (`delivery-pragmatist`): splitting `P3` (scan) → `P4` (commit/recovery) isolates crash-recovery blast radius and shrinks both PRs.
8. **Enforce `assertWriteLockHeld` inside `updateIndex()` / `atomicSave()` in P4.** Rejected for this RFC: 110 live `updateIndex(` calls vs 3 `withWriteLock` refs in `src/FaissIndexManager.test.ts`; enforced only on newly exported `recoverPendingSidecarCommit` (sole caller `L481` holds `withWriteLock`), full enforcement deferred to Follow-Up #4.
9. **Unify Loop 2/3 semantics or convert modified-file updates to delete+append inside this RFC.** Rejected: tracked in Follow-Up #1 and Follow-on RFC 025.

## Open Questions

None blocking P1–P4 implementation.

## Critic Feedback Incorporated

### Round 1 Panel (N = 5, within cap)
Critics: `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `socratic-challenger`, `ambition-amplifier`.
- `ambition-amplifier 2026-12-28`: novel finding — P3 residual line-budget shortfall, omitted TS signatures/`reportLoadProgress`, `write-lock.ts` `AsyncLocalStorage`, committed Loop 3/RFC 025 follow-ups, `verify-lazy-imports.mjs`, repo-wide guard, and `updateIndex()` ratchet.
- Key changes v1 → v2: dropped `faiss-index-types.ts` (reused `search-index-adapter.ts`); replaced `UpdateRunContext` god-bag with narrow role helpers; replaced 7-flag `ingestScannedFiles` with single-file `loadAndChunkScannedFile` (mutable `Map`, two-phase Loop 1, all 7 asymmetries); folded `semanticPrecheck`/`semanticBackfill` into `faiss-update-scan.ts`; kept `prepareUpdatePlan` on `FaissIndexManager`; shifted to `< 1,500` non-comment code LOC; fixed `L608`, `L1682`, `L888–898`, 27 live `withWriteLock(` sites; deferred `assertWriteLockHeld` on `updateIndex()`/`atomicSave()` after empirical test count check.

### Round 2 Panel (N = 5, within cap)
Critics: `boundary-critic`, `failure-mode-analyst`, `design-minimalist`, `ambition-amplifier`, `delivery-pragmatist`.
- `ambition-amplifier 2026-12-28`: novel finding — incomplete P3 TS contracts (`faiss-update-{scan,commit}.ts`), `verify-lazy-imports.mjs` CI wiring in `check:fast`, `assertWriteLockHeld` safe specifically on `recoverPendingSidecarCommit`, `resolveSpecifier` & AST ratchet precision.
- **Incorporated into v3:**
  - Split P3 into **P3** (`faiss-update-scan.ts` + `prepareUpdatePlan`) and **P4** (`faiss-update-commit.ts` + `recoverPendingSidecarCommit` + lock guard + comments + AST ratchets) per `delivery-pragmatist`.
  - Cut `evaluateRebuildDeferral` / `RebuildDeferralDecision` per `design-minimalist` (keep `L2136–2201` inline; set `updateIndex()` ratchet to `<= 350` lines via TypeScript AST).
  - Added complete TypeScript interfaces for `faiss-update-scan.ts` (`enumerationFailureCount`/`enumerationFailures`, `hasLoadedIndex`, `loaderFailurePaths`, `fileHasCommittedVectors`, `metadataOnlyFileUpdates`, `skippedFilePaths`, `anyFileProcessed`), `faiss-update-commit.ts` (`onSaved` called before sidecar writes, `onSidecarsWritten`, `emitProgress`, `recordFailure`, `recordQuarantineSuccess`, `resolveActiveIndexFilePath`, `hasIndex`), `getProcessedFiles()`, and `createDeferredPathTracker`.
  - Documented non-re-entrant `withSidecarLock` (`src/write-lock.ts:263`) contract; exported `isWriteLockHeld`/`assertWriteLockHeld` and asserted inside `recoverPendingSidecarCommit` (sole caller `L481` holds `withWriteLock`).
  - Pinned synchronous `markIndexMutated()` ordering in `prepareUpdatePlan()`, sticky `requiresFullRebuild` + unconditional `healPaths` empty-doc push in Loop 1, and raw `purgeStaleKbSidecars`/`purgePersistedIndexStore` import ban in `faiss-update-commit.ts`.
  - Fixed all missing dependency-table rows (`fs/promises`, `path`, `faiss-index-update-summary.js`, `config/retrieval.js`, runtime `writeSemanticBackfillDone` in `faiss-sidecar-recovery.js`); removed dead `FaissIndexManager.writeSemanticBackfillDone` wrapper (`L659–664`).
  - Added `docs/cli-json-contracts.md:2256` symbol-anchor conversion in P2 (preventing `RANGE_EXCEEDS_FILE` CI break), `FaissIndexManager.ts:99` unused `QueryCache*` import cleanup in P1, `verify-lazy-imports.mjs` wired into `package.json` `check:fast` in P2, P2 gate aligned to `npm run check:fast && npm run test:coverage && npm run test:chaos`, per-file aggregation + `resolveSpecifier` in P1's repo-wide leaf-only guard, and `cli-doctor-types.ts` fan-in corrected to `14 runtime / 2 type-only = 16`.
  - Fixed `Honest Line-Count Budget` row to subtract `IndexUpdateProgress` (`−24` net).

**Adversarial pair resolution (`design-minimalist` vs `ambition-amplifier`):**
- On `evaluateRebuildDeferral`: agreed with `design-minimalist` to cut it (keeps `L2136–2201` inline without adding a tautological `switch`).
- On `verify-lazy-imports.mjs` in CI & `assertWriteLockHeld` on `recoverPendingSidecarCommit`: agreed with `ambition-amplifier` — both are tiny, zero-risk additions that protect the extracted module boundaries permanently without breaking any existing test.
- On `updateIndex()` ratchet: agreed with `design-minimalist` not to force awkward extraction (`<= 350` lines) and with `ambition-amplifier` to pin the method via TypeScript AST span alongside `< 1,500` code LOC.

### Post-Round-1 & Post-Round-2 Empirical Checkpoints
Verified directly at `origin/main` (`9800f7f`):
- `npm ci && npm run build && node scripts/verify-lazy-imports.mjs` → **PASS** (19s, all 3 providers isolated).
- `src/search-index-adapter.ts` (53 lines, 0 runtime imports) defines `FaissSearchTimingSink` (`L6–12`).
- `docs/cli-json-contracts.md:2256` anchors `src/FaissIndexManager.ts:3029` (only doc anchor exceeding post-P2 file length; `docs/architecture/*.md` anchors are all `<= 793`).
- `src/write-lock.ts:263` `withSidecarLock` lacks `AsyncLocalStorage` re-entrancy; `withWriteLock` (`L47,101–103`) has it.
- `src/FaissIndexManager.test.ts` has 110 live `updateIndex(` calls (+2 comments/strings) vs 3 `withWriteLock` refs; `jest.doMock` sites (`L1336,1910,2078,3085,6788`) all use `jest.resetModules()`.
- `src/cli-doctor-types.ts` fan-in: 14 runtime + 2 type-only (`cli-bug-report.ts:16`, `cli-doctor.ts:46–54`) = 16.
- `Intent preservation check`: all original goals (behavior-preserving decomposition of `updateIndex()`, decoupling leaf search types from `search-core.ts` and `cli-doctor-types.ts`, strictly sequential dependency-bearing phases with testable outcomes, zero implementation code in the RFC PR) are preserved verbatim. The single tradeoff made explicit from the consensus attack is resetting the post-P4 LOC ratchets honestly (`< 1,750` code LOC, `updateIndex() <= 750` total lines) rather than forcing behavioral changes or contrived flag bags into P4; reaching `< 1,500` code LOC / `<= 350` lines stays achievable after Follow-Up #1.

### Consensus Attack (Final — Single Run)
- `general-purpose 2026-12-28`: consensus-attack — found that Rounds 1–2 never re-summed `updateIndex()` and `FaissIndexManager.ts` after cutting the 7-flag `ingestScannedFiles` abstraction and `evaluateRebuildDeferral` and keeping `prepareUpdatePlan()` inside the class. Verbatim-staying blocks (~476 total / ~433 code LOC) plus ~160–220 lines of helper-call glue put `updateIndex()` at `~635–695` total lines (`~560–620` code LOC) and `FaissIndexManager.ts` at `~1,594–1,669` code LOC — busting the v3 `<= 350` and `< 1,500` P4 ratchets. Also caught `npm run check` duplicating (not invoking) `check:fast`, `eslint.config.js:39` setting `@typescript-eslint/no-unused-vars: 'off'`, raw `ts.createScanner(..., true)` mis-parsing JSDoc backticks (`L1127`), and that 9 of 10 leaf-only importers are `import type` (only `src/cli-search-args.ts` is runtime).
- **Incorporated into v4 (terminal revision, no further rounds):** updated the Honest Line-Count Budget table and P4 ratchets (`< 1,750` code LOC via `ts.createSourceFile` AST/comment ranges, `updateIndex() <= 750` AST total lines), wired `verify-lazy-imports.mjs` into both `check:fast` and `check`, noted `L99` cleanup as hygiene, and noted the 9 type-only vs 1 runtime leaf-only importer breakdown.
