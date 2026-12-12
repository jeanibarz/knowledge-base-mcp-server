# Troubleshooting Local `kb` Installs

Use this runbook when `kb search` or the MCP `retrieve_knowledge` tool returns no useful results, reports stale index state, or appears to use a different checkout or embedding model than expected.

For service lifecycle, port ownership, local-research-agent/n8n coexistence,
safe restarts, and linked-checkout update flow, see
[`docs/operations/local-services.md`](operations/local-services.md).

Start with the read-only health check:

```bash
kb doctor
kb doctor --format=json
kb doctor --endpoints
kb doctor --locks
kb doctor --kb-symlinks
kb doctor --bug-report=/tmp
```

`kb doctor` reports active-model resolution, index path and version, stale file counts, embedding backend health, ask and relevance-gate LLM endpoint readiness, CLI package and symlink state, git drift for linked checkouts, and the latest index-update summary. Partial or failed updates, deferred warnings, or skipped files are non-OK `index_update`/`staleness` checks even when the index was freshly rewritten. Use it before deleting index files, changing client configuration, or debugging local LLM answers.

It also runs a `disk_space` check that reuses the same estimator as the `kb reindex` disk-space guard, so `kb doctor` and `kb reindex` never disagree about whether a rebuild fits on the volume. The check is `error` when free space under `${FAISS_INDEX_PATH}` is below the estimated reindex write plus the `KB_MIN_FREE_DISK_BYTES` margin — the exact condition that makes `kb reindex` refuse to start — `warn` when free space clears that requirement but by less than a 2× headroom factor, and `ok` when comfortably above. When `statfs` is unavailable it degrades to `ok` (free space reported as unknown), mirroring the guard.

Use `kb doctor --endpoints` for the narrower port/URL preflight: MCP bind target availability, configured `KB_DAEMON_URL`, configured Ollama embedding endpoint, configured `KB_LLM_ENDPOINT` or active LLM profile, and the explicitly configured `KB_GATE_LLM_ENDPOINT` when `KB_RELEVANCE_GATE=on`.

Use `kb doctor --locks` for write-lock contention. It reports per-model lock path, age, recorded owner PID/command when available, whether that PID is still live, stale suspicion, and the next safe action. It never removes lock files.

Use `kb doctor --kb-symlinks` for KB content-root symlink audits. It uses `lstat`, does not follow symlink directories, and reports inside-root, escaping, broken, and loop/error targets with capped examples.

### External shelves (`KB_EXTERNAL_SHELF_ROOTS`)

By default a top-level entry of `KNOWLEDGE_BASES_ROOT_DIR` that is a directory symlink resolving outside the root is refused (or skipped in unscoped listings). To opt in to shelves that live elsewhere (for example `~/knowledge_bases/programming -> ~/workspace/engineering-memory`), set `KB_EXTERNAL_SHELF_ROOTS` to a `path.delimiter`-separated list (`:` on POSIX, `;` on Windows) of absolute directories. A top-level symlink is then accepted as a shelf only if its realpath is inside-or-equal to the realpath of one of those roots. Unset or empty keeps the default behaviour.

- Threat model: only someone who can write `KNOWLEDGE_BASES_ROOT_DIR` can add a top-level link, and only into roots you allowlisted. Imported content cannot forge one. Symlinks *inside* a shelf that escape the resolved shelf directory remain refused.
- Aliases: two links resolving to the same directory are listed and indexed once (first by sorted name wins; the other is skipped, logged at debug level).
- Re-resolution: links are re-resolved on every call, so `ln -sf` retargets a shelf immediately; the allowlist is the only gate.
- Write co-mingling: the shelf's own `.index/` sidecars, quarantine records and `.kb-write.lock` are written inside the external target.
- Dropbox/OneDrive/iCloud shelves: keep `FAISS_INDEX_PATH` outside the synced tree, use a single writer (lock files are unreliable over sync), and expect sync artifacts such as conflicted copies to be walked by ingest.
- `kb doctor --kb-symlinks` still classifies such links as `escaping`; that is informational when the target is allowlisted.

Use `kb doctor --bug-report[=<dir>]` when preparing an issue-ready diagnostic bundle. The command writes a timestamped directory with redacted doctor/stats/log/runtime JSON plus a README, without note contents or raw API keys.

## Quick Symptom Table

| Symptom | Likely cause | First command | Next action |
| --- | --- | --- | --- |
| `kb search` returns zero results for content you know exists | Querying the wrong KB, stale index, or no index yet | `kb doctor` | Confirm `KNOWLEDGE_BASES_ROOT_DIR`, then run `kb search "known phrase" --kb=<name> --refresh`. |
| Search output footer says the selected KB or global index is stale | Source files changed after the last refresh | `kb stats --kb=<name>` | Run `kb search "known phrase" --kb=<name> --refresh`; omit `--kb` only when you intend to refresh every KB. |
| `kb research` or `kb stats` shows shelves with files but 0 dense chunks | The active dense index may only cover a scoped refresh, or those shelves have not been refreshed for the active embedding model | `kb stats` or `kb stats --format=json` | Inspect `last_index_update.scope`; refresh one affected shelf with `kb search "known phrase" --kb=<name> --refresh`, or omit `--kb` only for an intentional global refresh. |
| `kb doctor` reports `index_update` or `staleness` WARN/ERROR after a refresh | The latest index update was partial/failed, deferred files, or recorded one or more failures/skips; file mtimes alone cannot prove the rebuild was complete | `kb doctor --format=json` | Inspect `last_index_update.failures` and warnings; rerun `kb search "known phrase" --kb=<name> --refresh` after fixing the reported provider or loader failure. |
| MCP client returns old results but shell `kb` is fresh | Client process still has an older package/env, or uses `npx` cache | `kb doctor` in the same shell/env as the client when possible | Restart the client, prefer `@latest` in `npx` args, or point the client at the intended linked checkout. |
| `ACTIVE_MODEL_UNRESOLVED` or doctor shows no active model | `${FAISS_INDEX_PATH}/active.txt` points at a missing model, `KB_ACTIVE_MODEL` is wrong, or no model is registered | `kb models list` | Add or select a model with `kb models add ...` or `kb models set-active <id>`. |
| `PROVIDER_UNAVAILABLE`, `PROVIDER_TIMEOUT`, or backend check is unhealthy | Ollama is down, remote provider is unreachable, or API credentials are missing/invalid | `kb doctor` | Start the backend, fix API keys/env, then retry the search. |
| `kb doctor` reports `disk_space` WARN/ERROR, or a nightly `kb reindex` silently does nothing | Free space under `${FAISS_INDEX_PATH}` is below (WARN: near) the estimated reindex write plus the `KB_MIN_FREE_DISK_BYTES` margin, so `kb reindex` refuses to start | `kb doctor --format=json` | Inspect `disk_space.available_bytes` vs `disk_space.required_bytes`; free disk space or lower `KB_MIN_FREE_DISK_BYTES`, then rerun `kb reindex`. |
| `REFRESH_LOCK_BUSY` | Another refresh or model add is already writing the same model index | `kb doctor` | Wait for the writer to finish; retry read-only search without `--refresh` if stale results are acceptable. |
| `kb` command uses the wrong code after `git pull` | Global bin points at an old npm install or a different `npm link` checkout | `which -a kb` | Inspect the symlinked checkout, rebuild it with `npm run build`, or reinstall the published package. |
| `kb search --daemon` feels no faster than a plain search | No `kb serve` daemon is running, so each call silently falls back to direct execution | `kb serve status` | Start a daemon with `kb serve`; the fallback notice on stderr names the URL that was tried. |

## Empty Result Flow

1. Check basic availability and paths:

   ```bash
   kb doctor
   kb list
   kb stats
   ```

   Confirm that the reported `KNOWLEDGE_BASES_ROOT_DIR` contains the KB subdirectory you expect, and that `kb stats` shows non-zero files and chunks for that KB.

2. Search for an exact phrase from a known file:

   ```bash
   kb search "exact phrase from a note" --kb=<name> --k=5
   ```

   If this is empty and the freshness footer reports stale files, refresh the selected KB:

   ```bash
   kb search "exact phrase from a note" --kb=<name> --refresh --k=5
   ```

3. If the phrase is path-like, flag-like, code-like, or an error code, use the lexical or hybrid surfaces:

   ```bash
   kb search "INDEX_NOT_INITIALIZED" --mode=hybrid --k=5
   kb search "src/cli-search.ts" --mode=auto --k=5
   ```

4. If `--refresh` still produces no hits, verify that the file type is indexed. The default ingest allowlist covers `.md`, `.markdown`, `.txt`, and `.rst`; extensionless files and excluded paths are ignored unless you configure ingest overrides.

## Stale Index Footers

`kb search` is read-only by default. It loads the existing FAISS index and reports whether source files are newer than the index.

Use the footer this way:

| Footer state | Meaning | Command |
| --- | --- | --- |
| Selected scope stale, global fresh or unknown | The KB you queried has changed | `kb search "query" --kb=<name> --refresh` |
| Selected scope fresh, global stale | Your query scope is current, but another KB has changed | Refresh the other KB later, or run an unscoped refresh when you want all KBs current. |
| Global stale with many new files | A broad refresh may be expensive | Run `kb doctor`, then scope the refresh: `kb search "query" --kb=<name> --refresh`. |
| Fresh but result quality is poor | Index freshness is not the problem | Try `--mode=hybrid`, a narrower `--kb`, or a query phrase closer to the document wording. |

Refresh writes index state. Avoid running broad refreshes from multiple shells at the same time.

## Files But Zero Dense Chunks

`file_count` and `chunk_count` answer different questions. `file_count` is the
number of ingestable source files on disk. `chunk_count` is the number of chunks
currently present in the active dense index for the active embedding model.

When a shelf has files but `0` dense chunks, read it as an index coverage
diagnostic, not as proof that the shelf is empty. This commonly happens after a
scoped refresh: `last_index_update.status` can be `success` while
`last_index_update.scope` names a different shelf. In that state, read-only
commands such as `kb research` are correct to report
`dense_index_empty_coverage` and continue with hybrid/lexical evidence; they do
not refresh indexes themselves.

Use this sequence:

```bash
kb stats
kb stats --format=json
kb search "known phrase from the affected shelf" --kb=<name> --refresh
```

Only omit `--kb` when you intentionally want to refresh every registered shelf.

## Linked Checkout and Global Bin Drift

Use this flow when local development docs say the global `kb` should follow a checkout, but the command behaves like an older release.

```bash
which -a kb
kb doctor
npm prefix -g
npm ls -g --depth=0 @jeanibarz/knowledge-base-mcp-server
```

In `kb doctor`, inspect the CLI fields:

- `invoked_path`: the executable your shell resolved.
- `package_root`: the package that executable loaded.
- `symlinked_checkout_path`: the linked checkout when `npm link` is active.
- `git.relation`: whether the linked checkout is ahead, behind, diverged, or current against `origin/main`.

If `symlinked_checkout_path` is the checkout you expect:

```bash
cd /path/from/symlinked_checkout_path
git status --short --branch
git pull
npm ci
npm run build
kb doctor
```

If `kb` points at a published npm install but you want a live checkout:

```bash
cd /path/to/knowledge-base-mcp-server
npm run dev:setup
kb doctor
```

If you want to return to the published package:

```bash
npm unlink -g @jeanibarz/knowledge-base-mcp-server
npm install -g @jeanibarz/knowledge-base-mcp-server@latest
kb doctor
```

For MCP clients that use `npx`, prefer `@jeanibarz/knowledge-base-mcp-server@latest` in the client args. The unversioned package spec can stay pinned in the local `npx` cache until that cache entry is removed.

## Missing or Wrong Active Model

The active model is resolved from an explicit request, then `KB_ACTIVE_MODEL`, then `${FAISS_INDEX_PATH}/active.txt`, then legacy provider env vars.

Diagnose:

```bash
kb doctor
kb models list
```

Fix common cases:

| Doctor/search signal | What it usually means | Command |
| --- | --- | --- |
| `ACTIVE_MODEL_UNRESOLVED` | The selected model id is not registered under this `FAISS_INDEX_PATH` | `kb models list` then `kb models set-active <id>` |
| `kb models list` has no entries | No model index has been registered yet | `kb models add ollama nomic-embed-text` or the provider/model you use |
| Shell works, MCP client fails | Client env has a different `KB_ACTIVE_MODEL` or `FAISS_INDEX_PATH` | Update the client env block and restart the client. |
| Results changed after provider env edits | The model id changed and a new model index is needed | `kb models add <provider> <model>` then `kb models set-active <id>`. |

To test a model without changing the default:

```bash
kb search "known phrase" --model=<model_id> --k=5
```

## Backend or Provider Unavailable

`kb search` needs the embedding backend to embed the query, even when the index already exists. `kb doctor` checks the configured backend and prints the provider-specific detail.

| Provider | Check | Common fix |
| --- | --- | --- |
| Ollama | `kb doctor` and `curl http://localhost:11434/api/tags` | Start Ollama and pull the configured embedding model. |
| OpenAI | `kb doctor` | Export `OPENAI_API_KEY` in the shell or MCP client env; verify the model name. |
| HuggingFace | `kb doctor` | Export `HUGGINGFACE_API_KEY`; verify endpoint/provider settings if using a custom router provider. |

After fixing env for an MCP client, restart that client so the child process receives the new variables.

## Refresh Lock Contention

`kb search --refresh`, `kb models add`, and MCP refresh paths serialize writes with per-model locks under `${FAISS_INDEX_PATH}/models/<id>/.kb-write.lock`. Read-only `kb search` does not take that write lock.

When you see `REFRESH_LOCK_BUSY`:

```bash
kb doctor --locks
kb search "known phrase" --k=5
```

`add_document` and `delete_document` no longer fail with `REFRESH_LOCK_BUSY` when another writer (a reindex, a trigger-watcher refresh, a model switch) holds the lock for more than a brief wait (RFC 022 M1/M2). The file is still written or deleted and the call succeeds with `indexed: false`:

```json
{"knowledge_base_name": "notes", "path": "a.md", "indexed": false,
 "index_status": {"refresh_mode": "background", "state": "queued", "hint": "Write accepted; embeddings update when the current index refresh finishes. ..."},
 "lock_holder": {"owner": {"pid": 4242, "command": "cli.js", "held_for_seconds": 840, "pid_alive": true}}}
```

`state` is `refreshing` when a background refresh of this server was already running (one follow-up run is queued behind it) and `queued` when a new background run was started and is waiting for the lock holder. The embed happens once the lock frees, so retrieval may not return the new document until then; requery later. If the server exits first nothing is lost: the file is on disk with no or a stale hash sidecar, so the next refresh from any process (trigger watcher, `kb reindex`, a `kb search --refresh`) embeds it. A non-zero `KB_REFRESH_QUIESCE_MS` can defer a just-written file past that follow-up run until a later refresh.

`delete_document` without `wait` deletes the file and its hash sidecar and answers `indexed: false` plus a `hint`; it never changes the index, so retrieval can keep surfacing the document until a full `reindex_knowledge_base` rebuild, exactly as after an uncontended delete. Pass `wait: true` to take the lock instead: it then waits like before and fails with `REFRESH_LOCK_BUSY` if the lock stays busy. `reindex_knowledge_base` still fails with `REFRESH_LOCK_BUSY`.

When `wait: true` delete or `reindex_knowledge_base` fails, the error payload also carries a `lock_holder` object (RFC 022 M0) so you can see who to wait for:

```json
{"error": {"code": "REFRESH_LOCK_BUSY", "message": "...", "lock_holder": {
  "owner": {"pid": 4242, "command": "cli.js", "started_at": "2026-12-12T03:00:00.000Z", "held_for_seconds": 840, "pid_alive": true},
  "reindex": {"pid": 4242, "started_at": "2026-12-12T03:00:00.000Z", "elapsed_seconds": 840, "kbs_in_scope": ["notes"]}
}}}
```

`owner` comes from `.kb-write.lock.owner.json` and shows only the program name, never its arguments. `pid_alive` is `null` when the owner ran on another host. `reindex` appears only while a live `.reindex.run.json` exists (it records start time and KBs, not per-file counters). Unlike `owner`, it is global to the index root, not per model, so it can describe a reindex running against a different model than the one that is locked. Older owner files written before this field existed show `command: null`. Either key may be absent, and the whole object is omitted when nothing readable is found; the error `code` is unchanged. A dead `pid_alive: false` owner means the lock is stale and clears on its own after the 10 s stale window.

If read-only results are acceptable, keep working from the existing index and retry `--refresh` later. If the writer appears stuck, identify the shell, MCP client, or service that started a refresh before removing any lock file manually.

## Warm Daemon (`kb serve`)

`kb serve` starts a local HTTP daemon that keeps the index warm so
repeated `kb search --daemon` calls skip cold-start cost. The daemon is
read-only (search/list/stats), binds loopback TCP or a Unix-domain socket, and
exits after its idle timeout. `kb serve` itself adds no start/stop supervision —
run it under your
own shell, `tmux`, or a user service.

Use `kb serve status` to inspect lifecycle without starting anything:

```bash
kb serve status          # human-readable: URL, PID, uptime, idle timeout, commands
kb serve status --json   # { "reachable": true|false, "url": ..., "daemon": {...} }
```

Exit codes make it scriptable: `0` a daemon answered, `3` nothing is listening
at the configured URL, `2` a bad argument or `KB_DAEMON_URL` value.

`kb search --daemon` never fails just because the daemon is down — it prints a
one-line notice to stderr (`kb search: daemon unavailable at <url>; ran search
directly ...`) and runs the search in-process. If you expected the warm path,
that notice and `kb serve status` together tell you whether to start a daemon.

`KB_DAEMON_URL` (default `http://127.0.0.1:17799`) selects the daemon that
both `kb serve status` and `kb search --daemon` talk to. The unauthenticated
`/health` and `/metrics` probes do **not** count as activity: polling
`kb serve status` or scraping `/metrics` no longer defers the idle timeout, so
a status cron, an autostart health loop, or a Prometheus scrape can run
continuously without pinning the daemon in memory. Only a real search/list/stats
command through `/v1/run` resets the idle timer.

## Command Choice

| Need | Command |
| --- | --- |
| Health snapshot before changing anything | `kb doctor` |
| Machine-readable health for an agent/script | `kb doctor --format=json` |
| Confirm KB names | `kb list` |
| Confirm file/chunk counts and index metadata | `kb stats` or `kb stats --kb=<name>` |
| Search without changing index state | `kb search "query"` |
| Check whether a warm `kb serve` daemon is running | `kb serve status` |
| Warm repeated searches through the daemon | `kb serve` then `kb search "query" --daemon` |
| Refresh a specific KB and then search | `kb search "query" --kb=<name> --refresh` |
| Refresh all KBs and then search | `kb search "query" --refresh` |
| Debug code/path/error-code queries | `kb search "query" --mode=hybrid` or `--mode=auto` |
| Inspect registered models | `kb models list` |
| Switch default model | `kb models set-active <id>` |
| Verify linked checkout/global bin state | `which -a kb` and `kb doctor` |
