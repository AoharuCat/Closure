import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { z } from 'zod';
import { preserveNarrativeLegacyFields, projectDocumentSchema } from '@closure/shared-contracts';
import YAML from 'yaml';
import { canonicalizeFsPath } from './corruptRecovery';
import { registerExecutionPolicyPorts } from '@closure/shell-core/core/executionPolicyPorts';
import { invalidateChapterTrackCache } from '@closure/shell-core/core/ratingTrackPolicy';
import { deepFreezeValue } from '../fs/nativeProjectDocumentCache';
import {
  CANON_SHARD_NAMES,
  assembleShardedProjectSync,
  isShardedProjectRecord,
  resolveCanonShardPath,
  type CanonShardName,
} from './projectCanonShards';

type ProjectDocument = z.infer<typeof projectDocumentSchema>;

export const PROJECT_FILE = 'project.yaml';
const MAX_PROJECT_DOC_CACHE_ENTRIES = 64;
const RACY_WRITE_GUARD_MS = 100;

export type CacheableProjectFileStat = {
  dirDev: bigint;
  dirIno: bigint;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  mtimeMs: number;
};

export type ParsedProjectDocumentCacheEntry = CacheableProjectFileStat & {
  cachedAtMs: number;
  racyOnCapture: boolean;
  sha256: string;
  /** Raw `project.yaml` SHA-256 (equal to `sha256` for monolithic projects; composite hash differs for sharded). */
  rootSha256?: string;
  document: Readonly<ProjectDocument>;
  rawParsed?: Readonly<Record<string, unknown>>;
  strictValid?: boolean;
  isSharded?: boolean;
  shardStats?: Partial<Record<CanonShardName, CacheableProjectFileStat>>;
  shardShas?: Partial<Record<CanonShardName, string>>;
};

const parsedProjectDocumentCache = new Map<string, ParsedProjectDocumentCacheEntry>();
const cacheInvalidators: Array<(projectPath?: string) => void> = [];
let parsedProjectDocumentCacheHits = 0;
let parsedProjectDocumentCacheMisses = 0;
export const registerProjectDocumentCacheInvalidator = (
  fn: (projectPath?: string) => void,
): void => {
  cacheInvalidators.push(fn);
};
export function recordParsedProjectDocumentCacheHit(): void {
  parsedProjectDocumentCacheHits += 1;
}
export function recordParsedProjectDocumentCacheMiss(): void {
  parsedProjectDocumentCacheMisses += 1;
}
export function deepFreezeObject<T>(root: T): Readonly<T> {
  return deepFreezeValue(root);
}
function projectFileCacheKey(filePath: string): string {
  return canonicalizeFsPath(filePath);
}

type FileIdentityFields = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs'>;

function sameBigIntFileStat(a: FileIdentityFields, b: FileIdentityFields): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/**
 * Atomically read `project.yaml` bytes from a single open file descriptor and verify
 * non-symlink directory/file identity + pre/post `fstatSync(fd)` equality.
 */
export function readProjectFileAtomic(filePath: string): {
  rawBuffer: Buffer;
  cacheStat: CacheableProjectFileStat | null;
  isSymlink: boolean;
} {
  const dirPath = path.dirname(filePath);
  let dirBefore: BigIntStats | null = null;
  let linkBefore: BigIntStats | null = null;
  try {
    dirBefore = lstatSync(dirPath, { bigint: true });
    linkBefore = lstatSync(filePath, { bigint: true });
  } catch {
    // Allow openSync below to surface exact ENOENT/EACCES semantics.
  }

  const fd = openSync(filePath, 'r');
  let fdBefore: BigIntStats;
  let fdAfter: BigIntStats;
  let rawBuffer: Buffer;
  try {
    fdBefore = fstatSync(fd, { bigint: true });
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      total += n;
    }
    rawBuffer = Buffer.concat(chunks, total);
    fdAfter = fstatSync(fd, { bigint: true });
  } finally {
    closeSync(fd);
  }

  let isSymlink = Boolean(dirBefore?.isSymbolicLink() || linkBefore?.isSymbolicLink());
  let cacheStat: CacheableProjectFileStat | null = null;
  try {
    const dirAfter = lstatSync(dirPath, { bigint: true });
    const linkAfter = lstatSync(filePath, { bigint: true });
    if (dirAfter.isSymbolicLink() || linkAfter.isSymbolicLink()) {
      isSymlink = true;
    } else if (
      dirBefore !== null &&
      linkBefore !== null &&
      !dirBefore.isSymbolicLink() &&
      dirBefore.isDirectory() &&
      dirAfter.isDirectory() &&
      dirBefore.dev === dirAfter.dev &&
      dirBefore.ino === dirAfter.ino &&
      dirAfter.ino !== 0n &&
      !linkBefore.isSymbolicLink() &&
      linkBefore.isFile() &&
      linkAfter.isFile() &&
      fdBefore.isFile() &&
      fdAfter.isFile() &&
      fdAfter.ino !== 0n &&
      BigInt(rawBuffer.byteLength) === fdAfter.size &&
      sameBigIntFileStat(fdBefore, fdAfter) &&
      sameBigIntFileStat(linkBefore, fdAfter) &&
      sameBigIntFileStat(linkAfter, fdAfter)
    ) {
      cacheStat = {
        dirDev: dirAfter.dev,
        dirIno: dirAfter.ino,
        dev: fdAfter.dev,
        ino: fdAfter.ino,
        size: fdAfter.size,
        mtimeNs: fdAfter.mtimeNs,
        ctimeNs: fdAfter.ctimeNs,
        mtimeMs: Number(fdAfter.mtimeNs / 1_000_000n),
      };
    }
  } catch {
    cacheStat = null;
  }

  return { rawBuffer, cacheStat, isSymlink };
}

export function invalidateParsedProjectDocumentCache(projectPath?: string): void {
  if (!projectPath) {
    parsedProjectDocumentCache.clear();
  } else {
    const target = projectPath.endsWith(PROJECT_FILE)
      ? projectPath
      : path.join(projectPath, PROJECT_FILE);
    parsedProjectDocumentCache.delete(projectFileCacheKey(target));
  }
  for (const fn of cacheInvalidators) fn(projectPath);
  const trackDir = projectPath
    ? projectPath.endsWith(PROJECT_FILE)
      ? path.dirname(projectPath)
      : projectPath
    : undefined;
  invalidateChapterTrackCache(trackDir);
}

export function getParsedProjectDocumentCacheStats() {
  return {
    hits: parsedProjectDocumentCacheHits,
    misses: parsedProjectDocumentCacheMisses,
    size: parsedProjectDocumentCache.size,
  };
}
export function resetParsedProjectDocumentCacheStats(): void {
  parsedProjectDocumentCacheHits = 0;
  parsedProjectDocumentCacheMisses = 0;
}

function validateCachedFileStat(
  filePath: string,
  expected: CacheableProjectFileStat,
  expectedSha256: string,
  racyOnCapture: boolean,
  cachedAtMs: number,
): { ok: true; clearedRacy: boolean; verifiedNowMs: number } | { ok: false } {
  if (expected.dirIno === 0n || expected.ino === 0n) return { ok: false };
  const dirPath = path.dirname(filePath);
  let dirStat: BigIntStats;
  let fileStat: BigIntStats;
  try {
    dirStat = lstatSync(dirPath, { bigint: true });
    fileStat = lstatSync(filePath, { bigint: true });
  } catch {
    return { ok: false };
  }
  if (
    dirStat.isSymbolicLink() ||
    !dirStat.isDirectory() ||
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    dirStat.ino === 0n ||
    fileStat.ino === 0n ||
    dirStat.dev !== expected.dirDev ||
    dirStat.ino !== expected.dirIno ||
    !sameBigIntFileStat(fileStat, expected)
  ) {
    return { ok: false };
  }
  const nowMs = Date.now();
  const mtimeMs = Number(fileStat.mtimeNs / 1_000_000n);
  const capturedWhileRacy = racyOnCapture || cachedAtMs - expected.mtimeMs <= RACY_WRITE_GUARD_MS;
  const currentlyRacy = nowMs - mtimeMs <= RACY_WRITE_GUARD_MS;
  if (capturedWhileRacy || currentlyRacy) {
    try {
      const { rawBuffer, cacheStat, isSymlink } = readProjectFileAtomic(filePath);
      if (
        isSymlink ||
        cacheStat === null ||
        cacheStat.dirDev !== expected.dirDev ||
        cacheStat.dirIno !== expected.dirIno ||
        !sameBigIntFileStat(cacheStat, expected)
      ) {
        return { ok: false };
      }
      if (createHash('sha256').update(rawBuffer).digest('hex') !== expectedSha256) {
        return { ok: false };
      }
      const verifiedNowMs = Date.now();
      return {
        ok: true,
        clearedRacy: verifiedNowMs - cacheStat.mtimeMs > RACY_WRITE_GUARD_MS,
        verifiedNowMs,
      };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, clearedRacy: false, verifiedNowMs: nowMs };
}

export function readValidCacheEntry(filePath: string): ParsedProjectDocumentCacheEntry | null {
  if (parsedProjectDocumentCache.size === 0) return null;
  const key = projectFileCacheKey(filePath);
  const cached = parsedProjectDocumentCache.get(key);
  if (!cached) return null;

  const rootCheck = validateCachedFileStat(
    filePath,
    cached,
    cached.rootSha256 ?? cached.sha256,
    cached.racyOnCapture,
    cached.cachedAtMs,
  );
  if (!rootCheck.ok) {
    parsedProjectDocumentCache.delete(key);
    return null;
  }

  let allClearedRacy = rootCheck.clearedRacy;
  if (cached.isSharded) {
    const projectDir = path.dirname(filePath);
    for (const shardName of CANON_SHARD_NAMES) {
      const shardPath = resolveCanonShardPath(projectDir, shardName);
      const expectedStat = cached.shardStats?.[shardName];
      const expectedSha = cached.shardShas?.[shardName];
      if (!expectedStat || !expectedSha) {
        if (existsSync(shardPath)) {
          parsedProjectDocumentCache.delete(key);
          return null;
        }
        continue;
      }
      const shardCheck = validateCachedFileStat(
        shardPath,
        expectedStat,
        expectedSha,
        cached.racyOnCapture,
        cached.cachedAtMs,
      );
      if (!shardCheck.ok) {
        parsedProjectDocumentCache.delete(key);
        return null;
      }
      if (!shardCheck.clearedRacy) allClearedRacy = false;
    }
  }

  if (allClearedRacy) {
    cached.racyOnCapture = false;
    cached.cachedAtMs = rootCheck.verifiedNowMs;
  }
  parsedProjectDocumentCache.delete(key);
  parsedProjectDocumentCache.set(key, cached);
  return cached;
}

export function writeCacheEntry(
  filePath: string,
  stat: CacheableProjectFileStat,
  entry: Omit<
    ParsedProjectDocumentCacheEntry,
    keyof CacheableProjectFileStat | 'cachedAtMs' | 'racyOnCapture'
  >,
): void {
  if (stat.dirIno === 0n || stat.ino === 0n) return;
  const cachedAtMs = Date.now();
  let racyOnCapture = cachedAtMs - stat.mtimeMs <= RACY_WRITE_GUARD_MS;
  if (!racyOnCapture && entry.shardStats) {
    for (const shardStat of Object.values(entry.shardStats)) {
      if (shardStat && cachedAtMs - shardStat.mtimeMs <= RACY_WRITE_GUARD_MS) {
        racyOnCapture = true;
        break;
      }
    }
  }
  const key = projectFileCacheKey(filePath);
  parsedProjectDocumentCache.delete(key);
  if (parsedProjectDocumentCache.size >= MAX_PROJECT_DOC_CACHE_ENTRIES) {
    const oldestKey = parsedProjectDocumentCache.keys().next().value;
    if (oldestKey !== undefined) parsedProjectDocumentCache.delete(oldestKey);
  }
  parsedProjectDocumentCache.set(key, {
    ...stat,
    cachedAtMs,
    racyOnCapture,
    ...entry,
    document: deepFreezeObject(entry.document),
    ...(entry.rawParsed !== undefined ? { rawParsed: deepFreezeObject(entry.rawParsed) } : {}),
  });
}

export type CachedProjectDocumentSnapshot = {
  document: ProjectDocument;
  sha256: string;
  size: number;
  mtimeMs: number;
};

export type ReadonlyCachedProjectDocumentSnapshot = {
  readonly document: Readonly<ProjectDocument>;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
};

export function readCachedRawProjectYamlWithSha(
  projectPath: string,
  options?: { readonly populateOnMiss?: boolean },
): { readonly doc: Readonly<Record<string, unknown>>; readonly sha256: string } | null {
  const filePath = path.join(projectPath, PROJECT_FILE);
  let hit = readValidCacheEntry(filePath);
  if (hit?.rawParsed !== undefined) {
    parsedProjectDocumentCacheHits += 1;
    return { doc: hit.rawParsed, sha256: hit.sha256 };
  }
  if (options?.populateOnMiss && readStrictCachedProjectDocumentInternal(projectPath, true)) {
    hit = readValidCacheEntry(filePath);
    if (hit?.rawParsed !== undefined) return { doc: hit.rawParsed, sha256: hit.sha256 };
  }
  return null;
}

function readStrictCachedProjectDocumentInternal(
  projectPath: string,
  returnReadonly: boolean,
): CachedProjectDocumentSnapshot | ReadonlyCachedProjectDocumentSnapshot | null {
  const filePath = path.join(projectPath, PROJECT_FILE);
  const hit = readValidCacheEntry(filePath);
  if (hit) {
    if (hit.strictValid === undefined) {
      hit.strictValid = hit.rawParsed
        ? projectDocumentSchema.safeParse(hit.rawParsed).success
        : false;
    }
    if (hit.strictValid) {
      parsedProjectDocumentCacheHits += 1;
      return {
        document: returnReadonly ? hit.document : structuredClone(hit.document),
        sha256: hit.sha256,
        size: Number(hit.size),
        mtimeMs: hit.mtimeMs,
      };
    }
    return null;
  }
  let read: ReturnType<typeof readProjectFileAtomic>;
  try {
    read = readProjectFileAtomic(filePath);
  } catch {
    return null;
  }
  if (read.isSymlink) return null;
  const { rawBuffer, cacheStat } = read;
  if (!isUtf8(rawBuffer)) return null;
  let parsedRaw: unknown;
  try {
    parsedRaw = YAML.parse(rawBuffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) return null;

  const rootSha256 = createHash('sha256').update(rawBuffer).digest('hex');
  let logicalRaw = parsedRaw as Record<string, unknown>;
  let sha256 = rootSha256;
  let isSharded = false;
  let shardStats: Partial<Record<CanonShardName, CacheableProjectFileStat>> | undefined;
  let shardShas: Partial<Record<CanonShardName, string>> | undefined;
  let canCache = cacheStat !== null;

  if (isShardedProjectRecord(parsedRaw)) {
    const assembled = assembleShardedProjectSync(
      projectPath,
      parsedRaw,
      rootSha256,
      readProjectFileAtomic,
    );
    if (!assembled.ok) return null;
    logicalRaw = assembled.assembled;
    sha256 = assembled.compositeSha256;
    isSharded = true;
    shardStats = assembled.shardStats;
    shardShas = assembled.shardShas;
    canCache = canCache && assembled.allShardStatsValid;
  }

  if (!projectDocumentSchema.safeParse(logicalRaw).success) return null;
  let preserved: Record<string, unknown>;
  try {
    preserved = preserveNarrativeLegacyFields(logicalRaw);
  } catch {
    return null;
  }
  const strictParsed = projectDocumentSchema.safeParse(preserved);
  if (!strictParsed.success) return null;
  parsedProjectDocumentCacheMisses += 1;
  let fallbackMtimeMs = 0;
  if (canCache && cacheStat) {
    const cachedDoc = returnReadonly ? strictParsed.data : structuredClone(strictParsed.data);
    writeCacheEntry(filePath, cacheStat, {
      sha256,
      rootSha256,
      document: cachedDoc,
      rawParsed: logicalRaw,
      strictValid: true,
      isSharded,
      shardStats,
      shardShas,
    });
  } else {
    try {
      fallbackMtimeMs = Number(lstatSync(filePath, { bigint: true }).mtimeNs / 1_000_000n);
    } catch {
      fallbackMtimeMs = 0;
    }
  }
  return {
    document: returnReadonly ? deepFreezeObject(strictParsed.data) : strictParsed.data,
    sha256,
    size: cacheStat ? Number(cacheStat.size) : rawBuffer.byteLength,
    mtimeMs: cacheStat ? cacheStat.mtimeMs : fallbackMtimeMs,
  };
}

/** Zero-clone readonly strict cache lookup returning a deep-frozen `ProjectDocument`. */
export const readStrictCachedProjectDocumentReadonly = (
  projectPath: string,
): ReadonlyCachedProjectDocumentSnapshot | null =>
  readStrictCachedProjectDocumentInternal(projectPath, true);
export const readStrictCachedProjectDocument = (
  projectPath: string,
): CachedProjectDocumentSnapshot | null =>
  readStrictCachedProjectDocumentInternal(projectPath, false);

registerExecutionPolicyPorts({
  readCachedRawProjectYamlWithSha: (projectDir, options) => {
    const cached = readCachedRawProjectYamlWithSha(projectDir, options);
    return cached ? { doc: cached.doc as Record<string, unknown> } : undefined;
  },
});
