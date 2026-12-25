import type Database from 'better-sqlite3';

interface TableColumnInfo {
  name: string;
}

function getColumnNames(db: Database.Database, table: string): Set<string> {
  const cols = db.pragma(`table_info(${table})`) as TableColumnInfo[];
  return new Set(cols.map((c) => c.name));
}

function migrateDeconJobColumns(db: Database.Database): void {
  const cols = getColumnNames(db, 'closure_decon_job');
  if (cols.size === 0) return;
  if (!cols.has('scope_json')) {
    db.exec('ALTER TABLE closure_decon_job ADD COLUMN scope_json TEXT');
  }
  if (!cols.has('concurrency')) {
    db.exec('ALTER TABLE closure_decon_job ADD COLUMN concurrency INTEGER');
  }
  if (!cols.has('model_overrides_json')) {
    db.exec('ALTER TABLE closure_decon_job ADD COLUMN model_overrides_json TEXT');
  }
}

function migrateDeconFactsColumns(db: Database.Database): void {
  const cols = getColumnNames(db, 'closure_decon_facts');
  if (cols.size === 0) return;
  if (!cols.has('chapter_content_hash')) {
    db.exec('ALTER TABLE closure_decon_facts ADD COLUMN chapter_content_hash TEXT');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_closure_decon_facts_mat_chhash ON closure_decon_facts (material_ref, chapter_content_hash)',
  );
}

function migrateDeconPassStateTable(db: Database.Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='closure_decon_pass_state'")
    .get() as { sql?: string } | undefined;
  const ddl = row?.sql ?? '';
  if (!ddl) return;
  const cols = getColumnNames(db, 'closure_decon_pass_state');
  const needsRebuild =
    !ddl.includes("'skipped_error'") || !cols.has('error_kind') || !cols.has('error_note');
  if (!needsRebuild) return;

  const errorKindExpr = cols.has('error_kind') ? 'error_kind' : 'NULL';
  const errorNoteExpr = cols.has('error_note') ? 'error_note' : 'NULL';

  db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS closure_decon_pass_state_v2');
    db.exec(`
      CREATE TABLE closure_decon_pass_state_v2 (
        job_id      TEXT NOT NULL,
        pass        TEXT NOT NULL,
        unit        TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','capped','skipped_error')),
        output_ref  TEXT,
        output_hash TEXT,
        error_kind  TEXT,
        error_note  TEXT,
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (job_id, pass, unit)
      )
    `);
    db.exec(`
      INSERT INTO closure_decon_pass_state_v2
        (job_id, pass, unit, status, output_ref, output_hash, error_kind, error_note, updated_at)
      SELECT
        job_id, pass, unit, status, output_ref, output_hash, ${errorKindExpr}, ${errorNoteExpr}, updated_at
      FROM closure_decon_pass_state
    `);
    db.exec('DROP TABLE closure_decon_pass_state');
    db.exec('ALTER TABLE closure_decon_pass_state_v2 RENAME TO closure_decon_pass_state');
  }).immediate();
}

/**
 * Idempotent schema upgrades for deconstruction tables:
 * - scope_json / concurrency / model_overrides_json on closure_decon_job
 * - chapter_content_hash + index on closure_decon_facts
 * - skipped_error status CHECK + error_kind / error_note on closure_decon_pass_state
 */
export function ensureDeconSchemaMigrations(db: Database.Database): void {
  migrateDeconJobColumns(db);
  migrateDeconFactsColumns(db);
  migrateDeconPassStateTable(db);
}
