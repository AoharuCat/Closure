import os from 'node:os';
import path from 'node:path';
import { lstatSync } from 'node:fs';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  exactGrantPathKey,
  invalidatePathGuardFlightMemo,
  isSystemSensitiveDirectoryPath,
  normalizeForCompare,
  prefixWithSep,
  realResolve,
} from './pathGuardGrantsAndSafety';
import { CanonicalRootStore } from './pathGuardRootStore';

export {
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  clearTransientFileGrants,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
  DANGEROUS_EXECUTABLE_EXTENSIONS,
  hasValidTransientFileGrantForPath,
  INTERNAL_PROJECT_METADATA_SEGMENTS,
  invalidatePathGuardFlightMemo,
  isDangerousExecutableExtension,
  isInternalProjectMetadataPath,
  isSystemSensitiveDirectoryPath,
  issueTransientFileGrant,
  normalizeProjectKey,
  realResolve,
  revokeTransientFileGrant,
  runWithPathGuardFlightMemo,
  type RealResolveOptions,
  type TransientFileGrant,
  type TransientFileGrantOptions,
} from './pathGuardGrantsAndSafety';

let PROJECTS_ROOT = path.join(os.homedir(), 'Documents', 'Closure');

/** Layered roots: writable project roots, readable static roots, and revealable roots stay separate. */
const initialRoot = path.resolve(PROJECTS_ROOT);
const writableProjectRoots = new CanonicalRootStore([initialRoot]);
const readableStaticRoots = new CanonicalRootStore([initialRoot]);
const revealableRoots = new CanonicalRootStore([initialRoot]);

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
  return writableProjectRoots.keys();
}

export function getReadableStaticRoots(): readonly string[] {
  return readableStaticRoots.keys();
}

export function getRevealableRoots(): readonly string[] {
  return revealableRoots.keys();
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
  invalidatePathGuardFlightMemo();
}

export function getProjectsRoot(): string {
  return PROJECTS_ROOT;
}

function isNormalizedSafePath(normResolvedTarget: string, base: string): boolean {
  const resolvedBase = normalizeForCompare(realResolve(base));
  return (
    normResolvedTarget === resolvedBase ||
    normResolvedTarget.startsWith(prefixWithSep(resolvedBase))
  );
}

function matchesAnyRoot(normResolvedTarget: string, roots: CanonicalRootStore): boolean {
  return roots.matches(normResolvedTarget);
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
  const resolved = realResolve(trimmed, 0, { bypassFlightMemo: true });
  try {
    // sync-fs-allow: moved-security-guard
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

function deleteMatchingRoot(roots: CanonicalRootStore, resolved: string): void {
  roots.deleteMatching(resolved);
}

/** 撤销已删除或回滚目录的显式授权；内置项目根目录不受影响。 */
export function revokePath(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(writableProjectRoots, resolved);
  deleteMatchingRoot(readableStaticRoots, resolved);
  deleteMatchingRoot(revealableRoots, resolved);
  invalidatePathGuardFlightMemo();
}

export function revokeWritableProjectRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(writableProjectRoots, resolved);
  invalidatePathGuardFlightMemo();
}

export function revokeReadableStaticRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(readableStaticRoots, resolved);
  invalidatePathGuardFlightMemo();
}

export function revokeRevealableRoot(target: string): void {
  const resolved = path.resolve(target);
  if (foldPathForDenyOrKey(resolved) === foldPathForDenyOrKey(path.resolve(PROJECTS_ROOT))) return;
  deleteMatchingRoot(revealableRoots, resolved);
  invalidatePathGuardFlightMemo();
}

/** Returns true if `target` is a filesystem root, PROJECTS_ROOT (or ancestor), or any registered root itself. */
export function isProtectedRootPath(target: string): boolean {
  const resolved = path.resolve(target);
  const realTarget = realResolve(resolved, 0, { bypassFlightMemo: true });
  const normTarget = foldPathForDenyOrKey(realTarget);
  const fsRoot = foldPathForDenyOrKey(path.parse(resolved).root);
  if (normTarget === fsRoot) return true;
  const realProjectsRoot = realResolve(PROJECTS_ROOT, 0, { bypassFlightMemo: true });
  const normProjectsRoot = foldPathForDenyOrKey(realProjectsRoot);
  const cmpTarget = normalizeForCompare(realTarget);
  const cmpProjectsRoot = normalizeForCompare(realProjectsRoot);
  if (
    normTarget === normProjectsRoot ||
    cmpProjectsRoot === cmpTarget ||
    cmpProjectsRoot.startsWith(prefixWithSep(cmpTarget))
  ) {
    return true;
  }
  for (const root of new Set([
    ...writableProjectRoots.keys(),
    ...readableStaticRoots.keys(),
    ...revealableRoots.keys(),
  ])) {
    if (foldPathForDenyOrKey(realResolve(root, 0, { bypassFlightMemo: true })) === normTarget)
      return true;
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
  const resolved = realResolve(target, 0, { bypassFlightMemo: true });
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

const PROTECTED_GIT_SEGMENT_RE = /(?:^|[\\/])\.git(?:[\\/]|$)/i;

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
  const resolved = realResolve(trimmed, 0, { bypassFlightMemo: true });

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
