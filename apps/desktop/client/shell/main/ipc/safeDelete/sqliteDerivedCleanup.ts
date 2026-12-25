import { getDb } from '@closure/storage-engine/db';
import { invalidateSdkNwmProject } from '@closure/storage-engine/graphRag/generationRepository';
import { rollbackCustomWorldTableDeltaInTx } from '../gitRestoreCoordinator';
import type { CustomDeltaRowWithRowid } from './customTableRollbackCore';
import { rollbackIntermediateCustomWorldTableDeltasInTx } from './customTableRollbackTx';
import {
  hasSqliteTable,
  type ExecuteChapterRollbackResult,
  type TrashBackedUpSqliteTableRows,
} from './typesAndSchemas';

export function cleanChapterDerivedStateInSqlite(input: {
  projectId: string;
  chapterId: string;
  episodeIds: readonly string[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
  dryRun?: boolean;
}): ExecuteChapterRollbackResult['sqliteSummary'] {
  const summary: ExecuteChapterRollbackResult['sqliteSummary'] = {
    removedChunkAndSummaryEntries: 0,
    removedChapterSummaries: 0,
    removedWorldPatches: 0,
    removedWorldSlices: 0,
    removedWorldGenerations: 0,
    rolledBackCustomDeltas: 0,
    removedMentions: 0,
    removedFeedbackRows: 0,
  };
  if (!input.projectId || input.dryRun) return summary;

  const db = getDb();
  const epSet = new Set<string>([input.chapterId, ...input.episodeIds]);
  const epJson = JSON.stringify([...epSet]);
  const recordBackup = (table: string, rows: Array<Record<string, unknown>>) => {
    if (rows.length > 0) {
      input.backedUpSqliteRows.push({ table, rows });
    }
  };

  db.transaction(() => {
    if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
      invalidateSdkNwmProject(db, input.projectId, Date.now());
    }

    if (hasSqliteTable(db, 'closure_entry')) {
      const summaryEntryIds = [...epSet].map((epId) => `${input.projectId}:${epId}#summary`);
      const summaryJson = JSON.stringify(summaryEntryIds);
      const chunkPrefix = `${input.projectId}:${input.chapterId}#c%`;

      const targetEntries = db
        .prepare(
          `SELECT * FROM closure_entry
           WHERE project_id = ?
             AND (
               chapter_id = ?
               OR entry_id LIKE ?
               OR entry_id IN (SELECT value FROM json_each(?))
             )`,
        )
        .all(input.projectId, input.chapterId, chunkPrefix, summaryJson) as Array<
        Record<string, unknown>
      >;

      if (targetEntries.length > 0) {
        recordBackup('closure_entry', targetEntries);
        const entryIdJson = JSON.stringify(targetEntries.map((r) => String(r.entry_id)));
        if (hasSqliteTable(db, 'closure_vector_payload')) {
          const vecRows = db
            .prepare(
              'SELECT * FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
            )
            .all(entryIdJson) as Array<Record<string, unknown>>;
          recordBackup('closure_vector_payload', vecRows);
          db.prepare(
            'DELETE FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
          ).run(entryIdJson);
        }
        if (hasSqliteTable(db, 'entry_vec')) {
          try {
            db.prepare(
              'DELETE FROM entry_vec WHERE vector_id IN (SELECT value FROM json_each(?))',
            ).run(entryIdJson);
          } catch {
            /* sqlite-vec virtual table may not be loaded in pure unit tests */
          }
        }
        summary.removedChunkAndSummaryEntries += db
          .prepare('DELETE FROM closure_entry WHERE entry_id IN (SELECT value FROM json_each(?))')
          .run(entryIdJson).changes;
      }
    }

    if (hasSqliteTable(db, 'closure_chapter_summary')) {
      recordBackup(
        'closure_chapter_summary',
        db
          .prepare(
            'SELECT * FROM closure_chapter_summary WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedChapterSummaries += db
        .prepare(
          'DELETE FROM closure_chapter_summary WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (hasSqliteTable(db, 'closure_world_slice') && hasSqliteTable(db, 'closure_world_patch')) {
      const sliceMatchCond = `(episode_id IN (SELECT value FROM json_each(?)) OR (episode_id IS NULL AND (id IN (SELECT value FROM json_each(?)) OR (instr(id, ':') > 1 AND substr(id, 1, instr(id, ':') - 1) IN (SELECT value FROM json_each(?))))))`;
      const patchRows = db
        .prepare(
          `SELECT * FROM closure_world_patch WHERE project_id = ? AND source IN ('derived', 'amendment') AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
        )
        .all(input.projectId, input.projectId, epJson, epJson, epJson) as Array<
        Record<string, unknown>
      >;
      summary.removedWorldPatches += db
        .prepare(
          `DELETE FROM closure_world_patch WHERE project_id = ? AND source IN ('derived', 'amendment') AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
        )
        .run(input.projectId, input.projectId, epJson, epJson, epJson).changes;

      const sliceRows = db
        .prepare(`SELECT * FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond}`)
        .all(input.projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;
      summary.removedWorldSlices += db
        .prepare(`DELETE FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond}`)
        .run(input.projectId, epJson, epJson, epJson).changes;

      // Record parent `closure_world_slice` before child `closure_world_patch` so FK-safe restore works atomically.
      recordBackup('closure_world_slice', sliceRows);
      recordBackup('closure_world_patch', patchRows);

      if (
        (summary.removedWorldPatches > 0 || summary.removedWorldSlices > 0) &&
        hasSqliteTable(db, 'closure_world_checkpoint')
      ) {
        recordBackup(
          'closure_world_checkpoint',
          db
            .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id = ?')
            .all(input.projectId) as Array<Record<string, unknown>>,
        );
        db.prepare('DELETE FROM closure_world_checkpoint WHERE project_id = ?').run(
          input.projectId,
        );
      }
    }

    if (hasSqliteTable(db, 'closure_world_generation')) {
      recordBackup(
        'closure_world_generation',
        db
          .prepare(
            'SELECT * FROM closure_world_generation WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedWorldGenerations += db
        .prepare(
          'DELETE FROM closure_world_generation WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (
      hasSqliteTable(db, 'closure_world_custom_delta') &&
      hasSqliteTable(db, 'closure_world_custom_row')
    ) {
      const targetDeltas = db
        .prepare(
          `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
           WHERE project_id = ?
             AND (chapter_id = ? OR episode_id IN (SELECT value FROM json_each(?)))
           ORDER BY story_time DESC, rowid DESC`,
        )
        .all(input.projectId, input.chapterId, epJson) as CustomDeltaRowWithRowid[];
      if (targetDeltas.length > 0) {
        const touchedTableIdList = [...new Set(targetDeltas.map((d) => String(d.table_id)))];
        const touchedTableIds = JSON.stringify(touchedTableIdList);
        if (hasSqliteTable(db, 'closure_world_custom_table')) {
          const currentTables = db
            .prepare(
              `SELECT * FROM closure_world_custom_table
               WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))`,
            )
            .all(input.projectId, touchedTableIds) as Array<Record<string, unknown>>;
          recordBackup('closure_world_custom_table', currentTables);
        }
        const currentRows = db
          .prepare(
            `SELECT * FROM closure_world_custom_row
             WHERE project_id = ? AND table_id IN (SELECT value FROM json_each(?))`,
          )
          .all(input.projectId, touchedTableIds) as Array<Record<string, unknown>>;
        recordBackup('closure_world_custom_row', currentRows);

        const targetDeltaIdSet = new Set(targetDeltas.map((d) => String(d.id)));
        const deltaBackupRows: Array<Record<string, unknown>> = [];
        const nowIso = new Date().toISOString();

        for (const tableId of touchedTableIdList) {
          const allTableDeltas = db
            .prepare(
              `SELECT rowid AS _rowid, * FROM closure_world_custom_delta
               WHERE project_id = ? AND table_id = ?
               ORDER BY story_time ASC, rowid ASC`,
            )
            .all(input.projectId, tableId) as CustomDeltaRowWithRowid[];

          const firstTargetIdx = allTableDeltas.findIndex((d) =>
            targetDeltaIdSet.has(String(d.id)),
          );
          if (firstTargetIdx < 0) continue;

          const windowDeltas = allTableDeltas.slice(firstTargetIdx);
          const tableTargetDeltasAsc = windowDeltas.filter((d) =>
            targetDeltaIdSet.has(String(d.id)),
          );
          const laterSurvivingDeltasAsc = windowDeltas.filter(
            (d) => !targetDeltaIdSet.has(String(d.id)),
          );

          for (const d of windowDeltas) {
            const { _rowid: _ignored, ...plainRow } = d;
            deltaBackupRows.push(plainRow);
          }

          if (laterSurvivingDeltasAsc.length === 0) {
            for (let i = tableTargetDeltasAsc.length - 1; i >= 0; i--) {
              const delta = tableTargetDeltasAsc[i]!;
              summary.rolledBackCustomDeltas += rollbackCustomWorldTableDeltaInTx(
                db,
                input.projectId,
                {
                  id: String(delta.id),
                  table_id: tableId,
                  row_id: String(delta.row_id),
                  op_json: typeof delta.op_json === 'string' ? delta.op_json : null,
                  before_json: typeof delta.before_json === 'string' ? delta.before_json : null,
                },
                nowIso,
              );
            }
          } else {
            summary.rolledBackCustomDeltas += rollbackIntermediateCustomWorldTableDeltasInTx(
              db,
              input.projectId,
              tableId,
              allTableDeltas.slice(0, firstTargetIdx),
              windowDeltas,
              tableTargetDeltasAsc,
              laterSurvivingDeltasAsc,
              nowIso,
            );
          }
        }

        recordBackup('closure_world_custom_delta', deltaBackupRows);
      }
    }

    if (hasSqliteTable(db, 'closure_mention_signals')) {
      recordBackup(
        'closure_mention_signals',
        db
          .prepare(
            'SELECT * FROM closure_mention_signals WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      db.prepare(
        'DELETE FROM closure_mention_signals WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
      ).run(input.projectId, epJson);
    }

    if (hasSqliteTable(db, 'closure_mention')) {
      recordBackup(
        'closure_mention',
        db
          .prepare(
            'SELECT * FROM closure_mention WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedMentions += db
        .prepare(
          'DELETE FROM closure_mention WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }

    if (hasSqliteTable(db, 'closure_feedback_ledger')) {
      recordBackup(
        'closure_feedback_ledger',
        db
          .prepare(
            'SELECT * FROM closure_feedback_ledger WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
          )
          .all(input.projectId, epJson) as Array<Record<string, unknown>>,
      );
      summary.removedFeedbackRows += db
        .prepare(
          'DELETE FROM closure_feedback_ledger WHERE project_id = ? AND episode_id IN (SELECT value FROM json_each(?))',
        )
        .run(input.projectId, epJson).changes;
    }
  })();

  return summary;
}
