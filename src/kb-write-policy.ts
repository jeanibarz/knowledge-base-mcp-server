import * as fsp from 'fs/promises';
import * as path from 'path';
import { KBError } from './errors.js';

export const KB_WRITE_POLICY_FILENAME = '.kb-policy.json';

export type KbMutationPolicy = 'allow' | 'deny' | 'append-only';
export type KbMutationSurface = 'mcp' | 'cli';
export type KbMutationOperation = 'create' | 'append' | 'rewrite' | 'delete';

export interface KbWritePolicy {
  mutations: KbMutationPolicy;
  reason?: string;
  surfaces?: Partial<Record<KbMutationSurface, KbMutationPolicy>>;
  policyPath: string;
  present: boolean;
}

export interface KbWritePolicySummary {
  mutations: KbMutationPolicy | 'invalid';
  reason?: string;
  surfaces?: Partial<Record<KbMutationSurface, KbMutationPolicy>>;
  present: boolean;
}

export interface KbMutationContext {
  surface?: KbMutationSurface;
  operation?: KbMutationOperation;
}

const VALID_MUTATION_POLICIES = new Set<string>(['allow', 'deny', 'append-only']);
const VALID_SURFACES = new Set<string>(['mcp', 'cli']);
const ALLOWED_TOP_LEVEL_KEYS = new Set<string>(['mutations', 'reason', 'surfaces']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMutationPolicy(value: unknown): value is KbMutationPolicy {
  return typeof value === 'string' && VALID_MUTATION_POLICIES.has(value);
}

function policyShapeError(policyPath: string): KBError {
  return new KBError(
    'VALIDATION',
    `invalid KB write policy at ${policyPath}: expected JSON object with optional ` +
      `"mutations": "allow"|"deny"|"append-only", optional "reason": string, and optional ` +
      `"surfaces": {"mcp"?: ..., "cli"?: ...}; writes are denied until the policy file is fixed or removed`,
  );
}

async function realpathIfExists(target: string): Promise<string | null> {
  try {
    return await fsp.realpath(target);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

async function readSymlinkTargetIfLink(target: string): Promise<string | null> {
  try {
    const stat = await fsp.lstat(target);
    if (!stat.isSymbolicLink()) {
      return null;
    }
    const linkTarget = await fsp.readlink(target);
    const baseDir = (await realpathIfExists(path.dirname(target))) ?? path.dirname(target);
    return path.resolve(baseDir, linkTarget);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

const MAX_CANONICAL_SYMLINK_DEPTH = 16;

async function resolveCanonicalPath(targetPath: string, depth = 0): Promise<string> {
  const resolved = path.resolve(targetPath);
  const directReal = await realpathIfExists(resolved);
  if (directReal !== null) {
    return directReal;
  }

  const leafLinkTarget = await readSymlinkTargetIfLink(resolved);
  if (leafLinkTarget !== null) {
    if (depth >= MAX_CANONICAL_SYMLINK_DEPTH) {
      throw new KBError(
        'VALIDATION',
        'too many symlink indirections while resolving mutation target path',
      );
    }
    return resolveCanonicalPath(leafLinkTarget, depth + 1);
  }

  const tail: string[] = [];
  let current = resolved;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    tail.unshift(path.basename(current));
    current = parent;
    const ancestorReal = await realpathIfExists(current);
    if (ancestorReal !== null) {
      return path.join(ancestorReal, ...tail);
    }
    const ancestorLinkTarget = await readSymlinkTargetIfLink(current);
    if (ancestorLinkTarget !== null) {
      if (depth >= MAX_CANONICAL_SYMLINK_DEPTH) {
        throw new KBError(
          'VALIDATION',
          'too many symlink indirections while resolving mutation target path',
        );
      }
      return resolveCanonicalPath(path.join(ancestorLinkTarget, ...tail), depth + 1);
    }
  }
}

function normalizeRelativePosix(baseDir: string, targetPath: string): string {
  return path.relative(baseDir, targetPath).split(path.sep).join('/');
}

function isOutsideBase(relativePosix: string): boolean {
  return (
    relativePosix === '..'
    || relativePosix.startsWith('../')
    || path.isAbsolute(relativePosix)
  );
}

function isPolicyRelativePath(relativePosix: string): boolean {
  return relativePosix.toLowerCase() === KB_WRITE_POLICY_FILENAME;
}

function isIndexInternalRelativePath(relativePosix: string): boolean {
  if (relativePosix.length === 0 || isOutsideBase(relativePosix)) {
    return false;
  }
  return relativePosix.split('/')[0].toLowerCase() === '.index';
}

function hasProtectedDotSegment(relativePosix: string): boolean {
  if (relativePosix.length === 0 || isOutsideBase(relativePosix)) {
    return false;
  }
  return relativePosix.split('/').some((segment) => segment.startsWith('.'));
}

function formatReasonSuffix(reason: string | undefined): string {
  return reason !== undefined && reason.length > 0 ? ` Reason: ${reason}.` : '';
}

export function resolveEffectiveMutationPolicy(
  policy: Pick<KbWritePolicy, 'mutations' | 'surfaces'>,
  surface?: KbMutationSurface,
): KbMutationPolicy;
export function resolveEffectiveMutationPolicy(
  policy: Pick<KbWritePolicySummary, 'mutations' | 'surfaces'>,
  surface?: KbMutationSurface,
): KbMutationPolicy | 'invalid';
export function resolveEffectiveMutationPolicy(
  policy: Pick<KbWritePolicySummary, 'mutations' | 'surfaces'>,
  surface?: KbMutationSurface,
): KbMutationPolicy | 'invalid' {
  if (policy.mutations === 'invalid') {
    return 'invalid';
  }
  if (surface !== undefined && policy.surfaces !== undefined) {
    const override = policy.surfaces[surface];
    if (override !== undefined) {
      return override;
    }
  }
  return policy.mutations;
}

export async function readKbWritePolicy(kbDir: string): Promise<KbWritePolicy> {
  const policyPath = path.join(kbDir, KB_WRITE_POLICY_FILENAME);
  let raw: string;
  try {
    raw = await fsp.readFile(policyPath, 'utf-8');
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      let isDanglingSymlink = false;
      try {
        isDanglingSymlink = (await fsp.lstat(policyPath)).isSymbolicLink();
      } catch (lstatError: unknown) {
        const lstatCode = (lstatError as NodeJS.ErrnoException | undefined)?.code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatError;
        }
      }
      if (isDanglingSymlink) {
        throw policyShapeError(policyPath);
      }
      return { mutations: 'allow', policyPath, present: false };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw policyShapeError(policyPath);
  }

  if (!isPlainRecord(parsed)) {
    throw policyShapeError(policyPath);
  }

  if (Object.keys(parsed).some((key) => !ALLOWED_TOP_LEVEL_KEYS.has(key))) {
    throw policyShapeError(policyPath);
  }

  const mutations = parsed.mutations ?? 'allow';
  if (!isMutationPolicy(mutations)) {
    throw policyShapeError(policyPath);
  }

  let reason: string | undefined;
  if (parsed.reason !== undefined && parsed.reason !== null) {
    if (typeof parsed.reason !== 'string') {
      throw policyShapeError(policyPath);
    }
    const trimmed = parsed.reason.trim();
    if (trimmed.length > 0) {
      reason = trimmed;
    }
  }

  let surfaces: Partial<Record<KbMutationSurface, KbMutationPolicy>> | undefined;
  if (parsed.surfaces !== undefined && parsed.surfaces !== null) {
    if (!isPlainRecord(parsed.surfaces)) {
      throw policyShapeError(policyPath);
    }
    const entries = Object.entries(parsed.surfaces);
    const nextSurfaces: Partial<Record<KbMutationSurface, KbMutationPolicy>> = {};
    for (const [key, value] of entries) {
      if (!VALID_SURFACES.has(key) || !isMutationPolicy(value)) {
        throw policyShapeError(policyPath);
      }
      nextSurfaces[key as KbMutationSurface] = value;
    }
    if (Object.keys(nextSurfaces).length > 0) {
      surfaces = nextSurfaces;
    }
  }

  return {
    mutations,
    ...(reason !== undefined ? { reason } : {}),
    ...(surfaces !== undefined ? { surfaces } : {}),
    policyPath,
    present: true,
  };
}

/**
 * Non-throwing read-only policy summary for discovery surfaces (`kb list`,
 * `kb where`, MCP `list_knowledge_bases` / `recommend_knowledge_base`).
 * Invalid or unreadable policies fail closed as `mutations: 'invalid'`.
 */
export async function readKbWritePolicySummary(kbDir: string): Promise<KbWritePolicySummary> {
  try {
    const policy = await readKbWritePolicy(kbDir);
    return {
      mutations: policy.mutations,
      ...(policy.reason !== undefined ? { reason: policy.reason } : {}),
      ...(policy.surfaces !== undefined ? { surfaces: policy.surfaces } : {}),
      present: policy.present,
    };
  } catch {
    return {
      mutations: 'invalid',
      present: true,
    };
  }
}

export async function assertKbWritePolicyAllowsShelf(
  kbDir: string,
  context: KbMutationContext = {},
): Promise<void> {
  const policy = await readKbWritePolicy(kbDir);
  const surfaceOverride =
    context.surface !== undefined ? policy.surfaces?.[context.surface] : undefined;
  const effective = resolveEffectiveMutationPolicy(policy, context.surface);
  const reasonSuffix = formatReasonSuffix(policy.reason);

  if (effective === 'deny') {
    const sourceDetail =
      surfaceOverride !== undefined
        ? `${KB_WRITE_POLICY_FILENAME} has "surfaces.${context.surface}": "deny"`
        : `${KB_WRITE_POLICY_FILENAME} has "mutations": "deny"`;
    throw new KBError(
      'PERMISSION_DENIED',
      `KB write policy denies mutations for this shelf (${sourceDetail}).${reasonSuffix} ` +
        'Edit or remove the policy file directly on disk to allow writes.',
    );
  }

  if (effective === 'append-only') {
    if (context.operation === 'create' || context.operation === 'append') {
      return;
    }
    const opLabel = context.operation ?? 'mutation';
    const sourceDetail =
      surfaceOverride !== undefined
        ? `${KB_WRITE_POLICY_FILENAME} has "surfaces.${context.surface}": "append-only"`
        : `${KB_WRITE_POLICY_FILENAME} has "mutations": "append-only"`;
    throw new KBError(
      'PERMISSION_DENIED',
      `KB write policy denies ${opLabel} for this shelf (${sourceDetail}; only create and append are permitted).${reasonSuffix} ` +
        'Edit or remove the policy file directly on disk to allow other writes.',
    );
  }
}

export async function assertKbWritePolicyAllowsMutation(
  kbDir: string,
  targetPath: string,
  context: KbMutationContext = {},
): Promise<void> {
  const lexicalRel = normalizeRelativePosix(path.resolve(kbDir), path.resolve(targetPath));
  const [kbCanonical, targetCanonical] = await Promise.all([
    resolveCanonicalPath(kbDir),
    resolveCanonicalPath(targetPath),
  ]);
  const canonicalRel = normalizeRelativePosix(kbCanonical, targetCanonical);

  if (isPolicyRelativePath(lexicalRel) || isPolicyRelativePath(canonicalRel)) {
    throw new KBError(
      'PERMISSION_DENIED',
      `managed mutation surfaces cannot modify ${KB_WRITE_POLICY_FILENAME}; ` +
        'edit the policy file directly on disk',
    );
  }

  if (lexicalRel.length === 0 || canonicalRel.length === 0) {
    throw new KBError(
      'VALIDATION',
      'managed mutation target must be a file inside the knowledge base, not the KB root directory',
    );
  }

  if (isIndexInternalRelativePath(lexicalRel) || isIndexInternalRelativePath(canonicalRel)) {
    throw new KBError(
      'PERMISSION_DENIED',
      'managed mutation surfaces cannot modify internal .index/ files',
    );
  }

  if (hasProtectedDotSegment(lexicalRel) || hasProtectedDotSegment(canonicalRel)) {
    throw new KBError(
      'PERMISSION_DENIED',
      'managed mutation surfaces cannot modify hidden or dot-prefixed paths inside a knowledge base',
    );
  }

  await assertKbWritePolicyAllowsShelf(kbDir, context);
}
