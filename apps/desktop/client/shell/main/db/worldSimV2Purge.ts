import { getDb } from './index';

/**
 * Wave 9A 世界模拟 V2 的 7 张独立 SQLite 表（子表优先删除序）。
 * 抽离为无 IPC / Electron 依赖的纯 DB 叶模块，供 `projectRepository` 与 `worldSimV2Repository` 共用单源。
 */
export const WORLD_SIM_V2_TABLES = [
  'closure_world_sim_audit_log',
  'closure_world_sim_atlas_overlay',
  'closure_world_sim_edge',
  'closure_world_sim_ripple',
  'closure_world_sim_patch',
  'closure_world_sim_clock',
  'closure_world_sim_tick',
] as const;

export function deleteWorldSimV2ByProjectId(projectId: string): {
  totalDeletedRows: number;
  deletedByTable: Record<string, number>;
} {
  const pid = typeof projectId === 'string' ? projectId.trim() : '';
  if (!pid) {
    throw new Error('worldSimV2: projectId 不能为空');
  }
  const db = getDb();

  return db.transaction(() => {
    const deletedByTable: Record<string, number> = {};
    let totalDeletedRows = 0;
    const tableExistsStmt = db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
    );
    for (const table of WORLD_SIM_V2_TABLES) {
      if (!tableExistsStmt.get(table)) {
        deletedByTable[table] = 0;
        continue;
      }
      const res = db.prepare(`DELETE FROM "${table}" WHERE project_id = ?`).run(pid);
      deletedByTable[table] = res.changes;
      totalDeletedRows += res.changes;
    }
    return { totalDeletedRows, deletedByTable };
  })();
}
