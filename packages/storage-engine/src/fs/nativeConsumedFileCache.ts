import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey, type PiNativeConsumedFileState } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { migratedProjectOperand } from './identityMigrationProof';
import { BYTE_LIMIT, readNativeConsumedFile } from './nativeConsumedFiles';
import {
  deepFreezeValue,
  isWithinRacyWriteGuard,
  sameBigIntFileStat,
} from './nativeProjectDocumentCache';

const CONSUMED_FILE_CACHE_MAX = 512;

export interface CachedConsumedFileMetadata {
  readonly absent: boolean;
  readonly byteLength: number;
  readonly source: PiNativeConsumedFileState;
}

interface VerifiedConsumedFileStat {
  readonly cacheKey: string;
  readonly dirPath: string;
  readonly physicalDir: string;
  readonly dirStat: BigIntStats;
  readonly fileStat: BigIntStats;
}

interface ConsumedFileCacheEntry {
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly value: CachedConsumedFileMetadata;
}

const consumedFileCache = new Map<string, ConsumedFileCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

export function getNativeConsumedFileCacheStats(): { hits: number; misses: number } {
  return { hits: cacheHits, misses: cacheMisses };
}

export function resetNativeConsumedFileCacheStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

export function invalidateNativeConsumedFileCache(filePath?: string): void {
  if (filePath === undefined) {
    consumedFileCache.clear();
    return;
  }
  const resolved = path.resolve(filePath);
  consumedFileCache.delete(foldPathForDenyOrKey(resolved));
  try {
    const dir = path.dirname(resolved);
    // sync-fs-allow: moved-stat-cache
    const physicalDir = realpathSync.native(dir);
    consumedFileCache.delete(foldPathForDenyOrKey(path.join(physicalDir, path.basename(resolved))));
  } catch {
    // Best-effort eviction when path or parent is absent.
  }
}

function verifyConsumedFileStatForCache(
  resolvedPath: string,
):
  | { kind: 'absent' }
  | { kind: 'ok'; verified: VerifiedConsumedFileStat }
  | { kind: 'uncacheable' } {
  let fileStat: BigIntStats;
  try {
    // sync-fs-allow: moved-stat-cache
    fileStat = lstatSync(resolvedPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'uncacheable' };
  }
  if (
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    fileStat.nlink !== 1n ||
    fileStat.ino === 0n ||
    fileStat.size > BigInt(BYTE_LIMIT) ||
    isWithinRacyWriteGuard(fileStat.mtimeNs) ||
    isWithinRacyWriteGuard(fileStat.ctimeNs)
  ) {
    return { kind: 'uncacheable' };
  }
  const dirPath = path.dirname(resolvedPath);
  try {
    // sync-fs-allow: moved-stat-cache
    const dirStat = lstatSync(dirPath, { bigint: true });
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || dirStat.ino === 0n) {
      return { kind: 'uncacheable' };
    }
    // sync-fs-allow: moved-stat-cache
    const physicalDir = realpathSync.native(dirPath);
    // sync-fs-allow: moved-stat-cache
    if (realpathSync.native(dirPath) !== physicalDir) return { kind: 'uncacheable' };
    return {
      kind: 'ok',
      verified: {
        cacheKey: foldPathForDenyOrKey(path.join(physicalDir, path.basename(resolvedPath))),
        dirPath,
        physicalDir,
        dirStat,
        fileStat,
      },
    };
  } catch {
    return { kind: 'uncacheable' };
  }
}

/**
 * Strict Fail-Closed stat-verified cached metadata reader for `readNativeConsumedFile`.
 * Always performs fresh `lstatSync(bigint)` + parent `dirIno` + `nlink=1` + non-symlink
 * + 100ms racy-write guard before serving cached `{ byteLength, source }`.
 */
export function readNativeConsumedFileMetadataCached(
  rawFilePath: string,
  projectPath?: string,
): CachedConsumedFileMetadata {
  let targetPath = rawFilePath;
  if (projectPath !== undefined) {
    assertWithinProject(projectPath, rawFilePath);
    targetPath = migratedProjectOperand(rawFilePath, projectPath);
  }
  const resolvedPath = path.resolve(targetPath);
  const probe = verifyConsumedFileStatForCache(resolvedPath);
  if (probe.kind === 'absent') {
    invalidateNativeConsumedFileCache(resolvedPath);
    return Object.freeze({
      absent: true,
      byteLength: 0,
      source: deepFreezeValue({ sha256: null, fingerprint: null }),
    });
  }
  if (probe.kind === 'ok') {
    const { verified } = probe;
    const cached = consumedFileCache.get(verified.cacheKey);
    if (cached) {
      if (
        cached.dirDev === verified.dirStat.dev &&
        cached.dirIno === verified.dirStat.ino &&
        sameBigIntFileStat(verified.fileStat, cached)
      ) {
        consumedFileCache.delete(verified.cacheKey);
        consumedFileCache.set(verified.cacheKey, cached);
        cacheHits += 1;
        return cached.value;
      }
      consumedFileCache.delete(verified.cacheKey);
    }
  } else {
    invalidateNativeConsumedFileCache(resolvedPath);
  }

  cacheMisses += 1;
  const fresh = readNativeConsumedFile(rawFilePath, projectPath);
  if (fresh.bytes === null || fresh.source.sha256 === null || fresh.source.fingerprint === null) {
    invalidateNativeConsumedFileCache(resolvedPath);
    return Object.freeze({
      absent: true,
      byteLength: 0,
      source: deepFreezeValue(fresh.source),
    });
  }
  const frozen: CachedConsumedFileMetadata = Object.freeze({
    absent: false,
    byteLength: fresh.bytes.length,
    source: deepFreezeValue(fresh.source),
  });
  const fp = fresh.source.fingerprint;
  const postProbe = verifyConsumedFileStatForCache(resolvedPath);
  if (
    postProbe.kind === 'ok' &&
    sameBigIntFileStat(postProbe.verified.fileStat, {
      dev: BigInt(fp.dev),
      ino: BigInt(fp.ino),
      size: BigInt(fp.size),
      mtimeNs: BigInt(fp.mtimeNs),
      ctimeNs: BigInt(fp.ctimeNs),
    })
  ) {
    const { verified } = postProbe;
    consumedFileCache.delete(verified.cacheKey);
    if (consumedFileCache.size >= CONSUMED_FILE_CACHE_MAX) {
      const oldest = consumedFileCache.keys().next().value;
      if (oldest !== undefined) consumedFileCache.delete(oldest);
    }
    consumedFileCache.set(verified.cacheKey, {
      dirDev: verified.dirStat.dev,
      dirIno: verified.dirStat.ino,
      dev: verified.fileStat.dev,
      ino: verified.fileStat.ino,
      size: verified.fileStat.size,
      mtimeNs: verified.fileStat.mtimeNs,
      ctimeNs: verified.fileStat.ctimeNs,
      value: frozen,
    });
  }
  return frozen;
}
