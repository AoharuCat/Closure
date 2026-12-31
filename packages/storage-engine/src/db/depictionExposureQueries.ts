import type Database from 'better-sqlite3';
import {
  DEFAULT_DEPICTION_COOLDOWN_CHAPTERS,
  DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS,
  DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS,
} from '@closure/shared-contracts';
import type {
  DepictionExposureContextEntry,
  DepictionExposureContextResult,
  DepictionExposureRecord,
  QueryDepictionExposureInput,
} from './depictionExposureRepository';

export const DEPICTION_SCANNED_SENTINEL_ENTITY_ID = '__scanned__';
export const DEPICTION_SCANNED_SENTINEL_FACET_ID = '__scanned__';
export const DEPICTION_SCANNED_SENTINEL_FACET_KIND = 'scanned_marker' as const;

export function upsertChapterDepictionExposures(
  db: Database.Database,
  records: readonly DepictionExposureRecord[],
): number {
  if (records.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO project_depiction_exposure (
       project_id, chapter_id, entity_id, facet_id, facet_kind, pov_track,
       in_story_time_anchor, is_flashback, excerpt, source_content_hash, rating_scope, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, chapter_id, entity_id, facet_id, rating_scope) DO UPDATE SET
       facet_kind = excluded.facet_kind, pov_track = excluded.pov_track,
       in_story_time_anchor = excluded.in_story_time_anchor, is_flashback = excluded.is_flashback,
       excerpt = excluded.excerpt, source_content_hash = excluded.source_content_hash, updated_at_ms = excluded.updated_at_ms`,
  );
  let written = 0;
  db.transaction(() => {
    for (const r of records) {
      written += stmt.run(
        r.projectId,
        r.chapterId,
        r.entityId,
        r.facetId,
        r.facetKind,
        r.povTrack,
        r.inStoryTimeAnchor,
        r.isFlashback ? 1 : 0,
        r.excerpt,
        r.sourceContentHash,
        r.ratingScope,
        r.updatedAtMs,
      ).changes;
    }
  })();
  return written;
}

export function deleteDepictionExposuresForChapter(
  db: Database.Database,
  projectId: string,
  chapterId: string,
): number {
  return db
    .prepare('DELETE FROM project_depiction_exposure WHERE project_id = ? AND chapter_id = ?')
    .run(projectId, chapterId).changes;
}

export function replaceChapterDepictionExposures(
  db: Database.Database,
  projectId: string,
  chapterId: string,
  records: readonly DepictionExposureRecord[],
): number {
  let written = 0;
  db.transaction(() => {
    deleteDepictionExposuresForChapter(db, projectId, chapterId);
    written = upsertChapterDepictionExposures(db, records);
  })();
  return written;
}

export function migrateLegacyProjectIdForDepictionExposure(
  db: Database.Database,
  targetId: string,
  legacyId: string,
): number {
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_depiction_exposure' LIMIT 1",
    )
    .get();
  if (!exists) return 0;
  return db
    .prepare('UPDATE OR IGNORE project_depiction_exposure SET project_id = ? WHERE project_id = ?')
    .run(targetId, legacyId).changes;
}

interface ExposureDbRow {
  chapter_id: string;
  entity_id: string;
  facet_id: string;
  facet_kind: string;
  pov_track: string;
  in_story_time_anchor: string;
  excerpt: string;
}

/** Dynamic narrative-order freshness query enforcing !allowAdult, POV isolation, and horizon truncation. */
export function queryChapterDepictionExposureContext(
  db: Database.Database,
  input: QueryDepictionExposureInput,
): DepictionExposureContextResult {
  const adultSet = new Set(input.adultChapterIds ?? []);
  const mappedOrd = input.narrativeOrderMap[input.chapterId];
  const isPosInt = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1;
  const targetOrd = isPosInt(mappedOrd)
    ? mappedOrd
    : isPosInt(input.targetChapterOrdinal)
      ? input.targetChapterOrdinal
      : undefined;
  const maxOrd =
    typeof input.horizonMaxOrdinal === 'number'
      ? typeof targetOrd === 'number'
        ? Math.min(input.horizonMaxOrdinal, targetOrd - 1)
        : input.horizonMaxOrdinal
      : typeof targetOrd === 'number'
        ? targetOrd - 1
        : Number.POSITIVE_INFINITY;

  let maxKnownOrdinal = 0;
  for (const ord of Object.values(input.narrativeOrderMap)) {
    if (Number.isFinite(ord) && ord > maxKnownOrdinal) maxKnownOrdinal = ord;
  }
  const eligibleChapters: string[] = [];
  const allVisibleChapters: string[] = [];
  for (const [chId, ord] of Object.entries(input.narrativeOrderMap)) {
    if (!input.allowAdult && adultSet.has(chId)) continue;
    if (chId !== input.chapterId) allVisibleChapters.push(chId);
    if (chId !== input.chapterId && ord <= maxOrd) eligibleChapters.push(chId);
  }

  const scopeClause = input.allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  const indexedRows = allVisibleChapters.length
    ? (db
        .prepare(
          `SELECT DISTINCT chapter_id FROM project_depiction_exposure
         WHERE project_id = ? AND ${scopeClause} AND chapter_id IN (SELECT value FROM json_each(?))`,
        )
        .all(input.projectId, JSON.stringify(allVisibleChapters)) as Array<{ chapter_id: string }>)
    : [];

  const backfillProgress = { done: indexedRows.length, total: allVisibleChapters.length };
  const cooldown = input.cooldownChapters ?? DEFAULT_DEPICTION_COOLDOWN_CHAPTERS;
  const regularFading = input.regularFadingChapters ?? DEFAULT_DEPICTION_FADING_REGULAR_CHAPTERS;
  const minorFading = input.minorFadingChapters ?? DEFAULT_DEPICTION_FADING_MINOR_CHAPTERS;
  const minorSet = new Set(input.minorEntityIds ?? []);
  const refOrd =
    typeof targetOrd === 'number'
      ? targetOrd
      : typeof input.horizonMaxOrdinal === 'number'
        ? input.horizonMaxOrdinal + 1
        : maxKnownOrdinal + 1;

  const latestByFacet = new Map<string, { ord: number; row: ExposureDbRow }>();
  if (eligibleChapters.length > 0 && input.onStageEntityIds.length > 0) {
    const rows = db
      .prepare(
        `SELECT chapter_id, entity_id, facet_id, facet_kind, pov_track, in_story_time_anchor, excerpt
       FROM project_depiction_exposure
       WHERE project_id = ? AND ${scopeClause} AND is_flashback = 0
         AND entity_id != ?
         AND entity_id IN (SELECT value FROM json_each(?))
         AND chapter_id IN (SELECT value FROM json_each(?))`,
      )
      .all(
        input.projectId,
        DEPICTION_SCANNED_SENTINEL_ENTITY_ID,
        JSON.stringify(input.onStageEntityIds),
        JSON.stringify(eligibleChapters),
      ) as ExposureDbRow[];

    for (const row of rows) {
      if (
        row.entity_id === DEPICTION_SCANNED_SENTINEL_ENTITY_ID ||
        row.entity_id.startsWith('indulgence:')
      )
        continue;
      const ord = input.narrativeOrderMap[row.chapter_id];
      if (typeof ord !== 'number') continue;
      const key = `${row.entity_id}\0${row.facet_id}`;
      const prev = latestByFacet.get(key);
      if (!prev || ord > prev.ord) latestByFacet.set(key, { ord, row });
    }
  }

  const entries: DepictionExposureContextEntry[] = [];
  const emittedKeys = new Set<string>();
  for (const [key, { ord, row }] of latestByFacet.entries()) {
    emittedKeys.add(key);
    const distance = Math.max(0, refOrd - ord);
    const fadingThreshold = minorSet.has(row.entity_id) ? minorFading : regularFading;
    entries.push({
      entityId: row.entity_id,
      facetId: row.facet_id,
      facetKind: row.facet_kind,
      state: distance >= fadingThreshold ? 'fading' : 'fresh',
      inCooldown: distance <= cooldown,
      narrativeDistance: distance,
      lastChapterId: row.chapter_id,
      lastExcerpt: row.excerpt,
      povTrack: row.pov_track,
      inStoryTimeAnchor: row.in_story_time_anchor,
    });
  }
  for (const entityId of input.onStageEntityIds) {
    for (const expected of input.expectedFacetsByEntity?.[entityId] ?? []) {
      if (emittedKeys.has(`${entityId}\0${expected.facetId}`)) continue;
      entries.push({
        entityId,
        facetId: expected.facetId,
        facetKind: expected.facetKind,
        state: 'unestablished',
        inCooldown: false,
        narrativeDistance: Number.POSITIVE_INFINITY,
      });
    }
  }

  const indulgenceRecentHits: Record<string, number[]> = {};
  if ((input.povKind ?? 'author') === 'author' && eligibleChapters.length > 0) {
    const indRows = db
      .prepare(
        `SELECT DISTINCT entity_id, chapter_id FROM project_depiction_exposure
       WHERE project_id = ? AND ${scopeClause} AND is_flashback = 0
         AND entity_id LIKE 'indulgence:%' AND chapter_id IN (SELECT value FROM json_each(?))`,
      )
      .all(input.projectId, JSON.stringify(eligibleChapters)) as Array<{
      entity_id: string;
      chapter_id: string;
    }>;
    for (const row of indRows) {
      const ord = input.narrativeOrderMap[row.chapter_id];
      const id = row.entity_id.slice('indulgence:'.length);
      if (typeof ord !== 'number' || !id) continue;
      const list = indulgenceRecentHits[id] ?? [];
      if (!list.includes(ord)) list.push(ord);
      indulgenceRecentHits[id] = list;
    }
    for (const id of Object.keys(indulgenceRecentHits))
      indulgenceRecentHits[id]!.sort((a, b) => a - b);
  }

  return { backfillProgress, entries, indulgenceRecentHits, referenceOrdinal: refOrd };
}

interface RawDepictionExposureDbRow {
  project_id: string;
  chapter_id: string;
  entity_id: string;
  facet_id: string;
  facet_kind: string;
  pov_track: string;
  in_story_time_anchor: string;
  is_flashback: number;
  excerpt: string;
  source_content_hash: string;
  rating_scope: string;
  updated_at_ms: number;
}

export function listProjectDepictionExposureRows(
  db: Database.Database,
  input: {
    readonly projectId: string;
    readonly allowAdult: boolean;
    readonly entityId?: string;
    readonly chapterId?: string;
    readonly facetKind?: string;
  },
): DepictionExposureRecord[] {
  const clauses = ['project_id = ?', 'entity_id != ?'];
  const params: unknown[] = [input.projectId, DEPICTION_SCANNED_SENTINEL_ENTITY_ID];
  if (!input.allowAdult) clauses.push("rating_scope = 'general'");
  if (input.entityId) {
    clauses.push('entity_id = ?');
    params.push(input.entityId);
  }
  if (input.chapterId) {
    clauses.push('chapter_id = ?');
    params.push(input.chapterId);
  }
  if (input.facetKind) {
    clauses.push('facet_kind = ?');
    params.push(input.facetKind);
  }
  const rows = db
    .prepare(
      `SELECT project_id, chapter_id, entity_id, facet_id, facet_kind, pov_track,
              in_story_time_anchor, is_flashback, excerpt, source_content_hash, rating_scope, updated_at_ms
       FROM project_depiction_exposure
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at_ms DESC, entity_id ASC, facet_id ASC`,
    )
    .all(...params) as RawDepictionExposureDbRow[];
  return rows.map((r) => ({
    projectId: r.project_id,
    chapterId: r.chapter_id,
    entityId: r.entity_id,
    facetId: r.facet_id,
    facetKind: r.facet_kind as DepictionExposureRecord['facetKind'],
    povTrack: r.pov_track,
    inStoryTimeAnchor: r.in_story_time_anchor,
    isFlashback: r.is_flashback === 1,
    excerpt: r.excerpt,
    sourceContentHash: r.source_content_hash,
    ratingScope: r.rating_scope === 'adult_only' ? 'adult_only' : 'general',
    updatedAtMs: r.updated_at_ms,
  }));
}

export function countIndexedDepictionChapters(
  db: Database.Database,
  input: {
    readonly projectId: string;
    readonly allowAdult: boolean;
    readonly visibleChapterIds?: readonly string[];
  },
): number {
  const scopeClause = input.allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  if (input.visibleChapterIds) {
    if (input.visibleChapterIds.length === 0) return 0;
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT chapter_id) AS cnt FROM project_depiction_exposure
         WHERE project_id = ? AND ${scopeClause}
           AND chapter_id IN (SELECT value FROM json_each(?))`,
      )
      .get(input.projectId, JSON.stringify(input.visibleChapterIds)) as
      | { cnt?: number }
      | undefined;
    return typeof row?.cnt === 'number' ? row.cnt : 0;
  }
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT chapter_id) AS cnt FROM project_depiction_exposure
       WHERE project_id = ? AND ${scopeClause}`,
    )
    .get(input.projectId) as { cnt?: number } | undefined;
  return typeof row?.cnt === 'number' ? row.cnt : 0;
}

export function deleteProjectDepictionExposures(
  db: Database.Database,
  input: {
    readonly projectId: string;
    readonly allowAdult: boolean;
    readonly clearAll?: boolean;
    readonly entityId?: string;
    readonly facetId?: string;
    readonly chapterId?: string;
    readonly excludedChapterIds?: readonly string[];
    readonly excludedEntityIds?: readonly string[];
  },
): number {
  const clauses = ['project_id = ?', 'entity_id != ?'];
  const params: unknown[] = [input.projectId, DEPICTION_SCANNED_SENTINEL_ENTITY_ID];
  if (!input.allowAdult) {
    clauses.push("rating_scope = 'general'");
    if (input.excludedChapterIds?.length) {
      clauses.push('chapter_id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(input.excludedChapterIds));
    }
    if (input.excludedEntityIds?.length) {
      clauses.push('entity_id NOT IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify(input.excludedEntityIds));
    }
  }
  if (!input.clearAll) {
    if (input.entityId) {
      clauses.push('entity_id = ?');
      params.push(input.entityId);
    }
    if (input.facetId) {
      clauses.push('facet_id = ?');
      params.push(input.facetId);
    }
    if (input.chapterId) {
      clauses.push('chapter_id = ?');
      params.push(input.chapterId);
    }
    if (!input.entityId && !input.facetId && !input.chapterId) return 0;
  }
  return db
    .prepare(`DELETE FROM project_depiction_exposure WHERE ${clauses.join(' AND ')}`)
    .run(...params).changes;
}
