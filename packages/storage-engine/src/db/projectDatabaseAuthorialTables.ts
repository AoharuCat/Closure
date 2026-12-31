import type Database from 'better-sqlite3';
import {
  DEPICTION_EXPOSURE_DDL,
  migrateLegacyProjectIdForDepictionExposure,
} from './depictionExposureRepository';
import {
  MACRO_REVIEW_DDL,
  migrateLegacyProjectIdForMacroReviews,
  migrateLegacyVolumeRetrospectivesToMacroReviews,
  resetMacroReviewDerivedColumns,
} from './macroReviewRepository';
import { EPISTEMIC_BELIEF_VECTORS_DDL } from './epistemicDistortedVectorIndex';
import { VECTOR_SPACE_ALIASES_DDL } from './vectorSpaceProbe';

export const LEGACY_PROJECT_ID_MIGRATION_TABLES = [
  'derived_index_generations',
  'derived_index_files',
  'derived_index_chunks',
  'epistemic_belief_vectors',
  'project_setting_links',
  'project_graph_nodes',
  'project_graph_edges',
  'project_ledger_entries',
  'project_visual_configs',
  'project_chapter_archives',
  'project_ledger_events',
  'project_temporal_facts',
  'project_knowledge_events',
  'project_foreshadow_items',
  'project_story_graph_edges',
  'chapter_derivation_state',
] as const;

export const AUTHORIAL_DERIVED_RESET_TABLES = [
  'project_depiction_exposure',
  'project_macro_review_chunks',
  'epistemic_belief_vectors',
  'vector_space_aliases',
] as const;

export function initAuthorialProjectTables(db: Database.Database): void {
  db.exec(EPISTEMIC_BELIEF_VECTORS_DDL);
  db.exec(VECTOR_SPACE_ALIASES_DDL);
  db.exec(DEPICTION_EXPOSURE_DDL);
  db.exec(MACRO_REVIEW_DDL);
  migrateLegacyVolumeRetrospectivesToMacroReviews(db);
}

export function migrateLegacyProjectIdForAuthorialTables(
  db: Database.Database,
  targetId: string,
  legacyId: string,
): number {
  let migrated = 0;
  const retroExists = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_volume_retrospectives' LIMIT 1",
    )
    .get();
  if (retroExists) {
    migrated += db
      .prepare(
        'UPDATE OR IGNORE project_volume_retrospectives SET project_id = ? WHERE project_id = ?',
      )
      .run(targetId, legacyId).changes;
  }
  migrated += migrateLegacyProjectIdForDepictionExposure(db, targetId, legacyId);
  migrated += migrateLegacyProjectIdForMacroReviews(db, targetId, legacyId);
  return migrated;
}

export function resetAuthorialMacroReviewDerivedState(db: Database.Database): number {
  return resetMacroReviewDerivedColumns(db).deletedChunks;
}
