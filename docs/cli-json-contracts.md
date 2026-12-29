# Selected CLI JSON Output Contracts

This page records stable JSON shapes for the agent-facing `kb` commands whose
machine-readable contracts have been explicitly documented. It is for shell
agents that branch on fields, not for humans reading examples.

The `kb` CLI has more implemented commands than this page currently enumerates.
For commands not listed below, treat JSON output as command-local until a
section is added here. Use `kb help --format=json` to discover the current
command registry.

Contract policy:

- Fields listed as stable are safe for agents to parse by name.
- Fields listed as optional are stable when present, but only appear for the
  named flag, mode, or failure class.
- Other fields in the same object should be treated as incidental unless this
  page names them.
- JSON payloads are written to stdout and end with one trailing newline unless a
  command section says otherwise. Human diagnostics, warnings, logger output,
  and argv/runtime errors generally go to stderr.

## `kb help`

Invocation:

```bash
kb help --format=json
kb help <command> --format=json
```

Top-level success envelope:

```json
{
  "schema_version": "kb.help.v1",
  "command": "kb",
  "usage": ["kb <command> [options]"],
  "commands": [
    {
      "name": "search",
      "summary": "Semantic search across one or all knowledge bases.",
      "usage": ["kb search <query> [options]"],
      "options": [
        {
          "flags": ["--format"],
          "value": "md|json|vimgrep",
          "description": "Output format."
        }
      ],
      "stability": "stable"
    }
  ],
  "environment": [
    {
      "name": "KNOWLEDGE_BASES_ROOT_DIR",
      "description": "Root directory containing one folder per KB."
    }
  ],
  "exit_codes": [
    { "code": 0, "description": "success (results found or empty)" }
  ],
  "stability": "stable"
}
```

Command-specific success envelope:

```json
{
  "schema_version": "kb.help.v1",
  "command": {
    "name": "search",
    "summary": "Semantic search across one or all knowledge bases.",
    "usage": ["kb search <query> [options]"],
    "options": [],
    "stability": "stable"
  }
}
```

Stable fields:

- `schema_version`: currently `kb.help.v1`.
- Top-level `command`: literal `kb`.
- Top-level `usage`: array of usage lines from the top-level help block.
- Top-level `commands`: one object per registered command, in CLI help order.
- Command `name`, `summary`, `usage`, `options`, and `stability`.
- Option `flags`: array of flag names without value placeholders, such as
  `--format` and `-h`.
- Option `value`: string value placeholder when the help text declares one,
  otherwise `null`.
- Option `description`: prose description from the command help.
- Top-level `environment` and `exit_codes`: metadata from the top-level help
  block.
- `stability`: currently `stable`; consumers should feature-detect fields and
  check `schema_version` before assuming compatibility.

`request_id` (additive, optional): the `request_id` of the canonical log line
that this `kb search` invocation writes, so `kb logs show --request-id <id>` and
`kb diagnose --request-id <id>` can be pointed at it. It appears as a top-level
field in the failure envelope above and in the success payload when `--timing`
is set, and `kb search` prints `  request_id: <id>` as the last stderr line of a
human-mode failure. It is omitted when canonical logging is disabled
(`KB_LOG_FORMAT=text`) and for searches served by the daemon (`--daemon`), where
the id is not carried over the daemon request.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- Unknown command handling matches prose help: stderr diagnostic, empty stdout,
  exit `2`.
- `kb help` without `--format=json` keeps the existing human-readable output.

## `kb llm probe`

Invocation:

```bash
kb llm probe [--endpoint=<url>]
kb llm probe --expect-provider <provider> --expect-model <model>
```

Success or failed-probe payload:

```json
{
  "endpoint": "http://127.0.0.1:11434/v1/chat/completions",
  "health_url": "http://127.0.0.1:11434/health",
  "provider": "local",
  "model": "qwen3:4b-instruct-2507-q4_K_M",
  "health_ok": false,
  "chat_ok": true,
  "detail": "chat completion succeeded; health HTTP 404"
}
```

Stable fields are `endpoint`, `health_url`, `provider`, `model`,
`health_ok`, `chat_ok`, and `detail`. `endpoint` and `health_url` are
normalized URLs. `provider` is the resolved LLM provider (`local`,
`openrouter`, or `fake` in test mode); `model` is the configured/requested
model, or the response model when no model was configured. `health_ok` is a
local health-route check and may be false for otherwise usable providers such
as Ollama; `chat_ok` is the OpenAI-compatible completion check.

Optional `warning` is present when the environment contains a likely provider
configuration drift, such as an OpenRouter API key while the provider resolves
to local. `--expect-provider` and `--expect-model` make the probe fail with
exit `1` when the resolved identity does not match; each flag accepts either
`--flag=value` or a space-separated value. Without expectations, exit `0`
means the chat probe succeeded and exit `1` means it failed.

## `kb ls`

Invocation:

```bash
kb ls [<kb>] [--prefix=<path>] [--long] --format=json
```

Success payload:

```json
{
  "schemaVersion": "kb.ls.v1",
  "knowledgeBases": ["work"],
  "prefix": "projects/active",
  "documents": [
    {
      "knowledgeBase": "work",
      "path": "projects/active/guide.md",
      "tier": "durable",
      "status": "active",
      "type": "guide",
      "mtime": "2026-07-13T08:00:00.000Z"
    }
  ]
}
```

Stable fields:

- `schemaVersion`: literal `kb.ls.v1`.
- `knowledgeBases`: deterministic valid KB names included in the scope.
- `prefix`: the normalized KB-relative prefix, or `null` when unscoped.
- `documents`: deterministic documents with `knowledgeBase` and KB-relative
  `path`.
- With `--long`, each document also includes `tier`, `status`, `type`, and
  filesystem `mtime`; frontmatter fields are `null` when absent.

Success is exit `0` with an empty `documents` array when no files match.
Invalid arguments exit `2`; KB and filesystem failures exit `1` with an empty
stdout.

## `kb inspect`

Invocation:

```bash
kb inspect alpha/docs/deploy.md --format=json
kb inspect kb://alpha/docs/deploy.md --json
kb inspect /absolute/path/under/knowledge-bases/alpha/docs/deploy.md --format=json
```

Success envelope:

```json
{
  "schema_version": "kb.inspect.v1",
  "target": "alpha/docs/deploy.md",
  "path": "/abs/knowledge-bases/alpha/docs/deploy.md",
  "knowledgeBase": "alpha",
  "relativePath": "alpha/docs/deploy.md",
  "read_only": true,
  "source": {
    "extension": ".md",
    "source_bytes": 1234,
    "loaded_text_bytes": 1200,
    "source_sha256": "..."
  },
  "loader": {
      "extraction_cache": {
        "applies": false,
        "cache_dir": "/abs/.faiss/extracted-text",
        "may_write_on_miss": false,
      "entry_count_before": null,
      "entry_count_after": null,
      "changed_during_inspect": null
    }
  },
  "splitter": {
    "type": "markdown",
    "chunk_size": 1000,
    "chunk_overlap": 200
  },
  "frontmatter": {
    "tags": ["ops"],
    "lifted_keys": ["status", "title"]
  },
  "secret_scan": {
    "enabled": true,
    "verdict": "clean",
    "categories": [],
    "chunk_indexes": [],
    "locations": [],
    "error_code": null,
    "message": null
  },
  "quarantine": {
    "manifest_path": "/abs/knowledge-bases/alpha/.index/quarantine.jsonl",
    "present": false,
    "source_sha256_matches": null,
    "record": null,
    "model_records": []
  },
  "contextual_preface": {
    "enabled": false,
    "generation_skipped": true,
    "sidecar_path": "/abs/.faiss/.contextual-prefaces/alpha/source.json",
    "sidecar_exists": false,
    "sidecar_valid": null,
    "document_hash_matches": null,
    "generator_matches": null,
    "chunk_config_matches": null,
    "model": null,
    "chunks": {
      "total": null,
      "with_preface": 0,
      "null_preface": 0,
      "retry_pending": 0
    }
  },
  "chunks": [
    {
      "chunk_index": 0,
      "chars": 512,
      "bytes": 512,
      "normalized_text_sha256": "...",
      "start_char": 0,
      "end_char": 512,
      "lines": { "from": 1, "to": 20 }
    }
  ]
}
```

Stable fields:

- `schema_version`: currently `kb.inspect.v1`.
- `target`, `path`, `knowledgeBase`, and `relativePath`: the requested target,
  resolved absolute source path, KB name, and KB-root-relative display path.
- `read_only`: always `true` for the inspect command.
- `source`: extension, raw source byte count, loaded text byte count, and raw
  source SHA-256.
- `loader.extraction_cache`: diagnostic state for loaders backed by the
  extracted-text cache. `applies` is true for PDF, HTML, CSV, and TSV loader
  paths. Inspect may read existing extracted-text cache entries, but it runs
  loaders in no-write mode and does not populate new extracted-text cache
  entries on a miss. `entry_count_before`, `entry_count_after`, and
  `changed_during_inspect` report whether anything external changed while the
  command ran.
- `splitter`: splitter family and the effective chunk size/overlap.
- `frontmatter.tags` and `frontmatter.lifted_keys`: tag values and lifted
  frontmatter key names. Inspect does not print frontmatter values.
- `secret_scan`: `verdict` is `clean`, `secret_detected`, `disabled`, or
  `bypassed`. Secret-detected files still exit `0`; agents should branch on
  this field rather than treating the command as crashed.
- `quarantine`: read-only view of the matching ingest quarantine record for
  the file, when present. Inspect does not call retry helpers and does not
  clear stale entries.
- `contextual_preface`: read-only sidecar/cache status. `generation_skipped`
  is always `true`; inspect never calls the contextual-preface LLM and never
  writes contextual-preface sidecars.
- `chunks`: one entry per would-be chunk. `start_char`, `end_char`, and
  `lines` are best-effort boundaries in the frontmatter-stripped loaded text;
  they are `null` when the splitter output cannot be matched back to that
  text. `normalized_text_sha256` hashes the normalized text used for ingest
  dedupe diagnostics, not the raw chunk.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- A file whose ingest secret scan would quarantine it still exits `0` with
  `secret_scan.verdict: "secret_detected"`.
- Missing files, loader failures, and splitter failures write stderr and exit
  non-zero.
- Invalid arguments, unknown KBs, and paths outside
  `KNOWLEDGE_BASES_ROOT_DIR` exit `2`.
- Human-readable output is the default when `--format=json` / `--json` is not
  used.

## `kb search`

Invocation:

```bash
kb search "<query>" --format=json [--kb=<name>] [--model=<id>] [--k=<int>]
kb search "<query>" --format=json [--since=30d] [--until=2026-06-01]
kb search "<query>" --format=json --refresh [--kb=<name>]
kb search --stdin --format=json
kb search "<query>" --format=json --mode=dense|lexical|hybrid|auto
kb search "<query>" --format=json --diverse
kb search "<query>" --format=json --anti-query="<negative query>"
kb search "<query>" --format=json --plus="<positive query>" --minus="<negative query>"
kb search "<query>" --format=json --context-window=1
KB_EDITOR_URI=cursor kb search "<query>" --format=json
kb search "<query>" --format=vimgrep
```

Dense success envelope, including the default `--mode=dense`:

```json
{
  "results": [
    {
      "score": 0.42,
      "content": "chunk text",
      "metadata": {
        "source": "/abs/path/to/file.md",
        "relativePath": "kb/file.md",
        "knowledgeBase": "kb",
        "loc": { "lines": { "from": 10, "to": 12 } }
      },
      "chunk_id": "kb/file.md#L10-L12"
    }
  ],
  "index_mtime": "2026-05-03T15:33:56.964Z",
  "stale": false,
  "modified_files": 0,
  "new_files": 0,
  "global_stale": false,
  "global_modified_files": 0,
  "global_new_files": 0,
  "query_cache": {
    "enabled": true,
    "outcome": "memory_hit",
    "model_id": "ollama__nomic-embed-text-latest",
    "elapsed_ms": 1
  }
}
```

Stable fields:

- `results`: array of retrieval hits. Each hit has stable `score`, `content`,
  and `metadata` keys. `score` is a number when known and `null` when absent.
- `results[].metadata`: sanitized chunk metadata. `source`, `relativePath`,
  `knowledgeBase`, `loc`, `chunkIndex`, `extension`, and lifted
  `frontmatter` fields are commonly present, but metadata keys depend on the
  ingested document and should be feature-detected.
- `index_mtime`: ISO timestamp string or `null`.
- `stale`, `modified_files`, `new_files`: staleness for the selected scope. If
  `--refresh` was used, these selected-scope counts are reported as fresh for
  that run.
- `global_stale`, `global_modified_files`, `global_new_files`: staleness across
  all KBs.
- `query_cache`: present for dense search when the FAISS vector-search path
  exposes query-cache telemetry. `outcome` is one of `memory_hit`, `disk_hit`,
  `miss`, `bypass`, or `disabled`; `model_id` is the embedding model id and
  `elapsed_ms` is the bounded cache lookup/embedding time. The object never
  includes raw query text or cache-key material.

Optional stable fields:

- `scope`: present when `--kb=<name>` is used. Shape:
  `{"kb": string, "stale": boolean, "modified_files": number, "new_files": number}`.
- `grouped_results`: present with `--group-by-source` in dense and hybrid JSON modes. Each
  source group has `source`, `chunk_count`, `best_score`, `locations`, and
  `chunks`. Each chunk follows the same hit contract as `results[]`, plus a
  stable `location` field. `best_score` follows the mode's score direction:
  in dense mode it is the minimum distance (lower is better); in hybrid mode it
  is the maximum fused RRF score (higher is better). Hybrid grouped chunks also
  carry `rerank_score` when the flat `results[]` chunks do.
- `results[].chunk_id` and `grouped_results[].chunks[].chunk_id`: stable chunk
  handle when enough metadata is available. Line-aware handles use
  `kb/path.md#L10-L12`; chunks without line metadata can use a `#chunk-N`
  suffix. The field is absent when a citation cannot be built.
- `results[].editor_uri` and `grouped_results[].chunks[].editor_uri`: present
  only when `KB_EDITOR_URI` is `vscode`, `cursor`, or `file` and the hit has
  enough source metadata. The default `KB_EDITOR_URI=none` omits local absolute
  paths.
- `results[].rerank_score`: present for hits that were re-scored by the RFC 019
  reranker. It is a cross-encoder relevance score, not a FAISS distance or RRF
  score.
- `results[].match_type`, `results[].semantic_match`, `results[].context_chunks`,
  and `results[].context_truncated`: present when dense-only neighbor context
  expansion is requested with `--context-before`, `--context-after`, or
  `--context-window`. The ranked hit is marked as `match_type: "semantic"` and
  `semantic_match: true`; neighbor chunks are attached under `context_chunks[]`
  with `match_type: "context"`, `semantic_match: false`, `direction`,
  `distance`, `content`, `metadata`, and optional `chunk_id` / `editor_uri`.
  See [`docs/search-neighbor-context.md`](search-neighbor-context.md).
- `advanced_retrieval`: present when `--diverse`, `--anti-query`, `--plus`, or
  `--minus` is used. Shape:
  `{"schema_version":"kb.search.advanced-retrieval.v1","mode":"diverse"|"contrastive"|"composed","read_only":true,"candidate_pool_k":number,"constraints":object,"query_components":array,"scoring":object,"result_signals":array}`.
  Contrastive and composition modes are constrained to candidates retrieved by
  the positive query components; negative-only candidates are ignored, so
  `--anti-query` is not raw farthest-neighbor search.
- `auto_threshold`: present with `--threshold=auto`. Shape:
  `{"threshold": number, "knee_index": number|null, "kept": number}`.
- `--since` / `--until`: dense-only input filters. They do not add response
  fields; they narrow `results` to chunks whose current source-file mtime is
  within the requested range. Bounds accept durations such as `30d` or `24h`
  and ISO dates/timestamps. The comparison uses the file mtime at query time,
  so a stale index can produce matches whose indexed text predates or postdates
  the current file mtime.
- `timing`: present with `--timing`; keys are elapsed millisecond counters and
  mode labels. Dense query-cache diagnostics use the flat keys
  `query_cache`, `query_cache_enabled`, `query_cache_model_id`, and
  `query_cache_elapsed_ms`. Treat the object as diagnostic, not a compatibility
  contract. For non-empty filtered dense searches, aggregate selectivity
  counters such as `fetch_k`, `sidecar_candidates`, `sidecar_fast_path`,
  `post_filter_kept`, and `post_filter_ms` may appear.
- `filter_diagnostics`: present with `--timing` for non-empty filtered dense
  searches when aggregate selectivity counters are available. Shape:
  `{"schema_version":"kb.search.filter-diagnostics.v1","fetch_k":number|null,"sidecar_candidates":number|null,"sidecar_fast_path":string|null,"post_filter_kept":number|null,"post_filter_ms":number|null}`.
  For dense and hybrid `--refresh` runs, the same diagnostic object may include
  refresh counters such as `refresh_embed_batches`,
  `refresh_embed_batches_total`, `refresh_embed_chunks`,
  `refresh_embed_chunks_total`, `refresh_embed_ms`, `refresh_save_ms`,
  `refresh_sidecar_ms`, and `refresh_manifest_ms`.

Refresh preflight:

- Dense and hybrid `kb search --refresh` compute a nonblocking stale-delta
  preflight before embedding starts when the selected scope exceeds either
  documented threshold: more than 100 changed/new files or more than 100 MiB of
  cheap-to-stat stale bytes.
- The preflight is always stderr text. JSON stdout remains the success envelope
  above, and agents must not expect a JSON field for the preflight.
- Refresh progress heartbeats are also stderr text. Embedding heartbeats include
  the current bounded batch, embedded chunk count, provider/model, elapsed time,
  and rolling throughput when available; save, sidecar, and manifest phases
  emit start/completion lines. These lines never appear in JSON stdout.
- TTY and non-TTY runs continue without prompting by default; there is no
  confirmation gate or required `--yes` for `kb search --refresh`.
- The stderr text includes changed/new file counts by KB, estimated stale bytes,
  top KBs by stale bytes/files, the active provider/model, provider class
  (`local` or `paid`), `--kb=<name>` scoping suggestions, and PDF exclusion
  guidance when stale PDFs are present.
- If the preflight filesystem walk cannot read one or more directories, stderr
  also includes a filesystem enumeration warning with the total failure count
  and capped sample paths. Changed/new counts should be treated as partial in
  that case.
- `mode`, `requested_mode`, `auto_mode`: present when `--mode=auto` is used.
  `mode` is the selected effective mode; `auto_mode` has `mode` and `reason`.

Lexical success envelope:

```json
{
  "mode": "lexical",
  "results": [],
  "knowledge_bases": [
    {
      "kb": "notes",
      "files": 10,
      "chunks": 40,
      "refresh": {
        "added": 0,
        "updated": 0,
        "removed": 0,
        "failed": 0
      },
      "error": null
    }
  ]
}
```

Stable lexical fields are `mode`, `results`, and `knowledge_bases[]` with
`kb`, `files`, `chunks`, `refresh`, and `error`. The lexical path may write
per-KB warnings to stderr and can return exit code `1` when one or more KBs
failed while still printing this JSON payload.

Hybrid success envelope with a degraded rerank stage:

```json
{
  "mode": "hybrid",
  "results": [],
  "retrievers": {
    "dense": { "fetched": 0, "model": "ollama__nomic-embed-text-latest" },
    "lexical": { "fetched": 0, "refreshed": 0, "failed": 0 }
  },
  "rrf": { "c": 60, "fetch_k": 40 },
  "rerank": {
    "enabled": true,
    "model": "Xenova/ms-marco-MiniLM-L-6-v2",
    "candidates": 10,
    "cache_hits": 0,
    "degraded": true,
    "degrade_reason": "model unavailable"
  },
  "degraded": true,
  "degraded_stages": [
    { "stage": "rerank", "reason": "model unavailable" }
  ]
}
```

Stable hybrid fields are `mode`, `results`, `retrievers.dense.fetched`,
`retrievers.dense.model`, `retrievers.lexical.fetched`,
`retrievers.lexical.refreshed`, `retrievers.lexical.failed`, `rrf.c`, and
`rrf.fetch_k`. `rerank.enabled`, `rerank.model`, `rerank.candidates`,
`rerank.cache_hits`, `rerank.degraded`, and `rerank.degrade_reason` are stable
when the `rerank` object is present.

Search envelopes MAY include top-level `degraded: true` and
`degraded_stages[]` when a known, classified fallback affected the returned
results. `degraded_stages[].stage` is machine-readable (`dense`, `rerank`, or
`gate`); `reason` is present when the originating stage supplied one. Disabled
stages, skipped stages, and successful stages are not counted as degraded.

When `kb search --mode=hybrid --candidate-pool-k=<n> --format=json` is used,
the payload also includes `high_recall` with schema version
`kb.search.high-recall-candidates.v1`. Stable child fields are
`candidate_pool_k`, `final_k`, `pre_filter_count`, `post_filter_count`,
`reason_counts`, `collapsed_groups[]`, `removed[]`, `recall_candidates`,
`anchor_filter_relaxed`, and `neighbor_expansion_matches`.

When `kb search --mode=hybrid --decompose --format=json` is used, the payload
also includes `query_decomposition` with schema version
`kb.search.query-decomposition.v1`. Stable child fields are `provider`,
`original_query`, `budgets`, `subqueries[]`, `evidence_groups[]`,
`missing_aspects`, `stop_reason`, `retrieval_calls`, and `elapsed_ms`.
`subqueries[]` records the episodic search history for each iteration.
`evidence_groups[]` records the canonical chunks found so far after
deduplication, including `first_seen_subquery` and `retriever_query_count`.
Stop reasons are one of `sufficient`, `exhausted_subqueries`,
`max_iterations`, `max_subqueries`, `max_total_candidates`, or `timeout`.

Stable error envelope for dense and hybrid JSON mode:

```json
{
  "error": {
    "code": "KB_NOT_FOUND",
    "category": "configuration",
    "message": "unknown KB \"foo\"",
    "next_action": "Run `kb list` to see registered knowledge bases..."
  }
}
```

Stable error fields are `error.code`, `error.category`, `error.message`, and
`error.next_action`. For refresh lock contention, `error.lock_path`,
`error.resource`, and `error.retry_hint` are also stable; `retry_hint` is a
backward-compatible alias of `next_action`.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- Dense and hybrid JSON-mode classified failures are stdout with exit `1` or
  `2`.
- Human-mode failures are stderr. Parser errors such as missing query or
  invalid flags are stderr and exit `2`.
- Lexical-mode setup and per-KB errors are stderr; lexical JSON does not use the
  unified `{"error": ...}` envelope for those paths.
- `--format=vimgrep` is not JSON. It writes quickfix-style
  `path:line:column:preview` lines to stdout, writes parser/runtime diagnostics
  to stderr, and uses the same search exit-code classes.

Source and test anchors: `src/cli-search-format.ts::buildDenseSearchJsonPayload`,
`src/cli-search-output.ts::reportFailure`, `src/cli-search-lexical.ts::runLexicalSearch`,
`src/formatter.ts:136-213`, `src/search-errors-core.ts::formatKbSearchFailureJson`,
`src/formatter.test.ts:161-213`, `src/search-errors-core.test.ts:12-60`.

## `kb search --batch-jsonl`

Invocation:

```bash
printf '%s\n' '{"query":"rollback","kb":"ops"}' | kb search --batch-jsonl
kb search --batch-jsonl [--model=<id>] [--timing] < rows.jsonl
```

Reads one JSON object per stdin line and writes one compact JSON row per input
line to stdout. Blank lines are skipped. Fields a row does not set inherit the
command-line defaults, so for example a CLI `--mode=hybrid` flag applies to
every row. `--timing` is a CLI flag, not a row field; it adds millisecond
counters inside each row's `result`.

Input record fields (18 accepted keys):

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `query` | string | yes | Retrieval query; must be non-empty. |
| `kb` | string | no | Restrict the row to one knowledge base. |
| `model` | string | no | Registered model id; default resolves the active model (resolved once per distinct value, then cached). |
| `k` | integer | no | Positive top-K for the row. |
| `mode` | string | no | `dense` (default), `lexical`, `hybrid`, or `auto`. Rows whose *effective* mode is not `dense` fail per row; `auto` is resolved per row from the query text. |
| `threshold` | number \| `"auto"` | no | Dense score threshold for the row. |
| `no_cache` | boolean | no | Bypass the query cache for the row. |
| `refresh` | boolean | no | Refresh the row's index scope before searching. |
| `freshness` | boolean | no | Compute staleness for the row (mirrors `--freshness`/`--no-freshness`). |
| `since` | string | no | Recency lower bound; duration (`30d`, `24h`) or ISO date/timestamp. |
| `until` | string | no | Recency upper bound, same syntax. |
| `group_by_source` | boolean | no | Group the row's results by source file. |
| `explain_empty` | boolean | no | Emit empty-result diagnostics for the row. |
| `task_context` | string | no | Task context for the relevance gate; subject to the task-context policy. |
| `gate` | boolean | no | `true` enables the per-row relevance gate, `false` disables it. |
| `context_window` | integer | no | Neighbor context on both sides (0-5). |
| `context_before` | integer | no | Preceding neighbor chunks (0-5). |
| `context_after` | integer | no | Following neighbor chunks (0-5). |

The fields `rerank`, `diverse`, `anti_query`, `plus`, and `minus` are explicitly
rejected per row (`BATCH_ROW_INVALID`). Keys not listed above are ignored.

Success row envelope (`schema_version` is `kb.search.batch-jsonl.v1`):

```json
{"schema_version":"kb.search.batch-jsonl.v1","line":1,"ok":true,"query":"rollback procedure","kb":"ops","model":"ollama__nomic-embed-text-latest","mode":"dense","result":{"results":[],"stale":false}}
```

Stable fields: `schema_version`, `line` (1-based stdin line number), `ok`,
`query`, `kb` (`null` when the row is unscoped), `model` (resolved model id),
`mode` (effective mode), and `result` — the same dense success envelope
documented under `kb search` above, including `stale`, `query_cache`, and
`timing` payloads where applicable.

Failure row envelope:

```json
{"schema_version":"kb.search.batch-jsonl.v1","line":3,"ok":false,"query":"...","kb":"ops","error":{"code":"BATCH_ROW_INVALID","category":"input","message":"line 3: k must be a positive integer","next_action":"Fix the JSONL row and retry."}}
```

`error.code` is either the batch-local `BATCH_ROW_INVALID` (`category: "input"`,
emitted when the row is rejected before any search runs) or a classified
failure code such as `KB_NOT_FOUND` when the row ran and the search itself
failed. See `docs/reference/error-codes.md`.

Stdout/stderr and exit codes: every row — success or failure — is a stdout JSON
line; per-row task-context warnings go to stderr. The process does not stop at
the first bad row: a rejected or input/configuration failure contributes `2`,
other classified failures contribute `1`, and the process exits with the
maximum contribution observed across all rows (`0` when all rows succeed).

Source anchors: `src/cli-search-batch.ts:76` (schema version),
`src/cli-search-batch.ts:101-315` (row loop, dense-only rejection, envelopes),
`src/cli-search-batch.ts:410-518` (input record parser),
`src/cli-search-batch.ts:534-557` (failure envelope writer),
`src/cli-search-batch.ts:620-625` (neighbor-context bounds).

## `kb ask`

Invocation:

```bash
kb ask "<question>" --format=json [--kb=<name>] [--model=<id>] [--k=<int>]
kb ask --stdin --format=json [--save-transcript --kb=<name> --yes]
```

Success envelope:

```json
{
  "answer": "The release lead approves rollback.",
  "citations": [
    {
      "knowledge_base": "ops",
      "path": "runbooks/rollback.md",
      "score": 0.12,
      "chunk_id": "ops/runbooks/rollback.md#L12-L18"
    }
  ],
  "llm": {
    "endpoint": "http://127.0.0.1:8080/v1/chat/completions",
    "profile": "env",
    "mode": "external",
    "source": "env",
    "model": "qwen3"
  },
  "retrieval": {
    "embedding_model": "ollama__nomic-embed-text-latest",
    "k": 8,
    "context_budget_tokens": 6000,
    "refreshed": false,
    "knowledge_base": "ops"
  },
  "context_packing": {
    "budget_tokens": 6000,
    "estimated_tokens": 42,
    "included_chunks": 1,
    "excluded_chunks": 0,
    "truncated_chunks": 0,
    "policy_filtered_chunks": 0,
    "chunks": []
  },
  "abstention_reason": null
}
```

Stable error envelope:

```json
{
  "error": {
    "code": "ASK_LLM_ENDPOINT_UNREACHABLE",
    "category": "external",
    "message": "local LLM request failed: connect ECONNREFUSED 127.0.0.1:8080",
    "next_action": "Start or fix the configured LLM endpoint, then run `kb llm probe --endpoint=<url>` from the same shell."
  },
  "error_text": "kb ask: local LLM request failed: connect ECONNREFUSED 127.0.0.1:8080"
}
```

Stable success fields are `answer`, `citations[]`, `llm`, `retrieval`,
`context_packing`, and `abstention_reason`. When `--save-transcript` succeeds,
the payload also includes `transcript.saved`, `transcript.knowledge_base`,
`transcript.path`, and `transcript.title`.

Stable error fields are `error.code`, `error.category`, `error.message`, and
`error.next_action`. `error_text` is a compatibility display alias for the
former `{"error": "kb ask: ..."}` JSON string; machine clients should branch on
the object under `error`.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- JSON-mode classified failures are stdout with exit `1` or `2`.
- Human-mode classified failures are stderr.
- Exit `2` covers argument, active-model, LLM profile, and duplicate transcript
  title errors. Exit `1` covers index, provider, LLM endpoint/response,
  permission, lock, and unknown runtime errors.
- The ask-first stable JSON error envelope is intentionally limited to `kb ask`;
  remember, capture, and import-url retain their documented error behavior.

Source and test anchors: `src/cli-ask.ts:122-237`,
`src/ask-core.ts:255-324`, `src/search-errors-core.ts:82-142`,
`src/cli-ask.test.ts:358-537`, `src/cli-json-contracts.test.ts:179-198`.

## `kb research`

Invocation:

```bash
kb research plan "<question>" --format=json
kb research collect "<question>" --run-dir <path> --format=json
kb research plan "<question>" --include-kb=<name> --exclude-kb=<name> --max-shelves=<n>
```

`kb research` is read-only. `plan` reads KB descriptions and stats, then
deterministically selects shelves and queries. `collect` writes a local run
directory and retrieves evidence using existing hybrid search.

Planner controls are deterministic and do not trigger any model calls:
`--kb=<name>` / `--include-kb=<name>` pins a shelf into the plan,
`--exclude-kb=<name>` removes a shelf from consideration, and
`--max-shelves=<n>` limits automatic shelf selection. The planner treats broad
tokens such as `agent` as insufficient on their own, so domain shelves with
specific matches rank ahead of operational shelves that only share generic
wording.

Plan success envelope:

```json
{
  "schema_version": "kb-research-plan.v1",
  "question": "research question",
  "selected_shelves": [
    {
      "name": "llm-agents",
      "description": "Autonomous LLM agents",
      "file_count": 4,
      "chunk_count": 12,
      "score": 6,
      "reasons": ["1 shelf-name token match", "shelf has indexed-source files"],
      "risks": []
    }
  ],
  "queries": [
    {
      "id": "q1",
      "text": "research question",
      "purpose": "original research question",
      "shelves": ["llm-agents"]
    }
  ],
  "retrieval": { "mode": "hybrid", "k": 5 },
  "risks": []
}
```

Stable plan fields are `schema_version`, `question`, `selected_shelves`,
`queries`, `retrieval`, and `risks`. `retrieval.mode` is currently `hybrid`.
`selected_shelves[].risks` and top-level `risks` include
`dense_index_empty_coverage` when a selected shelf has files but zero dense
chunks; collection still uses hybrid search in that case, but evidence from
that shelf may be lexical-heavy and lower confidence until the index is
refreshed outside the read-only research command.

Collect summary success envelope:

```json
{
  "schema_version": "kb-research-collect-summary.v1",
  "question": "research question",
  "run_dir": "/abs/path/to/run",
  "status": "complete",
  "artifact_paths": {
    "run": "/abs/path/to/run/run.json",
    "plan": "/abs/path/to/run/plan.json",
    "ledger": "/abs/path/to/run/ledger.json",
    "evidence_packet": "/abs/path/to/run/evidence_packet.md",
    "events": "/abs/path/to/run/events.jsonl"
  },
  "evidence_count": 3,
  "risk_count": 0,
  "search_failure_count": 0
}
```

Stable collect summary fields are `schema_version`, `question`, `run_dir`,
`status`, `artifact_paths`, `evidence_count`, `risk_count`, and
`search_failure_count`. `status` is `complete` when all hybrid searches
complete without delegated search failures, and `failed` when at least one
search failed.

Collect artifacts:

- `run.json`: run metadata with `schema_version`, `question`, `command`,
  `run_dir`, `started_at`, `finished_at`, `status`, and `artifact_paths`.
- `plan.json`: the same `kb-research-plan.v1` shape emitted by `plan`.
- `ledger.json`: `kb-research-ledger.v1` with `question`, `retrieval_mode`,
  `entries`, `risks`, and `search_failures`.
- `evidence_packet.md`: markdown packet with Question, Selected Shelves,
  Queries, Evidence Found, Evidence Gaps, and Sources sections. Evidence Found
  is grouped by source file so repeated passages from the same source are
  easier to scan. Duplicate passages from the same source are shown once with
  the query ids that retrieved them.
- `events.jsonl`: structured event stream for collection progress.

Ledger entries have stable `source_id`, `shelf`, `relative_path`,
`line_range`, `query`, `retrieval_mode`, `score`, `excerpt`, `source_kind`,
`source_generation`, and `risk_flags` fields. `line_range`,
`relative_path`, `source_kind`, and `source_generation` can be `null` when the
underlying search metadata does not provide enough information.

Stdout/stderr and exit codes:

- `plan --format=json` writes the plan JSON to stdout and exits `0`.
- `collect --format=json` writes the summary JSON to stdout after artifacts are
  written. It exits `0` for `status=complete` and `1` for `status=failed`.
- Parser errors are stderr and exit `2`.
- Runtime errors before artifact completion are stderr and exit `1`.

## `kb remember`

Invocation:

```bash
printf '%s\n' "note body" | kb remember --kb=<name> --title=<title> --stdin --yes
printf '%s\n' "append body" | kb remember --kb=<name> --append=<path> --stdin --yes
printf '%s\n' "lesson body" | kb remember --lesson --title=<title> --stdin --yes
```

Successful create, append, and append-section writes print JSON by default:

```json
{
  "knowledge_base_name": "project",
  "path": "daily-meeting-notes.md",
  "action": "create",
  "refreshed": false
}
```

Stable success fields:

- `knowledge_base_name`: target KB name.
- `path`: KB-relative path written.
- `action`: one of `create`, `append`, or `append-section`.
- `refreshed`: boolean matching whether `--refresh` was requested and completed.

Optional stable success fields:

- `lesson`: `true` for `--lesson` writes.
- `write_performed`: `true` for successful `--lesson` writes.
- `similarity_check`: present when the semantic preflight ran successfully.
  Stable child fields are `performed`, `candidates_found`, and, for forced
  overrides, `overridden_with_force` and `candidates`.
- `similarity_check.candidates[]`: each candidate has `knowledge_base`,
  `relative_path`, `score`, `chunk`, and `suggested_invocation`.

Stable similarity-guard refusal envelope:

```json
{
  "action": "similarity-check",
  "write_performed": false,
  "decision_hint": {
    "summary": "Similar KB chunks were found before writing.",
    "recommended_agent_actions": []
  },
  "candidates": [
    {
      "knowledge_base": "project",
      "relative_path": "notes.md",
      "score": 0.42,
      "chunk": "matching excerpt",
      "suggested_invocation": "kb remember --kb=project --append=notes.md --stdin --yes"
    }
  ]
}
```

Stable lesson-validation envelope:

```json
{
  "action": "lesson-validation",
  "write_performed": false,
  "lesson": true,
  "knowledge_base_name": "agent-task-lessons",
  "empty_input": true,
  "missing_sections": ["Mistake", "Why it happened", "Better next time"],
  "found_sections": [],
  "skeleton": "## Mistake\n\n...",
  "decision_hint": {
    "summary": "Lesson body is empty...",
    "recommended_agent_actions": []
  }
}
```

Stdout/stderr and exit codes:

- Successful writes print JSON to stdout and exit `0`.
- Similarity-guard refusals print JSON to stdout and exit `3`.
- Lesson validation failures print JSON to stdout by default and exit `2`.
- Argument errors and write/runtime errors print `kb remember: ...` to stderr.
  Argument errors exit `2`; runtime/write errors exit `1`.
- If the default-on similarity guard cannot run, the command can warn on stderr
  and still perform the write. The success JSON remains on stdout.
- `kb remember --suggest` is a human-readable text surface today; do not treat
  it as a JSON contract even if `--format=json` is accepted by the parser.

Source and test anchors: `src/cli-remember.ts:381-400`,
`src/cli-remember.ts:468-491`, `src/cli-remember.ts:544-550`,
`src/cli-remember-similarity.ts:81-93`, `src/cli-remember.test.ts:60-79`,
`src/cli.test.ts:204-272`, `src/cli.test.ts:822-941`.

## `kb capture`

Invocation:

```bash
kb capture --kb=<name> --append=<path> [--allow-fail] [--max-bytes=<N>] [--no-redact] -- <cmd> [args...]
```

Captured stdout and the displayed `$ <cmd>` line are redacted by default before
they are appended. Common credential surfaces include bearer/basic
Authorization headers, cookie headers, dotenv-style secret variables,
credential-bearing URLs, JSON secret fields, and common provider token shapes.
Pass `--no-redact` only when raw output must be preserved.

Successful captures always print JSON:

```json
{
  "knowledge_base_name": "project",
  "path": "snapshots.md",
  "action": "capture",
  "truncated": false,
  "bytes_elided": 0,
  "exit_code": 0,
  "refreshed": false,
  "redaction_summary": {
    "enabled": true,
    "total": 0,
    "by_type": {}
  }
}
```

Stable success fields:

- `knowledge_base_name`: target KB name.
- `path`: KB-relative file path appended.
- `action`: always `capture`.
- `truncated`: whether stdout exceeded `--max-bytes`.
- `bytes_elided`: number of bytes omitted when truncated, otherwise `0`.
- `exit_code`: captured command exit code. This can be non-zero only when
  `--allow-fail` is used.
- `refreshed`: boolean matching whether `--refresh` was requested and completed.
- `redaction_summary`: object describing persisted-content redaction.
  `enabled` is `false` only when `--no-redact` is passed; `total` is the number
  of replacements applied across captured stdout and the displayed command
  line; `by_type` counts replacements by stable detector name. Stable detector
  names are `credential_url`, `authorization_header`, `cookie_header`,
  `json_secret`, `dotenv_secret`, `key_value_secret`, `bearer_token`, and
  `provider_token`.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- There is no stable JSON error envelope. Argument, spawn, command-failure,
  empty-output, path, write, and refresh errors print `kb capture: ...` to
  stderr.
- Argument errors exit `2`; runtime/write/command errors exit `1`.
- The captured child command inherits stderr, so child stderr is not part of the
  JSON contract and can appear beside `kb capture` diagnostics.

Source and test anchors: `src/cli-capture.ts`, `src/cli.test.ts`.

## `kb import-url`

Invocation:

```bash
kb import-url --kb=<name> <url> [--note=<path.md>] [--title=<text>] \
  [--max-bytes=<N>] [--timeout=<ms>] [--max-redirects=<N>] \
  [--allow-local-network] [--refresh]
```

A successful import always prints JSON:

```json
{
  "knowledge_base_name": "research",
  "path": "example-domain.md",
  "action": "import-url",
  "source_url": "https://example.com/",
  "final_url": "https://example.com/",
  "http_status": 200,
  "content_type": "text/html",
  "content_sha256": "fb91d75a6bb430787a61b0aec5e374f580030f2878e1613eab5ca6310f7bbb9a",
  "byte_count": 528,
  "refreshed": false
}
```

Stable success fields:

- `knowledge_base_name`: target KB name.
- `path`: KB-relative path of the newly written note.
- `action`: always `import-url`.
- `source_url`: the URL requested on the command line.
- `final_url`: the URL that served the content after any redirects.
- `http_status`: terminal HTTP status (always `2xx` on success).
- `content_type`: response content type, parameters stripped.
- `content_sha256`: SHA-256 of the downloaded response body.
- `byte_count`: size of the downloaded response body in bytes.
- `refreshed`: boolean matching whether `--refresh` was requested and completed.

The written note carries a YAML frontmatter provenance block — `title`,
`source_url`, optional `resolved_url` (only when it differs from `source_url`),
`fetched_at`, `content_sha256`, `content_type`, `http_status`, `byte_count` —
followed by the extracted plain text.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- There is no stable JSON error envelope. Argument, fetch (scheme / SSRF /
  redirect / size / timeout), extraction, write, and refresh errors print
  `kb import-url: ...` to stderr.
- Argument errors exit `2`; runtime/fetch/write errors exit `1`.
- Private, loopback, and link-local addresses are refused by default; pass
  `--allow-local-network` to permit them.

Source and test anchors: `src/cli-import-url.ts:283-299`,
`src/url-snapshot.ts:175-205`, `src/url-snapshot.ts:395-470`,
`src/cli-import-url.test.ts:132-330`.

## `kb where`

Invocation:

```bash
kb where --topic="<query>" --format=json [--threshold=<float>] [--k=<int>] [--model=<id>]
```

Recommendation envelope:

```json
{
  "recommended_kb": "project",
  "existing_target": "notes/status.md",
  "confidence": 0.4,
  "suggested_invocation": "kb remember --kb=project --append=notes/status.md --stdin --yes"
}
```

No-match envelope:

```json
{
  "recommended_kb": null,
  "results": []
}
```

Stable fields:

- `recommended_kb`: KB name, or `null` when no usable recommendation exists.
- `existing_target`: KB-relative path when the best file is under the confidence
  threshold, otherwise `null`.
- `confidence`: FAISS distance used for the decision. Lower is closer.
- `suggested_invocation`: copyable `kb remember` command for append or create.
- In the no-match envelope, `results: []` is stable.

Stdout/stderr and exit codes:

- JSON recommendations and no-match envelopes are stdout with exit `0`.
- There is no stable JSON error envelope. Argument/config/runtime errors print
  `kb where: ...` to stderr.
- Argument and active-model resolution errors exit `2`; runtime/index/search
  errors exit `1`.

Source and test anchors: `src/cli-where.ts:139-157`,
`src/cli-where.ts::runWhere`, `src/cli-where.test.ts:16-57`,
`src/cli-where.test.ts:60-127`.

## `kb doctor`

Invocation:

```bash
kb doctor --format=json
kb doctor --endpoints --format=json
kb doctor --locks --format=json
kb doctor --kb-symlinks --format=json
kb doctor --bug-report=/tmp --format=json
kb doctor --bug-report=/tmp --include-command -- node -e 'process.exit(1)'
```

Report envelope:

```json
{
  "status": "ok",
  "checks": [
    { "name": "active_model", "status": "ok", "detail": "ollama__nomic-embed-text-latest" }
  ],
  "active_model": {
    "model_id": "ollama__nomic-embed-text-latest",
    "provider": "ollama",
    "model_name": "nomic-embed-text:latest"
  },
  "index": {
    "path": "/path/to/.faiss",
    "binary_path": "/path/to/.faiss/models/.../index.v3/faiss.index",
    "version": "index.v3",
    "mtime": "2026-05-03T15:33:56.964Z"
  },
  "stale_counts_by_kb": {
    "project": { "modified_files": 0, "new_files": 0 }
  },
  "filesystem": {
    "enumeration_failures": {
      "failure_count": 0,
      "failures": []
    }
  },
  "backend": {
    "provider": "ollama",
    "healthy": true,
    "detail": "Ollama http://localhost:11434 is reachable..."
  },
  "reranker": {
    "enabled": false,
    "model": "Xenova/ms-marco-MiniLM-L-6-v2",
    "top_n": 40,
    "status": "ok",
    "cache_path": null,
    "detail": "KB_RERANK is off"
  },
  "llm_endpoint": {
    "status": "ok",
    "endpoint": "http://127.0.0.1:8080/v1/chat/completions",
    "health_url": "http://127.0.0.1:8080/health",
    "endpoint_source": "profile",
    "profile_name": "local-research-agent",
    "profile_mode": "external",
    "managed_by": "local-research-agent",
    "unit_name": null,
    "health_ok": true,
    "chat_ok": true,
    "detail": "ready; profile=local-research-agent; source=profile; ...",
    "next_action": null
  },
  "gate_llm_endpoint": {
    "name": "gate_llm_endpoint",
    "kind": "http",
    "status": "skipped",
    "configured": false,
    "target": null,
    "source": "not_configured",
    "detail": "KB_RELEVANCE_GATE is not enabled"
  },
  "llm_calls": {
    "ask": {
      "count": 3,
      "errors": 0,
      "prompt_tokens": 420,
      "completion_tokens": 96,
      "latency_ms": {
        "buckets": [0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0],
        "count": 3,
        "sum_ms": 42.5,
        "since_started_at": "2026-05-03T15:30:00.000Z"
      }
    }
  },
  "cli": {
    "version": "0.4.0",
    "package_root": "/path/to/package",
    "invoked_path": "/path/to/kb",
    "symlinked_checkout_path": "/path/to/checkout"
  },
  "git": {
    "branch": "main",
    "head": "abc123",
    "origin_main": "def456",
    "relation": "behind"
  },
  "last_index_update": {
    "status": "never_run"
  }
}
```

Stable fields:

- `status`: `ok`, `warn`, or `error`.
- `checks[]`: each check has `name`, `status`, and `detail`.
- `active_model`: `model_id`, `provider`, and `model_name`, each string or
  `null`.
- `index`: `path`, `binary_path`, `version`, and `mtime`.
- `stale_counts_by_kb`: object keyed by KB name with `modified_files` and
  `new_files`.
- `filesystem.enumeration_failures`: aggregate diagnostics for KB filesystem
  walks used by staleness/freshness checks. `failure_count` is the total number
  of failed directory reads; `failures[]` is a capped sample with `kbName`,
  `path`, `code`, and `message`. A failure to enumerate the knowledge-base root
  itself is reported with `kbName` set to `"(root)"`. Non-zero counts mean
  stale/new-file counts may be partial.
- `backend`: `provider`, `healthy`, and `detail`.
- `reranker`: RFC 019 reranker readiness. Stable fields are `enabled`,
  `model`, `top_n`, `status`, `cache_path`, and `detail`; `cache_path` is
  `null` when no local Transformers.js cache candidate is known.
- `llm_endpoint`: local LLM readiness for `kb ask`. `status` is `ok`, `warn`,
  or `skipped`; failed LLM readiness is a warning because search health can
  still be usable. The chat-completion probe loads a chat model on the GPU
  (and, on Ollama, inherits `OLLAMA_KEEP_ALIVE`), so the aggregate `kb doctor`
  does **not** run it by default: the status is `skipped` and no chat
  completion is issued, so a periodic `kb doctor --format=json` liveness probe
  cannot pin a chat model (issue #966). Pass `--llm` (or use `--endpoints`) to
  run the probe. `endpoint_source` is `env`, `profile`, `default`, or
  `unresolved`. `profile_name`, `profile_mode`, `managed_by`, and `unit_name`
  describe the resolved profile/ownership when known (still populated when
  skipped). `health_ok` checks the derived `/health` URL and `chat_ok` checks
  an OpenAI-compatible chat completion (both `false` when skipped).
  `next_action` is `null` when ready, otherwise a human-readable repair hint.
- `gate_llm_endpoint`: explicitly configured relevance-gate judge readiness.
  `status` is `ok`, `error`, or `skipped`; the row is skipped when the gate is
  disabled, the explicit endpoint is unset, the fake judge is active, or the
  chat probe is off by default (see `llm_endpoint` above — opt in with
  `--llm`/`--endpoints`). A configured but unhealthy gate is surfaced as a
  `warn` entry in `checks[]` because retrieval remains fail-soft while the
  top-level row retains its `error` status.
- `llm_calls`: object keyed by the bounded `ask`, `gate`, or `preface`
  operation. Each entry contains calls, errors, reported prompt/completion
  token totals, and a process-lifetime latency histogram.
- `cli`: `version`, `package_root`, `invoked_path`, and
  `symlinked_checkout_path`.
- `git`: either `null` or an object with `branch`, `head`, `origin_main`, and
  `relation`.
- `last_index_update`: the latest update summary. Fresh processes use the
  compact persisted summary for the active model when no update has run in the
  current process. The object shape is shared with stats/manager observability;
  agents should branch first on `last_index_update.status`.
  When `KB_REFRESH_QUIESCE_MS` is non-zero, recently modified files or files
  that change during the refresh scan are deferred and reported additively via
  `warning_count` and `warnings[]`. Warning entries contain `relative_path`,
  stable `code`, `message`, and may include numeric `mtime_age_ms` and
  `quiesce_ms`. Stable codes are `KB_REFRESH_NOT_QUIESCENT` and
  `KB_REFRESH_FILE_CHANGED_DURING_SCAN`.
  Filesystem enumeration failures during refresh are reported as additive
  `failure_count` / `failures[]` entries with `phase: "enumeration"` and make
  the summary `status: "partial"` rather than silently treating skipped
  directories as absent.

Source and test anchors: `src/cli-doctor-report.ts::buildDoctorReport`,
`src/cli-doctor.test.ts:717-1084`.

Stdout/stderr and exit codes:

- JSON reports are stdout. The command exits `0` when `status` is `ok` or
  `warn`, and exits `1` when `status` is `error`.
- There is no separate JSON error envelope; failing health checks are encoded in
  the report with `status: "error"`.
- Argument errors print `kb doctor: ...` to stderr and exit `2`.

`kb doctor --locks --format=json` emits a focused lock report without running
the aggregate backend/index checks:

```json
{
  "schema_version": "kb.doctor.locks.v1",
  "status": "warn",
  "faiss_index_path": "/path/to/.faiss",
  "models_root": "/path/to/.faiss/models",
  "generated_at": "2026-05-22T00:00:00.000Z",
  "stale_threshold_ms": 10000,
  "summary": {
    "total": 1,
    "held": 0,
    "stale_suspected": 1,
    "unknown": 0
  },
  "locks": [
    {
      "kind": "model_write",
      "model_id": "ollama__nomic-embed-text-latest",
      "model_name": "nomic-embed-text:latest",
      "resource_path": "/path/to/.faiss/models/ollama__nomic-embed-text-latest",
      "lock_path": "/path/to/.faiss/models/ollama__nomic-embed-text-latest/.kb-write.lock",
      "owner_path": "/path/to/.faiss/models/ollama__nomic-embed-text-latest/.kb-write.lock.owner.json",
      "present": true,
      "lock_kind": "directory",
      "mtime": "2026-05-22T00:00:00.000Z",
      "age_ms": 60000,
      "stale_threshold_ms": 10000,
      "stale_suspected": true,
      "owner": {
        "pid": 12345,
        "live": false,
        "command": "kb search --refresh docs",
        "cwd": "/workspace",
        "hostname": "host",
        "started_at": "2026-05-22T00:00:00.000Z",
        "source": "metadata",
        "detail": null
      },
      "status": "stale",
      "next_action": "The recorded owner PID is no longer live; verify no writer is running before removing the lock path.",
      "warnings": []
    }
  ]
}
```

Stable lock-report fields:

- `schema_version`: currently `kb.doctor.locks.v1`.
- `status`: `ok`, `warn`, or `error`. Suspected stale locks are `warn`;
  unreadable or malformed lock paths are `error`.
- `summary`: counts scanned model dirs, actively held locks, suspected stale
  locks, and unknown lock states.
- `locks[]`: one `model_write` entry per model directory. `present` and
  `lock_kind` describe the lock path; `age_ms` is the lock heartbeat age;
  `stale_suspected` is true when the heartbeat is older than the stale
  threshold or the recorded owner PID is dead.
- `owner`: best-effort owner metadata. New write locks record PID, command,
  cwd, hostname, and start time beside the lock; older locks may report
  `source: "none"`.
- `next_action`: conservative guidance. The command never deletes locks.

`kb doctor --kb-symlinks --format=json` emits a focused KB-root symlink
inventory without running the aggregate backend/index checks:

```json
{
  "schema_version": "kb.doctor.kb_symlinks.v1",
  "status": "warn",
  "inventory": {
    "root_dir": "/path/to/kbs",
    "root_realpath": "/path/to/kbs",
    "summary": {
      "total": 3,
      "inside_root": 1,
      "escaping": 1,
      "broken": 1,
      "loop_or_error": 0,
      "scan_error_count": 0,
      "sample_limit": 5
    },
    "symlinks": [
      {
        "kbName": "project",
        "path": "/path/to/kbs/project/outside.md",
        "relative_path": "project/outside.md",
        "link_target": "/tmp/outside.md",
        "resolved_target": "/tmp/outside.md",
        "classification": "escaping",
        "error_code": null,
        "error_message": null
      }
    ],
    "scan_errors": []
  }
}
```

Stable KB symlink report fields:

- `schema_version`: currently `kb.doctor.kb_symlinks.v1`.
- `status`: `ok` when no symlinks or only inside-root symlinks are found,
  `warn` when escaping, broken, or loop/error symlinks are found, and `error`
  when directory scanning itself fails.
- `inventory.summary`: total symlink count, per-classification counts,
  scan-error count, and the capped example `sample_limit`.
- `inventory.symlinks[]`: capped examples discovered with `lstat`. Symlink
  directories are reported as symlinks and are not followed. `classification`
  is `inside_root`, `escaping`, `broken`, or `loop_or_error`.
- `inventory.scan_errors[]`: capped directory or `lstat` failures with `path`,
  `code`, and `message`.

`kb doctor --bug-report[=<dir>]` writes a timestamped support bundle directory
under `<dir>` (default: current directory). The bundle contains:

- `manifest.json`: schema `kb.doctor.bug_report.v1`, created timestamp, file
  list, bundle path, intended POSIX modes (`0700` directory / `0600` files),
  and aggregate redaction counts. The directory and files are created with
  those private modes on POSIX hosts.
- `doctor.json`: redacted aggregate doctor report.
- `stats.json`: captured `kb stats --format=json` payload or failure metadata.
- `logs-recent.json`: recent canonical log summaries when a log file is
  configured.
- `runtime.json`: Node/package/platform metadata plus redacted relevant
  environment settings.
- `README.md`: human-readable explanation of the bundle contents and residual
  sensitivity.
- `command.json`: only when `--include-command -- <cmd>` is passed. Records the
  support command, exit code, duration, stdout byte count, stderr byte count,
  and redacted stderr tail. It does not persist stdout content.

The command prints the bundle path in markdown mode. With `--format=json`, it
prints the manifest shape:

```json
{
  "schema_version": "kb.doctor.bug_report.v1",
  "bundle_dir": "/tmp/kb-bug-report-20260522T010203Z",
  "created_at": "2026-05-22T01:02:03.000Z",
  "files": ["README.md", "doctor.json", "manifest.json", "runtime.json"],
  "intended_directory_mode": "0700",
  "intended_file_mode": "0600",
  "redaction_summary": {
    "enabled": true,
    "total": 1,
    "by_type": { "provider_token": 1 }
  }
}
```

The bundle intentionally excludes knowledge-base note contents and raw API
keys. KB names, paths, model names, and log metadata may remain sensitive and
should be reviewed before public posting.

`kb doctor --endpoints --format=json` emits the focused endpoint-readiness
schema instead of the full report:

```json
{
  "schema_version": "kb.doctor.endpoints.v1",
  "status": "ok",
  "endpoints": [
    {
      "name": "mcp_bind",
      "kind": "bind",
      "status": "ok",
      "configured": true,
      "target": "127.0.0.1:8765",
      "source": "env",
      "detail": "bind target is available"
    }
  ]
}
```

Endpoint rows use `status: "ok" | "warn" | "error" | "skipped"`. The current
row names are `mcp_bind`, `kb_daemon`, `embedding_ollama`, `llm_endpoint`, and
`gate_llm_endpoint`. The gate row is probed only when
`KB_RELEVANCE_GATE=on` and `KB_GATE_LLM_ENDPOINT` is explicitly configured.
Skipped rows mean the relevant endpoint is not configured, the gate is
disabled, or the fake judge is active in the current process environment/profile
state. The command exits `1` only when the focused endpoint report has overall
`status: "error"`.

Source and test anchors: `src/cli-doctor-llm.ts::readLlmEndpointHealth`,
`src/cli-doctor-endpoints.ts::buildEndpointReadinessReport`,
`src/cli-doctor-endpoints.ts::readKbDaemonEndpointHealth`,
`src/cli-doctor-endpoints.ts::probeTcpBind`,
`src/cli-doctor-endpoints.ts::formatEndpointReadinessMarkdown`,
`src/cli-doctor.test.ts:1425-1715`,
`src/cli-json-contracts.test.ts:215-237`.

## `kb diagnose`

Invocation:

```bash
kb diagnose --request-id=<id> --repro-bundle=<dir> [--file=<path>] [--format=json]
kb diagnose --request-id=<id> --repro-bundle=<dir> --query-file=query.txt [--include-content] [--format=json]
```

`kb diagnose` writes a private request-id diagnostic bundle that bridges
canonical logs and the existing `kb explain --repro-bundle` surface. The root
bundle contains:

- `manifest.json`: schema `kb.diagnose.repro_bundle.v1`, selected event
  summary, raw-query match checks, nested explain replay status, file list, and
  aggregate redaction counts.
- `canonical-events.json`: redacted canonical log events for the request id.
- `README.md`: sharing guidance and residual sensitivity notes.
- `explain/`: only when a raw query is supplied by `--query`, `--query-file`, or
  `--stdin`; contains the normal `kb explain --repro-bundle` files.
- `explain-stderr.txt`: only when the nested explain replay writes stderr.

The manifest shape is:

```json
{
  "schema_version": "kb.diagnose.repro_bundle.v1",
  "bundle_dir": "/tmp/kb-diag",
  "created_at": "2026-06-20T11:22:33.000Z",
  "source_log": "/tmp/kb.log",
  "request_id": "req-1",
  "event_count": 1,
  "selected_event": {
    "cmd": "kb search",
    "model_id": "ollama__nomic-embed-text-latest",
    "kb_scope": "work",
    "query_sha256": "0123456789abcdef",
    "query_len_chars": 18,
    "k": 5,
    "threshold": 2,
    "took_ms": 42
  },
  "raw_query": {
    "supplied": true,
    "source": "--query-file",
    "query_sha256_matches": true,
    "query_len_chars_matches": true
  },
  "explain": {
    "attempted": true,
    "exit_code": 0,
    "bundle_dir": "explain",
    "inferred_args": ["<raw-query>", "--repro-bundle=/tmp/kb-diag/explain"],
    "stderr_file": null
  },
  "files": ["README.md", "canonical-events.json", "explain", "manifest.json"],
  "redaction_summary": {
    "enabled": true,
    "total": 0,
    "by_type": {}
  }
}
```

Without a raw query, replay is skipped and nullable replay fields remain null:

```json
{
  "schema_version": "kb.diagnose.repro_bundle.v1",
  "bundle_dir": "/tmp/kb-diag",
  "created_at": "2026-06-20T11:22:33.000Z",
  "source_log": "/tmp/kb.log",
  "request_id": "req-1",
  "event_count": 1,
  "selected_event": {
    "cmd": "kb search",
    "model_id": "ollama__nomic-embed-text-latest",
    "kb_scope": "work",
    "query_sha256": "0123456789abcdef",
    "query_len_chars": 18,
    "k": 5,
    "threshold": 2,
    "took_ms": 42
  },
  "raw_query": {
    "supplied": false,
    "source": null,
    "query_sha256_matches": null,
    "query_len_chars_matches": null
  },
  "explain": {
    "attempted": false,
    "exit_code": null,
    "bundle_dir": null,
    "inferred_args": [],
    "stderr_file": null
  },
  "files": ["README.md", "canonical-events.json", "manifest.json"],
  "redaction_summary": {
    "enabled": true,
    "total": 0,
    "by_type": {}
  }
}
```

Canonical logs never contain raw query text. Supplying a raw query is an
explicit replay input; review `explain/query.txt` before sharing the bundle.
Candidate chunk content is still excluded unless `--include-content` is passed.

Source and test anchors: `src/cli-diagnose.ts:17-615`,
`src/cli-diagnose.test.ts:1-277`, `src/cli-json-contracts.test.ts:298-338`.

## `kb logs`

Invocation:

```bash
kb logs recent --format=json [--limit=<n>] [--file=<path>]
kb logs recent --degraded --format=json [--limit=<n>] [--file=<path>]
kb logs show --request-id=<id> --format=json [--file=<path>]
kb logs show --query-sha=<hash> --format=json [--file=<path>]
kb logs recent --format=csv|tsv|ndjson [--limit=<n>] [--file=<path>]
```

Report envelope:

```json
{
  "schema_version": "kb.logs.v1",
  "action": "show",
  "source": "/tmp/kb.log",
  "filters": { "request_id": "req-1" },
  "scanned_line_count": 10,
  "canonical_event_count": 3,
  "ignored_line_count": 6,
  "malformed_canonical_line_count": 1,
  "slow_event_count": 0,
  "degraded_event_count": 1,
  "result_count": 1,
  "events": [
    {
      "ts": "2026-05-18T20:00:00.000Z",
      "request_id": "req-1",
      "process": "cli",
      "cmd": "kb search",
      "query_sha256": "0123456789abcdef",
      "took_ms": 42,
      "timings": { "embed_ms": 10, "faiss_ms": 20, "format_ms": 3 },
      "cache": "miss",
      "result_count": 3,
      "degraded": true,
      "degraded_stages": [
        { "stage": "gate", "reason": "judge failed" }
      ],
      "top_sources": ["docs/a.md"],
      "error": { "code": "PROVIDER_TIMEOUT", "category": "provider" },
      "recovery_hint": "Run `kb doctor`."
    }
  ]
}
```

Stable fields:

- `schema_version` is `kb.logs.v1`.
- `action` is `recent`, `show`, or `summary`.
- `source` is the resolved log file path. Resolution uses `--file`, then
  `LOG_FILE`, then existing local default paths.
- Counts report the scan outcome before filtering.
- `filters.degraded: true` is present for `--degraded`; the filter keeps only
  canonical event summaries whose aggregate `degraded` field is true.
- `events[]` contains summaries of `kb-canonical.v1` lines only. Text log
  lines are ignored. Each event includes `timings`; optional fields are
  present only when the canonical log line carried them. Degraded summaries
  preserve `degraded` and `degraded_stages[]` when present.

Delimited formats:

- `--format=csv` and `--format=tsv` emit a header row, even when no events
  match.
- `--format=ndjson` emits one compact event object per line and no envelope.
- Recent/show row columns are `ts`, `request_id`, `process`, `event`, `cmd`,
  `tool`, `model_id`, `kb_scope`, `query_sha256`, `took_ms`, `slow`,
  `degraded`, `degraded_stages`, `result_count`, `top_score`, `top_sources`,
  `cache`, `query_cache`, `error`, `recovery_hint`, `timings`, `gate`, and
  `rerank`.
- `kb logs --summary --format=csv|tsv|ndjson` emits one aggregate row with
  columns `total_requests`, `success`, `error`, `latency_count`,
  `latency_min_ms`, `latency_p50_ms`, `latency_p95_ms`, `latency_p99_ms`,
  `latency_max_ms`, `by_error_code`, `by_error_category`, and `slowest`.

Stdout/stderr and exit codes:

- JSON reports are stdout. No matches still exit `0` with `result_count: 0`.
- If no log file is discoverable, JSON output uses an error envelope with
  `schema_version: "kb.logs.v1"` and exits `2`.
- Argument errors print `kb logs: ...` to stderr and exit `2`.
- File read failures use a JSON error envelope and exit `1`.

Source and test anchors: `src/cli-logs.ts:114-161`,
`src/cli-logs.ts:222-259`, `src/cli-logs.ts:309-390`,
`src/cli-logs.test.ts:68-174`.

## `kb eval`

Invocation:

```bash
kb eval <fixture.yml|json> --format=json [--model=<id>] [--k=<int>] [--threshold=<float>]
kb eval <fixture.yml|json> --format=csv|tsv|ndjson [--model=<id>] [--k=<int>] [--threshold=<float>]
```

Report envelope:

```json
{
  "total": 1,
  "passed": 1,
  "failed": 0,
  "gate_failed": 0,
  "cases": [
    {
      "name": "deployment runbook",
      "query": "rollback procedure",
      "kb": "work",
      "gate": true,
      "passed": true,
      "failures": [],
      "warnings": [],
      "result_count": 3,
      "duplicate_groups": 0
    }
  ]
}
```

Stable fields:

- Top-level `total`, `passed`, `failed`, `gate_failed`, and `cases`.
- `cases[]`: `name`, `query`, optional `kb`, `gate`, `passed`, `failures`,
  `warnings`, `result_count`, and `duplicate_groups`.

Delimited formats:

- `--format=csv` and `--format=tsv` emit a header row, even when the fixture has
  no cases.
- `--format=ndjson` emits one compact case object per line and no top-level
  aggregate envelope.
- Standard eval row columns are `name`, `query`, `kb`, `gate`,
  `requested_mode`, `effective_mode`, `passed`, `failure_count`,
  `warning_count`, `result_count`, `duplicate_groups`, `failures`, `warnings`,
  `diversity_metrics`, and `ranked_metrics`.
- `kb eval --compare-index --format=csv|tsv|ndjson` emits one row per compared
  case with columns `name`, `query`, `kb`, `mode`, `before_result_count`,
  `after_result_count`, `result_count_delta`, `before_mean_score`,
  `after_mean_score`, `mean_score_delta`, `new_sources`, `dropped_sources`,
  and `rank_changes`.

Stdout/stderr and exit codes:

- JSON reports are stdout.
- Exit `0` means no gated case failed. Ungated failures are reported in JSON as
  warnings/failures but still exit `0`.
- Exit `1` means at least one gated case failed, or a runtime/index/search error
  occurred before a report could be produced.
- Exit `2` covers argv and fixture loading/normalization errors.
- There is no stable JSON error envelope. Errors before report construction
  print `kb eval: ...` to stderr.

Source and test anchors: `src/cli-eval.ts:136-142`,
`src/cli-eval.ts:198-216`, `src/retrieval-eval.ts:45-63`,
`src/retrieval-eval.ts:140-153`, `src/retrieval-eval.test.ts:38-74`,
`src/retrieval-eval.test.ts:140-156`.

## `kb eval-gate`

The RFC 018 relevance-gate validation harness. Two modes, gated by `--m1`:

- **M0 (default)** — "validate before build". Answers each query twice (raw
  top-k vs. gate-simulated top-k via threshold surgery) and grades both for
  downstream quality. Live with `--endpoint` (and optionally `--model`), or
  simulation with `--dry-run` / when no endpoint is reachable.
- **M1 (`--m1`)** — canary against the real gate (`KB_RELEVANCE_GATE=on`,
  Stage B judge live). Requires a reachable endpoint. Reports downstream
  answer quality, recall on known-good fixtures, position-swap probe,
  `KB_GATE_SCORE_FLOOR` sweep, BM25-veto calibration, and go/no-go.

Invocation:

```bash
kb eval-gate <fixture.yml|json> --format=json [--endpoint=<url>] [--model=<id>]
             [--dry-run] [--calibration=<path>] [--out=<path>]
kb eval-gate <fixture.yml|json> --m1 --format=json --endpoint=<url>
             [--model=<id>] [--score-floor=<n>] [--floor-sweep=lo:hi:step]
             [--calibration=<path>] [--out=<path>]
```

M0 report envelope:

```json
{
  "meta": {
    "fixturePath": "docs/testing/fixtures/rfc-018-gate-eval/queries.yml",
    "mode": "live",
    "answererModel": "llama-3.1",
    "graderModel": "llama-3.1",
    "generatedAt": "2026-05-21T08:30:00.000Z"
  },
  "summary": {
    "case_count": 24,
    "kb_names": ["operating-environment"],
    "has_answer_count": 18,
    "no_good_answer_count": 6,
    "no_good_answer_ratio": 0.25,
    "directional_pass": true,
    "epsilon": 0.05,
    "no_good_answer_delta": -0.08,
    "has_answer_delta": -0.02,
    "empty_verdict_fire_rate": 0.12,
    "empty_verdict_fire_count": 3,
    "per_chunk_drop_no_good_answer_delta": -0.04,
    "per_chunk_drop_has_answer_delta": -0.01,
    "answer_present_but_distant_count": 2,
    "judge_false_empty_count": 0,
    "judge_false_empty_rate": 0,
    "grader_admissibility": null
  },
  "cases": [
    {
      "name": "deployment runbook",
      "kb": "operating-environment",
      "bucket": "has_answer",
      "fixture_class": "in_kb",
      "gated_verdict": "kept",
      "empty_fired": false,
      "conditions": [
        { "label": "raw", "outcome": "answered_correctly", "passages": 5 },
        { "label": "gated", "outcome": "answered_correctly", "passages": 3 }
      ]
    }
  ]
}
```

Stable fields:

- `meta.mode` is `"live"` or `"simulation"`.
- `summary.directional_pass` is the pre-registered RFC 018 M0 go/no-go boolean.
- `summary.empty_verdict_fire_rate`, `summary.per_chunk_drop_no_good_answer_delta`,
  `summary.judge_false_empty_rate` are the three pre-registered M0 numbers.
- `cases[].bucket` is `"has_answer"` or `"no_good_answer"`.
- `cases[].fixture_class` is `"in_kb"`, `"adjacent"`, or `"out_of_kb"`.

The M1 (`--m1`) JSON report has a different shape (canary measurements, sweep
points, recommendation). See `src/relevance-gate-m1.ts:toM1JsonReport` and
`docs/rfcs/018-m1-canary-report.md` for the field list.

Stdout/stderr and exit codes:

- JSON report on stdout, plus `--out=<path>` mirrors the report to a file.
- Exit `0` always for M0 (the harness "runs straight through" by design).
- Exit `2` for argv/fixture errors and for `--m1` without a reachable endpoint.
- Exit `1` only for an M1 run that fails after the endpoint probe succeeded.

Source and test anchors: `src/cli-eval-gate.ts:58-138`,
`src/cli-eval-gate.ts:163-237`, `src/cli-eval-gate.ts:244-303`,
`src/cli-eval-gate.ts:493-529`, `src/relevance-gate-m1.ts:822-940`,
`src/cli-json-contracts.test.ts` (eval-gate goldens).

## `kb feedback`

Records and promotes per-KB relevance judgments. The ledger lives in
`<kb>/.index/relevance-feedback.jsonl`. Promotion converts every ledger row
for a single query into a `kb eval` fixture case, so accumulated judgments
become regression coverage.

Invocation:

```bash
kb feedback add --kb=<name> --query=<text> --source=<rel-path>
                [--chunk-id=<id>] [--verdict=relevant|irrelevant|stale|misleading]
                [--relevance=0..3] [--task-context=<text>] [--note=<text>]
                [--group=<label>]... --format=json
kb feedback list --kb=<name> [--query=<text>] [--limit=<int>] --format=json
kb feedback promote --kb=<name> --query=<text> [--name=<case-name>]
                    [--k=<int>] [--mode=dense|lexical|hybrid|auto] [--gate]
                    [--fixture=<path> --yes] --format=json
kb feedback summary --kb=<name> [--query=<text>] [--top=<int>] --format=json
```

`add` envelope:

```json
{
  "ledger_path": "/home/jean/knowledge_bases/work/.index/relevance-feedback.jsonl",
  "entry": {
    "schema_version": "kb-feedback.v1",
    "id": "3f2b8c1e-9d4a-4e6f-8a7b-2c5d1e0f9a84",
    "kb": "work",
    "created_at": "2026-05-21T09:15:00.000Z",
    "query": "rollback procedure",
    "source": "runbooks/deploy.md",
    "chunk_id": "work/runbooks/deploy.md#L42-L78",
    "verdict": "relevant",
    "relevance": 3,
    "task_context_hash": "0123…",
    "note": "matches step 3 in deploy.md",
    "groups": ["runbook"]
  }
}
```

`list` envelope:

```json
{
  "ledger_path": "/home/jean/knowledge_bases/work/.index/relevance-feedback.jsonl",
  "entries": [
    { "id": "…", "kb": "work", "created_at": "…", "query": "…", "source": "…", "verdict": "relevant", "relevance": 3 }
  ]
}
```

`promote` envelopes:

```json
{
  "query": "rollback procedure",
  "fixture_path": null,
  "wrote": false,
  "fixture_yaml": "gate: false\ncases:\n  - name: rollback procedure\n    ...\n"
}
```

```json
{
  "fixture_path": "docs/testing/feedback-fixture.yml",
  "wrote": true,
  "created": false,
  "case_count": 7
}
```

`summary` envelope (read-only aggregate of the ledger):

```json
{
  "schema_version": "kb-feedback-summary.v1",
  "kb": "work",
  "ledger_path": "/home/jean/knowledge_bases/work/.index/relevance-feedback.jsonl",
  "query": null,
  "top": 10,
  "malformed_line_count": 0,
  "total_entries": 7,
  "distinct_queries": 2,
  "distinct_sources": 4,
  "verdict_counts": { "relevant": 3, "irrelevant": 2, "stale": 1, "misleading": 1 },
  "relevant_share": 0.4286,
  "mean_relevance": 0.8571,
  "group_counts": [
    { "group": "procedure", "count": 2 },
    { "group": "runbook", "count": 1 }
  ],
  "top_flagged_sources": [
    {
      "source": "notes/unrelated.md",
      "flagged_count": 2,
      "verdict_counts": { "relevant": 0, "irrelevant": 2, "stale": 0, "misleading": 0 },
      "last_flagged_at": "2026-05-20T14:02:00.000Z"
    },
    {
      "source": "runbooks/old-deploy.md",
      "flagged_count": 2,
      "verdict_counts": { "relevant": 1, "irrelevant": 0, "stale": 1, "misleading": 1 },
      "last_flagged_at": "2026-05-21T09:15:00.000Z"
    }
  ]
}
```

Stable fields:

- Every envelope includes the ledger path; `add` returns the new `entry`.
- `entry.verdict` is one of `relevant`, `irrelevant`, `stale`, `misleading`.
- `entry.relevance` is `0..3`. Non-relevant verdicts default to `0`; `relevant`
  defaults to `3` unless `--relevance` overrides.
- `entry.schema_version` is `kb-feedback.v1` (`FEEDBACK_LEDGER_SCHEMA_VERSION`);
  `relevance-feedback.jsonl` is only the ledger file name.
- `entry.id` is a random UUID (`crypto.randomUUID()`) unless the programmatic
  caller supplies one.
- `entry.task_context_hash` is the hex SHA-256 of `--task-context` and is
  present only when that flag was passed; the raw text is never stored.
- `promote` is read-only without `--fixture --yes`; the preview includes the
  full `fixture_yaml` so an operator can review before writing.
- Promote-with-write returns `case_count` (the fixture's case count after the
  append) and `created` (`true` if the fixture file did not exist).
- `summary` never writes: it does not create `.index/` or the ledger. A missing
  or empty ledger yields a zero summary (all counts `0`, empty arrays) and
  exit `0`.
- `summary` counts rows (judgments), not distinct query/source pairs: a source
  judged twice counts twice. `--query` is an exact match on the row's query and
  filters every count except `malformed_line_count`.
- `summary.malformed_line_count` is the number of unparseable (torn) ledger
  lines skipped. It covers the whole ledger even with `--query`, because a torn
  line has no readable query. A well-formed row with an invalid schema still
  fails the command with exit `1`.
- `summary.verdict_counts` always has all four verdict keys.
- `summary.relevant_share` is `verdict_counts.relevant / total_entries`, rounded
  to 4 decimals; `null` when `total_entries` is `0`. It uses the stored verdict
  only. Every row has a verdict: when `add` got only `--relevance`, it stored
  `irrelevant` for `0` and `relevant` for any value above `0`. A row written with
  `--verdict=relevant --relevance=0` counts as relevant here, although
  `promote` (which requires `relevance > 0`) leaves it out of
  `required_sources`.
- `summary.mean_relevance` is the mean graded relevance (`0..3`) over all
  counted rows, rounded to 4 decimals; `null` when there are no rows.
- `summary.group_counts` counts rows per group label (a row with two labels
  counts once for each; unlabelled rows are not counted), sorted by `count`
  descending, then `group` ascending.
- `summary.top_flagged_sources` lists sources with at least one `irrelevant`,
  `stale`, or `misleading` row. `flagged_count` is the number of such rows;
  `verdict_counts` covers every counted row for that source, relevant ones
  included; `last_flagged_at` is the newest flagged row's `created_at`. Sorted by
  `flagged_count` descending, then `source` ascending, and cut to `top`
  (`--top`, default `10`).

Stdout/stderr and exit codes:

- Reports on stdout. Errors print `kb feedback: <message>` to stderr.
- Exit `0` on success.
- Exit `2` on argv errors and missing KB.
- Exit `1` on ledger I/O or fixture-write failures.

Source and test anchors:

- `src/cli-feedback.ts::FEEDBACK_HELP` and `src/cli-feedback.ts::runFeedback`
  — help text, argument parsing and action dispatch.
- `src/cli-feedback.ts::writeFeedbackAddResult`,
  `src/cli-feedback.ts::writeFeedbackListResult`,
  `src/cli-feedback.ts::writeFeedbackPromotePreview` and
  `src/cli-feedback.ts::writeFeedbackPromoteWriteResult` — the `add`, `list`
  and `promote` envelopes.
- `src/cli-feedback.ts::buildFeedbackSummaryReport` and
  `src/cli-feedback.ts::renderFeedbackSummaryMarkdown` — the `summary`
  envelope and its Markdown rendering.
- `src/feedback-ledger.ts::buildFeedbackEntry` — entry id, schema version,
  defaults and task-context hash.
- `src/feedback-ledger.ts::summarizeFeedbackEntries` — `summary` aggregation.
- `src/cli-feedback.test.ts`, `src/feedback-ledger.test.ts`.

## `kb serve status`

A read-only lifecycle probe for the resident `kb serve` daemon. Queries
`GET /health` at the configured `KB_DAEMON_URL` (defaults to
`http://127.0.0.1:17799`) and reports reachability without starting or
stopping a daemon.

Invocation:

```bash
kb serve status [--json]
```

Reachable envelope:

```json
{
  "reachable": true,
  "url": "http://127.0.0.1:17799/",
  "daemon": {
    "url": "http://127.0.0.1:17799/",
    "pid": 41234,
    "uptime_ms": 124500,
    "idle_timeout_ms": 300000,
    "commands": ["search", "list", "stats"],
    "prewarm": {
      "enabled": true,
      "status": "ready",
      "model_id": "ollama__nomic-embed-text-latest",
      "lexical_kbs": 3
    }
  }
}
```

Not-reachable envelope:

```json
{
  "reachable": false,
  "url": "http://127.0.0.1:17799/"
}
```

Stable fields:

- `reachable`, `url` always present.
- `daemon.commands` always lists the read-only commands the daemon accepts.
- `daemon.pid`, `daemon.uptime_ms`, `daemon.idle_timeout_ms` are present when
  the daemon's `/health` payload supplies them.
- `daemon.prewarm` is present on current daemons. `status` is `disabled`,
  `ready`, or `failed`; successful prewarm includes `model_id` and
  `lexical_kbs`, while failed prewarm includes `error`.

Stdout/stderr and exit codes:

- JSON envelope on stdout. The default (non-`--json`) markdown output goes to
  stdout too.
- Exit `0` when a daemon is reachable.
- Exit `2` for invalid arguments or environment (bad `KB_DAEMON_URL`).
- Exit `3` when no daemon is reachable at the configured URL (this is the
  "happy idle" state, distinct from errors).
- Exit `1` when a daemon answered but the `/health` payload was unusable.

Source and test anchors: `src/cli-serve.ts:114-166`,
`src/daemon-client.ts:46-122`, `src/cli-serve.test.ts:109-180`.

## `kb list`

Invocation:

```bash
kb list --format=json
kb list --describe --format=json
```

Name-only envelope:

```json
[
  { "name": "project" }
]
```

Describe envelope:

```json
[
  { "name": "project", "description": "Project notes" }
]
```

Stable fields:

- Top-level array of KB entries.
- Each entry has `name`.
- `description` is present only with `--describe` or `-v`; it is a string and
  may be empty.

Stdout/stderr and exit codes:

- JSON lists are stdout with exit `0`.
- There is no stable JSON error envelope. Argument errors and filesystem errors
  print `kb list: ...` to stderr.
- Argument errors exit `2`; filesystem/runtime errors exit `1`.

Source and test anchors: `src/cli-list.ts:53-101`,
`src/cli.test.ts:1328-1385`.

## `kb related`

Invocation:

```bash
kb related alpha/docs/deploy.md#L42-L78 --format=json
kb related kb://alpha/docs/deploy.md#L42-L78 --format=json --k=5
```

`kb related` resolves a public chunk id or `kb://` URI to an indexed seed
chunk, runs dense search using the seed chunk text, and excludes the seed
chunk by default. Unless `--all-kbs` or `--kb=<name>` is supplied, related
search is scoped to the seed chunk's knowledge base.

Success envelope:

```json
{
  "schema_version": "kb.related.v1",
  "seed": {
    "target": "alpha/docs/deploy.md#L42-L78",
    "chunk_id": "alpha/docs/deploy.md#L42-L78",
    "content": "seed chunk text",
    "metadata": {
      "relativePath": "alpha/docs/deploy.md",
      "knowledgeBase": "alpha"
    }
  },
  "scoped_kb": "alpha",
  "include_self": false,
  "results": [
    {
      "score": 0.42,
      "content": "related chunk text",
      "metadata": {
        "relativePath": "alpha/docs/rollback.md",
        "knowledgeBase": "alpha"
      },
      "chunk_id": "alpha/docs/rollback.md#L10-L16"
    }
  ]
}
```

Stable fields:

- `schema_version`: currently `kb.related.v1`.
- `seed.target`: the reference exactly as supplied.
- `seed.chunk_id`: stable chunk handle for the indexed seed chunk.
- `seed.content` and `seed.metadata`: the seed chunk used as the dense query.
- `scoped_kb`: the effective KB scope, or `null` with `--all-kbs`.
- `include_self`: whether the seed chunk was kept in `results`.
- `results`: retrieval hits with the same stable per-result shape as
  `kb search --format=json`.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- Search/index/model failures use the same JSON failure envelope as
  `kb search --format=json`.
- Argument errors and missing seed matches print `kb related: ...` to stderr.
- Exit `2` for missing/invalid arguments, env, or model-resolution errors.
- Exit `1` for runtime/index errors or a well-formed handle that does not
  match any indexed chunk.

Source and test anchors: `src/cli-related.ts`, `src/FaissIndexManager.ts::FaissIndexManager.similaritySearch`,
`src/cli-related.test.ts`, `src/FaissIndexManager.test.ts`.

## `kb stats`

Invocation:

```bash
kb stats --format=json [--kb=<name>]
kb stats --format=csv|tsv|ndjson [--kb=<name>]
```

JSON reports keep the MCP `kb_stats` payload shape verbatim.

Delimited formats:

- `--format=csv` and `--format=tsv` emit a header row, even when no knowledge
  bases are present.
- `--format=ndjson` emits one compact knowledge-base stats object per line and
  no MCP payload envelope.
- Stable row columns are `knowledge_base`, `file_count`, `chunk_count`,
  `total_bytes_indexed`, `last_updated_at`, and `quarantined`.

Stdout/stderr and exit codes:

- JSON and delimited reports are stdout with exit `0`.
- Search/index/model failures use the same JSON failure envelope as
  `kb search --format=json` when JSON was requested; other format failures
  print to stderr.

Source and test anchors: `src/cli-stats.ts`, `src/kb-stats.ts`,
`src/cli-stats.test.ts`.

## `kb diff-index`

Invocation:

```bash
kb diff-index --before=<v> --after=<v> --query=<text> --format=json
kb diff-index --before=<v> --after=<v> --query=<text> --format=csv|tsv|ndjson
```

JSON reports keep the `runDiffIndexCore` report envelope with one or more
query entries and their `rank_deltas[]`.

Delimited formats:

- `--format=csv` and `--format=tsv` emit a header row, even when no rank deltas
  are present.
- `--format=ndjson` emits one compact rank-delta object per line and no report
  envelope.
- Stable row columns are `query`, `name`, `kb`, `stability_score`,
  `churn_score`, `top1_changed`, `chunk_id`, `source`, `before_rank`,
  `after_rank`, `rank_delta`, `absolute_rank_delta`, `percent_rank_delta`, and
  `status`.

Stdout/stderr and exit codes:

- JSON and delimited reports are stdout with exit `0`.
- Argument errors print `kb diff-index: ...` to stderr and exit `2`.
- Runtime/index/search failures print `kb diff-index: ...` to stderr and exit
  `1`.

Source and test anchors: `src/cli-diff-index.ts`, `src/diff-index-core.ts`,
`src/cli-diff-index.test.ts`.

## `kb config client`

Invocation:

```bash
kb config client cursor --format=json
kb config client claude-code --format=json --command=global
kb config client codex --format=json
kb config client continue --format=json
```

Prints a ready-to-paste MCP server entry for one client, built from the
effective configuration (`process.env` layered over the project config file,
as `kb config show` resolves it). Supported clients: `claude-desktop`,
`cursor`, `windsurf`, `cline`, `jetbrains` (`mcpServers` JSON), `vscode`
(`servers` JSON with `"type": "stdio"`), `claude-code` (a `claude mcp add`
command line), `codex` (an `[mcp_servers.knowledge-base]` table for
`~/.codex/config.toml`) and `continue` (a YAML block file for
`.continue/mcpServers/`, with `name`, `version`, `schema: v1` and one
`mcpServers` entry).

```json
{
  "schema_version": "kb.config-client.v1",
  "client": "cursor",
  "shape": "mcpServers",
  "command_mode": "npx",
  "config_file": null,
  "active_model": "openai__text-embedding-3-small",
  "config_locations": [
    "Global: ~/.cursor/mcp.json",
    "Per project: <project>/.cursor/mcp.json"
  ],
  "command": "npx",
  "args": ["-y", "@jeanibarz/knowledge-base-mcp-server@latest"],
  "env": {
    "KNOWLEDGE_BASES_ROOT_DIR": "/home/user/knowledge_bases",
    "EMBEDDING_PROVIDER": "openai",
    "OPENAI_API_KEY": "<OPENAI_API_KEY>",
    "OPENAI_MODEL_NAME": "text-embedding-3-small"
  },
  "placeholders": ["OPENAI_API_KEY"],
  "snippet": "{\n  \"mcpServers\": {\n    \"knowledge-base\": { ... }\n  }\n}"
}
```

Stable fields:

- `schema_version` is `kb.config-client.v1`.
- `client` echoes the requested client name.
- `shape` is `mcpServers`, `servers` (VS Code), `shell` (Claude Code),
  `toml` (Codex CLI) or `yaml` (Continue).
- `command_mode` is `npx` (default) or `global` (`--command=global`).
- `config_file` is the project config file that was layered in, or `null`.
- `active_model` is the registered model the server will embed with
  (`KB_ACTIVE_MODEL` > `active.txt` > env-derived id, resolved read-only), or
  `null` when none is registered yet. When it is set, its provider and stored
  model name drive `EMBEDDING_PROVIDER` and the provider's model variable, so
  the snippet matches the index on disk rather than `EMBEDDING_PROVIDER` alone.
- `config_locations` lists human-readable places the snippet goes.
- `command` and `args` are the launch command: `npx` with
  `["-y", "@jeanibarz/knowledge-base-mcp-server@latest"]`, or the absolute
  path of the `knowledge-base-mcp-server` bin found on `PATH` with `[]`
  (npx cache and `node_modules/.bin` entries are skipped).
- `env` holds the variables passed to the server: always
  `KNOWLEDGE_BASES_ROOT_DIR`, `EMBEDDING_PROVIDER` and the provider's model
  (and base URL for Ollama, API key for OpenAI/HuggingFace); `FAISS_INDEX_PATH`,
  `KB_ACTIVE_MODEL` and optional provider settings only when env or the project
  config sets them. Path values are made absolute, because the client starts
  the server from its own working directory.
- `placeholders` names every `env` key whose value is a `<NAME>` placeholder.
  Secrets (any variable `kb config show` redacts) are always placeholders,
  whether or not they are set, and so is any emitted URL that carries
  userinfo or a query string; `MCP_AUTH_TOKEN` is never emitted.
- `snippet` is the exact paste-ready text: JSON for `mcpServers`/`servers`, a
  shell command line for `shell`, TOML for `toml` (`[mcp_servers.knowledge-base]`
  with `command` and `args`, then `[mcp_servers.knowledge-base.env]`; values are
  TOML basic strings with backslashes, quotes and control characters escaped),
  and YAML for `yaml` (a Continue block file: `name`, `version`, `schema: v1`,
  then an `mcpServers` list holding one `{name, command, args, env}` entry;
  every value is a YAML string). With the default `--format=md`, the same
  text is printed inside a fenced code block.

`--format=link` (for `cursor` and `vscode` only) prints install links
instead of JSON, one per line: for `cursor`, a
`cursor://anysphere.cursor-deeplink/mcp/install?name=knowledge-base&config=…`
deeplink whose `config` is the base64 of `{"command", "args", "env"}`; for
`vscode`, a `vscode:mcp/install?…` URL whose query is the URL-encoded
`{"name", "command", "args", "env"}`, then its
`https://vscode.dev/redirect?url=…` wrapper. `command`, `args` and `env` are
the ones the JSON reports, minus every `placeholders` key: a link never
carries a secret or a placeholder, and stderr names each omitted variable.

Stdout/stderr and exit codes:

- The JSON object (or Markdown, or the links) is stdout with exit `0`.
- There is no stable JSON error envelope. Errors print `kb config client: ...`
  to stderr.
- Exit `2` for an unknown or missing client name (the message lists the
  supported names), `--format=link` for a client other than `cursor` or
  `vscode` (the message names those two), an invalid flag, an unreadable project config, an
  unsupported `EMBEDDING_PROVIDER`, or `--command=global` when the server bin
  is not on `PATH`.

Source and test anchors: `src/cli-config-client.ts`,
`src/cli-config-client.test.ts`.

## `kb open`

Invocation:

```bash
kb open alpha/docs/deploy.md#L42-L78 --json
kb open kb://alpha/docs/deploy.md --json
```

`kb open` resolves any of the three pointers `kb search` prints — a chunk id,
a `kb://` resource URI, or a KB-relative result path — back to the absolute
filesystem path of the source document. It is strictly read-only: it never
launches an editor or touches the FAISS index.

Text mode (default) prints the resolved absolute path on stdout, one line.

`--json` envelope:

```json
{
  "target": "alpha/docs/deploy.md#L42-L78",
  "knowledgeBase": "alpha",
  "relativePath": "alpha/docs/deploy.md",
  "path": "/home/user/knowledge-bases/alpha/docs/deploy.md",
  "line": 42,
  "lineEnd": 78,
  "editorUri": "vscode://file/home/user/knowledge-bases/alpha/docs/deploy.md:42:0"
}
```

Stable fields:

- `target` echoes the reference exactly as supplied.
- `knowledgeBase` and `relativePath` (KB-prefixed, matching a search result's
  `metadata.relativePath`) identify the document.
- `path` is the realpath-resolved absolute file path.
- `line` and `lineEnd` are present only when the reference carried an
  `#L<from>-L<to>` (or bare `#L<line>`) fragment.
- `chunkIndex` is present only for a `#chunk-<n>` fragment.
- `editorUri` is present only when `KB_EDITOR_URI` is `vscode`, `cursor`, or
  `file`; it mirrors the `editor_uri` field `kb search` emits.

Stdout/stderr and exit codes:

- The resolved path (text) or JSON object is stdout with exit `0`.
- There is no stable JSON error envelope. Errors print `kb open: ...` to
  stderr.
- Exit `2` for a missing/invalid argument, an unparseable reference, an
  unknown KB, or a path that escapes the KB root.
- Exit `1` when the reference is well-formed but the file does not exist (a
  stale pointer).

Source and test anchors: `src/cli-open.ts`, `src/chunk-id.ts::parseChunkReference`,
`src/cli-open.test.ts`, `src/chunk-id.test.ts`.

## `kb models list`

Invocation:

```bash
kb models list --format=json
kb models list --format=csv
kb models list --format=tsv
kb models list --format=ndjson
```

JSON report envelope:

```json
{
  "schema_version": "kb.models.list.v1",
  "active_model_id": "ollama__nomic-embed-text-latest",
  "models": [
    {
      "model_id": "ollama__nomic-embed-text-latest",
      "provider": "ollama",
      "model_name": "nomic-embed-text:latest",
      "active": true,
      "downgrade_hazard": false
    }
  ]
}
```

Stable fields:

- `schema_version` is `kb.models.list.v1`.
- `active_model_id` is the resolved active model id, or `null` when no active
  model is resolvable.
- `models[]` contains one object per registered model, sorted by `model_id`.
- `models[].active` mirrors whether the row matches `active_model_id`.
- `models[].downgrade_hazard` is `true` when both the RFC-014 versioned layout
  and legacy `faiss.index/` directory coexist for the model.

Delimited formats:

- `--format=csv` and `--format=tsv` emit a header row, even when no models are
  registered.
- `--format=ndjson` emits one compact model object per line and no envelope.
- The stable row columns are `model_id`, `provider`, `model_name`, `active`,
  and `downgrade_hazard`.

Stdout/stderr and exit codes:

- JSON and delimited reports are stdout with exit `0`.
- Markdown/text remains the default for `kb models list`.
- Errors from the `models` command family print `kb models: ...` or
  `kb models <verb>: ...` to stderr and use exit `1` for runtime/layout errors
  and `2` for argv/configuration errors.
- When active-model resolution fails for a reason other than no registered
  model (e.g., malformed/unregistered `active.txt`, invalid/unregistered
  `KB_ACTIVE_MODEL`, or I/O error), `kb models list` writes
  `kb models list: warning: could not resolve active model: <message>` to
  stderr while still exiting `0` with `active_model_id: null`.

Source and test anchors: `src/cli-models.ts:20-64`,
`src/cli-models.ts:152-217`, `src/model-resolution.ts:37-75`,
`src/cli-json-contracts.test.ts`.

## `kb models gc --dry-run --format=json`

Invocation:

```bash
kb models gc --dry-run --format=json
```

Output schema:

```json
{
  "schema_version": "kb.models.gc.v1",
  "dry_run": true,
  "models_root": "/path/to/.faiss/models",
  "active_file": {
    "status": "valid",
    "model_id": "ollama__nomic-embed-text"
  },
  "active_env_model_id": null,
  "total_bytes": 4096,
  "reclaimable_bytes": 1024,
  "models": [
    {
      "model_id": "openai__text-embedding-3-small",
      "provider": "openai",
      "model_name": "text-embedding-3-small",
      "registered": true,
      "active_by_file": false,
      "active_by_env": false,
      "incomplete_status": null,
      "incomplete_detail": null,
      "bytes": 1024,
      "hazards": ["downgrade-hazard"],
      "proposed_action": "would-remove"
    }
  ]
}
```

Stable fields:

- `schema_version`: currently `kb.models.gc.v1`.
- `dry_run`: always `true`; v1 never deletes model directories.
- `active_file.status`: one of `absent`, `empty`, `malformed`, or `valid`.
- `active_env_model_id`: `KB_ACTIVE_MODEL` when set; otherwise the
  legacy provider/model env-derived candidate when `active.txt` is absent or
  empty; otherwise `null`.
- `total_bytes`: summed size of valid model-id directories under
  `$FAISS_INDEX_PATH/models`.
- `reclaimable_bytes`: summed size for entries whose `proposed_action` is
  `would-remove`.
- `models[].model_id`: valid model directory id under `$FAISS_INDEX_PATH/models`.
- `models[].provider`: provider parsed from the model id or incomplete sentinel.
- `models[].model_name`: stored or sentinel model name when available.
- `models[].registered`: whether the directory satisfies the registered-model
  predicate.
- `models[].active_by_file`: whether `active.txt` names this model id.
- `models[].active_by_env`: whether `KB_ACTIVE_MODEL` or legacy env fallback
  selects this model id.
- `models[].incomplete_status`: `.adding`/incomplete-state classification when
  present, otherwise `null`.
- `models[].incomplete_detail`: human-readable incomplete-state detail when
  present, otherwise `null`.
- `models[].bytes`: recursive byte size of the model directory.
- `models[].proposed_action`: one of `keep-active`, `keep-in-progress`,
  `review-incomplete`, `inspect-incomplete`, or `would-remove`.
- `models[].hazards`: zero or more of `active-by-file`, `active-by-env`,
  `downgrade-hazard`, or `incomplete-<status>`. `active-by-env` covers both
  explicit `KB_ACTIVE_MODEL` selection and legacy env fallback when active-file
  resolution falls through.

`kb models gc` exits `2` unless `--dry-run` is present. Human-readable dry-run
output is text; use `--format=json` for machine consumption.

## `kb reindex status`

Invocation:

```bash
kb reindex status [--kb=<name>...] [--format=json]
```

`kb reindex status` is a reporting command (RFC 017 #407). It reads the
contextual-preface sidecars under `$FAISS_INDEX_PATH/.contextual-prefaces/`
and may clean up a stale reindex run-state file or write the durable progress
ledger. It reports a per-KB / per-file snapshot so an operator can see, after a
SIGINT, crash, or host reboot, which files completed their LLM preface work
and which still need it.

Success envelope:

```json
{
  "schema_version": "reindex-progress.v1",
  "computed_at": "2026-05-19T11:02:03.456Z",
  "run_active": false,
  "run": null,
  "kbs": [
    {
      "knowledge_base": "operating-environment",
      "files_indexed": 120,
      "files_with_sidecar": 50,
      "files_complete": 47,
      "files_incomplete": 3,
      "files_pending": 70,
      "chunks_resolved": 1843,
      "chunks_failed": 12,
      "files": [
        {
          "source": "/abs/path/to/note.md",
          "status": "incomplete",
          "chunks_total": 10,
          "chunks_resolved": 8,
          "chunks_failed": 2,
          "error_codes": ["llm_unreachable"]
        }
      ]
    }
  ],
  "totals": {
    "knowledge_bases": 1,
    "files_indexed": 120,
    "files_with_sidecar": 50,
    "files_complete": 47,
    "files_incomplete": 3,
    "files_pending": 70,
    "chunks_resolved": 1843,
    "chunks_failed": 12
  }
}
```

Stable fields:

- `schema_version` is the string `reindex-progress.v1`.
- `computed_at` is an ISO-8601 timestamp.
- `run_active` is a boolean — `true` when `.reindex.run.json` names a live PID.
- `run` is `null`, or an object with `pid`, `started_at`, and `kbs_in_scope`.
- `kbs` is an array, sorted by `knowledge_base`. Each entry has the integer
  counts shown above and a `files` array sorted by `source`.
- `files[].status` is `complete` (every chunk has a preface) or `incomplete`.
- `files[].error_codes` is a sorted array of distinct contextual error codes
  (`llm_unreachable`, `llm_malformed`, `llm_refusal`, `llm_truncated`, `llm_throttled`, `truncated_doc`).
- `totals` aggregates every reported KB.

Notes:

- `files_indexed` counts chunk manifests whose current source policy is
  readable, valid, and not `kb_policy.no_llm_context: true`; it is the
  denominator for contextual-preface work. Unreadable, malformed, invalid,
  and policy-protected sources are not pending LLM work. `files_pending` is
  `max(0, files_indexed - files_with_sidecar)`. Both are approximate while a
  reindex is in flight.
- `--kb=<name>` (repeatable) restricts the report. A named KB with no sidecars
  is still reported with zero counts.

Stdout/stderr and exit codes:

- The JSON snapshot is stdout with exit `0`; the same snapshot is also
  materialized to `$FAISS_INDEX_PATH/.reindex.progress.json`.
- Argument errors print `kb reindex status: ...` to stderr and exit `2`.

Source and test anchors: `src/cli-reindex.ts::runReindexStatusCli`,
`src/reindex-progress.ts::computeReindexProgress`,
`src/cli-reindex-status.test.ts`, `src/reindex-progress.test.ts`.

## `kb compare`

Invocation:

```bash
kb compare <query> <model_a> <model_b> [--k=<int>] [--kb=<name>] [--no-cache] --format=json
```

Success envelope:

```json
{
  "schema_version": "kb.compare.v1",
  "query": "rollback procedure",
  "model_a": "ollama__nomic-embed-text",
  "model_b": "openai__text-embedding-3-small",
  "k": 10,
  "knowledge_base": null,
  "rows": [
    {
      "rank_a": 1,
      "rank_b": 2,
      "score_a": 0.12,
      "score_b": 0.34,
      "in_both": true,
      "source": "work/runbooks/deploy.md"
    },
    {
      "rank_a": 2,
      "rank_b": null,
      "score_a": 0.45,
      "score_b": null,
      "in_both": false,
      "source": "work/runbooks/rollback.md"
    }
  ]
}
```

Stable fields:

- `schema_version`: currently `kb.compare.v1`.
- `query`: the query string exactly as supplied.
- `model_a` / `model_b`: resolved model ids used for each leg.
- `k`: the per-model top-K limit used for both legs.
- `knowledge_base`: the `--kb=<name>` scope, or `null` when searching all KBs.
- `rows[]`: joined rank/score table, sorted by best rank in either column
  (same ordering as the markdown table).
- `rows[].rank_a` / `rank_b`: 1-based rank within that model's top-K, or
  `null` when the hit is only present on the other model.
- `rows[].score_a` / `score_b`: per-model L2 distance (not cross-comparable),
  or `null` when the hit is missing from that leg.
- `rows[].in_both`: `true` when the same join key (`source` + chunk index)
  appears in both legs. Multi-chunk documents can produce multiple rows that
  share a `source` path; chunk index is used for joining but is not emitted
  as a separate field (matching the historical markdown table).
- `rows[].source`: document source path from the hit metadata.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0`.
- Argument / model-resolution errors print `kb compare: ...` to stderr and
  exit `2`.
- Layout/index/search failures print `kb compare: ...` to stderr and exit `1`.
- Without `--format=json`, the historical markdown table is unchanged.

Source and test anchors: `src/cli-compare.ts`, `src/cli-compare.test.ts`.

## `kb stale-check`

Invocation:

```bash
kb stale-check [--kb=<name>] [--no-cache] [--quiet|-q] [--verbose|-v] --format=json
```

Success envelope:

```json
{
  "schema_version": "kb.stale-check.v1",
  "knowledge_bases": ["ops"],
  "totals": {
    "files_scanned": 12,
    "references_checked": 40,
    "stale_references": 2,
    "files_with_stale": 1
  },
  "broken_references": [
    {
      "knowledge_base": "ops",
      "path": "runbooks/deploy.md",
      "line": 14,
      "type": "tilde-path",
      "value": "~/missing/path.md",
      "status": "MISSING",
      "detail": "parent dir missing"
    },
    {
      "knowledge_base": "ops",
      "path": "runbooks/deploy.md",
      "line": 22,
      "type": "url",
      "value": "https://example.invalid/doc",
      "status": "HTTP_ERROR",
      "detail": "HTTP 404"
    }
  ]
}
```

Stable fields:

- `schema_version`: currently `kb.stale-check.v1`.
- `knowledge_bases`: KB names included in the scan (sorted when unscoped).
- `totals.files_scanned`, `totals.references_checked`,
  `totals.stale_references`, `totals.files_with_stale`: integer counters
  matching the markdown summary.
- `broken_references[]`: one object per broken/error reference, in scan order.
  Machine-readable status codes are `MISSING`, `HTTP_ERROR`, and `TIMEOUT`
  (the same codes used in the markdown report).
- Entry fields: `knowledge_base`, `path` (KB-relative), `line`, `type`
  (`tilde-path` | `rel-path` | `url`), `value`, `status`, and optional
  `detail` when a more specific reason is available.
- Optional `references[]`: present only with `--verbose`; every checked
  reference (including `OK` / `SKIPPED`), same entry shape as
  `broken_references[]`.

Stdout/stderr and exit codes:

- Success JSON is stdout with exit `0` (including when `broken_references` is
  empty).
- Argument errors print `kb stale-check: ...` to stderr and exit `2`.
- Runtime/KB failures print `kb stale-check: ...` to stderr and exit `1`.
- `--quiet` only affects markdown output (drops the summary footer); JSON
  always includes `totals`.
- Without `--format=json`, the historical markdown report is unchanged.

Source and test anchors: `src/cli-stale-check.ts`, `src/cli-stale-check.test.ts`.
