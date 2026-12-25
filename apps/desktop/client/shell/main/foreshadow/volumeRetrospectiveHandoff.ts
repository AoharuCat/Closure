import path from 'node:path';
import type Database from 'better-sqlite3';
import type { EffectiveRatingTrack, MacroAutoFact, RatingScope } from '@closure/shared-contracts';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  appendLedgerEvent,
  resolveAllowedRatingScopes,
} from '@closure/storage-engine/db/projectLedgerEvents';
import {
  getMacroReviewByTarget,
  listMacroReviews,
  upsertMacroReview,
  type MacroReviewRecord,
} from '@closure/storage-engine/db/macroReviewRepository';
import { loadProject } from '../sync';
import type {
  NextVolumeOpeningContext,
  VolumeRetrospectivePayload,
  VolumeRetrospectiveRecord,
} from './volumeRetrospectiveEngine';
import {
  extractLegacyRecordFromMacro,
  safeParse,
  splicePromptSection,
} from './volumeRetrospectiveLegacy';

export function getVolumeRetrospectiveFromMacroDb(
  db: Database.Database,
  options: {
    readonly projectIds: readonly string[];
    readonly volumeId: string;
    readonly allowAdult: boolean;
  },
): VolumeRetrospectiveRecord | null {
  const scopes: readonly RatingScope[] = options.allowAdult
    ? ['adult_only', 'general']
    : ['general'];
  for (const pid of options.projectIds) {
    for (const ratingScope of scopes) {
      const rec = getMacroReviewByTarget(db, {
        projectId: pid,
        scopeLevel: 'volume',
        targetId: options.volumeId,
        ratingScope,
      });
      if (rec) return extractLegacyRecordFromMacro(rec);
    }
  }
  return null;
}

export function updateVolumeRetrospectiveNotesInMacroDb(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly volumeId: string;
    readonly targetScopes: readonly RatingScope[];
    readonly authorHighlights?: readonly string[];
    readonly nextVolumeMandates?: readonly string[];
  },
): VolumeRetrospectiveRecord | null {
  let rec: MacroReviewRecord | null = null;
  for (const scope of options.targetScopes) {
    rec = getMacroReviewByTarget(db, {
      projectId: options.projectId,
      scopeLevel: 'volume',
      targetId: options.volumeId,
      ratingScope: scope,
    });
    if (rec) break;
  }
  if (!rec) return null;
  const current = extractLegacyRecordFromMacro(rec);
  if (!current) return null;
  const nextHighlights =
    options.authorHighlights !== undefined
      ? options.authorHighlights.map((s) => s.trim()).filter(Boolean)
      : [...current.payload.authorHighlights];
  const nextMandates =
    options.nextVolumeMandates !== undefined
      ? options.nextVolumeMandates.map((s) => s.trim()).filter(Boolean)
      : [...current.payload.nextVolumeMandates];
  const nextPayload: VolumeRetrospectivePayload = {
    ...current.payload,
    authorHighlights: nextHighlights,
    nextVolumeMandates: nextMandates,
  };
  const nextPrompt = splicePromptSection(
    splicePromptSection(current.handoffPrompt, 'author_highlights', nextHighlights),
    'next_volume_mandates',
    nextMandates,
  );
  const layer1 = {
    ...safeParse<Record<string, unknown>>(rec.layer1Json, {}),
    legacyPayload: nextPayload,
    handoffPrompt: nextPrompt,
  };
  const facts = safeParse<MacroAutoFact[]>(rec.handoffReadonlyFactsJson, []).filter(
    (f) => f.code !== 'volume_retrospective_handoff',
  );
  facts.unshift({
    id: 'volume_retrospective_handoff',
    code: 'volume_retrospective_handoff',
    chapterIds: [],
    params: { volumeId: current.volumeId, volumeIndex: current.volumeIndex },
    summary: nextPrompt,
  });
  const now = Date.now();
  const saved = db.transaction(() => {
    const out = upsertMacroReview(db, {
      reviewId: rec!.reviewId,
      projectId: rec!.projectId,
      scopeLevel: rec!.scopeLevel,
      targetId: rec!.targetId,
      milestoneIncluded: rec!.milestoneIncluded,
      startChapterOrder: rec!.startChapterOrder,
      endChapterOrder: rec!.endChapterOrder,
      chapterSetSha256: rec!.chapterSetSha256,
      ratingScope: rec!.ratingScope,
      status: rec!.status,
      stale: rec!.stale,
      staleReason: rec!.staleReason,
      layer1Json: JSON.stringify(layer1),
      layer2Json: rec!.layer2Json,
      conflictItemsJson: rec!.conflictItemsJson,
      handoffReadonlyFactsJson: JSON.stringify(facts),
      handoffPendingMandatesJson: rec!.handoffPendingMandatesJson,
      authorHighlightsJson: JSON.stringify(nextHighlights),
      approvedMandatesJson: JSON.stringify(nextMandates),
      costEstimateJson: rec!.costEstimateJson,
      actualUsageJson: rec!.actualUsageJson,
      modelId: rec!.modelId,
      promptVersion: rec!.promptVersion,
      nowMs: now,
    });
    appendLedgerEvent(db, {
      projectId: options.projectId,
      entityKind: 'volume_retrospective',
      entityId: out.reviewId,
      chapterOrder: out.endChapterOrder,
      actor: 'author',
      opType: 'volume_retrospective.update_notes',
      ratingScope: out.ratingScope,
      payload: {
        volumeId: current.volumeId,
        authorHighlights: nextHighlights,
        nextVolumeMandates: nextMandates,
      },
      createdAtMs: now,
    });
    return out;
  })();
  return {
    ...current,
    payload: nextPayload,
    handoffPrompt: nextPrompt,
    updatedAtMs: saved.updatedAtMs,
  };
}

/** Load preceding volume carry-over pack from `project_macro_reviews` respecting dual-track `ratingScope`. */
export function loadNextVolumeOpeningContext(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly nextVolumeIndex: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): NextVolumeOpeningContext | null {
  if (options.nextVolumeIndex <= 1) return null;
  const allowAdult = resolveAllowedRatingScopes(options).includes('adult_only');
  const candidates = listMacroReviews(db, {
    projectId: options.projectId,
    scopeLevel: 'volume',
    allowAdult,
  })
    .map(extractLegacyRecordFromMacro)
    .filter((r): r is VolumeRetrospectiveRecord =>
      Boolean(r && r.volumeIndex < options.nextVolumeIndex),
    )
    .sort((a, b) => b.volumeIndex - a.volumeIndex || b.updatedAtMs - a.updatedAtMs);
  const pick = candidates[0];
  if (!pick) return null;
  return {
    sourceVolumeId: pick.volumeId,
    sourceVolumeIndex: pick.volumeIndex,
    targetVolumeIndex: options.nextVolumeIndex,
    ratingScope: pick.ratingScope,
    carryOverForeshadowIds: pick.payload.unresolvedForeshadows.map((f) => f.itemId),
    carryOverInfoGapIds: pick.payload.unresolvedInfoGaps.map((f) => f.itemId),
    handoffPrompt: pick.handoffPrompt,
    payload: pick.payload,
  };
}

function resolveTargetVolumeIndexFromProjectDoc(
  doc: Record<string, any> | null | undefined,
  options?: { readonly targetChapterId?: string; readonly targetEpisodeId?: string },
): number {
  const phases = Array.isArray(doc?.outline_v2?.phases)
    ? (doc.outline_v2.phases as Array<{ id?: unknown; story_units?: Array<{ id?: unknown }> }>)
    : [];
  if (phases.length < 2) return phases.length;
  const episodes = Array.isArray(doc?.episode_outlines)
    ? (doc.episode_outlines as Array<{
        id?: unknown;
        index?: unknown;
        phase_ref?: unknown;
        unit_ref?: unknown;
        story_unit_id?: unknown;
      }>)
    : [];
  const chapters = Array.isArray(doc?.novel?.chapters)
    ? (doc.novel.chapters as Array<{ id?: unknown; sort_order?: unknown; episodeRefs?: unknown }>)
    : [];
  const rootUnits = Array.isArray(doc?.outline_v2?.story_units)
    ? (doc.outline_v2.story_units as Array<{ id?: unknown; phase_ref?: unknown }>)
    : [];
  let targetEp = options?.targetEpisodeId?.trim()
    ? episodes.find((e) => e?.id === options.targetEpisodeId?.trim())
    : undefined;
  if (!targetEp && options?.targetChapterId?.trim()) {
    const ch = chapters.find((c) => c?.id === options.targetChapterId?.trim());
    const ref = Array.isArray(ch?.episodeRefs)
      ? ch.episodeRefs.find((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : undefined;
    targetEp = ref
      ? episodes.find((e) => e?.id === ref)
      : typeof ch?.sort_order === 'number'
        ? episodes.find((e) => e?.index === ch.sort_order)
        : undefined;
  }
  if (!targetEp && episodes.length > 0)
    targetEp = [...episodes]
      .filter((e) => typeof e?.index === 'number')
      .sort((a, b) => Number(a.index) - Number(b.index))
      .at(-1);
  const unitId =
    (typeof targetEp?.unit_ref === 'string' && targetEp.unit_ref.trim()) ||
    (typeof targetEp?.story_unit_id === 'string' && targetEp.story_unit_id.trim()) ||
    undefined;
  const phaseId =
    (typeof targetEp?.phase_ref === 'string' && targetEp.phase_ref.trim()) ||
    (unitId
      ? ((phases.find(
          (p) => Array.isArray(p.story_units) && p.story_units.some((u) => u?.id === unitId),
        )?.id as string | undefined) ??
        (rootUnits.find((u) => u?.id === unitId)?.phase_ref as string | undefined))
      : undefined);
  const idx = phaseId ? phases.findIndex((p) => p?.id === phaseId) : -1;
  return idx >= 0 ? idx + 1 : phases.length;
}

/** Pure-read loader injecting preceding volume `volume_retrospective_handoff` into `fourTierContextAssembler` / `writer-node`. */
export function loadNextVolumeRetrospectiveHandoffForProject(
  projectPath: string,
  options?: {
    readonly targetChapterId?: string;
    readonly targetEpisodeId?: string;
    readonly nextVolumeIndex?: number;
    readonly targetTrack?: EffectiveRatingTrack;
  },
): string | null {
  const trimmedPath = projectPath.trim();
  if (!trimmedPath) return null;
  let doc: Record<string, any> | null = null;
  try {
    doc = loadProject(trimmedPath) as Record<string, any> | null;
  } catch {
    doc = null;
  }
  const nextVolumeIndex =
    typeof options?.nextVolumeIndex === 'number' &&
    Number.isInteger(options.nextVolumeIndex) &&
    options.nextVolumeIndex >= 1
      ? options.nextVolumeIndex
      : resolveTargetVolumeIndexFromProjectDoc(doc, options);
  if (nextVolumeIndex <= 1) return null;
  const alreadyOpen = isProjectSqliteDatabaseOpen(trimmedPath);
  let tempConn: Database.Database | null = null;
  try {
    const db = alreadyOpen
      ? openProjectSqliteDatabase(trimmedPath)
      : (tempConn = openProjectSqliteDatabase(trimmedPath, { readonly: true }));
    const candidateIds: string[] = [];
    const push = (raw: unknown) => {
      if (typeof raw === 'string' && raw.trim() && !candidateIds.includes(raw.trim()))
        candidateIds.push(raw.trim());
    };
    try {
      push(getProject(trimmedPath)?.projectId);
    } catch {
      /* optional in unit tests */
    }
    push(doc?.meta?.project_id);
    push(doc?.meta?.id);
    push(path.basename(path.resolve(trimmedPath)) || 'default');
    for (const pid of candidateIds) {
      const ctx = loadNextVolumeOpeningContext(db, {
        projectId: pid,
        nextVolumeIndex,
        targetTrack: options?.targetTrack,
      });
      if (ctx?.handoffPrompt.trim()) return ctx.handoffPrompt.trim();
    }
    return null;
  } catch {
    return null;
  } finally {
    if (tempConn) {
      try {
        tempConn.close();
      } catch {
        /* noop */
      }
    }
  }
}
