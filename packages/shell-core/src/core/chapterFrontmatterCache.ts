import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import type { TrackedTargetSnapshot } from './chapterTrackCache';

export const CHAPTER_FRONTMATTER_CACHE_MAX = 512;
const CHAPTER_FRONTMATTER_RACY_GUARD_MS = 100;

export interface CachedFrontmatterValue {
  readonly fm: Readonly<Record<string, unknown>>;
  readonly rawAdult: boolean;
}

interface FrontmatterFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface FrontmatterCacheEntry {
  readonly realBaseKey: string;
  readonly parentDev: bigint;
  readonly parentIno: bigint;
  readonly stat: FrontmatterFileIdentity;
  readonly value: CachedFrontmatterValue;
}

export interface ChapterFrontmatterPassMemo {
  readonly realBase: string;
  readonly realBaseKey: string;
  readonly dirStats: Map<string, { readonly dev: bigint; readonly ino: bigint } | null>;
}

export function createChapterFrontmatterPassMemo(realBase: string): ChapterFrontmatterPassMemo {
  return { realBase, realBaseKey: foldPathForDenyOrKey(realBase), dirStats: new Map() };
}

const frontmatterCache = new Map<string, FrontmatterCacheEntry>();
const frontmatterStats = { hits: 0, misses: 0 };

export function getChapterFrontmatterCacheStats(): { hits: number; misses: number } {
  return { ...frontmatterStats };
}

export function resetChapterFrontmatterCacheStats(): void {
  frontmatterStats.hits = 0;
  frontmatterStats.misses = 0;
}

function deepFreezeRecord<T>(root: T): T {
  if (root === null || typeof root !== 'object') return root;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object' || Object.isFrozen(cur)) continue;
    Object.freeze(cur);
    const children = Array.isArray(cur) ? cur : Object.values(cur as Record<string, unknown>);
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) {
        stack.push(child);
      }
    }
  }
  return root;
}

function isWithinRacyGuard(mtimeNs: bigint, nowMs = Date.now()): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= CHAPTER_FRONTMATTER_RACY_GUARD_MS;
}

/** Verify every directory between `realBase` and `canonicalFile` is a real non-symlink dir. */
export function verifyOrdinaryParentChain(
  realBase: string,
  canonicalFile: string,
  passMemo?: ChapterFrontmatterPassMemo,
): { readonly dev: bigint; readonly ino: bigint } | null {
  const parentDir = path.dirname(canonicalFile);
  const relParent = path.relative(realBase, parentDir);
  if (relParent.startsWith('..') || path.isAbsolute(relParent)) return null;
  if (passMemo && passMemo.dirStats.has(parentDir)) {
    return passMemo.dirStats.get(parentDir)!;
  }
  let current = realBase;
  let lastStat: { readonly dev: bigint; readonly ino: bigint } | null = null;
  try {
    const segments = relParent ? relParent.split(path.sep).filter(Boolean) : [];
    const dirsToCheck = [realBase];
    for (const seg of segments) {
      current = path.join(current, seg);
      dirsToCheck.push(current);
    }
    for (const dir of dirsToCheck) {
      const memoized = passMemo?.dirStats.get(dir);
      if (memoized !== undefined) {
        if (memoized === null) return null;
        lastStat = memoized;
        continue;
      }
      // sync-fs-allow: moved-security-guard
      const st = lstatSync(dir, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory() || st.ino === 0n) {
        passMemo?.dirStats.set(dir, null);
        return null;
      }
      lastStat = { dev: st.dev, ino: st.ino };
      passMemo?.dirStats.set(dir, lastStat);
    }
    return lastStat;
  } catch {
    passMemo?.dirStats.set(parentDir, null);
    return null;
  }
}

function resolveCanonicalFileUnderBase(
  resolvedBase: string,
  realBase: string,
  absFile: string,
): string | null {
  const rel = path.relative(resolvedBase, absFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return path.join(realBase, rel);
}

export function tryGetCachedChapterFrontmatter(
  resolvedBase: string,
  absFile: string,
  realBase: string,
  preLinkStat: BigIntStats,
  passMemo?: ChapterFrontmatterPassMemo,
): { readonly value: CachedFrontmatterValue; readonly snapshot: TrackedTargetSnapshot } | null {
  const canonicalFile = resolveCanonicalFileUnderBase(resolvedBase, realBase, absFile);
  if (!canonicalFile) {
    frontmatterStats.misses += 1;
    return null;
  }
  const key = foldPathForDenyOrKey(canonicalFile);
  const cached = frontmatterCache.get(key);
  if (!cached) {
    frontmatterStats.misses += 1;
    return null;
  }
  const nowMs = Date.now();
  if (
    preLinkStat.isSymbolicLink() ||
    !preLinkStat.isFile() ||
    preLinkStat.nlink !== 1n ||
    preLinkStat.ino === 0n ||
    isWithinRacyGuard(preLinkStat.mtimeNs, nowMs)
  ) {
    frontmatterCache.delete(key);
    frontmatterStats.misses += 1;
    return null;
  }
  const realBaseKey = passMemo ? passMemo.realBaseKey : foldPathForDenyOrKey(realBase);
  const parentStat = verifyOrdinaryParentChain(realBase, canonicalFile, passMemo);
  if (
    !parentStat ||
    cached.realBaseKey !== realBaseKey ||
    cached.parentDev !== parentStat.dev ||
    cached.parentIno !== parentStat.ino ||
    cached.stat.dev !== preLinkStat.dev ||
    cached.stat.ino !== preLinkStat.ino ||
    cached.stat.size !== preLinkStat.size ||
    cached.stat.mtimeNs !== preLinkStat.mtimeNs ||
    cached.stat.ctimeNs !== preLinkStat.ctimeNs
  ) {
    frontmatterCache.delete(key);
    frontmatterStats.misses += 1;
    return null;
  }
  frontmatterCache.delete(key);
  frontmatterCache.set(key, cached);
  frontmatterStats.hits += 1;
  return {
    value: cached.value,
    snapshot: { path: absFile, kind: 'file', stat: cached.stat },
  };
}

export function storeCachedChapterFrontmatter(
  resolvedBase: string,
  absFile: string,
  realBase: string,
  snapshot: TrackedTargetSnapshot | null,
  value: { fm: Record<string, unknown>; rawAdult: boolean },
  passMemo?: ChapterFrontmatterPassMemo,
): void {
  if (!snapshot || snapshot.kind !== 'file' || snapshot.stat === 'absent') return;
  const canonicalFile = resolveCanonicalFileUnderBase(resolvedBase, realBase, absFile);
  if (!canonicalFile) return;
  const parentStat = verifyOrdinaryParentChain(realBase, canonicalFile, passMemo);
  if (!parentStat) return;
  const key = foldPathForDenyOrKey(canonicalFile);
  frontmatterCache.delete(key);
  if (frontmatterCache.size >= CHAPTER_FRONTMATTER_CACHE_MAX) {
    const oldest = frontmatterCache.keys().next().value;
    if (oldest !== undefined) frontmatterCache.delete(oldest);
  }
  const frozenValue: CachedFrontmatterValue = Object.freeze({
    fm: deepFreezeRecord({ ...value.fm }),
    rawAdult: value.rawAdult,
  });
  frontmatterCache.set(key, {
    realBaseKey: passMemo ? passMemo.realBaseKey : foldPathForDenyOrKey(realBase),
    parentDev: parentStat.dev,
    parentIno: parentStat.ino,
    stat: snapshot.stat,
    value: frozenValue,
  });
}

export function invalidateChapterFrontmatterCache(projectDir?: string): void {
  if (projectDir === undefined) {
    frontmatterCache.clear();
    return;
  }
  const prefixes = new Set<string>();
  const resolved = path.resolve(projectDir);
  const addPrefix = (dir: string): void => {
    const folded = foldPathForDenyOrKey(dir);
    prefixes.add(folded.endsWith('/') ? folded : `${folded}/`);
  };
  addPrefix(resolved);
  try {
    // sync-fs-allow: moved-security-guard
    addPrefix(realpathSync.native(resolved));
  } catch {
    // Best-effort eviction if directory was removed.
  }
  for (const key of frontmatterCache.keys()) {
    for (const prefix of prefixes) {
      if (key.startsWith(prefix)) {
        frontmatterCache.delete(key);
        break;
      }
    }
  }
}
