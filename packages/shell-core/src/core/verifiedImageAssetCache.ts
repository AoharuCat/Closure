import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from './pathGuard';

export const VERIFIED_IMAGE_ASSET_CACHE_MAX = 256;
export const VERIFIED_IMAGE_ASSET_RACY_GUARD_MS = 100;
const DEFAULT_MAX_IMAGE_ASSET_BYTES = 10 * 1024 * 1024;

export interface VerifiedImageAssetExpectation {
  readonly assetId: string;
  readonly version: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly maxBytes?: number;
}

interface VerifiedImageAssetEntry {
  readonly assetId: string;
  readonly version: number;
  readonly sha256: string;
  readonly mimeType: string;
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

const verifiedImageCache = new Map<string, VerifiedImageAssetEntry>();
const stats = { hits: 0, misses: 0 };

export function getVerifiedImageAssetCacheStats(): { hits: number; misses: number } {
  return { ...stats };
}

export function resetVerifiedImageAssetCacheStats(): void {
  stats.hits = 0;
  stats.misses = 0;
}

export function invalidateVerifiedImageAssetCache(projectPath?: string): void {
  if (projectPath === undefined) {
    verifiedImageCache.clear();
    return;
  }
  const prefixes = new Set<string>();
  const addPrefix = (dir: string): void => {
    const folded = foldPathForDenyOrKey(dir);
    prefixes.add(folded.endsWith('/') ? folded : `${folded}/`);
  };
  const resolved = path.resolve(projectPath);
  addPrefix(resolved);
  try {
    // sync-fs-allow: moved-security-guard
    addPrefix(realpathSync.native(resolved));
  } catch {
    // Best-effort eviction.
  }
  for (const key of verifiedImageCache.keys()) {
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) {
        verifiedImageCache.delete(key);
        break;
      }
    }
  }
}

function isWithinRacyGuard(mtimeNs: bigint, nowMs = Date.now()): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= VERIFIED_IMAGE_ASSET_RACY_GUARD_MS;
}

function sameFileStat(
  a: BigIntStats,
  b: Pick<VerifiedImageAssetEntry, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs'>,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function assertOrdinaryRelativeImagePath(
  projectPath: string,
  relativePath: string,
): { readonly absFile: string; readonly canonicalFile: string } {
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new Error('image-asset/relative-source-required');
  }
  const resolvedProject = path.resolve(projectPath);
  const absFile = path.resolve(resolvedProject, relativePath);
  assertSafePath(resolvedProject);
  assertWithinProject(resolvedProject, absFile);
  const relPath = path.relative(resolvedProject, absFile);
  let current = resolvedProject;
  for (const part of relPath.split(path.sep)) {
    current = path.join(current, part);
    // sync-fs-allow: moved-security-guard
    const st = lstatSync(current);
    if (st.isSymbolicLink() || (current !== absFile && !st.isDirectory())) {
      throw new Error('image-asset/nonordinary-source');
    }
  }
  // sync-fs-allow: moved-security-guard
  const realProject = realpathSync.native(resolvedProject);
  return { absFile, canonicalFile: path.join(realProject, relPath) };
}

/**
 * Stat-verified, Fail-Closed verification cache for managed image assets.
 * Enforces non-symlink path segments, `nlink === 1n`, byte bounds, and a 100ms
 * racy-write guard so steady-state avatar queries skip duplicate disk reads and
 * synchronous `nativeImage.createFromBuffer` pixel decodes.
 */
export function verifyManagedImageAssetWithCache(
  projectPath: string,
  relativePath: string,
  expected: VerifiedImageAssetExpectation,
  verifyCold: () => void,
): { readonly cached: boolean } {
  const { absFile, canonicalFile } = assertOrdinaryRelativeImagePath(projectPath, relativePath);
  const maxBytes = BigInt(expected.maxBytes ?? DEFAULT_MAX_IMAGE_ASSET_BYTES);
  // sync-fs-allow: moved-security-guard
  const dirStat = lstatSync(path.dirname(absFile), { bigint: true });
  // sync-fs-allow: moved-security-guard
  const preStat = lstatSync(absFile, { bigint: true });
  if (
    dirStat.isSymbolicLink() ||
    !dirStat.isDirectory() ||
    dirStat.ino === 0n ||
    preStat.isSymbolicLink() ||
    !preStat.isFile() ||
    preStat.nlink !== 1n ||
    preStat.ino === 0n ||
    preStat.size <= 0n ||
    preStat.size > maxBytes
  ) {
    throw new Error('image-asset/source-byte-bound-or-kind');
  }

  const key = foldPathForDenyOrKey(canonicalFile);
  const nowMs = Date.now();
  const cached = verifiedImageCache.get(key);
  if (
    cached &&
    !isWithinRacyGuard(preStat.mtimeNs, nowMs) &&
    cached.assetId === expected.assetId &&
    cached.version === expected.version &&
    cached.sha256 === expected.sha256 &&
    cached.mimeType === expected.mimeType &&
    cached.dirDev === dirStat.dev &&
    cached.dirIno === dirStat.ino &&
    sameFileStat(preStat, cached)
  ) {
    verifiedImageCache.delete(key);
    verifiedImageCache.set(key, cached);
    stats.hits += 1;
    return { cached: true };
  }

  verifiedImageCache.delete(key);
  stats.misses += 1;
  verifyCold();

  // Post-verify file identity did not mutate or get replaced during cold verification.
  // sync-fs-allow: moved-security-guard
  const postDirStat = lstatSync(path.dirname(absFile), { bigint: true });
  // sync-fs-allow: moved-security-guard
  const postStat = lstatSync(absFile, { bigint: true });
  if (
    postDirStat.isSymbolicLink() ||
    !postDirStat.isDirectory() ||
    postDirStat.dev !== dirStat.dev ||
    postDirStat.ino !== dirStat.ino ||
    postStat.isSymbolicLink() ||
    !postStat.isFile() ||
    postStat.nlink !== 1n ||
    !sameFileStat(postStat, preStat)
  ) {
    throw new Error('image-asset/source-changed-during-read');
  }

  if (!isWithinRacyGuard(postStat.mtimeNs)) {
    if (verifiedImageCache.size >= VERIFIED_IMAGE_ASSET_CACHE_MAX) {
      const oldest = verifiedImageCache.keys().next().value;
      if (oldest !== undefined) verifiedImageCache.delete(oldest);
    }
    verifiedImageCache.set(key, {
      assetId: expected.assetId,
      version: expected.version,
      sha256: expected.sha256,
      mimeType: expected.mimeType,
      dirDev: postDirStat.dev,
      dirIno: postDirStat.ino,
      dev: postStat.dev,
      ino: postStat.ino,
      size: postStat.size,
      mtimeNs: postStat.mtimeNs,
      ctimeNs: postStat.ctimeNs,
    });
  }
  return { cached: false };
}
