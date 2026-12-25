import type Database from 'better-sqlite3';
import { copyFileSync, existsSync } from 'node:fs';
import { getLogger } from '@closure/shell-core/logger';

export const PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID = '2026-11-21-pre-fk-orphan-cleanup-v1';

export interface PreFkOrphanCleanupResult {
  alreadyApplied: boolean;
  backupPath?: string;
  totalRemoved: number;
  removedByTable: Record<string, number>;
}

function sqliteHasTable(conn: Database.Database, tableName: string): boolean {
  const row = conn
    .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function sqliteHasColumn(conn: Database.Database, tableName: string, columnName: string): boolean {
  if (!sqliteHasTable(conn, tableName)) return false;
  const cols = conn
    .prepare(`PRAGMA table_info("${tableName.replace(/"/g, '""')}")`)
    .all() as Array<{ name?: string }>;
  return cols.some((col) => col.name === columnName);
}

/**
 * 幂等预外键孤儿行清理迁移（M-P0-07 零老作品破坏铁律）：
 * 1. 若检测到尚未迁移且磁盘已有老库文件，先 `wal_checkpoint(TRUNCATE)` 并创建同目录带时间戳 `.bak` 自动备份；
 * 2. 按外键依赖子表优先顺序清理父行已不存在的残留孤儿行，不触碰任何合法在籍作品数据；
 * 3. 在 `closure_db_migrations` 记账，后续启动 0 写入直过。
 */
export function runPreFkOrphanCleanupMigration(
  conn: Database.Database,
  opts?: { dbFilePath?: string; existedBeforeOpen?: boolean; finalizeLedger?: boolean },
): PreFkOrphanCleanupResult {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS closure_db_migrations (
      migration_id TEXT PRIMARY KEY,
      applied_at   TEXT NOT NULL DEFAULT (datetime('now')),
      details_json TEXT
    );
  `);

  const applied = conn
    .prepare('SELECT 1 FROM closure_db_migrations WHERE migration_id = ? LIMIT 1')
    .get(PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID);
  if (applied) {
    return { alreadyApplied: true, totalRemoved: 0, removedByTable: {} };
  }

  let backupPath: string | undefined;
  const dbFilePath = opts?.dbFilePath;
  if (
    opts?.existedBeforeOpen &&
    dbFilePath &&
    dbFilePath !== ':memory:' &&
    existsSync(dbFilePath)
  ) {
    try {
      conn.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort fold WAL frames before taking the standalone .bak snapshot.
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${dbFilePath}.pre-fk-${stamp}.bak`;
    copyFileSync(dbFilePath, backupPath);
    try {
      getLogger().info({ dbFilePath, backupPath }, 'projects.db automatic pre-FK backup created');
    } catch {
      // Logger may be uninitialized in isolated unit tests.
    }
  }

  const removedByTable: Record<string, number> = {};
  let totalRemoved = 0;

  const record = (table: string, changes: number) => {
    if (changes > 0) {
      removedByTable[table] = (removedByTable[table] ?? 0) + changes;
      totalRemoved += changes;
    }
  };

  const cleanupTx = conn.transaction(() => {
    // 1. task_asset_refs -> tasks -> projects
    if (sqliteHasTable(conn, 'task_asset_refs') && sqliteHasTable(conn, 'tasks')) {
      if (sqliteHasTable(conn, 'projects')) {
        const res = conn
          .prepare(
            'DELETE FROM task_asset_refs WHERE task_id NOT IN (SELECT task_id FROM tasks WHERE project_id IN (SELECT project_id FROM projects))',
          )
          .run();
        record('task_asset_refs', res.changes);
      } else {
        const res = conn
          .prepare('DELETE FROM task_asset_refs WHERE task_id NOT IN (SELECT task_id FROM tasks)')
          .run();
        record('task_asset_refs', res.changes);
      }
    }

    if (sqliteHasTable(conn, 'tasks') && sqliteHasTable(conn, 'projects')) {
      const res = conn
        .prepare('DELETE FROM tasks WHERE project_id NOT IN (SELECT project_id FROM projects)')
        .run();
      record('tasks', res.changes);
    }

    // 2. project_assets -> projects
    if (sqliteHasTable(conn, 'project_assets') && sqliteHasTable(conn, 'projects')) {
      const res = conn
        .prepare(
          'DELETE FROM project_assets WHERE project_id NOT IN (SELECT project_id FROM projects)',
        )
        .run();
      record('project_assets', res.changes);
    }

    // 3. closure_setting_link_document -> closure_entry
    if (
      sqliteHasTable(conn, 'closure_setting_link_document') &&
      sqliteHasTable(conn, 'closure_entry')
    ) {
      const res = conn
        .prepare(
          'DELETE FROM closure_setting_link_document WHERE entry_id NOT IN (SELECT entry_id FROM closure_entry)',
        )
        .run();
      record('closure_setting_link_document', res.changes);
    }

    // 4. closure_world_patch -> closure_world_slice
    if (
      sqliteHasTable(conn, 'closure_world_patch') &&
      sqliteHasTable(conn, 'closure_world_slice') &&
      sqliteHasColumn(conn, 'closure_world_patch', 'project_id') &&
      sqliteHasColumn(conn, 'closure_world_slice', 'project_id')
    ) {
      const res = conn
        .prepare(
          `DELETE FROM closure_world_patch
           WHERE NOT EXISTS (
             SELECT 1 FROM closure_world_slice s
             WHERE s.project_id = closure_world_patch.project_id
               AND s.id = closure_world_patch.slice_id
           )`,
        )
        .run();
      record('closure_world_patch', res.changes);
    }

    // 5. closure_world_custom_row -> closure_world_custom_table
    if (
      sqliteHasTable(conn, 'closure_world_custom_row') &&
      sqliteHasTable(conn, 'closure_world_custom_table')
    ) {
      const res = conn
        .prepare(
          `DELETE FROM closure_world_custom_row
           WHERE NOT EXISTS (
             SELECT 1 FROM closure_world_custom_table t
             WHERE t.project_id = closure_world_custom_row.project_id
               AND t.table_id = closure_world_custom_row.table_id
           )`,
        )
        .run();
      record('closure_world_custom_row', res.changes);
    }

    // 6. closure_sdk_nwm_lease & closure_sdk_nwm_dependency -> closure_sdk_nwm_generation
    if (
      sqliteHasTable(conn, 'closure_sdk_nwm_lease') &&
      sqliteHasTable(conn, 'closure_sdk_nwm_generation')
    ) {
      const res = conn
        .prepare(
          'DELETE FROM closure_sdk_nwm_lease WHERE generation_id NOT IN (SELECT id FROM closure_sdk_nwm_generation)',
        )
        .run();
      record('closure_sdk_nwm_lease', res.changes);
    }
    if (
      sqliteHasTable(conn, 'closure_sdk_nwm_dependency') &&
      sqliteHasTable(conn, 'closure_sdk_nwm_generation')
    ) {
      const res = conn
        .prepare(
          'DELETE FROM closure_sdk_nwm_dependency WHERE generation_id NOT IN (SELECT id FROM closure_sdk_nwm_generation)',
        )
        .run();
      record('closure_sdk_nwm_dependency', res.changes);
    }

    if (opts?.finalizeLedger !== false) {
      conn
        .prepare(
          'INSERT OR IGNORE INTO closure_db_migrations (migration_id, details_json) VALUES (?, ?)',
        )
        .run(
          PRE_FK_ORPHAN_CLEANUP_MIGRATION_ID,
          JSON.stringify({ totalRemoved, removedByTable, ...(backupPath ? { backupPath } : {}) }),
        );
    }
  });

  cleanupTx();

  if (totalRemoved > 0) {
    try {
      getLogger().info(
        { totalRemoved, removedByTable, backupPath },
        'projects.db pre-FK orphan cleanup completed',
      );
    } catch {
      // Logger optional in isolated tests.
    }
  }

  return {
    alreadyApplied: false,
    ...(backupPath ? { backupPath } : {}),
    totalRemoved,
    removedByTable,
  };
}
