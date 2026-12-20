import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import {
  foldPathForDenyOrKey,
  hasDangerousMacosBundleSegment,
  normalizePathForAllowCompare,
} from '@closure/shared-contracts';
import { isCaseInsensitiveVolumeSync } from '../platform/macosPath';

let PROJECTS_ROOT = path.join(os.homedir(), 'Documents', 'Closure');

/** Layered roots: writable project roots, readable static roots, and revealable roots stay separate. */
const initialRoot = path.resolve(PROJECTS_ROOT);
const writableProjectRoots = new Set<string>([initialRoot]);
const readableStaticRoots = new Set<string>([initialRoot]);
const revealableRoots = new Set<string>([initialRoot]);

/** 可插拔的示范书/只读沙盒写保护钩子（由 showcaseExecutionPolicy 零冲突注册）。 */
export type ShowcaseWriteGuardFn = (resolvedPath: string) => void;
const showcaseWriteGuards = new Set<ShowcaseWriteGuardFn>();

export function registerShowcaseWriteGuard(fn: ShowcaseWriteGuardFn): () => void {
  showcaseWriteGuards.add(fn);
  return () => {
    showcaseWriteGuards.delete(fn);
  };
}

export function clearShowcaseWriteGuards(): void {
  showcaseWriteGuards.clear();
}

export function getWritableProjectRoots(): readonly string[] {
  return [...writableProjectRoots];
}

export function getReadableStaticRoots(): readonly string[] {
  return [...readableStaticRoots];
}

export function getRevealableRoots(): readonly string[] {
  return [...revealableRoots];
}

/** Startup hook：用 Electron 解析的 documents 路径重设项目根（换掉兜底根，不留双根）。 */
export function initProjectsRoot(documents: string): void {
  const prev = path.resolve(PROJECTS_ROOT);
  const next = path.resolve(path.join(documents, 'Closure'));
  if (next === prev) return;
  writableProjectRoots.delete(prev);
  readableStaticRoots.delete(prev);
  revealableRoots.delete(prev);
  PROJECTS_ROOT = next;
  writableProjectRoots.add(next);
  readableStaticRoots.add(next);
  revealableRoots.add(next);
}

export function getProjectsRoot(): string {
  return PROJECTS_ROOT;
}

const MAX_SYMLINK_DEPTH = 16;

const isWinHostNonPosix = (p: string): boolean => path.sep === '\\' && !p.startsWith('/');
const pathOpsFor = (p: string) =>
  process.platform === 'win32' || isWinHostNonPosix(p) ? path : path.posix;
const stripPosixTrailingSlash = (p: string): string => {
  const collapsed = p.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/u, '') || '/' : collapsed;
};

/** Resolve symlinks (including dangling ones) before scope checks. */
export function realResolve(target: string, depth = 0): string {
  const ops = pathOpsFor(target);
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Too many levels of symbolic links: ${ops.resolve(target)}`);
  }
  let current = ops.resolve(target);
  const tail: string[] = [];
  for (;;) {
    if (path.sep === '\\' && current === '/') return ops.resolve(target);
    try {
      const real = realpathSync.native(current);
      return tail.length > 0 ? ops.join(real, ...tail.reverse()) : real;
    } catch {
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          const linkTarget = readlinkSync(current);
          const resolvedLink = ops.isAbsolute(linkTarget)
            ? linkTarget
            : ops.resolve(ops.dirname(current), linkTarget);
          const next = tail.length > 0 ? ops.join(resolvedLink, ...tail.reverse()) : resolvedLink;
          return realResolve(next, depth + 1);
        }
      } catch {
        // current genuinely does not exist on disk yet — keep walking up
      }
      const parent = ops.dirname(current);
      if (parent === current) return ops.resolve(target); // reached root, nothing existed
      tail.push(ops.basename(current));
      current = parent;
    }
  }
}

function prefixWithSep(normalizedBase: string): string {
  return normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`;
}

function isNormalizedSafePath(normResolvedTarget: string, base: string): boolean {
  const resolvedBase = normalizeForCompare(realResolve(base));
  return (
    normResolvedTarget === resolvedBase ||
    normResolvedTarget.startsWith(prefixWithSep(resolvedBase))
  );
}

function matchesAnyRoot(normResolvedTarget: string, roots: ReadonlySet<string>): boolean {
  const list = [...roots];
  for (let i = list.length - 1; i >= 0; i--) {
    if (isNormalizedSafePath(normResolvedTarget, list[i]!)) return true;
  }
  return false;
}

export function isSafePath(base: string, target: string): boolean {
  const resolved = normalizeForCompare(realResolve(target));
  return isNormalizedSafePath(resolved, base);
}

/** Containment check using exact raw bytes on Linux (no NFC folding). */
export function isExactByteSafePath(base: string, target: string): boolean {
  if (process.platform !== 'linux') return isSafePath(base, target);
  const resolvedBase = exactGrantPathKey(realResolve(base));
  const resolvedTarget = exactGrantPathKey(realResolve(target));
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(prefixWithSep(resolvedBase));
}

/** Strict descendant check: target must resolve strictly underneath base. */
export function isStrictlyInside(base: string, target: string): boolean {
  const resolved = normalizeForCompare(realResolve(target));
  const resolvedBase = normalizeForCompare(realResolve(base));
  return resolved !== resolvedBase && resolved.startsWith(prefixWithSep(resolvedBase));
}

export function assertStrictlyInside(base: string, target: string): void {
  if (!isStrictlyInside(base, target)) {
    throw new Error(`Path must be strictly inside base directory: ${path.resolve(target)}`);
  }
}

/** Backward-compatible registration: grants read + write + reveal access for a project root. */
export function allowPath(target: string): string {
  return allowWritableProjectRoot(target);
}

export function allowWritableProjectRoot(target: string): string {
  const resolved = path.resolve(target);
  writableProjectRoots.add(resolved);
  readableStaticRoots.add(resolved);
  revealableRoots.add(resolved);
  return resolved;
}

export function allowReadableStaticRoot(target: string): string {
  const resolved = path.resolve(target);
  readableStaticRoots.add(resolved);
  revealableRoots.add(resolved);
  return resolved;
}

export function allowRevealableRoot(target: string): string {
  const resolved = path.resolve(target);
  revealableRoots.add(resolved);
  return resolved;
}

const DEFAULT_REVEALABLE_FILE_TTL_MS = 10 * 60 * 1000;
const MAX_REVEALABLE_FILES = 256;
/** Exact single-file short-lived reveal grants (normalized realpath -> expiresAtMs). Never grants parent dir or siblings. */
const revealableFiles = new Map<string, number>();

function pruneExpiredRevealableFiles(now = Date.now()): void {
  for (const [key, expiresAt] of revealableFiles) {
    if (expiresAt <= now) {
      revealableFiles.delete(key);
    }
  }
}

/** Short-lived single-file reveal grant; never widens directory roots. */
export function allowRevealableFile(
  filePath: string,
  ttlMs = DEFAULT_REVEALABLE_FILE_TTL_MS,
): string {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new Error('Invalid file path for revealable file grant');
  }
  const trimmed = filePath.trim();
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  if (!path.isAbsolute(trimmed) && !isWinAbs && !trimmed.startsWith('/')) {
    throw new Error(`Revealable file path must be absolute: ${trimmed}`);
  }
  const resolved = realResolve(trimmed);
  try {
    const st = lstatSync(resolved);
    if (st.isDirectory()) {
      throw new Error(`Cannot grant single-file reveal permission to directory: ${resolved}`);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }
  const now = Date.now();
  pruneExpiredRevealableFiles(now);
  const norm = normalizeForCompare(resolved);
  revealableFiles.delete(norm);
  if (revealableFiles.size >= MAX_REVEALABLE_FILES) {
    const oldestKey = revealableFiles.keys().next().value;
    if (oldestKey !== undefined) revealableFiles.delete(oldestKey);
  }
  const effectiveTtlMs =
    typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
      ? ttlMs
      : DEFAULT_REVEALABLE_FILE_TTL_MS;
  revealableFiles.set(norm, now + effectiveTtlMs);
  return resolved;
}

export function revokeRevealableFile(filePath: string): void {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) return;
  try {
    revealableFiles.delete(normalizeForCompare(path.resolve(filePath)));
  } catch {
    // ignore lexical errors
  }
  try {
    revealableFiles.delete(normalizeForCompare(realResolve(filePath)));
  } catch {
    // ignore resolution errors
  }
}

export function clearRevealableFiles(): void {
  revealableFiles.clear();
}

function matchesExactRevealableFile(normResolvedTarget: string, now = Date.now()): boolean {
  pruneExpiredRevealableFiles(now);
  const expiresAt = revealableFiles.get(normResolvedTarget);
  return expiresAt !== undefined && expiresAt > now;
}

function deleteMatchingRoot(roots: Set<string>, resolved: string): void {
  roots.delete(resolved);
  const foldedTarget = foldPathForDenyOrKey(resolved);
  for (const entry of roots) {
    if (foldPathForDenyOrKey(entry) === foldedTarget) {
      roots.delete(entry);
    }
  }
}

/** 撤销已删除或回滚目录的显式授权；内置项目根目录不受影响。 */
export function revokePath(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(writableProjectRoots, resolved);
  deleteMatchingRoot(readableStaticRoots, resolved);
  deleteMatchingRoot(revealableRoots, resolved);
}

export function revokeWritableProjectRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(writableProjectRoots, resolved);
}

export function revokeReadableStaticRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(readableStaticRoots, resolved);
}

export function revokeRevealableRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(revealableRoots, resolved);
}

/** Returns true if `target` is a filesystem root, PROJECTS_ROOT (or ancestor), or any registered root itself. */
export function isProtectedRootPath(target: string): boolean {
  const resolved = path.resolve(target);
  const normTarget = foldPathForDenyOrKey(realResolve(resolved));
  const fsRoot = foldPathForDenyOrKey(path.parse(resolved).root);
  if (normTarget === fsRoot) return true;
  const normProjectsRoot = foldPathForDenyOrKey(realResolve(PROJECTS_ROOT));
  if (normTarget === normProjectsRoot || isSafePath(resolved, PROJECTS_ROOT)) return true;
  for (const root of new Set([
    ...writableProjectRoots,
    ...readableStaticRoots,
    ...revealableRoots,
  ])) {
    if (foldPathForDenyOrKey(realResolve(root)) === normTarget) return true;
  }
  return false;
}

/** Read-level scope assertion: allows `readableStaticRoots` and `writableProjectRoots`. */
export function assertSafePath(target: string): void {
  const resolved = path.resolve(target);
  const normTarget = normalizeForCompare(realResolve(resolved));
  const safe =
    matchesAnyRoot(normTarget, writableProjectRoots) ||
    matchesAnyRoot(normTarget, readableStaticRoots);
  if (!safe) {
    throw new Error(`Path outside allowed scope: ${resolved}`);
  }
}

/** Write-level assertion: writable roots only, then showcase sandbox write guards. */
export function assertWritableSafePath(target: string): void {
  if (typeof target !== 'string' || target.trim().length === 0) {
    throw new Error('Path outside writable scope: empty path');
  }
  const resolved = realResolve(target);
  const normTarget = normalizeForCompare(resolved);
  const writable = matchesAnyRoot(normTarget, writableProjectRoots);
  if (!writable) {
    throw new Error(`Path outside writable scope: ${path.resolve(target)}`);
  }
  for (const guard of showcaseWriteGuards) {
    guard(resolved);
  }
}

/** File-manager reveal/open-dir scope assertion. */
export function assertRevealablePath(target: string): void {
  if (typeof target !== 'string' || target.trim().length === 0 || target.includes('\0')) {
    throw new Error('Path outside revealable scope: empty or invalid path');
  }
  const resolved = path.resolve(target);
  const normTarget = normalizeForCompare(realResolve(resolved));
  const revealable =
    matchesAnyRoot(normTarget, revealableRoots) ||
    matchesAnyRoot(normTarget, writableProjectRoots) ||
    matchesAnyRoot(normTarget, readableStaticRoots) ||
    matchesExactRevealableFile(normTarget);
  if (!revealable) {
    throw new Error(`Path outside revealable scope: ${resolved}`);
  }
}

export function assertWithinProject(projectDir: string, target: string): void {
  if (!isSafePath(projectDir, target)) {
    throw new Error(`Path escapes project directory: ${path.resolve(target)}`);
  }
}

/** Internal project metadata segments (.git/.closure/.orison) blocked at any depth. */
export const INTERNAL_PROJECT_METADATA_SEGMENTS = new Set(['.git', '.closure', '.orison']);

function foldInternalMetadataSegment(segment: string): string {
  return segment
    .trim()
    .toLowerCase()
    .replace(/[. ]+$/u, '');
}

function hasInternalProjectMetadataSegment(targetPath: string): boolean {
  for (const segment of targetPath.split(/[\\/]+/)) {
    if (!segment) continue;
    if (INTERNAL_PROJECT_METADATA_SEGMENTS.has(foldInternalMetadataSegment(segment))) {
      return true;
    }
  }
  return false;
}

export function isInternalProjectMetadataPath(target: string, projectRoot?: string): boolean {
  if (typeof target !== 'string' || !target.trim()) return false;
  const resolvedTarget = realResolve(target);
  if (projectRoot && projectRoot.trim()) {
    const lexicalRoot = path.resolve(projectRoot);
    const realRoot = realResolve(projectRoot);
    const lexicalRel = path.relative(lexicalRoot, path.resolve(target));
    const realRel = path.relative(realRoot, resolvedTarget);
    return (
      hasInternalProjectMetadataSegment(lexicalRel) || hasInternalProjectMetadataSegment(realRel)
    );
  }
  return (
    hasInternalProjectMetadataSegment(target) ||
    hasInternalProjectMetadataSegment(path.resolve(target)) ||
    hasInternalProjectMetadataSegment(resolvedTarget)
  );
}

export function assertNotInternalProjectMetadataPath(target: string, projectRoot?: string): void {
  if (isInternalProjectMetadataPath(target, projectRoot)) {
    throw new Error(`Refused to access internal project metadata path: ${path.resolve(target)}`);
  }
}

/** Dangerous executable/script extensions blocked for writes. */
export const DANGEROUS_EXECUTABLE_EXTENSIONS = new Set<string>([
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.vbs',
  '.vbe',
  '.wsf',
  '.wsh',
  '.hta',
  '.lnk',
  '.pif',
  '.scr',
  '.com',
  '.exe',
  '.msi',
  '.msp',
  '.msc',
  '.cpl',
  '.js',
  '.jse',
  '.mjs',
  '.cjs',
  '.desktop',
  '.appimage',
  '.so',
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.run',
  '.command',
  '.app',
  '.dll',
  '.sys',
  '.reg',
  '.inf',
  '.scpt',
  '.scptd',
  '.applescript',
  '.workflow',
  '.pkg',
  '.mpkg',
  '.dmg',
  '.dylib',
  '.action',
  '.osax',
  '.terminal',
  '.tool',
  '.inetloc',
  '.webloc',
  '.fileloc',
]);

export function isDangerousExecutableExtension(filePath: string): boolean {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  if (hasDangerousMacosBundleSegment(filePath)) return true;
  // Strip trailing dots/spaces because Windows NTFS normalizes them away on execution.
  const cleaned = path
    .basename(filePath)
    .trim()
    .replace(/[. ]+$/, '');
  const ext = path.extname(cleaned).toLowerCase();
  return ext.length > 0 && DANGEROUS_EXECUTABLE_EXTENSIONS.has(ext);
}

export function assertNotDangerousExecutableFile(filePath: string): void {
  if (isDangerousExecutableExtension(filePath)) {
    const ext = path
      .extname(
        path
          .basename(filePath)
          .trim()
          .replace(/[. ]+$/, ''),
      )
      .toLowerCase();
    throw new Error(
      `Refused to write dangerous executable file extension: ${ext || '(macos-bundle)'}`,
    );
  }
}

const PROTECTED_GIT_SEGMENT_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/i;
const WINDOWS_SYSTEM_SENSITIVE_RE =
  /^[a-z]:[\\/](?:windows|program files|program files \(x86\)|programdata)(?:[\\/]|$)/i;
const UNIX_SYSTEM_SENSITIVE_PREFIXES = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/system',
  '/library',
  '/private/etc',
  '/boot',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
] as const;

export function isSystemSensitiveDirectoryPath(targetPath: string): boolean {
  const raw = targetPath.trim();
  if (!raw) return true;
  const forward = raw.replace(/\\/g, '/');
  const unixTarget = process.platform === 'linux' ? forward : forward.toLowerCase();

  // Check Windows system roots (works regardless of host platform for cross-platform safety & tests)
  if (WINDOWS_SYSTEM_SENSITIVE_RE.test(raw)) return true;
  for (const envKey of [
    'SystemRoot',
    'WINDIR',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramData',
  ] as const) {
    const envVal = process.env[envKey];
    if (!envVal || !envVal.trim()) continue;
    const normEnv = normalizeForCompare(path.resolve(envVal));
    const normTarget = normalizeForCompare(path.resolve(raw));
    if (normTarget === normEnv || normTarget.startsWith(prefixWithSep(normEnv))) {
      return true;
    }
  }

  // Check Unix / macOS system roots (exact case on Linux ext4; folded on case-insensitive OS)
  for (const prefix of UNIX_SYSTEM_SENSITIVE_PREFIXES) {
    if (unixTarget === prefix || unixTarget.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export interface ExternalSaveDialogPathOptions {
  /** Allowed file extensions (e.g. `['.pdf']`). Case-insensitive; leading dot optional. */
  allowedExtensions?: readonly string[];
}

/** Side-effect-free validation for an external save-dialog path (scope, system dirs, extensions, showcase guard). */
export function assertExternalSaveDialogPath(
  filePath: string,
  options?: ExternalSaveDialogPathOptions,
): string {
  if (typeof filePath !== 'string' || filePath.trim().length === 0 || filePath.includes('\0')) {
    throw new Error('Invalid external save path: empty or contains NUL');
  }
  const trimmed = filePath.trim();
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  const isPosixAbs = trimmed.startsWith('/');
  if (!path.isAbsolute(trimmed) && !isWinAbs && !isPosixAbs) {
    throw new Error(`External save path must be absolute: ${trimmed}`);
  }

  const lexical = path.resolve(trimmed);
  const resolved = realResolve(trimmed);

  if (
    PROTECTED_GIT_SEGMENT_RE.test(trimmed) ||
    PROTECTED_GIT_SEGMENT_RE.test(lexical) ||
    PROTECTED_GIT_SEGMENT_RE.test(resolved)
  ) {
    throw new Error('manuscript-export:protected-git-path');
  }

  if (
    isSystemSensitiveDirectoryPath(trimmed) ||
    isSystemSensitiveDirectoryPath(lexical) ||
    isSystemSensitiveDirectoryPath(resolved)
  ) {
    throw new Error(`External save path targets protected system directory: ${resolved}`);
  }

  if (options?.allowedExtensions && options.allowedExtensions.length > 0) {
    const allowed = new Set(
      options.allowedExtensions.map((ext) => {
        const lower = ext.trim().toLowerCase();
        return lower.startsWith('.') ? lower : `.${lower}`;
      }),
    );
    const lexicalExt = path.extname(trimmed).toLowerCase();
    const resolvedExt = path.extname(resolved).toLowerCase();
    if (!allowed.has(lexicalExt) || !allowed.has(resolvedExt)) {
      throw new Error(
        `External save path extension not allowed (expected ${[...allowed].join(', ')}): ${resolved}`,
      );
    }
  }

  for (const guard of showcaseWriteGuards) {
    guard(resolved);
  }

  return resolved;
}

/* ── Transient File Handle Grants (M-P1-03) ─────────────────────────────────
 * 主进程对话框/受信任拖放签发的一次性短期文件访问凭证，避免将本机任意目录
 * 永久加入 allowedRoots，也封堵渲染端凭空伪造任意本机绝对路径读取。 */

export interface TransientFileGrantOptions {
  senderId?: number;
  ttlMs?: number;
  maxUses?: number;
  purpose?: string;
}

export interface TransientFileGrant {
  grantId: string;
  filePath: string;
  expiresAt: number;
  remainingUses: number;
  purpose?: string;
}

interface StoredTransientGrant extends TransientFileGrant {
  senderId?: number;
}

const DEFAULT_TRANSIENT_GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_TRANSIENT_GRANTS = 512;
const transientGrants = new Map<string, StoredTransientGrant>();

function pruneExpiredGrants(now = Date.now()): void {
  for (const [id, entry] of transientGrants) {
    if (entry.expiresAt <= now || entry.remainingUses <= 0) {
      transientGrants.delete(id);
    }
  }
}

const CREATE_PROJECT_PARENT_PURPOSE = 'create-project-parent';
/** Purpose-scoped realpath identity: exact bytes on Linux, case-folded on Windows, volume-aware on macOS. */
function exactGrantPathKey(realPath: string): string {
  const normalized = pathOpsFor(realPath).resolve(realPath);
  if (process.platform === 'win32')
    return normalized.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase();
  if (process.platform === 'darwin') return normalizeForCompare(normalized);
  return isWinHostNonPosix(normalized)
    ? normalized.replace(/\\/g, '/').replace(/\/+$/u, '')
    : stripPosixTrailingSlash(normalized);
}
export function issueTransientFileGrant(
  filePath: string,
  opts: TransientFileGrantOptions = {},
): TransientFileGrant {
  if (
    typeof filePath !== 'string' ||
    filePath.trim().length === 0 ||
    filePath.includes('\0') ||
    !path.isAbsolute(filePath)
  ) {
    throw new Error('Invalid file path for transient file grant');
  }
  const now = Date.now();
  pruneExpiredGrants(now);
  if (transientGrants.size >= MAX_TRANSIENT_GRANTS) {
    const oldestKey = transientGrants.keys().next().value;
    if (oldestKey !== undefined) transientGrants.delete(oldestKey);
  }
  const resolved = realResolve(filePath);
  const ttlMs =
    typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_TRANSIENT_GRANT_TTL_MS;
  const maxUses =
    typeof opts.maxUses === 'number' && opts.maxUses > 0 ? Math.floor(opts.maxUses) : 1;
  const grantId = `grant_${randomUUID()}`;
  const stored: StoredTransientGrant = {
    grantId,
    filePath: resolved,
    expiresAt: now + ttlMs,
    remainingUses: maxUses,
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    ...(typeof opts.senderId === 'number' ? { senderId: opts.senderId } : {}),
  };
  transientGrants.set(grantId, stored);
  return {
    grantId: stored.grantId,
    filePath: stored.filePath,
    expiresAt: stored.expiresAt,
    remainingUses: stored.remainingUses,
    ...(stored.purpose ? { purpose: stored.purpose } : {}),
  };
}

export function consumeTransientFileGrant(
  grantId: string,
  opts: { senderId?: number; purpose?: string; expectedPath?: string } = {},
): string {
  const now = Date.now();
  pruneExpiredGrants(now);
  const entry = transientGrants.get(grantId);
  if (!entry || entry.expiresAt <= now || entry.remainingUses <= 0) {
    throw new Error(`Invalid or expired transient file grant: ${grantId}`);
  }
  if (
    entry.senderId !== undefined &&
    opts.senderId !== undefined &&
    entry.senderId !== opts.senderId
  ) {
    throw new Error(`Transient file grant sender mismatch: ${grantId}`);
  }
  if (entry.purpose !== undefined && opts.purpose !== undefined && entry.purpose !== opts.purpose) {
    throw new Error(`Transient file grant purpose mismatch: ${grantId}`);
  }
  if (opts.expectedPath !== undefined) {
    const expectedNorm = normalizeForCompare(realResolve(opts.expectedPath));
    if (normalizeForCompare(entry.filePath) !== expectedNorm) {
      throw new Error(`Transient file grant path mismatch: ${grantId}`);
    }
  }
  entry.remainingUses -= 1;
  if (entry.remainingUses <= 0) {
    transientGrants.delete(grantId);
  }
  return entry.filePath;
}

function findMatchingTransientGrantForPath(
  filePath: string,
  opts: { senderId?: number; purpose?: string } = {},
): [string, StoredTransientGrant] | undefined {
  if (
    typeof filePath !== 'string' ||
    !filePath.trim() ||
    filePath.includes('\0') ||
    !path.isAbsolute(filePath)
  ) {
    return undefined;
  }
  pruneExpiredGrants(Date.now());
  let realTarget: string;
  try {
    realTarget = realResolve(filePath);
  } catch {
    return undefined;
  }
  const wantParent = opts.purpose === CREATE_PROJECT_PARENT_PURPOSE;
  const targetKey = wantParent ? exactGrantPathKey(realTarget) : normalizeForCompare(realTarget);
  for (const [id, entry] of transientGrants) {
    const isParentGrant = wantParent || entry.purpose === CREATE_PROJECT_PARENT_PURPOSE;
    if (isParentGrant) {
      if (!wantParent || entry.purpose !== CREATE_PROJECT_PARENT_PURPOSE) continue;
      if (typeof opts.senderId !== 'number' || entry.senderId !== opts.senderId) continue;
      if (exactGrantPathKey(entry.filePath) !== targetKey) continue;
    } else {
      if (normalizeForCompare(entry.filePath) !== targetKey) continue;
      if (
        entry.senderId !== undefined &&
        opts.senderId !== undefined &&
        entry.senderId !== opts.senderId
      )
        continue;
      if (
        entry.purpose !== undefined &&
        opts.purpose !== undefined &&
        entry.purpose !== opts.purpose
      )
        continue;
    }
    return [id, entry];
  }
  return undefined;
}

export function consumeTransientFileGrantForPath(
  filePath: string,
  opts: { senderId?: number; purpose?: string } = {},
): boolean {
  const match = findMatchingTransientGrantForPath(filePath, opts);
  if (!match) return false;
  const [id, entry] = match;
  entry.remainingUses -= 1;
  if (entry.remainingUses <= 0) transientGrants.delete(id);
  return true;
}

/** Non-consuming check used when a grant may only be consumed after a guarded operation succeeds. */
export function hasValidTransientFileGrantForPath(
  filePath: string,
  opts: { senderId?: number; purpose?: string } = {},
): boolean {
  return findMatchingTransientGrantForPath(filePath, opts) !== undefined;
}

export function revokeTransientFileGrant(grantId: string): void {
  transientGrants.delete(grantId);
}

export function clearTransientFileGrants(): void {
  transientGrants.clear();
}

function normalizeForCompare(value: string): string {
  const platform = process.platform;
  const ci = platform === 'win32' || (platform === 'darwin' && isCaseInsensitiveVolumeSync(value));
  if (platform === 'win32' || isWinHostNonPosix(value)) {
    return normalizePathForAllowCompare(value, { platform, caseInsensitiveVolume: ci });
  }
  // On POSIX, backslashes are literal filename characters, never path separators.
  const nfc = stripPosixTrailingSlash(value.normalize('NFC'));
  return ci ? nfc.toLowerCase() : nfc;
}

/** Lexical project registry key: resolve + platform fold (no realpath). */
export function normalizeProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
}
