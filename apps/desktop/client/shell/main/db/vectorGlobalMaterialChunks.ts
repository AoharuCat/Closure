import type Database from 'better-sqlite3';

export interface CraftOwnerRowMeta {
  source_kind: string;
  source_proof_json: string | null;
  content_hash: string | null;
}

export function hasGlobalMaterialChunkTable(db: Database.Database): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'closure_global_material_chunk' LIMIT 1",
      )
      .get() !== undefined
  );
}

export function updateCraftOrGlobalChunkSourceProof(
  db: Database.Database,
  entryId: string,
  sourceJson: string,
): void {
  const res = db
    .prepare('UPDATE closure_craft_entry SET source_proof_json=? WHERE craft_id=?')
    .run(sourceJson, entryId);
  if (res.changes === 0 && entryId.startsWith('mat:') && hasGlobalMaterialChunkTable(db)) {
    db.prepare('UPDATE closure_global_material_chunk SET source_proof_json=? WHERE chunk_id=?').run(
      sourceJson,
      entryId,
    );
  }
}

export function readCraftOrGlobalChunkContentHash(
  db: Database.Database,
  entryId: string,
): { content_hash: string | null } | undefined {
  const row = db
    .prepare('SELECT content_hash FROM closure_craft_entry WHERE craft_id=?')
    .get(entryId) as { content_hash: string | null } | undefined;
  if (row !== undefined || !entryId.startsWith('mat:') || !hasGlobalMaterialChunkTable(db))
    return row;
  return db
    .prepare('SELECT content_hash FROM closure_global_material_chunk WHERE chunk_id=?')
    .get(entryId) as { content_hash: string | null } | undefined;
}

export function readCraftOrGlobalChunkOwnerMeta(
  db: Database.Database,
  entryId: string,
): CraftOwnerRowMeta | undefined {
  const row = db
    .prepare(
      'SELECT source_kind,source_proof_json,content_hash FROM closure_craft_entry WHERE craft_id=?',
    )
    .get(entryId) as CraftOwnerRowMeta | undefined;
  if (row !== undefined || !entryId.startsWith('mat:') || !hasGlobalMaterialChunkTable(db))
    return row;
  return db
    .prepare(
      "SELECT 'material_chunk' AS source_kind,source_proof_json,content_hash FROM closure_global_material_chunk WHERE chunk_id=?",
    )
    .get(entryId) as CraftOwnerRowMeta | undefined;
}

export function fetchMissingGlobalChunkQualifyRows(
  db: Database.Database,
  slice: readonly string[],
  found: ReadonlyMap<string, unknown>,
): Array<{ id: string; source_kind: string; source_proof_json: string }> {
  const matIds = slice.filter((id) => id.startsWith('mat:') && !found.has(id));
  if (matIds.length === 0 || !hasGlobalMaterialChunkTable(db)) return [];
  return db
    .prepare(
      `SELECT chunk_id AS id, 'material_chunk' AS source_kind, source_proof_json
       FROM closure_global_material_chunk
       WHERE chunk_id IN (SELECT value FROM json_each(?)) AND source_proof_json IS NOT NULL`,
    )
    .all(JSON.stringify(matIds)) as Array<{
    id: string;
    source_kind: string;
    source_proof_json: string;
  }>;
}

export function seedMissingGlobalChunkOwnerRows(
  db: Database.Database,
  slice: readonly string[],
  ownerRows: Map<string, CraftOwnerRowMeta | null>,
): void {
  const matIds = slice.filter(
    (id) => id.startsWith('mat:') && ownerRows.get(`craft\0${id}`) === null,
  );
  if (matIds.length === 0 || !hasGlobalMaterialChunkTable(db)) return;
  const rows = db
    .prepare(
      `SELECT chunk_id AS id, 'material_chunk' AS source_kind, source_proof_json, content_hash
       FROM closure_global_material_chunk
       WHERE chunk_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(matIds)) as Array<{ id: string } & CraftOwnerRowMeta>;
  for (const r of rows) {
    ownerRows.set(`craft\0${r.id}`, {
      source_kind: r.source_kind,
      source_proof_json: r.source_proof_json,
      content_hash: r.content_hash,
    });
  }
}

export function readCraftOrGlobalChunkSourceProof(
  db: Database.Database,
  entryId: string,
): string | null | undefined {
  const row = db
    .prepare('SELECT source_proof_json FROM closure_craft_entry WHERE craft_id=?')
    .get(entryId) as { source_proof_json: string | null } | undefined;
  if (row !== undefined || !entryId.startsWith('mat:') || !hasGlobalMaterialChunkTable(db))
    return row?.source_proof_json;
  return (
    db
      .prepare('SELECT source_proof_json FROM closure_global_material_chunk WHERE chunk_id=?')
      .get(entryId) as { source_proof_json: string | null } | undefined
  )?.source_proof_json;
}

export function fetchMissingGlobalChunkProofs(
  db: Database.Database,
  slice: readonly string[],
  proofMap: Map<string, string | null>,
): void {
  const matIds = slice.filter((id) => id.startsWith('mat:') && !proofMap.has(id));
  if (matIds.length === 0 || !hasGlobalMaterialChunkTable(db)) return;
  const rows = db
    .prepare(
      'SELECT chunk_id AS id, source_proof_json FROM closure_global_material_chunk WHERE chunk_id IN (SELECT value FROM json_each(?))',
    )
    .all(JSON.stringify(matIds)) as Array<{ id: string; source_proof_json: string | null }>;
  for (const r of rows) proofMap.set(r.id, r.source_proof_json);
}

export function revokeCraftOrGlobalChunkAck(
  db: Database.Database,
  entryId: string,
  expectedHash: string,
): void {
  const res = db
    .prepare(
      'UPDATE closure_craft_entry SET content_hash=NULL,model=NULL,dim=NULL WHERE craft_id=? AND content_hash=?',
    )
    .run(entryId, expectedHash);
  if (res.changes === 0 && entryId.startsWith('mat:') && hasGlobalMaterialChunkTable(db)) {
    db.prepare(
      'UPDATE closure_global_material_chunk SET content_hash=NULL,model=NULL,dim=NULL WHERE chunk_id=? AND content_hash=?',
    ).run(entryId, expectedHash);
  }
}

export function upsertProjectionRow(
  db: Database.Database,
  table:
    | 'closure_entry'
    | 'closure_craft_entry'
    | 'closure_global_material_chunk'
    | 'closure_vector_payload'
    | 'closure_relation',
  row: Record<string, unknown>,
  key: string,
): void {
  const columns = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map(
    (column) => column.name,
  );
  const names = columns.map((column) => `"${column}"`);
  db.prepare(
    `INSERT INTO ${table}(${names.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT(${key}) DO UPDATE SET ${columns
      .filter((column) => column !== key)
      .map((column) => `"${column}"=excluded."${column}"`)
      .join(',')}`,
  ).run(...columns.map((column) => row[column]));
}

export function seedEntryAndCraftOwnerRows(
  db: Database.Database,
  targetRows: ReadonlyArray<{ owner_kind: string; entry_id: string }>,
  ownerRows: Map<string, CraftOwnerRowMeta | null>,
): void {
  for (const kind of ['entry', 'craft'] as const) {
    const missing: string[] = [];
    for (const r of targetRows) {
      if (r.owner_kind === kind && !ownerRows.has(`${kind}\0${r.entry_id}`))
        missing.push(r.entry_id);
    }
    if (missing.length === 0) continue;
    const unique = [...new Set(missing)];
    const table = kind === 'entry' ? 'closure_entry' : 'closure_craft_entry';
    const col = kind === 'entry' ? 'entry_id' : 'craft_id';
    const stmt = db.prepare(
      `SELECT ${col} AS id, source_kind, source_proof_json, content_hash FROM ${table} WHERE ${col} IN (SELECT value FROM json_each(?))`,
    );
    for (let offset = 0; offset < unique.length; offset += 500) {
      const slice = unique.slice(offset, offset + 500);
      for (const id of slice) ownerRows.set(`${kind}\0${id}`, null);
      for (const fetched of stmt.all(JSON.stringify(slice)) as Array<
        { id: string } & CraftOwnerRowMeta
      >) {
        ownerRows.set(`${kind}\0${fetched.id}`, {
          source_kind: fetched.source_kind,
          source_proof_json: fetched.source_proof_json,
          content_hash: fetched.content_hash,
        });
      }
      if (kind === 'craft') seedMissingGlobalChunkOwnerRows(db, slice, ownerRows);
    }
  }
}

export function scopedGlobalMaterialChunkRows(
  db: Database.Database,
  predicate: (row: Record<string, unknown>) => boolean,
): Array<Record<string, unknown>> {
  if (!hasGlobalMaterialChunkTable(db)) return [];
  return (
    db.prepare('SELECT * FROM closure_global_material_chunk ORDER BY chunk_id').all() as Array<
      Record<string, unknown>
    >
  ).filter(predicate);
}
