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

const generation = (stat: BigIntStats) => {
  if (stat.ino === 0n) throw new Error('native-read-storage-identity-unavailable');
  return Object.freeze({
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeNs: String(stat.birthtimeNs),
  });
};
export interface NativeReadonlyStorageIdentity {
  readonly physicalRoot: string;
  readonly file: string;
  readonly directories: readonly ReturnType<typeof generation>[];
  readonly generation: ReturnType<typeof generation>;
}

export interface OpenedNativeReadonlyStorage {
  readonly db: Database.Database;
  readonly physical: string;
  readonly identity: NativeReadonlyStorageIdentity;
  assertCurrent(): void;
  close(): void;
}

/** Descriptor/path generation checks plus SQLite's actual main filename. The
 * driver does not expose its private connection FD; do not claim FD binding. */
export function openNativeReadonlyStorage(projectPath: string): OpenedNativeReadonlyStorage {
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
  const capture = (): NativeReadonlyStorageIdentity => {
    assertSafePath(projectPath);
    if (
      normalizeProjectKey(realpathSync.native(resolvedProjectPath)) !== physicalKey ||
      normalizeProjectKey(realpathSync.native(file)) !== fileKey
    )
      throw new Error('native-read-storage-identity-changed');
    const directories = parents.map((parent) => {
      const stat = lstatSync(parent, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('native-read-storage-directory-unsupported');
      return generation(stat);
    });
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n)
      throw new Error('native-read-storage-file-unsupported');
    return Object.freeze({
      physicalRoot: physicalKey,
      file: fileKey,
      directories: Object.freeze(directories),
      generation: generation(stat),
    });
  };
  const identity = (() => {
    try {
      return capture();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error('native-read-storage-unavailable', { cause: error });
      throw error;
    }
  })();
  const identityJson = JSON.stringify(identity);
  const generationJson = JSON.stringify(identity.generation);
  const fd = openSync(file, 'r');
  let db: Database.Database | undefined;
  let closed = false;
  const assertDescriptorCurrent = () => {
    const descriptor = fstatSync(fd, { bigint: true });
    if (
      !descriptor.isFile() ||
      descriptor.nlink !== 1n ||
      JSON.stringify(generation(descriptor)) !== generationJson
    )
      throw new Error('native-read-storage-identity-changed');
  };
  const assertCurrent = () => {
    if (closed) throw new Error('native-read-storage-closed');
    assertDescriptorCurrent();
    if (JSON.stringify(capture()) !== identityJson)
      throw new Error('native-read-storage-identity-changed');
    if (db) {
      const mains = (
        db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]
      ).filter((item) => item.name === 'main');
      if (
        mains.length !== 1 ||
        (mains[0].file !== file &&
          normalizeProjectKey(realpathSync.native(mains[0].file)) !== identity.file)
      )
        throw new Error('native-read-storage-sqlite-file-mismatch');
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
    return { db, physical, identity, assertCurrent, close };
  } catch (error) {
    close();
    throw error;
  }
}

/** Concrete reader over a genuinely readonly connection. Mutation methods exist
 * only to satisfy original native selector types and always refuse, before SQL. */
class NativeReadonlyTransaction implements BetterSqliteTransactionContext {
  constructor(private readonly db: Database.Database) {}
  execSync(_sql: string): never {
    throw new Error('native-read-write-forbidden');
  }
  runSync(_sql: string, ..._params: SqliteValue[]): never {
    throw new Error('native-read-write-forbidden');
  }
  exec(sql: string): Promise<void> {
    return Promise.reject(new Error(`native-read-write-forbidden:${sql.slice(0, 16)}`));
  }
  run(_sql: string, ..._params: SqliteValue[]): Promise<void> {
    return Promise.reject(new Error('native-read-write-forbidden'));
  }
  runCounted(_sql: string, ..._params: SqliteValue[]): Promise<number> {
    return Promise.reject(new Error('native-read-write-forbidden'));
  }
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

let synchronousConnection:
  | { projectPath: string; opened: ReturnType<typeof openNativeReadonlyStorage> }
  | undefined;

/** Reuse only a connection during one synchronous guard chain, never its read
 * transaction or authority results. Each snapshot below is still fresh. */
export function withNativeReadonlyConnection<T>(projectPath: string, read: () => T): T {
  const retained =
    synchronousConnection?.projectPath === projectPath ? synchronousConnection.opened : undefined;
  if (retained) {
    retained.assertCurrent();
    const result = read();
    if (result && typeof result === 'object' && 'then' in result)
      throw new Error('native-read-async-snapshot-forbidden');
    retained.assertCurrent();
    return result;
  }
  const opened = openNativeReadonlyStorage(projectPath);
  const previous = synchronousConnection;
  synchronousConnection = { projectPath, opened };
  try {
    const result = read();
    if (result && typeof result === 'object' && 'then' in result)
      throw new Error('native-read-async-snapshot-forbidden');
    opened.assertCurrent();
    return result;
  } finally {
    synchronousConnection = previous;
    opened.close();
  }
}

/** Each callback sees a fresh read snapshot; no queue, owner, lease or recovery. */
export function withNativeReadonlySnapshot<T>(
  projectPath: string,
  read: (tx: BetterSqliteTransactionContext, storage: NativeReadonlyStorageIdentity) => T,
): T {
  // A nested transaction needs its own connection; sharing its snapshot would
  // hide changes from the existing before/after bookends.
  const retained =
    synchronousConnection?.projectPath === projectPath &&
    !synchronousConnection.opened.db.inTransaction
      ? synchronousConnection.opened
      : undefined;
  const opened = retained ?? openNativeReadonlyStorage(projectPath);
  try {
    if (retained) opened.assertCurrent();
    opened.db.exec('BEGIN');
    const result = read(new NativeReadonlyTransaction(opened.db), opened.identity);
    if (result && typeof result === 'object' && 'then' in result)
      throw new Error('native-read-async-snapshot-forbidden');
    opened.assertCurrent();
    opened.db.exec('COMMIT');
    return result;
  } catch (error) {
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
    if (!retained) opened.close();
  }
}
