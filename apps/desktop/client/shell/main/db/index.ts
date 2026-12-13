import { initVectorProjection } from './vectorProjectionSchema';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { resolveRegistryStateRoot } from './registryStateRoot';
import { loadSqliteVec, resetSqliteVecState } from './sqliteVecLoader';
import { migrateWorldSliceCompositeIdentity } from './worldSliceIdentityMigration';
import { migrateMaterialProjectIdentity } from './materialIdentityMigration';
import { getLogger } from '../logger';
import { initSdkNwmGenerationSchema } from './sdkNwmSchema';
import { reconcileLegacyCaseDuplicateProjectsOnDb as reconcileLegacyCaseDuplicateProjects } from './legacyCaseReconcile';
import {
  PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID,
  runPreFkOrphanCleanupMigration,
  type PreFkOrphanCleanupResult,
} from './preFkOrphanCleanup';
import {
  applyBoundedSqliteMemoryPragmas,
  registerSqliteMemoryShrinker,
  shrinkSqliteConnectionMemory,
} from './sqliteConnectionMemory';

export {
  PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID,
  runPreFkOrphanCleanupMigration,
  type PreFkOrphanCleanupResult,
};

let db: Database.Database;
let initializationFailure: { connection: Database.Database; error: AggregateError } | undefined;

export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface ManagedSqliteOptions {
  readonly?: boolean;
  fileMustExist?: boolean;
  timeout?: number;
  busyTimeoutMs?: number;
  journalMode?: 'WAL' | 'DELETE' | 'MEMORY' | 'OFF' | 'KEEP';
  synchronous?: 'OFF' | 'NORMAL' | 'FULL' | 'EXTRA';
  queryOnly?: boolean;
  enforceForeignKeys?: boolean;
  /** Track this handle for graceful checkpoint + close in `closeAllDbs()`. Default: true. */
  trackForShutdown?: boolean;
  /**
   * Optional hook invoked AFTER WAL/busy_timeout are configured and BEFORE
   * `PRAGMA foreign_keys = ON` is enabled (for schema creation, legacy table
   * rebuilds, and idempotent pre-FK orphan cleanup).
   */
  beforeEnableForeignKeys?: (db: Database.Database) => void;
}

const managedSqliteConnections = new Set<WeakRef<Database.Database>>();
const managedDbClosers = new Set<() => void>();

function pruneClosedManagedConnections(): void {
  for (const ref of managedSqliteConnections) {
    const conn = ref.deref();
    if (!conn || !conn.open) {
      managedSqliteConnections.delete(ref);
    }
  }
}

export function registerManagedDbCloser(closer: () => void): () => void {
  managedDbClosers.add(closer);
  return () => {
    managedDbClosers.delete(closer);
  };
}

function safeCheckpointAndClose(conn: Database.Database): void {
  if (!conn.open) return;
  try {
    if (!conn.readonly) {
      conn.pragma('wal_checkpoint(TRUNCATE)');
    }
  } catch {
    // Best-effort WAL truncate before close — never block closing the handle.
  }
  try {
    conn.close();
  } catch {
    // Ignore close errors during shutdown fan-out.
  }
}

/**
 * 统一受管 SQLite 打开工厂（M-P0-07 + W2A 单源）：
 * - 统一配置 `busy_timeout = 5000` 与 `journal_mode = WAL`；
 * - 支持只读打开（`readonly` / `fileMustExist` / `queryOnly`）、序列化 Buffer 与托管关闭登记；
 * - 强制开启 `PRAGMA foreign_keys = ON` 并断言返回值 === 1（除非显式 `enforceForeignKeys: false`）。
 */
export function openManagedSqliteDatabase(
  dbPath: string | Buffer,
  options: ManagedSqliteOptions = {},
): Database.Database {
  const readonly = options.readonly === true;
  const busyTimeoutMs =
    typeof options.busyTimeoutMs === 'number' &&
    Number.isFinite(options.busyTimeoutMs) &&
    options.busyTimeoutMs >= 0
      ? Math.floor(options.busyTimeoutMs)
      : DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  const journalMode = options.journalMode ?? 'WAL';
  const enforceForeignKeys = options.enforceForeignKeys !== false;
  const isBuffer = Buffer.isBuffer(dbPath);
  const ctorOpts: Database.Options = {};
  if (readonly) ctorOpts.readonly = true;
  if (options.fileMustExist === true) ctorOpts.fileMustExist = true;
  if (
    typeof options.timeout === 'number' &&
    Number.isFinite(options.timeout) &&
    options.timeout >= 0
  ) {
    ctorOpts.timeout = Math.floor(options.timeout);
  }
  const hasCtorOpts = Object.keys(ctorOpts).length > 0;

  const owned = hasCtorOpts ? new Database(dbPath, ctorOpts) : new Database(dbPath);
  try {
    owned.pragma(`busy_timeout = ${busyTimeoutMs}`);
    if (options.queryOnly === true) {
      owned.pragma('query_only = ON');
    }
    if (!readonly) {
      if (!isBuffer && dbPath !== ':memory:' && journalMode !== 'KEEP') {
        owned.pragma(`journal_mode = ${journalMode}`);
      }
      if (options.synchronous) {
        owned.pragma(`synchronous = ${options.synchronous}`);
      }
    }
    applyBoundedSqliteMemoryPragmas(owned, {
      readonly,
      isMemoryOrBuffer: isBuffer || dbPath === ':memory:',
    });
    if (!readonly && options.beforeEnableForeignKeys) {
      options.beforeEnableForeignKeys(owned);
    }
    if (enforceForeignKeys) {
      owned.pragma('foreign_keys = ON');
      const fkActive = owned.pragma('foreign_keys', { simple: true });
      if (Number(fkActive) !== 1) {
        throw new Error(
          `SQLite PRAGMA foreign_keys = ON assertion failed (got ${String(fkActive)})`,
        );
      }
    }
    if (options.trackForShutdown !== false) {
      pruneClosedManagedConnections();
      managedSqliteConnections.add(new WeakRef(owned));
    }
    return owned;
  } catch (error) {
    try {
      owned.close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        'Managed SQLite database initialization and close both failed.',
        { cause: error },
      );
    }
    throw error;
  }
}

// Home 单源 = os.homedir()（与 agent / local-bff 侧及 craftKbPaths / materialIndexer /
// authorProfileHandlers 一致；tests mock node:os 的 homedir 到 throwaway home）。
function getDbPath(): string {
  const dataDir = resolveRegistryStateRoot();
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  return path.join(dataDir, 'projects.db');
}

export function isDbOpen(): boolean {
  return Boolean(db || initializationFailure);
}

export function getDb(): Database.Database {
  if (initializationFailure) throw initializationFailure.error;
  if (!db) {
    const dbPath = getDbPath();
    const existedBeforeOpen = existsSync(dbPath);
    const owned = new Database(dbPath);
    db = owned;
    try {
      owned.pragma(`busy_timeout = ${DEFAULT_SQLITE_BUSY_TIMEOUT_MS}`);
      owned.pragma('journal_mode = WAL');
      applyBoundedSqliteMemoryPragmas(owned, { readonly: false });
      // Load sqlite-vec before initSchema when vec0 tables exist; best-effort fallback to FTS5.
      if (
        owned
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE name IN ('entry_vec','closure_craft_vec') LIMIT 1",
          )
          .get()
      )
        loadSqliteVec(owned);
      runPreFkOrphanCleanupMigration(owned, {
        dbFilePath: dbPath,
        existedBeforeOpen,
        finalizeLedger: false,
      });
      initSchema(owned);
      runPreFkOrphanCleanupMigration(owned, {
        dbFilePath: dbPath,
        existedBeforeOpen: false,
        finalizeLedger: true,
      });
      owned.pragma('foreign_keys = ON');
      const fkActive = owned.pragma('foreign_keys', { simple: true });
      if (Number(fkActive) !== 1) {
        throw new Error(
          `projects.db PRAGMA foreign_keys = ON assertion failed (got ${String(fkActive)})`,
        );
      }
      const caseReconcile = reconcileLegacyCaseDuplicateProjects(owned);
      if (caseReconcile.mergedGroups > 0 || caseReconcile.normalizedProjectIds.length > 0) {
        try {
          getLogger().info(
            caseReconcile,
            'projects.db legacy Windows drive-case duplicate rows reconciled',
          );
        } catch {
          // Logger may be uninitialized in isolated unit tests.
        }
      }
    } catch (error) {
      try {
        owned.close();
      } catch (closeError) {
        const refused = new AggregateError(
          [error, closeError],
          'Database initialization and owned connection close both failed; this connection is refused until explicitly closed.',
          { cause: error },
        );
        initializationFailure = { connection: owned, error: refused };
        throw refused;
      }
      if (db === owned) {
        db = undefined as unknown as Database.Database;
        resetSqliteVecState();
      }
      throw error;
    }
  }
  return db;
}

// 关闭并释放 SQLite 句柄。WAL 模式下句柄不关，Windows 无法删除底层文件
// （进程持有文件锁），测试清理与应用退出都依赖此方法显式释放。
export function closeDb(): void {
  for (const closer of [...managedDbClosers]) {
    try {
      closer();
    } catch {
      // Best-effort closer fan-out; never block closing the registry handle.
    }
  }
  const owned = initializationFailure?.connection ?? db;
  if (owned) {
    try {
      if (owned.open && !owned.readonly) {
        owned.pragma('wal_checkpoint(TRUNCATE)');
      }
    } catch {
      // Best-effort WAL truncate before close — never block closing the handle.
    }
    owned.close();
    if (db === owned) {
      db = undefined as unknown as Database.Database;
      // Reset only after this exact connection has actually closed.
      resetSqliteVecState();
    }
    if (initializationFailure?.connection === owned) initializationFailure = undefined;
  }
}

/**
 * 进程退出/测试清理统一关闭所有受管 SQLite 连接（项目单库、托管打开连接与全局注册库）。
 * 绝不懒开任何新连接。
 */
export function closeAllDbs(): void {
  for (const closer of [...managedDbClosers]) {
    try {
      closer();
    } catch {
      // Best-effort closer fan-out.
    }
  }
  for (const ref of [...managedSqliteConnections]) {
    managedSqliteConnections.delete(ref);
    const conn = ref.deref();
    if (conn) {
      safeCheckpointAndClose(conn);
    }
  }
  closeDb();
}

export function shrinkAllManagedSqliteMemory(): number {
  let shrunk = 0;
  for (const ref of managedSqliteConnections) {
    const conn = ref.deref();
    if (!conn || !conn.open) {
      managedSqliteConnections.delete(ref);
      continue;
    }
    if (shrinkSqliteConnectionMemory(conn)) shrunk += 1;
  }
  if (db?.open && shrinkSqliteConnectionMemory(db)) shrunk += 1;
  return shrunk;
}

registerSqliteMemoryShrinker(shrinkAllManagedSqliteMemory);

(globalThis as { __closureCloseDbForTest?: () => void }).__closureCloseDbForTest = closeAllDbs;

// External-content FTS5 table over `closure_entry` using trigram tokenization for CJK + BM25.
// `index_text` carries chapter-chunk contextual prefixes (NULL on non-chapter rows so FTS5 skips it).
const ENTRY_FTS_DDL = `
    CREATE VIRTUAL TABLE IF NOT EXISTS entry_fts USING fts5(
      entry_id UNINDEXED,
      name,
      body_text,
      index_text,
      content='closure_entry',
      content_rowid='rowid',
      tokenize='trigram'
    );

    -- FTS5 external-content sync triggers (SQLite canonical pattern). The AFTER
    -- UPDATE trigger deletes the stale indexed row before inserting the new one —
    -- order matters for external-content tables.
    CREATE TRIGGER IF NOT EXISTS closure_entry_ai AFTER INSERT ON closure_entry BEGIN
      INSERT INTO entry_fts(rowid, entry_id, name, body_text, index_text)
      VALUES (new.rowid, new.entry_id, new.name, new.body_text, new.index_text);
    END;
    CREATE TRIGGER IF NOT EXISTS closure_entry_ad AFTER DELETE ON closure_entry BEGIN
      INSERT INTO entry_fts(entry_fts, rowid, entry_id, name, body_text, index_text)
      VALUES ('delete', old.rowid, old.entry_id, old.name, old.body_text, old.index_text);
    END;
    CREATE TRIGGER IF NOT EXISTS closure_entry_au AFTER UPDATE ON closure_entry BEGIN
      INSERT INTO entry_fts(entry_fts, rowid, entry_id, name, body_text, index_text)
      VALUES ('delete', old.rowid, old.entry_id, old.name, old.body_text, old.index_text);
      INSERT INTO entry_fts(rowid, entry_id, name, body_text, index_text)
      VALUES (new.rowid, new.entry_id, new.name, new.body_text, new.index_text);
    END;
`;

function initSchema(db: Database.Database): void {
  initSdkNwmGenerationSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      project_id        TEXT PRIMARY KEY,
      project_name      TEXT NOT NULL,
      project_type      TEXT NOT NULL CHECK(project_type IN ('novel','script')),
      local_fingerprint TEXT NOT NULL UNIQUE,
      project_path      TEXT,
      cover_image       TEXT,
      last_opened_at    TEXT,
      logline           TEXT,
      genre             TEXT,
      writing_style     TEXT,
      deleted_at        TEXT,
      identity_backfill_pending INTEGER NOT NULL DEFAULT 0,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      task_id         TEXT PRIMARY KEY,
      project_id      TEXT NOT NULL REFERENCES projects(project_id),
      target_id       TEXT,
      task_type       TEXT NOT NULL,
      name            TEXT NOT NULL,
      description     TEXT NOT NULL,
      input_text      TEXT NOT NULL,
      status          TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed')),
      output_type     TEXT,
      output_payload  TEXT,
      result_summary  TEXT,
      rationale       TEXT NOT NULL DEFAULT '',
      review_hint     TEXT NOT NULL DEFAULT '',
      retryable       INTEGER NOT NULL DEFAULT 1,
      error_message   TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      started_at      TEXT,
      finished_at     TEXT,
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS task_asset_refs (
      task_id  TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      PRIMARY KEY (task_id, asset_id)
    );

    CREATE TABLE IF NOT EXISTS project_assets (
      asset_id       TEXT NOT NULL,
      project_id     TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      asset_type     TEXT NOT NULL,
      asset_name     TEXT NOT NULL,
      asset_group    TEXT NOT NULL DEFAULT '',
      asset_status   TEXT NOT NULL,
      relative_path  TEXT NOT NULL DEFAULT '',
      source_task_id TEXT,
      summary        TEXT,
      version        INTEGER NOT NULL DEFAULT 1,
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, asset_id)
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_project_created
      ON tasks (project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_status
      ON tasks (project_id, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_task_asset_refs_asset
      ON task_asset_refs (asset_id);
    CREATE INDEX IF NOT EXISTS idx_project_assets_type
      ON project_assets (project_id, asset_type, updated_at DESC);
  `);

  // Migration: add columns if missing (non-destructive)
  const cols = db.pragma('table_info(projects)') as { name: string }[];
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('logline')) db.exec('ALTER TABLE projects ADD COLUMN logline TEXT');
  if (!colNames.has('genre')) db.exec('ALTER TABLE projects ADD COLUMN genre TEXT');
  if (!colNames.has('writing_style')) db.exec('ALTER TABLE projects ADD COLUMN writing_style TEXT');
  // Registry columns: durable project list surviving app version changes.
  if (!colNames.has('project_path')) db.exec('ALTER TABLE projects ADD COLUMN project_path TEXT');
  if (!colNames.has('cover_image')) db.exec('ALTER TABLE projects ADD COLUMN cover_image TEXT');
  if (!colNames.has('last_opened_at'))
    db.exec('ALTER TABLE projects ADD COLUMN last_opened_at TEXT');
  if (!colNames.has('deleted_at')) db.exec('ALTER TABLE projects ADD COLUMN deleted_at TEXT');
  // 旧版本只在 SQLite 中保存项目编号，project.yaml 尚无 meta.project_id。
  // 新增一次性标记后，仅允许这些迁移前已存在的活动记录补写编号；新记录默认不允许，
  // 避免同一路径被新目录占用时错误继承旧项目身份。
  if (!colNames.has('identity_backfill_pending')) {
    db.transaction(() => {
      db.exec(
        'ALTER TABLE projects ADD COLUMN identity_backfill_pending INTEGER NOT NULL DEFAULT 0',
      );
      db.exec('UPDATE projects SET identity_backfill_pending = 1 WHERE deleted_at IS NULL');
    })();
  }
  // Backfill project_path from the fingerprint for rows registered before this column existed.
  if (!colNames.has('project_path')) {
    db.exec('UPDATE projects SET project_path = local_fingerprint WHERE project_path IS NULL');
  }

  // Migration: project_assets new columns
  const assetCols = db.pragma('table_info(project_assets)') as { name: string }[];
  const assetColNames = new Set(assetCols.map((c) => c.name));
  if (!assetColNames.has('asset_group'))
    db.exec("ALTER TABLE project_assets ADD COLUMN asset_group TEXT NOT NULL DEFAULT ''");
  if (!assetColNames.has('relative_path'))
    db.exec("ALTER TABLE project_assets ADD COLUMN relative_path TEXT NOT NULL DEFAULT ''");

  // ─── Closure KB derived retrieval index (ADR-3 / VS1 R1) ─────────────────
  // closure-* tables are a DERIVED query/retrieval index materialized from
  // project_assets / project.yaml (source of truth = the files). They can be
  // dropped and fully rebuilt from project_assets at any time (design §7
  // rollback). VS1 builds the minimal subset: closure_entry (queryable face) +
  // entry_fts (FTS5 trigram) + entry_vec (vec0, only when the sqlite-vec
  // extension actually loaded). FTS5 is built into the bundled SQLite and needs
  // no extension, so closure_entry / entry_fts / triggers are created
  // unconditionally; only entry_vec is gated on isSqliteVecAvailable().
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_entry (
      entry_id      TEXT PRIMARY KEY,
      project_id    TEXT NOT NULL,
      entry_type    TEXT NOT NULL,
      source_kind   TEXT NOT NULL DEFAULT 'asset_card',
      name          TEXT NOT NULL,
      body_text     TEXT NOT NULL,
      visibility    TEXT NOT NULL DEFAULT 'known',
      content_hash  TEXT,
      model         TEXT,
      dim           INTEGER,
      -- Story 8.7 摘要层 + status 物化列（design §1.2；旧库内省 ALTER 见下）。
      summary_text  TEXT,
      summary_source TEXT,
      summary_hash  TEXT,
      status        TEXT,
      -- Story 8.3 章源 chunk 列（design §2.2；旧库内省 ALTER 见下）。chunk = source_kind='chapter'
      -- 的一行（一行一 chunk）：chapter_id/chapter_index = 所属章与章序（排序/出处呈现，呈现层 JOIN
      -- episode_outlines 补章名）；char_start/char_end = 章内字符区间（半开 [start, end)，段级出处
      -- 锚定——8.4 调查简报消费）；para_start/para_end = 段落区间（半开，0 起段落序）；index_text =
      -- FTS/embed 组料专用列（章梗概 prefix + 正文；非章源行 NULL——NULL 不进 FTS 匹配面，见
      -- ENTRY_FTS_DDL 注释）。现有六 source_kind 行这些列全 NULL（additive 零 migration 风险）。
      chapter_id    TEXT,
      chapter_index INTEGER,
      char_start    INTEGER,
      char_end      INTEGER,
      para_start    INTEGER,
      para_end      INTEGER,
      index_text    TEXT,
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    ${ENTRY_FTS_DDL}

    -- Forward-looking b-tree index for the structured pre-filter in the hybrid
    -- retrieval pipeline (entry_type / project_id); mirrors
    -- idx_project_assets_type over the derived face.
    CREATE INDEX IF NOT EXISTS idx_closure_entry_project_type
      ON closure_entry (project_id, entry_type);
  `);

  // ── Story 8.7：closure_entry 摘要层 + status 加列（design §1.2；内省 ALTER mirror craft
  // tags/source 先例 CR-craft-kb-012，多语句迁移事务包裹 mirror identity_backfill 先例）──
  // summary_text/summary_source/summary_hash = 简述层（design §3.1）：'curated'（frontmatter 策展值，
  // S1 解析已透传）| 'generated'（索引路径 LLM 兜底 ~50-100 字）| NULL（未生成——存量行/无模型 graceful，
  // 检索照常）。summary_hash = 生成时 body 指纹（指纹缓存：hash 命中不重生成；策展值同样记 body hash 便于
  // 变更检测）。status = 物化卡 status（creative-fields assetCardStatusSchema 词面，'draft' 默认；不加
  // CHECK——词表演进归 shared schema 层，db 侧纯存档列）。列 additive；写入归 S4 索引器，消费归 S5 检索
  // 预过滤 + S6 目录/下钻。
  const entryCols = db.pragma('table_info(closure_entry)') as { name: string }[];
  const entryColNames = new Set(entryCols.map((c) => c.name));
  db.transaction(() => {
    if (!entryColNames.has('summary_text')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN summary_text TEXT');
    }
    if (!entryColNames.has('summary_source')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN summary_source TEXT');
    }
    if (!entryColNames.has('summary_hash')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN summary_hash TEXT');
    }
    if (!entryColNames.has('status')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN status TEXT');
    }
  })();

  // ── Story 8.3：closure_entry 章源七列内省 ALTER（design §2.2；additive——旧库全 NULL
  // 零行为变化；事务包裹 mirror 上方 8.7 先例）。写入归 S3 章索引器（chunk/chapter_summary
  // 行），消费归 S4 检索臂 + 目录面。entryColNames 是 8.7 块前的快照，7 列均不可能由上方
  // ALTER 引入，复用安全。──
  db.transaction(() => {
    if (!entryColNames.has('chapter_id')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN chapter_id TEXT');
    }
    if (!entryColNames.has('chapter_index')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN chapter_index INTEGER');
    }
    if (!entryColNames.has('char_start')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN char_start INTEGER');
    }
    if (!entryColNames.has('char_end')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN char_end INTEGER');
    }
    if (!entryColNames.has('para_start')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN para_start INTEGER');
    }
    if (!entryColNames.has('para_end')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN para_end INTEGER');
    }
    if (!entryColNames.has('index_text')) {
      db.exec('ALTER TABLE closure_entry ADD COLUMN index_text TEXT');
    }
    if (!entryColNames.has('rating_scope')) {
      db.exec("ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'");
    }
  })();

  // Story 8.3: chapter access index。⚠️ 必须在上方内省 ALTER **之后**建——旧库的
  // closure_entry 此时才有 chapter_id 列（放 big exec 里会在 pre-8.3 库上 CREATE INDEX
  // 报 no such column）。chunk 行按章寻址（watcher reindex 的 DELETE/INSERT scope、orphan
  // 清理、段级出处取行都走 project_id + chapter_id 等值）；非章行 chapter_id 为 NULL，
  // 等值查询天然不含——index seek 语义正确。
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_closure_entry_chapter
      ON closure_entry (project_id, chapter_id);
    CREATE INDEX IF NOT EXISTS idx_closure_entry_rating_scope
      ON closure_entry (project_id, rating_scope, source_kind);
  `);

  // ── Story 8.3：entry_fts external-content 扩 index_text——旧结构迁移（design §10 风险首条）──
  // FTS5 无 ALTER：旧库（entry_fts 无 index_text 列）须 DROP + reCREATE + rebuild。⚠️ trigger
  // 名是 schema 级全局对象：CREATE TRIGGER IF NOT EXISTS 对旧定义 no-op——必须显式 DROP 旧
  // trigger（只索引 name/body_text 的老三件）再经 ENTRY_FTS_DDL 重建，否则旧 trigger 残留、
  // chunk 行的 index_text 永远不进 FTS 匹配面（silent schema drift，spec db-repository FTS5
  // 陷阱）。rebuild 从 closure_entry 全量重灌（external-content 语义：rebuild 直读 content 表
  // 全部行）——必须发生在上方 closure_entry 加列之后（index_text 列可读），rebuild 后的
  // integrity-check（下方探测）随之通过。成对事务包裹（mirror identity_backfill / entry_vec
  // 迁移先例）；失败即启动崩（结构性不一致无 graceful 可言）。
  const entryFtsSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='entry_fts'").get() as
      | { sql: string | null }
      | undefined
  )?.sql;
  if (entryFtsSql && !entryFtsSql.includes('index_text')) {
    db.transaction(() => {
      db.exec(`
        DROP TRIGGER IF EXISTS closure_entry_ai;
        DROP TRIGGER IF EXISTS closure_entry_ad;
        DROP TRIGGER IF EXISTS closure_entry_au;
        DROP TABLE IF EXISTS entry_fts;
      `);
      db.exec(ENTRY_FTS_DDL);
      db.exec(`INSERT INTO entry_fts(entry_fts) VALUES('rebuild')`);
    })();
    getLogger().info(
      'closure entry_fts: pre-8.3 structure (no index_text column) dropped, recreated and rebuilt from closure_entry',
    );
  }

  // entry_vec (vec0) is created only when the sqlite-vec extension actually
  // loaded. This honours loadSqliteVec's best-effort contract: a packaging
  // regression that prevents the binary from loading disables vector features
  // without bricking the registry tables or FTS5. Path B (embedding model/dim
  // swap, R7/AC7) will DROP + reCREATE this table on a (model,dim) change since
  // vec0 dims are fixed at CREATE time and have no ALTER path (research
  // `embedding-model-swap-compatibility-2026-07-23.md`).
  //
  // ── Story 8.7 multi-vector（design §1.3/§5）──
  // Pre-8.7 rows were keyed by `entry_id TEXT PRIMARY KEY`（单向量/条目）。8.7 起一行一向量：
  // vector_id = `${entry_id}#body`（全文向量）| `${entry_id}#identity`（name+type+简述身份向量，
  // 仅长文档 setting_md/craft 写——卡类 body_text 已是身份拼料只写 #body）；Story 8.3 chunk 将扩
  // `${chapterId}#c<n>`。vec0 无 ALTER 路径 → 检测旧结构（sqlite_master sql 无 `vector_id`——旧 DDL
  // 唯一 PK 是 entry_id）启动期 DROP + 按新结构 CREATE：向量是 DERIVED（可重 embed），无真实数据窗口
  // 免费（design §5：首次 reindex 自然回填）。结构变更视为 dim 变更同级事件，与 ensureEntryVecDim 家族
  // 同一 DROP+reCREATE 哲学；parseVecDimFromSql 的 float[N] 解析对新 DDL 不变（dim 探测零影响）。
  // DROP+CREATE 成对事务包裹（mirror identity_backfill 多语句迁移先例）。project_id partition key 保持。
  //
  // ── Story 8.3 CR-005 结构正解（design §4）：status/visibility 物化进 vec0 metadata 列──
  // 与 entry_type 的 KNN 内预剪枝同构（vec0 metadata WHERE 支持 `=` 等，closure_craft_vec 的
  // craft_type 先例），status/visibility 过滤从「post-KNN belt + vecK ×4 补偿」（8.7 CR-005 的
  // 临时态）升级为 KNN 内预剪枝——检索面接线归 S4（buildRrfQuery），本站只落 DDL + 写入面。
  //
  // ⚠️ vec0 TEXT metadata 列**拒绝 NULL**（Electron 实测探针：显式 NULL 与省略列皆抛
  // "Expected text for TEXT metadata column"）。约定：**空串 sentinel = 无值**——closure_entry
  // 侧 status 为 NULL 的行（asset_card/setting_md/chapter 等非卡源）在 entry_vec 写 ''。语义
  // 对齐已实证：KNN `= '具体值'` 对 sentinel 行与 SQL `=` 对 NULL 行同为不匹配（closure_entry
  // belt 的 NULL 语义不因 sentinel 漂移），最终 WHERE belt（closure_entry.status = ?，真 NULL
  // 语义）保留为双保险。visibility 在 closure_entry 是 NOT NULL DEFAULT 'known'，永远有具体值。
  //
  // 🔑 三处同步纪律（8.7 S10 flip-flop 教训，spec db-repository）：entry_vec 的 CREATE 语句存在
  // 两处（此处 + closureIndexer.ensureEntryVecDim 内嵌 CREATE），closure_craft_vec 两处（此处 +
  // closureCraftIndexer.reindexAllCraft 内嵌）。**closure_craft_vec 不加 status/visibility**——
  // craft 无状态概念（initSchema craft 表注释）、craft 检索无此过滤面（closureCraftRetrieval 只按
  // craft_type 预筛），加一对恒空列只会强制一次无谓的全量 craft 向量重建；其两处 CREATE 维持 8.7
  // 形态互一致。entry_vec 两处必须逐字段同步（下方探测按 status/visibility 列存在性判旧结构——
  // 任一处漂移即启动期 DROP 循环丢向量）。
  // Existing old-vec tables are retained unchanged for identity migration/rollback only.

  // ── Story 6.4 D2：relation 图遍历召回臂派生索引（物化 relationship_graph.edges）──
  // 结构索引（不 embed/FTS，design §3.1「不经 closure_* 语义面」）——经 entry_id JOIN closure_entry
  // 取 name/body。可 drop 重建（派生索引，source of truth = project.yaml relationship_graph）。
  // 递归 CTE 图遍历召回「结构关联但语义不相似」条目（补 searchClosure 语义盲区，ADR-3 纯代码）。
  db.exec(`
    -- DERIVED per-document output witness, including exact zero setting links.
    CREATE TABLE IF NOT EXISTS closure_setting_link_document (
      project_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      basis_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, entry_id),
      FOREIGN KEY (entry_id) REFERENCES closure_entry(entry_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_setting_link_document_entry ON closure_setting_link_document(entry_id);
    CREATE TABLE IF NOT EXISTS closure_relation (
      relation_id   TEXT PRIMARY KEY,
      project_id    TEXT NOT NULL,
      src_entry_id  TEXT NOT NULL,
      tgt_entry_id  TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      polarity      TEXT,
      visibility    TEXT,
      strength      REAL,
      source_refs   TEXT,
      source        TEXT NOT NULL DEFAULT 'graph',
      rating_scope  TEXT NOT NULL DEFAULT 'general',
      basis_json    TEXT,
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_closure_relation_src
      ON closure_relation (project_id, src_entry_id, relation_type);
    CREATE INDEX IF NOT EXISTS idx_closure_relation_tgt
      ON closure_relation (project_id, tgt_entry_id, relation_type);
    -- relation_type 注册表（extensible；mirror kb-structure-design-research.md:236）。
    CREATE TABLE IF NOT EXISTS relation_type (
      project_id    TEXT NOT NULL,
      key           TEXT NOT NULL,
      name          TEXT,
      is_system     INTEGER NOT NULL DEFAULT 0,
      inverse_label TEXT,
      PRIMARY KEY (project_id, key)
    );
  `);

  // closure_relation 增量列迁移（source / basis_json / rating_scope）
  const relationCols = db.pragma('table_info(closure_relation)') as { name: string }[];
  if (!relationCols.some((c) => c.name === 'source')) {
    db.exec("ALTER TABLE closure_relation ADD COLUMN source TEXT NOT NULL DEFAULT 'graph'");
  }
  if (!relationCols.some((c) => c.name === 'basis_json')) {
    db.exec('ALTER TABLE closure_relation ADD COLUMN basis_json TEXT');
  }
  if (!relationCols.some((c) => c.name === 'rating_scope')) {
    db.exec("ALTER TABLE closure_relation ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'");
  }

  // ── Story 6.4 D3：foreshadow lifecycle 派生索引（物化 promise_registry）──
  // 物化 6.5 promise_registry 的 lifecycle（status/category/plant/resolve_ref）供召回作种子/过滤
  // （AC6：open 伏笔可作召回种子）。可 drop 重建（派生索引，source of truth = project.yaml promise_registry）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_foreshadow (
      foreshadow_id       TEXT PRIMARY KEY,
      project_id          TEXT NOT NULL,
      title               TEXT NOT NULL,
      summary             TEXT NOT NULL,
      status              TEXT NOT NULL,
      category            TEXT,
      importance          REAL,
      entry_id            TEXT,
      plant_ref           TEXT,
      resolve_ref         TEXT,
      deadline_episode_id TEXT,
      rating_scope        TEXT NOT NULL DEFAULT 'general',
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_closure_foreshadow_status
      ON closure_foreshadow (project_id, status);
  `);

  const foreshadowCols = db.pragma('table_info(closure_foreshadow)') as { name: string }[];
  if (!foreshadowCols.some((c) => c.name === 'rating_scope')) {
    db.exec(
      "ALTER TABLE closure_foreshadow ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
    );
  }

  // ─── Global craft KB derived retrieval index (ADR-3 / Story 2.1) ──────────
  // closure_craft_* mirrors closure_entry/entry_fts/entry_vec for the GLOBAL
  // cross-project craft reference library. Source of truth = markdown docs under
  // ~/.orison/craft-kb/ (+ bundled read-only seeds); these tables are a DERIVED
  // query/retrieval face that can be dropped and rebuilt from the docs at any
  // time. Differences from closure_*: NO project_id (global scope), craft_type
  // instead of entry_type, NO visibility (craft docs are all public), vec0 has no
  // partition key (craft_id PK is already unique). Same engine + single getDb()
  // singleton (db spec: opening a second handle is an anti-pattern).
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_craft_entry (
      craft_id      TEXT PRIMARY KEY,
      craft_type    TEXT NOT NULL,
      source_kind   TEXT NOT NULL DEFAULT 'craft_md',
      name          TEXT NOT NULL,
      body_text     TEXT NOT NULL,
      tags          TEXT,
      source        TEXT,
      rating_scope  TEXT NOT NULL DEFAULT 'general',
      content_hash  TEXT,
      model         TEXT,
      dim           INTEGER,
      -- Story 8.7 简述层（design §1.2；无 status——craft 无状态概念）。
      summary_text  TEXT,
      summary_source TEXT,
      summary_hash  TEXT,
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- FTS5 external-content table over closure_craft_entry (mirrors entry_fts:
    -- trigram tokenizer for CJK substring + BM25; craft_id UNINDEXED, retrieved
    -- from the content table; content_rowid='rowid' links via the implicit rowid).
    CREATE VIRTUAL TABLE IF NOT EXISTS closure_craft_fts USING fts5(
      craft_id UNINDEXED,
      name,
      body_text,
      content='closure_craft_entry',
      content_rowid='rowid',
      tokenize='trigram'
    );

    -- FTS5 external-content sync triggers (mirror closure_entry triggers; the
    -- AFTER UPDATE trigger deletes the stale indexed row before the new insert).
    CREATE TRIGGER IF NOT EXISTS closure_craft_entry_ai AFTER INSERT ON closure_craft_entry BEGIN
      INSERT INTO closure_craft_fts(rowid, craft_id, name, body_text)
      VALUES (new.rowid, new.craft_id, new.name, new.body_text);
    END;
    CREATE TRIGGER IF NOT EXISTS closure_craft_entry_ad AFTER DELETE ON closure_craft_entry BEGIN
      INSERT INTO closure_craft_fts(closure_craft_fts, rowid, craft_id, name, body_text)
      VALUES ('delete', old.rowid, old.craft_id, old.name, old.body_text);
    END;
    CREATE TRIGGER IF NOT EXISTS closure_craft_entry_au AFTER UPDATE ON closure_craft_entry BEGIN
      INSERT INTO closure_craft_fts(closure_craft_fts, rowid, craft_id, name, body_text)
      VALUES ('delete', old.rowid, old.craft_id, old.name, old.body_text);
      INSERT INTO closure_craft_fts(rowid, craft_id, name, body_text)
      VALUES (new.rowid, new.craft_id, new.name, new.body_text);
    END;

    -- Forward-looking b-tree index for the craft_type structured pre-filter
    -- (mirrors idx_closure_entry_project_type over the craft face).
    CREATE INDEX IF NOT EXISTS idx_closure_craft_entry_type
      ON closure_craft_entry (craft_type);
  `);

  // CR-craft-kb-012: introspective ALTER for the new `tags` + `source` columns
  // (frontmatter tags/source are now persisted, not dropped). Mirror of the
  // projects/project_assets migration pattern above: existing dbs upgrade
  // in-place without a column-missing failure on first INSERT.
  const craftCols = db.pragma('table_info(closure_craft_entry)') as { name: string }[];
  const craftColNames = new Set(craftCols.map((c) => c.name));
  if (!craftColNames.has('tags')) db.exec('ALTER TABLE closure_craft_entry ADD COLUMN tags TEXT');
  if (!craftColNames.has('source'))
    db.exec('ALTER TABLE closure_craft_entry ADD COLUMN source TEXT');

  // ── Story 8.7：closure_craft_entry 简述层加列（design §1.2；无 status——craft 无状态概念）──
  // 语义同 closure_entry 侧（'curated' | 'generated' | NULL + body 指纹缓存，design §3.1）。⚠️ craft
  // hashPayload 是固定字段清单（closureCraftIndexer，非全 frontmatter），S4 须显式把 frontmatter.summary
  // 纳入清单，否则纯简述编辑不触发 reindex 留 stale（design §3.1 订正注记）。事务包裹 mirror
  // identity_backfill 先例。
  db.transaction(() => {
    if (!craftColNames.has('summary_text')) {
      db.exec('ALTER TABLE closure_craft_entry ADD COLUMN summary_text TEXT');
    }
    if (!craftColNames.has('summary_source')) {
      db.exec('ALTER TABLE closure_craft_entry ADD COLUMN summary_source TEXT');
    }
    if (!craftColNames.has('summary_hash')) {
      db.exec('ALTER TABLE closure_craft_entry ADD COLUMN summary_hash TEXT');
    }
    // Wave 10：closure_craft_entry 原生 rating_scope 列幂等补列（UPDATE 归一排在下方 FTS5 自愈之后，防旧库 FTS 漂移触发 trigger 异常）。
    if (!craftColNames.has('rating_scope')) {
      db.exec(
        "ALTER TABLE closure_craft_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
      );
    }
  })();
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_closure_craft_entry_rating_type
      ON closure_craft_entry (rating_scope, craft_type);
  `);

  // closure_craft_vec (vec0) mirrors entry_vec: created only when the sqlite-vec
  // extension actually loaded (best-effort). NO project_id partition key (global
  // cross-project craft KB); craft_type / source_kind are metadata columns for the
  // structured pre-filter (vec0 metadata WHERE supports only = != > >= < <=).
  //
  // ── Story 8.7 multi-vector（design §1.3「craft 表同步改造」）──
  // vector_id = `${craft_id}#body` | `${craft_id}#identity`（长文档双向量，craft 全是长文档）。
  // 旧结构（PK craft_id）启动期 DROP+CREATE——DERIVED 可重 embed，无数据窗口免费，mirror 上方
  // entry_vec 迁移（检测 = sqlite_master sql 无 `vector_id`；成对事务包裹）。
  // No live craft vec0 DDL; immutable Lance bindings are opened by the actual writer.

  // FTS5 external-content integrity probe. External-content tables can degrade
  // to "database disk image is malformed" when their rowids drift from the
  // content table (e.g. orphaned FTS rows after a crash). Never let this brick
  // app startup — on failure, log and rebuild the index from closure_entry. The
  // vec0 best-effort philosophy applies here too: corruption is degraded, never
  // fatal.
  try {
    db.exec(`INSERT INTO entry_fts(entry_fts) VALUES('integrity-check')`);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'closure entry_fts integrity-check failed — rebuilding FTS index',
    );
    try {
      db.exec(`INSERT INTO entry_fts(entry_fts) VALUES('rebuild')`);
    } catch (rebuildErr) {
      getLogger().warn(
        { err: rebuildErr instanceof Error ? rebuildErr.message : String(rebuildErr) },
        'closure entry_fts rebuild also failed - FTS index left degraded (closure_entry data is intact)',
      );
    }
  }

  // closure_craft_fts integrity probe (mirror entry_fts above): never let a
  // degraded craft FTS index brick app startup - on failure, log + rebuild from
  // closure_craft_entry. craft docs are the source of truth, so the index is
  // fully rebuildable.
  try {
    db.exec(`INSERT INTO closure_craft_fts(closure_craft_fts) VALUES('integrity-check')`);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'closure closure_craft_fts integrity-check failed - rebuilding FTS index',
    );
    try {
      db.exec(`INSERT INTO closure_craft_fts(closure_craft_fts) VALUES('rebuild')`);
    } catch (rebuildErr) {
      getLogger().warn(
        { err: rebuildErr instanceof Error ? rebuildErr.message : String(rebuildErr) },
        'closure closure_craft_fts rebuild also failed - FTS index left degraded (closure_craft_entry data is intact)',
      );
    }
  }

  // Wave 10：closure_craft_entry 旧值 rating_scope 幂等归一（置于 FTS5 自愈之后；若外部内容表与
  // FTS5 仍存在漂移，自动触发一次 rebuild 后重试，避免 legacy 迁移撞 AFTER UPDATE trigger 异常）。
  const needsCraftEntryRatingNorm = Boolean(
    db
      .prepare(
        `SELECT 1 FROM closure_craft_entry
         WHERE rating_scope IS NULL
            OR trim(rating_scope) = ''
            OR lower(trim(rating_scope)) = 'all'
            OR (lower(trim(rating_scope)) = 'adult_only' AND rating_scope != 'adult_only')
         LIMIT 1`,
      )
      .get(),
  );
  if (needsCraftEntryRatingNorm) {
    const normalizeCraftEntryRatingScope = db.transaction(() => {
      db.exec(
        "UPDATE closure_craft_entry SET rating_scope = 'adult_only' WHERE lower(trim(rating_scope)) = 'adult_only' AND rating_scope != 'adult_only'",
      );
      db.exec(
        "UPDATE closure_craft_entry SET rating_scope = 'general' WHERE rating_scope IS NULL OR trim(rating_scope) = '' OR lower(trim(rating_scope)) = 'all'",
      );
    });
    try {
      normalizeCraftEntryRatingScope();
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'closure_craft_entry rating_scope normalization hit FTS5 drift - rebuilding closure_craft_fts and retrying',
      );
      db.exec(`INSERT INTO closure_craft_fts(closure_craft_fts) VALUES('rebuild')`);
      normalizeCraftEntryRatingScope();
    }
  }

  // ─── Story 6.6 world-state derived index (ADR-14 / ADR-3) ─────────────────
  // closure_world_state 3 tables are a DERIVED event-sourced state index
  // materialized from chapter prose (source of truth = the prose, ADR-1).
  // 5-axis extractors (Phase C) derive `source='derived'` patches from prose;
  // the amendment agent (Phase C) writes `source='amendment'` overlay patches
  // (reduce applies both layers; re-extraction clears both via resetWorldState).
  // They can be dropped and fully rebuilt from prose at any time (design §7
  // rollback / §9). All three are project-scoped via the registry 5-digit
  // project_id (mirror 2.7/2.3 — NOT meta.id UUID, avoids cross-project
  // namespace mismatch).
  //
  // CR-subject-pk: closure_world_subject uses a COMPOSITE (project_id, id) PK,
  // not the single-column `id PK` from implement.md. Subject ids are SEMANTIC
  // (e.g. `erina`, `sword-01`) and would collide across projects in this
  // machine-wide registry db — same lesson as setting_md entry_id cross-project
  // namespacing (db-repository.md Story 2.3). project_assets sets the precedent
  // (`PRIMARY KEY (project_id, asset_id)`).
  //
  // task2 source lifecycle (S1/S2, 2026-10-21): slice ids are ALSO project-local
  // (stable `${episodeId}:${storyTime}` since Story 8.1 — episode ids are
  // per-work local ids, every work starts at ep-00001), so slice/patch moved to
  // the same composite-PK discipline (slice PRIMARY KEY (project_id, id); patch
  // composite FK with per-project ON DELETE CASCADE). Legacy single-column-PK
  // dbs are rebuilt by migrateWorldSliceCompositeIdentity below, preserving
  // rowids (patch_rowid_high watermark semantics) and explicitly repairing
  // cross-project collision casualties — never silently.
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_world_subject (
      id                     TEXT NOT NULL,
      project_id             TEXT NOT NULL,
      type                   TEXT NOT NULL,
      name                   TEXT,
      source_card_id         TEXT,
      first_seen_story_time  INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );

    -- task2 source lifecycle（S1/S2，2026-10-21）：slice.id = '<episodeId>:<storyTime>' 是**项目内
    -- 局部身份**（episode id 每作品独立从 ep-00001 起编）——PK 必须含 project_id，否则两注册作品同名
    -- episode 的稳定 slice id 互撞（B 的 ON CONFLICT 覆盖 A 的行 + B 的 patches 挂到 A 行上，复现见
    -- test/worldSliceProjectIsolation.test.ts）。mirror closure_world_subject 复合 PK 惯例；patch 的
    -- FK 同步复合（per-project CASCADE——旧单列 FK 下删 slice 会跨作品级联删 patch）。
    CREATE TABLE IF NOT EXISTS closure_world_slice (
      id          TEXT NOT NULL,
      project_id  TEXT NOT NULL,
      story_time  INTEGER NOT NULL,
      kind        TEXT,
      title       TEXT NOT NULL,
      summary     TEXT,
      episode_id  TEXT,
      PRIMARY KEY (project_id, id)
    );

    CREATE TABLE IF NOT EXISTS closure_world_patch (
      id          TEXT PRIMARY KEY,
      slice_id    TEXT NOT NULL,
      project_id  TEXT NOT NULL,
      subject_id  TEXT NOT NULL,
      path        TEXT NOT NULL,
      op          TEXT NOT NULL CHECK(op IN ('replace','increment','remove','append')),
      value       TEXT,
      axis        TEXT NOT NULL,
      source      TEXT NOT NULL CHECK(source IN ('derived','amendment')),
      summary     TEXT,
      evidence_scene_id TEXT,
      epistemic_meta_json TEXT,
      FOREIGN KEY (project_id, slice_id) REFERENCES closure_world_slice(project_id, id) ON DELETE CASCADE
    );

    -- reduce query main path: by (project_id, subject_id) → ordered by story_time
    -- (JOIN closure_world_slice for story_time). Mirror design §4 index spec.
    CREATE INDEX IF NOT EXISTS idx_closure_world_patch_proj_sub_time
      ON closure_world_patch (project_id, subject_id, slice_id);
    -- slice timeline listing by project + story_time.
    CREATE INDEX IF NOT EXISTS idx_closure_world_slice_proj_time
      ON closure_world_slice (project_id, story_time);
    -- subject listing by project + type (subject.list(type) filter).
    CREATE INDEX IF NOT EXISTS idx_closure_world_subject_proj_type
      ON closure_world_subject (project_id, type);
  `);

  const patchColNames = new Set(
    (db.pragma('table_info(closure_world_patch)') as { name: string }[]).map((c) => c.name),
  );
  if (!patchColNames.has('evidence_scene_id'))
    db.exec('ALTER TABLE closure_world_patch ADD COLUMN evidence_scene_id TEXT');
  if (!patchColNames.has('epistemic_meta_json'))
    db.exec('ALTER TABLE closure_world_patch ADD COLUMN epistemic_meta_json TEXT');

  // Derived per-subject fold checkpoints and per-episode summaries (rebuildable from prose).
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_world_checkpoint (
      project_id         TEXT NOT NULL,
      subject_id         TEXT NOT NULL,
      at_story_time      INTEGER NOT NULL,
      state              TEXT NOT NULL,
      issue_count        INTEGER NOT NULL DEFAULT 0,
      patch_rowid_high   INTEGER NOT NULL,
      patch_count_folded INTEGER NOT NULL,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, subject_id, at_story_time)
    );
    CREATE INDEX IF NOT EXISTS idx_world_ckpt_lookup
      ON closure_world_checkpoint (project_id, subject_id, at_story_time DESC);

    CREATE TABLE IF NOT EXISTS closure_chapter_summary (
      project_id       TEXT NOT NULL,
      episode_id       TEXT NOT NULL,
      episode_index    INTEGER,
      story_time_end   INTEGER,
      summary          TEXT NOT NULL,
      token_estimate   INTEGER NOT NULL DEFAULT 0,
      truncated        INTEGER NOT NULL DEFAULT 0,
      patch_rowid_high INTEGER NOT NULL,
      generation       INTEGER,
      basis_json       TEXT,
      materialized_at_ms INTEGER,
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, episode_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chapter_summary_order
      ON closure_chapter_summary (project_id, episode_index);
  `);

  // ─── task2 S5（2026-10-21）：closure_chapter_summary 生成账列（窄扩，不建第二账本）──────────
  // chapter-summary 域资格判定的真实 persisted 事实（root source-update 裁定："summary 阶段在其实际
  // producer/版本资格存在前保持 unavailable"）。generation = 本次物化的代序（summary+basis 内容变更才
  // bump；幂等重物化同代稳定）；basis_json = 发布时锁定的依赖闭包（project-document ref + world-
  // projection ref，与 closure_world_generation.basis_json 同语义：qualifyDerived 回放逐依赖活读复验）。
  // 存量行三列 NULL = legacy 未证明代——资格层如实 unverified（'dependency-unverified'），不 vacuous
  // current，也不伪装成新代（root：legacy 未证明 basis 可被显式选中恢复而不变 current）。additive
  // 零风险（mirror closure_world_slice.episode_id 内省 ALTER 先例）。
  const chapterSummaryCols = db.pragma('table_info(closure_chapter_summary)') as { name: string }[];
  if (!chapterSummaryCols.some((c) => c.name === 'generation')) {
    db.exec('ALTER TABLE closure_chapter_summary ADD COLUMN generation INTEGER');
  }
  if (!chapterSummaryCols.some((c) => c.name === 'basis_json')) {
    db.exec('ALTER TABLE closure_chapter_summary ADD COLUMN basis_json TEXT');
  }
  if (!chapterSummaryCols.some((c) => c.name === 'materialized_at_ms')) {
    db.exec('ALTER TABLE closure_chapter_summary ADD COLUMN materialized_at_ms INTEGER');
  }

  // Story 8.1：closure_world_slice.episode_id 列（chapter = episode 维度锚）。稳定 slice.id =
  // `${episodeId}:${storyTime}` 已隐含归属，但解析 id 是 magic string 契约——显式列 + listWorldSlices
  // episodeId 过滤（存量行 NULL → 查询侧 legacy LIKE fallback，design §4/§7）。additive 零风险。
  const worldSliceCols = db.pragma('table_info(closure_world_slice)') as { name: string }[];
  if (!worldSliceCols.some((c) => c.name === 'episode_id')) {
    db.exec('ALTER TABLE closure_world_slice ADD COLUMN episode_id TEXT');
  }

  // ─── Story 8.2：弧摘要物化（折叠快照，design §4）─────────────────────────────
  // closure_arc_summary = arc-audit-agent 大审/停滞专注审产物的 DERIVED 持久层（可 drop 重跑重建，
  // prose 仍是唯一文件真相源 ADR-1/14；beats 本体住 project.yaml arc_registry creative field——LLM-authored
  // 叙事状态重跑不复现，不进 DERIVED 表）。与 closure_chapter_summary 同典位（8.1 二级派生缓存家族）。
  //
  // PK (project_id, arc_ref, audit_kind, to_episode_index)：弧重写后重跑大审 → 新 to_episode_index 行
  // （历史留档）+ 查询侧取最新（arcSummaryRepository listLatest / read，design §4）。project_id 是
  // registry 5 位 id（mirror closure_world_* / closure_chapter_summary 命名空间惯例，非 meta.id UUID）。
  // result TEXT(JSON) 存 ArcAuditResult（shared-contracts arc-registry.ts）；读时 JSON.parse try/catch
  // 容错（CR-E6 模式，corruptPayload 标记）。重置：resetWorldState 同点位清理（正文重写则摘要失真，
  // 保守清弧摘要行；beats 在 project.yaml 归用户/写手管理不自动清——worldStateRepository.ts）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_arc_summary (
      project_id         TEXT NOT NULL,
      arc_ref            TEXT NOT NULL,
      arc_kind           TEXT NOT NULL,
      audit_kind         TEXT NOT NULL,
      from_episode_index INTEGER NOT NULL,
      to_episode_index   INTEGER NOT NULL,
      result             TEXT NOT NULL,
      token_estimate     INTEGER NOT NULL DEFAULT 0,
      produced_at        TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, arc_ref, audit_kind, to_episode_index)
    );
  `);

  // ─── Story 7.4 cross-chapter feedback ledger (ADR-3 / design §2.2) ───────────
  // closure_feedback_ledger is a DERIVED cross-chapter persistence layer for chain
  // artifacts (review.latest / emotion_verify_result / completeness_verify_result).
  // Source of truth for prose/structure stays in project.yaml; this table only
  // relays chain artifacts across chapter boundaries (Director chain-start reads
  // the PREVIOUS chapter's artifacts to fill feedback vars — review/emotion/
  // completeness). NOT project.yaml (spec anti-pattern orchestration-pattern.md:372
  // forbids chain artifacts in project.yaml). Per-episode + artifact_key composite
  // PK (each chapter's each artifact = one row, upsert on re-run). project_id is the
  // 5-digit registry id (mirror closure_world_* / closure_entry namespace convention,
  // NOT meta.id UUID — avoids cross-project PK collision, db-repository §2.7).
  // payload TEXT(JSON) stores the full serialized artifact; produced_at = write time.
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_feedback_ledger (
      project_id    TEXT NOT NULL,
      episode_id    TEXT NOT NULL,
      artifact_key  TEXT NOT NULL,
      payload       TEXT NOT NULL,
      produced_at   TEXT NOT NULL,
      PRIMARY KEY (project_id, episode_id, artifact_key)
    );
    CREATE INDEX IF NOT EXISTS idx_closure_feedback_ledger_proj_ep
      ON closure_feedback_ledger (project_id, episode_id);
  `);

  // ─── Story 8.7：closure_mention 共现账（memory integrity index，design §1.1）──────────
  // (章, 实体) mention 账本 = DERIVED 派生索引（可 drop 重建：record_episode_mentions 纯代码通道
  // 随时可保守重扫，prose 仍是唯一文件真相源 ADR-1/14；S3 repository + S8 汇账节点消费）。四通道记账
  // （零新增提取调用，design §2.2）：declared（写手写后申报）/ presence_shot（在场记录升格——本章
  // /presence_scene patch）/ coarse_hit+coarse_count（粗筛明写名保守计数，CJK 免分词）/ plan_linked
  // （scene_graph 计划登场 SceneNode.assetRefs）；state_changed = 本章 world patches 对拍物化（目录行
  // 「有戏份」信号，恒 present）。presence 取最高态（present > mentioned）；source 档 'full'（含申报）
  // | 'conservative'（仅纯代码通道——降级直写/修订降档/补账章，design §2.3）。两枚举 CHECK 约束
  // （schema 级强约束合法集，mirror tasks status CHECK 先例）。entry_id 锚实体卡（D1a 锚卡非名字归组
  // ——名字→卡解析在汇账层；无卡主体不入账，design §1.1 已知限制）。project_id = registry 5 位 id（与
  // closure_chapter_summary 同典位命名空间惯例，非 meta.id UUID——跨项目 PK 碰撞防线）。行粒度 PK
  // (project_id, episode_id, entry_id)：章→实体走 PK 前缀、实体→章走 idx_mention_entry（双向查询同表
  // 两条索引路径）；幂等 = per-episode 全量替换（redo/重申报重收，mirror 章摘要 upsert 哲学）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_mention (
      project_id    TEXT NOT NULL,
      episode_id    TEXT NOT NULL,
      entry_id      TEXT NOT NULL,
      presence      TEXT NOT NULL CHECK (presence IN ('present','mentioned')),
      declared      INTEGER NOT NULL DEFAULT 0,
      presence_shot INTEGER NOT NULL DEFAULT 0,
      coarse_hit    INTEGER NOT NULL DEFAULT 0,
      plan_linked   INTEGER NOT NULL DEFAULT 0,
      coarse_count  INTEGER NOT NULL DEFAULT 0,
      state_changed INTEGER NOT NULL DEFAULT 0,
      source        TEXT NOT NULL CHECK (source IN ('full','conservative')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, episode_id, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_mention_entry
      ON closure_mention (project_id, entry_id);
  `);

  // ─── Story 8.7 S9：closure_mention_signals 申报对拍差异信号（episode 级一行，DERIVED）─────────
  // 五类 MentionSignal（hard_miss/soft_miss/plan_deviation/new_face/alias_suggestion，closure-mention.ts）
  // 的持久面。为什么独立小表而非 closure_mention 加列：①信号是 **episode 级**产物而 closure_mention 行粒度
  // 是 (章, 实体)——塞进账行要挑任意载体行或造合成行（污染 ledger 视图）；②全 unresolved 申报章（零账行）
  // 仍可产 new_face 信号，账行载体可能不存在；③修订降档（degradeEpisodeMentions）时信号整体失效（申报
  // 对照系被清）而账行保留——两生命周期不同，分表各管各的。信号重算输入（写手申报 cast_declaration）只存
  // 链内 artifact 不持久——leader 侧消费须读落表值非重算（S9 勘察定案，详 mentionLedgerRepository 注释）。
  // 写路径 = upsertEpisodeMentions 同事务（per-episode 全量替换同账行语义）；清路径 = 修订降档删该章行 +
  // resetWorldState 级联全清（mirror closure_mention 同点位）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_mention_signals (
      project_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      signals    TEXT NOT NULL,
      basis_json TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, episode_id)
    );
  `);

  ensureMentionSignalsBasisColumn(db);

  // ─── Story 10.1 Wave C：closure_material 材料登记层（design §3.1，双车道同表）──────────
  // 「材料」= 任何原料进系统的统一形态（ADR-15 四件套：干净文本 + 分章 + 出处 + 质量元数据）。
  // DERIVED 纪律（ADR-1/ADR-3「增强不另建」）：真相源 = materials/ 原件 + 派生 .md 章标记
  // （chapter-splitting §2.3 method 属性判别人工/自动）；本表可 drop 重建（watcher/启动扫描
  // 全量重摄取自愈）。检索面复用既有共享表——项目车道 chunk 走 closure_entry
  // source_kind='material' 行（mirror 8.3 chunk = source_kind='chapter' 行），全局车道走
  // closure_craft_entry source_kind='material_chunk' 行，本表不建平行检索面。
  //
  // 列形态：JSON 列存 materialSchema（shared-contracts Zod 单源）各域对象——
  // - provenance_json：materialProvenanceSchema（含 F-05 author/lang/originDate——10.2 手艺卡
  //   「作者立场」来源；UI 可后补，重摄取经 COALESCE 防清）。
  // - quality_json：materialQualitySchema。🔑 F-18：分章 method 唯一源在
  //   quality.chapterDetection.method（与 chapters[].method 同值），无材料级冗余列。
  // - chapters_json：materialChapterSpanSchema[]（章可寻址锚——10.3 章号→span 消费）。
  // - chunk_spans_json：materialChunkSpanSchema[]（🔑 F-02 索引时回填，与 chunk 行写入 +
  //   本表更新同一 WAL 事务——全局车道 span 唯一落点：closure_craft_entry 无 span 列〔零
  //   ALTER〕，命中行经 craft_id 解码回查本列取段落号+字符区间）。
  // UNIQUE(scope, COALESCE(project_id,''), source_path)：车道内路径身份防重复登记。task2 S1/S2
  // （2026-10-21）project 维度入键——旧形态 UNIQUE(scope, source_path) 对 project 车道不含项目身份，
  // 两作品同相对路径（source_path = `materials/<rel>` 项目内局部）二登被 UNIQUE 拒插（backfill 报
  // 错）或（更早）material_id 撞车 ON CONFLICT 翻 project_id 列（登记行 ping-pong——test/
  // materialProjectIsolation.test.ts 复现）。materialId 派生（materialIngest.materialIdFor）同批
  // 纳入 projectId，双保险同源。表达式索引（COALESCE 归一 NULL=global 车道单 '' 槽）要求
  // SQLite ≥3.9——better-sqlite3 13 内嵌版本满足。旧名 idx_closure_material_scope_path 显式
  // DROP（同语句块内 IF NOT EXISTS 新名绕不开旧名占位——不留第二索引）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_material (
      material_id      TEXT PRIMARY KEY,
      scope            TEXT NOT NULL,
      project_id       TEXT,
      kind             TEXT NOT NULL DEFAULT 'prose',
      name             TEXT NOT NULL,
      source_path      TEXT NOT NULL,
      format           TEXT NOT NULL,
      provenance_json  TEXT NOT NULL,
      quality_json     TEXT NOT NULL,
      chapters_json    TEXT NOT NULL,
      chunk_spans_json TEXT NOT NULL DEFAULT '[]',
      content_hash     TEXT NOT NULL,
      source_byte_hash TEXT,
      delete_proof_json TEXT,
      native_publication_request_id TEXT,
      char_count       INTEGER NOT NULL,
      status           TEXT NOT NULL DEFAULT 'pending',
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    DROP INDEX IF EXISTS idx_closure_material_scope_path;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_closure_material_lane_path
      ON closure_material (scope, COALESCE(project_id, ''), source_path);
  `);

  // task2 source lifecycle（S7/ACS6，2026-10-21）：source_byte_hash 列（原始源字节指纹，materialSchema
  // 同名字段的持久面）——backfill mtime 快路径的同mtime换内容核验 + failed 行源变化重新发现。存量
  // DB（S7 前建表）无此列 → 就地 ALTER（mirror 上方 closure_entry summary_text 列迁移先例）；NULL =
  // legacy 行（mtime 单轴旧信任语义，不强制重扫）。
  {
    const materialCols = db.pragma('table_info(closure_material)') as { name: string }[];
    const materialColNames = new Set(materialCols.map((c) => c.name));
    if (!materialColNames.has('source_byte_hash')) {
      db.exec('ALTER TABLE closure_material ADD COLUMN source_byte_hash TEXT');
    }
    // task2 producer-proof 轮（2026-10-21）：delete_proof_json 列（受理删除边界捕获的接受文件
    // 证明——两侧字节指纹 + 车道根 realpath；materialIndexer MaterialDeleteProof 的持久面）。
    // S7 删除补偿的 unlink 资格凭据；不进 materialSchema（登记层 Zod 面不承载删除生命周期
    // 证据），materialIndexer 直读直写。NULL = legacy 挂起行（诚实未决，两侧存活）。同一
    // guarded-ALTER 先例就地迁移存量 DB。
    if (!materialColNames.has('delete_proof_json')) {
      db.exec('ALTER TABLE closure_material ADD COLUMN delete_proof_json TEXT');
    }
    // Link a completed projection to its actual committed parser original. Set
    // only with the guarded row publication transaction; NULL asserts no history.
    if (!materialColNames.has('native_publication_request_id')) {
      db.exec('ALTER TABLE closure_material ADD COLUMN native_publication_request_id TEXT');
    }
    if (!materialColNames.has('rating_scope')) {
      db.exec(
        "ALTER TABLE closure_material ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only'))",
      );
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_closure_material_rating_scope
        ON closure_material (scope, rating_scope);
    `);
  }

  // ─── task2 source lifecycle（S3，2026-10-21）：来源观察日志（append-only 审计 + 最新观察查询）──
  // main/fs/sourceObserver.ts 的持久面。每次 reportSourceObservation 追加一行；资格判定读
  // 「同身份最新一条」（idx 表达式覆盖 project/global 两车道 COALESCE 归一）。观察是审计事实，
  // 不是第二权威——删除观察 present=0（schema 层 delete 渠道强制），revision 记消失前最后已知值。
  // 身份两列分离存（work_id = project.yaml meta.id UUID；registry_id = 5 位注册号），查询按
  // namespace+registry 归一——global 车道两列皆 NULL。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_source_observation (
      observation_id  TEXT PRIMARY KEY,
      namespace       TEXT NOT NULL CHECK (namespace IN ('project','global')),
      work_id         TEXT,
      registry_id     TEXT,
      domain          TEXT NOT NULL,
      source_id       TEXT NOT NULL,
      channel         TEXT NOT NULL,
      present         INTEGER NOT NULL CHECK (present IN (0,1)),
      clock_family    TEXT NOT NULL,
      revision        TEXT NOT NULL,
      content_hash    TEXT,
      locator_kind    TEXT,
      locator_key     TEXT,
      note            TEXT,
      observed_at_ms  INTEGER NOT NULL,
      recorded_at_ms  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_closure_source_observation_latest
      ON closure_source_observation (namespace, COALESCE(registry_id, ''), domain, source_id, observed_at_ms DESC);
  `);

  // ─── task2 source lifecycle（S4/F3，2026-10-21）：整章世界生成代（whole-chapter generation ledger）──
  // worldStateRepository publishWorldGeneration 的持久面。每行 = 一次整章生成尝试的显式结局：
  //   - status='published'：5 轴全 succeeded 的成功代（writes 可为空 = 合法零事件发布）——同章旧行
  //     翻 'superseded'，membership 以最新 published 为准（S5 资格 / S6 补建游标消费）。
  //   - status='failed'：任一轴非 succeeded（extraction-failed/not-run/cancelled/unknown）——不动
  //     membership，只落 durable 轴事实（S6 按缺口重提，不重复调已完成章）。
  //   - status='rejected'：basis sourceRefs 与当前盘上源漂移（晚到结果不得覆盖新源，PRD S3）。
  // axis_outcomes_json = worldGenerationAxisOutcomesSchema 产物原样；basis_json/recipe_json 同
  // （资格回放所需发布时观察，见 world-state.ts envelope 注释）。generation 单调 = 同 project+episode
  // MAX+1（PK 约束下事务内取号）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_world_generation (
      project_id             TEXT NOT NULL,
      episode_id             TEXT NOT NULL,
      generation             INTEGER NOT NULL,
      status                 TEXT NOT NULL CHECK (status IN ('published','superseded','failed','rejected')),
      zero_event             INTEGER NOT NULL DEFAULT 0,
      axis_outcomes_json     TEXT NOT NULL,
      basis_json             TEXT,
      recipe_json            TEXT,
      withdrawn_slice_count  INTEGER,
      amendments_preserved   INTEGER,
      detail                 TEXT,
      created_at_ms          INTEGER NOT NULL,
      PRIMARY KEY (project_id, episode_id, generation)
    );
    CREATE INDEX IF NOT EXISTS idx_world_generation_current
      ON closure_world_generation (project_id, episode_id, status, generation DESC);
  `);

  // ─── E10.2b（task 09-05）Wave 2：手艺卡四表（design §1.1-1.3 + W1 裁决 merge_review 独立表）──────────
  // 条目级手艺卡 = 经验文档蒸馏管线的产物（区别于 2.1 doc 级 craft KB——分层并存不合并不迁移）。
  // 与既有 closure-* 派生索引不同：closure_craft_card / closure_craft_term 是**真相源表**（表为真相源，
  // 人审 UI 为唯一编辑面——不做 markdown 载体）；closure_craft_distill / closure_craft_merge_review 是
  // 管线记账面。检索/向量面**零新表**——复用 closure_craft_entry（`card:` 前缀行，source_kind='craft_card'，
  // mirror 10.1 `mat:` 前缀先例 F-02）+ closure_craft_vec（#claim 第三向量路，mirror 8.7 双向量）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_craft_card (
      card_id        TEXT PRIMARY KEY,        -- card-<12hex>（创建时生成；合并保留目标卡 id）
      category       TEXT NOT NULL,           -- 受控 13 大类 slug。⚠️ 刻意不进 DDL CHECK（F-20）——
                                             -- zod 单源校验（craftCardCategorySchema），未来加大类只改
                                             -- shared-contracts 常量免表重建迁移（与 craft_type open string
                                             -- 同哲学的两面：条目级分类禁自由但也不锁死在 db 层）。
      term_id        TEXT NOT NULL,           -- closure_craft_term 词目（归类必填；category 恒跟随
                                             -- term.category 单源，词目归并时随新 term 自动改 F-15）
      title          TEXT NOT NULL,           -- 招式名（人可读）
      claim_json     TEXT NOT NULL,           -- 主张四件套（craftClaimSchema：condensed/points/scenarios/
                                             -- counterexamples——condensed 即 #claim 向量文本，去重同形状）
      tags_json      TEXT NOT NULL DEFAULT '[]',  -- 自由标签（R10——与 category/term 受控轴正交）
      teachings_json TEXT NOT NULL,           -- 讲法数组（Wikidata statement 形态，craftTeachingSchema）
      dispute        INTEGER NOT NULL DEFAULT 0,  -- 分歧点标记（LLM 判 + 人审确认）
      status         TEXT NOT NULL CHECK (status IN ('pending_review','verified','rejected')),
      reject_reason  TEXT,                    -- 驳回理由（废弃区回看；rejected 行不物理删）
      confidence     REAL NOT NULL,           -- AI 置信（0-1；只作队列排序不作自动批准——R3 红线）
      -- #claim 向量 provenance（F-05 模型迁移 sweep 面）。vec0 虚表无 model/dim 列（无 ALTER 路径），
      -- 而 pending/rejected 卡**没有 entry 行**（检索可见性 = 人审状态 F-06）——claim 路的 model/dim
      -- 记账只能落卡行。entry 行（verified）的 model/dim 恒镜像此两列（sweep/verify 双向同步）。
      claim_model    TEXT,
      claim_dim      INTEGER,
      rating_scope   TEXT NOT NULL DEFAULT 'general',
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    -- 人审队列主路径：状态过滤 + 置信排序（confidence-asc 低置信排前，R5）。
    CREATE INDEX IF NOT EXISTS idx_closure_craft_card_queue
      ON closure_craft_card (status, confidence);
    -- 词目改挂/归并迁移的按词目寻址路径。
    CREATE INDEX IF NOT EXISTS idx_closure_craft_card_term
      ON closure_craft_card (term_id);

    CREATE TABLE IF NOT EXISTS closure_craft_term (
      term_id      TEXT PRIMARY KEY,          -- term-<8hex>
      category     TEXT NOT NULL,             -- 所属大类 slug（受控；卡 category 的单源）
      name         TEXT NOT NULL,             -- 词目名（中文，如「先抑后扬」）
      status       TEXT NOT NULL CHECK (status IN ('active','pending','merged')),
      merged_into  TEXT,                      -- status='merged' 时并入的目标 termId（留痕不删）
      note         TEXT,
      rating_scope TEXT NOT NULL DEFAULT 'general',
      UNIQUE(category, name)                  -- 业务唯一（词目业务键；同词目换大类 = 两行）
    );

    CREATE TABLE IF NOT EXISTS closure_craft_distill (
      material_id      TEXT PRIMARY KEY,          -- FK closure_material（材料级一行）
      content_hash     TEXT NOT NULL,             -- 蒸馏时材料原件 hash（全量重蒸门控）
      derived_hash     TEXT NOT NULL,             -- 蒸馏时派生 .md hash（F-07：变更→讲法 stale 复核不自动重蒸）
      status           TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','material-deleted')),
      stats_json       TEXT NOT NULL,             -- craftDistillStatsSchema（snake_case 键，W1 契约注记）
      phase            TEXT,                      -- 运行相位（running 时非 null——进度可见性）
      error            TEXT,                      -- 失败/挂起原因（never-throws 失败态落账）
      distilled_at     TEXT,                      -- 最近蒸馏完成时刻（从未完成过 null）
      active_action_id TEXT,                      -- 崩溃续跑锚点（关联 global-material pi-durable invocationKey）
      updated_at_ms    INTEGER                    -- 最近台账变更毫秒戳（异常中断列表排序用）
    );

    -- merge review = 中档去重（0.85-0.98）的人审并排对比任务（W1 裁决：独立表而非卡行 JSON 列——
    -- 队列生命周期 ≠ 卡生命周期 + 待审列表热路径 WHERE resolution IS NULL 可索引 + F-04 落卡事务
    -- 内 review 行与卡行同进出）。new_claim_json = craftMergeReviewSchema['newClaim'] 序列化
    -- （未落卡的完整条目载荷——三动作裁决据此执行）。dispute_hint_json = LLM 分歧预判 verdict
    -- （CR-2b-D1 拍板 a 案：{dispute,reason}；null = 判定不可用——可选键二态纪律）。
    CREATE TABLE IF NOT EXISTS closure_craft_merge_review (
      review_id        TEXT PRIMARY KEY,      -- mrev-<12hex>
      new_claim_json   TEXT NOT NULL,
      existing_card_id TEXT NOT NULL,
      similarity       REAL NOT NULL,
      dispute_hint_json TEXT,                 -- null = LLM 分歧判定不可用（缺省态非「无分歧」）
      resolution_json  TEXT,                  -- null = 待审（三动作裁决后不可改）
      created_at       TEXT NOT NULL
    );
    -- 审阅 UI 热路径：待审队列（部分索引——resolved 行不占索引面）。
    CREATE INDEX IF NOT EXISTS idx_closure_craft_merge_review_open
      ON closure_craft_merge_review (created_at) WHERE resolution_json IS NULL;
  `);

  // ── E10.2b CR-2b-D1：closure_craft_merge_review 加 dispute_hint_json 列（内省式 ALTER——
  //    本 task W2 建表后又拍的 additive 列，旧测试库升级补列，mirror craft tags/source 先例）──
  const mergeReviewCols = db.pragma('table_info(closure_craft_merge_review)') as { name: string }[];
  if (!mergeReviewCols.some((c) => c.name === 'dispute_hint_json')) {
    db.exec('ALTER TABLE closure_craft_merge_review ADD COLUMN dispute_hint_json TEXT');
  }

  // Wave 10：closure_craft_card / closure_craft_term 原生 rating_scope 列幂等迁移与旧值归一（'all'/NULL/'' → 'general'）。
  const craftCardCols = db.pragma('table_info(closure_craft_card)') as { name: string }[];
  const craftCardColNames = new Set(craftCardCols.map((c) => c.name));
  const craftTermCols = db.pragma('table_info(closure_craft_term)') as { name: string }[];
  const craftTermColNames = new Set(craftTermCols.map((c) => c.name));
  db.transaction(() => {
    if (!craftCardColNames.has('rating_scope')) {
      db.exec(
        "ALTER TABLE closure_craft_card ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
      );
    }
    db.exec(
      "UPDATE closure_craft_card SET rating_scope = 'adult_only' WHERE lower(trim(rating_scope)) = 'adult_only' AND rating_scope != 'adult_only'",
    );
    db.exec(
      "UPDATE closure_craft_card SET rating_scope = 'general' WHERE rating_scope IS NULL OR trim(rating_scope) = '' OR lower(trim(rating_scope)) = 'all'",
    );

    if (!craftTermColNames.has('rating_scope')) {
      db.exec(
        "ALTER TABLE closure_craft_term ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
      );
    }
    db.exec(
      "UPDATE closure_craft_term SET rating_scope = 'adult_only' WHERE lower(trim(rating_scope)) = 'adult_only' AND rating_scope != 'adult_only'",
    );
    db.exec(
      "UPDATE closure_craft_term SET rating_scope = 'general' WHERE rating_scope IS NULL OR trim(rating_scope) = '' OR lower(trim(rating_scope)) = 'all'",
    );
  })();

  // ─── E10.3a（task 09-05）W1：拆解管线表族（parent design §2.1-2.2——job/断点 + 材料级事实层三表 + canon）──────────
  // 拆解 = 多 pass 倒推一本经 10.1 摄取的小说（P1 事实层→P2 canon→P3 计量→P4 手艺→P5 输出→P6 落卡）。
  // 本族全 DERIVED（可 drop 重建——真相源 = 材料原件 + 派生 .md）；与 closure_craft_distill 台账同门
  // （材料级记账），但断点粒度 = pass×unit 一等状态行（10.2 无相位级断点先例——本族即先例）。
  //
  // 🔑 材料生命周期联动（F-02，W6 接 materials:delete 级联）：
  // - closure_decon_job 双指纹（material_content_hash 原件 + derived_hash 派生 .md）——重入/读取时
  //   对现值校验，失配 → status='stale'（不静默沿用漂移锚点，用户确认重跑）。
  // - 级联四清按 materialId 尾缀清本族全表（material_ref 恒以 `mat-<12hex>`（16 字符）结尾——
  //   repository 用 substr(material_ref, -16) 精确匹配，生产写点值域单源在 deconMaterialRef）。
  // - 事实层三表（facts/entity/dictionary）**材料级键控非 job 私有**（F-07）：新 job 同指纹直接
  //   继承 P1 产物（粗拆→细拆迭代不重付事实层成本）——级联按材料清、job 删除不清三表。
  //
  // orphan/清扫纪律（F-01）：本族唯一写点 = decon 管线（W3+）与 deconJob 底座（W2）——无共享表
  // 第二写者，清扫谓词按 material_ref 尾缀即生产值域全量（勿按 schema DEFAULT 假设）。
  db.exec(`
    -- 拆解会话（一材料 × 一档位 = 一 job；同材料在途唯一 = 应用层 inflight 守卫，非表约束）。
    -- status 含 pending/cancelled 两态为 W2 状态机生命周期补全（parent §2.1 六态素描之外）。
    -- error 列：failed/capped 的诚实挂起 note（mirror closure_craft_distill.error）。
    CREATE TABLE IF NOT EXISTS closure_decon_job (
      job_id                TEXT PRIMARY KEY,        -- decon-<12hex>
      material_ref          TEXT NOT NULL,           -- 轨+id：global:mat-<sha12> | project:<5位>:mat-<sha12>
      tier                  TEXT NOT NULL CHECK (tier IN ('coarse','fine','deep')),
      dimensions_json       TEXT NOT NULL DEFAULT '[]',  -- 维度子集（目的先行；枚举权威在 parent §6.0 矩阵）
      status                TEXT NOT NULL CHECK (status IN ('pending','running','paused','done','failed','capped','stale','cancelled')),
      budget_json           TEXT NOT NULL,           -- deconBudgetSchema
      cost_json             TEXT NOT NULL,           -- deconCostSchema（实际累计——预估对照面）
      material_content_hash TEXT NOT NULL,           -- 🔑 双指纹①：create 时材料原件 hash（F-02 stale 门控）
      derived_hash          TEXT NOT NULL,           -- 🔑 双指纹②：create 时派生 .md hash（锚定基面）
      error                 TEXT,                    -- failed/capped 原因（诚实挂起 note）
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- 同材料在途守卫查询路径 + 列表页。
    CREATE INDEX IF NOT EXISTS idx_closure_decon_job_material
      ON closure_decon_job (material_ref, status);

    -- 断点状态行（pass×unit 一等状态——台账式幂等重入的粒度面；UNIQUE(job_id,pass,unit) 即 PK）。
    -- pass 形态 p1a|p1b|p1c|p2|p3a|p3b|p4:<dim>|p5:<kind>|p6（动态后缀，zod 层校验，DDL 不 CHECK）。
    CREATE TABLE IF NOT EXISTS closure_decon_pass_state (
      job_id      TEXT NOT NULL,
      pass        TEXT NOT NULL,
      unit        TEXT NOT NULL,                     -- 章号(p1b)/域名(p2)/维度(p4)/单行哨兵 'all'
      status      TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','capped')),
      output_ref  TEXT,                              -- 产物行稳定引用（表+键，如 facts:3 / canon:world）
      output_hash TEXT,                              -- 产物内容 hash（重入校验防 stale 产物静默沿用）
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (job_id, pass, unit)
    );

    -- P1b 逐章 facts（材料级键控——F-07 跨 job 复用；facts_json = deconFactsSchema camelCase 原样）。
    CREATE TABLE IF NOT EXISTS closure_decon_facts (
      material_ref  TEXT NOT NULL,
      derived_hash  TEXT NOT NULL,
      chapter_index INTEGER NOT NULL,
      facts_json    TEXT NOT NULL,
      PRIMARY KEY (material_ref, derived_hash, chapter_index)
    );

    -- P1c 聚合实体（材料级键控；别名归并后聚合行——canonical_name 域内唯一）。
    CREATE TABLE IF NOT EXISTS closure_decon_entity (
      material_ref   TEXT NOT NULL,
      derived_hash   TEXT NOT NULL,
      canonical_name TEXT NOT NULL,
      type           TEXT NOT NULL CHECK (type IN ('person','place','item','organization','concept')),
      aliases_json   TEXT NOT NULL DEFAULT '[]',
      mentions_json  TEXT NOT NULL DEFAULT '[]',     -- [{chapterIndex,count}]
      audit_json     TEXT NOT NULL DEFAULT '{}',     -- 幻觉过滤/归并留痕/类型投票（观测面）
      PRIMARY KEY (material_ref, derived_hash, canonical_name)
    );

    -- P1a 实体词典（材料级键控；注入 P1b 逐章 prompt 压幻觉）。
    CREATE TABLE IF NOT EXISTS closure_decon_dictionary (
      material_ref TEXT NOT NULL,
      derived_hash TEXT NOT NULL,
      entries_json TEXT NOT NULL,                    -- [{name,type,confidence}]
      PRIMARY KEY (material_ref, derived_hash)
    );

    -- canon 六域条目（P2 产出——同人保真薄事实档案；PK(job_id,domain,name) 自然键）。
    -- anchors_json 无锚不立行（zod min(1) 强约束——DDL 无 JSON 形状可 CHECK，契约层守）。
    -- timeline 域 payload 必含 consistency 三档 / relationship 域必含 pair（契约注释预留，C1-C9）。
    CREATE TABLE IF NOT EXISTS closure_canon_entry (
      job_id          TEXT NOT NULL,
      domain          TEXT NOT NULL CHECK (domain IN ('world','rule','character','tone','timeline','relationship')),
      name            TEXT NOT NULL,
      payload_json    TEXT NOT NULL,                 -- 域内自由形状 + evidence: exact|inferred 硬字段
      anchors_json    TEXT NOT NULL,
      provenance_json TEXT NOT NULL,                 -- {source:'decon', materialId, bookTitle}
      PRIMARY KEY (job_id, domain, name)
    );
    -- 域浏览/同人消费取数路径（PK 前缀可查但显式索引供 domain 过滤面）。
    CREATE INDEX IF NOT EXISTS idx_closure_canon_entry_job
      ON closure_canon_entry (job_id, domain);
  `);

  // ─── E10.3b（task 09-05）W1：拆解 child B 三表（product / report / review——child B design §1，
  //    全 job 键控非材料级：P3-P6 产物属会话，级联随 decon:delete / materials:delete 走）──────────
  // 行形状 zod 单源 shared-contracts closure-decon.ts（payload/content 按_pass 分派形状——DDL 无
  // JSON 形状可 CHECK，写侧 zod 门守）；unit 词形契约同源（DECON_PRODUCT/REPORT_UNIT_PATTERN）。
  // review 的 'off' = create 时用户关闸门（配置即行——job 表零改 A，拍板①）；stale 确认重跑时
  // approved 行复位 pending（resetDeconRerunState，M2——off 常设配置不翻）。
  db.exec(`
    -- 通用 pass 产物（P3a 标签 / P3b 弧+统计 / P4 findings——payload_json 按 pass 分派）。
    -- unit：p3a=章号 / p3b='arcs'|'stats' / p4=ch:N|arc:N|all(style)；p6 不落本表（产物=craft 卡）。
    CREATE TABLE IF NOT EXISTS closure_decon_product (
      job_id       TEXT NOT NULL,
      pass         TEXT NOT NULL,                    -- p3a|p3b|p4:<dim>（zod 层校验，DDL 不 CHECK）
      unit         TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (job_id, pass, unit)
    );
    -- 读面按 pass 过滤（craft 闸门卡 / 产出阅读的取数路径）。
    CREATE INDEX IF NOT EXISTS idx_closure_decon_product_pass
      ON closure_decon_product (job_id, pass);

    -- P5 三层输出 + 风格报告（叙事性 markdown——不进 craft KB，读法/章评/细批/风格面）。
    -- dimension 关联维度（style_report → 'style'；其余可 NULL）；anchors_json 允许 '[]'（报告级
    -- 锚点是补充面，锚定纪律在证据条目级）。
    CREATE TABLE IF NOT EXISTS closure_decon_report (
      job_id       TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('book_reading','chapter_review','scene_annotation','style_report')),
      unit         TEXT NOT NULL,                    -- 'all' | 'ch:N' | 'scene:N'
      content_md   TEXT NOT NULL,
      anchors_json TEXT NOT NULL DEFAULT '[]',
      dimension    TEXT,
      updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (job_id, kind, unit)
    );

    -- 人审闸门记录 + 配置（三 checkpoint——P1c 后词典 / P2 后 canon / P4 后 craft）。
    CREATE TABLE IF NOT EXISTS closure_decon_review (
      job_id     TEXT NOT NULL,
      checkpoint TEXT NOT NULL CHECK (checkpoint IN ('dictionary','canon','craft')),
      status     TEXT NOT NULL CHECK (status IN ('pending','approved','off')),
      note       TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (job_id, checkpoint)
    );
  `);

  // ─── 09-12 usage-panel W1：closure_llm_log 生成调用计量账（machine 级全局账，design §2）──────────
  // 与 closure-* 派生索引家族不同：本表不是 project 派生面（无 project_id，R5 拍板——与项目
  // 切换无关的机器级账本），不可 drop 重建（drop 即丢账）。写入单源 = main/index.ts whenReady
  // 装配的协议层 sink 适配（insertUsageLog，never-throws）；读取 = usageIpc 聚合查询（W3）。
  //
  // 两处对 db-repository 惯例的刻意偏离（design §2 偏离注记）：
  // ① 时间戳 epoch ms INTEGER（非 datetime('now')/ISO）——「今日/近 7 日」是用户本地时区
  //   语义，UTC 文本切日与用户日界错位；epoch + 查询侧 JS 算本地午夜边界单源解决。
  // ② protocol 不设 CHECK——provider 形态族正处演进期（刚加第三形态 antigravity-cli），
  //   SQLite CHECK 无法内省移除（须整表重建）；类型单源 = ResolvedModel.protocol（TS 已
  //   强类型）。success CHECK 保留（二值封闭）。
  //
  // CR-18 NULL 语义：五个 token 列全 NULLable——「计数器未上报」落 NULL、「上报 0」落 0，
  // 二者不混淆；聚合 SUM 对 NULL 天然跳过（空集 COALESCE→0）。task_type/lane/session_key/
  // first_delta_ms/失败行 error 列同理 NULL = 缺席（CR-18 v2：失败/被弃 attempt 的已知消耗
  // 如实入账，未知才 ABSENT——措辞单源在 model-protocols usageSink GenerationCallRecord）。
  // 新表首建即全列（IF NOT EXISTS）；C3.1（09-20）三新列（call_id/session_id/image_count）
  // 走「CREATE 全列 + 存量库内省 ALTER」双路径（迁移段见表块后）。无 fallback_trace 列：
  // 回退环在网关层、协议层 wrapper 永远看不到 fallbackTrace，无写入方的死列不留——2026-09-12
  // 复核拍板。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_llm_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      ts            INTEGER NOT NULL,            -- epoch ms（调用起始；日界查询侧 JS 算）
      protocol      TEXT NOT NULL,               -- ResolvedModel.protocol（不设 CHECK，见上方偏离②）
      key_id        TEXT NOT NULL,
      model_id      TEXT NOT NULL,
      task_type     TEXT,                        -- 档位名/流程标签；NULL = 未标注（自由值不 CHECK）
      lane          TEXT,                        -- 'dialogue' | 'background'；NULL = 缺省
      session_key   TEXT,                        -- agy 会话键；NULL = 单发冷路径/HTTP
      stream        INTEGER NOT NULL DEFAULT 0,  -- 入口形态（1 = generateTextStream）
      success       INTEGER NOT NULL CHECK(success IN (0,1)),
      error_kind    TEXT,                        -- classifyGenerationFailure kind 族；成功行 NULL
      error_message TEXT,                        -- 错误摘要 ≤500 字符；本地 db 无外发
      input_tokens       INTEGER,                -- 以下五列 NULL = 未上报（CR-18：缺席 ≠ 0）
      output_tokens      INTEGER,
      thinking_tokens    INTEGER,                -- agy driver 唯一来源
      cache_read_tokens  INTEGER,                -- agy driver 唯一来源
      total_tokens       INTEGER,                -- 缺席不由 input+output 合成
      -- C3.1（09-20）三新列（写入方同 task 同批落地：call_id = 网关回退环外生成 +
      -- driver attempt 收集器；session_id = wire request.sessionId 三跳；image_count =
      -- image wrapper n??1——design §3.2）：
      call_id        TEXT,                       -- 逻辑调用分组 id（回退环/driver 多 attempt 全行共享）
      session_id     TEXT,                       -- 逻辑会话 id（generateText 族；NULL = 调用方未标）
      image_count    INTEGER,                    -- 生图张数（仅生图行非 NULL；NULL = 非生图行）
      latency_ms     INTEGER NOT NULL,
      first_delta_ms INTEGER                      -- 流式首 delta 耗时；非流式/无 delta NULL
    );
    CREATE INDEX IF NOT EXISTS idx_closure_llm_log_ts
      ON closure_llm_log (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_closure_llm_log_model_ts
      ON closure_llm_log (model_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_closure_llm_log_task_ts
      ON closure_llm_log (task_type, ts DESC);
  `);

  // C3.1（09-20）存量库三新列内省 ALTER（新库首建已含全列，内省命中即跳过——两条路径 DDL
  // 同形不漂移）。旧行三列 NULL = 缺席（零回填，CR-18）；不加新索引（聚合 SQL 不涉新列，
  // C3.5 per-chapter 面到时按 demonstrated query 再议——design §3.2）。
  const llmLogCols = db.pragma('table_info(closure_llm_log)') as { name: string }[];
  const llmLogColNames = new Set(llmLogCols.map((c) => c.name));
  if (!llmLogColNames.has('call_id'))
    db.exec('ALTER TABLE closure_llm_log ADD COLUMN call_id TEXT');
  if (!llmLogColNames.has('session_id'))
    db.exec('ALTER TABLE closure_llm_log ADD COLUMN session_id TEXT');
  if (!llmLogColNames.has('image_count'))
    db.exec('ALTER TABLE closure_llm_log ADD COLUMN image_count INTEGER');

  // Observational billing only; old rows remain NULL/unknown. Never rebuild this
  // table or migrate the native budget ledger. Disjoint counters retain their
  // own measurement, independently of the historical inclusive token columns.
  const billingColumns = [
    ['budget_attempt_id', 'TEXT'],
    ['billable_measurement', "TEXT CHECK(billable_measurement IN ('actual','estimated'))"],
    ['billable_input_tokens', 'INTEGER'],
    ['billable_output_tokens', 'INTEGER'],
    ['billable_thinking_tokens', 'INTEGER'],
    ['billable_cache_read_tokens', 'INTEGER'],
    ['billable_requests', 'INTEGER'],
    ['billable_decisions', 'INTEGER'],
  ] as const;
  for (const [column, type] of billingColumns) {
    if (!llmLogColNames.has(column))
      db.exec(`ALTER TABLE closure_llm_log ADD COLUMN ${column} ${type}`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_closure_llm_log_budget_attempt
    ON closure_llm_log(budget_attempt_id) WHERE budget_attempt_id IS NOT NULL`);

  const craftDistillCols = db.pragma('table_info(closure_craft_distill)') as { name: string }[];
  const craftDistillColNames = new Set(craftDistillCols.map((c) => c.name));
  if (!craftDistillColNames.has('active_action_id')) {
    db.exec('ALTER TABLE closure_craft_distill ADD COLUMN active_action_id TEXT');
  }
  if (!craftDistillColNames.has('updated_at_ms')) {
    db.exec('ALTER TABLE closure_craft_distill ADD COLUMN updated_at_ms INTEGER');
  }

  // task2 source lifecycle（S1/S2，2026-10-21）：closure_world_slice/patch 复合身份迁移。末位调用
  // ——此时两表全部内省 ALTER 已完成，拷贝列清单为最终形态。schema 迁移失败即抛（经 getDb 阻断
  // 启动，半迁移库比不启动更危险）；幂等（已是复合 PK 零写入）。详 worldSliceIdentityMigration.ts。
  migrateWorldSliceCompositeIdentity(db);

  // task2 source lifecycle（S1/S2，2026-10-21）：closure_material 项目车道 materialId 迁移（哈希
  // 输入加 projectId 后存量行改名收敛 + 全部持久引用面改写 + 撞车残骸孤儿清扫）。schema-coupled
  // 迁移失败即抛（同上哲学——半改名库 + 新派生写入面 = 撞车更烈）；幂等（派生相等零写入）。
  // 必须在 migrateWorldSliceCompositeIdentity 之后（行级 UPDATE，无表重建依赖）。详
  // materialIdentityMigration.ts。
  migrateMaterialProjectIdentity(db);

  // Wave 7 M6: World custom system tables (per-project tables, ordered rows, causal-time deltas).
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_world_custom_table (
      project_id  TEXT NOT NULL,
      table_id    TEXT NOT NULL,
      schema_json TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, table_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_custom_table_project
      ON closure_world_custom_table (project_id, updated_at);

    CREATE TABLE IF NOT EXISTS closure_world_custom_row (
      project_id  TEXT NOT NULL,
      table_id    TEXT NOT NULL,
      row_id      TEXT NOT NULL,
      data_json   TEXT NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (project_id, table_id, row_id),
      FOREIGN KEY (project_id, table_id) REFERENCES closure_world_custom_table(project_id, table_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_world_custom_row_order
      ON closure_world_custom_row (project_id, table_id, sort_order, row_id);

    CREATE TABLE IF NOT EXISTS closure_world_custom_delta (
      id          TEXT PRIMARY KEY,
      project_id  TEXT NOT NULL,
      table_id    TEXT NOT NULL,
      row_id      TEXT NOT NULL,
      story_time  INTEGER NOT NULL,
      chapter_id  TEXT,
      episode_id  TEXT,
      op_json     TEXT NOT NULL,
      before_json TEXT,
      after_json  TEXT,
      source      TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_world_custom_delta_timeline
      ON closure_world_custom_delta (project_id, table_id, story_time, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_world_custom_delta_episode
      ON closure_world_custom_delta (project_id, episode_id, story_time);
  `);

  // ─── Wave 9A：世界模拟系统 V2 独立暗流表（CR49 三轨隔离，严禁触碰 closure_world_patch / closure_world_custom_delta）───
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_world_sim_tick (
      tick_id               TEXT NOT NULL,
      project_id            TEXT NOT NULL,
      trigger_kind          TEXT NOT NULL,
      autonomy_mode         TEXT NOT NULL,
      as_of_episode_id      TEXT,
      story_time_delta_days REAL NOT NULL DEFAULT 0,
      git_anchor_sha        TEXT,
      prev_snapshot_json    TEXT,
      custom_delta_ids_json TEXT NOT NULL DEFAULT '[]',
      audit_summary_json    TEXT NOT NULL,
      status                TEXT NOT NULL CHECK(status IN ('committed','rolled_back')) DEFAULT 'committed',
      created_at            TEXT NOT NULL,
      PRIMARY KEY (project_id, tick_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_tick_proj_status
      ON closure_world_sim_tick (project_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS closure_world_sim_clock (
      clock_id                  TEXT NOT NULL,
      project_id                TEXT NOT NULL,
      clock_kind                TEXT NOT NULL CHECK(clock_kind IN ('actor','faction')),
      actor_id                  TEXT,
      owner_faction_id          TEXT,
      tier                      TEXT,
      category                  TEXT,
      title                     TEXT NOT NULL,
      status                    TEXT NOT NULL DEFAULT 'active',
      author_override           TEXT NOT NULL DEFAULT 'none',
      deferred_until_episode_id TEXT,
      origin                    TEXT,
      last_sim_tick_id          TEXT,
      payload_json              TEXT NOT NULL,
      updated_at                TEXT NOT NULL,
      PRIMARY KEY (project_id, clock_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_clock_proj_kind
      ON closure_world_sim_clock (project_id, clock_kind, status);
    CREATE INDEX IF NOT EXISTS idx_world_sim_clock_proj_actor
      ON closure_world_sim_clock (project_id, actor_id);

    CREATE TABLE IF NOT EXISTS closure_world_sim_patch (
      sim_patch_id           TEXT NOT NULL,
      project_id             TEXT NOT NULL,
      sim_tick_id            TEXT NOT NULL,
      subject_id             TEXT NOT NULL,
      axis                   TEXT NOT NULL,
      field_key              TEXT NOT NULL,
      value_json             TEXT,
      summary                TEXT,
      story_time_days        REAL,
      story_time             INTEGER,
      as_of_episode_id       TEXT,
      status                 TEXT NOT NULL CHECK(status IN ('active','manifested_in_prose','superseded_by_amendment','rolled_back')) DEFAULT 'active',
      manifested_patch_id    TEXT,
      manifested_episode_id  TEXT,
      superseded_by_patch_id TEXT,
      created_at             TEXT NOT NULL,
      PRIMARY KEY (project_id, sim_patch_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_patch_proj_status
      ON closure_world_sim_patch (project_id, status, subject_id, axis);
    CREATE INDEX IF NOT EXISTS idx_world_sim_patch_proj_tick
      ON closure_world_sim_patch (project_id, sim_tick_id);
    CREATE INDEX IF NOT EXISTS idx_world_sim_patch_proj_time
      ON closure_world_sim_patch (project_id, status, story_time);

    CREATE TABLE IF NOT EXISTS closure_world_sim_ripple (
      ripple_id                    TEXT NOT NULL,
      project_id                   TEXT NOT NULL,
      sim_tick_id                  TEXT NOT NULL,
      origin_node_id               TEXT,
      target_node_id               TEXT,
      origin_event_summary         TEXT NOT NULL,
      magnitude                    TEXT,
      channel_kind                 TEXT NOT NULL,
      depart_story_time_days       REAL NOT NULL,
      eta_story_time_days          REAL NOT NULL,
      estimated_arrival_episode_id TEXT,
      target_actor_ids_json        TEXT,
      expected_consequence_kind    TEXT NOT NULL,
      consequence_summary          TEXT,
      deferred_until_episode_id    TEXT,
      manifested_episode_id        TEXT,
      manifested_patch_id          TEXT,
      status                       TEXT NOT NULL CHECK(status IN ('in_transit','arrived','manifested_in_prose','deferred_by_author','ignored_by_author','rolled_back')) DEFAULT 'in_transit',
      created_at                   TEXT NOT NULL,
      PRIMARY KEY (project_id, ripple_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_ripple_proj_status
      ON closure_world_sim_ripple (project_id, status, eta_story_time_days);
    CREATE INDEX IF NOT EXISTS idx_world_sim_ripple_proj_tick
      ON closure_world_sim_ripple (project_id, sim_tick_id);

    CREATE TABLE IF NOT EXISTS closure_world_sim_edge (
      sim_edge_id      TEXT NOT NULL,
      project_id       TEXT NOT NULL,
      sim_tick_id      TEXT NOT NULL,
      track            TEXT NOT NULL CHECK(track IN ('history','belief')),
      observer_id      TEXT,
      from_actor_id    TEXT NOT NULL,
      to_actor_id      TEXT NOT NULL,
      relation_type    TEXT NOT NULL,
      sentiment        TEXT,
      summary          TEXT NOT NULL,
      as_of_episode_id TEXT,
      status           TEXT NOT NULL CHECK(status IN ('active','manifested_in_prose','superseded_by_amendment','rolled_back')) DEFAULT 'active',
      created_at       TEXT NOT NULL,
      PRIMARY KEY (project_id, sim_edge_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_edge_proj_track
      ON closure_world_sim_edge (project_id, status, track, observer_id);
    CREATE INDEX IF NOT EXISTS idx_world_sim_edge_proj_tick
      ON closure_world_sim_edge (project_id, sim_tick_id);

    CREATE TABLE IF NOT EXISTS closure_world_sim_atlas_overlay (
      overlay_id          TEXT NOT NULL,
      project_id          TEXT NOT NULL,
      sim_tick_id         TEXT NOT NULL,
      kind                TEXT NOT NULL CHECK(kind IN ('actor_presence','faction_control','route_blockade','ripple_front')),
      atlas_node_id       TEXT,
      atlas_connection_id TEXT,
      actor_id            TEXT,
      control_faction_id  TEXT,
      route_condition     TEXT,
      duration_multiplier REAL,
      pressure_level      REAL,
      label               TEXT,
      status              TEXT NOT NULL CHECK(status IN ('active','rolled_back','archived')) DEFAULT 'active',
      updated_at          TEXT NOT NULL,
      PRIMARY KEY (project_id, overlay_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_atlas_proj_status
      ON closure_world_sim_atlas_overlay (project_id, status, kind);
    CREATE INDEX IF NOT EXISTS idx_world_sim_atlas_proj_tick
      ON closure_world_sim_atlas_overlay (project_id, sim_tick_id);

    CREATE TABLE IF NOT EXISTS closure_world_sim_audit_log (
      audit_log_id TEXT NOT NULL,
      project_id   TEXT NOT NULL,
      sim_tick_id  TEXT NOT NULL,
      item_kind    TEXT NOT NULL,
      item_ref_id  TEXT NOT NULL,
      verdict      TEXT NOT NULL,
      rule_code    TEXT NOT NULL,
      message      TEXT NOT NULL,
      created_at   TEXT NOT NULL,
      PRIMARY KEY (project_id, audit_log_id)
    );
    CREATE INDEX IF NOT EXISTS idx_world_sim_audit_proj_tick
      ON closure_world_sim_audit_log (project_id, sim_tick_id, created_at DESC);
  `);

  // ─── Wave 9B：统一视觉资产数据库（3 张增量表：资产注册表 + 派生树 + 反向使用关联 Backlinks）───
  // 严禁触碰任何 CR49 原表 DDL；支持 SHA-256 去重、派生树、SafeDelete 第 7 桶双向引用盘点与 rating_scope 分轨。
  db.exec(`
    CREATE TABLE IF NOT EXISTS closure_visual_assets (
      asset_id           TEXT NOT NULL,
      project_id         TEXT NOT NULL,
      sha256             TEXT NOT NULL,
      relative_path      TEXT NOT NULL,
      mime_type          TEXT NOT NULL CHECK(mime_type IN ('image/png','image/jpeg','image/webp')),
      byte_length        INTEGER NOT NULL DEFAULT 0,
      width              INTEGER NOT NULL DEFAULT 1,
      height             INTEGER NOT NULL DEFAULT 1,
      origin_kind        TEXT NOT NULL DEFAULT 'imported',
      parent_asset_id    TEXT,
      derivation_kind    TEXT NOT NULL DEFAULT 'root',
      recipe_id          TEXT,
      style_pack_id      TEXT,
      source_hash        TEXT,
      prompt_fingerprint TEXT,
      rating_scope       TEXT NOT NULL CHECK(rating_scope IN ('general','adult_only')) DEFAULT 'general',
      blur_override      TEXT NOT NULL CHECK(blur_override IN ('auto','force_blur','force_clear')) DEFAULT 'auto',
      metadata_source    TEXT NOT NULL DEFAULT 'none',
      seed               INTEGER,
      metadata_json      TEXT,
      deleted_at         TEXT,
      created_at         TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, asset_id)
    );
    CREATE INDEX IF NOT EXISTS idx_visual_assets_proj_sha
      ON closure_visual_assets (project_id, sha256);
    CREATE INDEX IF NOT EXISTS idx_visual_assets_proj_parent
      ON closure_visual_assets (project_id, parent_asset_id);
    CREATE INDEX IF NOT EXISTS idx_visual_assets_proj_rating
      ON closure_visual_assets (project_id, rating_scope, deleted_at);
    CREATE INDEX IF NOT EXISTS idx_visual_assets_proj_path
      ON closure_visual_assets (project_id, relative_path);

    CREATE TABLE IF NOT EXISTS closure_visual_derivations (
      derivation_id   TEXT NOT NULL,
      project_id      TEXT NOT NULL,
      parent_asset_id TEXT NOT NULL,
      child_asset_id  TEXT NOT NULL,
      derivation_kind TEXT NOT NULL,
      operation_id    TEXT,
      params_json     TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, derivation_id),
      UNIQUE (project_id, parent_asset_id, child_asset_id, derivation_kind)
    );
    CREATE INDEX IF NOT EXISTS idx_visual_derivations_parent
      ON closure_visual_derivations (project_id, parent_asset_id);
    CREATE INDEX IF NOT EXISTS idx_visual_derivations_child
      ON closure_visual_derivations (project_id, child_asset_id);

    CREATE TABLE IF NOT EXISTS closure_visual_asset_uses (
      use_id              TEXT NOT NULL,
      project_id          TEXT NOT NULL,
      asset_id            TEXT NOT NULL,
      target_kind         TEXT NOT NULL,
      subject_id          TEXT NOT NULL,
      slot                TEXT NOT NULL,
      stage_id            TEXT,
      persona_id          TEXT,
      passage_anchor_hash TEXT,
      revision            INTEGER NOT NULL DEFAULT 1,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, use_id),
      UNIQUE (project_id, target_kind, subject_id, slot)
    );
    CREATE INDEX IF NOT EXISTS idx_visual_uses_asset
      ON closure_visual_asset_uses (project_id, asset_id);
    CREATE INDEX IF NOT EXISTS idx_visual_uses_subject
      ON closure_visual_asset_uses (project_id, subject_id, target_kind);
  `);

  // Legacy identity/reference migration must finish before the derived Lance address projection exists.
  initVectorProjection(db);
}

/** Only this additive nullable column: serialize inspection and ALTER together. */
export function ensureMentionSignalsBasisColumn(db: Database.Database): void {
  db.transaction(() => {
    const mentionSignalColumns = db.pragma('table_info(closure_mention_signals)') as {
      name: string;
    }[];
    if (!mentionSignalColumns.some((column) => column.name === 'basis_json')) {
      db.exec('ALTER TABLE closure_mention_signals ADD COLUMN basis_json TEXT');
    }
  }).immediate();
}
