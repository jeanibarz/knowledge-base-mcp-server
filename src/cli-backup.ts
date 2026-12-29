// `kb backup` — checksum-validated directory snapshots for one model index.

import * as crypto from 'crypto';
import { constants as fsConstants } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { backendForIndexType, resolveIndexType, type SearchIndexType } from './config/indexing.js';
import { assertSufficientDiskSpace, directorySizeBytes } from './disk-preflight.js';
import { FAISS_INDEX_FILENAME } from './faiss-store-layout.js';
import { HNSW_INDEX_FILENAME } from './hnsw-index-adapter.js';

const OPEN_READ_NOFOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const COPY_CHUNK_BYTES = 64 * 1024;

export const BACKUP_MANIFEST_FILENAME = 'backup-manifest.json';
export const BACKUP_MANIFEST_SCHEMA_VERSION = 'kb.backup.v1';
export const INDEX_INTEGRITY_MANIFEST_FILENAME = 'integrity.json';

const FRESHNESS_MANIFEST_FILE = 'freshness.json';
const METADATA_SIDECAR_FILENAME = 'metadata-sidecar.jsonl';
const PENDING_SIDECAR_COMMIT_FILENAME = 'pending-manifest.json';

/**
 * Multiplier on the active-version footprint for backup preflight (#908).
 * The snapshot is written to a sibling tmp dir then renamed into place;
 * factor ≥1 covers the full copy plus small manifest overhead.
 */
export const BACKUP_DISK_ESTIMATE_FACTOR = 1.5;

export const BACKUP_HELP = `kb backup — create a checksum-validated index directory snapshot

Usage:
  kb backup --output=<dir> [--model=<model_id>]

Copies the selected model's active index.vN directory and model sidecars into
a new backup directory, then writes backup-manifest.json with SHA-256 checksums.
The backup command holds the model write lock during the snapshot.

Disk-space preflight (#908): refuses with INSUFFICIENT_DISK_SPACE before any
snapshot copy when the output volume cannot hold ~1.5× the active version
footprint plus the KB_MIN_FREE_DISK_BYTES margin (default 512 MiB).

Options:
  --output=<dir>      Destination directory. It must not already exist and
                      must be outside $FAISS_INDEX_PATH.
  --model=<model_id>  Snapshot a specific registered model. Defaults to the
                      active model resolution path.
  --help, -h          Show this help.

Exit codes:
  0   backup written
  1   runtime, disk-space preflight, or filesystem error
  2   invalid arguments
`;

const MODEL_ROOT_ARTIFACTS = [
  'model_name.txt',
  'index-type.txt',
  'last-index-update.json',
  FRESHNESS_MANIFEST_FILE,
  METADATA_SIDECAR_FILENAME,
] as const;

export interface BackupManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface BackupManifest {
  schema_version: typeof BACKUP_MANIFEST_SCHEMA_VERSION;
  created_at: string;
  source_faiss_root: string;
  model_id: string;
  active_version: string;
  files: BackupManifestFile[];
}

export interface BackupArgs {
  outputDir: string;
  modelId: string | null;
}

export interface BackupResult {
  outputDir: string;
  manifest: BackupManifest;
}

export async function runBackup(rest: string[]): Promise<number> {
  let args: BackupArgs;
  try {
    args = parseBackupArgs(rest);
  } catch (err) {
    process.stderr.write(`kb backup: ${(err as Error).message}\n`);
    return 2;
  }

  try {
    const result = await createBackup(args);
    process.stdout.write(
      `Backup written to ${result.outputDir} (${result.manifest.model_id} ${result.manifest.active_version}, ${result.manifest.files.length} files)\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(`kb backup: ${(err as Error).message}\n`);
    return 1;
  }
}

export function parseBackupArgs(rest: readonly string[]): BackupArgs {
  const out: BackupArgs = { outputDir: '', modelId: null };
  for (const raw of rest) {
    if (raw.startsWith('--output=')) {
      const value = raw.slice('--output='.length).trim();
      if (value.length === 0) throw new Error('empty --output value');
      out.outputDir = value;
      continue;
    }
    if (raw.startsWith('--model=')) {
      const value = raw.slice('--model='.length).trim();
      if (value.length === 0) throw new Error('empty --model value');
      out.modelId = value;
      continue;
    }
    if (raw.startsWith('--')) throw new Error(`unknown flag: ${raw}`);
    throw new Error(`unexpected argument: ${JSON.stringify(raw)}`);
  }
  if (out.outputDir === '') throw new Error('--output=<dir> is required');
  return out;
}

export async function createBackup(args: BackupArgs): Promise<BackupResult> {
  const { FAISS_INDEX_PATH } = await import('./config/paths.js');
  const { modelDir, readStoredIndexType } = await import('./model-storage-layout.js');
  const { resolveActiveModel } = await import('./model-resolution.js');
  const { withWriteLock } = await import('./write-lock.js');
  const outputDir = path.resolve(args.outputDir);
  await assertSafeNewOutputDir(outputDir, FAISS_INDEX_PATH);
  const parent = path.dirname(outputDir);
  await fsp.mkdir(parent, { recursive: true });
  const tmpDir = path.join(parent, `.${path.basename(outputDir)}.tmp.${process.pid}.${Date.now()}`);

  const modelId = args.modelId ?? await resolveActiveModel();
  const modelDirPath = modelDir(modelId);
  let manifest: BackupManifest | null = null;

  try {
    await withWriteLock(modelDirPath, async () => {
      await assertNoIncompleteModelState(modelId);
      await assertRequiredModelFiles(modelId);
      const activeVersion = await readActiveIndexTarget(modelDirPath);
      const versionDir = path.join(modelDirPath, activeVersion);
      const indexType = await readStoredIndexType(modelId);
      const indexFilename = await resolveVersionIndexFilename(versionDir, indexType);
      await assertRequiredIndexFiles(versionDir, indexFilename);

      // #908 — disk-space preflight. Backup copies the active version and
      // model-root sidecars into a sibling tmp dir before rename; refuse
      // before mkdir/copy when the output volume cannot hold source
      // footprint × factor plus the margin. Free space is checked on the
      // output parent (same FS as the eventual snapshot).
      const sourceBytes = await estimateBackupSourceBytes(modelDirPath, versionDir);
      await assertSufficientDiskSpace(parent, {
        currentBytes: sourceBytes,
        estimateFactor: BACKUP_DISK_ESTIMATE_FACTOR,
        operation: 'backup',
      });

      await fsp.mkdir(tmpDir, { recursive: true });
      const modelRel = path.posix.join('models', modelId);
      await copyPath(versionDir, path.join(tmpDir, ...modelRel.split('/'), activeVersion));
      for (const name of MODEL_ROOT_ARTIFACTS) {
        const source = path.join(modelDirPath, name);
        if (await pathExistsOrSymlink(source)) {
          await copyPath(source, path.join(tmpDir, ...modelRel.split('/'), name));
        }
      }

      const files = await checksumFiles(tmpDir);
      manifest = {
        schema_version: BACKUP_MANIFEST_SCHEMA_VERSION,
        created_at: new Date().toISOString(),
        source_faiss_root: FAISS_INDEX_PATH,
        model_id: modelId,
        active_version: activeVersion,
        files,
      };
      await fsp.writeFile(
        path.join(tmpDir, BACKUP_MANIFEST_FILENAME),
        `${JSON.stringify(manifest, null, 2)}\n`,
        { encoding: 'utf-8', mode: 0o600 },
      );
    });
    await fsp.rename(tmpDir, outputDir);
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  if (manifest === null) throw new Error('backup manifest was not created');
  return { outputDir, manifest };
}

export async function assertSafeBackupRoot(backupDir: string): Promise<string> {
  let st;
  try {
    st = await fsp.lstat(backupDir);
  } catch (err) {
    throw new Error(`backup directory is missing or unreadable: ${(err as Error).message}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`unsafe backup source: backup directory is a symlink: ${backupDir}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`unsafe backup source: backup path is not a directory: ${backupDir}`);
  }
  return fsp.realpath(backupDir);
}

export async function assertNoSymlinkComponents(
  rootDir: string,
  rootReal: string,
  relPosixPath: string,
): Promise<string> {
  const parts = relPosixPath.split('/');
  let current = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    let st;
    try {
      st = await fsp.lstat(current);
    } catch (err) {
      throw new Error(`partial backup: listed file is missing: ${relPosixPath} (${(err as Error).message})`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`unsafe backup: symlink rejected at ${parts.slice(0, i + 1).join('/')}`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(`partial backup: parent path is not a directory: ${parts.slice(0, i + 1).join('/')}`);
    }
    if (i === parts.length - 1 && !st.isFile()) {
      throw new Error(`partial backup: listed path is not a file: ${relPosixPath}`);
    }
  }
  const real = await fsp.realpath(current);
  if (!real.startsWith(`${rootReal}${path.sep}`)) {
    throw new Error(`unsafe backup: resolved path escapes backup directory: ${relPosixPath}`);
  }
  return current;
}

export async function openRegularFileNoFollow(filePath: string, label: string): Promise<fsp.FileHandle> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, OPEN_READ_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new Error(`unsafe backup: symlink rejected at ${label}`);
    }
    throw err;
  }
  const st = await handle.stat();
  if (!st.isFile()) {
    await handle.close().catch(() => undefined);
    throw new Error(`unsafe backup: ${label} is not a regular file`);
  }
  return handle;
}

export async function readBackupManifest(backupDir: string): Promise<BackupManifest> {
  const backupRootReal = await assertSafeBackupRoot(backupDir);
  let manifestPath: string;
  try {
    manifestPath = await assertNoSymlinkComponents(backupDir, backupRootReal, BACKUP_MANIFEST_FILENAME);
  } catch (err) {
    const message = (err as Error).message;
    if (message.startsWith('unsafe backup')) throw err;
    throw new Error(`backup manifest is missing or unreadable: ${message}`);
  }
  let parsed: unknown;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await openRegularFileNoFollow(manifestPath, BACKUP_MANIFEST_FILENAME);
    parsed = JSON.parse(await handle.readFile('utf-8'));
  } catch (err) {
    const message = (err as Error).message;
    if (message.startsWith('unsafe backup')) throw err;
    throw new Error(`backup manifest is missing or unreadable: ${message}`);
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (!isBackupManifest(parsed)) {
    throw new Error('backup manifest JSON does not match kb.backup.v1');
  }
  assertManifestFilePathsAreSafe(parsed);
  return parsed;
}

export async function validateBackupDirectory(backupDir: string): Promise<BackupManifest> {
  const backupRootReal = await assertSafeBackupRoot(backupDir);
  const manifest = await readBackupManifest(backupDir);
  const seen = new Set<string>();
  for (const file of manifest.files) {
    if (seen.has(file.path)) throw new Error(`backup manifest contains duplicate file path ${file.path}`);
    seen.add(file.path);
    const filePath = await assertNoSymlinkComponents(backupDir, backupRootReal, file.path);
    let handle: fsp.FileHandle;
    try {
      handle = await openRegularFileNoFollow(filePath, file.path);
    } catch (err) {
      const message = (err as Error).message;
      if (message.startsWith('unsafe backup')) throw err;
      throw new Error(`partial backup: listed file is missing: ${file.path} (${message})`);
    }
    try {
      const st = await handle.stat();
      if (st.size !== file.bytes) {
        throw new Error(`checksum validation failed for ${file.path}: size ${st.size} does not match manifest ${file.bytes}`);
      }
      const actual = await calculateHandleSHA256(handle);
      if (actual !== file.sha256) {
        throw new Error(`checksum validation failed for ${file.path}: SHA-256 ${actual} does not match manifest ${file.sha256}`);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  await assertRequiredBackupFiles(manifest, backupDir);
  return manifest;
}

export function modelRootArtifacts(): readonly string[] {
  return MODEL_ROOT_ARTIFACTS;
}

export function manifestFileRel(modelId: string, name: string): string {
  return path.posix.join('models', modelId, name);
}

export function manifestVersionRel(modelId: string, version: string): string {
  return path.posix.join('models', modelId, version);
}

export async function resolveRealpathWithMissingSuffix(targetPath: string): Promise<string> {
  let current = path.resolve(targetPath);
  const suffix: string[] = [];
  let symlinkHops = 0;
  for (;;) {
    try {
      const resolved = await fsp.realpath(current);
      return suffix.length === 0 ? resolved : path.join(resolved, ...suffix.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      // Follow dangling symlinks before walking to the parent so an alias
      // targeting a not-yet-created directory under $FAISS_INDEX_PATH resolves.
      try {
        const st = await fsp.lstat(current);
        if (st.isSymbolicLink() && symlinkHops < 40) {
          const linkTarget = await fsp.readlink(current);
          current = path.resolve(path.dirname(current), linkTarget);
          symlinkHops += 1;
          continue;
        }
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') {
          throw lstatErr;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw err;
      }
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

async function assertSafeNewOutputDir(outputDir: string, faissIndexPath: string): Promise<void> {
  const faissRoot = path.resolve(faissIndexPath);
  if (pathsOverlap(outputDir, faissRoot)) {
    throw new Error(`unsafe backup destination: --output must be outside $FAISS_INDEX_PATH (${faissRoot})`);
  }
  const outputReal = await resolveRealpathWithMissingSuffix(outputDir);
  const faissReal = await resolveRealpathWithMissingSuffix(faissRoot);
  if (pathsOverlap(outputReal, faissReal)) {
    throw new Error(`unsafe backup destination: --output must be outside $FAISS_INDEX_PATH (${faissReal})`);
  }
  if (await pathExistsOrSymlink(outputDir)) {
    throw new Error('unsafe backup destination: --output directory already exists; choose a new directory');
  }
}

/**
 * On-disk footprint of the files `createBackup` will copy: the active
 * index.vN tree plus any present model-root sidecars. Best-effort; missing
 * optional sidecars contribute 0.
 */
async function estimateBackupSourceBytes(modelDirPath: string, versionDir: string): Promise<number> {
  let total = await directorySizeBytes(versionDir);
  for (const name of MODEL_ROOT_ARTIFACTS) {
    try {
      const st = await fsp.stat(path.join(modelDirPath, name));
      if (st.isFile()) total += st.size;
    } catch {
      // optional / missing — not required for the estimate
    }
  }
  return total;
}

async function assertNoIncompleteModelState(modelId: string): Promise<void> {
  const { addingSentinelPath, modelDir } = await import('./model-storage-layout.js');
  if (await pathExists(addingSentinelPath(modelId))) {
    throw new Error(`model ${modelId} is incomplete (.adding sentinel exists); refusing to snapshot it`);
  }
  if (await pathExists(path.join(modelDir(modelId), PENDING_SIDECAR_COMMIT_FILENAME))) {
    throw new Error(`model ${modelId} has a pending sidecar commit; run kb verify --integrity before backing it up`);
  }
}

async function assertRequiredModelFiles(modelId: string): Promise<void> {
  const { modelDir } = await import('./model-storage-layout.js');
  const filePath = path.join(modelDir(modelId), 'model_name.txt');
  try {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) throw new Error(`${filePath} is not a file`);
  } catch (err) {
    throw new Error(`model ${modelId} is not registered: model_name.txt is missing (${(err as Error).message})`);
  }
}

export async function readActiveIndexTarget(modelDirPath: string): Promise<string> {
  const symlinkPath = path.join(modelDirPath, 'index');
  let st;
  try {
    st = await fsp.lstat(symlinkPath);
  } catch (err) {
    throw new Error(`active index symlink is missing: ${(err as Error).message}`);
  }
  if (!st.isSymbolicLink()) {
    throw new Error(`unsafe model store: ${symlinkPath} is not a symlink`);
  }
  const target = await fsp.readlink(symlinkPath);
  if (parseIndexVersionDirName(target) === null) {
    throw new Error(`unsafe model store: active index symlink target ${JSON.stringify(target)} is not index.vN`);
  }
  return target;
}

async function assertRequiredIndexFiles(versionDir: string, indexFilename: string): Promise<void> {
  for (const name of [indexFilename, 'docstore.json', INDEX_INTEGRITY_MANIFEST_FILENAME]) {
    const filePath = path.join(versionDir, name);
    try {
      const st = await fsp.stat(filePath);
      if (!st.isFile()) throw new Error(`${filePath} is not a file`);
    } catch (err) {
      throw new Error(`active index is incomplete: ${name} is missing from ${versionDir}: ${(err as Error).message}`);
    }
  }
}

function indexFilenameForBackend(backend: 'faiss' | 'hnsw'): string {
  return backend === 'hnsw' ? HNSW_INDEX_FILENAME : FAISS_INDEX_FILENAME;
}

function indexFilenameFromManifestValue(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (value.backend === 'hnsw' || value.backend === 'faiss') {
    return indexFilenameForBackend(value.backend);
  }
  if (value.index_type === 'hnsw' || value.index_type === 'flat' || value.index_type === 'sq8') {
    return indexFilenameForBackend(backendForIndexType(value.index_type));
  }
  return null;
}

async function resolveVersionIndexFilename(
  versionDir: string,
  fallbackIndexType: SearchIndexType,
): Promise<string> {
  const integrityPath = path.join(versionDir, INDEX_INTEGRITY_MANIFEST_FILENAME);
  try {
    const handle = await openRegularFileNoFollow(integrityPath, INDEX_INTEGRITY_MANIFEST_FILENAME);
    try {
      const parsed: unknown = JSON.parse(await handle.readFile('utf-8'));
      const resolved = indexFilenameFromManifestValue(parsed);
      if (resolved !== null) return resolved;
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    // Missing, unreadable, or malformed integrity.json falls back to index-type.txt.
  }
  return indexFilenameForBackend(backendForIndexType(fallbackIndexType));
}

async function copyPath(source: string, destination: string): Promise<void> {
  const st = await fsp.lstat(source);
  if (st.isSymbolicLink()) {
    throw new Error(`unsafe model store: refusing to snapshot symlink ${source}`);
  }
  if (st.isDirectory()) {
    await fsp.mkdir(destination, { recursive: true });
    const entries = await fsp.readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      const childSource = path.join(source, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`unsafe model store: refusing to snapshot symlink ${childSource}`);
      }
      await copyPath(childSource, path.join(destination, entry.name));
    }
    return;
  }
  if (!st.isFile()) {
    throw new Error(`unsafe model store: refusing to snapshot non-regular file ${source}`);
  }
  await copyRegularFileNoFollow(source, destination);
}

async function copyRegularFileNoFollow(source: string, destination: string): Promise<void> {
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  let srcHandle: fsp.FileHandle;
  try {
    srcHandle = await fsp.open(source, OPEN_READ_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new Error(`unsafe model store: refusing to snapshot symlink ${source}`);
    }
    throw err;
  }
  try {
    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile()) {
      throw new Error(`unsafe model store: refusing to snapshot non-regular file ${source}`);
    }
    const dstHandle = await fsp.open(
      destination,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      srcStat.mode & 0o777,
    );
    try {
      await copyFileHandle(srcHandle, dstHandle);
    } finally {
      await dstHandle.close().catch(() => undefined);
    }
  } finally {
    await srcHandle.close().catch(() => undefined);
  }
}

async function checksumFiles(root: string): Promise<BackupManifestFile[]> {
  const files: BackupManifestFile[] = [];
  async function visit(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(child);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(root, child).split(path.sep).join('/');
      if (rel === BACKUP_MANIFEST_FILENAME) continue;
      const st = await fsp.stat(child);
      files.push({
        path: rel,
        sha256: await calculateSHA256(child),
        bytes: st.size,
      });
    }
  }
  await visit(root);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function assertRequiredBackupFiles(manifest: BackupManifest, backupDir: string): Promise<void> {
  const paths = new Set(manifest.files.map((file) => file.path));
  const versionRel = manifestVersionRel(manifest.model_id, manifest.active_version);
  const integrityRel = path.posix.join(versionRel, INDEX_INTEGRITY_MANIFEST_FILENAME);
  const indexTypeRel = manifestFileRel(manifest.model_id, 'index-type.txt');
  let indexFilename: string | null = null;
  if (paths.has(integrityRel)) {
    try {
      const handle = await openRegularFileNoFollow(
        path.join(backupDir, ...integrityRel.split('/')),
        integrityRel,
      );
      try {
        indexFilename = indexFilenameFromManifestValue(JSON.parse(await handle.readFile('utf-8')));
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      // Fall through to index-type.txt / faiss.index default.
    }
  }
  if (indexFilename === null && paths.has(indexTypeRel)) {
    try {
      const handle = await openRegularFileNoFollow(
        path.join(backupDir, ...indexTypeRel.split('/')),
        indexTypeRel,
      );
      try {
        indexFilename = indexFilenameForBackend(
          backendForIndexType(resolveIndexType(await handle.readFile('utf-8'))),
        );
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      // Fall through to faiss.index default.
    }
  }
  const requiredIndexFilename = indexFilename ?? FAISS_INDEX_FILENAME;
  for (const rel of [
    manifestFileRel(manifest.model_id, 'model_name.txt'),
    path.posix.join(versionRel, requiredIndexFilename),
    path.posix.join(versionRel, 'docstore.json'),
    integrityRel,
  ]) {
    if (!paths.has(rel)) throw new Error(`partial backup: required file is missing from manifest: ${rel}`);
  }
}

function assertManifestFilePathsAreSafe(manifest: BackupManifest): void {
  for (const file of manifest.files) {
    if (path.isAbsolute(file.path)) throw new Error(`unsafe backup manifest path: ${file.path}`);
    const parts = file.path.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error(`unsafe backup manifest path: ${file.path}`);
    }
  }
}

function isBackupManifest(value: unknown): value is BackupManifest {
  if (!isRecord(value)) return false;
  return (
    value.schema_version === BACKUP_MANIFEST_SCHEMA_VERSION &&
    typeof value.created_at === 'string' &&
    typeof value.source_faiss_root === 'string' &&
    typeof value.model_id === 'string' &&
    typeof value.active_version === 'string' &&
    parseIndexVersionDirName(value.active_version) !== null &&
    Array.isArray(value.files) &&
    value.files.every(isBackupManifestFile)
  );
}

function isBackupManifestFile(value: unknown): value is BackupManifestFile {
  if (!isRecord(value)) return false;
  return (
    typeof value.path === 'string' &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256) &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pathsOverlap(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return left === right || left.startsWith(`${right}${path.sep}`) || right.startsWith(`${left}${path.sep}`);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsp.stat(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

async function pathExistsOrSymlink(target: string): Promise<boolean> {
  try {
    await fsp.lstat(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

export async function copyFileHandle(
  srcHandle: fsp.FileHandle,
  dstHandle: fsp.FileHandle,
): Promise<void> {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let position = 0;
  while (true) {
    const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    let written = 0;
    while (written < bytesRead) {
      const { bytesWritten } = await dstHandle.write(
        buffer,
        written,
        bytesRead - written,
        position + written,
      );
      if (bytesWritten === 0) {
        throw new Error('short write while copying file handle');
      }
      written += bytesWritten;
    }
    position += bytesRead;
  }
}

async function calculateHandleSHA256(handle: fsp.FileHandle): Promise<string> {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

async function calculateSHA256(filePath: string): Promise<string> {
  const fileBuffer = await fsp.readFile(filePath);
  return crypto.createHash('sha256').update(fileBuffer).digest('hex');
}

function parseIndexVersionDirName(name: unknown): number | null {
  if (typeof name !== 'string') return null;
  const match = /^index\.v(\d+)$/.exec(name);
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : null;
}
