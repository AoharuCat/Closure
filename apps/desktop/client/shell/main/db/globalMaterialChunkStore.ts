import type Database from 'better-sqlite3';

export interface GlobalMaterialChunkWriteRow {
  chunkId: string;
  materialId: string;
  chapterIndex: number;
  chunkNo: number;
  name: string;
  bodyText: string;
  ratingScope: 'general' | 'adult_only';
  contentHash: string | null;
  model: string | null;
  dim: number | null;
}
export interface GlobalMaterialChunkTextRow {
  chunkId: string;
  chapterIndex: number;
  chunkNo: number;
  bodyText: string;
}
export interface GlobalMaterialPendingChunkRow {
  chunkId: string;
  materialId: string;
  chapterIndex: number;
  chunkNo: number;
  name: string;
  bodyText: string;
}
export interface GlobalMaterialMetaLite {
  material_id: string;
  name: string;
  source_path: string;
  format: string;
  char_count: number;
}
export interface GlobalMaterialChunkSearchHit {
  materialId: string;
  name: string;
  sourcePath: string;
  format: string;
  charCount: number;
  snippet: string;
  score: number;
}

const escapeSqlLike = (term: string): string => term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
const cleanSearchTerm = (term: string): string =>
  term.replace(/["*:]/g, ' ').replace(/\s+/g, ' ').trim();

export function deleteGlobalMaterialChunks(db: Database.Database, materialId: string): number {
  return db
    .prepare('DELETE FROM closure_global_material_chunk WHERE material_id = ?')
    .run(materialId).changes;
}

export function replaceGlobalMaterialChunks(
  db: Database.Database,
  materialId: string,
  rows: readonly GlobalMaterialChunkWriteRow[],
): void {
  deleteGlobalMaterialChunks(db, materialId);
  const insert = db.prepare(
    `INSERT INTO closure_global_material_chunk
       (chunk_id, material_id, chapter_index, chunk_no, name, body_text,
        rating_scope, content_hash, model, dim, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );
  for (const r of rows) {
    insert.run(
      r.chunkId,
      r.materialId,
      r.chapterIndex,
      r.chunkNo,
      r.name,
      r.bodyText,
      r.ratingScope,
      r.contentHash,
      r.model,
      r.dim,
    );
  }
}

export function refreshGlobalMaterialChunkMetadata(
  db: Database.Database,
  rows: readonly Pick<
    GlobalMaterialChunkWriteRow,
    'chunkId' | 'name' | 'bodyText' | 'ratingScope'
  >[],
): void {
  const stmt = db.prepare(
    "UPDATE closure_global_material_chunk SET name = ?, body_text = ?, rating_scope = ?, updated_at = datetime('now') WHERE chunk_id = ?",
  );
  for (const r of rows) stmt.run(r.name, r.bodyText, r.ratingScope, r.chunkId);
}

export function readGlobalMaterialChunkHash(
  db: Database.Database,
  materialId: string,
): string | null | undefined {
  const row = db
    .prepare(
      'SELECT content_hash FROM closure_global_material_chunk WHERE material_id = ? ORDER BY chapter_index ASC, chunk_no ASC LIMIT 1',
    )
    .get(materialId) as { content_hash: string | null } | undefined;
  return row?.content_hash;
}

export function countGlobalMaterialChunksWithHash(
  db: Database.Database,
  materialId: string,
  expectedHash: string,
): number {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS n FROM closure_global_material_chunk WHERE material_id = ? AND content_hash = ?',
    )
    .get(materialId, expectedHash) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export function listGlobalMaterialChunkTexts(
  db: Database.Database,
  materialId: string,
): GlobalMaterialChunkTextRow[] {
  const rows = db
    .prepare(
      'SELECT chunk_id, chapter_index, chunk_no, body_text FROM closure_global_material_chunk WHERE material_id = ? ORDER BY chapter_index ASC, chunk_no ASC',
    )
    .all(materialId) as Array<{
    chunk_id: string;
    chapter_index: number;
    chunk_no: number;
    body_text: string;
  }>;
  return rows.map((r) => ({
    chunkId: r.chunk_id,
    chapterIndex: r.chapter_index,
    chunkNo: r.chunk_no,
    bodyText: r.body_text,
  }));
}

export function updateGlobalMaterialChunksRatingScope(
  db: Database.Database,
  materialId: string,
  ratingScope: 'general' | 'adult_only',
): number {
  return db
    .prepare(
      "UPDATE closure_global_material_chunk SET rating_scope = ?, updated_at = datetime('now') WHERE material_id = ?",
    )
    .run(ratingScope, materialId).changes;
}

export function listPendingGlobalMaterialChunks(
  db: Database.Database,
  materialId: string,
  limit: number,
): GlobalMaterialPendingChunkRow[] {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const rows = db
    .prepare(
      'SELECT chunk_id, material_id, chapter_index, chunk_no, name, body_text FROM closure_global_material_chunk WHERE material_id = ? AND content_hash IS NULL ORDER BY chapter_index ASC, chunk_no ASC LIMIT ?',
    )
    .all(materialId, safeLimit) as Array<{
    chunk_id: string;
    material_id: string;
    chapter_index: number;
    chunk_no: number;
    name: string;
    body_text: string;
  }>;
  return rows.map((r) => ({
    chunkId: r.chunk_id,
    materialId: r.material_id,
    chapterIndex: r.chapter_index,
    chunkNo: r.chunk_no,
    name: r.name,
    bodyText: r.body_text,
  }));
}

export function markGlobalMaterialChunksEmbedded(
  db: Database.Database,
  materialId: string,
  contentHash: string,
  model: string,
  dim: number,
  chunkIds?: readonly string[],
): number {
  if (chunkIds && chunkIds.length > 0) {
    return db
      .prepare(
        "UPDATE closure_global_material_chunk SET content_hash = ?, model = ?, dim = ?, updated_at = datetime('now') WHERE material_id = ? AND chunk_id IN (SELECT value FROM json_each(?))",
      )
      .run(contentHash, model, dim, materialId, JSON.stringify(chunkIds)).changes;
  }
  return db
    .prepare(
      "UPDATE closure_global_material_chunk SET content_hash = ?, model = ?, dim = ?, updated_at = datetime('now') WHERE material_id = ?",
    )
    .run(contentHash, model, dim, materialId).changes;
}

/** Single batch SQL pre-check for `closure_vector_payload` across all chunk IDs of a material. */
export function hasCurrentMaterialVectorPayloadsBatch(
  db: Database.Database,
  lane: 'entry' | 'craft',
  entryIds: readonly string[],
  policy: string,
  expectedHash: string,
  expectedDim?: number,
): boolean {
  if (entryIds.length === 0) return true;
  const hasDim = typeof expectedDim === 'number' && Number.isFinite(expectedDim);
  const dimClause = hasDim ? " AND json_extract(binding_json, '$.dimension') = ?" : '';
  const args: unknown[] = [lane, lane, policy, expectedHash, JSON.stringify(entryIds)];
  if (hasDim) args.push(expectedDim);
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT entry_id) AS n FROM closure_vector_payload
       WHERE lane = ? AND owner_kind = ? AND policy = ? AND retired = 0 AND effect_error IS NULL
         AND owner_hash = ? AND entry_id IN (SELECT value FROM json_each(?))${dimClause}`,
    )
    .get(...args) as { n?: number } | undefined;
  return Number(row?.n ?? 0) === entryIds.length;
}

/** Search `closure_global_material_chunk` via trigram FTS5 + 1-2 char LIKE fallback + strict rating_scope filter. */
export function searchGlobalMaterialChunks(
  db: Database.Database,
  input: {
    terms: readonly string[];
    limit: number;
    allowAdult: boolean;
    matById: ReadonlyMap<string, GlobalMaterialMetaLite>;
  },
): { hits: GlobalMaterialChunkSearchHit[]; seenMat: Set<string> } {
  const hits: GlobalMaterialChunkSearchHit[] = [];
  const seenMat = new Set<string>();
  if (input.terms.length === 0 || input.matById.size === 0) return { hits, seenMat };
  const hasTable =
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_global_material_chunk' LIMIT 1",
      )
      .get() !== undefined;
  if (!hasTable) return { hits, seenMat };

  const ratingSql = input.allowAdult ? '' : " AND COALESCE(c.rating_scope, 'general') = 'general'";
  const poolLimit = Math.max(input.limit * 6, 48);
  const ftsTerms: string[] = [];
  const shortTerms: string[] = [];
  const cleanedTerms: string[] = [];
  for (const raw of input.terms) {
    const cleaned = cleanSearchTerm(raw);
    if (!cleaned) continue;
    cleanedTerms.push(cleaned);
    if (Array.from(cleaned).length >= 3) {
      ftsTerms.push(`"${cleaned}"`);
    } else {
      shortTerms.push(cleaned);
    }
  }
  if (cleanedTerms.length === 0) return { hits, seenMat };

  type Row = {
    chunk_id: string;
    material_id: string;
    name: string;
    body_text: string;
    bm25: number;
  };
  const candidates = new Map<string, Row>();
  if (ftsTerms.length > 0) {
    const ftsRows = db
      .prepare(
        `SELECT c.chunk_id, c.material_id, c.name, c.body_text, bm25(closure_global_material_chunk_fts) AS bm25
         FROM closure_global_material_chunk_fts
         JOIN closure_global_material_chunk c ON c.rowid = closure_global_material_chunk_fts.rowid
         WHERE closure_global_material_chunk_fts MATCH ?${ratingSql}
         ORDER BY bm25(closure_global_material_chunk_fts), c.chunk_id LIMIT ?`,
      )
      .all(ftsTerms.join(' OR '), poolLimit) as Row[];
    for (const row of ftsRows) candidates.set(row.chunk_id, row);
  }
  if (shortTerms.length > 0) {
    const likeClauses = shortTerms.map(
      () => "(c.name LIKE ? ESCAPE '\\' OR c.body_text LIKE ? ESCAPE '\\')",
    );
    const likeArgs = shortTerms.flatMap((t) => {
      const pat = `%${escapeSqlLike(t)}%`;
      return [pat, pat];
    });
    const likeRows = db
      .prepare(
        `SELECT c.chunk_id, c.material_id, c.name, c.body_text, 0 AS bm25
         FROM closure_global_material_chunk c
         WHERE (${likeClauses.join(' OR ')})${ratingSql}
         ORDER BY c.material_id ASC, c.chapter_index ASC, c.chunk_no ASC LIMIT ?`,
      )
      .all(...likeArgs, poolLimit) as Row[];
    for (const row of likeRows)
      if (!candidates.has(row.chunk_id)) candidates.set(row.chunk_id, row);
  }

  const termsLower = cleanedTerms.map((t) => t.toLowerCase());
  const ranked = [...candidates.values()]
    .map((row) => {
      const mat = input.matById.get(row.material_id);
      if (!mat) return null;
      const hay = `${row.name}\n${row.body_text}`.toLowerCase();
      let matchCount = 0;
      for (const term of termsLower) if (hay.includes(term)) matchCount += 1;
      return matchCount > 0 ? { row, mat, matchCount } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort(
      (a, b) =>
        b.matchCount - a.matchCount ||
        a.row.bm25 - b.row.bm25 ||
        a.row.chunk_id.localeCompare(b.row.chunk_id),
    );

  for (const { row, mat, matchCount } of ranked) {
    if (seenMat.has(mat.material_id)) continue;
    seenMat.add(mat.material_id);
    const rawBody = (row.body_text ?? '').replace(/\s+/g, ' ').trim();
    hits.push({
      materialId: mat.material_id,
      name: (mat.name ?? '').trim() || row.name || mat.material_id,
      sourcePath: (mat.source_path ?? '').trim(),
      format: mat.format || 'unknown',
      charCount: Number.isFinite(mat.char_count) ? mat.char_count : 0,
      snippet: rawBody.length > 480 ? `${rawBody.slice(0, 480)}…` : rawBody,
      score: matchCount / cleanedTerms.length,
    });
    if (hits.length >= input.limit) break;
  }
  return { hits, seenMat };
}

/**
 * craft_id 解码（F-02 回查缝解码侧，materialChunkCraftId 的逆）：`mat:<materialId>.ch<i>#c<n>`
 * → 组成三元组；非材料行（无 `mat:` 前缀）/ 形态不符 → null。供命中渲染器与测试复用。
 * Moved from `db/materialIndexer.ts` to break the intra-`db/` 3-node import cycle.
 */
export function decodeMaterialChunkCraftId(
  craftId: string,
): { materialId: string; chapterIndex: number; chunkIndex: number } | null {
  const m = /^mat:(mat-[0-9a-f]{12})\.ch(\d+)#c(\d+)$/.exec(craftId);
  if (m === null) return null;
  return {
    materialId: m[1]!,
    chapterIndex: Number.parseInt(m[2]!, 10),
    chunkIndex: Number.parseInt(m[3]!, 10),
  };
}
