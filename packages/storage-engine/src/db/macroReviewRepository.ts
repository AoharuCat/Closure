import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type {
  MacroReviewChunkKind,
  MacroReviewChunkStatus,
  MacroReviewScopeLevel,
  MacroReviewStatus,
  RatingScopeTag,
} from '@closure/shared-contracts';
import {
  migrateLegacyProjectIdForMacroReviews,
  migrateLegacyVolumeRetrospectivesToMacroReviews,
  rowToChunk,
  rowToMacroReview,
  type MacroReviewDbRow,
} from './macroReviewMappers';

export { migrateLegacyProjectIdForMacroReviews, migrateLegacyVolumeRetrospectivesToMacroReviews };

export const MACRO_REVIEW_DDL = `
  CREATE TABLE IF NOT EXISTS project_macro_reviews (
    review_id                    TEXT PRIMARY KEY,
    project_id                   TEXT NOT NULL,
    scope_level                  TEXT NOT NULL CHECK (scope_level IN ('unit', 'volume')),
    target_id                    TEXT NOT NULL,
    milestone_included           INTEGER NOT NULL DEFAULT 0 CHECK (milestone_included IN (0, 1)),
    start_chapter_order          INTEGER NOT NULL,
    end_chapter_order            INTEGER NOT NULL,
    chapter_set_sha256           TEXT NOT NULL,
    rating_scope                 TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
    status                       TEXT NOT NULL CHECK (status IN ('layer1_ready','running_l2','completed','refused_degraded','failed','cancelled')),
    stale                        INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
    stale_reason                 TEXT,
    layer1_json                  TEXT NOT NULL DEFAULT '{}',
    layer2_json                  TEXT,
    conflict_items_json          TEXT NOT NULL DEFAULT '[]',
    handoff_readonly_facts_json  TEXT NOT NULL DEFAULT '[]',
    handoff_pending_mandates_json TEXT NOT NULL DEFAULT '[]',
    author_highlights_json       TEXT NOT NULL DEFAULT '[]',
    approved_mandates_json       TEXT NOT NULL DEFAULT '[]',
    cost_estimate_json           TEXT,
    actual_usage_json            TEXT,
    model_id                     TEXT,
    prompt_version               TEXT NOT NULL DEFAULT 'v1',
    created_at_ms                INTEGER NOT NULL,
    updated_at_ms                INTEGER NOT NULL,
    UNIQUE (project_id, scope_level, target_id, rating_scope)
  );
  CREATE INDEX IF NOT EXISTS idx_macro_reviews_scope
    ON project_macro_reviews (project_id, scope_level, rating_scope, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_macro_reviews_span
    ON project_macro_reviews (project_id, start_chapter_order, end_chapter_order);

  CREATE TABLE IF NOT EXISTS project_macro_review_chunks (
    review_id        TEXT NOT NULL REFERENCES project_macro_reviews(review_id) ON DELETE CASCADE,
    chunk_index      INTEGER NOT NULL,
    chunk_kind       TEXT NOT NULL CHECK (chunk_kind IN ('unit_full', 'volume_window', 'milestone_slice', 'cliff_deep_dive')),
    chapter_ids_json TEXT NOT NULL,
    chunk_sha256     TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'refused_degraded', 'failed')),
    refusal_rescued  INTEGER NOT NULL DEFAULT 0 CHECK (refusal_rescued IN (0, 1)),
    result_json      TEXT,
    error_code       TEXT,
    updated_at_ms    INTEGER NOT NULL,
    PRIMARY KEY (review_id, chunk_index)
  );
`;

export interface MacroReviewRecord {
  readonly reviewId: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly milestoneIncluded: boolean;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly chapterSetSha256: string;
  readonly ratingScope: RatingScopeTag;
  readonly status: MacroReviewStatus;
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly layer1Json: string;
  readonly layer2Json: string | null;
  readonly conflictItemsJson: string;
  readonly handoffReadonlyFactsJson: string;
  readonly handoffPendingMandatesJson: string;
  readonly authorHighlightsJson: string;
  readonly approvedMandatesJson: string;
  readonly costEstimateJson: string | null;
  readonly actualUsageJson: string | null;
  readonly modelId: string | null;
  readonly promptVersion: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface UpsertMacroReviewInput {
  readonly reviewId?: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly milestoneIncluded?: boolean;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly chapterSetSha256: string;
  readonly ratingScope?: RatingScopeTag;
  readonly status: MacroReviewStatus;
  readonly stale?: boolean;
  readonly staleReason?: string | null;
  readonly layer1Json?: string;
  readonly layer2Json?: string | null;
  readonly conflictItemsJson?: string;
  readonly handoffReadonlyFactsJson?: string;
  readonly handoffPendingMandatesJson?: string;
  readonly authorHighlightsJson?: string;
  readonly approvedMandatesJson?: string;
  readonly costEstimateJson?: string | null;
  readonly actualUsageJson?: string | null;
  readonly modelId?: string | null;
  readonly promptVersion?: string;
  readonly nowMs?: number;
}

export interface MacroReviewChunkRecord {
  readonly reviewId: string;
  readonly chunkIndex: number;
  readonly chunkKind: MacroReviewChunkKind;
  readonly chapterIds: string[];
  readonly chunkSha256: string;
  readonly status: MacroReviewChunkStatus;
  readonly refusalRescued: boolean;
  readonly resultJson: string | null;
  readonly errorCode: string | null;
  readonly updatedAtMs: number;
}

export interface UpsertMacroReviewChunkInput {
  readonly reviewId: string;
  readonly chunkIndex: number;
  readonly chunkKind: MacroReviewChunkKind;
  readonly chapterIds: readonly string[];
  readonly chunkSha256: string;
  readonly status: MacroReviewChunkStatus;
  readonly refusalRescued?: boolean;
  readonly resultJson?: string | null;
  readonly errorCode?: string | null;
  readonly nowMs?: number;
}

export function getMacroReviewById(
  db: Database.Database,
  reviewId: string,
): MacroReviewRecord | null {
  const row = db
    .prepare('SELECT * FROM project_macro_reviews WHERE review_id = ? LIMIT 1')
    .get(reviewId) as MacroReviewDbRow | undefined;
  return row ? rowToMacroReview(row) : null;
}

export function getMacroReviewByTarget(
  db: Database.Database,
  key: {
    readonly projectId: string;
    readonly scopeLevel: MacroReviewScopeLevel;
    readonly targetId: string;
    readonly ratingScope: RatingScopeTag;
  },
): MacroReviewRecord | null {
  const row = db
    .prepare(
      'SELECT * FROM project_macro_reviews WHERE project_id = ? AND scope_level = ? AND target_id = ? AND rating_scope = ? LIMIT 1',
    )
    .get(key.projectId, key.scopeLevel, key.targetId, key.ratingScope) as
    | MacroReviewDbRow
    | undefined;
  return row ? rowToMacroReview(row) : null;
}

export function listMacroReviews(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly scopeLevel?: MacroReviewScopeLevel;
    readonly allowAdult: boolean;
  },
): MacroReviewRecord[] {
  const scopeFilter = options.allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  const rows = options.scopeLevel
    ? (db
        .prepare(
          `SELECT * FROM project_macro_reviews WHERE project_id = ? AND scope_level = ? AND ${scopeFilter} ORDER BY start_chapter_order ASC, updated_at_ms DESC`,
        )
        .all(options.projectId, options.scopeLevel) as MacroReviewDbRow[])
    : (db
        .prepare(
          `SELECT * FROM project_macro_reviews WHERE project_id = ? AND ${scopeFilter} ORDER BY start_chapter_order ASC, updated_at_ms DESC`,
        )
        .all(options.projectId) as MacroReviewDbRow[]);
  return rows.map(rowToMacroReview);
}

export function isMacroReviewFingerprintFresh(
  db: Database.Database,
  key: {
    readonly projectId: string;
    readonly scopeLevel: MacroReviewScopeLevel;
    readonly targetId: string;
    readonly ratingScope: RatingScopeTag;
    readonly chapterSetSha256: string;
  },
): { readonly fresh: boolean; readonly existing: MacroReviewRecord | null } {
  const existing = getMacroReviewByTarget(db, key);
  const fresh = Boolean(
    existing &&
      !existing.stale &&
      existing.chapterSetSha256 === key.chapterSetSha256 &&
      (existing.status === 'completed' || existing.status === 'layer1_ready'),
  );
  return { fresh, existing };
}

/** Upsert a macro review while preserving existing author annotations unless explicitly replaced. */
export function upsertMacroReview(
  db: Database.Database,
  input: UpsertMacroReviewInput,
): MacroReviewRecord {
  const now = input.nowMs ?? Date.now();
  const ratingScope: RatingScopeTag = input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const existing = getMacroReviewByTarget(db, {
    projectId: input.projectId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    ratingScope,
  });
  const reviewId =
    existing?.reviewId ??
    input.reviewId?.trim() ??
    `mr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  db.prepare(
    `INSERT INTO project_macro_reviews (
       review_id, project_id, scope_level, target_id, milestone_included, start_chapter_order,
       end_chapter_order, chapter_set_sha256, rating_scope, status, stale, stale_reason,
       layer1_json, layer2_json, conflict_items_json, handoff_readonly_facts_json,
       handoff_pending_mandates_json, author_highlights_json, approved_mandates_json,
       cost_estimate_json, actual_usage_json, model_id, prompt_version, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, scope_level, target_id, rating_scope) DO UPDATE SET
       milestone_included = excluded.milestone_included, start_chapter_order = excluded.start_chapter_order,
       end_chapter_order = excluded.end_chapter_order, chapter_set_sha256 = excluded.chapter_set_sha256,
       status = excluded.status, stale = excluded.stale, stale_reason = excluded.stale_reason,
       layer1_json = excluded.layer1_json, layer2_json = excluded.layer2_json,
       conflict_items_json = excluded.conflict_items_json, handoff_readonly_facts_json = excluded.handoff_readonly_facts_json,
       handoff_pending_mandates_json = excluded.handoff_pending_mandates_json, author_highlights_json = excluded.author_highlights_json,
       approved_mandates_json = excluded.approved_mandates_json, cost_estimate_json = excluded.cost_estimate_json,
       actual_usage_json = excluded.actual_usage_json, model_id = excluded.model_id,
       prompt_version = excluded.prompt_version, updated_at_ms = excluded.updated_at_ms`,
  ).run(
    reviewId,
    input.projectId,
    input.scopeLevel,
    input.targetId,
    input.milestoneIncluded ? 1 : 0,
    input.startChapterOrder,
    input.endChapterOrder,
    input.chapterSetSha256,
    ratingScope,
    input.status,
    input.stale ? 1 : 0,
    input.staleReason ?? null,
    input.layer1Json ?? '{}',
    input.layer2Json ?? null,
    input.conflictItemsJson ?? '[]',
    input.handoffReadonlyFactsJson ?? '[]',
    input.handoffPendingMandatesJson ?? '[]',
    input.authorHighlightsJson ?? existing?.authorHighlightsJson ?? '[]',
    input.approvedMandatesJson ?? existing?.approvedMandatesJson ?? '[]',
    input.costEstimateJson ?? null,
    input.actualUsageJson ?? null,
    input.modelId ?? null,
    input.promptVersion ?? 'v1',
    existing?.createdAtMs ?? now,
    now,
  );
  return getMacroReviewById(db, reviewId)!;
}

export function upsertMacroReviewChunk(
  db: Database.Database,
  input: UpsertMacroReviewChunkInput,
): MacroReviewChunkRecord {
  const now = input.nowMs ?? Date.now();
  db.prepare(
    `INSERT INTO project_macro_review_chunks (
       review_id, chunk_index, chunk_kind, chapter_ids_json, chunk_sha256,
       status, refusal_rescued, result_json, error_code, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(review_id, chunk_index) DO UPDATE SET
       chunk_kind = excluded.chunk_kind, chapter_ids_json = excluded.chapter_ids_json,
       chunk_sha256 = excluded.chunk_sha256, status = excluded.status,
       refusal_rescued = excluded.refusal_rescued, result_json = excluded.result_json,
       error_code = excluded.error_code, updated_at_ms = excluded.updated_at_ms`,
  ).run(
    input.reviewId,
    input.chunkIndex,
    input.chunkKind,
    JSON.stringify(input.chapterIds),
    input.chunkSha256,
    input.status,
    input.refusalRescued ? 1 : 0,
    input.resultJson ?? null,
    input.errorCode ?? null,
    now,
  );
  return rowToChunk(
    db
      .prepare(
        'SELECT * FROM project_macro_review_chunks WHERE review_id = ? AND chunk_index = ? LIMIT 1',
      )
      .get(input.reviewId, input.chunkIndex) as MacroReviewDbRow,
  );
}

export function listMacroReviewChunks(
  db: Database.Database,
  reviewId: string,
): MacroReviewChunkRecord[] {
  return (
    db
      .prepare(
        'SELECT * FROM project_macro_review_chunks WHERE review_id = ? ORDER BY chunk_index ASC',
      )
      .all(reviewId) as MacroReviewDbRow[]
  ).map(rowToChunk);
}

/** Marks spanning reviews stale without touching author-authored highlights or approved mandates. */
export function markSpanningMacroReviewsStale(
  db: Database.Database,
  projectId: string,
  chapterOrder: number,
  reason: string,
): number {
  return db
    .prepare(
      `UPDATE project_macro_reviews SET stale = 1, stale_reason = ?, updated_at_ms = ?
     WHERE project_id = ? AND start_chapter_order <= ? AND end_chapter_order >= ?`,
    )
    .run(reason, Date.now(), projectId, chapterOrder, chapterOrder).changes;
}

/** Resets derived columns & chunks while preserving `author_highlights_json` and `approved_mandates_json`. */
export function resetMacroReviewDerivedColumns(
  db: Database.Database,
  projectId?: string,
): { readonly resetReviews: number; readonly deletedChunks: number } {
  const reviewTable = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_macro_reviews' LIMIT 1",
    )
    .get();
  if (!reviewTable) return { resetReviews: 0, deletedChunks: 0 };
  const chunkTable = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_macro_review_chunks' LIMIT 1",
    )
    .get();
  const now = Date.now();
  let deletedChunks = 0;
  let resetReviews = 0;

  db.transaction(() => {
    if (chunkTable) {
      deletedChunks = projectId
        ? db
            .prepare(
              'DELETE FROM project_macro_review_chunks WHERE review_id IN (SELECT review_id FROM project_macro_reviews WHERE project_id = ?)',
            )
            .run(projectId).changes
        : db.prepare('DELETE FROM project_macro_review_chunks').run().changes;
    }
    const baseSql = `UPDATE project_macro_reviews
      SET status = 'layer1_ready', stale = 1, stale_reason = 'derived_reset', layer1_json = '{}',
          layer2_json = NULL, conflict_items_json = '[]', handoff_readonly_facts_json = '[]',
          handoff_pending_mandates_json = '[]', cost_estimate_json = NULL, actual_usage_json = NULL, updated_at_ms = ?`;
    resetReviews = projectId
      ? db.prepare(`${baseSql} WHERE project_id = ?`).run(now, projectId).changes
      : db.prepare(baseSql).run(now).changes;
  })();
  return { resetReviews, deletedChunks };
}
