import type Database from 'better-sqlite3';

export const HINDSIGHT_SCHEMA_VERSION = 1;
export const HINDSIGHT_PROJECT_DB_FILENAME = 'hindsight.sqlite';
export const HINDSIGHT_GLOBAL_DB_FILENAME = 'author-hindsight.sqlite';

export type HindsightBankKind = 'project' | 'global';

export const HINDSIGHT_TABLE_NAMES = Object.freeze([
  'hs_meta',
  'hs_memory_units',
  'hs_memory_units_fts',
  'hs_memory_vectors',
  'hs_memory_links',
  'hs_directives',
  'hs_mental_models',
  'hs_retracted_fingerprints',
] as const);

const HINDSIGHT_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS hs_meta (
    singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    bank_kind      TEXT NOT NULL CHECK (bank_kind IN ('project', 'global')),
    updated_at_ms  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hs_memory_units (
    unit_id                  TEXT PRIMARY KEY,
    fact_type                TEXT NOT NULL CHECK (fact_type IN ('world', 'experience', 'observation')),
    source                   TEXT NOT NULL CHECK (source IN (
      'author_explicit', 'author_edit_diff', 'self_revision_lesson',
      'opening_arena_feedback', 'system_reflect'
    )),
    domain                   TEXT NOT NULL CHECK (domain IN (
      'prose_style', 'narrative_craft', 'character_voice',
      'world_canon', 'opening_hook', 'global_habit'
    )),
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

  CREATE INDEX IF NOT EXISTS idx_hs_units_status_domain
    ON hs_memory_units (status, domain, rating_scope, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_hs_units_canonical
    ON hs_memory_units (canonical_key, domain, status);
  CREATE INDEX IF NOT EXISTS idx_hs_units_pattern
    ON hs_memory_units (pattern_signature, status);
  CREATE INDEX IF NOT EXISTS idx_hs_units_chapter
    ON hs_memory_units (chapter_id, status, rating_scope);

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

  CREATE TABLE IF NOT EXISTS hs_memory_vectors (
    unit_id        TEXT PRIMARY KEY REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    embedding_blob BLOB NOT NULL,
    embedding_dim  INTEGER NOT NULL CHECK (embedding_dim > 0),
    model_sig      TEXT NOT NULL DEFAULT '',
    updated_at_ms  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS hs_memory_links (
    link_id       TEXT PRIMARY KEY,
    from_unit_id  TEXT NOT NULL REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    to_unit_id    TEXT NOT NULL REFERENCES hs_memory_units(unit_id) ON DELETE CASCADE,
    link_type     TEXT NOT NULL CHECK (link_type IN ('entity', 'temporal', 'semantic', 'causal', 'supersedes')),
    weight        REAL NOT NULL DEFAULT 1.0,
    entity_ref    TEXT,
    metadata_json TEXT,
    created_at_ms INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_hs_links_from
    ON hs_memory_links (from_unit_id, link_type);
  CREATE INDEX IF NOT EXISTS idx_hs_links_to
    ON hs_memory_links (to_unit_id, link_type);
  CREATE INDEX IF NOT EXISTS idx_hs_links_entity
    ON hs_memory_links (entity_ref, link_type);

  CREATE TABLE IF NOT EXISTS hs_directives (
    directive_id         TEXT PRIMARY KEY,
    unit_id              TEXT REFERENCES hs_memory_units(unit_id) ON DELETE SET NULL,
    domain               TEXT NOT NULL CHECK (domain IN (
      'prose_style', 'narrative_craft', 'character_voice',
      'world_canon', 'opening_hook', 'global_habit'
    )),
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

  CREATE INDEX IF NOT EXISTS idx_hs_directives_active
    ON hs_directives (status, priority DESC, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_hs_directives_canonical
    ON hs_directives (canonical_key, domain, status);
  CREATE INDEX IF NOT EXISTS idx_hs_directives_unit
    ON hs_directives (unit_id);

  CREATE TABLE IF NOT EXISTS hs_mental_models (
    model_key             TEXT NOT NULL CHECK (model_key IN (
      'prose_charter', 'narrative_craft_charter',
      'character_voice_charter', 'craft_evolution_ledger'
    )),
    rating_scope          TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    markdown              TEXT NOT NULL DEFAULT '',
    based_on_unit_ids_json TEXT NOT NULL DEFAULT '[]',
    token_estimate        INTEGER NOT NULL DEFAULT 0,
    dirty                 INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)),
    version               INTEGER NOT NULL DEFAULT 0,
    updated_at_ms         INTEGER NOT NULL,
    PRIMARY KEY (model_key, rating_scope)
  );

  CREATE TABLE IF NOT EXISTS hs_retracted_fingerprints (
    fingerprint    TEXT PRIMARY KEY,
    source_unit_id TEXT,
    reason         TEXT,
    created_at_ms  INTEGER NOT NULL
  );
`;

/**
 * Idempotently initializes the Hindsight Memory SQLite schema v1.
 * Safe to invoke on newly created or already-initialized project/global databases.
 */
export function initHindsightSchema(db: Database.Database, bankKind: HindsightBankKind): void {
  db.exec(HINDSIGHT_SCHEMA_DDL);
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO hs_meta (singleton, schema_version, bank_kind, updated_at_ms)
     VALUES (1, ?, ?, ?)`,
  ).run(HINDSIGHT_SCHEMA_VERSION, bankKind, now);
  db.prepare(
    `UPDATE hs_meta
     SET schema_version = ?, updated_at_ms = ?
     WHERE singleton = 1 AND schema_version < ?`,
  ).run(HINDSIGHT_SCHEMA_VERSION, now, HINDSIGHT_SCHEMA_VERSION);
}
