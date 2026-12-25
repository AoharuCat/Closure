import fs from 'node:fs';
import type Database from 'better-sqlite3';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '../db/projectDatabase';
import { invalidateSdkNwmProject } from '../graphRag/generationRepository';
import { reflectMentalModelsInDb } from '../runtime/hindsight/reflect';
import {
  closeProjectHindsightDb,
  isProjectHindsightDbOpen,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  openProjectHindsightDb,
  resolveProjectHindsightDbPath,
  safeParseStringArray,
  type HsMentalModelRow,
} from '../runtime/hindsight/store';
import type {
  HindsightDomain,
  HindsightMentalModelKey,
  HindsightRatingScope,
  HindsightSource,
} from '@closure/shared-contracts';
import { loadProject } from '../sync/localProjectRepository';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '../core/showcaseExecutionPolicy';

export interface BackedUpSqliteRowsEntry {
  table: string;
  rows: Array<Record<string, unknown>>;
}

function hasTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

/**
 * Exact setting-card SQLite cleanup (never uses prefix LIKE that could hit `char-10` when deleting `char-1`).
 * Cleans and backs up `closure_entry`, `closure_vector_payload`, `entry_vec`, `closure_world_subject`
 * (including `source_card_id`), `closure_world_patch`, `closure_world_checkpoint`, `closure_mention`,
 * `closure_relation`, and `closure_craft_distill`, then invalidates SDK-NWM generations.
 */
export function cleanSettingCardDerivedStateInSqlite(
  db: Database.Database,
  projectId: string,
  cardId: string,
  backedUpSqliteRows: BackedUpSqliteRowsEntry[],
): number {
  let cleaned = 0;
  const recordBackup = (table: string, rows: Array<Record<string, unknown>>) => {
    if (rows.length > 0) backedUpSqliteRows.push({ table, rows });
  };
  const scopedCardId = `${projectId}:${cardId}`;

  db.transaction(() => {
    const matchedEntryIds = new Set<string>([cardId, scopedCardId]);
    if (hasTable(db, 'closure_entry')) {
      const rows = db
        .prepare(
          'SELECT * FROM closure_entry WHERE project_id = ? AND (entry_id = ? OR entry_id = ?)',
        )
        .all(projectId, cardId, scopedCardId) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        recordBackup('closure_entry', rows);
        const exactIds = rows.map((r) => String(r.entry_id));
        for (const id of exactIds) matchedEntryIds.add(id);
        const idsJson = JSON.stringify(exactIds);
        const vecIdsJson = JSON.stringify([
          ...new Set(exactIds.flatMap((id) => [id, `${id}#body`])),
        ]);
        if (hasTable(db, 'closure_vector_payload')) {
          const vpRows = db
            .prepare(
              'SELECT * FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
            )
            .all(idsJson) as Array<Record<string, unknown>>;
          recordBackup('closure_vector_payload', vpRows);
          cleaned += db
            .prepare(
              'DELETE FROM closure_vector_payload WHERE entry_id IN (SELECT value FROM json_each(?))',
            )
            .run(idsJson).changes;
        }
        if (hasTable(db, 'entry_vec')) {
          try {
            db.prepare(
              'DELETE FROM entry_vec WHERE vector_id IN (SELECT value FROM json_each(?))',
            ).run(vecIdsJson);
          } catch {
            // sqlite-vec virtual table may not be loaded in pure unit tests
          }
        }
        cleaned += db
          .prepare('DELETE FROM closure_entry WHERE entry_id IN (SELECT value FROM json_each(?))')
          .run(idsJson).changes;
      }
    }

    const subjectIds = new Set<string>([cardId]);
    let subjectRows: Array<Record<string, unknown>> = [];
    if (hasTable(db, 'closure_world_subject')) {
      subjectRows = db
        .prepare(
          'SELECT * FROM closure_world_subject WHERE project_id = ? AND (id = ? OR source_card_id = ?)',
        )
        .all(projectId, cardId, cardId) as Array<Record<string, unknown>>;
      for (const r of subjectRows) {
        if (typeof r.id === 'string' && r.id) subjectIds.add(r.id);
      }
      // Record parent subject rows before child patch/checkpoint rows for FK-safe restore.
      recordBackup('closure_world_subject', subjectRows);
    }

    const subjectIdsJson = JSON.stringify([...subjectIds]);
    if (hasTable(db, 'closure_world_patch')) {
      const pRows = db
        .prepare(
          'SELECT * FROM closure_world_patch WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, subjectIdsJson) as Array<Record<string, unknown>>;
      if (pRows.length > 0) {
        recordBackup('closure_world_patch', pRows);
        cleaned += db
          .prepare(
            'DELETE FROM closure_world_patch WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
          )
          .run(projectId, subjectIdsJson).changes;
      }
    }

    if (hasTable(db, 'closure_world_checkpoint')) {
      const cpRows = db
        .prepare(
          'SELECT * FROM closure_world_checkpoint WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, subjectIdsJson) as Array<Record<string, unknown>>;
      if (cpRows.length > 0) {
        recordBackup('closure_world_checkpoint', cpRows);
        cleaned += db
          .prepare(
            'DELETE FROM closure_world_checkpoint WHERE project_id = ? AND subject_id IN (SELECT value FROM json_each(?))',
          )
          .run(projectId, subjectIdsJson).changes;
      }
    }

    if (subjectRows.length > 0 && hasTable(db, 'closure_world_subject')) {
      cleaned += db
        .prepare(
          'DELETE FROM closure_world_subject WHERE project_id = ? AND (id = ? OR source_card_id = ?)',
        )
        .run(projectId, cardId, cardId).changes;
    }

    const allEntryIdsJson = JSON.stringify([...matchedEntryIds]);
    if (hasTable(db, 'closure_mention')) {
      const mRows = db
        .prepare(
          'SELECT * FROM closure_mention WHERE project_id = ? AND entry_id IN (SELECT value FROM json_each(?))',
        )
        .all(projectId, allEntryIdsJson) as Array<Record<string, unknown>>;
      if (mRows.length > 0) {
        recordBackup('closure_mention', mRows);
        cleaned += db
          .prepare(
            'DELETE FROM closure_mention WHERE project_id = ? AND entry_id IN (SELECT value FROM json_each(?))',
          )
          .run(projectId, allEntryIdsJson).changes;
      }
    }

    if (hasTable(db, 'closure_relation')) {
      const relRows = db
        .prepare(
          `SELECT * FROM closure_relation
           WHERE project_id = ?
             AND (src_entry_id IN (SELECT value FROM json_each(?))
               OR tgt_entry_id IN (SELECT value FROM json_each(?)))`,
        )
        .all(projectId, allEntryIdsJson, allEntryIdsJson) as Array<Record<string, unknown>>;
      if (relRows.length > 0) {
        recordBackup('closure_relation', relRows);
        cleaned += db
          .prepare(
            `DELETE FROM closure_relation
             WHERE project_id = ?
               AND (src_entry_id IN (SELECT value FROM json_each(?))
                 OR tgt_entry_id IN (SELECT value FROM json_each(?)))`,
          )
          .run(projectId, allEntryIdsJson, allEntryIdsJson).changes;
      }
    }

    if (hasTable(db, 'closure_craft_distill')) {
      const distRows = db
        .prepare(
          'SELECT * FROM closure_craft_distill WHERE material_id IN (SELECT value FROM json_each(?))',
        )
        .all(allEntryIdsJson) as Array<Record<string, unknown>>;
      if (distRows.length > 0) {
        recordBackup('closure_craft_distill', distRows);
        cleaned += db
          .prepare(
            'DELETE FROM closure_craft_distill WHERE material_id IN (SELECT value FROM json_each(?))',
          )
          .run(allEntryIdsJson).changes;
      }
    }

    if (hasTable(db, 'closure_sdk_nwm_generation')) {
      invalidateSdkNwmProject(db, projectId, Date.now());
    }
  })();

  return cleaned;
}

interface TemporalFactCleanupRow {
  fact_id: string;
  project_id: string;
  world_group_id: string | null;
  subject_key: string;
  predicate: string;
  fact_kind: string;
  valid_from_chapter_id: string | null;
  valid_to_chapter_id: string | null;
  status: string;
  supersedes_fact_id: string | null;
  rating_scope: string;
  created_at_ms: number;
}

interface TemporalSiblingCandidate {
  fact_id: string;
  valid_from_chapter_id: string;
  supersedes_fact_id: string | null;
  created_at_ms: number;
}

function buildChapterOrderMapForTemporalCleanup(
  db: Database.Database,
  projectPath: string,
): Map<string, number> {
  const orderOf = new Map<string, number>();
  try {
    const doc = loadProject(projectPath);
    const chapters = doc?.novel?.chapters;
    if (Array.isArray(chapters) && chapters.length > 0) {
      const sorted = [...chapters].sort(
        (a, b) =>
          (typeof a.sort_order === 'number' ? a.sort_order : 0) -
          (typeof b.sort_order === 'number' ? b.sort_order : 0),
      );
      sorted.forEach((ch, idx) => {
        if (typeof ch.id === 'string' && ch.id.trim() && !orderOf.has(ch.id.trim())) {
          orderOf.set(ch.id.trim(), idx);
        }
      });
    }
  } catch {
    // Project YAML may be absent in isolated SQLite unit tests; fall back to DB metadata below.
  }

  if (orderOf.size === 0 && hasTable(db, 'project_chapter_archives')) {
    const rows = db
      .prepare(
        'SELECT chapter_id, chapter_order FROM project_chapter_archives ORDER BY chapter_order ASC, chapter_id ASC',
      )
      .all() as Array<{ chapter_id: string; chapter_order: number }>;
    for (const row of rows) {
      if (row.chapter_id && !orderOf.has(row.chapter_id)) {
        orderOf.set(row.chapter_id, Number(row.chapter_order));
      }
    }
  }

  if (hasTable(db, 'project_ledger_events')) {
    const rows = db
      .prepare(
        `SELECT chapter_id, chapter_order
         FROM project_ledger_events
         WHERE chapter_id IS NOT NULL AND chapter_order IS NOT NULL
         ORDER BY event_seq DESC`,
      )
      .all() as Array<{ chapter_id: string; chapter_order: number }>;
    for (const row of rows) {
      if (row.chapter_id && !orderOf.has(row.chapter_id)) {
        orderOf.set(row.chapter_id, Number(row.chapter_order));
      }
    }
  }

  return orderOf;
}

function findSurvivingSuccessorValidFromChapterId(
  prior: TemporalFactCleanupRow,
  chapterId: string,
  siblings: readonly TemporalSiblingCandidate[],
  deletedFacts: readonly TemporalFactCleanupRow[],
  chapterOrderMap: ReadonlyMap<string, number>,
): string | null {
  if (siblings.length === 0) return null;

  const priorFrom =
    prior.valid_from_chapter_id === null ? -1 : chapterOrderMap.get(prior.valid_from_chapter_id);
  const deletedOrder = chapterOrderMap.get(chapterId);

  let bestOrdered: { chapterId: string; order: number } | null = null;
  for (const s of siblings) {
    const sOrder = chapterOrderMap.get(s.valid_from_chapter_id);
    if (sOrder === undefined) continue;
    const strictlyAfterDeleted = deletedOrder !== undefined ? sOrder > deletedOrder : true;
    const strictlyAfterPrior =
      priorFrom !== undefined ? sOrder > priorFrom : deletedOrder !== undefined;
    if (!strictlyAfterDeleted || !strictlyAfterPrior) continue;
    if (bestOrdered === null || sOrder < bestOrdered.order) {
      bestOrdered = { chapterId: s.valid_from_chapter_id, order: sOrder };
    }
  }
  if (bestOrdered !== null) {
    return bestOrdered.chapterId;
  }

  // Fallback when canonical chapter order is unavailable for these chapters (e.g. standalone DB):
  // follow explicit deleted-fact lineage (`valid_to_chapter_id` or `supersedes_fact_id`).
  const matchingDeleted = deletedFacts.filter(
    (d) =>
      d.project_id === prior.project_id &&
      d.subject_key === prior.subject_key &&
      d.predicate === prior.predicate &&
      d.fact_kind === prior.fact_kind &&
      d.rating_scope === prior.rating_scope &&
      (d.world_group_id ?? null) === (prior.world_group_id ?? null),
  );
  const deletedIds = new Set(matchingDeleted.map((d) => d.fact_id));
  const deletedNextChapters = new Set(
    matchingDeleted
      .map((d) => d.valid_to_chapter_id)
      .filter(
        (cid): cid is string =>
          typeof cid === 'string' &&
          cid.length > 0 &&
          cid !== chapterId &&
          cid !== prior.valid_from_chapter_id,
      ),
  );
  const directSuccessor = siblings.find(
    (s) =>
      deletedNextChapters.has(s.valid_from_chapter_id) ||
      (s.supersedes_fact_id !== null && deletedIds.has(s.supersedes_fact_id)),
  );
  return directSuccessor ? directSuccessor.valid_from_chapter_id : null;
}

/**
 * Clean chapter-scoped rows inside `<projectDir>/.closure/project.sqlite` WITHOUT lazily creating
 * the database when absent on disk.
 */
export function cleanChapterDerivedStateInProjectSqlite(
  projectPath: string,
  chapterId: string,
  sectionRelPaths: readonly string[],
): number {
  const dbPath = resolveProjectSqlitePath(projectPath);
  if (!isProjectSqliteDatabaseOpen(projectPath) && !fs.existsSync(dbPath)) {
    return cleanChapterScopedHindsightRows(projectPath, chapterId);
  }
  const db = openProjectSqliteDatabase(projectPath);
  const normalizedRels = [
    ...new Set(
      [...sectionRelPaths, `chapters/${chapterId}.md`]
        .map((p) => p.replace(/\\/g, '/').replace(/^\/+/, ''))
        .filter(Boolean),
    ),
  ];
  const relJson = JSON.stringify(normalizedRels);
  let totalChanges = 0;

  db.transaction(() => {
    const chapterOrderMap = hasTable(db, 'project_temporal_facts')
      ? buildChapterOrderMapForTemporalCleanup(db, projectPath)
      : new Map<string, number>();

    if (hasTable(db, 'derived_index_chunks')) {
      totalChanges += db
        .prepare(
          'DELETE FROM derived_index_chunks WHERE chapter_id = ? OR file_rel_path IN (SELECT value FROM json_each(?))',
        )
        .run(chapterId, relJson).changes;
    }
    if (hasTable(db, 'derived_index_files')) {
      totalChanges += db
        .prepare(
          'DELETE FROM derived_index_files WHERE chapter_id = ? OR file_rel_path IN (SELECT value FROM json_each(?))',
        )
        .run(chapterId, relJson).changes;
    }
    if (hasTable(db, 'project_chapter_archives')) {
      totalChanges += db
        .prepare('DELETE FROM project_chapter_archives WHERE chapter_id = ?')
        .run(chapterId).changes;
    }
    if (hasTable(db, 'project_temporal_facts')) {
      const deletedFacts = db
        .prepare(
          `SELECT fact_id, project_id, world_group_id, subject_key, predicate, fact_kind,
                  valid_from_chapter_id, valid_to_chapter_id, status, supersedes_fact_id,
                  rating_scope, created_at_ms
           FROM project_temporal_facts
           WHERE source_chapter_id = ? OR valid_from_chapter_id = ?`,
        )
        .all(chapterId, chapterId) as TemporalFactCleanupRow[];

      // Step 1: Delete ONLY facts authored by or starting at the deleted chapter.
      totalChanges += db
        .prepare(
          `DELETE FROM project_temporal_facts
           WHERE source_chapter_id = ? OR valid_from_chapter_id = ?`,
        )
        .run(chapterId, chapterId).changes;

      // Step 2: Reopen or re-stitch earlier surviving facts whose valid interval ended at this chapter.
      const boundedPriors = db
        .prepare(
          `SELECT fact_id, project_id, world_group_id, subject_key, predicate, fact_kind,
                  valid_from_chapter_id, valid_to_chapter_id, status, supersedes_fact_id,
                  rating_scope, created_at_ms
           FROM project_temporal_facts
           WHERE valid_to_chapter_id = ?`,
        )
        .all(chapterId) as TemporalFactCleanupRow[];

      if (boundedPriors.length > 0) {
        const nowMs = Date.now();
        const selectSiblingsStmt = db.prepare(
          `SELECT fact_id, valid_from_chapter_id, supersedes_fact_id, created_at_ms
           FROM project_temporal_facts
           WHERE project_id = ?
             AND subject_key = ?
             AND predicate = ?
             AND fact_kind = ?
             AND rating_scope = ?
             AND world_group_id IS ?
             AND fact_id != ?
             AND status IN ('confirmed', 'superseded')
             AND valid_from_chapter_id IS NOT NULL
           ORDER BY created_at_ms ASC, fact_id ASC`,
        );
        const stitchPriorStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET valid_to_chapter_id = ?,
               updated_at_ms = ?
           WHERE fact_id = ?`,
        );
        const reopenPriorStmt = db.prepare(
          `UPDATE project_temporal_facts
           SET valid_to_chapter_id = NULL,
               status = CASE WHEN status = 'superseded' THEN 'confirmed' ELSE status END,
               updated_at_ms = ?
           WHERE fact_id = ?`,
        );

        for (const prior of boundedPriors) {
          const siblings = selectSiblingsStmt.all(
            prior.project_id,
            prior.subject_key,
            prior.predicate,
            prior.fact_kind,
            prior.rating_scope,
            prior.world_group_id,
            prior.fact_id,
          ) as TemporalSiblingCandidate[];

          const nextValidFrom = findSurvivingSuccessorValidFromChapterId(
            prior,
            chapterId,
            siblings,
            deletedFacts,
            chapterOrderMap,
          );

          if (nextValidFrom !== null) {
            totalChanges += stitchPriorStmt.run(nextValidFrom, nowMs, prior.fact_id).changes;
          } else {
            totalChanges += reopenPriorStmt.run(nowMs, prior.fact_id).changes;
          }
        }
      }
    }
    if (hasTable(db, 'project_knowledge_events')) {
      totalChanges += db
        .prepare('DELETE FROM project_knowledge_events WHERE source_chapter_id = ?')
        .run(chapterId).changes;
    }
    if (hasTable(db, 'project_story_graph_edges')) {
      totalChanges += db
        .prepare('DELETE FROM project_story_graph_edges WHERE chapter_id = ?')
        .run(chapterId).changes;
    }
    if (hasTable(db, 'project_foreshadow_items')) {
      totalChanges += db
        .prepare('DELETE FROM project_foreshadow_items WHERE planted_chapter_id = ?')
        .run(chapterId).changes;
      totalChanges += db
        .prepare(
          `UPDATE project_foreshadow_items
           SET resolved_chapter_id = NULL,
               resolved_chapter_order = NULL,
               status = CASE WHEN status = 'resolved' THEN 'planted' ELSE status END
           WHERE resolved_chapter_id = ?`,
        )
        .run(chapterId).changes;
    }
  })();

  return totalChanges + cleanChapterScopedHindsightRows(projectPath, chapterId);
}

/**
 * Clean chapter-scoped rows inside `<projectDir>/.closure/hindsight.sqlite` WITHOUT
 * lazily creating the DB file when absent on disk, and strictly skipping `00000` sandbox.
 */
function cleanChapterScopedHindsightRows(projectPath: string, chapterId: string): number {
  if (!projectPath || !projectPath.trim() || !chapterId || !chapterId.trim()) return 0;
  if (isShowcaseSandboxTarget(projectPath)) return 0;
  const dbPath = resolveProjectHindsightDbPath(projectPath);
  if (!isProjectHindsightDbOpen(projectPath) && !fs.existsSync(dbPath)) {
    return 0;
  }
  const db = openProjectHindsightDb(projectPath);
  let changes = 0;
  const dirtyPairs = new Map<
    string,
    { modelKey: HindsightMentalModelKey; ratingScope: HindsightRatingScope }
  >();
  const addDirty = (modelKey: HindsightMentalModelKey, ratingScope: HindsightRatingScope) => {
    dirtyPairs.set(`${modelKey}::${ratingScope}`, { modelKey, ratingScope });
  };

  db.transaction(() => {
    const deletedUnitIds = new Set<string>();
    if (hasTable(db, 'hs_memory_units')) {
      const targetUnits = db
        .prepare(
          "SELECT unit_id, domain, source, rating_scope FROM hs_memory_units WHERE scope = 'chapter' AND chapter_id = ?",
        )
        .all(chapterId) as Array<{
        unit_id: string;
        domain: HindsightDomain;
        source: HindsightSource;
        rating_scope: HindsightRatingScope;
      }>;
      for (const u of targetUnits) {
        deletedUnitIds.add(u.unit_id);
        for (const mk of mapDomainToMentalModelKeys(u.domain, u.source)) {
          addDirty(mk, u.rating_scope);
        }
      }
    }

    if (hasTable(db, 'hs_directives')) {
      const targetDirs = db
        .prepare(
          "SELECT domain, source, rating_scope FROM hs_directives WHERE scope = 'chapter' AND chapter_id = ?",
        )
        .all(chapterId) as Array<{
        domain: HindsightDomain;
        source: HindsightSource;
        rating_scope: HindsightRatingScope;
      }>;
      for (const d of targetDirs) {
        for (const mk of mapDomainToMentalModelKeys(d.domain, d.source)) {
          addDirty(mk, d.rating_scope);
        }
      }
    }

    if (deletedUnitIds.size > 0 && hasTable(db, 'hs_mental_models')) {
      const allModels = db.prepare('SELECT * FROM hs_mental_models').all() as HsMentalModelRow[];
      for (const model of allModels) {
        const basedOn = safeParseStringArray(model.based_on_unit_ids_json);
        if (basedOn.some((id) => deletedUnitIds.has(id))) {
          addDirty(model.model_key, model.rating_scope);
        }
      }
    }

    if (hasTable(db, 'hs_directives')) {
      changes += db
        .prepare("DELETE FROM hs_directives WHERE scope = 'chapter' AND chapter_id = ?")
        .run(chapterId).changes;
    }
    if (hasTable(db, 'hs_memory_units')) {
      changes += db
        .prepare("DELETE FROM hs_memory_units WHERE scope = 'chapter' AND chapter_id = ?")
        .run(chapterId).changes;
    }

    if (dirtyPairs.size > 0 && hasTable(db, 'hs_mental_models')) {
      const byScope = new Map<HindsightRatingScope, HindsightMentalModelKey[]>();
      for (const pair of dirtyPairs.values()) {
        const list = byScope.get(pair.ratingScope);
        if (list) list.push(pair.modelKey);
        else byScope.set(pair.ratingScope, [pair.modelKey]);
      }
      for (const [scope, keys] of byScope.entries()) {
        markMentalModelsDirty(db, keys, scope);
      }
    }
  })();

  if (dirtyPairs.size > 0 && hasTable(db, 'hs_mental_models')) {
    for (const pair of dirtyPairs.values()) {
      reflectMentalModelsInDb(db, {
        modelKeys: [pair.modelKey],
        ratingScopes: [pair.ratingScope],
        forceRebuild: true,
      });
    }
  }

  return changes;
}

/**
 * Safely close and optionally remove `<projectDir>/.closure/hindsight.sqlite` (plus WAL/SHM)
 * when a project is deleted. Never lazily creates a DB and Fail-Closes on `00000` sandbox.
 */
export function cleanProjectHindsightDatabase(
  projectPath: string,
  options: { removeFiles?: boolean } = {},
): { closed: boolean; removedFiles: string[] } {
  assertNotShowcaseSandboxWrite(projectPath);
  const wasOpen = isProjectHindsightDbOpen(projectPath);
  closeProjectHindsightDb(projectPath);
  const removedFiles: string[] = [];

  if (options.removeFiles !== false) {
    const basePath = resolveProjectHindsightDbPath(projectPath);
    for (const candidate of [basePath, `${basePath}-wal`, `${basePath}-shm`]) {
      try {
        if (fs.existsSync(candidate)) {
          fs.rmSync(candidate, { force: true });
          removedFiles.push(candidate);
        }
      } catch {
        // Ignore transient cleanup failures after handle release.
      }
    }
  }

  return { closed: wasOpen, removedFiles };
}
