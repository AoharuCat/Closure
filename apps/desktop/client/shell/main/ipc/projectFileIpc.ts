import { dialog, shell } from 'electron';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  renameSync,
} from 'node:fs';
import { open as openAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { isSensitiveImportSource as isLinuxSensitiveImportSource } from '../security/linuxSensitiveImportPaths';
import {
  countManuscriptWords,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
  normalizeUnicodePath,
  shouldExcludeChapterFromTrack,
  type ReadFileChunkInput,
  type ReadFileChunkResult,
  type SaveBase64ImageInput,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  PROJECT_NAME_MAX_LENGTH,
  assertSafeDiskName,
  findDiskNameViolation,
  sanitizeDiskName,
} from '@closure/shared-contracts/fs/naming';
import { expandLinuxCaseInsensitiveFilters } from './linuxDialogFilters';
import {
  DANGEROUS_EXECUTABLE_EXTENSIONS,
  allowPath,
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
  getProjectsRoot,
  isDangerousExecutableExtension,
  isInternalProjectMetadataPath,
  isProtectedRootPath,
  isStrictlyInside,
  issueTransientFileGrant,
  resolveCreateParent,
} from './pathGuard';
import { createDomainActionRegistrar } from '../security/domainAction';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import { decodeFileToUtf8 } from '../fs/decodeText';
import {
  DEFAULT_PROJECT_GITIGNORE,
  ensureExistingWorkspaceGitIgnores,
  findProjectRootFor,
  snapshotToLocalHistory,
  snapshotTreeToLocalHistory,
} from '../fs/localHistory';
import { registerSelfWrite } from '../fs/projectWatcher';
import {
  ChapterTrackWriteDeniedError,
  assertChapterWritableOnTrack,
  emitChapterDiskWrittenEffects,
} from '../fs/chapterCommitKernel';
import { notifyUI } from './toolNotify';
import {
  ALLOWED_IMAGE_DIRS,
  buildProjectPath,
  createImageFileName,
  isBinaryReadable,
  mimeTypeFromExt,
  readDirectoryRecursive,
} from './projectIpcHelpers';
import { searchProjectFiles } from './toolHandlers/fileHandlers';
import {
  assertNotManagedProjectDocument,
  isManagedProjectDocumentPath,
} from './managedProjectDocument';
import { initRepo } from './gitIpc';
import { getLogger } from '../logger';
import { observeOperation, observeStorageFailure } from '../observability/events';
import { chapterIdOfChapterFilePath } from '../db/mentionLedgerDegrade';
import { isDbOpen } from '../db';
import { listProjects, normalizeProjectRegistryPath } from '../db/projectRepository';
import { parseSettingMd, resolveSettingMdRatingScope } from '../db/settingMd';
import {
  assertSenderBoundToProject,
  grantSenderProjectBootstrapDir,
  hasSenderProjectBootstrapGrant,
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
  resolveSenderActiveProjectScope,
} from './showcaseExecutionPolicy';
import { withProjectLock } from '../fs/projectWriteLock';
import { isUnixSensitiveSystemDirPath } from '../platform/macosPath';

function assertSenderBoundToPath(
  event: unknown,
  targetPath: string,
  channel: string,
  knownRoot?: string | null,
): string | null {
  const projectRoot = knownRoot ?? findProjectRootFor(targetPath);
  if (projectRoot) {
    assertSenderBoundToProject(event as Parameters<typeof assertSenderBoundToProject>[0], {
      projectDir: projectRoot,
      channel,
    });
    return projectRoot;
  }
  const active = resolveSenderActiveProjectScope(
    event as Parameters<typeof resolveSenderActiveProjectScope>[0],
  );
  if (active) {
    try {
      assertWithinProject(active.watchedDir, targetPath);
    } catch {
      assertSenderBoundToProject(event as Parameters<typeof assertSenderBoundToProject>[0], {
        projectDir: targetPath,
        channel,
      });
    }
  }
  return active?.watchedDir ?? null;
}

function resolveDerivedSourceRatingScope(
  projectRoot: string,
  fullPath: string,
  relPosix: string,
  chapterId?: string,
  content?: string,
): 'general' | 'adult_only' {
  if (chapterId !== undefined) {
    const meta = readProjectChapterTrackMetadata(projectRoot, chapterId);
    return Boolean(meta && shouldExcludeChapterFromTrack(meta, 'all_ages')) ||
      resolveProjectEffectiveRatingTrack(projectRoot, { targetChapterId: chapterId })
        .ratingScope === 'adult_only'
      ? 'adult_only'
      : 'general';
  }
  const parsed = parseSettingMd(
    typeof content === 'string'
      ? content
      : existsSync(fullPath)
        ? readFileSync(fullPath, 'utf-8')
        : '',
  );
  return resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, relPosix) === 'adult_only' ||
    resolveProjectEffectiveRatingTrack(projectRoot).ratingScope === 'adult_only'
    ? 'adult_only'
    : 'general';
}

export async function publishDerivedSourceFileBestEffort(
  projectRoot: string,
  fullPath: string,
  content?: string,
  options?: { priority?: 'draft' | 'finalized' },
): Promise<void> {
  if (!projectRoot || isShowcaseSandboxTarget(projectRoot)) return;
  const relPosix = path
    .relative(path.resolve(projectRoot), path.resolve(fullPath))
    .split(path.sep)
    .join('/');
  const isChapter = /^chapters\/.+\.md$/i.test(relPosix);
  if (!isChapter && !/^settings\/.+\.md$/i.test(relPosix)) return;
  try {
    const chapterId = isChapter ? chapterIdOfChapterFilePath(fullPath, projectRoot) : undefined;
    const ratingScope = resolveDerivedSourceRatingScope(
      projectRoot,
      fullPath,
      relPosix,
      chapterId,
      content,
    );
    const { getDerivedIndexBus } = await import('../db/derivedIndexBus');
    getDerivedIndexBus().publish({
      projectDir: projectRoot,
      scope: isChapter ? 'chapters' : 'settings',
      ...(chapterId ? { chapterIds: [chapterId] } : {}),
      fileRelPaths: [relPosix],
      fileRatingScopes: { [relPosix]: ratingScope },
      ratingScope,
      ...(options?.priority ? { priority: options.priority } : {}),
      revision: Date.now(),
    });
  } catch {
    /* noop */
  }
}

export async function publishDerivedPathMutationBestEffort(
  projectRoot: string,
  targetPaths: readonly string[],
): Promise<void> {
  if (!projectRoot || isShowcaseSandboxTarget(projectRoot)) return;
  const resolvedRoot = path.resolve(projectRoot);
  const chFiles: string[] = [],
    chIds: string[] = [],
    stFiles: string[] = [];
  const chScopes: Record<string, 'general' | 'adult_only'> = {},
    stScopes: Record<string, 'general' | 'adult_only'> = {};
  let hitCh = false,
    hitSt = false;
  for (const p of targetPaths) {
    const rel = path
      .relative(resolvedRoot, path.resolve(p))
      .split(path.sep)
      .join('/')
      .replace(/\/+$/, '');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    if (/^chapters(?:\/|$)/i.test(rel)) {
      hitCh = true;
      if (/^chapters\/.+\.md$/i.test(rel)) {
        chFiles.push(rel);
        const cid = chapterIdOfChapterFilePath(p, projectRoot);
        if (cid) chIds.push(cid);
        if (existsSync(p))
          chScopes[rel] = resolveDerivedSourceRatingScope(projectRoot, p, rel, cid);
      }
    } else if (/^settings(?:\/|$)/i.test(rel)) {
      hitSt = true;
      if (/^settings\/.+\.md$/i.test(rel)) {
        stFiles.push(rel);
        if (existsSync(p)) stScopes[rel] = resolveDerivedSourceRatingScope(projectRoot, p, rel);
      }
    }
  }
  if (!hitCh && !hitSt) return;
  try {
    const { getDerivedIndexBus } = await import('../db/derivedIndexBus');
    const bus = getDerivedIndexBus();
    const projectAdult =
      resolveProjectEffectiveRatingTrack(projectRoot).ratingScope === 'adult_only'
        ? ('adult_only' as const)
        : undefined;
    const rev = Date.now();
    if (hitCh)
      bus.publish({
        projectDir: projectRoot,
        scope: 'chapters',
        ...(chIds.length ? { chapterIds: chIds } : {}),
        ...(chFiles.length ? { fileRelPaths: chFiles } : {}),
        ...(Object.keys(chScopes).length ? { fileRatingScopes: chScopes } : {}),
        ...(projectAdult && !chFiles.length ? { ratingScope: projectAdult } : {}),
        revision: rev,
      });
    if (hitSt)
      bus.publish({
        projectDir: projectRoot,
        scope: 'settings',
        ...(stFiles.length ? { fileRelPaths: stFiles } : {}),
        ...(Object.keys(stScopes).length ? { fileRatingScopes: stScopes } : {}),
        ...(projectAdult && !stFiles.length ? { ratingScope: projectAdult } : {}),
        revision: rev,
      });
  } catch {
    /* Best-effort derived bus publication; never blocks file tree mutations. */
  }
}

const wordCountCache = new Map<string, { mtimeMs: number; size: number; count: number }>();

function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  let i = 1;
  while (existsSync(candidate)) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    i++;
  }
  return candidate;
}

/** Names that should never be imported into a project via drag-drop. */
function shouldSkipImport(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules' || isMacosSystemJunkName(name);
}

/** Max single-file import size (50 MiB) — blocks bulk secret exfil via import-then-read. */
const MAX_IMPORT_FILE_BYTES = 50 * 1024 * 1024;
/** Max files per import batch. */
const MAX_IMPORT_BATCH = 100;
/** Bounded recursive directory import limits (M-P1-03). */
const MAX_IMPORT_DIR_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_IMPORT_DIR_FILES = 500;
const MAX_IMPORT_DIR_DEPTH = 16;
const DEFAULT_READ_CHUNK_BYTES = 256 * 1024;
const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;

function trimTrailingIncompleteUtf8(buf: Buffer, bytesRead: number): number {
  let lead = bytesRead - 1;
  let cont = 0;
  while (lead >= 0 && cont < 3 && (buf[lead]! & 0xc0) === 0x80) {
    lead -= 1;
    cont += 1;
  }
  if (lead < 0) return bytesRead;
  const b = buf[lead]!;
  const expected =
    (b & 0x80) === 0
      ? 1
      : (b & 0xe0) === 0xc0
        ? 2
        : (b & 0xf0) === 0xe0
          ? 3
          : (b & 0xf8) === 0xf0
            ? 4
            : 1;
  return bytesRead - lead < expected && lead > 0 ? lead : bytesRead;
}

export {
  DANGEROUS_EXECUTABLE_EXTENSIONS,
  isDangerousExecutableExtension,
  assertNotDangerousExecutableFile,
};

const WIN_RENAME_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_RENAME_RETRY_DELAYS_MS = [15, 45, 120, 250] as const;
const sleepSync = (ms: number): void => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* spin */
    }
  }
};
export function renameSyncWithRetry(
  from: string,
  to: string,
  renameFn: typeof renameSync = renameSync,
  sleepFn: (ms: number) => void = sleepSync,
): void {
  for (let i = 0; ; i++) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      if (
        i >= WIN_RENAME_RETRY_DELAYS_MS.length ||
        !WIN_RENAME_TRANSIENT_CODES.has((err as NodeJS.ErrnoException)?.code ?? '')
      )
        throw err;
      sleepFn(WIN_RENAME_RETRY_DELAYS_MS[i]!);
    }
  }
}

function ensureDefaultProjectGitignore(projectDir: string): void {
  const gitignorePath = path.join(projectDir, '.gitignore');
  assertWithinProject(projectDir, gitignorePath);
  if (!existsSync(gitignorePath)) {
    atomicWriteFileSync(gitignorePath, DEFAULT_PROJECT_GITIGNORE, 'utf-8');
  }
  ensureExistingWorkspaceGitIgnores(projectDir);
}

/**
 * Reject source paths that are clearly not user drag-drop targets: empty,
 * relative, UNC without drive, or known sensitive locations (ssh keys, orison
 * key store, system dirs). Destination is still project-scoped; this only
 * reduces the "arbitrary local file read via import" blast radius if the
 * renderer is compromised.
 */
function isImportableSourcePath(src: string): boolean {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  // Must be absolute (Windows drive or POSIX root). Reject relative / traversal.
  if (!path.isAbsolute(trimmed)) return false;
  // Reject Windows device paths / alternate data stream tricks.
  if (trimmed.includes('\0')) return false;
  const resolved = path.resolve(trimmed);
  if (isSensitiveImportSource(resolved)) return false;
  // Resolve symlinks BEFORE checking sensitive paths so a symlink pointing to ~/.closure or ~/.ssh cannot bypass.
  try {
    const real = realpathSync.native(resolved);
    if (isSensitiveImportSource(real)) return false;
  } catch {
    // Non-existent path will be filtered by existsSync; ignore here
  }
  return true;
}

export function isSensitiveImportSource(resolved: string): boolean {
  const nfc = normalizeUnicodePath(resolved);
  if (isLinuxSensitiveImportSource(nfc)) return true;
  if (process.platform !== 'win32') {
    const lower = nfc.replace(/\\/g, '/').toLowerCase();
    if (isUnixSensitiveSystemDirPath(lower)) return true;
  }
  return false;
}

/** Allowed cover image extensions — aligned with `orisonFileProtocol.ts` image allowlist (excludes svg/yaml/md). */
export const ALLOWED_COVER_IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.ico',
]);

function normalizeComparePath(rawPath: string): string {
  const resolved = path.resolve(rawPath.trim());
  const folded = foldPathForDenyOrKey(resolved);
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

function collectPathVariants(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const out = [resolved];
  try {
    const real = realpathSync.native(resolved);
    if (normalizeComparePath(real) !== normalizeComparePath(resolved)) out.push(real);
  } catch {
    try {
      const parentReal = realpathSync.native(path.dirname(resolved));
      const joined = path.join(parentReal, path.basename(resolved));
      if (normalizeComparePath(joined) !== normalizeComparePath(resolved)) out.push(joined);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function isSameOrDescendantPath(candidateNorm: string, dirNorm: string): boolean {
  return candidateNorm === dirNorm || candidateNorm.startsWith(`${dirNorm}/`);
}

function hasOtherProjectMarkersOnDisk(dir: string, projectsRoot: string): boolean {
  if (existsSync(path.join(dir, 'project.yaml')) || existsSync(path.join(dir, 'project.json')))
    return true;
  if (
    existsSync(path.join(dir, '.closure', 'project.sqlite')) ||
    existsSync(path.join(dir, '.orison', 'project.sqlite'))
  )
    return true;
  try {
    if (
      isStrictlyInside(projectsRoot, dir) &&
      (existsSync(path.join(dir, '.closure')) || existsSync(path.join(dir, '.orison')))
    ) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * Detects whether `targetPath` (lexical or realpath) belongs to another project (registered
 * sibling via `listProjects()`, sibling project directory on disk with `project.yaml`/`.closure`,
 * `PROJECTS_ROOT` itself, or the `00000` showcase sandbox) rather than `allowedProjectDir`.
 */
export function isInsideOtherProject(targetPath: string, allowedProjectDir: string): boolean {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const rawVariants = collectPathVariants(targetPath);
  const targetNorms = rawVariants.map(normalizeComparePath);
  const allowedNorms = new Set(collectPathVariants(allowedProjectDir).map(normalizeComparePath));

  if (!isShowcaseSandboxTarget(allowedProjectDir)) {
    for (const variant of rawVariants) {
      if (isShowcaseSandboxTarget(variant)) return true;
    }
  }

  const projectsRoot = getProjectsRoot();
  const projectsRootNorms = collectPathVariants(projectsRoot).map(normalizeComparePath);
  for (const t of targetNorms) {
    if (projectsRootNorms.includes(t)) return true;
  }

  if (typeof isDbOpen === 'function' && isDbOpen()) {
    try {
      for (const proj of listProjects()) {
        if (!proj.path) continue;
        const projNorms = collectPathVariants(proj.path).map(normalizeComparePath);
        if (projNorms.some((p) => allowedNorms.has(p))) continue;
        for (const t of targetNorms) {
          if (projNorms.some((p) => isSameOrDescendantPath(t, p))) return true;
        }
      }
    } catch {
      /* fall through to filesystem marker checks */
    }
  }

  for (const variant of rawVariants) {
    let dir = variant;
    for (let hops = 0; hops < 40; hops++) {
      const dirNorm = normalizeComparePath(dir);
      if (allowedNorms.has(dirNorm)) break;
      if (hasOtherProjectMarkersOnDisk(dir, projectsRoot)) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

/**
 * Bounded recursive directory copy for drag-drop imports (M-P1-03):
 * skips symlinks, dotfiles, node_modules, and sensitive targets, and enforces
 * strict total-bytes (100 MiB), total-files (500), and max-depth (16) caps.
 */
function copyDirectoryBounded(
  srcDir: string,
  destDir: string,
  budget: { remainingBytes: number; remainingFiles: number } = {
    remainingBytes: MAX_IMPORT_DIR_TOTAL_BYTES,
    remainingFiles: MAX_IMPORT_DIR_FILES,
  },
  depth = 0,
  allowedProjectDir?: string,
): void {
  if (depth > MAX_IMPORT_DIR_DEPTH || budget.remainingFiles <= 0 || budget.remainingBytes <= 0) {
    return;
  }
  if (!existsSync(destDir)) {
    mkdirSync(destDir, { recursive: true });
  }
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (budget.remainingFiles <= 0 || budget.remainingBytes <= 0) break;
    if (shouldSkipImport(entry.name)) continue;
    if (entry.isSymbolicLink()) continue; // Never follow symlinks during import
    const srcEntry = path.join(srcDir, entry.name);
    let realEntry: string;
    try {
      realEntry = realpathSync.native(srcEntry);
    } catch {
      continue;
    }
    if (
      isSensitiveImportSource(srcEntry) ||
      isSensitiveImportSource(realEntry) ||
      isInternalProjectMetadataPath(srcEntry) ||
      isInternalProjectMetadataPath(realEntry) ||
      (allowedProjectDir &&
        (isInsideOtherProject(srcEntry, allowedProjectDir) ||
          isInsideOtherProject(realEntry, allowedProjectDir)))
    )
      continue;
    const destEntry = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (isDangerousExecutableExtension(entry.name)) continue;
      copyDirectoryBounded(srcEntry, destEntry, budget, depth + 1, allowedProjectDir);
    } else if (entry.isFile()) {
      const st = lstatSync(srcEntry);
      if (st.isSymbolicLink()) continue;
      if (isDangerousExecutableExtension(entry.name) || isDangerousExecutableExtension(destEntry))
        continue;
      assertNotDangerousExecutableFile(destEntry);
      if (st.size > MAX_IMPORT_FILE_BYTES || st.size > budget.remainingBytes) continue;
      copyFileSync(srcEntry, destEntry);
      budget.remainingFiles -= 1;
      budget.remainingBytes -= st.size;
    }
  }
}

export interface PickedImportFile {
  grantId: string;
  filePath: string;
  name: string;
}

export interface PickImportFilesOptions {
  allowedExtensions?: string[];
  multiSelections?: boolean;
}

export interface ImportFileBufferEntry {
  name: string;
  bytes: Uint8Array | ArrayBuffer;
  declaredSize?: number;
}

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const GIF87A_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89A_MAGIC = Buffer.from('GIF89a', 'ascii');
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');

/**
 * Reject native executable binary headers (ELF, Mach-O, Windows PE) even when
 * disguised under a non-executable extension during drag-and-drop buffer import.
 */
export function isBinaryExecutableMagic(buf: Buffer): boolean {
  if (buf.length >= 4) {
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    const u32 = buf.readUInt32BE(0);
    if (
      u32 === 0xfeedface ||
      u32 === 0xcefaedfe ||
      u32 === 0xfeedfacf ||
      u32 === 0xcffaedfe ||
      u32 === 0xcafebabe ||
      u32 === 0xbebafeca
    )
      return true;
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    if (buf.length >= 64) {
      const pe = buf.readUInt32LE(0x3c);
      if (
        pe >= 0 &&
        pe + 4 <= buf.length &&
        buf[pe] === 0x50 &&
        buf[pe + 1] === 0x45 &&
        buf[pe + 2] === 0 &&
        buf[pe + 3] === 0
      )
        return true;
    }
    for (let i = 2, n = Math.min(buf.length, 64); i < n; i++) if (buf[i] === 0) return true;
  }
  return false;
}

export function hasValidBufferMagicForExtension(ext: string, buf: Buffer): boolean {
  if (isBinaryExecutableMagic(buf)) return false;
  const lowerExt = ext.toLowerCase();
  if (lowerExt === '.pdf') return buf.subarray(0, Math.min(buf.length, 1024)).includes(PDF_MAGIC);
  if (lowerExt === '.docx' || lowerExt === '.xlsx' || lowerExt === '.zip') {
    return (
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06))
    );
  }
  if (lowerExt === '.png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (lowerExt === '.jpg' || lowerExt === '.jpeg')
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (lowerExt === '.gif') {
    if (buf.length < 6) return false;
    const head = buf.subarray(0, 6);
    return head.equals(GIF87A_MAGIC) || head.equals(GIF89A_MAGIC);
  }
  if (lowerExt === '.webp')
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).equals(RIFF_MAGIC) &&
      buf.subarray(8, 12).equals(WEBP_MAGIC)
    );
  return true;
}

function toImportBuffer(raw: unknown): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  return null;
}

function parseSafeBufferRelativeSegments(rawName: unknown, allowNested: boolean): string[] | null {
  if (typeof rawName !== 'string') return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.length === 0 || segments.length > MAX_IMPORT_DIR_DEPTH + 1) return null;
  if (!allowNested && segments.length !== 1) return null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg || seg === '.' || seg === '..' || shouldSkipImport(seg)) return null;
    if (findDiskNameViolation(seg)) return null;
    if (i < segments.length - 1 && isDangerousExecutableExtension(seg)) return null;
  }
  return segments;
}

async function convertDocxBufferToMarkdown(buffer: Buffer): Promise<string> {
  const mammothMod = await import('mammoth');
  const mammoth = (mammothMod as { default?: unknown }).default ?? mammothMod;
  const { value: html } = await (
    mammoth as {
      convertToHtml: (i: { buffer: Buffer }) => Promise<{ value: string }>;
    }
  ).convertToHtml({ buffer });

  const TurndownService = (await import('turndown')).default;
  const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  return turndown.turndown(html);
}

export interface ProjectFileIpcDeps {
  trashItem?: (fullPath: string) => Promise<void>;
  showOpenDialog?: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>;
}

export function registerProjectFileIpc(deps?: ProjectFileIpcDeps): void {
  const registrar = createDomainActionRegistrar({ frame: 'main' });
  const pathArgTarget = (p: string) => ({ projectDir: p, projectPath: p });
  /* ── Project-scoped file operations (all paths validated) ── */
  registrar.action<[string, string], string>({
    channel: 'project:create-directory',
    auth: 'frame-only',
    sandboxWrite: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, dir, name) => {
      const parent = resolveCreateParent(dir, (p) => hasSenderProjectBootstrapGrant(event, p));
      if (!parent.ok) throw new Error(parent.reason);
      assertWritableSafePath(parent.dir);
      if (typeof name !== 'string' || name.trim() === '') throw new Error('项目名称为空');
      if (name.trim() === '..') throw new Error('项目名称不能是相对路径段（..）');
      assertSafeDiskName(name, { maxLength: PROJECT_NAME_MAX_LENGTH });
      const projectDir = path.join(parent.dir, name);
      assertStrictlyInside(parent.dir, projectDir);
      assertNotInternalProjectMetadataPath(projectDir);
      assertWritableSafePath(projectDir);
      const existedBefore = existsSync(projectDir);
      if (!existedBefore) mkdirSync(projectDir, { recursive: true });
      let repoInitialized = false;
      try {
        repoInitialized = Boolean((await initRepo(projectDir))?.initialized);
      } catch (err) {
        getLogger().warn(
          { projectDir, err },
          'project:create-directory git init failed — continuing without version management',
        );
      }
      if (!existedBefore || repoInitialized) {
        try {
          ensureDefaultProjectGitignore(projectDir);
        } catch (err) {
          getLogger().warn(
            { projectDir, err },
            'project:create-directory default .gitignore write skipped',
          );
        }
      }
      const createdDir = normalizeProjectRegistryPath(allowPath(projectDir));
      grantSenderProjectBootstrapDir(event, createdDir);
      return createdDir;
    },
  });

  function assertCoverImageCandidate(candidate: string, projectDir: string): void {
    assertNotInternalProjectMetadataPath(candidate);
    assertNotInternalProjectMetadataPath(candidate, projectDir);
    assertNotManagedProjectDocument(candidate);
    if (isSensitiveImportSource(candidate)) {
      throw new Error(`Refused sensitive cover image source: ${path.basename(candidate)}`);
    }
    if (isInsideOtherProject(candidate, projectDir)) {
      throw new Error('Refused cross-project cover image source');
    }
  }

  function assertValidCoverImageSource(
    resolvedSrc: string,
    projectDir: string,
  ): { realSrc: string; ext: string } {
    if (typeof resolvedSrc !== 'string' || !resolvedSrc.trim() || resolvedSrc.includes('\0')) {
      throw new Error('Invalid cover image source path');
    }
    const absSrc = path.resolve(resolvedSrc);
    // Validate lexical path BEFORE touching disk so missing files in other projects/internal dirs cannot act as existence oracles.
    assertCoverImageCandidate(absSrc, projectDir);
    const lexicalExt = path.extname(absSrc).toLowerCase();
    if (!ALLOWED_COVER_IMAGE_EXTS.has(lexicalExt)) {
      throw new Error(`Unsupported cover image extension: ${lexicalExt || '(none)'}`);
    }
    const realSrc = realpathSync.native(absSrc);
    assertCoverImageCandidate(realSrc, projectDir);
    if (!lstatSync(realSrc).isFile()) {
      throw new Error('Cover image source must be a regular file');
    }
    const realExt = path.extname(realSrc).toLowerCase();
    if (!ALLOWED_COVER_IMAGE_EXTS.has(realExt)) {
      throw new Error(`Unsupported cover image extension: ${realExt || '(none)'}`);
    }
    return { realSrc, ext: realExt };
  }

  registrar.action<[string, string], string>({
    channel: 'project:copy-cover-image',
    sandboxWrite: 'write',
    projectLock: true,
    resolveProjectTarget: (_src, projectDir) => ({ projectDir, projectPath: projectDir }),
    pathScope: (_e, _src, projectDir) => ({ mode: 'write', paths: [projectDir] }),
    handler: ({ event }, src, projectDir) => {
      const senderId = (event as { sender?: { id?: number } } | undefined)?.sender?.id;
      let resolvedSrc = src;
      if (typeof src === 'string' && src.startsWith('grant_')) {
        resolvedSrc = consumeTransientFileGrant(src, { senderId, purpose: 'cover-image' });
      } else if (!consumeTransientFileGrantForPath(src, { senderId, purpose: 'cover-image' })) {
        assertSafePath(src);
      }
      const { realSrc, ext } = assertValidCoverImageSource(resolvedSrc, projectDir);
      const dest = path.join(projectDir, `cover${ext}`);
      assertWithinProject(projectDir, dest);
      assertNotDangerousExecutableFile(dest);
      const foldCover = (p: string): string => {
        let r = path.resolve(p);
        try {
          r = realpathSync.native(r);
        } catch {
          /* may not exist */
        }
        return foldPathForDenyOrKey(r);
      };
      const foldedDest = foldCover(
        path.join(realpathSync.native(path.resolve(projectDir)), `cover${ext}`),
      );
      if (foldCover(realSrc) !== foldedDest) {
        const tmpDest = path.join(projectDir, `.cover-${process.pid}-${Date.now()}.tmp`);
        try {
          copyFileSync(realSrc, tmpDest);
          renameSyncWithRetry(tmpDest, dest);
        } catch (err) {
          try {
            unlinkSync(tmpDest);
          } catch {
            /* ignore */
          }
          throw err;
        }
      } else if (path.basename(realSrc) !== `cover${ext}`) {
        try {
          renameSyncWithRetry(realSrc, dest);
        } catch {
          /* keep casing */
        }
      }
      const finalFoldedDest = foldCover(dest);
      for (const name of readdirSync(projectDir)) {
        if (
          !isMacosSystemJunkName(name) &&
          /^cover\.[^.]+$/i.test(name) &&
          foldCover(path.join(projectDir, name)) !== finalFoldedDest
        )
          try {
            unlinkSync(path.join(projectDir, name));
          } catch {
            /* best effort */
          }
      }
      return dest;
    },
  });

  registrar.action<
    [string, string, string[], string[]?],
    string[] | { imported: string[]; rejected: string[] }
  >({
    channel: 'project:import-files',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, projectDir, targetRelDir, sourcePaths, allowedExtensions) => {
      const senderId = (event as { sender?: { id?: number } } | undefined)?.sender?.id;
      const destDir =
        targetRelDir && targetRelDir !== '/'
          ? buildProjectPath(projectDir, targetRelDir)
          : projectDir;
      assertWithinProject(projectDir, destDir);
      assertNotInternalProjectMetadataPath(destDir, projectDir);
      const extWhitelist =
        Array.isArray(allowedExtensions) && allowedExtensions.length > 0
          ? new Set(
              allowedExtensions.map((ext) => {
                const n = String(ext).trim().toLowerCase();
                return n.startsWith('.') ? n : `.${n}`;
              }),
            )
          : null;
      if (!Array.isArray(sourcePaths)) return extWhitelist ? { imported: [], rejected: [] } : [];
      const imported: string[] = [];
      const rejected: string[] = [];
      observeOperation('import', 'started');
      const batch = sourcePaths.slice(0, MAX_IMPORT_BATCH);
      if (extWhitelist) {
        for (const src of sourcePaths.slice(MAX_IMPORT_BATCH)) {
          const name = path.basename(String(src));
          if (name) rejected.push(`${name} (超过单批 ${MAX_IMPORT_BATCH} 个上限)`);
        }
      }

      const chaptersDir = path.join(projectDir, 'chapters');
      const normalizedTargetRel = String(targetRelDir ?? '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      const targetsChaptersDir = normalizedTargetRel === 'chapters';
      let importedChapterCount = 0;

      for (const rawSrc of batch) {
        let src = rawSrc;
        let grantedByToken = false;
        if (typeof rawSrc === 'string' && rawSrc.startsWith('grant_')) {
          try {
            src = consumeTransientFileGrant(rawSrc, { senderId, purpose: 'import-file' });
            grantedByToken = true;
          } catch {
            continue;
          }
        }
        if (!isImportableSourcePath(src)) continue;
        if (
          isInsideOtherProject(src, projectDir) ||
          isInternalProjectMetadataPath(src) ||
          isInternalProjectMetadataPath(src, projectDir)
        )
          continue;
        if (
          !grantedByToken &&
          !consumeTransientFileGrantForPath(src, { senderId, purpose: 'import-file' })
        ) {
          try {
            assertSafePath(src);
          } catch {
            continue;
          }
        }
        if (!existsSync(src)) continue;
        try {
          if (lstatSync(src).isSymbolicLink()) {
            const real = realpathSync.native(src);
            if (
              isSensitiveImportSource(real) ||
              isInsideOtherProject(real, projectDir) ||
              isInternalProjectMetadataPath(real) ||
              isInternalProjectMetadataPath(real, projectDir)
            )
              continue;
          }
        } catch {
          continue;
        }
        const baseName = path.basename(src);
        if (shouldSkipImport(baseName)) continue;
        const ext = path.extname(baseName).toLowerCase();
        if (extWhitelist && !extWhitelist.has(ext)) {
          rejected.push(baseName);
          continue;
        }
        if (isDangerousExecutableExtension(baseName)) {
          if (extWhitelist) rejected.push(baseName);
          continue;
        }
        const routeAsChapterDocx =
          ext === '.docx' &&
          !extWhitelist &&
          (targetsChaptersDir || path.resolve(destDir) === path.resolve(projectDir));
        const routeAsChapterMd = targetsChaptersDir && (ext === '.md' || ext === '.markdown');

        if (routeAsChapterDocx || routeAsChapterMd) {
          try {
            const stats = statSync(src);
            if (stats.isDirectory() || isSensitiveImportSource(src)) continue;
            if (stats.size > MAX_IMPORT_FILE_BYTES) {
              if (extWhitelist) rejected.push(`${baseName} (超过 50MB 上限)`);
              continue;
            }
            const rawStem = path.basename(baseName, ext);
            const safeStem = sanitizeDiskName(rawStem) || 'imported-chapter';
            const markdownText = routeAsChapterDocx
              ? await (await import('./projectMetaIpc')).convertDocxToMarkdown(src)
              : decodeFileToUtf8(readFileSync(src));
            const importedChapter = await withProjectLock(projectDir, async () => {
              if (!existsSync(chaptersDir)) mkdirSync(chaptersDir, { recursive: true });
              const targetDest = uniquePath(chaptersDir, `${safeStem}.md`);
              assertWithinProject(projectDir, targetDest);
              if (isManagedProjectDocumentPath(targetDest)) return null;
              registerSelfWrite(targetDest);
              atomicWriteFileSync(targetDest, markdownText, 'utf-8');
              const { registerImportedChapterUnderLock } = await import('./projectMetaIpc');
              const reg = await registerImportedChapterUnderLock(
                projectDir,
                targetDest,
                markdownText,
                rawStem,
              );
              return { targetDest, chapterId: reg.chapterId };
            });
            if (!importedChapter) continue;
            importedChapterCount += 1;
            const rel =
              '/' + path.relative(projectDir, importedChapter.targetDest).split(path.sep).join('/');
            imported.push(rel);
            notifyUI({ type: 'file:changed', projectPath: projectDir, path: rel });
            notifyUI({
              type: 'chapter:changed',
              projectPath: projectDir,
              chapterId: importedChapter.chapterId,
            });
            await publishDerivedSourceFileBestEffort(
              projectDir,
              importedChapter.targetDest,
              markdownText,
            );
          } catch {
            /* skip individual failures */
          }
          continue;
        }

        try {
          const stats = statSync(src);
          if (isSensitiveImportSource(src)) continue;
          if (!stats.isDirectory() && stats.size > MAX_IMPORT_FILE_BYTES) {
            if (extWhitelist) rejected.push(`${baseName} (超过 50MB 上限)`);
            continue;
          }
          const writtenDest = await withProjectLock(projectDir, () => {
            if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
            const dest = uniquePath(destDir, baseName);
            assertWithinProject(projectDir, dest);
            assertNotInternalProjectMetadataPath(dest, projectDir);
            if (isManagedProjectDocumentPath(dest)) return null;
            if (stats.isDirectory()) {
              copyDirectoryBounded(src, dest, undefined, 0, projectDir);
            } else {
              assertNotDangerousExecutableFile(dest);
              copyFileSync(src, dest);
            }
            return dest;
          });
          if (!writtenDest) continue;
          const rel = '/' + path.relative(projectDir, writtenDest).split(path.sep).join('/');
          imported.push(rel);
          notifyUI({ type: 'file:changed', projectPath: projectDir, path: rel });
          await publishDerivedSourceFileBestEffort(projectDir, writtenDest);
        } catch {
          /* skip individual failures */
        }
      }
      if (importedChapterCount > 0) {
        void import('../graphRag/applicationProduction')
          .then((m) =>
            m.scheduleBestEffortSdkNwmPostWriteRefresh?.({
              projectPath: projectDir,
              reason: `import_files_chapters:${importedChapterCount}`,
            }),
          )
          .catch(() => undefined);
      }
      observeOperation(
        'import',
        imported.length
          ? rejected.length
            ? 'unknown'
            : 'succeeded'
          : rejected.length
            ? 'failed'
            : 'unknown',
      );
      return extWhitelist ? { imported, rejected } : imported;
    },
  });

  /* ── Native OS file picker issuing single-use TransientFileGrants (CR-waves-acd-1) ──
   * Never accepts a renderer-supplied path string: only files explicitly selected by the
   * user through Electron's main-process dialog receive a sender-bound grant. */
  registrar.action<[PickImportFilesOptions?], PickedImportFile[]>({
    channel: 'project:pick-import-files',
    auth: 'frame-only',
    handler: async ({ event }, rawOptions) => {
      const showDialog =
        deps?.showOpenDialog ??
        (typeof dialog?.showOpenDialog === 'function'
          ? (opts: Electron.OpenDialogOptions) => showOpenDialogForEvent(event, opts)
          : null);
      if (!showDialog) return [];

      const opts =
        rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
          ? rawOptions
          : {};
      const multiSelections = opts.multiSelections !== false;
      const safeFilterExts = Array.isArray(opts.allowedExtensions)
        ? opts.allowedExtensions
            .map((ext) => String(ext).trim().toLowerCase().replace(/^\.+/, ''))
            .filter(
              (ext) =>
                /^[a-z0-9]{1,16}$/.test(ext) && !DANGEROUS_EXECUTABLE_EXTENSIONS.has(`.${ext}`),
            )
        : [];

      const result = await showDialog({
        properties: multiSelections ? ['openFile', 'multiSelections'] : ['openFile'],
        ...(safeFilterExts.length > 0
          ? {
              filters: expandLinuxCaseInsensitiveFilters([
                { name: 'Supported Files', extensions: safeFilterExts },
              ]),
            }
          : {}),
      });
      if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return [];
      }

      const validatedRealPaths: string[] = [];
      for (const picked of result.filePaths.slice(0, MAX_IMPORT_BATCH)) {
        assertNotDangerousExecutableFile(picked);
        if (!isImportableSourcePath(picked)) {
          throw new Error(
            `Refused to grant sensitive or invalid import path: ${path.basename(picked)}`,
          );
        }
        if (!existsSync(picked)) continue;
        const real = realpathSync.native(picked);
        assertNotDangerousExecutableFile(real);
        if (
          isSensitiveImportSource(real) ||
          isInternalProjectMetadataPath(picked) ||
          isInternalProjectMetadataPath(real)
        ) {
          throw new Error(`Refused to grant sensitive import path: ${path.basename(picked)}`);
        }
        const st = statSync(real);
        if (!st.isFile()) continue;
        validatedRealPaths.push(real);
      }

      const senderId = event.sender.id;
      return validatedRealPaths.map((realPath) => {
        const grant = issueTransientFileGrant(realPath, {
          senderId,
          purpose: 'import-file',
          maxUses: 1,
        });
        return {
          grantId: grant.grantId,
          filePath: grant.filePath,
          name: path.basename(grant.filePath),
        };
      });
    },
  });

  registrar.action<
    [string, string, ImportFileBufferEntry[], string[]?],
    string[] | { imported: string[]; rejected: string[] }
  >({
    channel: 'project:import-file-buffers',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir, targetRelDir, files, allowedExtensions) => {
      const destDir =
        targetRelDir && targetRelDir !== '/'
          ? buildProjectPath(projectDir, targetRelDir)
          : projectDir;
      assertWithinProject(projectDir, destDir);
      assertNotInternalProjectMetadataPath(destDir, projectDir);
      const extWhitelist =
        Array.isArray(allowedExtensions) && allowedExtensions.length > 0
          ? new Set(
              allowedExtensions.map((ext) => {
                const n = String(ext).trim().toLowerCase();
                return n.startsWith('.') ? n : `.${n}`;
              }),
            )
          : null;
      if (!Array.isArray(files)) return extWhitelist ? { imported: [], rejected: [] } : [];

      const imported: string[] = [];
      const rejected: string[] = [];
      observeOperation('import', 'started');

      const maxEntries = extWhitelist ? MAX_IMPORT_BATCH : MAX_IMPORT_DIR_FILES;
      const batch = files.slice(0, maxEntries);
      if (extWhitelist) {
        for (const overflow of files.slice(maxEntries)) {
          const name = path.basename(String(overflow?.name ?? ''));
          if (name) rejected.push(`${name} (超过单批 ${MAX_IMPORT_BATCH} 个上限)`);
        }
      }

      const chaptersDir = path.join(projectDir, 'chapters');
      const normalizedTargetRel = String(targetRelDir ?? '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      const targetsChaptersDir = normalizedTargetRel === 'chapters';
      let importedChapterCount = 0;
      const allowNested = !extWhitelist;
      const remappedTopFolders = new Map<string, string>();
      let totalBytes = 0;

      for (const entry of batch) {
        if (!entry || typeof entry !== 'object') continue;
        const segments = parseSafeBufferRelativeSegments(entry.name, allowNested);
        if (!segments) continue;
        const baseName = segments[segments.length - 1]!;
        const ext = path.extname(baseName).toLowerCase();

        if (extWhitelist && !extWhitelist.has(ext)) {
          rejected.push(baseName);
          continue;
        }
        if (isDangerousExecutableExtension(baseName)) {
          if (extWhitelist) rejected.push(baseName);
          continue;
        }

        const buf = toImportBuffer(entry.bytes);
        const declaredSize =
          typeof entry.declaredSize === 'number' && Number.isFinite(entry.declaredSize)
            ? entry.declaredSize
            : 0;
        const effectiveSize = Math.max(buf?.byteLength ?? 0, declaredSize);
        if (effectiveSize > MAX_IMPORT_FILE_BYTES) {
          if (extWhitelist) rejected.push(`${baseName} (超过 50MB 上限)`);
          continue;
        }
        if (!buf) continue;
        if (totalBytes + buf.byteLength > MAX_IMPORT_DIR_TOTAL_BYTES) {
          if (extWhitelist)
            rejected.push(
              `${baseName} (超过 ${Math.round(MAX_IMPORT_DIR_TOTAL_BYTES / (1024 * 1024))}MB 总上限)`,
            );
          continue;
        }
        if (!hasValidBufferMagicForExtension(ext, buf)) {
          if (extWhitelist) rejected.push(baseName);
          continue;
        }

        const routeAsChapterDocx =
          segments.length === 1 &&
          ext === '.docx' &&
          !extWhitelist &&
          (targetsChaptersDir || path.resolve(destDir) === path.resolve(projectDir));
        const routeAsChapterMd =
          segments.length === 1 && targetsChaptersDir && (ext === '.md' || ext === '.markdown');

        if (routeAsChapterDocx || routeAsChapterMd) {
          try {
            const rawStem = path.basename(baseName, ext);
            const safeStem = sanitizeDiskName(rawStem) || 'imported-chapter';
            const markdownText = routeAsChapterDocx
              ? await convertDocxBufferToMarkdown(buf)
              : decodeFileToUtf8(buf);
            const importedChapter = await withProjectLock(projectDir, async () => {
              if (!existsSync(chaptersDir)) mkdirSync(chaptersDir, { recursive: true });
              const targetDest = uniquePath(chaptersDir, `${safeStem}.md`);
              assertWithinProject(projectDir, targetDest);
              if (isManagedProjectDocumentPath(targetDest)) return null;
              registerSelfWrite(targetDest);
              atomicWriteFileSync(targetDest, markdownText, 'utf-8');
              const { registerImportedChapterUnderLock } = await import('./projectMetaIpc');
              const reg = await registerImportedChapterUnderLock(
                projectDir,
                targetDest,
                markdownText,
                rawStem,
              );
              return { targetDest, chapterId: reg.chapterId };
            });
            if (!importedChapter) continue;
            importedChapterCount += 1;
            totalBytes += buf.byteLength;
            const rel =
              '/' + path.relative(projectDir, importedChapter.targetDest).split(path.sep).join('/');
            imported.push(rel);
            notifyUI({ type: 'file:changed', projectPath: projectDir, path: rel });
            notifyUI({
              type: 'chapter:changed',
              projectPath: projectDir,
              chapterId: importedChapter.chapterId,
            });
            await publishDerivedSourceFileBestEffort(
              projectDir,
              importedChapter.targetDest,
              markdownText,
            );
          } catch {
            /* skip individual failures */
          }
          continue;
        }

        try {
          const writtenDest = await withProjectLock(projectDir, () => {
            if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
            let dest: string;
            if (segments.length > 1) {
              const topFolder = segments[0]!;
              let mappedTopDir = remappedTopFolders.get(topFolder);
              if (!mappedTopDir) {
                mappedTopDir = uniquePath(destDir, topFolder);
                remappedTopFolders.set(topFolder, mappedTopDir);
              }
              const nestedDir = path.join(mappedTopDir, ...segments.slice(1, -1));
              assertWithinProject(projectDir, nestedDir);
              dest = uniquePath(nestedDir, baseName);
            } else {
              dest = uniquePath(destDir, baseName);
            }
            assertWithinProject(projectDir, dest);
            assertNotInternalProjectMetadataPath(dest, projectDir);
            if (isManagedProjectDocumentPath(dest)) return null;
            assertNotDangerousExecutableFile(dest);
            const parentDir = path.dirname(dest);
            if (!existsSync(parentDir)) mkdirSync(parentDir, { recursive: true });
            registerSelfWrite(dest);
            atomicWriteFileSync(dest, buf);
            return dest;
          });
          if (!writtenDest) continue;
          totalBytes += buf.byteLength;
          const rel = '/' + path.relative(projectDir, writtenDest).split(path.sep).join('/');
          imported.push(rel);
          notifyUI({ type: 'file:changed', projectPath: projectDir, path: rel });
          await publishDerivedSourceFileBestEffort(projectDir, writtenDest);
        } catch {
          /* skip individual failures */
        }
      }

      if (importedChapterCount > 0) {
        void import('../graphRag/applicationProduction')
          .then((m) =>
            m.scheduleBestEffortSdkNwmPostWriteRefresh?.({
              projectPath: projectDir,
              reason: `import_file_buffers_chapters:${importedChapterCount}`,
            }),
          )
          .catch(() => undefined);
      }
      observeOperation(
        'import',
        imported.length
          ? rejected.length
            ? 'unknown'
            : 'succeeded'
          : rejected.length
            ? 'failed'
            : 'unknown',
      );
      return extWhitelist ? { imported, rejected } : imported;
    },
  });

  registrar.action<[string], boolean>({
    channel: 'project:delete-entry',
    auth: 'frame-only',
    sandboxWrite: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, fullPath) => {
      if (typeof fullPath !== 'string' || !fullPath.trim() || !path.isAbsolute(fullPath))
        throw new Error('Invalid path for project:delete-entry');
      assertWritableSafePath(fullPath);
      if (isProtectedRootPath(fullPath))
        throw new Error(`Refused to delete protected root directory: ${path.resolve(fullPath)}`);
      const projectRoot = findProjectRootFor(fullPath);
      if (!projectRoot)
        throw new Error(
          `Refused to delete path outside a managed project: ${path.resolve(fullPath)}`,
        );
      assertSenderBoundToProject(event, {
        projectDir: projectRoot,
        channel: 'project:delete-entry',
      });
      assertStrictlyInside(projectRoot, fullPath);
      assertNotInternalProjectMetadataPath(fullPath, projectRoot);
      const rootAbs = path.resolve(projectRoot);
      const isChTarget = (p: string) =>
        /^chapters(?:\/.+\.md)?$/i.test(
          path.relative(rootAbs, path.resolve(p)).split(path.sep).join('/').replace(/\/+$/, ''),
        );
      if (collectPathVariants(fullPath).some(isChTarget))
        throw new Error(
          'chapter-delete-requires-safe-delete: 禁止直接删除 chapters/ 目录或章节文件，请改用 delete:execute-safe。',
        );
      if (isManagedProjectDocumentPath(fullPath)) return false;
      const deleted = await withProjectLock(projectRoot, async () => {
        try {
          const lstat = lstatSync(fullPath);
          if (lstat.isSymbolicLink()) {
            unlinkSync(fullPath);
            return true;
          }
          if (lstat.isDirectory()) snapshotTreeToLocalHistory(projectRoot, fullPath);
          else snapshotToLocalHistory(projectRoot, fullPath);
          const trashFn =
            deps?.trashItem ??
            (typeof shell?.trashItem === 'function' ? (p: string) => shell.trashItem(p) : null);
          if (!trashFn) {
            getLogger().warn(
              { fullPath },
              'project:delete-entry aborted: shell.trashItem unavailable (no silent rm fallback)',
            );
            return false;
          }
          await trashFn(fullPath);
          return true;
        } catch (err) {
          getLogger().warn({ fullPath, err }, 'project:delete-entry failed');
          return false;
        }
      });
      if (deleted) await publishDerivedPathMutationBestEffort(projectRoot, [fullPath]);
      return deleted;
    },
  });

  registrar.action<[string, string], boolean>({
    channel: 'project:rename-entry',
    auth: 'frame-only',
    sandboxWrite: 'write',
    resolveProjectTarget: (oldPath, newPath) => ({ projectDir: oldPath, projectPath: newPath }),
    pathScope: (_e, oldPath, newPath) => ({ mode: 'write', paths: [oldPath, newPath] }),
    handler: async ({ event }, oldPath, newPath) => {
      if (isProtectedRootPath(oldPath) || isProtectedRootPath(newPath)) return false;
      const oldRoot = findProjectRootFor(oldPath);
      const newRoot = findProjectRootFor(newPath);
      assertSenderBoundToPath(event, oldPath, 'project:rename-entry', oldRoot);
      assertSenderBoundToPath(event, newPath, 'project:rename-entry', newRoot);
      const lockRoot = oldRoot ?? newRoot;
      assertNotInternalProjectMetadataPath(oldPath, oldRoot ?? undefined);
      assertNotInternalProjectMetadataPath(newPath, lockRoot ?? undefined);
      if (oldRoot) {
        try {
          assertStrictlyInside(oldRoot, oldPath);
          assertStrictlyInside(oldRoot, newPath);
        } catch {
          return false;
        }
      }
      if (isManagedProjectDocumentPath(oldPath) || isManagedProjectDocumentPath(newPath))
        return false;
      if (isDangerousExecutableExtension(newPath)) return false;
      const performRename = () => {
        const resolvedOld = path.resolve(oldPath),
          resolvedNew = path.resolve(newPath);
        const isCaseOnlyRename =
          process.platform !== 'linux' && resolvedOld.toLowerCase() === resolvedNew.toLowerCase();
        if (resolvedNew !== resolvedOld && existsSync(newPath) && !isCaseOnlyRename) return false;
        try {
          renameSyncWithRetry(oldPath, newPath);
          return true;
        } catch {
          return false;
        }
      };
      const renamed = lockRoot ? await withProjectLock(lockRoot, performRename) : performRename();
      if (renamed && lockRoot)
        await publishDerivedPathMutationBestEffort(lockRoot, [oldPath, newPath]);
      return renamed;
    },
  });

  registrar.action<[string, boolean], boolean>({
    channel: 'project:create-entry',
    auth: 'frame-only',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, fullPath, isDir) => {
      const lockRoot = findProjectRootFor(fullPath);
      assertSenderBoundToPath(event, fullPath, 'project:create-entry', lockRoot);
      assertNotInternalProjectMetadataPath(fullPath, lockRoot ?? undefined);
      if (isManagedProjectDocumentPath(fullPath)) return false;
      const baseName = path.basename(fullPath);
      if (!baseName || baseName === '.' || baseName === '..' || baseName.includes('..'))
        return false;
      if (findDiskNameViolation(baseName)) return false;
      if (!isDir && isDangerousExecutableExtension(fullPath)) return false;
      const performCreate = () => {
        if (existsSync(fullPath)) return false;
        try {
          if (isDir) {
            mkdirSync(fullPath, { recursive: true });
          } else {
            const dir = path.dirname(fullPath);
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
            atomicWriteFileSync(fullPath, '', 'utf-8');
          }
          return true;
        } catch {
          return false;
        }
      };
      return lockRoot ? withProjectLock(lockRoot, performCreate) : performCreate();
    },
  });

  registrar.action<[string], string | null>({
    channel: 'project:read-file',
    auth: 'frame-only',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: ({ event }, fullPath) => {
      const boundRoot = assertSenderBoundToPath(event, fullPath, 'project:read-file');
      assertNotInternalProjectMetadataPath(fullPath, boundRoot ?? undefined);
      try {
        return existsSync(fullPath) ? decodeFileToUtf8(readFileSync(fullPath)) : null;
      } catch {
        return null;
      }
    },
  });

  registrar.action<[ReadFileChunkInput], ReadFileChunkResult | null>({
    channel: 'project:read-file-chunk',
    auth: 'project-bound',
    resolveProjectTarget: (input) =>
      input && typeof input === 'object'
        ? { projectDir: input.projectPath, projectPath: input.projectPath }
        : undefined,
    pathScope: (_e, input) => {
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.projectPath !== 'string' ||
        typeof input.filePath !== 'string'
      ) {
        return { mode: 'read', paths: [] };
      }
      if (
        !input.projectPath.trim() ||
        !input.filePath.trim() ||
        input.projectPath.includes('\0') ||
        input.filePath.includes('\0')
      ) {
        return { mode: 'read', paths: [] };
      }
      const target = path.isAbsolute(input.filePath)
        ? path.resolve(input.filePath)
        : buildProjectPath(input.projectPath, input.filePath);
      return {
        mode: 'read',
        paths: [input.projectPath, target],
        strictInsideBase: input.projectPath,
        strictInsideTargets: [target],
      };
    },
    handler: async (_ctx, input) => {
      const projectRoot = path.resolve(input.projectPath);
      const fullPath = path.isAbsolute(input.filePath)
        ? path.resolve(input.filePath)
        : buildProjectPath(projectRoot, input.filePath);
      assertWithinProject(projectRoot, fullPath);
      assertNotInternalProjectMetadataPath(fullPath, projectRoot);
      let fh: Awaited<ReturnType<typeof openAsync>> | null = null;
      try {
        fh = await openAsync(fullPath, 'r');
        const st = await fh.stat();
        if (!st.isFile()) return null;
        const totalBytes = st.size;
        const offsetBytes =
          typeof input.offsetBytes === 'number' && Number.isFinite(input.offsetBytes)
            ? Math.max(0, Math.min(Math.floor(input.offsetBytes), totalBytes))
            : 0;
        const maxBytes =
          typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes)
            ? Math.max(1, Math.min(Math.floor(input.maxBytes), MAX_READ_CHUNK_BYTES))
            : DEFAULT_READ_CHUNK_BYTES;
        const toRead = Math.min(maxBytes, Math.max(0, totalBytes - offsetBytes));
        if (toRead === 0)
          return { chunk: '', totalBytes, nextOffset: offsetBytes, eof: true, truncated: false };
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, offsetBytes);
        const validLen =
          offsetBytes + bytesRead < totalBytes
            ? trimTrailingIncompleteUtf8(buf, bytesRead)
            : bytesRead;
        let chunk = buf.subarray(0, validLen).toString('utf8');
        if (offsetBytes === 0 && chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
        const nextOffset = offsetBytes + validLen;
        const eof = nextOffset >= totalBytes;
        return { chunk, totalBytes, nextOffset, eof, truncated: !eof };
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw err;
      } finally {
        await fh?.close().catch(() => undefined);
      }
    },
  });

  registrar.action<[string], { base64: string; mimeType: string } | null>({
    channel: 'project:read-file-binary',
    auth: 'frame-only',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: ({ event }, fullPath) => {
      const boundRoot = assertSenderBoundToPath(event, fullPath, 'project:read-file-binary');
      assertNotInternalProjectMetadataPath(fullPath, boundRoot ?? undefined);
      try {
        if (!existsSync(fullPath)) return null;
        const ext = path.extname(fullPath).toLowerCase();
        const mimeType = isBinaryReadable(ext) ? mimeTypeFromExt(ext) : null;
        return mimeType ? { base64: readFileSync(fullPath).toString('base64'), mimeType } : null;
      } catch {
        return null;
      }
    },
  });

  registrar.action<[string, string, number?], ReturnType<typeof searchProjectFiles>>({
    channel: 'project:search',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: (_ctx, projectDir, query, maxResults) =>
      searchProjectFiles(projectDir, query, maxResults),
  });

  registrar.action<[string, string, (string | null)?], boolean>({
    channel: 'project:write-file',
    auth: 'frame-only',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, fullPath, content, expectedSavedContent) => {
      assertNotDangerousExecutableFile(fullPath);
      const projectRoot = findProjectRootFor(fullPath);
      assertSenderBoundToPath(event, fullPath, 'project:write-file', projectRoot);
      assertNotInternalProjectMetadataPath(fullPath, projectRoot ?? undefined);
      if (
        typeof content !== 'string' ||
        (expectedSavedContent !== undefined &&
          expectedSavedContent !== null &&
          typeof expectedSavedContent !== 'string')
      )
        return false;
      const startedAt = Date.now();
      const cid = projectRoot ? chapterIdOfChapterFilePath(fullPath, projectRoot) : undefined;
      observeOperation('save', 'started');
      try {
        const persist = async () => {
          assertWritableSafePath(fullPath);
          assertNotDangerousExecutableFile(fullPath);
          if (projectRoot) assertStrictlyInside(projectRoot, fullPath);
          assertNotInternalProjectMetadataPath(fullPath, projectRoot ?? undefined);
          assertNotManagedProjectDocument(fullPath);
          if (projectRoot && cid !== undefined)
            await assertChapterWritableOnTrack({
              projectPath: projectRoot,
              chapterId: cid,
              absPath: fullPath,
              incomingContent: content,
            });
          if (expectedSavedContent !== undefined) {
            const present = existsSync(fullPath);
            if (
              expectedSavedContent === null
                ? present
                : !present || decodeFileToUtf8(readFileSync(fullPath)) !== expectedSavedContent
            )
              return false;
          }
          const dir = path.dirname(fullPath);
          if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
          if (projectRoot) snapshotToLocalHistory(projectRoot, fullPath, content);
          registerSelfWrite(fullPath);
          atomicWriteFileSync(fullPath, content, 'utf-8');
          if (projectRoot && cid !== undefined)
            await emitChapterDiskWrittenEffects({
              projectPath: projectRoot,
              chapterId: cid,
              absPath: fullPath,
              writtenContent: content,
              mode: 'draft_autosave',
              syncExplicitTitle: true,
              reason: `project_write_file:${cid}`,
            });
          return true;
        };
        const saved = projectRoot ? await withProjectLock(projectRoot, persist) : await persist();
        if (saved && projectRoot && cid === undefined)
          await publishDerivedSourceFileBestEffort(projectRoot, fullPath, content, {
            priority: 'draft',
          });
        observeOperation('save', saved ? 'succeeded' : 'cancelled', Date.now() - startedAt);
        return saved;
      } catch (err) {
        observeOperation('save', 'failed', Date.now() - startedAt);
        observeStorageFailure();
        if (
          err instanceof ChapterTrackWriteDeniedError ||
          (err instanceof Error && err.message === 'showcase-sandbox-readonly')
        )
          throw err;
        return false;
      }
    },
  });

  registrar.action<[string], boolean>({
    channel: 'project:path-exists',
    auth: 'frame-only',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: ({ event }, fullPath) => {
      assertSenderBoundToPath(event, fullPath, 'project:path-exists');
      return existsSync(fullPath);
    },
  });

  registrar.action<
    [string, SaveBase64ImageInput & { notify?: boolean }],
    { relativePath: string; fullPath: string; fileName: string }
  >({
    channel: 'project:save-base64-image',
    sandboxWrite: 'write',
    pathScope: 'write',
    projectLock: true,
    resolveProjectTarget: pathArgTarget,
    handler: (_ctx, projectDir, input) => {
      if (!ALLOWED_IMAGE_DIRS.has(input.directory)) throw new Error('Invalid image directory');
      const fileName = createImageFileName(input);
      const relativePath = `${input.directory}/${fileName}`;
      const fullPath = buildProjectPath(projectDir, relativePath);
      assertNotDangerousExecutableFile(fullPath);
      const dir = path.dirname(fullPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      atomicWriteFileSync(fullPath, Buffer.from(input.b64Json, 'base64'));
      if (input.notify === true)
        notifyUI({ type: 'file:changed', projectPath: projectDir, path: `/${relativePath}` });
      return { relativePath, fullPath, fileName };
    },
  });

  registrar.action<[string, string, string], string>({
    channel: 'project:move-file',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir, fromRelativePath, toRelativePath) => {
      const source = buildProjectPath(projectDir, fromRelativePath);
      const destination = buildProjectPath(projectDir, toRelativePath);
      assertStrictlyInside(projectDir, source);
      assertStrictlyInside(projectDir, destination);
      assertNotInternalProjectMetadataPath(source, projectDir);
      assertNotInternalProjectMetadataPath(destination, projectDir);
      assertNotManagedProjectDocument(source);
      assertNotManagedProjectDocument(destination);
      assertNotDangerousExecutableFile(destination);
      const movedDest = await withProjectLock(projectDir, () => {
        const resolvedSource = path.resolve(source),
          resolvedDestination = path.resolve(destination);
        const isCaseOnlyMove =
          process.platform !== 'linux' &&
          resolvedSource.toLowerCase() === resolvedDestination.toLowerCase();
        if (resolvedDestination !== resolvedSource && existsSync(destination) && !isCaseOnlyMove) {
          throw new Error(`Move target already exists: ${destination}`);
        }
        const dir = path.dirname(destination);
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        renameSyncWithRetry(source, destination);
        return destination;
      });
      await publishDerivedPathMutationBestEffort(projectDir, [source, destination]);
      return movedDest;
    },
  });

  registrar.action<[string, string], boolean>({
    channel: 'project:delete-file',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir, relativePath) => {
      const fullPath = buildProjectPath(projectDir, relativePath);
      assertStrictlyInside(projectDir, fullPath);
      assertNotInternalProjectMetadataPath(fullPath, projectDir);
      if (isManagedProjectDocumentPath(fullPath)) return false;
      const deleted = await withProjectLock(projectDir, async () => {
        try {
          if (!existsSync(fullPath)) return true;
          const lst = lstatSync(fullPath);
          if (lst.isDirectory()) return false;
          if (lst.isSymbolicLink()) {
            unlinkSync(fullPath);
            return true;
          }
          snapshotToLocalHistory(projectDir, fullPath);
          const trashFn =
            deps?.trashItem ??
            (typeof shell?.trashItem === 'function' ? (p: string) => shell.trashItem(p) : null);
          if (!trashFn) {
            getLogger().warn(
              { fullPath },
              'project:delete-file aborted: shell.trashItem unavailable (no silent unlink fallback)',
            );
            return false;
          }
          await trashFn(fullPath);
          return true;
        } catch (err) {
          getLogger().warn({ fullPath, err }, 'project:delete-file failed');
          return false;
        }
      });
      if (deleted) await publishDerivedPathMutationBestEffort(projectDir, [fullPath]);
      return deleted;
    },
  });

  registrar.action<[string], number>({
    channel: 'project:word-count',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir) => {
      try {
        const entries = readDirectoryRecursive(projectDir, projectDir, 10);
        const files: string[] = [];
        const collect = (list: typeof entries) => {
          for (const e of list) {
            if (e.isDir && e.children) {
              // 附件任务 A1（design D-H / 复查 M5）：字数概览语义 = 项目产出（章节/设定
              // 文档），inbox/ 是对话框上传的外部参考材料——10 万字大纲进 inbox 不应把
              // 项目总字数顶 +10 万（file:changed 驱动的自动刷新还会放大）。根级 inbox
              // 目录整棵剪枝；前导斜杠锚定，其他位置同名目录（如 资料/inbox）与根级
              // 同名文件（inbox.md）不受影响。
              if (e.path === '/inbox' || e.path.startsWith('/inbox/')) continue;
              collect(e.children);
              continue;
            }
            if (!/\.(md|txt)$/i.test(e.name)) continue;
            files.push(path.join(projectDir, e.path.replace(/^\//, '')));
          }
        };
        collect(entries);

        // Per-file, mtime-keyed cache: only re-read + recount files that actually
        // changed since the last word-count. Reads run via fs.promises so the
        // main process isn't blocked by a synchronous full-project sweep on every
        // autosave/watcher tick (the old behaviour stalled the whole app).
        let total = 0;
        await Promise.all(
          files.map(async (fullPath) => {
            try {
              const { mtimeMs, size } = await statAsync(fullPath);
              const cached = wordCountCache.get(fullPath);
              if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
                total += cached.count;
                return;
              }
              // Decode with encoding detection (UTF-8 / BOM / UTF-16 / GBK) so the
              // count matches what the editor shows. Chinese .txt files are often
              // GBK on Windows; a blind utf-8 read produces mojibake -> wrong count.
              const text = decodeFileToUtf8(await readFileAsync(fullPath));
              const count = countManuscriptWords(text);
              wordCountCache.set(fullPath, { mtimeMs, size, count });
              total += count;
            } catch {
              /* skip unreadable */
            }
          }),
        );

        // Drop cache entries for files no longer present so the map can't grow
        // unbounded across renames/deletes within a long-lived session.
        if (wordCountCache.size > files.length) {
          const live = new Set(files);
          for (const key of wordCountCache.keys()) {
            if (!live.has(key)) wordCountCache.delete(key);
          }
        }
        return total;
      } catch {
        return 0;
      }
    },
  });
}
