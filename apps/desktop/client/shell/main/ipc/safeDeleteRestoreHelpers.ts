import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { updateFrontmatterOrderIfPresent } from './chapterFrontmatterOrderSync';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import type { TrashBackedUpSqliteTableRows, TrashManifest } from './safeDelete/typesAndSchemas';

function hasSqliteTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function escapeSqliteIdentifier(name: string): string {
  return name.replace(/"/g, '""');
}

/**
 * Write `trash/<opId>/manifest.json` atomically so mid-flight deletion/rollback failures
 * remain discoverable by `listTrashEntries` and restorable by `restoreTrashEntry`.
 */
export function writeTrashManifestAtomic(trashOpDir: string, manifest: TrashManifest): string {
  const manifestPath = path.join(trashOpDir, 'manifest.json');
  atomicWriteFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifestPath;
}

/**
 * Restore backed-up SQLite rows inside an active transaction without triggering
 * `ON DELETE CASCADE` on surviving child rows.
 *
 * Uses `PRAGMA table_info(table)` to extract primary-key columns (ordered by `pk > 0`)
 * and emits `INSERT INTO ... ON CONFLICT(pk...) DO UPDATE SET ...` (or `DO NOTHING`
 * when every column is part of the primary key) for all primary-keyed tables.
 */
function isForeignProjectScopedRow(
  row: Record<string, unknown>,
  expectedProjectId: string | undefined,
): boolean {
  if (row.project_id === undefined || row.project_id === null) return false;
  const expected = typeof expectedProjectId === 'string' ? expectedProjectId.trim() : '';
  if (!expected) return true;
  return String(row.project_id) !== expected;
}

export function restoreBackedUpSqliteRowsInTx(
  db: Database.Database,
  projectId: string | undefined,
  backedUpSqliteRows: readonly TrashBackedUpSqliteTableRows[],
): number {
  let restoredSqliteRows = 0;

  if (projectId && hasSqliteTable(db, 'closure_world_custom_row')) {
    const customTableIds = new Set<string>();
    for (const group of backedUpSqliteRows) {
      if (
        (group.table === 'closure_world_custom_row' ||
          group.table === 'closure_world_custom_delta') &&
        Array.isArray(group.rows)
      ) {
        for (const r of group.rows) {
          if (!r || typeof r !== 'object' || isForeignProjectScopedRow(r, projectId)) {
            continue;
          }
          if (typeof r.table_id === 'string' && r.table_id.length > 0) {
            customTableIds.add(r.table_id);
          }
        }
      }
    }
    const clearCustomRowsStmt = db.prepare(
      'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?',
    );
    for (const tableId of customTableIds) {
      clearCustomRowsStmt.run(projectId, tableId);
    }
  }

  for (const group of backedUpSqliteRows) {
    if (!hasSqliteTable(db, group.table) || !Array.isArray(group.rows) || group.rows.length === 0) {
      continue;
    }
    const escapedTable = escapeSqliteIdentifier(group.table);
    const tableInfo = db.prepare(`PRAGMA table_info("${escapedTable}")`).all() as Array<{
      name: string;
      pk: number;
    }>;
    if (tableInfo.length === 0) continue;

    const tableCols = tableInfo.map((c) => c.name);
    const pkCols = tableInfo
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);

    for (const rawRow of group.rows) {
      if (!rawRow || typeof rawRow !== 'object' || isForeignProjectScopedRow(rawRow, projectId)) {
        continue;
      }
      let row = rawRow;
      if (group.table === 'closure_world_custom_table') {
        if (
          typeof rawRow.project_id !== 'string' ||
          typeof rawRow.table_id !== 'string' ||
          typeof rawRow.schema_json !== 'string'
        ) {
          continue;
        }
        if (typeof rawRow.updated_at !== 'string') {
          row = { ...rawRow, updated_at: new Date().toISOString() };
        }
      }

      const cols = Object.keys(row).filter((k) => tableCols.includes(k));
      if (cols.length === 0) continue;

      const colList = cols.map((c) => `"${escapeSqliteIdentifier(c)}"`).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const values = cols.map((c) => row[c] ?? null);
      const hasAllPks = pkCols.length > 0 && pkCols.every((pk) => cols.includes(pk));

      let sql: string;
      if (hasAllPks) {
        const pkList = pkCols.map((c) => `"${escapeSqliteIdentifier(c)}"`).join(', ');
        const nonPkCols = cols.filter((c) => !pkCols.includes(c));
        if (nonPkCols.length > 0) {
          const updateAssignments = nonPkCols
            .map((c) => `"${escapeSqliteIdentifier(c)}" = excluded."${escapeSqliteIdentifier(c)}"`)
            .join(', ');
          sql = `INSERT INTO "${escapedTable}" (${colList}) VALUES (${placeholders}) ON CONFLICT(${pkList}) DO UPDATE SET ${updateAssignments}`;
        } else {
          sql = `INSERT INTO "${escapedTable}" (${colList}) VALUES (${placeholders}) ON CONFLICT(${pkList}) DO NOTHING`;
        }
      } else {
        sql = `INSERT OR REPLACE INTO "${escapedTable}" (${colList}) VALUES (${placeholders})`;
      }

      const res = db.prepare(sql).run(...values);
      restoredSqliteRows += res.changes;
    }
  }

  return restoredSqliteRows;
}

/** Collect all chapter lint artifact relative paths (read-only) for pre-delete backup. */
export function collectChapterLintArtifactRelPaths(
  projectPath: string,
  chapterId: string,
): string[] {
  const rels: string[] = [];
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const lintDir = path.join(projectPath, wsDir, 'lint');
    if (!fs.existsSync(lintDir)) continue;
    try {
      for (const entry of fs.readdirSync(lintDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (
          entry.name === `${chapterId}.json` ||
          entry.name === `${chapterId}.yaml` ||
          entry.name.startsWith(`${chapterId}.`) ||
          entry.name.startsWith(`${chapterId}_`)
        ) {
          rels.push(`${wsDir}/lint/${entry.name}`);
        }
      }
    } catch {
      // ignore unreadable lint dir
    }
  }
  return rels;
}

/** Collect chapter `.md` relative paths whose frontmatter order will change during renumber_shift. */
export function collectRenumberFrontmatterRelPaths(
  projectPath: string,
  chapters: readonly Record<string, any>[],
): string[] {
  const rels: string[] = [];
  for (const chapter of chapters) {
    const sections = Array.isArray(chapter.sections) ? chapter.sections : [];
    const relFiles =
      sections.length > 0
        ? sections.map((s: any) =>
            String(s.content_file ?? s.contentFile ?? `chapters/${chapter.id}.md`),
          )
        : [`chapters/${chapter.id}.md`];
    for (const rel of relFiles) {
      try {
        const abs = path.join(projectPath, rel);
        assertWithinProject(projectPath, abs);
        if (!fs.existsSync(abs)) continue;
        const content = fs.readFileSync(abs, 'utf8');
        if (typeof chapter.sort_order !== 'number' || !Number.isInteger(chapter.sort_order))
          continue;
        if (updateFrontmatterOrderIfPresent(content, chapter.sort_order) !== content) {
          rels.push(rel);
        }
      } catch {
        // ignore unreadable chapter file
      }
    }
  }
  return rels;
}

/** Read-only snapshot of chapter-derived SQLite rows before any destructive deletion begins. */
export function snapshotChapterDerivedSqliteRows(
  db: Database.Database,
  projectId: string,
  chapterId: string,
  episodeIds: readonly string[],
  out: TrashBackedUpSqliteTableRows[],
): void {
  if (!projectId) return;
  const epSet = new Set<string>([chapterId, ...episodeIds]);
  const epJson = JSON.stringify([...epSet]);
  const record = (table: string, rows: Array<Record<string, unknown>>) => {
    if (rows.length > 0) out.push({ table, rows });
  };

  if (hasSqliteTable(db, 'closure_entry')) {
    const summaryJson = JSON.stringify([...epSet].map((epId) => `${projectId}:${epId}#summary`));
    const chunkPrefix = `${projectId}:${chapterId}#c%`;
    const targetEntries = db
      .prepare(
        `SELECT * FROM closure_entry
         WHERE project_id = ?
           AND (chapter_id = ? OR entry_id LIKE ? OR entry_id IN (SELECT value FROM json_each(?)))`,
      )
      .all(projectId, chapterId, chunkPrefix, summaryJson) as Array<Record<string, unknown>>;
    if (targetEntries.length > 0) {
      record('closure_entry', targetEntries);
      if (hasSqliteTable(db, 'closure_vector_payload')) {
        const entryIdJson = JSON.stringify(targetEntries.map((r) => String(r.entry_id)));
        const vecRows = db
          .prepare(
            'SELECT * FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
          )
          .all(entryIdJson) as Array<Record<string, unknown>>;
        record('closure_vector_payload', vecRows);
      }
    }
  }

  if (hasSqliteTable(db, 'closure_chapter_summary')) {
    record(
      'closure_chapter_summary',
      db
        .prepare(
          'SELECT * FROM closure_chapter_summary WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, epJson) as Array<Record<string, unknown>>,
    );
  }

  if (hasSqliteTable(db, 'closure_world_slice') && hasSqliteTable(db, 'closure_world_patch')) {
    const sliceMatchCond = `(episode_id IN (SELECT value FROM json_each(?)) OR (episode_id IS NULL AND (id IN (SELECT value FROM json_each(?)) OR (instr(id, ':') > 1 AND substr(id, 1, instr(id, ':') - 1) IN (SELECT value FROM json_each(?))))))`;
    const patchRows = db
      .prepare(
        `SELECT * FROM closure_world_patch WHERE project_id = ? AND source = 'derived' AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
      )
      .all(projectId, projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;
    const sliceRows = db
      .prepare(
        `SELECT * FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond} AND NOT EXISTS (SELECT 1 FROM closure_world_patch p WHERE p.project_id = closure_world_slice.project_id AND p.slice_id = closure_world_slice.id AND p.source = 'amendment')`,
      )
      .all(projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;
    record('closure_world_slice', sliceRows);
    record('closure_world_patch', patchRows);
    if (
      (patchRows.length > 0 || sliceRows.length > 0) &&
      hasSqliteTable(db, 'closure_world_checkpoint')
    ) {
      record(
        'closure_world_checkpoint',
        db
          .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id = ?')
          .all(projectId) as Array<Record<string, unknown>>,
      );
    }
  }

  if (hasSqliteTable(db, 'closure_world_generation')) {
    record(
      'closure_world_generation',
      db
        .prepare(
          'SELECT * FROM closure_world_generation WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, epJson) as Array<Record<string, unknown>>,
    );
  }

  if (
    hasSqliteTable(db, 'closure_world_custom_delta') &&
    hasSqliteTable(db, 'closure_world_custom_row')
  ) {
    const targetDeltas = db
      .prepare(
        `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
         WHERE project_id = ? AND (chapter_id = ? OR episode_id IN (SELECT value FROM json_each(?)))
         ORDER BY story_time DESC, rowid DESC`,
      )
      .all(projectId, chapterId, epJson) as Array<Record<string, unknown>>;
    if (targetDeltas.length > 0) {
      const touchedTableIdList = [...new Set(targetDeltas.map((d) => String(d.table_id)))];
      const touchedTableIds = JSON.stringify(touchedTableIdList);
      if (hasSqliteTable(db, 'closure_world_custom_table')) {
        record(
          'closure_world_custom_table',
          db
            .prepare(
              'SELECT * FROM closure_world_custom_table WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))',
            )
            .all(projectId, touchedTableIds) as Array<Record<string, unknown>>,
        );
      }
      record(
        'closure_world_custom_row',
        db
          .prepare(
            'SELECT * FROM closure_world_custom_row WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))',
          )
          .all(projectId, touchedTableIds) as Array<Record<string, unknown>>,
      );
      const targetDeltaIdSet = new Set(targetDeltas.map((d) => String(d.id)));
      const deltaBackupRows: Array<Record<string, unknown>> = [];
      for (const tableId of touchedTableIdList) {
        const allTableDeltas = db
          .prepare(
            `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
             WHERE project_id = ? AND table_id = ?
             ORDER BY story_time ASC, rowid ASC`,
          )
          .all(projectId, tableId) as Array<Record<string, unknown>>;
        const firstIdx = allTableDeltas.findIndex((d) => targetDeltaIdSet.has(String(d.id)));
        if (firstIdx < 0) continue;
        for (const d of allTableDeltas.slice(firstIdx)) {
          const { _rowid: _ignored, ...plainRow } = d;
          deltaBackupRows.push(plainRow);
        }
      }
      record('closure_world_custom_delta', deltaBackupRows);
    }
  }

  if (hasSqliteTable(db, 'closure_mention_signals')) {
    record(
      'closure_mention_signals',
      db
        .prepare(
          'SELECT * FROM closure_mention_signals WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, epJson) as Array<Record<string, unknown>>,
    );
  }
  if (hasSqliteTable(db, 'closure_mention')) {
    record(
      'closure_mention',
      db
        .prepare(
          'SELECT * FROM closure_mention WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, epJson) as Array<Record<string, unknown>>,
    );
  }
  if (hasSqliteTable(db, 'closure_feedback_ledger')) {
    record(
      'closure_feedback_ledger',
      db
        .prepare(
          'SELECT * FROM closure_feedback_ledger WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, epJson) as Array<Record<string, unknown>>,
    );
  }
}

/** Read-only snapshot of setting-card-derived SQLite rows before any destructive deletion begins. */
export function snapshotSettingCardDerivedSqliteRows(
  db: Database.Database,
  projectId: string,
  cardId: string,
  out: TrashBackedUpSqliteTableRows[],
): void {
  if (!projectId) return;
  const record = (table: string, rows: Array<Record<string, unknown>>) => {
    if (rows.length > 0) out.push({ table, rows });
  };
  const scopedCardId = `${projectId}:${cardId}`;
  const matchedEntryIds = new Set<string>([cardId, scopedCardId]);

  if (hasSqliteTable(db, 'closure_entry')) {
    const rows = db
      .prepare(
        'SELECT * FROM closure_entry WHERE project_id = ? AND (entry_id = ? OR entry_id = ?)',
      )
      .all(projectId, cardId, scopedCardId) as Array<Record<string, unknown>>;
    if (rows.length > 0) {
      record('closure_entry', rows);
      const exactIds = rows.map((r) => String(r.entry_id));
      for (const id of exactIds) matchedEntryIds.add(id);
      if (hasSqliteTable(db, 'closure_vector_payload')) {
        record(
          'closure_vector_payload',
          db
            .prepare(
              'SELECT * FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
            )
            .all(JSON.stringify(exactIds)) as Array<Record<string, unknown>>,
        );
      }
    }
  }

  const subjectIds = new Set<string>([cardId]);
  if (hasSqliteTable(db, 'closure_world_subject')) {
    const subjectRows = db
      .prepare(
        'SELECT * FROM closure_world_subject WHERE project_id = ? AND (id = ? OR source_card_id = ?)',
      )
      .all(projectId, cardId, cardId) as Array<Record<string, unknown>>;
    for (const r of subjectRows) {
      if (typeof r.id === 'string' && r.id) subjectIds.add(r.id);
    }
    record('closure_world_subject', subjectRows);
  }

  const subjectIdsJson = JSON.stringify([...subjectIds]);
  if (hasSqliteTable(db, 'closure_world_patch')) {
    record(
      'closure_world_patch',
      db
        .prepare(
          'SELECT * FROM closure_world_patch WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, subjectIdsJson) as Array<Record<string, unknown>>,
    );
  }
  if (hasSqliteTable(db, 'closure_world_checkpoint')) {
    record(
      'closure_world_checkpoint',
      db
        .prepare(
          'SELECT * FROM closure_world_checkpoint WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, subjectIdsJson) as Array<Record<string, unknown>>,
    );
  }

  const allEntryIdsJson = JSON.stringify([...matchedEntryIds]);
  if (hasSqliteTable(db, 'closure_mention')) {
    record(
      'closure_mention',
      db
        .prepare(
          'SELECT * FROM closure_mention WHERE project_id = ? AND entry_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, allEntryIdsJson) as Array<Record<string, unknown>>,
    );
  }
  if (hasSqliteTable(db, 'closure_relation')) {
    record(
      'closure_relation',
      db
        .prepare(
          `SELECT * FROM closure_relation
           WHERE project_id = ?
             AND (src_entry_id IN (SELECT value FROM json_each(?)) OR tgt_entry_id IN (SELECT value FROM json_each(?)))`,
        )
        .all(projectId, allEntryIdsJson, allEntryIdsJson) as Array<Record<string, unknown>>,
    );
  }
  if (hasSqliteTable(db, 'closure_craft_distill')) {
    record(
      'closure_craft_distill',
      db
        .prepare(
          'SELECT * FROM closure_craft_distill WHERE material_id IN (SELECT value FROM json_each(?))',
        )
        .all(allEntryIdsJson) as Array<Record<string, unknown>>,
    );
  }
}

/** Read-only snapshot of `closure_visual_asset_uses` rows by subject or asset candidates before delete. */
export function snapshotVisualAssetUsesRows(
  db: Database.Database,
  projectId: string,
  filter: { bySubjectIds?: readonly string[]; byAssetIds?: readonly string[] },
  out: TrashBackedUpSqliteTableRows[],
): void {
  if (!projectId || !hasSqliteTable(db, 'closure_visual_asset_uses')) return;
  const rows: Array<Record<string, unknown>> = [];
  const seenUseIds = new Set<string>();
  const pushUnique = (fetched: Array<Record<string, unknown>>) => {
    for (const r of fetched) {
      const uid = typeof r.use_id === 'string' ? r.use_id : JSON.stringify(r);
      if (!seenUseIds.has(uid)) {
        seenUseIds.add(uid);
        rows.push(r);
      }
    }
  };
  if (filter.bySubjectIds && filter.bySubjectIds.length > 0) {
    const json = JSON.stringify([...new Set(filter.bySubjectIds)]);
    pushUnique(
      db
        .prepare(
          'SELECT * FROM closure_visual_asset_uses WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, json) as Array<Record<string, unknown>>,
    );
  }
  if (filter.byAssetIds && filter.byAssetIds.length > 0) {
    const json = JSON.stringify([...new Set(filter.byAssetIds)]);
    pushUnique(
      db
        .prepare(
          'SELECT * FROM closure_visual_asset_uses WHERE project_id = ? AND asset_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, json) as Array<Record<string, unknown>>,
    );
  }
  if (rows.length > 0) {
    out.push({ table: 'closure_visual_asset_uses', rows });
  }
}
