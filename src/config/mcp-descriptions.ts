// ---------------------------------------------------------------------------
// Tool description overrides (RFC 010 M2 / #52).
// Operators can repurpose the same binary for different deployments (eng
// docs vs. personal notes vs. postmortems) by overriding the model-facing
// description the agent sees during tool selection. Read once at module
// load; set the env vars BEFORE the server process starts.
// ---------------------------------------------------------------------------

import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

export const DEFAULT_RETRIEVE_KNOWLEDGE_DESCRIPTION =
  'Retrieves similar chunks from the knowledge base based on a query. Optionally, if a knowledge base is specified, only that one is searched; otherwise, all available knowledge bases are considered. By default, at most 10 documents are returned. Dense retrieval limits results to a similarity score of 2 by default; a different threshold can optionally be provided. Hybrid retrieval does not apply this threshold because both legs are over-fetched for fusion.';
export const RETRIEVE_KNOWLEDGE_DESCRIPTION =
  process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION && process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION.length > 0
    ? process.env.RETRIEVE_KNOWLEDGE_DESCRIPTION
    : DEFAULT_RETRIEVE_KNOWLEDGE_DESCRIPTION;

export const DEFAULT_ASK_KNOWLEDGE_DESCRIPTION =
  'Answers a question from retrieved knowledge-base context using the configured local OpenAI-compatible LLM endpoint. Returns a structured payload with answer, citations, context-packing diagnostics, abstention_reason, LLM provenance, retrieval model, and optional timing. Use retrieve_knowledge when you only need raw chunks.';
export const ASK_KNOWLEDGE_DESCRIPTION =
  process.env.ASK_KNOWLEDGE_DESCRIPTION && process.env.ASK_KNOWLEDGE_DESCRIPTION.length > 0
    ? process.env.ASK_KNOWLEDGE_DESCRIPTION
    : DEFAULT_ASK_KNOWLEDGE_DESCRIPTION;

export const DEFAULT_LIST_KNOWLEDGE_BASES_DESCRIPTION =
  'Lists the available knowledge bases. Returns a JSON array of knowledge-base names by default. Pass include_counts: true to instead return one object per shelf, { name, document_count }, where document_count is the number of ingestable documents on that shelf (0 for an empty shelf).';
export const LIST_KNOWLEDGE_BASES_DESCRIPTION =
  process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION && process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION.length > 0
    ? process.env.LIST_KNOWLEDGE_BASES_DESCRIPTION
    : DEFAULT_LIST_KNOWLEDGE_BASES_DESCRIPTION;

// RFC 013 M3 section4.5 - list_models tool description.
export const DEFAULT_LIST_MODELS_DESCRIPTION =
  'Lists the embedding models registered for retrieval. Returns an array of {model_id, provider, model_name, active}. Use the model_id as the optional `model_name` argument to retrieve_knowledge to query a specific model instead of the active default.';
export const LIST_MODELS_DESCRIPTION =
  process.env.LIST_MODELS_DESCRIPTION && process.env.LIST_MODELS_DESCRIPTION.length > 0
    ? process.env.LIST_MODELS_DESCRIPTION
    : DEFAULT_LIST_MODELS_DESCRIPTION;

// Issue #54 - kb_stats tool description.
export const DEFAULT_KB_STATS_DESCRIPTION =
  'Reports observability stats for the knowledge base index: per-KB file_count, chunk_count, total_bytes_indexed and last_updated_at; the active embedding provider/model/dim; the on-disk index_path; server version/commit/uptime; process-lifetime chat-completion calls with bounded provider/model attribution, attempts/retries, cache outcomes, and answer impact; answer-cache counters; and HTTP/SSE transport counters when a remote transport is active. Pass `knowledge_base_name` to scope to a single KB; omit it to get an entry per registered KB.';
export const KB_STATS_DESCRIPTION =
  process.env.KB_STATS_DESCRIPTION && process.env.KB_STATS_DESCRIPTION.length > 0
    ? process.env.KB_STATS_DESCRIPTION
    : DEFAULT_KB_STATS_DESCRIPTION;

// Issue #51 - MCP ingest tools.
export const ADD_DOCUMENT_DESCRIPTION =
  'Adds or overwrites a UTF-8 document in a knowledge base, creating parent directories as needed, then updates the active model index so the new content is queryable immediately (`indexed: true`). If another writer (a reindex, trigger-watcher refresh or model switch) holds the per-model write lock (a lock held by another add/delete of this server is waited for up to ~5 s; any other holder, such as a reindex, a watcher refresh or a foreign process, only briefly), the file is still written and the call succeeds with `indexed: false`, an `index_status` (`refresh_mode: \'background\'`, `state` `refreshing` or `queued`, `hint`) and, when readable, a `lock_holder` object (owner pid, program name and start time, plus any live reindex run); a background refresh then embeds it once the lock frees, so retrieval may not return the content until then.';

export const DELETE_DOCUMENT_DESCRIPTION =
  'DESTRUCTIVE: Deletes a document from a knowledge base and removes its hash sidecar. Orphan vectors of the removed file are hidden from retrieval immediately and purged from the index, without re-embedding other documents, by the next refresh; a full reindex_knowledge_base is not needed. If another writer holds the per-model write lock (waited for up to ~5 s when held by another add/delete of this server, only briefly for any other holder), the file is still deleted and the response adds `indexed: false`, a `hint` and, when readable, a `lock_holder` object (owner pid, program name and start time, plus any live reindex run); retrieval already hides the document and the next refresh purges its vectors. Pass `wait: true` to take the lock instead (the call then fails with REFRESH_LOCK_BUSY, with `lock_holder`, if it stays contended).';

export const REINDEX_KNOWLEDGE_BASE_DESCRIPTION =
  'Forces the active model to fully rebuild its FAISS index from on-disk files, replacing the in-memory store and clearing orphan vectors left behind by prior delete_document calls. The rebuild always covers every KB because FAISS lacks per-vector deletion; passing knowledge_base_name is accepted (and recorded in the response) but does not narrow the rebuild scope. If another writer holds the per-model write lock, the call fails with REFRESH_LOCK_BUSY; the error includes `lock_holder` (the owner pid, program name and start time, plus any live reindex run) when it can be read.';

export const DIFF_INDEX_DESCRIPTION =
  'Compares retrieval-result churn across two persisted FAISS index versions for a list of plaintext queries. Returns rank deltas, top-K membership changes, and stability/churn scores; useful before promoting a new index version.';

// Issue #1133 — find_related: the MCP equivalent of `kb related`. Seed-chunk
// "more-like-this" expansion from an existing result's id/URI (no text query).
// Like diff_index, this reader carries no env-override knob.
export const FIND_RELATED_DESCRIPTION =
  'Finds chunks semantically similar to an existing result ("more-like-this"), seeded by a chunk id or kb:// URI from a prior retrieve_knowledge hit rather than a text query. Resolves the seed chunk from the active index and runs dense similarity search on its text, excluding the seed itself by default. Read-only. Returns a kb.related.v1 JSON payload (seed, scoped_kb, related results). Defaults: k=10, threshold=2, scoped to the seed chunk\'s knowledge base; pass all_kbs=true to search every KB or include_self=true to keep the seed in the results.';

// Issue #1153 / #1158 — export_citations: the MCP equivalent of `kb cite`. Turns
// one retrieval selector — or an array of them — (chunk id / kb:// URI /
// KB-relative path) into a ready bibliography from the notes' YAML frontmatter.
// Index-independent and read-only; like diff_index / find_related it carries no
// env-override knob.
export const EXPORT_CITATIONS_DESCRIPTION =
  'Exports a bibliography (BibTeX, CSL-JSON, plain text, or RIS) for one or more notes, turning retrieval results into citations without a separate terminal step. The selector matches `kb open`: a chunk id or kb:// URI from a prior retrieve_knowledge/find_related hit, or a KB-relative path such as "research/papers/example.md" (any line/chunk fragment identifies only the containing note). Pass an array of selectors to emit one merged bibliography — BibTeX/RIS records deduped by cite key, a single CSL-JSON array, or one text line per note; selectors resolve in order and any failure errors the whole call (no partial output). Citation fields come from each note\'s YAML frontmatter (authors/author, title, published/date, doi, url, arxiv_id); a note with missing frontmatter still yields a citation keyed from its path, while malformed/unreadable frontmatter, `kb_policy.resource_read` (`deny` or `local_only` over remote transports), dotfiles, ingest-filter exclusions, and ingest-quarantined notes fail closed with PERMISSION_DENIED (matching `resources/read`). Read-only and index-independent — it never consults the index or live KB services. Returns the formatted bibliography as text. Default format: bibtex.';

// RFC 022 M3 (#1315) — reindex_status: read-only lock/refresh progress so an
// MCP-only client can tell "locked, progressing" from "locked, wedged". Like
// list_facets it carries no env-override knob.
export const REINDEX_STATUS_DESCRIPTION =
  'Reports, read-only, whether the per-model index write lock is held and whether the holder is making progress. `write_lock.held` is true while the lockfile heartbeat is under 10 s old; `write_lock.holder.owner` (pid, program name, start time, held_for_seconds, pid_alive) comes from the lock owner file and may be non-null while `held` is false (a leftover owner file). A holder whose event loop stalls for over 10 s can show `held: false` with `pid_alive: true`: treat that as possibly wedged. A dead holder leaves a stale lock that is only reclaimed when the next writer tries to take it. `reindex_run` is the live `kb reindex` process (global, not per model). `mutation_refresh` is this server\'s background refresh queued by add_document/delete_document: `idle`, `refreshing`, or `refreshing_with_pending`. `last_index_update` summarizes the latest updateIndex run (counts and warning codes; from this server process if cached, else the summary persisted on disk). When KB_CONTEXTUAL_RETRIEVAL is on, `contextual_progress` rolls up preface progress per KB (capped at 32 KBs; `truncated` and `knowledge_base_count` say so); it reads every contextual sidecar, so polling it on a large corpus is not free: pass `knowledge_base_name` to read only that KB (unknown names fail with KB_NOT_FOUND). A holder that stays alive while `held_for_seconds` grows and `last_index_update` and `contextual_progress` do not change is likely wedged. Never takes the lock, starts a refresh or deletes state files. Optional `model_name` selects a registered embedding model (default: the active model).';

// Issue #1151 — list_facets: the MCP equivalent of `kb tags`. Read-only
// frontmatter-facet enumeration so an MCP-only client can discover the valid
// tags/status/type filter vocabulary accepted by retrieve_knowledge /
// ask_knowledge instead of guessing. Like diff_index/find_related, this reader
// carries no env-override knob.
export const LIST_FACETS_DESCRIPTION =
  'Enumerates the frontmatter facet values that actually exist across a knowledge base, so a client can discover the valid vocabulary for the retrieve_knowledge / ask_knowledge `tags` filter instead of guessing. Walks every note, parses YAML frontmatter, and reports each facet\'s distinct values with per-note counts (a value is counted once per note; array facets count each element). Read-only. Returns a kb.tags.v1 JSON payload (schemaVersion, knowledgeBases, notesScanned, facets) identical to `kb tags --format=json`. Defaults to the tags/status/type facets across every KB; pass knowledge_base_name to scope to one KB or facet to report a single frontmatter key.';

// Issue #1152 — recommend_knowledge_base: the MCP equivalent of `kb where`.
// Read-only shelf routing so an MCP-only client can ask "which knowledge base
// — and which file — best fits this topic?" before it searches or writes
// (e.g. to pick an add_document destination). Like diff_index/find_related/
// list_facets, this reader carries no env-override knob.
export const RECOMMEND_KNOWLEDGE_BASE_DESCRIPTION =
  'Recommends which knowledge base ("shelf") — and which existing file inside it — best fits a topic, so an MCP client can route a search or an add_document write instead of guessing a shelf or scanning them all. Runs one cross-KB similarity search for the topic, picks the KB with the closest hit, and names the single best existing file in it. Read-only. Returns a kb.recommend.v1 JSON payload: recommended_kb, existing_target (the best file, or null when no file is within the confidence threshold), confidence (the match distance; lower = closer), and a confident boolean (true when an existing_target was found). Score and threshold semantics are identical to `kb where --format=json`; the CLI-only `kb remember` copy-paste is omitted. Defaults: k=20, threshold=1.0, across every KB; pass model_name to override the active embedding model for this call.';

// ---------------------------------------------------------------------------
// MCP prompts surface (#642).
// The server's third MCP primitive (alongside tools + resources): a small,
// opinionated set of read-only, parameterized prompt templates that an MCP
// client (Claude Desktop, IDE plugins) can surface as slash-commands and that
// pre-wire a grounded `retrieve_knowledge` workflow. v1 is intentionally a
// fixed registry — there is no user-defined-prompt store. Template TEXT lives
// here so the wording stays next to the tool descriptions; the wire handlers
// and arg substitution live in `src/mcp-prompts.ts`.
//
// Each template is read-only: rendering substitutes the caller's arguments
// into instruction text. The server never runs retrieval or calls an LLM while
// answering `prompts/get`; the returned messages tell the client/agent to call
// the `retrieve_knowledge` tool itself.
// ---------------------------------------------------------------------------

export interface KbPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface KbPromptTemplate {
  name: string;
  description: string;
  arguments: readonly KbPromptArgument[];
  /**
   * Render the prompt body from already-validated arguments. Required
   * arguments are guaranteed present by the caller (`renderKbPrompt`);
   * optional arguments may be absent and the template supplies a default.
   */
  render: (args: Record<string, string>) => string;
}

/**
 * Describe the KB scope for an instruction line. When the caller passed a
 * `knowledge_base_name` the retrieval is pinned to that shelf; otherwise the
 * agent searches every registered KB (the `retrieve_knowledge` default).
 */
function kbScopeClause(args: Record<string, string>): string {
  const kb = args.knowledge_base_name?.trim();
  return kb
    ? `the "${kb}" knowledge base (pass knowledge_base_name="${kb}")`
    : 'all available knowledge bases (omit knowledge_base_name)';
}

export const KB_PROMPT_TEMPLATES: readonly KbPromptTemplate[] = [
  {
    name: 'summarize_kb',
    description:
      'Summarize what a knowledge base contains, grounded in retrieved chunks and cited by source path.',
    arguments: [
      { name: 'knowledge_base_name', description: 'KB to summarize. Omit to summarize across all KBs.' },
      { name: 'focus', description: 'Optional topic to focus the summary on.' },
    ],
    render: (args) => {
      const focus = args.focus?.trim();
      const query = focus && focus.length > 0 ? focus : 'key topics and themes';
      return [
        `Summarize ${kbScopeClause(args)}.`,
        '',
        `1. Call the retrieve_knowledge tool with query="${query}" scoped to ${kbScopeClause(args)}.`,
        '2. Write a concise, structured summary (3-6 bullet points) of the retrieved material.',
        '3. Ground every point in the retrieved chunks — cite the source path for each claim and do not add facts that are not in the results.',
        '4. If retrieval returns nothing relevant, say so plainly instead of guessing.',
      ].join('\n');
    },
  },
  {
    name: 'cite_sources',
    description:
      'Answer a question strictly from retrieved knowledge-base chunks, citing the source path for every claim.',
    arguments: [
      { name: 'question', description: 'The question to answer from the knowledge base.', required: true },
      { name: 'knowledge_base_name', description: 'KB to search. Omit to search all KBs.' },
    ],
    render: (args) =>
      [
        `Answer this question using only the knowledge base: "${args.question}"`,
        '',
        `1. Call the retrieve_knowledge tool with query="${args.question}" scoped to ${kbScopeClause(args)}.`,
        '2. Answer strictly from the retrieved chunks. Cite the source path inline after each claim, e.g. (source: notes/topic.md).',
        '3. Do not use outside knowledge. If the retrieved chunks do not support an answer, state that the knowledge base does not cover it and abstain.',
      ].join('\n'),
  },
  {
    name: 'compare_notes',
    description:
      'Compare and contrast two topics using retrieved knowledge-base chunks, with citations for each side.',
    arguments: [
      { name: 'topic_a', description: 'First topic to compare.', required: true },
      { name: 'topic_b', description: 'Second topic to compare.', required: true },
      { name: 'knowledge_base_name', description: 'KB to search. Omit to search all KBs.' },
    ],
    render: (args) =>
      [
        `Compare and contrast "${args.topic_a}" and "${args.topic_b}" using the knowledge base.`,
        '',
        `1. Call retrieve_knowledge once with query="${args.topic_a}" and once with query="${args.topic_b}", both scoped to ${kbScopeClause(args)}.`,
        '2. Produce a comparison covering points in common and key differences.',
        '3. Cite the source path for each point. Use only retrieved material; if one topic has no coverage, say so.',
      ].join('\n'),
  },
  {
    name: 'research_brief',
    description:
      'Produce a short, cited research brief on a topic from retrieved knowledge-base chunks.',
    arguments: [
      { name: 'topic', description: 'The topic to brief.', required: true },
      { name: 'knowledge_base_name', description: 'KB to search. Omit to search all KBs.' },
      { name: 'k', description: 'How many chunks to retrieve before synthesizing (default 8).' },
    ],
    render: (args) => {
      const k = args.k?.trim();
      const kClause = k && k.length > 0 ? ` with up to ${k} results` : '';
      return [
        `Write a research brief on "${args.topic}" grounded in the knowledge base.`,
        '',
        `1. Call retrieve_knowledge with query="${args.topic}"${kClause}, scoped to ${kbScopeClause(args)}.`,
        '2. Structure the brief as: Background, Key findings, Open questions.',
        '3. Ground every statement in the retrieved chunks and cite the source path. Flag gaps where the knowledge base is thin rather than filling them with outside knowledge.',
      ].join('\n');
    },
  },
];
