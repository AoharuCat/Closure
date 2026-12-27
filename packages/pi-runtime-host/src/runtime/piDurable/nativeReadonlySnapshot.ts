import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { closeSync, fstatSync, lstatSync, openSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  collectNativeDurableDbKeys,
  ensureNativeReadonlyCloserRegistered,
  isWithinNativeDurableRacyGuard,
  nativeDurableDbFileOf,
  registerNativeReadonlyEvictListener,
} from './nativeReadonlyCacheState';

interface GenerationTuple {
  readonly dev: string;
  readonly ino: string;
  readonly birthtimeNs: string;
}

const generation = (stat: BigIntStats): GenerationTuple => {
  if (stat.ino === 0n) throw new Error('native-read-storage-identity-unavailable');
  return Object.freeze({
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  });
};

const matchesGeneration = (stat: BigIntStats, expected: GenerationTuple): boolean =>
  stat.ino !== 0n &&
  String(stat.dev) === expected.dev &&
  String(stat.ino) === expected.ino &&
  String(stat.birthtimeNs) === expected.birthtimeNs;

export interface NativeReadonlyStorageIdentity {
  readonly physicalRoot: string;
  readonly file: string;
  readonly directories: readonly GenerationTuple[];
  readonly generation: GenerationTuple;
}

export interface OpenedNativeReadonlyStorage {
  readonly db: Database.Database;
  readonly physical: string;
  readonly identity: NativeReadonlyStorageIdentity;
  assertCurrent(): void;
  close(): void;
}

interface InternalOpenedReadonlyStorage extends OpenedNativeReadonlyStorage {
  readonly isClosed: () => boolean;
  readonly isIdlePoolEligible: () => boolean;
  readonly dbKeys: ReadonlySet<string>;
}

/** Descriptor/path generation checks plus SQLite's actual main filename. The
 * driver does not expose its private connection FD; do not claim FD binding. */
export function openNativeReadonlyStorage(projectPath: string): OpenedNativeReadonlyStorage {
  return openNativeReadonlyStorageInternal(projectPath);
}

const isOrdinaryFile = (st: BigIntStats): boolean =>
  st.isFile() && !st.isSymbolicLink() && st.nlink === 1n;

function openNativeReadonlyStorageInternal(projectPath: string): InternalOpenedReadonlyStorage {
  assertSafePath(projectPath);
  const resolvedProjectPath = path.resolve(projectPath);
  const physical = realpathSync.native(resolvedProjectPath);
  const physicalKey = normalizeProjectKey(physical);
  const parents = [
    physical,
    path.join(physical, WORKSPACE_DIRECTORY_NAME),
    path.join(physical, WORKSPACE_DIRECTORY_NAME, 'runtime'),
  ];
  const file = path.join(parents[2], 'pi-durable.sqlite');
  const fileKey = normalizeProjectKey(file);
  assertWithinProject(physical, file);

  const inspectChain = (
    expected?: NativeReadonlyStorageIdentity,
  ): NativeReadonlyStorageIdentity => {
    assertSafePath(projectPath);
    if (normalizeProjectKey(realpathSync.native(resolvedProjectPath)) !== physicalKey)
      throw new Error('native-read-storage-identity-changed');
    if (!expected && normalizeProjectKey(realpathSync.native(file)) !== fileKey)
      throw new Error('native-read-storage-identity-changed');
    const directories: GenerationTuple[] = [];
    for (let i = 0; i < parents.length; i += 1) {
      const stat = lstatSync(parents[i]!, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('native-read-storage-directory-unsupported');
      if (expected) {
        if (!matchesGeneration(stat, expected.directories[i]!))
          throw new Error('native-read-storage-identity-changed');
      } else directories.push(generation(stat));
    }
    const stat = lstatSync(file, { bigint: true });
    if (!isOrdinaryFile(stat)) throw new Error('native-read-storage-file-unsupported');
    if (expected) {
      if (!matchesGeneration(stat, expected.generation))
        throw new Error('native-read-storage-identity-changed');
      return expected;
    }
    return Object.freeze({
      physicalRoot: physicalKey,
      file: fileKey,
      directories: Object.freeze(directories),
      generation: generation(stat),
    });
  };

  const identity = (() => {
    try {
      return inspectChain();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error('native-read-storage-unavailable', { cause: error });
      throw error;
    }
  })();

  const fd = openSync(file, 'r');
  let db: Database.Database | undefined;
  let closed = false;
  let sqliteMainVerified = false;

  const assertDescriptorCurrent = () => {
    const descriptor = fstatSync(fd, { bigint: true });
    if (
      !descriptor.isFile() ||
      descriptor.nlink !== 1n ||
      !matchesGeneration(descriptor, identity.generation)
    )
      throw new Error('native-read-storage-identity-changed');
  };

  const verifySqliteMainOnce = () => {
    if (!db || sqliteMainVerified) return;
    const mains = (
      db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]
    ).filter((item) => item.name === 'main');
    if (
      mains.length !== 1 ||
      (mains[0].file !== file &&
        normalizeProjectKey(realpathSync.native(mains[0].file)) !== identity.file)
    )
      throw new Error('native-read-storage-sqlite-file-mismatch');
    sqliteMainVerified = true;
  };

  const assertCurrent = () => {
    if (closed) throw new Error('native-read-storage-closed');
    assertDescriptorCurrent();
    inspectChain(identity);
    verifySqliteMainOnce();
  };

  const isIdlePoolEligible = (): boolean => {
    if (closed || !db || !db.open || db.inTransaction) return false;
    try {
      const rootStat = lstatSync(resolvedProjectPath, { bigint: true });
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      const nowMs = Date.now();
      const steadyFile = (target: string, allowMissing: boolean): boolean => {
        try {
          const st = lstatSync(target, { bigint: true });
          return isOrdinaryFile(st) && !isWithinNativeDurableRacyGuard(st.mtimeNs, nowMs);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          return allowMissing && (code === 'ENOENT' || code === 'ENOTDIR');
        }
      };
      return steadyFile(file, false) && steadyFile(`${file}-wal`, true);
    } catch {
      return false;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    try {
      db?.close();
    } finally {
      closeSync(fd);
    }
  };

  try {
    assertDescriptorCurrent();
    db = openManagedSqliteDatabase(file, { readonly: true });
    assertCurrent();
    return {
      db,
      physical,
      identity,
      assertCurrent,
      close,
      isClosed: () => closed,
      isIdlePoolEligible,
      dbKeys: collectNativeDurableDbKeys(file),
    };
  } catch (error) {
    close();
    throw error;
  }
}

const writeForbidden = (detail = '') => new Error(`native-read-write-forbidden${detail}`);

/** Concrete reader over a genuinely readonly connection; mutations always refuse before SQL. */
class NativeReadonlyTransaction implements BetterSqliteTransactionContext {
  constructor(private readonly db: Database.Database) {}
  execSync = (): never => {
    throw writeForbidden();
  };
  runSync = (): never => {
    throw writeForbidden();
  };
  exec = (sql: string): Promise<void> => Promise.reject(writeForbidden(`:${sql.slice(0, 16)}`));
  run = (): Promise<void> => Promise.reject(writeForbidden());
  runCounted = (): Promise<number> => Promise.reject(writeForbidden());
  getSync<T extends object>(sql: string, ...params: SqliteValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }
  allSync<T extends object>(sql: string, ...params: SqliteValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return Promise.resolve(this.getSync<T>(sql, ...params));
  }
  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return Promise.resolve(this.allSync<T>(sql, ...params));
  }
}

/* ── Stat-Verified Short-Lived Readonly Handle Pool & Flight Scope ─────────── */

const IDLE_POOL_MAX = 4;
const IDLE_POOL_TTL_MS = 500;

interface IdlePooledHandle {
  readonly opened: InternalOpenedReadonlyStorage;
  readonly timer: ReturnType<typeof setTimeout>;
}

const idlePool = new Map<string, IdlePooledHandle>();
const activeFlightCounts = new Map<string, number>();
let poolListenerRegistered = false;

function ensurePoolLifecycleWired(): void {
  ensureNativeReadonlyCloserRegistered();
  if (poolListenerRegistered) return;
  poolListenerRegistered = true;
  registerNativeReadonlyEvictListener(evictIdlePoolByDbKeys);
}

function closeIdleEntry(key: string, entry: IdlePooledHandle): void {
  clearTimeout(entry.timer);
  idlePool.delete(key);
  try {
    entry.opened.close();
  } catch {
    /* best-effort close */
  }
}

function evictIdlePoolByDbKeys(dbKeys?: ReadonlySet<string>): void {
  if (dbKeys === undefined) {
    for (const [key, entry] of [...idlePool]) closeIdleEntry(key, entry);
    return;
  }
  for (const [key, entry] of [...idlePool]) {
    if ([...entry.opened.dbKeys].some((k) => dbKeys.has(k))) closeIdleEntry(key, entry);
  }
}

export function closeNativeReadonlyPool(projectPath?: string): void {
  if (projectPath === undefined) {
    evictIdlePoolByDbKeys(undefined);
    return;
  }
  const key = normalizeProjectKey(projectPath);
  const direct = idlePool.get(key);
  if (direct) closeIdleEntry(key, direct);
  evictIdlePoolByDbKeys(collectNativeDurableDbKeys(nativeDurableDbFileOf(projectPath)));
}

function checkoutIdleHandle(projectPath: string): InternalOpenedReadonlyStorage | undefined {
  const key = normalizeProjectKey(projectPath);
  const entry = idlePool.get(key);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  idlePool.delete(key);
  try {
    if (entry.opened.isClosed() || entry.opened.db.inTransaction) {
      entry.opened.close();
      return undefined;
    }
    entry.opened.assertCurrent();
    return entry.opened;
  } catch {
    try {
      entry.opened.close();
    } catch {
      /* ignore */
    }
    return undefined;
  }
}

function releaseOrPoolHandle(projectPath: string, opened: InternalOpenedReadonlyStorage): void {
  const key = normalizeProjectKey(projectPath);
  const inFlight = (activeFlightCounts.get(key) ?? 0) > 0;
  const canKeep =
    !opened.isClosed() &&
    opened.db.open &&
    !opened.db.inTransaction &&
    (inFlight || opened.isIdlePoolEligible());
  if (!canKeep) {
    opened.close();
    return;
  }
  ensurePoolLifecycleWired();
  const existing = idlePool.get(key);
  if (existing) closeIdleEntry(key, existing);
  if (idlePool.size >= IDLE_POOL_MAX) {
    const oldest = idlePool.entries().next().value;
    if (oldest) closeIdleEntry(oldest[0], oldest[1]);
  }
  const timer = setTimeout(() => {
    const current = idlePool.get(key);
    if (current?.opened === opened) closeIdleEntry(key, current);
  }, IDLE_POOL_TTL_MS);
  timer.unref?.();
  idlePool.set(key, { opened, timer });
}

function exitFlightScope(projectKey: string): void {
  const next = (activeFlightCounts.get(projectKey) ?? 1) - 1;
  if (next > 0) {
    activeFlightCounts.set(projectKey, next);
    return;
  }
  activeFlightCounts.delete(projectKey);
  const idle = idlePool.get(projectKey);
  if (idle && !idle.opened.isIdlePoolEligible()) {
    closeIdleEntry(projectKey, idle);
  }
}

/** Scope readonly SQLite handle reuse across await boundaries for one project; each snapshot stays fresh. */
export function runWithNativeReadonlyScope<T>(projectPath: string, fn: () => T): T {
  const key = normalizeProjectKey(projectPath);
  activeFlightCounts.set(key, (activeFlightCounts.get(key) ?? 0) + 1);
  let isPromise = false;
  try {
    const result = fn();
    if (
      result &&
      typeof result === 'object' &&
      'then' in result &&
      typeof (result as PromiseLike<unknown>).then === 'function'
    ) {
      isPromise = true;
      return (result as unknown as Promise<unknown>).finally(() =>
        exitFlightScope(key),
      ) as unknown as T;
    }
    return result;
  } finally {
    if (!isPromise) exitFlightScope(key);
  }
}

let synchronousConnection:
  | { projectKey: string; opened: InternalOpenedReadonlyStorage }
  | undefined;

const assertSyncResult = <T>(result: T): T => {
  if (result && typeof result === 'object' && 'then' in result)
    throw new Error('native-read-async-snapshot-forbidden');
  return result;
};

const getRetainedConnection = (
  projectKey: string,
  requireIdleTx: boolean,
): InternalOpenedReadonlyStorage | undefined =>
  synchronousConnection?.projectKey === projectKey &&
  !synchronousConnection.opened.isClosed() &&
  (!requireIdleTx || !synchronousConnection.opened.db.inTransaction)
    ? synchronousConnection.opened
    : undefined;

/** Reuse only a connection during one synchronous guard chain, never its read
 * transaction or authority results. Each snapshot below is still fresh. */
export function withNativeReadonlyConnection<T>(projectPath: string, read: () => T): T {
  const projectKey = normalizeProjectKey(projectPath);
  const retained = getRetainedConnection(projectKey, false);
  if (retained) {
    retained.assertCurrent();
    const result = assertSyncResult(read());
    retained.assertCurrent();
    return result;
  }
  const opened = checkoutIdleHandle(projectPath) ?? openNativeReadonlyStorageInternal(projectPath);
  const previous = synchronousConnection;
  synchronousConnection = { projectKey, opened };
  let failed = false;
  try {
    const result = assertSyncResult(read());
    opened.assertCurrent();
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    synchronousConnection = previous;
    if (failed) opened.close();
    else releaseOrPoolHandle(projectPath, opened);
  }
}

function runSnapshotOnOpened<T>(
  projectPath: string,
  opened: InternalOpenedReadonlyStorage,
  retained: boolean,
  read: (opened: InternalOpenedReadonlyStorage) => T,
): T {
  let failed = false;
  try {
    if (retained) opened.assertCurrent();
    opened.db.exec('BEGIN');
    const result = assertSyncResult(read(opened));
    opened.assertCurrent();
    opened.db.exec('COMMIT');
    return result;
  } catch (error) {
    failed = true;
    if (retained && opened.db.inTransaction) {
      try {
        opened.db.exec('ROLLBACK');
      } catch (rollbackError) {
        if (synchronousConnection?.opened === opened) synchronousConnection = undefined;
        opened.close();
        throw new AggregateError([error, rollbackError], 'native-read-snapshot-rollback-failed', {
          cause: rollbackError,
        });
      }
    }
    throw error;
  } finally {
    if (!retained) {
      if (failed) opened.close();
      else releaseOrPoolHandle(projectPath, opened);
    }
  }
}

/** Run a fresh read-snapshot probe on an active scoped/synchronous readonly handle when present. */
export function tryProbeInActiveNativeReadonlyScope(
  projectPath: string,
  probe: (db: Database.Database) => void,
): boolean {
  const projectKey = normalizeProjectKey(projectPath);
  const retained = getRetainedConnection(projectKey, true);
  if (!retained && (activeFlightCounts.get(projectKey) ?? 0) === 0) return false;
  let opened = retained;
  if (!opened) {
    try {
      opened = checkoutIdleHandle(projectPath) ?? openNativeReadonlyStorageInternal(projectPath);
    } catch {
      return false;
    }
  }
  runSnapshotOnOpened(projectPath, opened, Boolean(retained), (h) => probe(h.db));
  return true;
}

/** Each callback sees a fresh read snapshot; no queue, owner, lease or recovery. */
export function withNativeReadonlySnapshot<T>(
  projectPath: string,
  read: (tx: BetterSqliteTransactionContext, storage: NativeReadonlyStorageIdentity) => T,
): T {
  const retained = getRetainedConnection(normalizeProjectKey(projectPath), true);
  const opened =
    retained ?? checkoutIdleHandle(projectPath) ?? openNativeReadonlyStorageInternal(projectPath);
  return runSnapshotOnOpened(projectPath, opened, Boolean(retained), (h) =>
    read(new NativeReadonlyTransaction(h.db), h.identity),
  );
}
