import type Database from 'better-sqlite3';

/** Address projection DDL; entry content_hash and card originals remain the publication authority. */
export function initVectorProjection(db: Database.Database): void {
  for (const table of ['closure_entry', 'closure_craft_entry']) {
    if (
      !(db.pragma(`table_info(${table})`) as Array<{ name: string }>).some(
        (column) => column.name === 'source_proof_json',
      )
    ) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN source_proof_json TEXT`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS closure_vector_payload (
    payload_key TEXT PRIMARY KEY, lane TEXT NOT NULL, owner_kind TEXT NOT NULL,
    entry_id TEXT NOT NULL, vector_id TEXT NOT NULL, binding_json TEXT NOT NULL,
    payload_json TEXT NOT NULL, source_json TEXT NOT NULL, policy TEXT NOT NULL,
    owner_hash TEXT, retired INTEGER NOT NULL DEFAULT 0, effect_error TEXT, rollback_json TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_vector_payload_owner ON closure_vector_payload(lane, entry_id, retired);
  CREATE TRIGGER IF NOT EXISTS vector_entry_deleted AFTER DELETE ON closure_entry BEGIN
    UPDATE closure_vector_payload SET retired=1 WHERE lane='entry' AND entry_id=old.entry_id;
  END;
  CREATE TRIGGER IF NOT EXISTS vector_craft_deleted AFTER DELETE ON closure_craft_entry BEGIN
    UPDATE closure_vector_payload SET retired=1 WHERE owner_kind='craft' AND entry_id=old.craft_id;
  END;
  CREATE TRIGGER IF NOT EXISTS vector_claim_deleted AFTER DELETE ON closure_craft_card BEGIN
    UPDATE closure_vector_payload SET retired=1 WHERE owner_kind='claim' AND entry_id='card:' || old.card_id;
  END;
  CREATE TRIGGER IF NOT EXISTS vector_claim_changed AFTER UPDATE OF claim_json ON closure_craft_card
    WHEN json_extract(old.claim_json,'$.condensed') IS NOT json_extract(new.claim_json,'$.condensed') BEGIN
    UPDATE closure_vector_payload SET retired=1 WHERE owner_kind='claim' AND entry_id='card:' || old.card_id;
  END;`);
  if (
    !(db.pragma('table_info(closure_vector_payload)') as Array<{ name: string }>).some(
      (column) => column.name === 'rollback_json',
    )
  ) {
    db.exec('ALTER TABLE closure_vector_payload ADD COLUMN rollback_json TEXT');
  }
}
