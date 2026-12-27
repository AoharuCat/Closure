/**
 * Stat-verified, Fail-Closed readonly LRU cache for `projectShardedReader.ts`.
 *
 * Guarantees:
 * - Zero Electron imports (headless `storage-engine` package).
 * - Checks Tier-0 `projectDocumentCache` (`rawParsed`) first when safe, then a dedicated
 *   stat-verified LRU covering monolithic `project.yaml` AND v2 `canon/*.yaml` shards.
 * - Verifies `dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`, `nlink === 1n`, non-symlink,
 *   and a 100ms racy-write guard on `project.yaml`, its parent dir, `canon/` dir, and
 *   every `CANON_SHARD_NAMES` shard (including absent shards remaining `ENOENT`).
 * - Deep-freezes cached records so callers can never mutate shared state.
 */
import { lstatSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { deepFreezeValue } from '../fs/nativeProjectDocumentCache';
import { canonicalizeFsPath } from './corruptRecovery';
import {
  CANON_DIR_NAME,
  CANON_SHARD_NAMES,
  resolveCanonShardPath,
  type CanonShardName,
} from './projectCanonShards';
import {
  readCachedRawProjectYamlWithSha,
  registerProjectDocumentCacheInvalidator,
} from './projectDocumentCache';

export const SHARDED_READONLY_CACHE_MAX = 32;
export const SHARDED_READONLY_RACY_WRITE_GUARD_MS = 100;

interface FileStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface DirStatIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface ProjectShardedDiskStats {
  readonly dir: DirStatIdentity;
  readonly root: FileStatIdentity;
  readonly canonDir: DirStatIdentity | 'absent';
  readonly shards: Readonly<Record<CanonShardName, FileStatIdentity | 'absent'>>;
}

interface ShardedReadonlyCacheEntry {
  readonly stats: ProjectShardedDiskStats;
  readonly isSharded: boolean;
  readonly requireUtf8: boolean;
  readonly decodeNonUtf8: boolean;
  readonly doc: Readonly<Record<string, unknown>>;
}

const shardedReadonlyCache = new Map<string, ShardedReadonlyCacheEntry>();
let cacheHits = 0;
let cacheMisses = 0;

export function getProjectShardedReadonlyCacheStats(): {
  hits: number;
  misses: number;
  size: number;
} {
  return { hits: cacheHits, misses: cacheMisses, size: shardedReadonlyCache.size };
}

export function resetProjectShardedReadonlyCacheStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

export function invalidateProjectShardedReadonlyCache(projectPath?: string): void {
  if (!projectPath) {
    shardedReadonlyCache.clear();
    return;
  }
  const target = projectPath.endsWith('project.yaml')
    ? path.resolve(projectPath)
    : path.join(path.resolve(projectPath), 'project.yaml');
  shardedReadonlyCache.delete(canonicalizeFsPath(target));
}

registerProjectDocumentCacheInvalidator(invalidateProjectShardedReadonlyCache);

function isWithinRacyWriteGuard(mtimeNs: bigint, nowMs: number): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= SHARDED_READONLY_RACY_WRITE_GUARD_MS;
}

function statFileForCache(filePath: string, nowMs: number): FileStatIdentity | 'absent' | null {
  try {
    // sync-fs-allow: sharded-project-read
    const st: BigIntStats = lstatSync(filePath, { bigint: true });
    if (
      st.isSymbolicLink() ||
      !st.isFile() ||
      st.nlink !== 1n ||
      st.ino === 0n ||
      isWithinRacyWriteGuard(st.mtimeNs, nowMs)
    ) {
      return null;
    }
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    return null;
  }
}

function statDirForCache(dirPath: string): DirStatIdentity | 'absent' | null {
  try {
    // sync-fs-allow: sharded-project-read
    const st: BigIntStats = lstatSync(dirPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory() || st.ino === 0n) {
      return null;
    }
    return { dev: st.dev, ino: st.ino };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    return null;
  }
}

function sameFileIdentity(a: FileStatIdentity | 'absent', b: FileStatIdentity | 'absent'): boolean {
  if (a === 'absent' || b === 'absent') return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function sameDirIdentity(a: DirStatIdentity | 'absent', b: DirStatIdentity | 'absent'): boolean {
  if (a === 'absent' || b === 'absent') return a === b;
  return a.dev === b.dev && a.ino === b.ino;
}

function captureDiskStats(projectPath: string): ProjectShardedDiskStats | null {
  const nowMs = Date.now();
  const dir = statDirForCache(projectPath);
  if (dir === null || dir === 'absent') return null;
  const root = statFileForCache(path.join(projectPath, 'project.yaml'), nowMs);
  if (root === null || root === 'absent') return null;
  const canonDir = statDirForCache(path.join(projectPath, CANON_DIR_NAME));
  if (canonDir === null) return null;
  const shards = {} as Record<CanonShardName, FileStatIdentity | 'absent'>;
  for (const shardName of CANON_SHARD_NAMES) {
    if (canonDir === 'absent') {
      shards[shardName] = 'absent';
      continue;
    }
    const st = statFileForCache(resolveCanonShardPath(projectPath, shardName), nowMs);
    if (st === null) return null;
    shards[shardName] = st;
  }
  return { dir, root, canonDir, shards };
}

function verifyDiskStats(
  projectPath: string,
  expected: ProjectShardedDiskStats,
  isSharded: boolean,
  assertPath?: (filePath: string) => void,
): boolean {
  const nowMs = Date.now();
  const dir = statDirForCache(projectPath);
  if (dir === null || dir === 'absent' || !sameDirIdentity(dir, expected.dir)) return false;
  const rootPath = path.join(projectPath, 'project.yaml');
  assertPath?.(rootPath);
  const root = statFileForCache(rootPath, nowMs);
  if (root === null || root === 'absent' || !sameFileIdentity(root, expected.root)) return false;
  if (!isSharded) return true;
  const canonDir = statDirForCache(path.join(projectPath, CANON_DIR_NAME));
  if (canonDir === null || !sameDirIdentity(canonDir, expected.canonDir)) return false;
  for (const shardName of CANON_SHARD_NAMES) {
    const shardPath = resolveCanonShardPath(projectPath, shardName);
    assertPath?.(shardPath);
    const st = statFileForCache(shardPath, nowMs);
    if (st === null || !sameFileIdentity(st, expected.shards[shardName])) return false;
  }
  return true;
}

export interface ShardedReadonlyReadOptions {
  readonly assertPath?: (filePath: string) => void;
  readonly requireUtf8?: boolean;
  readonly decodeNonUtf8?: boolean;
  readonly throwOnError?: boolean;
  readonly throwOnMissing?: boolean;
}

export function readShardedRecordWithReadonlyCache(
  projectPath: string,
  options: ShardedReadonlyReadOptions | undefined,
  readFresh: () => { readonly doc: Record<string, unknown>; readonly isSharded: boolean } | null,
): Readonly<Record<string, unknown>> | null {
  const resolvedProject = path.resolve(projectPath);
  const rootPath = path.join(resolvedProject, 'project.yaml');
  const key = canonicalizeFsPath(rootPath);
  const requireUtf8 = options?.requireUtf8 === true;
  const decodeNonUtf8 = options?.decodeNonUtf8 === true;

  // 1. Check dedicated stat-verified sharded readonly cache.
  const cached = shardedReadonlyCache.get(key);
  if (cached) {
    const optionsCompatible =
      (!requireUtf8 || cached.requireUtf8) && cached.decodeNonUtf8 === decodeNonUtf8;
    let verified = false;
    if (optionsCompatible) {
      try {
        verified = verifyDiskStats(
          resolvedProject,
          cached.stats,
          cached.isSharded,
          options?.assertPath,
        );
      } catch (err) {
        if (options?.throwOnError) throw err;
        verified = false;
      }
    }
    if (verified) {
      shardedReadonlyCache.delete(key);
      shardedReadonlyCache.set(key, cached);
      cacheHits += 1;
      return cached.doc;
    }
    shardedReadonlyCache.delete(key);
  }

  // 2. Fast Tier-0 hit from `projectDocumentCache` (strict UTF-8 + stat/shard/racy verified).
  if (!options?.assertPath && !options?.throwOnError && !options?.throwOnMissing) {
    const tier0 = readCachedRawProjectYamlWithSha(resolvedProject);
    if (tier0) {
      cacheHits += 1;
      return tier0.doc;
    }
  }

  // 3. Cache miss: capture pre-read disk stats, read fresh, post-verify before caching.
  cacheMisses += 1;
  const preStats = captureDiskStats(resolvedProject);
  const fresh = readFresh();
  if (!fresh) return null;
  const frozenDoc = deepFreezeValue(fresh.doc);
  if (preStats && verifyDiskStats(resolvedProject, preStats, fresh.isSharded)) {
    shardedReadonlyCache.delete(key);
    if (shardedReadonlyCache.size >= SHARDED_READONLY_CACHE_MAX) {
      const oldest = shardedReadonlyCache.keys().next().value;
      if (oldest !== undefined) shardedReadonlyCache.delete(oldest);
    }
    shardedReadonlyCache.set(key, {
      stats: preStats,
      isSharded: fresh.isSharded,
      requireUtf8,
      decodeNonUtf8,
      doc: frozenDoc,
    });
  }
  return frozenDoc;
}
