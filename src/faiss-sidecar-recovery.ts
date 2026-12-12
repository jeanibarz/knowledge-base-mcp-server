import * as fsp from 'fs/promises';
import * as path from 'path';
import { KNOWLEDGE_BASES_ROOT_DIR } from './config/paths.js';
import { isRecord } from './faiss-index-update-summary.js';
import { pathExists, writeFileAtomicDurable } from './file-utils.js';
import { freshnessManifestPath } from './freshness-manifest.js';
import { purgeIndexDirPreservingLedgers } from './index-ledger-files.js';
import { listKnowledgeBases } from './kb-fs.js';
import { logger } from './logger.js';

// Stale-state cleanup and recovery bookkeeping for a model's persisted index:
// dropping per-KB hash sidecars and the persisted store, plus the
// semantic-backfill record (RFC 023). Free functions over explicit
// (modelDir, modelId); the manager keeps the metadata-sidecar cache state.

const SEMANTIC_BACKFILL_FILE = 'semantic-backfill.json';
const SEMANTIC_BACKFILL_SCHEMA_VERSION = 'kb.semantic-backfill.v1';

export type SidecarPurgeReason =
  | 'store_missing'
  | 'ingest_filter_changed'
  | 'kb_root_changed'
  | 'pending_sidecar_commit';

export type PersistedStorePurgeReason =
  | 'force_reindex'
  | 'ingest_filter_changed'
  | 'kb_root_changed'
  | 'pending_sidecar_commit'
  | 'deleted_sources';

export async function purgeStaleKbSidecars(
  modelId: string,
  reason: SidecarPurgeReason,
  dropMetadataSidecar: () => Promise<void>,
): Promise<void> {
  let kbs: string[];
  try {
    kbs = await listKnowledgeBases(KNOWLEDGE_BASES_ROOT_DIR);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    logger.warn(
      `Issue #90 sidecar purge: could not list KBs at ${KNOWLEDGE_BASES_ROOT_DIR}: ${(err as Error).message}`,
    );
    return;
  }

  const purged: string[] = [];
  const skippedSymlinks: string[] = [];
  for (const kb of kbs) {
    const kbPath = path.join(KNOWLEDGE_BASES_ROOT_DIR, kb);

    // Codex review P2 — reject symlinked KB entries before recursive rm.
    // lstat (NOT stat) so we observe the symlink itself, not its target.
    let kbStat: Awaited<ReturnType<typeof fsp.lstat>>;
    try {
      kbStat = await fsp.lstat(kbPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') continue;
      logger.warn(
        `Issue #90 sidecar purge: lstat failed for ${kbPath}: ${(err as Error).message}`,
      );
      continue;
    }
    if (kbStat.isSymbolicLink()) {
      skippedSymlinks.push(kb);
      continue;
    }
    if (!kbStat.isDirectory()) continue;

    const indexDir = path.join(kbPath, '.index');
    if (!(await pathExists(indexDir))) continue;
    try {
      // Keep the user-authored ledgers (feedback + quarantine); only derived
      // sidecars are stale (#1190).
      await purgeIndexDirPreservingLedgers(indexDir);
      purged.push(kb);
    } catch (err) {
      logger.warn(
        `Issue #90 sidecar purge: failed to remove ${indexDir}: ${(err as Error).message}`,
      );
    }
  }

  if (purged.length > 0 && reason === 'store_missing') {
    logger.warn(
      `Issue #90: FAISS store for model ${modelId} not found on disk but ` +
        `per-KB hash sidecars existed. Purged stale sidecars for ${purged.length} ` +
        `knowledge base(s) [${purged.join(', ')}] so the next updateIndex re-embeds. ` +
        `Common causes: manual removal of $FAISS_INDEX_PATH, partial backup restore, ` +
        `crash mid-rebuild, or model switch with the prior model's store moved aside.`,
    );
  } else if (purged.length > 0 && reason === 'pending_sidecar_commit') {
    logger.warn(
      `Pending sidecar commit recovery for model ${modelId} purged stale ` +
        `sidecars for ${purged.length} knowledge base(s) [${purged.join(', ')}] ` +
        `because the previous process crashed before the FAISS save outcome was confirmed.`,
    );
  } else if (purged.length > 0 && reason === 'kb_root_changed') {
    logger.warn(
      `Knowledge base root for model ${modelId} changed since the last successful ` +
        `index save. Purged stale sidecars for ${purged.length} knowledge base(s) ` +
        `[${purged.join(', ')}] so the next updateIndex re-embeds with source paths ` +
        `under ${KNOWLEDGE_BASES_ROOT_DIR}.`,
    );
  } else if (purged.length > 0) {
    logger.warn(
      `Ingest filter for model ${modelId} changed since the last successful index ` +
        `save. Purged stale sidecars for ${purged.length} knowledge base(s) ` +
        `[${purged.join(', ')}] so the next updateIndex rebuilds only currently ` +
        `ingestable files.`,
    );
  }
  // Issue #283 — drop the metadata sidecar too; it indexes the same
  // (now absent) docstore and would otherwise return stale candidate
  // ids to the predicate-pushdown fast-path.
  await dropMetadataSidecar();
  if (skippedSymlinks.length > 0) {
    logger.warn(
      `Issue #90 sidecar purge: skipped ${skippedSymlinks.length} symlinked KB entry(ies) ` +
        `[${skippedSymlinks.join(', ')}] to avoid path-escape rmrf via $KNOWLEDGE_BASES_ROOT_DIR. ` +
        `If those KBs need their sidecars cleared, run \`find <kb-target> -type d -name .index -exec rm -rf {} +\` manually.`,
    );
  }
}

export async function purgePersistedIndexStore(
  modelDir: string,
  modelId: string,
  reason: PersistedStorePurgeReason,
): Promise<void> {
  const removed: string[] = [];
  let entries: Array<{ name: string }>;
  try {
    entries = await fsp.readdir(modelDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    logger.warn(
      `Could not list persisted index store for ${modelId} at ${modelDir}: ` +
        `${(err as Error).message}`,
    );
    return;
  }

  for (const entry of entries) {
    if (
      entry.name !== 'index' &&
      entry.name !== 'faiss.index' &&
      !/^index\.v\d+$/.test(entry.name)
    ) {
      continue;
    }
    const target = path.join(modelDir, entry.name);
    try {
      await fsp.rm(target, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (err) {
      logger.warn(
        `Could not remove stale persisted index entry ${target}: ${(err as Error).message}`,
      );
    }
  }

  try {
    await fsp.rm(freshnessManifestPath(modelDir), { force: true });
  } catch (err) {
    logger.warn(
      `Could not remove stale freshness manifest for ${modelId}: ${(err as Error).message}`,
    );
  }

  if (removed.length > 0) {
    logger.warn(
      `Removed stale persisted FAISS index for model ${modelId} ` +
        `(${reason}; entries=${removed.join(', ')}).`,
    );
  }
}

/**
 * RFC 023 — names of the KBs whose chunk manifests were already checked for
 * a missing `semantic_sha256`. Lives in the model dir (not `<kb>/.index/`)
 * so `kb verify`'s orphan-sidecar check and the sidecar purge are
 * untouched. Missing or unreadable means "nothing done yet": the backfill
 * pass then runs once more, which is safe because it is idempotent.
 */
export async function readSemanticBackfillRecord(modelDir: string): Promise<{
  kbs: Set<string>;
  extrasWireVisible: boolean | undefined;
}> {
  try {
    const raw = await fsp.readFile(path.join(modelDir, SEMANTIC_BACKFILL_FILE), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.schema_version === SEMANTIC_BACKFILL_SCHEMA_VERSION &&
      Array.isArray(parsed.kbs)
    ) {
      return {
        kbs: new Set(parsed.kbs.filter((kb): kb is string => typeof kb === 'string')),
        extrasWireVisible:
          typeof parsed.extras_wire_visible === 'boolean' ? parsed.extras_wire_visible : undefined,
      };
    }
  } catch {
    // absent or corrupt — redo the backfill, trust no stored semantic equality
  }
  return { kbs: new Set(), extrasWireVisible: undefined };
}

export async function writeSemanticBackfillDone(
  modelDir: string,
  kbs: ReadonlySet<string>,
  extrasWireVisible: boolean,
): Promise<void> {
  await fsp.mkdir(modelDir, { recursive: true });
  await writeFileAtomicDurable(
    path.join(modelDir, SEMANTIC_BACKFILL_FILE),
    JSON.stringify({
      schema_version: SEMANTIC_BACKFILL_SCHEMA_VERSION,
      kbs: [...kbs].sort(),
      extras_wire_visible: extrasWireVisible,
    }),
    { encoding: 'utf-8' },
  );
}
