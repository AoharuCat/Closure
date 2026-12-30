import type Database from 'better-sqlite3';

export const SDK_NWM_GENERATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_scope (
  project_id TEXT NOT NULL, work_id TEXT NOT NULL, branch_id TEXT NOT NULL, scope_key TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch >= 0), active_id TEXT, desired_id TEXT,
  PRIMARY KEY(project_id, work_id, branch_id, scope_key)
);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_generation (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, work_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  scope_key TEXT NOT NULL, view_key TEXT NOT NULL, operation_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch > 0), revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
  state TEXT NOT NULL CHECK(state IN ('pending','active','failed','superseded','cleanup')),
  effect TEXT NOT NULL CHECK(effect IN ('none','building','unknown','built','dropping','dropped')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), graph_name TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(project_id, work_id, operation_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS closure_sdk_nwm_one_active
  ON closure_sdk_nwm_generation(project_id,work_id,branch_id,scope_key) WHERE state='active';
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_generation_scope
  ON closure_sdk_nwm_generation(project_id,work_id,branch_id,scope_key,state);
CREATE INDEX IF NOT EXISTS idx_sdk_nwm_gen_project_state
  ON closure_sdk_nwm_generation(project_id,state,updated_at DESC);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_dependency (
  generation_id TEXT NOT NULL REFERENCES closure_sdk_nwm_generation(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL, source_identity TEXT NOT NULL, source_json TEXT NOT NULL CHECK(json_valid(source_json)),
  PRIMARY KEY(generation_id, ordinal)
);
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_dependency_source ON closure_sdk_nwm_dependency(source_identity);
CREATE TABLE IF NOT EXISTS closure_sdk_nwm_lease (
  lease_id TEXT PRIMARY KEY, generation_id TEXT NOT NULL REFERENCES closure_sdk_nwm_generation(id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL, acquired_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS closure_sdk_nwm_lease_generation ON closure_sdk_nwm_lease(generation_id);
`;

export function initSdkNwmGenerationSchema(db: Database.Database): void {
  db.exec(SDK_NWM_GENERATION_SCHEMA);
}

export function invalidateSdkNwmProject(
  db: Database.Database,
  projectId: string,
  now: number,
): string[] {
  return db
    .transaction(() => {
      const rows = db
        .prepare(
          "SELECT id, project_id, work_id, branch_id, scope_key FROM closure_sdk_nwm_generation WHERE project_id=? AND state IN ('pending','active')",
        )
        .all(projectId) as Array<{
        id: string;
        project_id: string;
        work_id: string;
        branch_id: string;
        scope_key: string;
      }>;
      for (const row of rows) {
        db.prepare(
          "UPDATE closure_sdk_nwm_generation SET state='superseded',revision=revision+1,updated_at=? WHERE id=? AND state IN ('pending','active','failed')",
        ).run(now, row.id);
        db.prepare(
          `UPDATE closure_sdk_nwm_scope SET epoch=epoch+1,
          active_id=CASE WHEN active_id=? THEN NULL ELSE active_id END,
          desired_id=CASE WHEN desired_id=? THEN NULL ELSE desired_id END
          WHERE project_id=? AND work_id=? AND branch_id=? AND scope_key=? AND (active_id=? OR desired_id=?)`,
        ).run(
          row.id,
          row.id,
          row.project_id,
          row.work_id,
          row.branch_id,
          row.scope_key,
          row.id,
          row.id,
        );
      }
      return rows.map((row) => row.id);
    })
    .immediate();
}
