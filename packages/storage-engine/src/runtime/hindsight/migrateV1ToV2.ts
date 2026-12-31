import { copyFileSync, existsSync } from 'node:fs';
import type Database from 'better-sqlite3';

export interface HindsightV1ToV2MigrationResult {
  readonly migrated: boolean;
  readonly reason: 'migrated' | 'readonly' | 'no_tables' | 'already_v2';
  readonly backupPath: string | null;
  readonly rebuiltTables: readonly string[];
  readonly foreignKeyViolations: number;
}

const V2_MEMORY_UNITS_COLUMNS = `
  unit_id, fact_type, source, domain, scope, rating_scope, chapter_id,
  entity_refs_json, canonical_key, content, positive_replacement, status,
  proof_count, confidence, evidence_ids_json, superseded_by, locked,
  pattern_signature, avg_counterfactual_delta, created_at_ms, updated_at_ms
`;

const V2_DIRECTIVES_COLUMNS = `
  directive_id, unit_id, domain, scope, rating_scope, chapter_id,
  entity_refs_json, canonical_key, content, positive_replacement, source,
  priority, status, superseded_by, locked, created_at_ms, updated_at_ms
`;

const REBUILD_V2_TABLES_SQL = `
  DROP TRIGGER IF EXISTS trg_hs_units_ai;
  DROP TRIGGER IF EXISTS trg_hs_units_ad;
  DROP TRIGGER IF EXISTS trg_hs_units_au;

  CREATE TABLE hs_memory_units__v2_new (
    unit_id                  TEXT PRIMARY KEY,
    fact_type                TEXT NOT NULL CHECK (fact_type IN ('world', 'experience', 'observation')),
    source                   TEXT NOT NULL CHECK (source IN (
      'author_explicit', 'author_edit_diff', 'self_revision_lesson',
      'opening_arena_feedback', 'system_reflect'
    )),
    domain                   TEXT NOT NULL CHECK (length(trim(domain)) > 0),
    scope                    TEXT NOT NULL CHECK (scope IN ('chapter', 'project', 'global')),
    rating_scope             TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    chapter_id               TEXT,
    entity_refs_json         TEXT NOT NULL DEFAULT '[]',
    canonical_key            TEXT NOT NULL,
    content                  TEXT NOT NULL,
    positive_replacement     TEXT,
    status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'retracted')),
    proof_count              INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
    confidence               REAL NOT NULL DEFAULT 0.8 CHECK (confidence >= 0 AND confidence <= 1),
    evidence_ids_json        TEXT NOT NULL DEFAULT '[]',
    superseded_by            TEXT,
    locked                   INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    pattern_signature        TEXT,
    avg_counterfactual_delta REAL,
    created_at_ms            INTEGER NOT NULL,
    updated_at_ms            INTEGER NOT NULL
  );

  INSERT INTO hs_memory_units__v2_new (${V2_MEMORY_UNITS_COLUMNS})
  SELECT ${V2_MEMORY_UNITS_COLUMNS} FROM hs_memory_units;

  DROP TABLE hs_memory_units;
  ALTER TABLE hs_memory_units__v2_new RENAME TO hs_memory_units;

  CREATE INDEX IF NOT EXISTS idx_hs_units_status_domain
    ON hs_memory_units (status, domain, rating_scope, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_hs_units_canonical
    ON hs_memory_units (canonical_key, domain, status);
  CREATE INDEX IF NOT EXISTS idx_hs_units_pattern
    ON hs_memory_units (pattern_signature, status);
  CREATE INDEX IF NOT EXISTS idx_hs_units_chapter
    ON hs_memory_units (chapter_id, status, rating_scope);

  CREATE TABLE hs_directives__v2_new (
    directive_id         TEXT PRIMARY KEY,
    unit_id              TEXT REFERENCES hs_memory_units(unit_id) ON DELETE SET NULL,
    domain               TEXT NOT NULL CHECK (length(trim(domain)) > 0),
    scope                TEXT NOT NULL CHECK (scope IN ('chapter', 'project', 'global')),
    rating_scope         TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    chapter_id           TEXT,
    entity_refs_json     TEXT NOT NULL DEFAULT '[]',
    canonical_key        TEXT NOT NULL,
    content              TEXT NOT NULL,
    positive_replacement TEXT,
    source               TEXT NOT NULL CHECK (source IN (
      'author_explicit', 'author_edit_diff', 'self_revision_lesson',
      'opening_arena_feedback', 'system_reflect'
    )),
    priority             INTEGER NOT NULL DEFAULT 100,
    status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'retracted')),
    superseded_by        TEXT,
    locked               INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
    created_at_ms        INTEGER NOT NULL,
    updated_at_ms        INTEGER NOT NULL
  );

  INSERT INTO hs_directives__v2_new (${V2_DIRECTIVES_COLUMNS})
  SELECT ${V2_DIRECTIVES_COLUMNS} FROM hs_directives;

  DROP TABLE hs_directives;
  ALTER TABLE hs_directives__v2_new RENAME TO hs_directives;

  CREATE INDEX IF NOT EXISTS idx_hs_directives_active
    ON hs_directives (status, priority DESC, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_hs_directives_canonical
    ON hs_directives (canonical_key, domain, status);
  CREATE INDEX IF NOT EXISTS idx_hs_directives_unit
    ON hs_directives (unit_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS hs_memory_units_fts USING fts5(
    unit_id UNINDEXED,
    canonical_key,
    content,
    positive_replacement,
    entity_refs_json,
    content='hs_memory_units',
    content_rowid='rowid',
    tokenize='trigram'
  );

  CREATE TRIGGER IF NOT EXISTS trg_hs_units_ai AFTER INSERT ON hs_memory_units BEGIN
    INSERT INTO hs_memory_units_fts(rowid, unit_id, canonical_key, content, positive_replacement, entity_refs_json)
    VALUES (new.rowid, new.unit_id, new.canonical_key, new.content, COALESCE(new.positive_replacement, ''), new.entity_refs_json);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_hs_units_ad AFTER DELETE ON hs_memory_units BEGIN
    INSERT INTO hs_memory_units_fts(hs_memory_units_fts, rowid, unit_id, canonical_key, content, positive_replacement, entity_refs_json)
    VALUES ('delete', old.rowid, old.unit_id, old.canonical_key, old.content, COALESCE(old.positive_replacement, ''), old.entity_refs_json);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_hs_units_au AFTER UPDATE ON hs_memory_units BEGIN
    INSERT INTO hs_memory_units_fts(hs_memory_units_fts, rowid, unit_id, canonical_key, content, positive_replacement, entity_refs_json)
    VALUES ('delete', old.rowid, old.unit_id, old.canonical_key, old.content, COALESCE(old.positive_replacement, ''), old.entity_refs_json);
    INSERT INTO hs_memory_units_fts(rowid, unit_id, canonical_key, content, positive_replacement, entity_refs_json)
    VALUES (new.rowid, new.unit_id, new.canonical_key, new.content, COALESCE(new.positive_replacement, ''), new.entity_refs_json);
  END;

  INSERT INTO hs_memory_units_fts(hs_memory_units_fts) VALUES('rebuild');
`;

function needsV1ToV2Migration(db: Database.Database): boolean {
  const metaTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hs_meta' LIMIT 1")
    .get();
  if (metaTable) {
    const meta = db
      .prepare('SELECT schema_version FROM hs_meta WHERE singleton = 1 LIMIT 1')
      .get() as { schema_version?: number } | undefined;
    if (meta && Number(meta.schema_version) < 2) {
      return true;
    }
  }
  const legacyEnumTable = db
    .prepare(
      `SELECT 1 FROM sqlite_master
       WHERE type = 'table'
         AND name IN ('hs_memory_units', 'hs_directives')
         AND sql LIKE '%prose_style%'
       LIMIT 1`,
    )
    .get();
  return Boolean(legacyEnumTable);
}

function createIdempotentV1Backup(db: Database.Database): string | null {
  const dbPath = typeof db.name === 'string' ? db.name.trim() : '';
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) {
    return null;
  }
  const ckpt = db.pragma('wal_checkpoint(TRUNCATE)') as
    | Array<{ busy?: number; log?: number; checkpointed?: number }>
    | undefined;
  const busy = Array.isArray(ckpt) ? Number(ckpt[0]?.busy ?? 0) : 0;
  if (busy !== 0) {
    throw new Error(`hindsight/v1-to-v2-wal-checkpoint-busy:${busy}`);
  }
  const backupPath = `${dbPath}.v1.bak`;
  if (!existsSync(backupPath)) {
    copyFileSync(dbPath, backupPath);
  }
  return backupPath;
}

/**
 * 5-gate hardened SQLite migration from Hindsight schema v1 to v2:
 * 1. Non-readonly exclusive execution.
 * 2. WAL checkpoint(TRUNCATE) + idempotent `.v1.bak` backup for file-backed DBs.
 * 3. Dual legacy check (`schema_version < 2 OR sqlite_master.sql LIKE '%prose_style%'`).
 * 4. Foreign keys OFF outside transaction -> BEGIN IMMEDIATE -> rebuild `hs_memory_units`
 *    & `hs_directives` with `CHECK (length(trim(domain)) > 0)`, preserving vectors/links/directives,
 *    rebuild indexes + FTS5 triggers + FTS5 index -> COMMIT -> PRAGMA foreign_keys = ON
 *    + PRAGMA foreign_key_check (0 violations) -> update `hs_meta.schema_version = 2`.
 */
export function migrateHindsightSchemaV1ToV2(
  db: Database.Database,
): HindsightV1ToV2MigrationResult {
  if (db.readonly) {
    return {
      migrated: false,
      reason: 'readonly',
      backupPath: null,
      rebuiltTables: [],
      foreignKeyViolations: 0,
    };
  }

  const hasUnits = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hs_memory_units' LIMIT 1",
    )
    .get();
  const hasDirectives = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hs_directives' LIMIT 1")
    .get();
  if (!hasUnits || !hasDirectives) {
    return {
      migrated: false,
      reason: 'no_tables',
      backupPath: null,
      rebuiltTables: [],
      foreignKeyViolations: 0,
    };
  }

  if (!needsV1ToV2Migration(db)) {
    return {
      migrated: false,
      reason: 'already_v2',
      backupPath: null,
      rebuiltTables: [],
      foreignKeyViolations: 0,
    };
  }

  const backupPath = createIdempotentV1Backup(db);
  const prevFk = Number(db.pragma('foreign_keys', { simple: true }));
  db.pragma('foreign_keys = OFF');

  let committed = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(REBUILD_V2_TABLES_SQL);
      const fkViolations = db.pragma('foreign_key_check') as unknown[];
      if (fkViolations.length > 0) {
        throw new Error(
          `hindsight/v1-to-v2-fk-check-failed:${fkViolations.length}:${JSON.stringify(fkViolations.slice(0, 3))}`,
        );
      }
      const metaTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hs_meta' LIMIT 1")
        .get();
      if (metaTable) {
        db.prepare(
          `UPDATE hs_meta
           SET schema_version = 2, updated_at_ms = ?
           WHERE singleton = 1 AND schema_version < 2`,
        ).run(Date.now());
      }
      db.exec('COMMIT');
      committed = true;
    } catch (error) {
      if (db.inTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Preserve original migration failure.
        }
      }
      throw error;
    }
  } finally {
    db.pragma(prevFk === 0 && !committed ? 'foreign_keys = OFF' : 'foreign_keys = ON');
  }

  return {
    migrated: true,
    reason: 'migrated',
    backupPath,
    rebuiltTables: ['hs_memory_units', 'hs_directives'],
    foreignKeyViolations: 0,
  };
}
