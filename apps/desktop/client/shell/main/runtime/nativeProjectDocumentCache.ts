import { isUtf8 } from 'node:buffer';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { foldPathForDenyOrKey, type PiNativeConsumedFileState } from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '../ipc/pathGuard';
import { BYTE_LIMIT, readNativeConsumedFile } from './nativeConsumedFiles';

export const NATIVE_DOC_CACHE_MAX = 16;
/**
 * 100ms racy-write guard window (covers Windows NTFS ~15.6ms file clock ticks).
 * Files modified within this window are NEVER served from or stored into the
 * stat-verified readonly cache so same-tick, same-length overwrites cannot poison it.
 */
export const NATIVE_DOC_RACY_WRITE_GUARD_MS = 100;

export interface CachedNativeProjectDocResult {
  readonly doc: Record<string, unknown>;
  readonly source: PiNativeConsumedFileState;
  readonly sha256: string;
}

export interface VerifiedProjectYamlStat {
  readonly cacheKey: string;
  readonly resolvedProject: string;
  readonly physical: string;
  readonly filePath: string;
  readonly dirStat: BigIntStats;
  readonly fileStat: BigIntStats;
}

interface NativeProjectDocCacheEntry {
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly value: CachedNativeProjectDocResult;
}

const nativeProjectDocCache = new Map<string, NativeProjectDocCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

export function getNativeProjectDocumentCacheStats(): { hits: number; misses: number } {
  return { hits: cacheHits, misses: cacheMisses };
}

export function resetNativeProjectDocumentCacheStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

export function invalidateNativeProjectDocumentCache(projectPath?: string): void {
  if (projectPath === undefined) {
    nativeProjectDocCache.clear();
    return;
  }
  const resolved = path.resolve(projectPath);
  nativeProjectDocCache.delete(foldPathForDenyOrKey(resolved));
  try {
    nativeProjectDocCache.delete(foldPathForDenyOrKey(realpathSync.native(resolved)));
  } catch {
    // Path may already be removed; best-effort eviction.
  }
}

export function deepFreezeValue<T>(root: T): T {
  if (root === null || typeof root !== 'object') return root;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== 'object' || Object.isFrozen(current)) continue;
    Object.freeze(current);
    const values = Array.isArray(current)
      ? current
      : Object.values(current as Record<string, unknown>);
    for (let i = 0; i < values.length; i += 1) {
      const child = values[i];
      if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
        stack.push(child);
      }
    }
  }
  return root;
}

export function isWithinRacyWriteGuard(mtimeNs: bigint, nowMs = Date.now()): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= NATIVE_DOC_RACY_WRITE_GUARD_MS;
}

export function sameBigIntFileStat(
  a: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  },
  b: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  },
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * Verify directory + `project.yaml` stat invariants for safe readonly cache lookup.
 * Returns `null` for symlinks, hardlinks (`nlink !== 1`), zero inodes, oversized files,
 * missing paths, or anything inside the 100ms racy-write guard window.
 */
export function verifyProjectYamlStatForCache(
  projectPath: string,
  requireSafePath = false,
): VerifiedProjectYamlStat | null {
  try {
    if (requireSafePath) assertSafePath(projectPath);
    const resolvedProject = path.resolve(projectPath);
    const physical = realpathSync.native(resolvedProject);
    const filePath = path.join(physical, 'project.yaml');
    assertWithinProject(physical, filePath);
    const resolvedDirStat = lstatSync(resolvedProject, { bigint: true });
    if (resolvedDirStat.isSymbolicLink() || !resolvedDirStat.isDirectory()) return null;
    const dirStat = lstatSync(physical, { bigint: true });
    const fileStat = lstatSync(filePath, { bigint: true });
    if (
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory() ||
      dirStat.ino === 0n ||
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.nlink !== 1n ||
      fileStat.ino === 0n ||
      fileStat.size > BigInt(BYTE_LIMIT)
    ) {
      return null;
    }
    if (isWithinRacyWriteGuard(fileStat.mtimeNs)) return null;
    if (realpathSync.native(resolvedProject) !== physical) return null;
    return {
      cacheKey: foldPathForDenyOrKey(physical),
      resolvedProject,
      physical,
      filePath,
      dirStat,
      fileStat,
    };
  } catch {
    return null;
  }
}

/** Direct uncached bounded read of `project.yaml`; reuses `read.source.sha256` without double hashing. */
export function readNativeProjectDocumentFresh(
  projectPath: string,
  options?: { readonly requireSafePath?: boolean },
): CachedNativeProjectDocResult {
  if (options?.requireSafePath) assertSafePath(projectPath);
  const resolvedProject = path.resolve(projectPath);
  const physical = options?.requireSafePath ? realpathSync.native(resolvedProject) : projectPath;
  const projectFile = path.join(physical, 'project.yaml');
  if (options?.requireSafePath) assertWithinProject(physical, projectFile);
  const read = readNativeConsumedFile(projectFile, physical);
  const bytes = read.bytes;
  if (bytes === null || read.source.sha256 === null) throw new Error('project document absent');
  if (options?.requireSafePath) {
    if (
      realpathSync.native(resolvedProject) !== physical ||
      realpathSync.native(physical) !== physical
    ) {
      throw new Error('project directory redirected');
    }
    assertSafePath(projectPath);
    assertWithinProject(physical, projectFile);
  }
  if (!isUtf8(bytes)) throw new Error('project document is not UTF-8');
  const doc = yaml.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('project document invalid');
  }
  return {
    doc: doc as Record<string, unknown>,
    sha256: read.source.sha256,
    source: read.source,
  };
}

/**
 * Stat-verified + 100ms racy-guard readonly LRU cache for `project.yaml`.
 * Always returns deep-frozen `{ doc, sha256, source }` so callers cannot mutate shared state.
 * Any stat mismatch, symlink/hardlink, zero inode, or hot racy-window write falls through
 * directly to `readNativeProjectDocumentFresh` (`readNativeConsumedFile`).
 */
export function readNativeProjectDocumentCached(
  projectPath: string,
  options?: { readonly requireSafePath?: boolean },
): CachedNativeProjectDocResult {
  const requireSafePath = options?.requireSafePath === true;
  const verified = verifyProjectYamlStatForCache(projectPath, requireSafePath);
  if (verified) {
    const cached = nativeProjectDocCache.get(verified.cacheKey);
    if (cached) {
      if (
        cached.dirDev === verified.dirStat.dev &&
        cached.dirIno === verified.dirStat.ino &&
        sameBigIntFileStat(verified.fileStat, cached)
      ) {
        nativeProjectDocCache.delete(verified.cacheKey);
        nativeProjectDocCache.set(verified.cacheKey, cached);
        cacheHits += 1;
        return cached.value;
      }
      nativeProjectDocCache.delete(verified.cacheKey);
    }
  } else {
    invalidateNativeProjectDocumentCache(projectPath);
  }

  cacheMisses += 1;
  const fresh = readNativeProjectDocumentFresh(projectPath, options);
  const frozen: CachedNativeProjectDocResult = Object.freeze({
    doc: deepFreezeValue(fresh.doc),
    sha256: fresh.sha256,
    source: deepFreezeValue(fresh.source),
  });

  const fp = fresh.source.fingerprint;
  if (fp) {
    try {
      const postVerified = verifyProjectYamlStatForCache(projectPath, requireSafePath);
      if (
        postVerified &&
        sameBigIntFileStat(postVerified.fileStat, {
          dev: BigInt(fp.dev),
          ino: BigInt(fp.ino),
          size: BigInt(fp.size),
          mtimeNs: BigInt(fp.mtimeNs),
          ctimeNs: BigInt(fp.ctimeNs),
        })
      ) {
        nativeProjectDocCache.delete(postVerified.cacheKey);
        if (nativeProjectDocCache.size >= NATIVE_DOC_CACHE_MAX) {
          const oldest = nativeProjectDocCache.keys().next().value;
          if (oldest !== undefined) nativeProjectDocCache.delete(oldest);
        }
        nativeProjectDocCache.set(postVerified.cacheKey, {
          dirDev: postVerified.dirStat.dev,
          dirIno: postVerified.dirStat.ino,
          dev: postVerified.fileStat.dev,
          ino: postVerified.fileStat.ino,
          size: postVerified.fileStat.size,
          mtimeNs: postVerified.fileStat.mtimeNs,
          ctimeNs: postVerified.fileStat.ctimeNs,
          value: frozen,
        });
      }
    } catch {
      // Best-effort cache population; never affect read correctness.
    }
  }
  return frozen;
}
