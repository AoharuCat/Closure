import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  foldPathForDenyOrKey,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteStorage,
} from '@earendil-works/pi-durable/storage/sqlite';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { DOCUMENT_PARSE_KEY_SEPARATOR } from '@closure/shell-core/core/l3RuntimePorts';
import type {
  BetterSqliteAdapter,
  BeforeCommitHook,
  BetterSqliteTransactionContext,
} from './sqliteAdapter';
import { BetterSqliteAdapter as Adapter } from './sqliteAdapter';
import { applyClosurePiHostSchema } from './hostSchema';
import { installClosurePiDurableTableIndexes } from './hostSchemaIndexes';
import { DEFAULT_SINGLE_INSTANCE_LEASE_MS, OwnerFence } from './ownerFence';
import { HostFactBuffer } from './hostFacts';
import { compactHistoricalAttemptSnapshots } from './piBlobStore';
import { invalidateNativeDurableCachesForDbPath } from './nativeReadonlyCacheState';

// ── MR-3 D1：正式 Storage 引导（S-01/S-02）──
//
// 引导序：
// 1. existing-only：缺库即 typed `missing-store` 拒开（不建目录/不建库）。
// 2. 宿主 schema（closure_pi_*，独立版本线）——尚未装 fence。
// 3. owner CAS 获取（acquire 本身就是 CAS：无行首取 / 本人续约 / 他人过期接棒 / 他人在租拒）。
// 4. 装 fence guard + beforeCommit（宿主事实同批 drain）+ rollback 清理。
// 5. `SqliteStorage.open`：上游 durable_* 迁移在 fence 之下执行（锁内高版本 → 拒开）。
//
// synchronous FULL：宿主 direct 短事务与 durable 批提交同库同 journal，全部 fsync。

export const STARTUP_HISTORICAL_COMPACTION_MAX_ROWS = 32;
export const STARTUP_HISTORICAL_COMPACTION_MAX_DURATION_MS = 250;

/** 打开失败的可分类原因（StoreResult 风格 reason 字段）。 */
export type ClosurePiStorageFailureReason = 'missing-store' | 'owner-conflict';

export class ClosurePiStorageOpenError extends Error {
  constructor(
    readonly reason: ClosurePiStorageFailureReason,
    readonly detail?: unknown,
  ) {
    super(`closure pi-durable storage open failed: ${reason}`);
    this.name = 'ClosurePiStorageOpenError';
  }
}

export interface ClosurePiStorageOptions {
  /** per-project `.closure/runtime/pi-durable.sqlite` 绝对路径。 */
  readonly dbPath: string;
  /** `existing-only` 启动恢复只开已存在的库；`create` 允许首个接纳时建库。 */
  readonly openMode: 'create' | 'existing-only';
  /** 单写 owner 身份（进程级稳定 ID）。 */
  readonly ownerId: string;
  readonly leaseDurationMs?: number;
  readonly busyTimeoutMs?: number;
  readonly now?: () => number;
  /** 复用的宿主事实缓冲（factory 持有并注入 gate/compaction）。 */
  readonly facts?: HostFactBuffer;
  /** COMMMIT 前同批钩子（fence 复核之后执行）；默认仅 drain facts。 */
  readonly beforeCommit?: BeforeCommitHook;
  /**
   * Narrow namespace preflight, executed after the adapter opens but before host
   * migration/replay. It must use only its transaction argument and throw before any
   * persistent effect. This is not a general arbitrary-store callback.
   */
  readonly beforeHostSchema?: (transaction: BetterSqliteTransactionContext) => void;
  /**
   * 宿主 schema 事务内附加应用的派生 schema（M4 LCM v1 等独立版本线；
   * 与 closure_pi_* 同事务原子应用，缺省不应用任何附加 schema）。
   */
  readonly extraSchema?: (tx: BetterSqliteTransactionContext, nowMs: number) => void;
}

export interface ClosurePiStorageHandle {
  readonly adapter: BetterSqliteAdapter;
  readonly storage: SqliteStorage;
  readonly fence: OwnerFence;
  readonly facts: HostFactBuffer;
}

// Only already-started canonical opens are joined. This is process-local
// connection lifecycle, not evidence that a missing native table is safe.
const openingStores = new Map<string, Set<Promise<ClosurePiStorageHandle>>>();

export function openingStoreKey(dbPath: string): string {
  let current = path.resolve(dbPath);
  const tail: string[] = [];
  // Bootstrap may not have created runtime/ or the database yet. Resolve its
  // existing ancestor so the key stays the same after creation and via aliases.
  for (;;) {
    try {
      current = path.join(realpathSync.native(current), ...tail.reverse());
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        current = path.resolve(dbPath);
        break;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return foldPathForDenyOrKey(current);
}

export function pendingClosurePiStorageOpen(dbPath: string): Promise<unknown> | undefined {
  const openings = openingStores.get(openingStoreKey(dbPath));
  if (openings === undefined) return undefined;
  const ready = Promise.all(openings);
  // A FIFO writer may only await this snapshot after an earlier callback ends.
  // Keep that delay from reporting an unhandled rejection; its await still throws.
  void ready.catch(() => undefined);
  return ready;
}

export function openClosurePiStorage(
  options: ClosurePiStorageOptions,
): Promise<ClosurePiStorageHandle> {
  let resolve!: (handle: ClosurePiStorageHandle) => void;
  let reject!: (error: unknown) => void;
  const opening = new Promise<ClosurePiStorageHandle>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const key = openingStoreKey(options.dbPath);
  const openings = openingStores.get(key) ?? new Set<Promise<ClosurePiStorageHandle>>();
  openings.add(opening);
  openingStores.set(key, openings);
  const settled = () => {
    openings.delete(opening);
    if (openings.size === 0 && openingStores.get(key) === openings) openingStores.delete(key);
  };
  // Register before bootstrap publishes host schema or starts an async native
  // migration. Each caller still receives its own owner-qualified connection.
  void opening.then(settled, settled);
  try {
    void openClosurePiStorageConnection(options).then(resolve, reject);
  } catch (error) {
    reject(error);
  }
  return opening;
}

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'binary');
const DOCUMENT_PARSE_V2_KINDS = ['"closure.documentParseJob"', '"closure.documentParseSources"'];

function resolveDurableMigrationBackupDir(
  dbPath: string,
  fromVersion: number,
  nowMs: number,
): string {
  const dir = path.dirname(path.resolve(dbPath));
  const parentName = path.basename(path.dirname(dir)).toLowerCase();
  const baseRoot =
    path.basename(dir).toLowerCase() === 'runtime' &&
    (parentName === WORKSPACE_DIRECTORY_NAME || parentName === LEGACY_WORKSPACE_DIRECTORY_NAME)
      ? path.dirname(dir)
      : dir;
  return path.join(
    baseRoot,
    'migration-backup',
    `pi-durable-v${fromVersion}-to-v${CURRENT_SQLITE_SCHEMA_VERSION}-${nowMs}`,
  );
}

async function createVerifiedDurablePreMigrationBackup(
  adapter: BetterSqliteAdapter,
  dbPath: string,
  fromVersion: number,
  nowMs: number,
): Promise<string> {
  const backupDir = resolveDurableMigrationBackupDir(dbPath, fromVersion, nowMs);
  mkdirSync(backupDir, { recursive: true });
  const backupGzPath = path.join(backupDir, 'pi-durable.sqlite.gz');
  const tempSnapshot = path.join(os.tmpdir(), `closure-pi-v${fromVersion}-${randomUUID()}.sqlite`);
  try {
    await adapter.run('VACUUM INTO ?', tempSnapshot);
    const bytes = readFileSync(tempSnapshot);
    if (
      bytes.byteLength < SQLITE_HEADER.byteLength ||
      !bytes.subarray(0, 16).equals(SQLITE_HEADER)
    ) {
      throw new Error('pi-durable-pre-migration-backup-invalid-header');
    }
    const verifyDb = openManagedSqliteDatabase(tempSnapshot, {
      readonly: true,
      fileMustExist: true,
      queryOnly: true,
      trackForShutdown: false,
    });
    try {
      if (verifyDb.pragma('quick_check', { simple: true }) !== 'ok') {
        throw new Error('pi-durable-pre-migration-backup-corrupt');
      }
    } finally {
      verifyDb.close();
    }
    atomicWriteFileSync(backupGzPath, gzipSync(bytes));
    return backupGzPath;
  } finally {
    rmSync(tempSnapshot, { force: true });
  }
}

/**
 * Pi 1.8.0 Schema v2→v3 升级前保护（仅当磁盘已有 durable_schema 且版本 < 3 时触发）：
 * 1. 通过 SQLite `VACUUM INTO` 生成一致、校验通过的 gzip 备份（`.sqlite.gz` 不含未归属 SQLite 魔数，
 *    不触发 `restoreProtection` 误拒且可无损解压回退）。
 * 2. 在 fence 事务内将历史 `closure.documentParseJob` / `closure.documentParseSources` 文档键中的
 *    `\0` 分隔符迁移为 `\n`（同步更新 `key_value` 与 `record.key`），使上游 v3 纯文本迁移零拒、零损通过。
 */
async function prepareDurableSchemaV2ToV3Upgrade(
  adapter: BetterSqliteAdapter,
  dbPath: string,
  now: () => number,
): Promise<void> {
  const hasDurableSchema =
    adapter.querySync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_schema'",
    ).length > 0;
  if (!hasDurableSchema) return;
  const schemaRow = adapter.querySync<{ version: number }>(
    'SELECT version FROM durable_schema WHERE singleton = 1',
  )[0];
  if (!schemaRow || schemaRow.version >= CURRENT_SQLITE_SCHEMA_VERSION) return;

  if (dbPath !== ':memory:' && existsSync(dbPath)) {
    await createVerifiedDurablePreMigrationBackup(adapter, dbPath, schemaRow.version, now());
  }

  if (schemaRow.version < 3) {
    const hasDocuments =
      adapter.querySync<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
      ).length > 0;
    if (!hasDocuments) return;
    adapter.transactionSync((tx) => {
      const rows = tx.allSync<{ id: number; key_value: string; record: string }>(
        'SELECT id, key_value, record FROM documents WHERE kind IN (?, ?)',
        DOCUMENT_PARSE_V2_KINDS[0],
        DOCUMENT_PARSE_V2_KINDS[1],
      );
      for (const row of rows) {
        let oldKey: unknown;
        try {
          oldKey = JSON.parse(row.key_value);
        } catch {
          continue;
        }
        if (typeof oldKey !== 'string' || !oldKey.includes('\0')) continue;
        const sep = oldKey.indexOf('\0');
        const newKey = oldKey.slice(0, sep) + DOCUMENT_PARSE_KEY_SEPARATOR + oldKey.slice(sep + 1);
        if (newKey.includes('\0')) {
          throw new Error('pi-durable-v3-document-key-contains-extra-nul');
        }
        const parsedRecord = JSON.parse(row.record) as Record<string, unknown>;
        if (parsedRecord.key === oldKey) {
          parsedRecord.key = newKey;
        }
        tx.runSync(
          'UPDATE documents SET key_value = ?, record = ? WHERE id = ?',
          JSON.stringify(newKey),
          JSON.stringify(parsedRecord),
          row.id,
        );
      }
    });
  }
}

/** Idempotent partial expression indexes on `entries` for character-graph & git-restore lookups. */
function ensureClosurePiEntriesIndexes(adapter: BetterSqliteAdapter): void {
  const hasEntries =
    adapter.querySync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'entries'",
    ).length > 0;
  if (!hasEntries) return;
  adapter.transactionSync((tx) => {
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_entries_char_graph_author_read ON entries (
      json_extract(record,'$.data.packet.registryId'),
      json_extract(record,'$.data.event.kind'),
      json_extract(record,'$.data.event.factsHash'),
      json_extract(record,'$.data.packet.source.sha256'),
      id
    ) WHERE json_extract(record,'$.kind')='closure.character-graph-action'`);
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_entries_char_graph_command ON entries (
      json_extract(record,'$.data.packet.registryId'),
      json_extract(record,'$.data.event.kind'),
      id
    ) WHERE json_extract(record,'$.kind')='closure.character-graph-action'`);
    tx.runSync(`CREATE INDEX IF NOT EXISTS closure_pi_entries_git_restore ON entries (
      json_extract(record,'$.data.packet.projectPath'),
      json_extract(record,'$.data.packet.actionId'),
      id
    ) WHERE json_extract(record,'$.kind')='closure.git-restore-action'`);
    installClosurePiDurableTableIndexes(tx);
  });
}

function openClosurePiStorageConnection(
  options: ClosurePiStorageOptions,
): Promise<ClosurePiStorageHandle> {
  const now = options.now ?? Date.now;
  invalidateNativeDurableCachesForDbPath(options.dbPath);
  if (options.openMode === 'existing-only' && !existsSync(options.dbPath)) {
    return Promise.reject(new ClosurePiStorageOpenError('missing-store', options.dbPath));
  }
  const facts = options.facts ?? new HostFactBuffer();
  const adapter = Adapter.open(options.dbPath, { busyTimeoutMs: options.busyTimeoutMs });
  let fence: OwnerFence;
  try {
    // ① 宿主 schema（closure_pi_*；独立版本线，不触碰 durable_* / MR-1 schema7 表）
    //    + 可选附加派生 schema（同一事务，原子）。
    adapter.transactionSync((tx) => {
      const nowMs = now();
      if (options.beforeHostSchema !== undefined) options.beforeHostSchema(tx);
      applyClosurePiHostSchema(tx, nowMs);
      if (options.extraSchema !== undefined) options.extraSchema(tx, nowMs);
    });
    // ② owner CAS。acquire 失败（他人在租）→ typed owner-conflict，连接即关。
    fence = OwnerFence.acquire(adapter, {
      ownerId: options.ownerId,
      leaseDurationMs: options.leaseDurationMs ?? DEFAULT_SINGLE_INSTANCE_LEASE_MS,
      now,
    });
    // ②.5 Wave 12：持独占写租后对历史终态大行（>64KB）执行受限批量/时限的无损 v1→v2 瘦身
    // （仅改 closure_pi_attempts.outcome_json.externalAuthoritySnapshot，绝不碰 binding_json；
    // 无候选行时零写事务零耗时）。
    try {
      compactHistoricalAttemptSnapshots(adapter, {
        maxRows: STARTUP_HISTORICAL_COMPACTION_MAX_ROWS,
        maxDurationMs: STARTUP_HISTORICAL_COMPACTION_MAX_DURATION_MS,
      });
    } catch {
      // best-effort startup compaction must never block storage open
    }
  } catch (error) {
    // 引导失败：事务已各自回滚，不留半开连接（close 幂等）。
    void adapter.close().catch(() => undefined);
    if (error instanceof Error && error.name === 'OwnerRejectedError') {
      return Promise.reject(new ClosurePiStorageOpenError('owner-conflict', error));
    }
    return Promise.reject(error);
  }
  // ③ fence + 同批 drain + 回滚清理装进适配器；此后一切写事务（含上游迁移）受 fence。
  const drain: BeforeCommitHook = options.beforeCommit ?? ((tx) => facts.drain(tx));
  adapter.setTransactionHooks({
    fenceGuard: (tx) => fence.guard(tx),
    beforeCommit: drain,
    onRollback: () => facts.discard(),
  });
  // ③.5 Pi 1.8.0 Schema v2→v3 迁移前保护（仅旧版本库触发：校验 gzip 备份 + NUL 键分隔符迁移）。
  // ④ 上游 durable_* 迁移 + 元数据读取（fence 之下；更高版本 → 上游拒开且不降级）。
  return prepareDurableSchemaV2ToV3Upgrade(adapter, options.dbPath, now).then(
    () =>
      SqliteStorage.open(adapter).then(
        (storage) => {
          ensureClosurePiEntriesIndexes(adapter);
          return { adapter, storage, fence, facts };
        },
        (error: unknown) => {
          // SqliteStorage.open 失败时已自行 close facade；宿主 owner 行保持（下一 owner
          // 按 lease 规则接棒），不留执行假象。
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        },
      ),
    (error: unknown) => {
      void adapter.close().catch(() => undefined);
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    },
  );
}

import { registerWriteLockNativeHooks } from '@closure/shell-core/core/writeLockHooks';
registerWriteLockNativeHooks({ pendingClosurePiStorageOpen: pendingClosurePiStorageOpen as never });
