import type Database from 'better-sqlite3';
import { getLogger } from '@closure/shell-core/logger';
import { isSqliteVecAvailable } from './sqliteVecLoader';

export const GLOBAL_MATERIAL_CHUNK_TABLE = 'closure_global_material_chunk';
export const GLOBAL_MATERIAL_CHUNK_FTS_TABLE = 'closure_global_material_chunk_fts';

export interface GlobalMaterialChunkMigrationResult {
  migratedRows: number;
  retiredPayloads: number;
  cleanedVecRows: number;
}

interface LegacyCraftMaterialChunkRow {
  craft_id: string;
  name: string;
  body_text: string;
  rating_scope: string | null;
  content_hash: string | null;
  source_proof_json: string | null;
  model: string | null;
  dim: number | null;
  updated_at: string | null;
}

const GLOBAL_MATERIAL_CHUNK_DDL = `
  CREATE TABLE IF NOT EXISTS closure_global_material_chunk (
    chunk_id      TEXT PRIMARY KEY,
    material_id   TEXT NOT NULL,
    chapter_index INTEGER NOT NULL,
    chunk_no      INTEGER NOT NULL,
    name          TEXT NOT NULL,
    body_text     TEXT NOT NULL,
    rating_scope      TEXT NOT NULL DEFAULT 'general',
    content_hash      TEXT,
    source_proof_json TEXT,
    model             TEXT,
    dim           INTEGER,
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_closure_global_mat_chunk_mat
    ON closure_global_material_chunk (material_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS closure_global_material_chunk_fts USING fts5(
    chunk_id UNINDEXED,
    material_id UNINDEXED,
    name,
    body_text,
    content='closure_global_material_chunk',
    content_rowid='rowid',
    tokenize='trigram'
  );

  CREATE TRIGGER IF NOT EXISTS closure_global_material_chunk_ai
    AFTER INSERT ON closure_global_material_chunk BEGIN
    INSERT INTO closure_global_material_chunk_fts(rowid, chunk_id, material_id, name, body_text)
    VALUES (new.rowid, new.chunk_id, new.material_id, new.name, new.body_text);
  END;

  CREATE TRIGGER IF NOT EXISTS closure_global_material_chunk_ad
    AFTER DELETE ON closure_global_material_chunk BEGIN
    INSERT INTO closure_global_material_chunk_fts(
      closure_global_material_chunk_fts, rowid, chunk_id, material_id, name, body_text
    )
    VALUES ('delete', old.rowid, old.chunk_id, old.material_id, old.name, old.body_text);
  END;

  CREATE TRIGGER IF NOT EXISTS closure_global_material_chunk_au
    AFTER UPDATE ON closure_global_material_chunk BEGIN
    INSERT INTO closure_global_material_chunk_fts(
      closure_global_material_chunk_fts, rowid, chunk_id, material_id, name, body_text
    )
    VALUES ('delete', old.rowid, old.chunk_id, old.material_id, old.name, old.body_text);
    INSERT INTO closure_global_material_chunk_fts(rowid, chunk_id, material_id, name, body_text)
    VALUES (new.rowid, new.chunk_id, new.material_id, new.name, new.body_text);
  END;
`;

function parseLegacyMaterialChunkId(craftId: string): {
  materialId: string;
  chapterIndex: number;
  chunkNo: number;
} {
  const match = /^mat:(mat-[0-9a-f]+)\.ch(\d+)#c(\d+)$/i.exec(craftId);
  if (match !== null) {
    return {
      materialId: match[1]!,
      chapterIndex: Number.parseInt(match[2]!, 10),
      chunkNo: Number.parseInt(match[3]!, 10),
    };
  }
  const fallbackMat = /^mat:(mat-[0-9a-f]+)/i.exec(craftId);
  return {
    materialId: fallbackMat ? fallbackMat[1]! : craftId,
    chapterIndex: 0,
    chunkNo: 0,
  };
}

function tableExists(db: Database.Database, tableName: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName) !== undefined
  );
}

/**
 * Create the dedicated global material chunk table + external-content trigram FTS5 index,
 * then idempotently migrate any legacy `material_chunk` rows out of `closure_craft_entry`
 * in a single transaction and retire their old craft-lane vector payloads.
 */
export function ensureGlobalMaterialChunkSchemaAndMigrate(
  db: Database.Database,
): GlobalMaterialChunkMigrationResult {
  db.exec(GLOBAL_MATERIAL_CHUNK_DDL);

  const chunkCols = new Set(
    (
      db.prepare('PRAGMA table_info(closure_global_material_chunk)').all() as Array<{
        name: string;
      }>
    ).map((col) => col.name),
  );
  if (!chunkCols.has('source_proof_json')) {
    db.exec('ALTER TABLE closure_global_material_chunk ADD COLUMN source_proof_json TEXT');
  }

  const result: GlobalMaterialChunkMigrationResult = {
    migratedRows: 0,
    retiredPayloads: 0,
    cleanedVecRows: 0,
  };

  if (!tableExists(db, 'closure_craft_entry')) {
    return result;
  }

  const craftCols = new Set(
    (db.prepare('PRAGMA table_info(closure_craft_entry)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );
  const legacyRows = craftCols.has('source_kind')
    ? (db
        .prepare(
          `SELECT craft_id, name, body_text,
                  ${craftCols.has('rating_scope') ? 'rating_scope' : 'NULL AS rating_scope'},
                  ${craftCols.has('content_hash') ? 'content_hash' : 'NULL AS content_hash'},
                  ${craftCols.has('source_proof_json') ? 'source_proof_json' : 'NULL AS source_proof_json'},
                  ${craftCols.has('model') ? 'model' : 'NULL AS model'},
                  ${craftCols.has('dim') ? 'dim' : 'NULL AS dim'},
                  ${craftCols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at'}
           FROM closure_craft_entry
           WHERE source_kind = 'material_chunk'`,
        )
        .all() as LegacyCraftMaterialChunkRow[])
    : [];

  const hasVectorPayloadTable = tableExists(db, 'closure_vector_payload');
  const hasLegacyCraftVecTable = isSqliteVecAvailable() && tableExists(db, 'closure_craft_vec');

  if (legacyRows.length === 0) {
    if (hasVectorPayloadTable) {
      const retired = db
        .prepare(
          `UPDATE closure_vector_payload
           SET retired = 1
           WHERE retired = 0 AND owner_kind = 'craft' AND entry_id LIKE 'mat:%'
             AND NOT EXISTS (
               SELECT 1 FROM closure_global_material_chunk g
               WHERE g.chunk_id = closure_vector_payload.entry_id
                 AND g.source_proof_json IS NOT NULL
             )`,
        )
        .run();
      result.retiredPayloads = retired.changes;
    }
    if (hasLegacyCraftVecTable) {
      const deletedVec = db
        .prepare(
          "DELETE FROM closure_craft_vec WHERE source_kind = 'material_chunk' OR craft_id LIKE 'mat:%'",
        )
        .run();
      result.cleanedVecRows = deletedVec.changes;
    }
    return result;
  }

  const runMigrationTx = db.transaction((): GlobalMaterialChunkMigrationResult => {
    const txResult: GlobalMaterialChunkMigrationResult = {
      migratedRows: 0,
      retiredPayloads: 0,
      cleanedVecRows: 0,
    };
    const insertChunk = db.prepare(
      `INSERT OR IGNORE INTO closure_global_material_chunk
         (chunk_id, material_id, chapter_index, chunk_no, name, body_text,
          rating_scope, content_hash, source_proof_json, model, dim, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
    );

    for (const row of legacyRows) {
      const parsed = parseLegacyMaterialChunkId(row.craft_id);
      const ratingScope = row.rating_scope === 'adult_only' ? 'adult_only' : 'general';
      const info = insertChunk.run(
        row.craft_id,
        parsed.materialId,
        parsed.chapterIndex,
        parsed.chunkNo,
        row.name,
        row.body_text,
        ratingScope,
        row.content_hash,
        row.source_proof_json,
        row.model,
        row.dim,
        row.updated_at,
      );
      txResult.migratedRows += info.changes;
    }

    if (hasVectorPayloadTable) {
      const legacyCraftIds = JSON.stringify(legacyRows.map((row) => row.craft_id));
      const retired = db
        .prepare(
          `UPDATE closure_vector_payload
           SET retired = 1
           WHERE retired = 0 AND owner_kind = 'craft'
             AND entry_id IN (SELECT value FROM json_each(?))`,
        )
        .run(legacyCraftIds);
      txResult.retiredPayloads = retired.changes;
    }

    db.prepare("DELETE FROM closure_craft_entry WHERE source_kind = 'material_chunk'").run();

    if (hasLegacyCraftVecTable) {
      const deletedVec = db
        .prepare(
          "DELETE FROM closure_craft_vec WHERE source_kind = 'material_chunk' OR craft_id LIKE 'mat:%'",
        )
        .run();
      txResult.cleanedVecRows = deletedVec.changes;
    }

    return txResult;
  });

  // Match db/index.ts rating_scope migration: if closure_craft_fts drifted from
  // closure_craft_entry, AFTER DELETE fires malformed — rebuild FTS5 and retry once.
  let txResult: GlobalMaterialChunkMigrationResult;
  try {
    txResult = runMigrationTx();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!tableExists(db, 'closure_craft_fts') || !/malformed/i.test(message)) {
      throw err;
    }
    try {
      getLogger().warn(
        { err: message },
        'global material chunk migration hit closure_craft_fts drift - rebuilding closure_craft_fts and retrying',
      );
    } catch {
      // Logger may be uninitialized in isolated unit tests.
    }
    db.exec(`INSERT INTO closure_craft_fts(closure_craft_fts) VALUES('rebuild')`);
    txResult = runMigrationTx();
  }
  result.migratedRows = txResult.migratedRows;
  result.retiredPayloads = txResult.retiredPayloads;
  result.cleanedVecRows = txResult.cleanedVecRows;

  try {
    getLogger().info(
      result,
      'migrated legacy global material chunks out of closure_craft_entry into closure_global_material_chunk',
    );
  } catch {
    // Logger may be uninitialized in isolated unit tests.
  }

  return result;
}

const DECON_ENTITY_OVERRIDE_DDL = `
  CREATE TABLE IF NOT EXISTS closure_decon_entity_override (
    override_id         TEXT PRIMARY KEY,
    material_ref        TEXT NOT NULL,
    source_canonical    TEXT NOT NULL,
    op                  TEXT NOT NULL CHECK (op IN ('rename','alias_patch','merge_into','ignore')),
    target_name         TEXT,
    target_type         TEXT CHECK (target_type IS NULL OR target_type IN ('person','place','item','organization','concept')),
    add_aliases_json    TEXT NOT NULL DEFAULT '[]',
    remove_aliases_json TEXT NOT NULL DEFAULT '[]',
    note                TEXT,
    updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (material_ref, source_canonical)
  );
  CREATE INDEX IF NOT EXISTS idx_closure_decon_entity_override_mat
    ON closure_decon_entity_override (material_ref);
`;

export function ensureDeconEntityOverrideSchema(db: Database.Database): void {
  db.exec(DECON_ENTITY_OVERRIDE_DDL);
}
