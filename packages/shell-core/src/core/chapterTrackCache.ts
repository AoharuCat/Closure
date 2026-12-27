/**
 * Stat-verified, Fail-Closed LRU cache for chapter track metadata, writing-rules
 * book distribution profile, and chapter rule overrides.
 *
 * Security & freshness invariants:
 * - Zero Electron imports (Tier-0 headless package).
 * - Verifies `dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`, `nlink === 1n`, and non-symlink
 *   on every tracked file, plus `dev`, `ino`, `mtimeNs`, `ctimeNs`, and non-symlink on
 *   every tracked directory (detecting added/removed/renamed files and in-place edits).
 * - Enforces a 100ms racy-write guard (`CHAPTER_TRACK_RACY_WRITE_GUARD_MS`): any file or
 *   directory modified within 100ms is treated as uncacheable so same-tick overwrites
 *   never serve stale track decisions (Fail-Closed dual-track invariant).
 */
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey, type ChapterTrackMetadata } from '@closure/shared-contracts';
import {
  getChapterFrontmatterCacheStats,
  invalidateChapterFrontmatterCache,
  resetChapterFrontmatterCacheStats,
} from './chapterFrontmatterCache';

export const CHAPTER_TRACK_CACHE_MAX = 32;
export const CHAPTER_TRACK_RACY_WRITE_GUARD_MS = 100;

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
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export type TrackedTargetSnapshot =
  | { readonly path: string; readonly kind: 'file'; readonly stat: FileStatIdentity | 'absent' }
  | { readonly path: string; readonly kind: 'dir'; readonly stat: DirStatIdentity | 'absent' };

interface CacheEntry<T> {
  readonly snapshots: readonly TrackedTargetSnapshot[];
  readonly value: T;
}

export interface ChapterTrackCacheStats {
  readonly chapterMap: { hits: number; misses: number };
  readonly writingRules: { hits: number; misses: number };
  readonly chapterOverrides: { hits: number; misses: number };
  readonly frontmatter: { hits: number; misses: number };
}

const chapterMapCache = new Map<string, CacheEntry<ReadonlyMap<string, ChapterTrackMetadata>>>();
const writingRulesCache = new Map<string, CacheEntry<string | undefined>>();
const chapterOverridesCache = new Map<
  string,
  CacheEntry<Readonly<Record<string, Readonly<Record<string, unknown>>>>>
>();

const stats: Omit<ChapterTrackCacheStats, 'frontmatter'> = {
  chapterMap: { hits: 0, misses: 0 },
  writingRules: { hits: 0, misses: 0 },
  chapterOverrides: { hits: 0, misses: 0 },
};

export function getChapterTrackCacheStats(): ChapterTrackCacheStats {
  return {
    chapterMap: { ...stats.chapterMap },
    writingRules: { ...stats.writingRules },
    chapterOverrides: { ...stats.chapterOverrides },
    frontmatter: getChapterFrontmatterCacheStats(),
  };
}

export function resetChapterTrackCacheStats(): void {
  stats.chapterMap.hits = 0;
  stats.chapterMap.misses = 0;
  stats.writingRules.hits = 0;
  stats.writingRules.misses = 0;
  stats.chapterOverrides.hits = 0;
  stats.chapterOverrides.misses = 0;
  resetChapterFrontmatterCacheStats();
}

function isWithinRacyWriteGuard(mtimeNs: bigint, nowMs = Date.now()): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= CHAPTER_TRACK_RACY_WRITE_GUARD_MS;
}

function resolveCacheKey(projectDir: string): string {
  const resolved = path.resolve(projectDir);
  try {
    // sync-fs-allow: moved-security-guard
    return foldPathForDenyOrKey(realpathSync.native(resolved));
  } catch {
    return foldPathForDenyOrKey(resolved);
  }
}

function captureFileStat(filePath: string, nowMs: number): FileStatIdentity | 'absent' | null {
  try {
    // sync-fs-allow: moved-security-guard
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

function captureDirStat(dirPath: string, nowMs: number): DirStatIdentity | 'absent' | null {
  try {
    // sync-fs-allow: moved-security-guard
    const st: BigIntStats = lstatSync(dirPath, { bigint: true });
    if (
      st.isSymbolicLink() ||
      !st.isDirectory() ||
      st.ino === 0n ||
      isWithinRacyWriteGuard(st.mtimeNs, nowMs)
    ) {
      return null;
    }
    return {
      dev: st.dev,
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    return null;
  }
}

function sameFileStat(a: FileStatIdentity | 'absent', b: FileStatIdentity | 'absent'): boolean {
  if (a === 'absent' || b === 'absent') return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function sameDirStat(a: DirStatIdentity | 'absent', b: DirStatIdentity | 'absent'): boolean {
  if (a === 'absent' || b === 'absent') return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

export function captureAbsentFileSnapshot(filePath: string): TrackedTargetSnapshot {
  return { path: path.resolve(filePath), kind: 'file', stat: 'absent' };
}

export function captureDirStatSnapshot(dirPath: string): TrackedTargetSnapshot | null {
  const abs = path.resolve(dirPath);
  const stat = captureDirStat(abs, Date.now());
  if (stat === null) return null;
  return { path: abs, kind: 'dir', stat };
}

export function captureFileStatFromFd(
  filePath: string,
  preLinkStat: BigIntStats,
  fdBefore: BigIntStats,
  fdAfter: BigIntStats,
): TrackedTargetSnapshot | null {
  const nowMs = Date.now();
  if (
    preLinkStat.isSymbolicLink() ||
    !preLinkStat.isFile() ||
    preLinkStat.nlink !== 1n ||
    preLinkStat.ino === 0n ||
    !fdBefore.isFile() ||
    !fdAfter.isFile() ||
    fdAfter.nlink !== 1n ||
    fdAfter.ino === 0n ||
    isWithinRacyWriteGuard(fdAfter.mtimeNs, nowMs)
  ) {
    return null;
  }
  const preId: FileStatIdentity = {
    dev: preLinkStat.dev,
    ino: preLinkStat.ino,
    size: preLinkStat.size,
    mtimeNs: preLinkStat.mtimeNs,
    ctimeNs: preLinkStat.ctimeNs,
  };
  const beforeId: FileStatIdentity = {
    dev: fdBefore.dev,
    ino: fdBefore.ino,
    size: fdBefore.size,
    mtimeNs: fdBefore.mtimeNs,
    ctimeNs: fdBefore.ctimeNs,
  };
  const afterId: FileStatIdentity = {
    dev: fdAfter.dev,
    ino: fdAfter.ino,
    size: fdAfter.size,
    mtimeNs: fdAfter.mtimeNs,
    ctimeNs: fdAfter.ctimeNs,
  };
  if (!sameFileStat(preId, beforeId) || !sameFileStat(beforeId, afterId)) return null;
  return { path: path.resolve(filePath), kind: 'file', stat: afterId };
}

function dedupSnapshots(snapshots: readonly TrackedTargetSnapshot[]): TrackedTargetSnapshot[] {
  const seen = new Set<string>();
  const out: TrackedTargetSnapshot[] = [];
  for (let i = 0; i < snapshots.length; i += 1) {
    const snap = snapshots[i]!;
    const key = `${snap.kind}:${foldPathForDenyOrKey(snap.path)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(snap);
  }
  return out;
}

function captureSnapshots(
  dirs: Iterable<string>,
  files: Iterable<string>,
): TrackedTargetSnapshot[] | null {
  const nowMs = Date.now();
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const snapshots: TrackedTargetSnapshot[] = [];

  for (const dirPath of dirs) {
    const abs = path.resolve(dirPath);
    const dedup = foldPathForDenyOrKey(abs);
    if (seenDirs.has(dedup)) continue;
    seenDirs.add(dedup);
    const stat = captureDirStat(abs, nowMs);
    if (stat === null) return null;
    snapshots.push({ path: abs, kind: 'dir', stat });
  }

  for (const filePath of files) {
    const abs = path.resolve(filePath);
    const dedup = foldPathForDenyOrKey(abs);
    if (seenFiles.has(dedup)) continue;
    seenFiles.add(dedup);
    const stat = captureFileStat(abs, nowMs);
    if (stat === null) return null;
    snapshots.push({ path: abs, kind: 'file', stat });
  }

  return snapshots;
}

function verifySnapshots(snapshots: readonly TrackedTargetSnapshot[]): boolean {
  const nowMs = Date.now();
  for (let i = 0; i < snapshots.length; i += 1) {
    const snap = snapshots[i]!;
    if (snap.kind === 'dir') {
      const current = captureDirStat(snap.path, nowMs);
      if (current === null || !sameDirStat(current, snap.stat)) return false;
    } else {
      const current = captureFileStat(snap.path, nowMs);
      if (current === null || !sameFileStat(current, snap.stat)) return false;
    }
  }
  return true;
}

function setLru<T>(cache: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>): void {
  cache.delete(key);
  if (cache.size >= CHAPTER_TRACK_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, entry);
}

function evictProjectKey(cache: Map<string, unknown>, projectDir?: string): void {
  if (projectDir === undefined) {
    cache.clear();
    return;
  }
  const resolved = path.resolve(projectDir);
  cache.delete(foldPathForDenyOrKey(resolved));
  try {
    // sync-fs-allow: moved-security-guard
    cache.delete(foldPathForDenyOrKey(realpathSync.native(resolved)));
  } catch {
    // Best-effort eviction if directory was removed.
  }
}

export function invalidateChapterTrackCache(projectDir?: string): void {
  evictProjectKey(chapterMapCache, projectDir);
  evictProjectKey(writingRulesCache, projectDir);
  evictProjectKey(chapterOverridesCache, projectDir);
  invalidateChapterFrontmatterCache(projectDir);
}

function settingsCandidateDirs(resolvedDir: string): string[] {
  return [
    resolvedDir,
    path.resolve(resolvedDir, 'settings'),
    path.resolve(resolvedDir, '.closure'),
    path.resolve(resolvedDir, '.orison'),
  ];
}

function writingRulesCandidateFiles(resolvedDir: string): string[] {
  return [
    path.resolve(resolvedDir, 'settings', 'writing-rules.json'),
    path.resolve(resolvedDir, '.closure', 'writing-rules.json'),
    path.resolve(resolvedDir, '.orison', 'writing-rules.json'),
  ];
}

function chapterOverridesCandidateFiles(resolvedDir: string): string[] {
  return [
    path.resolve(resolvedDir, 'settings', 'chapter-rule-overrides.json'),
    path.resolve(resolvedDir, '.closure', 'chapter-rule-overrides.json'),
    path.resolve(resolvedDir, '.orison', 'chapter-rule-overrides.json'),
  ];
}

export function getCachedWritingRulesBookProfile(
  projectDir: string,
  readFresh: () => string | undefined,
): string | undefined {
  const resolvedDir = path.resolve(projectDir);
  const key = resolveCacheKey(resolvedDir);
  const cached = writingRulesCache.get(key);
  if (cached) {
    if (verifySnapshots(cached.snapshots)) {
      writingRulesCache.delete(key);
      writingRulesCache.set(key, cached);
      stats.writingRules.hits += 1;
      return cached.value;
    }
    writingRulesCache.delete(key);
  }

  stats.writingRules.misses += 1;
  const dirs = settingsCandidateDirs(resolvedDir);
  const files = writingRulesCandidateFiles(resolvedDir);
  const preSnapshots = captureSnapshots(dirs, files);
  const value = readFresh();
  if (preSnapshots && verifySnapshots(preSnapshots)) {
    setLru(writingRulesCache, key, { snapshots: preSnapshots, value });
  }
  return value;
}

function freezeOverridesRecord(
  record: Record<string, Record<string, unknown>>,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const frozen: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [k, v] of Object.entries(record)) {
    frozen[k] = Object.freeze({ ...v });
  }
  return Object.freeze(frozen);
}

export function getCachedChapterOverridesRecord(
  projectDir: string,
  readFresh: () => Record<string, Record<string, unknown>>,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  const resolvedDir = path.resolve(projectDir);
  const key = resolveCacheKey(resolvedDir);
  const cached = chapterOverridesCache.get(key);
  if (cached) {
    if (verifySnapshots(cached.snapshots)) {
      chapterOverridesCache.delete(key);
      chapterOverridesCache.set(key, cached);
      stats.chapterOverrides.hits += 1;
      return cached.value;
    }
    chapterOverridesCache.delete(key);
  }

  stats.chapterOverrides.misses += 1;
  const dirs = settingsCandidateDirs(resolvedDir);
  const files = chapterOverridesCandidateFiles(resolvedDir);
  const preSnapshots = captureSnapshots(dirs, files);
  const value = freezeOverridesRecord(readFresh());
  if (preSnapshots && verifySnapshots(preSnapshots)) {
    setLru(chapterOverridesCache, key, { snapshots: preSnapshots, value });
  }
  return value;
}

export interface BuiltChapterTrackMapWithDeps {
  readonly map: Map<string, ChapterTrackMetadata>;
  /**
   * Atomic pre-read snapshots captured before/during reading every walked directory and
   * every chapter file. `null` signals an uncacheable/racy/symlinked target (Fail-Closed).
   */
  readonly preReadSnapshots: readonly TrackedTargetSnapshot[] | null;
}

export function getCachedProjectChapterTrackMap(
  projectDir: string,
  buildFresh: () => BuiltChapterTrackMapWithDeps,
): Map<string, ChapterTrackMetadata> {
  const resolvedDir = path.resolve(projectDir);
  const key = resolveCacheKey(resolvedDir);
  const cached = chapterMapCache.get(key);
  if (cached) {
    if (verifySnapshots(cached.snapshots)) {
      chapterMapCache.delete(key);
      chapterMapCache.set(key, cached);
      stats.chapterMap.hits += 1;
      return new Map(cached.value);
    }
    chapterMapCache.delete(key);
  }

  stats.chapterMap.misses += 1;
  const baseDirs = [
    ...settingsCandidateDirs(resolvedDir),
    path.resolve(resolvedDir, 'canon'),
    path.resolve(resolvedDir, 'chapters'),
  ];
  const baseFiles = [
    path.resolve(resolvedDir, 'project.yaml'),
    path.resolve(resolvedDir, 'canon', 'outline.yaml'),
    ...chapterOverridesCandidateFiles(resolvedDir),
  ];
  const preBaseSnapshots = captureSnapshots(baseDirs, baseFiles);
  const built = buildFresh();
  const frozenMap = new Map<string, ChapterTrackMetadata>();
  for (const [entryKey, meta] of built.map.entries()) {
    frozenMap.set(entryKey, Object.freeze({ ...meta }));
  }

  if (preBaseSnapshots && built.preReadSnapshots !== null) {
    const mergedSnapshots = dedupSnapshots([...preBaseSnapshots, ...built.preReadSnapshots]);
    if (verifySnapshots(mergedSnapshots)) {
      setLru(chapterMapCache, key, { snapshots: mergedSnapshots, value: frozenMap });
    }
  }

  return new Map(frozenMap);
}
