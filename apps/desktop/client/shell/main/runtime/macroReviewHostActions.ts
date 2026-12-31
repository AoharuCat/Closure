import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { MacroReviewPolicyError, type MacroChapterInput } from '@closure/creative-domains';
import {
  detectConservativeRatingScope,
  shouldExcludeChapterFromTrack,
  type MacroConflictItem,
  type MacroHighlightCandidate,
  type MacroProposedMandate,
  type MacroReviewReport,
  type ProjectStyleExemplarLibrary,
  type RatingScopeTag,
  type StyleExemplarItem,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertStrictlyInside,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseSandboxPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { hasDocumentAdultFrontmatter } from '@closure/storage-engine/db/settingMd';
import {
  getMacroReviewById,
  listMacroReviewChunks,
  listMacroReviews,
  upsertMacroReview,
  withProjectLock,
  type MacroReviewChunkRecord,
  type MacroReviewRecord,
} from '@closure/storage-engine';
import {
  isProjectSqliteDatabaseOpen,
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectIdReadCandidates,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { retainHindsightMemory } from '@closure/storage-engine/runtime/hindsight';
import { loadProject } from '../sync';
import { resolveShowcaseMacroReviewList } from '../ipc/showcaseAuthorialSeed';
import { enrichChaptersWithAuthorialSignals } from './macroReviewSignalsLoader';
import type {
  ListMacroReviewsHostInput,
  MacroBackfillProgress,
  MacroReviewHostContext,
  MacroReviewListItemDto,
  UpdateMacroReviewDecisionsHostInput,
} from './macroReviewHostService';

export const safeJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
};

async function withExistingDbReadonly<T>(
  projectPath: string,
  fn: (db: Database.Database) => T,
): Promise<T | null> {
  if (isProjectSqliteDatabaseOpen(projectPath)) return fn(openProjectSqliteDatabase(projectPath));
  try {
    await stat(resolveProjectSqlitePath(projectPath));
  } catch {
    return null;
  }
  const db = openProjectSqliteDatabase(projectPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    try {
      db.close();
    } catch {
      /* noop */
    }
  }
}

function hydrateListItem(
  rec: MacroReviewRecord,
  chunks: MacroReviewChunkRecord[],
): MacroReviewListItemDto {
  const report: MacroReviewReport = {
    reviewId: rec.reviewId,
    projectId: rec.projectId,
    scopeLevel: rec.scopeLevel,
    targetId: rec.targetId,
    milestoneIncluded: rec.milestoneIncluded,
    startChapterOrder: rec.startChapterOrder,
    endChapterOrder: rec.endChapterOrder,
    chapterSetSha256: rec.chapterSetSha256,
    ratingScope: rec.ratingScope,
    status: rec.status,
    stale: rec.stale,
    ...(rec.staleReason ? { staleReason: rec.staleReason } : {}),
    layer1: safeJson(rec.layer1Json, {
      chapterCount: 0,
      craftRatio: 0,
      indulgentRatio: 0,
      coldCraftStreak: 0,
      findings: [],
      metrics: {},
    }),
    ...(rec.layer2Json ? { layer2: safeJson(rec.layer2Json, undefined) } : {}),
    conflicts: safeJson(rec.conflictItemsJson, []),
    handoff: {
      autoFacts: safeJson(rec.handoffReadonlyFactsJson, []),
      proposedMandates: safeJson(rec.handoffPendingMandatesJson, []),
    },
    createdAtMs: rec.createdAtMs,
    updatedAtMs: rec.updatedAtMs,
  };
  return {
    reviewId: rec.reviewId,
    projectId: rec.projectId,
    scopeLevel: rec.scopeLevel,
    targetId: rec.targetId,
    milestoneIncluded: rec.milestoneIncluded,
    startChapterOrder: rec.startChapterOrder,
    endChapterOrder: rec.endChapterOrder,
    ratingScope: rec.ratingScope,
    status: rec.status,
    stale: rec.stale,
    staleReason: rec.staleReason,
    report,
    authorHighlights: safeJson(rec.authorHighlightsJson, []),
    approvedMandates: safeJson(rec.approvedMandatesJson, []),
    costEstimate: safeJson(rec.costEstimateJson, null),
    actualUsage: safeJson(rec.actualUsageJson, null),
    chunks,
    unread: rec.stale || rec.status === 'layer1_ready' || rec.status === 'refused_degraded',
  };
}

export function computeBackfillProgress(
  db: Database.Database | null,
  projectId: string,
  visibleChapterIds: readonly string[],
  allowAdult: boolean,
): MacroBackfillProgress {
  const total = visibleChapterIds.length;
  if (!db || total <= 0) return { done: 0, total };
  try {
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_depiction_exposure' LIMIT 1",
        )
        .get()
    )
      return { done: 0, total };
    const scopeClause = allowAdult
      ? "rating_scope IN ('general', 'adult_only')"
      : "rating_scope = 'general'";
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT chapter_id) AS cnt FROM project_depiction_exposure
         WHERE project_id = ? AND ${scopeClause} AND chapter_id IN (SELECT value FROM json_each(?))`,
      )
      .get(projectId, JSON.stringify(visibleChapterIds)) as { cnt?: number } | undefined;
    return { done: Math.min(total, Number(row?.cnt ?? 0)), total };
  } catch {
    return { done: 0, total };
  }
}

export async function loadChaptersForMacroReview(
  projectPath: string,
  allowAdult: boolean,
  filterIds?: readonly string[],
) {
  let doc: Record<string, unknown> | null = null;
  try {
    doc = loadProject(projectPath) as Record<string, unknown> | null;
  } catch {
    doc = null;
  }
  const rawList = Array.isArray((doc?.novel as { chapters?: unknown } | undefined)?.chapters)
    ? (doc!.novel as { chapters: Array<Record<string, unknown>> }).chapters
    : [];
  let trackMap = new Map<
    string,
    ReturnType<typeof buildProjectChapterTrackMap> extends Map<string, infer V> ? V : never
  >();
  try {
    trackMap = buildProjectChapterTrackMap(projectPath);
  } catch {
    /* fallback to chapter flags */
  }
  const sortable = rawList
    .filter((raw): raw is Record<string, unknown> =>
      Boolean(raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id.trim()),
    )
    .map((raw, idx) => ({
      raw,
      idx,
      sortNum:
        typeof raw.sort_order === 'number' && Number.isFinite(raw.sort_order)
          ? raw.sort_order
          : typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)
            ? raw.sortOrder
            : idx,
    }))
    .sort((a, b) => a.sortNum - b.sortNum || a.idx - b.idx);

  const adultChapterIds: string[] = [];
  const allChapters: MacroChapterInput[] = [];
  for (let i = 0; i < sortable.length; i += 1) {
    const raw = sortable[i]!.raw;
    const id = String(raw.id).trim();
    const trackMeta = trackMap.get(id);
    const metaAdult =
      raw.rating_scope === 'adult_only' ||
      raw.adult_only === true ||
      raw.isAdultOnly === true ||
      Boolean(trackMeta && shouldExcludeChapterFromTrack(trackMeta, 'all_ages'));
    const sec = Array.isArray(raw.sections)
      ? (raw.sections[0] as { content_file?: unknown } | undefined)
      : undefined;
    const rel =
      typeof sec?.content_file === 'string' && sec.content_file.trim()
        ? sec.content_file.trim()
        : `chapters/${id}.md`;
    let text = '';
    try {
      const abs = path.resolve(projectPath, rel);
      assertStrictlyInside(projectPath, abs);
      text = await readFile(abs, 'utf8');
    } catch {
      text = '';
    }
    const isAdult = metaAdult || hasDocumentAdultFrontmatter(text);
    if (isAdult) adultChapterIds.push(id);
    if (!allowAdult && isAdult) continue;
    allChapters.push({
      chapterId: id,
      order: i + 1,
      ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
      text,
      wordCount: text.length,
      ...(isAdult ? { isAdultOnly: true } : {}),
      ...(typeof raw.unit_ref === 'string' ? { unitId: raw.unit_ref } : {}),
      ...(typeof raw.volume_id === 'string' ? { volumeId: raw.volume_id } : {}),
    });
  }
  const enriched = enrichChaptersWithAuthorialSignals(allChapters, doc, allowAdult);
  const idSet = filterIds?.length ? new Set(filterIds) : null;
  return {
    doc,
    allChapters: enriched,
    selectedChapters: idSet ? enriched.filter((c) => idSet.has(c.chapterId)) : enriched,
    adultChapterIds,
  };
}

export async function listMacroReviewsHost(
  input: ListMacroReviewsHostInput,
  ctx: MacroReviewHostContext,
) {
  assertSafePath(input.projectPath);
  if (isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath })) {
    const seeded = resolveShowcaseMacroReviewList(input.projectPath, input.scopeLevel) ?? {
      items: [],
      unreadCount: 0,
      backfillProgress: { done: 0, total: 0 },
    };
    assertNoSecretLeakInDto(seeded);
    return seeded;
  }
  const projectId = resolveAuthoritativeProjectId(input.projectPath, input.projectId);
  const candidates = resolveProjectIdReadCandidates(input.projectPath, input.projectId);
  const visibleChapterIds: string[] = [];
  try {
    const doc = loadProject(input.projectPath) as {
      novel?: { chapters?: Array<Record<string, unknown>> };
    } | null;
    const trackMap = (() => {
      try {
        return buildProjectChapterTrackMap(input.projectPath);
      } catch {
        return new Map();
      }
    })();
    for (const raw of Array.isArray(doc?.novel?.chapters) ? doc!.novel!.chapters : []) {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
      if (!id) continue;
      const meta = trackMap.get(id);
      const isAdult =
        raw.rating_scope === 'adult_only' ||
        raw.adult_only === true ||
        raw.isAdultOnly === true ||
        Boolean(meta && shouldExcludeChapterFromTrack(meta, 'all_ages'));
      if (!ctx.allowAdult && isAdult) continue;
      visibleChapterIds.push(id);
    }
  } catch {
    /* empty */
  }
  const out = await withExistingDbReadonly(input.projectPath, (db) => {
    const seen = new Set<string>();
    const items: MacroReviewListItemDto[] = [];
    for (const cid of candidates) {
      for (const rec of listMacroReviews(db, {
        projectId: cid,
        scopeLevel: input.scopeLevel,
        allowAdult: ctx.allowAdult,
      })) {
        if (seen.has(rec.reviewId)) continue;
        seen.add(rec.reviewId);
        items.push(hydrateListItem(rec, listMacroReviewChunks(db, rec.reviewId)));
      }
    }
    return {
      items,
      backfillProgress: computeBackfillProgress(db, projectId, visibleChapterIds, ctx.allowAdult),
    };
  });
  const items = out?.items ?? [];
  const dto = {
    items,
    unreadCount: items.filter((i) => i.unread).length,
    backfillProgress: out?.backfillProgress ?? { done: 0, total: visibleChapterIds.length },
  };
  assertNoSecretLeakInDto(dto);
  return dto;
}

export async function updateMacroReviewDecisionsHost(
  input: UpdateMacroReviewDecisionsHostInput,
  ctx: MacroReviewHostContext,
) {
  if (isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath })) {
    throw new MacroReviewPolicyError(
      'sandbox_zero_billing',
      '00000 showcase sandbox forbids modifying macro review decisions.',
    );
  }
  if (ctx.permissionMode === 'readonly' || ctx.permissionMode === 'discussion') {
    throw new MacroReviewPolicyError(
      'readonly_l2_denied',
      `Permission mode "${ctx.permissionMode}" forbids persisting macro review decisions.`,
    );
  }
  assertWritableSafePath(input.projectPath);
  const projectId = resolveAuthoritativeProjectId(input.projectPath, input.projectId);
  const outcome = await withProjectLock(input.projectPath, async () => {
    const db = openProjectSqliteDatabase(input.projectPath);
    migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
    const existing = getMacroReviewById(db, input.reviewId);
    if (
      !existing ||
      existing.projectId !== projectId ||
      (!ctx.allowAdult && existing.ratingScope === 'adult_only')
    )
      return null;
    const conflicts = safeJson<MacroConflictItem[]>(existing.conflictItemsJson, []).map((c) =>
      input.conflictResolutions?.[c.id] ? { ...c, resolution: input.conflictResolutions[c.id] } : c,
    );
    const pendingMandates = safeJson<MacroProposedMandate[]>(
      existing.handoffPendingMandatesJson,
      [],
    ).map((m) =>
      input.mandateStates?.[m.id] ? { ...m, approvalState: input.mandateStates[m.id]! } : m,
    );
    const approvedMandates =
      input.approvedMandates !== undefined
        ? input.approvedMandates.map((s) => s.trim()).filter(Boolean)
        : pendingMandates.filter((m) => m.approvalState === 'approved').map((m) => m.proposal);
    const authorHighlights =
      input.authorHighlights !== undefined
        ? input.authorHighlights.map((s) => s.trim()).filter(Boolean)
        : safeJson<string[]>(existing.authorHighlightsJson, []);
    const saved = upsertMacroReview(db, {
      ...existing,
      conflictItemsJson: JSON.stringify(conflicts),
      handoffPendingMandatesJson: JSON.stringify(pendingMandates),
      authorHighlightsJson: JSON.stringify(authorHighlights),
      approvedMandatesJson: JSON.stringify(approvedMandates),
    });
    const item = hydrateListItem(saved, listMacroReviewChunks(db, saved.reviewId));
    const resolveHighlightScope = (h: MacroHighlightCandidate): RatingScopeTag | null => {
      const detected = detectConservativeRatingScope({
        explicitScope: h.ratingScope,
        text: `${h.reason}\n${h.excerpt}`,
      });
      const wantsAdult = h.ratingScope === 'adult_only' || detected === 'adult_only';
      if (wantsAdult && !ctx.allowAdult) return null;
      return wantsAdult ? 'adult_only' : 'general';
    };
    let promotedExemplarCount = 0;
    const scopedExemplarHl = (input.promoteHighlightsToExemplars ?? [])
      .map((h) => ({ h, scope: resolveHighlightScope(h) }))
      .filter((x): x is { h: MacroHighlightCandidate; scope: RatingScopeTag } => x.scope !== null);
    if (scopedExemplarHl.length > 0) {
      const { readProjectStyleExemplarLibrarySync, writeProjectStyleExemplarLibrary } =
        await import('../ipc/preWriteStyleContextBridge');
      const prev = readProjectStyleExemplarLibrarySync(input.projectPath);
      const nextItems: StyleExemplarItem[] = [...(prev?.exemplars ?? [])];
      for (const { h, scope } of scopedExemplarHl) {
        if (h.excerpt.trim().length < 100 || nextItems.length >= 40) continue;
        const id = `hl_${createHash('sha1')
          .update(`${h.chapterId}:${h.excerpt.slice(0, 80)}`)
          .digest('hex')
          .slice(0, 12)}`;
        if (nextItems.some((e) => e.id === id)) continue;
        nextItems.push({
          id,
          sceneType: 'atmosphere_desc',
          secondarySceneTypes: [],
          moodTags: [],
          title: `高光·${h.chapterId}`.slice(0, 80),
          excerptText: h.excerpt.slice(0, 4200),
          charCount: Math.min(4200, h.excerpt.length),
          score: 90,
          pinned: true,
          excluded: false,
          origin: 'author_taste_highlight',
          tasteItemIds: h.tasteItemIds,
          authorNote: h.reason.slice(0, 400),
          chapterLabel: h.chapterId.slice(0, 80),
          ratingScope: scope,
        });
        promotedExemplarCount += 1;
      }
      const lib: ProjectStyleExemplarLibrary = {
        schemaVersion: 1,
        enabled: prev?.enabled ?? true,
        muteAbstractStyleRules: prev?.muteAbstractStyleRules ?? true,
        densityTier: prev?.densityTier ?? 'deep',
        ...(prev?.customBudget ? { customBudget: prev.customBudget } : {}),
        ratingScope: prev?.ratingScope ?? 'general',
        ...(prev?.source ? { source: prev.source } : {}),
        exemplars: nextItems,
        prohibitions: prev?.prohibitions ?? [],
        sourceProperNouns: prev?.sourceProperNouns ?? [],
        updatedAt: new Date().toISOString(),
      };
      await writeProjectStyleExemplarLibrary(input.projectPath, lib);
    }
    let retainedHindsightCount = 0;
    for (const h of input.retainHighlightsToHindsight ?? []) {
      const scope = resolveHighlightScope(h);
      if (!scope) continue;
      retainHindsightMemory(input.projectPath, {
        scope: 'project',
        domain: 'author_taste',
        source: 'author_explicit',
        content: `[macro_highlight:${h.chapterId}] ${h.reason}: ${h.excerpt.slice(0, 320)}`,
        chapterId: h.chapterId,
        ratingScope: scope,
      });
      retainedHindsightCount += 1;
    }
    return { item, promotedExemplarCount, retainedHindsightCount };
  });
  if (!outcome) return null;
  if (outcome.retainedHindsightCount > 0) {
    try {
      notifyUI({ type: 'hindsight:changed', projectPath: input.projectPath });
    } catch {
      /* headless */
    }
  }
  assertNoSecretLeakInDto(outcome);
  return outcome;
}
