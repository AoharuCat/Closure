import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { foldPathForDenyOrKey, type PiNativeConsumedFileState } from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  CANON_DIR_NAME,
  CANON_SHARD_NAMES,
  assembleShardedProjectSync,
  isShardedProjectRecord,
  resolveCanonShardPath,
  type CanonShardName,
} from '../sync/projectCanonShards';
import { BYTE_LIMIT, readNativeConsumedFile } from './nativeConsumedFiles';

export const NATIVE_DOC_CACHE_MAX = 16;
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

interface BigIntFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

type ConsumedFingerprint = NonNullable<PiNativeConsumedFileState['fingerprint']>;

interface NativeProjectDocCacheEntry extends BigIntFileIdentity {
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly isSharded: boolean;
  readonly canonDirDev?: bigint;
  readonly canonDirIno?: bigint;
  readonly shardStats?: Partial<Record<CanonShardName, BigIntFileIdentity>>;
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
    // sync-fs-allow: moved-stat-cache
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

export function sameBigIntFileStat(a: BigIntFileIdentity, b: BigIntFileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function verifyProjectYamlStatForCache(
  projectPath: string,
  requireSafePath = false,
): VerifiedProjectYamlStat | null {
  try {
    if (requireSafePath) assertSafePath(projectPath);
    const resolvedProject = path.resolve(projectPath);
    // sync-fs-allow: moved-stat-cache
    const physical = realpathSync.native(resolvedProject);
    const filePath = path.join(physical, 'project.yaml');
    assertWithinProject(physical, filePath);
    // sync-fs-allow: moved-stat-cache
    const resolvedDirStat = lstatSync(resolvedProject, { bigint: true });
    if (resolvedDirStat.isSymbolicLink() || !resolvedDirStat.isDirectory()) return null;
    // sync-fs-allow: moved-stat-cache
    const dirStat = lstatSync(physical, { bigint: true });
    // sync-fs-allow: moved-stat-cache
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
    // sync-fs-allow: moved-stat-cache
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

interface FreshNativeProjectDocInternal {
  readonly result: CachedNativeProjectDocResult;
  readonly rootFingerprint: ConsumedFingerprint | null;
  readonly isSharded: boolean;
  readonly shardFingerprints?: Partial<Record<CanonShardName, ConsumedFingerprint>>;
}
function compositeShardedFingerprint(
  root: ConsumedFingerprint | null,
  shards: Partial<Record<CanonShardName, ConsumedFingerprint>>,
): ConsumedFingerprint | null {
  if (!root) return null;
  const h = (tag: 'm' | 'c') => {
    const dig = createHash('sha256').update(
      `${root.dev}:${root.ino}:${root.size}:${root.mtimeNs}:${root.ctimeNs}`,
    );
    for (const s of CANON_SHARD_NAMES) {
      const f = shards[s];
      dig.update(`|${s}:${f ? `${f.dev}:${f.ino}:${f.size}:${f.mtimeNs}:${f.ctimeNs}` : '-'}`);
    }
    return BigInt(`0x${dig.update(tag).digest('hex').slice(0, 15)}`).toString();
  };
  let size = BigInt(root.size);
  for (const s of CANON_SHARD_NAMES) if (shards[s]) size += BigInt(shards[s]!.size);
  return { dev: root.dev, ino: root.ino, size: size.toString(), mtimeNs: h('m'), ctimeNs: h('c') };
}

function fingerprintToBigIntIdentity(fp: ConsumedFingerprint): BigIntFileIdentity {
  return {
    dev: BigInt(fp.dev),
    ino: BigInt(fp.ino),
    size: BigInt(fp.size),
    mtimeNs: BigInt(fp.mtimeNs),
    ctimeNs: BigInt(fp.ctimeNs),
  };
}

function verifyShardedCacheEntry(
  physical: string,
  cached: NativeProjectDocCacheEntry,
  requireSafePath: boolean,
): boolean {
  if (cached.canonDirDev === undefined || cached.canonDirIno === undefined) return false;
  try {
    const canonDir = path.join(physical, CANON_DIR_NAME);
    if (requireSafePath) assertWithinProject(physical, canonDir);
    // sync-fs-allow: moved-stat-cache
    const canonDirStat = lstatSync(canonDir, { bigint: true });
    if (
      canonDirStat.isSymbolicLink() ||
      !canonDirStat.isDirectory() ||
      canonDirStat.ino === 0n ||
      canonDirStat.dev !== cached.canonDirDev ||
      canonDirStat.ino !== cached.canonDirIno
    ) {
      return false;
    }
    for (const shardName of CANON_SHARD_NAMES) {
      const shardPath = resolveCanonShardPath(physical, shardName);
      if (requireSafePath) assertWithinProject(physical, shardPath);
      const expected = cached.shardStats?.[shardName];
      if (!expected) {
        try {
          // sync-fs-allow: moved-stat-cache
          lstatSync(shardPath, { bigint: true });
          return false;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return false;
        }
      }
      // sync-fs-allow: moved-stat-cache
      const stat = lstatSync(shardPath, { bigint: true });
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.ino === 0n ||
        stat.size > BigInt(BYTE_LIMIT) ||
        isWithinRacyWriteGuard(stat.mtimeNs) ||
        !sameBigIntFileStat(stat, expected)
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function captureVerifiedShardStats(
  physical: string,
  shardFingerprints: Partial<Record<CanonShardName, ConsumedFingerprint>>,
  requireSafePath: boolean,
): {
  readonly canonDirDev: bigint;
  readonly canonDirIno: bigint;
  readonly shardStats: Partial<Record<CanonShardName, BigIntFileIdentity>>;
} | null {
  try {
    const canonDir = path.join(physical, CANON_DIR_NAME);
    if (requireSafePath) assertWithinProject(physical, canonDir);
    // sync-fs-allow: moved-stat-cache
    const canonDirStat = lstatSync(canonDir, { bigint: true });
    if (canonDirStat.isSymbolicLink() || !canonDirStat.isDirectory() || canonDirStat.ino === 0n) {
      return null;
    }
    const shardStats: Partial<Record<CanonShardName, BigIntFileIdentity>> = {};
    for (const shardName of CANON_SHARD_NAMES) {
      const shardPath = resolveCanonShardPath(physical, shardName);
      if (requireSafePath) assertWithinProject(physical, shardPath);
      const shardFp = shardFingerprints[shardName];
      if (!shardFp) {
        try {
          // sync-fs-allow: moved-stat-cache
          lstatSync(shardPath, { bigint: true });
          return null;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return null;
        }
      }
      // sync-fs-allow: moved-stat-cache
      const stat = lstatSync(shardPath, { bigint: true });
      const expected = fingerprintToBigIntIdentity(shardFp);
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.ino === 0n ||
        stat.size > BigInt(BYTE_LIMIT) ||
        isWithinRacyWriteGuard(stat.mtimeNs) ||
        !sameBigIntFileStat(stat, expected)
      ) {
        return null;
      }
      shardStats[shardName] = expected;
    }
    return {
      canonDirDev: canonDirStat.dev,
      canonDirIno: canonDirStat.ino,
      shardStats,
    };
  } catch {
    return null;
  }
}

function readNativeProjectDocumentFreshInternal(
  projectPath: string,
  options?: { readonly requireSafePath?: boolean },
): FreshNativeProjectDocInternal {
  if (options?.requireSafePath) assertSafePath(projectPath);
  const resolvedProject = path.resolve(projectPath);
  // sync-fs-allow: moved-stat-cache
  const physical = options?.requireSafePath ? realpathSync.native(resolvedProject) : projectPath;
  const projectFile = path.join(physical, 'project.yaml');
  if (options?.requireSafePath) assertWithinProject(physical, projectFile);
  const read = readNativeConsumedFile(projectFile, physical);
  const bytes = read.bytes;
  if (bytes === null || read.source.sha256 === null) throw new Error('project document absent');
  if (options?.requireSafePath) {
    // sync-fs-allow: moved-stat-cache
    if (
      realpathSync.native(resolvedProject) !== physical ||
      // sync-fs-allow: moved-stat-cache
      realpathSync.native(physical) !== physical
    ) {
      throw new Error('project directory redirected');
    }
    assertSafePath(projectPath);
    assertWithinProject(physical, projectFile);
  }
  if (!isUtf8(bytes)) throw new Error('project document is not UTF-8');
  const parsedDoc = yaml.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (parsedDoc === null || typeof parsedDoc !== 'object' || Array.isArray(parsedDoc)) {
    throw new Error('project document invalid');
  }
  const rootRecord = parsedDoc as Record<string, unknown>;
  if (isShardedProjectRecord(rootRecord)) {
    const assembled = assembleShardedProjectSync<ConsumedFingerprint>(
      physical,
      rootRecord,
      read.source.sha256,
      (shardPath) => {
        if (options?.requireSafePath) assertWithinProject(physical, shardPath);
        const shardRead = readNativeConsumedFile(shardPath, physical);
        if (shardRead.bytes === null || shardRead.source.sha256 === null) {
          const err = new Error('canon shard absent') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return {
          rawBuffer: shardRead.bytes,
          cacheStat: shardRead.source.fingerprint,
          isSymlink: false,
        };
      },
    );
    if (!assembled.ok) {
      throw new Error(assembled.error);
    }
    if (options?.requireSafePath) {
      // sync-fs-allow: moved-stat-cache
      if (
        realpathSync.native(resolvedProject) !== physical ||
        // sync-fs-allow: moved-stat-cache
        realpathSync.native(physical) !== physical
      ) {
        throw new Error('project directory redirected');
      }
    }
    return {
      result: {
        doc: assembled.assembled,
        sha256: assembled.compositeSha256,
        source: {
          sha256: assembled.compositeSha256,
          fingerprint: compositeShardedFingerprint(read.source.fingerprint, assembled.shardStats),
        },
      },
      rootFingerprint: read.source.fingerprint,
      isSharded: true,
      shardFingerprints: assembled.shardStats,
    };
  }
  return {
    result: { doc: rootRecord, sha256: read.source.sha256, source: read.source },
    rootFingerprint: read.source.fingerprint,
    isSharded: false,
  };
}

export function readNativeProjectDocumentFresh(
  projectPath: string,
  options?: { readonly requireSafePath?: boolean },
): CachedNativeProjectDocResult {
  return readNativeProjectDocumentFreshInternal(projectPath, options).result;
}

export function readNativeProjectDocumentCached(
  projectPath: string,
  options?: { readonly requireSafePath?: boolean },
): CachedNativeProjectDocResult {
  const requireSafePath = options?.requireSafePath === true;
  const verified = verifyProjectYamlStatForCache(projectPath, requireSafePath);
  if (verified) {
    const cached = nativeProjectDocCache.get(verified.cacheKey);
    if (cached) {
      const rootMatches =
        cached.dirDev === verified.dirStat.dev &&
        cached.dirIno === verified.dirStat.ino &&
        sameBigIntFileStat(verified.fileStat, cached);
      const shardsMatch =
        !cached.isSharded || verifyShardedCacheEntry(verified.physical, cached, requireSafePath);
      if (rootMatches && shardsMatch) {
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
  const freshInternal = readNativeProjectDocumentFreshInternal(projectPath, options);
  const fresh = freshInternal.result;
  const frozen: CachedNativeProjectDocResult = Object.freeze({
    doc: deepFreezeValue(fresh.doc),
    sha256: fresh.sha256,
    source: deepFreezeValue(fresh.source),
  });

  const fp = freshInternal.rootFingerprint;
  if (fp) {
    try {
      const postVerified = verifyProjectYamlStatForCache(projectPath, requireSafePath);
      if (
        postVerified &&
        sameBigIntFileStat(postVerified.fileStat, fingerprintToBigIntIdentity(fp))
      ) {
        let verifiedShards: ReturnType<typeof captureVerifiedShardStats> = null;
        if (freshInternal.isSharded) {
          verifiedShards = captureVerifiedShardStats(
            postVerified.physical,
            freshInternal.shardFingerprints ?? {},
            requireSafePath,
          );
          if (!verifiedShards) {
            return frozen;
          }
        }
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
          isSharded: freshInternal.isSharded,
          ...(verifiedShards
            ? {
                canonDirDev: verifiedShards.canonDirDev,
                canonDirIno: verifiedShards.canonDirIno,
                shardStats: verifiedShards.shardStats,
              }
            : {}),
          value: frozen,
        });
      }
    } catch {
      // Best-effort cache population; never affect read correctness.
    }
  }
  return frozen;
}
