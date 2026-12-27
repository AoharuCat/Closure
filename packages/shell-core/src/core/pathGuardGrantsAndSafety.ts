import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  foldPathForDenyOrKey,
  hasDangerousMacosBundleSegment,
  normalizePathForAllowCompare,
} from '@closure/shared-contracts';
import { isCaseInsensitiveVolumeSync } from '../platform/macosPath';

const MAX_SYMLINK_DEPTH = 16;
const PATH_GUARD_FLIGHT_MEMO_MAX = 512;
const pathGuardFlightMemoStorage = new AsyncLocalStorage<Map<string, string>>();

/**
 * Scope a short-lived canonicalization memo to one async IPC/read flight.
 * Write guards and transient file grants always bypass this memo.
 */
export function runWithPathGuardFlightMemo<T>(fn: () => T): T {
  if (pathGuardFlightMemoStorage.getStore()) return fn();
  return pathGuardFlightMemoStorage.run(new Map<string, string>(), fn);
}

export function invalidatePathGuardFlightMemo(): void {
  pathGuardFlightMemoStorage.getStore()?.clear();
}

export interface RealResolveOptions {
  readonly bypassFlightMemo?: boolean;
}

export const isWinHostNonPosix = (p: string): boolean => path.sep === '\\' && !p.startsWith('/');
export const pathOpsFor = (p: string) =>
  process.platform === 'win32' || isWinHostNonPosix(p) ? path : path.posix;
export const stripPosixTrailingSlash = (p: string): string => {
  const collapsed = p.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/u, '') || '/' : collapsed;
};

export function prefixWithSep(normalizedBase: string): string {
  return normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`;
}

/** Resolve symlinks (including dangling ones) before scope checks. */
export function realResolve(target: string, depth = 0, options?: RealResolveOptions): string {
  const ops = pathOpsFor(target);
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Too many levels of symbolic links: ${ops.resolve(target)}`);
  }
  const resolvedInput = ops.resolve(target);
  const memo =
    depth === 0 && !options?.bypassFlightMemo ? pathGuardFlightMemoStorage.getStore() : undefined;
  const memoKey = memo ? `${process.platform}\0${resolvedInput}` : '';
  if (memo) {
    const hit = memo.get(memoKey);
    if (hit !== undefined) return hit;
  }
  let current = resolvedInput;
  const tail: string[] = [];
  for (;;) {
    if (path.sep === '\\' && current === '/') return resolvedInput;
    try {
      // sync-fs-allow: moved-security-guard
      const real = realpathSync.native(current);
      const out = tail.length > 0 ? ops.join(real, ...tail.reverse()) : real;
      if (memo && memo.size < PATH_GUARD_FLIGHT_MEMO_MAX) memo.set(memoKey, out);
      return out;
    } catch {
      try {
        // sync-fs-allow: moved-security-guard
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          // sync-fs-allow: moved-security-guard
          const linkTarget = readlinkSync(current);
          const resolvedLink = ops.isAbsolute(linkTarget)
            ? linkTarget
            : ops.resolve(ops.dirname(current), linkTarget);
          const next = tail.length > 0 ? ops.join(resolvedLink, ...tail.reverse()) : resolvedLink;
          const out = realResolve(next, depth + 1, options);
          if (memo && memo.size < PATH_GUARD_FLIGHT_MEMO_MAX) memo.set(memoKey, out);
          return out;
        }
      } catch {
        // current genuinely does not exist on disk yet — keep walking up
      }
      const parent = ops.dirname(current);
      if (parent === current) {
        if (memo && memo.size < PATH_GUARD_FLIGHT_MEMO_MAX) memo.set(memoKey, resolvedInput);
        return resolvedInput; // reached root, nothing existed
      }
      tail.push(ops.basename(current));
      current = parent;
    }
  }
}

export function normalizeForCompare(value: string): string {
  const platform = process.platform;
  const ci = platform === 'win32' || (platform === 'darwin' && isCaseInsensitiveVolumeSync(value));
  if (platform === 'win32' || isWinHostNonPosix(value)) {
    return normalizePathForAllowCompare(value, { platform, caseInsensitiveVolume: ci });
  }
  // On POSIX, backslashes are literal filename characters, never path separators.
  const nfc = stripPosixTrailingSlash(value.normalize('NFC'));
  return ci ? nfc.toLowerCase() : nfc;
}

/** Purpose-scoped realpath identity: exact bytes on Linux, case-folded on Windows, volume-aware on macOS. */
export function exactGrantPathKey(realPath: string): string {
  const normalized = pathOpsFor(realPath).resolve(realPath);
  if (process.platform === 'win32')
    return normalized.replace(/\\/g, '/').replace(/\/+$/u, '').toLowerCase();
  if (process.platform === 'darwin') return normalizeForCompare(normalized);
  return isWinHostNonPosix(normalized)
    ? normalized.replace(/\\/g, '/').replace(/\/+$/u, '')
    : stripPosixTrailingSlash(normalized);
}

/** Lexical project registry key: resolve + platform fold (no realpath). */
export function normalizeProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath));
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

  for (const prefix of UNIX_SYSTEM_SENSITIVE_PREFIXES) {
    if (unixTarget === prefix || unixTarget.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/* ── Transient File Handle Grants (M-P1-03) ───────────────────────────────── */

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
  const resolved = realResolve(filePath, 0, { bypassFlightMemo: true });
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
    const expectedNorm = normalizeForCompare(
      realResolve(opts.expectedPath, 0, { bypassFlightMemo: true }),
    );
    if (normalizeForCompare(entry.filePath) !== expectedNorm) {
      throw new Error(`Transient file grant path mismatch: ${grantId}`);
    }
  }
  entry.remainingUses -= 1;
  if (entry.remainingUses <= 0) transientGrants.delete(grantId);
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
    realTarget = realResolve(filePath, 0, { bypassFlightMemo: true });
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
