// mcp-discovery-tools.ts
import { type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ActiveModelResolutionError, resolveActiveModel } from './model-resolution.js';
import { INGEST_EXCLUDE_PATHS } from './config/ingest.js';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { resolveKnowledgeBaseDir } from './kb-fs.js';
import { buildFacetsJsonPayload, collectTagsReport, DEFAULT_FACETS } from './facets-core.js';
import { buildRelatedJsonPayload, findRelatedCore, parseRelatedTarget } from './related-core.js';
import {
  defaultCitationResolutionDeps,
  formatCitations,
  resolveCitationEntries,
  type CiteFormat,
} from './citation-core.js';
import {
  buildRecommendKbPayload,
  decideWhere,
  DEFAULT_CONFIDENCE_THRESHOLD as DEFAULT_RECOMMEND_CONFIDENCE_THRESHOLD,
  DEFAULT_K as DEFAULT_RECOMMEND_K,
} from './recommend-kb-core.js';
import { assertResourcePathAllowed, assertResourceReadPolicy } from './mcp-resources.js';
import { resolveResourceReadAccess } from './sensitivity-policy.js';
import { readKbWritePolicySummary, resolveEffectiveMutationPolicy } from './kb-write-policy.js';
import { logger } from './logger.js';
import { toError } from './error-utils.js';
import * as path from 'path';
import { KBError } from './errors.js';
import { activeModelResolutionErrorResult, mcpErrorContent } from './mcp-error-content.js';
import type { FaissIndexManager } from './FaissIndexManager.js';
import { withCanonicalTool } from './mcp-canonical-tool.js';

/**
 * Issue #1133 — find_related MCP handler. The read-only MCP equivalent of
 * `kb related`: seed-chunk "more-like-this" expansion from an existing
 * result's chunk id / kb:// URI (no text query). A thin transport wrapper —
 * it validates the seed reference, loads a read-only manager for the active
 * model, and delegates the retrieval to the shared `findRelatedCore` (the
 * same core `kb related` uses), returning the byte-identical `kb.related.v1`
 * JSON payload. Does NOT acquire the write lock or trigger an index update.
 */
/** Server-owned collaborators for the discovery tools (built per call by the server). */
export interface McpDiscoveryDeps {
  createReadOnlyManagerForModel(modelId: string): Promise<FaissIndexManager>;
}

export async function handleFindRelated(deps: McpDiscoveryDeps, args: {
  chunk_id: string;
  knowledge_base_name?: string;
  all_kbs?: boolean;
  k?: number;
  threshold?: number;
  include_self?: boolean;
}): Promise<CallToolResult> {
  const allKbs = args.all_kbs ?? false;
  const includeSelf = args.include_self ?? false;
  const k = args.k ?? 10;
  const threshold = args.threshold ?? 2;
  // Normalize an empty/whitespace-only knowledge_base_name to "no scope" so
  // it falls back to the seed chunk's own KB (the documented default). The
  // Zod field is an unbounded optional string (matching retrieve/ask), so a
  // client could send ""; without this, `kb: ''` would reach findRelatedCore,
  // and since `options.kb ?? reference.knowledgeBase` only coalesces
  // null/undefined, "" would be treated as a real KB name and silently scope
  // the search to a nonexistent base (zero results). The CLI rejects an empty
  // --kb outright; here we treat it as "unset" rather than erroring.
  const knowledgeBaseName = args.knowledge_base_name !== undefined && args.knowledge_base_name.trim().length > 0
    ? args.knowledge_base_name
    : undefined;

  return withCanonicalTool({
    tool: 'find_related',
    kb_scope: allKbs ? null : (knowledgeBaseName ?? null),
    k,
    threshold,
  }, async () => {
    // Mirror the CLI's `--all-kbs cannot be combined with --kb` guard.
    if (allKbs && knowledgeBaseName !== undefined) {
      return {
        content: [mcpErrorContent(new KBError(
          'VALIDATION',
          'Pass either knowledge_base_name (one base) or all_kbs (every base), not both.',
        ))],
        isError: true,
      };
    }

    const reference = parseRelatedTarget(args.chunk_id);
    if ('error' in reference) {
      return {
        content: [mcpErrorContent(new KBError('VALIDATION', reference.error))],
        isError: true,
      };
    }

    try {
      let activeModelId: string;
      try {
        activeModelId = await resolveActiveModel();
      } catch (err) {
        if (err instanceof ActiveModelResolutionError) {
          return activeModelResolutionErrorResult(err);
        }
        throw err;
      }

      const manager = await deps.createReadOnlyManagerForModel(activeModelId);
      const outcome = await findRelatedCore(manager, reference.value, {
        k,
        threshold,
        includeSelf,
        noCache: false,
        kb: knowledgeBaseName,
        allKbs,
      });
      if ('seedNotFound' in outcome) {
        return {
          content: [mcpErrorContent(new KBError(
            'KB_NOT_FOUND',
            `no indexed chunk matched '${args.chunk_id}'`,
          ))],
          isError: true,
        };
      }

      const payload = buildRelatedJsonPayload({
        target: args.chunk_id,
        seed: outcome.seed,
        scopedKb: outcome.scopedKb,
        includeSelf,
        results: outcome.results,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error finding related chunks:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

/**
 * Issue #1151 — list_facets MCP handler. The read-only MCP equivalent of
 * `kb tags`: enumerate the frontmatter facet values that actually exist so a
 * client can discover the valid tags/status/type filter vocabulary accepted
 * by retrieve_knowledge / ask_knowledge. A thin transport wrapper — it
 * normalizes the optional scope/facet inputs and delegates the scan to the
 * shared `collectTagsReport` (the same core `kb tags` uses), returning the
 * byte-identical `kb.tags.v1` JSON payload. Does NOT touch the index: it
 * reads notes straight off disk under KNOWLEDGE_BASES_ROOT_DIR.
 */
export async function handleListFacets(args: {
  knowledge_base_name?: string;
  facet?: string;
}): Promise<CallToolResult> {
  // Normalize empty/whitespace-only inputs to "unset" so they fall back to
  // the documented defaults (all KBs / tags-status-type) rather than scoping
  // to a literal empty KB or facet name — the Zod fields are unbounded
  // optional strings, so a client could send "". The CLI rejects an empty
  // --kb / --facet outright; here we treat them as unset instead of erroring.
  const knowledgeBaseName = args.knowledge_base_name !== undefined && args.knowledge_base_name.trim().length > 0
    ? args.knowledge_base_name
    : undefined;
  const facet = args.facet !== undefined && args.facet.trim().length > 0
    ? args.facet
    : undefined;
  const facets = facet !== undefined ? [facet] : [...DEFAULT_FACETS];

  return withCanonicalTool({
    tool: 'list_facets',
    kb_scope: knowledgeBaseName ?? null,
  }, async () => {
    try {
      // collectTagsReport resolves an unknown knowledge_base_name through
      // resolveKnowledgeBaseDir, which throws KBError('KB_NOT_FOUND', …) —
      // the same fail-closed contract the other tools use. mcpErrorContent
      // preserves that code on the wire.
      const report = await collectTagsReport({
        rootDir: KNOWLEDGE_BASES_ROOT_DIR,
        kbFilter: knowledgeBaseName,
        facets,
      });
      const payload = buildFacetsJsonPayload(report);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error listing facets:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

/**
 * Issue #1152 — recommend_knowledge_base MCP handler. The read-only MCP
 * equivalent of `kb where`: route a topic to the best knowledge base and the
 * best existing file inside it, so an MCP-only client can scope a search or
 * pick an add_document destination without guessing a shelf. A thin transport
 * wrapper — it loads a read-only manager for the active model, runs one
 * cross-KB similarity search for the topic (no KB filter, like the CLI), and
 * delegates the reduction + serialization to the shared `decideWhere` /
 * `buildRecommendKbPayload` core so the score/threshold semantics are
 * identical to `kb where --format=json`. The CLI-only `kb remember`
 * copy-paste is omitted so the MCP tool stays a pure recommendation. Does NOT
 * acquire the write lock or trigger an index update.
 */
export async function handleRecommendKnowledgeBase(deps: McpDiscoveryDeps, args: {
  topic: string;
  k?: number;
  threshold?: number;
  model_name?: string;
}): Promise<CallToolResult> {
  const k = args.k ?? DEFAULT_RECOMMEND_K;
  // The `threshold` input is the CONFIDENCE cutoff applied by decideWhere, not
  // a search-level distance cap: the cross-KB search always over-fetches with
  // an infinite threshold and the confidence check is applied afterwards —
  // exactly as `kb where` does.
  const confidenceThreshold = args.threshold ?? DEFAULT_RECOMMEND_CONFIDENCE_THRESHOLD;

  return withCanonicalTool({
    tool: 'recommend_knowledge_base',
    kb_scope: null,
    k,
    threshold: confidenceThreshold,
  }, async () => {
    try {
      let activeModelId: string;
      try {
        activeModelId = await resolveActiveModel({ explicitOverride: args.model_name });
      } catch (err) {
        if (err instanceof ActiveModelResolutionError) {
          return activeModelResolutionErrorResult(err);
        }
        throw err;
      }

      const manager = await deps.createReadOnlyManagerForModel(activeModelId);
      // No KB filter — we want the cross-KB ranking, like `kb where`.
      const results = await manager.similaritySearch(
        args.topic,
        k,
        Number.POSITIVE_INFINITY,
      );
      const decision = decideWhere(results, confidenceThreshold);
      if (decision !== null) {
        const policy = await readKbWritePolicySummary(
          path.join(KNOWLEDGE_BASES_ROOT_DIR, decision.recommendedKb),
        );
        const effectiveMcp =
          policy.mutations === 'invalid'
            ? 'invalid'
            : resolveEffectiveMutationPolicy(policy, 'mcp');
        if (effectiveMcp !== 'allow') {
          decision.writePolicy = {
            mutations: effectiveMcp,
            ...(policy.reason !== undefined ? { reason: policy.reason } : {}),
            ...(policy.surfaces !== undefined ? { surfaces: policy.surfaces } : {}),
          };
        }
      }
      const payload = buildRecommendKbPayload(decision);
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error recommending a knowledge base:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}

/**
 * Issue #1153 — export_citations MCP handler. The read-only MCP equivalent of
 * `kb cite`: turn one retrieval selector (chunk id / kb:// URI / KB-relative
 * path) into a bibliography entry from the note's YAML frontmatter. A thin
 * transport wrapper — it delegates selector resolution, frontmatter parsing,
 * and formatting to the SAME `resolveCitationEntry` / `formatCitation` the CLI
 * uses, so the two surfaces produce byte-identical citations. Index- and
 * service-independent: it reads exactly one note and never touches the index,
 * the write lock, or an LLM. Errors mirror the shared resolution the CLI uses:
 * a malformed selector surfaces as VALIDATION; an unknown knowledge base as
 * KB_NOT_FOUND; a missing note at an otherwise valid path as a plain
 * "path not found" error (stamped INTERNAL by mcpErrorContent, since
 * resolveKbPath throws a non-KBError there). A note with missing frontmatter
 * is NOT an error — it returns a citation keyed from the note path, exactly
 * as `kb cite` does — while malformed frontmatter, `kb_policy.resource_read`
 * (`deny` / `local_only` over remote transport), dotfiles,
 * `INGEST_EXCLUDE_PATHS`, and ingest-quarantined files fail closed with
 * PERMISSION_DENIED to match `resources/read`.
 */
export async function handleExportCitations(args: {
  selector: string | string[];
  format?: CiteFormat;
}): Promise<CallToolResult> {
  const format: CiteFormat = args.format ?? 'bibtex';
  // #1158 — `selector` accepts a single string (byte-identical to #1153) or an
  // array; both resolve to one merged bibliography. Resolution is all-or-
  // nothing and in order, so a malformed/unreadable selector surfaces the same
  // VALIDATION/KB_NOT_FOUND/path-not-found error the single-selector call did.
  const selectors = Array.isArray(args.selector) ? args.selector : [args.selector];

  return withCanonicalTool({ tool: 'export_citations' }, async () => {
    try {
      const entries = await resolveCitationEntries(selectors, {
        ...defaultCitationResolutionDeps(),
        beforeRead: async ({ rootDir, knowledgeBase, kbRelativePath, absolutePath }) => {
          await assertResourcePathAllowed({
            rootDir,
            kbName: knowledgeBase,
            relativePath: kbRelativePath,
            filePath: absolutePath,
          });
        },
        afterRead: ({ kbRelativePath, content }) => {
          assertResourceReadPolicy({
            text: content,
            relativePath: kbRelativePath,
            access: resolveResourceReadAccess(),
          });
        },
      });
      return {
        content: [{ type: 'text', text: formatCitations(entries, format) }],
      };
    } catch (error: unknown) {
      const err = toError(error);
      logger.error('Error exporting citation:', err);
      if (err.stack) {
        logger.error(err.stack);
      }
      return { content: [mcpErrorContent(err)], isError: true };
    }
  });
}
