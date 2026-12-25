import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  MacroReviewChunkKind,
  MacroReviewChunkStatus,
  MacroReviewScopeLevel,
  MacroReviewStatus,
  RatingScopeTag,
} from '@closure/shared-contracts';
import type { MacroReviewChunkRecord, MacroReviewRecord } from './macroReviewRepository';

export type MacroReviewDbRow = Record<string, unknown>;

export function rowToMacroReview(row: MacroReviewDbRow): MacroReviewRecord {
  return {
    reviewId: String(row.review_id),
    projectId: String(row.project_id),
    scopeLevel: row.scope_level as MacroReviewScopeLevel,
    targetId: String(row.target_id),
    milestoneIncluded: Number(row.milestone_included) === 1,
    startChapterOrder: Number(row.start_chapter_order),
    endChapterOrder: Number(row.end_chapter_order),
    chapterSetSha256: String(row.chapter_set_sha256),
    ratingScope: (row.rating_scope === 'adult_only' ? 'adult_only' : 'general') as RatingScopeTag,
    status: row.status as MacroReviewStatus,
    stale: Number(row.stale) === 1,
    staleReason: row.stale_reason == null ? null : String(row.stale_reason),
    layer1Json: String(row.layer1_json ?? '{}'),
    layer2Json: row.layer2_json == null ? null : String(row.layer2_json),
    conflictItemsJson: String(row.conflict_items_json ?? '[]'),
    handoffReadonlyFactsJson: String(row.handoff_readonly_facts_json ?? '[]'),
    handoffPendingMandatesJson: String(row.handoff_pending_mandates_json ?? '[]'),
    authorHighlightsJson: String(row.author_highlights_json ?? '[]'),
    approvedMandatesJson: String(row.approved_mandates_json ?? '[]'),
    costEstimateJson: row.cost_estimate_json == null ? null : String(row.cost_estimate_json),
    actualUsageJson: row.actual_usage_json == null ? null : String(row.actual_usage_json),
    modelId: row.model_id == null ? null : String(row.model_id),
    promptVersion: String(row.prompt_version ?? 'v1'),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function rowToChunk(row: MacroReviewDbRow): MacroReviewChunkRecord {
  let chapterIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.chapter_ids_json ?? '[]'));
    if (Array.isArray(parsed))
      chapterIds = parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    chapterIds = [];
  }
  return {
    reviewId: String(row.review_id),
    chunkIndex: Number(row.chunk_index),
    chunkKind: row.chunk_kind as MacroReviewChunkKind,
    chapterIds,
    chunkSha256: String(row.chunk_sha256),
    status: row.status as MacroReviewChunkStatus,
    refusalRescued: Number(row.refusal_rescued) === 1,
    resultJson: row.result_json == null ? null : String(row.result_json),
    errorCode: row.error_code == null ? null : String(row.error_code),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

/** Idempotently migrate legacy `project_volume_retrospectives` into `project_macro_reviews` without duplicates or data loss. */
export function migrateLegacyVolumeRetrospectivesToMacroReviews(db: Database.Database): number {
  if (db.readonly) return 0;
  const legacyExists = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_volume_retrospectives' LIMIT 1",
    )
    .get();
  if (!legacyExists) return 0;

  const rows = db
    .prepare('SELECT * FROM project_volume_retrospectives ORDER BY updated_at_ms DESC')
    .all() as Array<{
    retro_id: string;
    project_id: string;
    volume_id: string;
    volume_index: number;
    start_chapter_order: number;
    end_chapter_order: number;
    rating_scope: RatingScopeTag;
    payload_json: string;
    handoff_prompt: string;
    created_at_ms: number;
    updated_at_ms: number;
  }>;
  if (rows.length === 0) return 0;

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO project_macro_reviews (
       review_id, project_id, scope_level, target_id, milestone_included, start_chapter_order,
       end_chapter_order, chapter_set_sha256, rating_scope, status, stale, stale_reason,
       layer1_json, layer2_json, conflict_items_json, handoff_readonly_facts_json,
       handoff_pending_mandates_json, author_highlights_json, approved_mandates_json,
       prompt_version, created_at_ms, updated_at_ms
     ) VALUES (?, ?, 'volume', ?, 0, ?, ?, ?, ?, 'completed', 0, NULL, ?, NULL, '[]', ?, '[]', '[]', '[]', 'legacy_retro_v1', ?, ?)`,
  );

  let migrated = 0;
  db.transaction(() => {
    for (const row of rows) {
      const sha = createHash('sha256')
        .update(`legacy_retro:${row.retro_id}:${row.payload_json}`, 'utf8')
        .digest('hex');
      const layer1Payload = JSON.stringify({
        legacyRetroId: row.retro_id,
        volumeIndex: row.volume_index,
        legacyPayloadRaw: row.payload_json,
      });
      const handoffFacts = row.handoff_prompt?.trim()
        ? JSON.stringify([
            {
              id: `legacy_${row.retro_id}`,
              code: 'legacy_volume_retrospective_handoff',
              chapterIds: [],
              params: { volumeId: row.volume_id, volumeIndex: row.volume_index },
              summary: row.handoff_prompt.trim(),
            },
          ])
        : '[]';
      migrated += insertStmt.run(
        row.retro_id,
        row.project_id,
        row.volume_id,
        row.start_chapter_order,
        row.end_chapter_order,
        sha,
        row.rating_scope === 'adult_only' ? 'adult_only' : 'general',
        layer1Payload,
        handoffFacts,
        row.created_at_ms,
        row.updated_at_ms,
      ).changes;
    }
  })();
  return migrated;
}

export function migrateLegacyProjectIdForMacroReviews(
  db: Database.Database,
  targetId: string,
  legacyId: string,
): number {
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_macro_reviews' LIMIT 1",
    )
    .get();
  if (!exists) return 0;
  return db
    .prepare('UPDATE OR IGNORE project_macro_reviews SET project_id = ? WHERE project_id = ?')
    .run(targetId, legacyId).changes;
}
