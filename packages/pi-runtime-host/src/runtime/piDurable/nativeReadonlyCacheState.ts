import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { registerManagedDbCloser } from '@closure/storage-engine/db';
import { registerProjectDbCloseHook } from '@closure/storage-engine/db/projectDatabase';

type EvictListener = (dbKeys?: ReadonlySet<string>) => void;

const evictListeners = new Set<EvictListener>();
let closerRegistered = false;

/** Lazily register process-wide and per-project DB closers on first cache/pool use (never at import time). */
export function ensureNativeReadonlyCloserRegistered(): void {
  if (closerRegistered) return;
  closerRegistered = true;
  try {
    registerManagedDbCloser(() => {
      for (const listener of [...evictListeners]) {
        try {
          listener(undefined);
        } catch {
          // Best-effort shutdown cleanup.
        }
      }
    });
  } catch {
    // Allow isolated unit tests with mocked `@closure/storage-engine/db`.
  }
  try {
    registerProjectDbCloseHook((projectDir) => {
      invalidateNativeDurableCachesForProject(projectDir);
    });
  } catch {
    // Allow isolated unit tests with mocked `@closure/storage-engine/db/projectDatabase`.
  }
}

export function registerNativeReadonlyEvictListener(listener: EvictListener): () => void {
  evictListeners.add(listener);
  return () => {
    evictListeners.delete(listener);
  };
}

export function nativeDurableDbFileOf(projectPath: string): string {
  return path.join(
    path.resolve(projectPath),
    WORKSPACE_DIRECTORY_NAME,
    'runtime',
    'pi-durable.sqlite',
  );
}

export function collectNativeDurableDbKeys(dbFilePath: string): Set<string> {
  const keys = new Set<string>();
  const resolved = path.resolve(dbFilePath);
  keys.add(foldPathForDenyOrKey(resolved));
  try {
    keys.add(foldPathForDenyOrKey(realpathSync.native(resolved)));
  } catch {
    const parent = path.dirname(resolved);
    try {
      keys.add(
        foldPathForDenyOrKey(path.join(realpathSync.native(parent), path.basename(resolved))),
      );
    } catch {
      // ignore
    }
  }
  return keys;
}

/** Synchronously evicts pooled readonly handles and restore-latch caches for a DB file (or all). */
export function invalidateNativeDurableCachesForDbPath(dbFilePath?: string): void {
  const keys = dbFilePath !== undefined ? collectNativeDurableDbKeys(dbFilePath) : undefined;
  for (const listener of [...evictListeners]) {
    try {
      listener(keys);
    } catch {
      // Best-effort invalidation.
    }
  }
}

export function invalidateNativeDurableCachesForProject(projectPath?: string): void {
  invalidateNativeDurableCachesForDbPath(
    projectPath !== undefined ? nativeDurableDbFileOf(projectPath) : undefined,
  );
}

/* ── Stat-verified Fail-Closed Restore-Latch Clean Cache ─────────────────────── */

const NATIVE_RESTORE_LATCH_CACHE_MAX = 32;
export const NATIVE_RESTORE_RACY_GUARD_MS = 100;

interface RestoreLatchFileStat {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface RestoreLatchStatSnapshot {
  readonly key: string;
  readonly projDev: bigint;
  readonly projIno: bigint;
  readonly wsDev: bigint;
  readonly wsIno: bigint;
  readonly rtDev: bigint;
  readonly rtIno: bigint;
  readonly db: RestoreLatchFileStat;
  readonly wal: RestoreLatchFileStat | 'absent';
  readonly dbKeys: ReadonlySet<string>;
}

const restoreLatchCleanCache = new Map<string, RestoreLatchStatSnapshot>();
const restoreLatchCacheStats = { hits: 0, misses: 0 };
let restoreLatchListenerRegistered = false;

function ensureRestoreLatchLifecycleWired(): void {
  ensureNativeReadonlyCloserRegistered();
  if (restoreLatchListenerRegistered) return;
  restoreLatchListenerRegistered = true;
  registerNativeReadonlyEvictListener((dbKeys) => {
    evictRestoreLatchByKeys(dbKeys);
  });
}

function evictRestoreLatchByKeys(dbKeys?: ReadonlySet<string>): void {
  if (dbKeys === undefined) {
    restoreLatchCleanCache.clear();
    return;
  }
  for (const [cacheKey, entry] of restoreLatchCleanCache) {
    if (dbKeys.has(cacheKey)) {
      restoreLatchCleanCache.delete(cacheKey);
      continue;
    }
    for (const k of entry.dbKeys) {
      if (dbKeys.has(k)) {
        restoreLatchCleanCache.delete(cacheKey);
        break;
      }
    }
  }
}

export function invalidateNativeRestoreLatchCache(projectPath?: string): void {
  evictRestoreLatchByKeys(
    projectPath !== undefined
      ? collectNativeDurableDbKeys(nativeDurableDbFileOf(projectPath))
      : undefined,
  );
}

export function getNativeRestoreLatchCacheStats(): { hits: number; misses: number } {
  return { ...restoreLatchCacheStats };
}

export function resetNativeRestoreLatchCacheStats(): void {
  restoreLatchCacheStats.hits = 0;
  restoreLatchCacheStats.misses = 0;
}

export function isWithinNativeDurableRacyGuard(mtimeNs: bigint, nowMs = Date.now()): boolean {
  return nowMs - Number(mtimeNs / 1_000_000n) <= NATIVE_RESTORE_RACY_GUARD_MS;
}

function toLatchFileStat(st: BigIntStats, nowMs: number): RestoreLatchFileStat | null {
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    st.nlink !== 1n ||
    st.ino === 0n ||
    isWithinNativeDurableRacyGuard(st.mtimeNs, nowMs)
  ) {
    return null;
  }
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameLatchFileStat(
  a: RestoreLatchFileStat | 'absent',
  b: RestoreLatchFileStat | 'absent',
): boolean {
  if (a === 'absent' || b === 'absent') return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function captureRestoreLatchStat(
  projectPath: string,
  file: string,
  collectKeys: boolean,
): RestoreLatchStatSnapshot | null {
  const nowMs = Date.now();
  try {
    const resolvedProject = path.resolve(projectPath);
    const wsDir = path.join(resolvedProject, WORKSPACE_DIRECTORY_NAME);
    const rtDir = path.join(wsDir, 'runtime');
    const projSt = lstatSync(resolvedProject, { bigint: true });
    if (projSt.isSymbolicLink() || !projSt.isDirectory() || projSt.ino === 0n) return null;
    const wsSt = lstatSync(wsDir, { bigint: true });
    if (wsSt.isSymbolicLink() || !wsSt.isDirectory() || wsSt.ino === 0n) return null;
    const rtSt = lstatSync(rtDir, { bigint: true });
    if (rtSt.isSymbolicLink() || !rtSt.isDirectory() || rtSt.ino === 0n) return null;
    const dbStat = toLatchFileStat(lstatSync(file, { bigint: true }), nowMs);
    if (!dbStat) return null;
    let wal: RestoreLatchFileStat | 'absent' = 'absent';
    try {
      const walStat = toLatchFileStat(lstatSync(`${file}-wal`, { bigint: true }), nowMs);
      if (!walStat) return null;
      wal = walStat;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    const resolvedFile = path.resolve(file);
    return {
      key: foldPathForDenyOrKey(resolvedFile),
      projDev: projSt.dev,
      projIno: projSt.ino,
      wsDev: wsSt.dev,
      wsIno: wsSt.ino,
      rtDev: rtSt.dev,
      rtIno: rtSt.ino,
      db: dbStat,
      wal,
      dbKeys: collectKeys ? collectNativeDurableDbKeys(resolvedFile) : new Set<string>(),
    };
  } catch {
    return null;
  }
}

export function sameRestoreLatchSnapshot(
  a: RestoreLatchStatSnapshot,
  b: RestoreLatchStatSnapshot,
): boolean {
  return (
    a.projDev === b.projDev &&
    a.projIno === b.projIno &&
    a.wsDev === b.wsDev &&
    a.wsIno === b.wsIno &&
    a.rtDev === b.rtDev &&
    a.rtIno === b.rtIno &&
    sameLatchFileStat(a.db, b.db) &&
    sameLatchFileStat(a.wal, b.wal)
  );
}

export function checkRestoreLatchCleanCache(
  projectPath: string,
  file: string,
):
  | { readonly hit: true }
  | { readonly hit: false; readonly preStat: RestoreLatchStatSnapshot | null } {
  const preStat = captureRestoreLatchStat(projectPath, file, false);
  if (preStat) {
    const cached = restoreLatchCleanCache.get(preStat.key);
    if (cached && sameRestoreLatchSnapshot(preStat, cached)) {
      restoreLatchCleanCache.delete(preStat.key);
      restoreLatchCleanCache.set(preStat.key, cached);
      restoreLatchCacheStats.hits += 1;
      return { hit: true };
    }
    restoreLatchCleanCache.delete(preStat.key);
  } else {
    restoreLatchCleanCache.delete(foldPathForDenyOrKey(path.resolve(file)));
  }
  restoreLatchCacheStats.misses += 1;
  return { hit: false, preStat };
}

export function storeRestoreLatchCleanCache(
  projectPath: string,
  file: string,
  preStat: RestoreLatchStatSnapshot | null,
): void {
  if (!preStat) return;
  const postStat = captureRestoreLatchStat(projectPath, file, true);
  if (!postStat || !sameRestoreLatchSnapshot(preStat, postStat)) return;
  ensureRestoreLatchLifecycleWired();
  restoreLatchCleanCache.delete(postStat.key);
  if (restoreLatchCleanCache.size >= NATIVE_RESTORE_LATCH_CACHE_MAX) {
    const oldest = restoreLatchCleanCache.keys().next().value;
    if (oldest !== undefined) restoreLatchCleanCache.delete(oldest);
  }
  restoreLatchCleanCache.set(postStat.key, postStat);
}

export function clearRestoreLatchEntryForFile(file: string): void {
  restoreLatchCleanCache.delete(foldPathForDenyOrKey(path.resolve(file)));
}
