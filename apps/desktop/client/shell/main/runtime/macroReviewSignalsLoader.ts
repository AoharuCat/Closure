import type Database from 'better-sqlite3';
import {
  isAdultOnlyAssetCard,
  type AuthorPulse,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import type {
  MacroChapterInput,
  MacroCharacterSignalInput,
  MacroDepictionExposurePoint,
  MacroLedgerSignals,
  MacroPromiseSignalInput,
} from '@closure/creative-domains';
import { DEPICTION_SCANNED_SENTINEL_ENTITY_ID } from '@closure/storage-engine';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  ADULT_PRUNE,
  AUTHOR_PRUNE,
  asRecord,
  countMentionsAfter,
  hasTable,
  isPulse,
  isWorkMode,
  loadMonotonyConfig,
  parseNum,
  readConflict,
} from './macroReviewSignalsHelpers';

/** Enrich chapters with `authorPulse`/`workMode`/`conflictPattern`/timeline signals from parsed doc (0 sync FS). */
export function enrichChaptersWithAuthorialSignals(
  chapters: readonly MacroChapterInput[],
  doc: Record<string, unknown> | null,
  allowAdult: boolean,
): MacroChapterInput[] {
  if (!doc || chapters.length === 0) return [...chapters];
  const novel = asRecord(doc.novel);
  const rawChById = new Map<string, Record<string, unknown>>();
  for (const item of Array.isArray(novel?.chapters) ? (novel!.chapters as unknown[]) : []) {
    const r = asRecord(item);
    const id = typeof r?.id === 'string' ? r.id.trim() : '';
    if (id && r) rawChById.set(id, r);
  }
  const epById = new Map<string, Record<string, unknown>>();
  const scenesByEp = new Map<string, Set<string>>();
  for (const item of Array.isArray(doc.episode_outlines)
    ? (doc.episode_outlines as unknown[])
    : []) {
    const r = asRecord(item);
    const id = typeof r?.id === 'string' ? r.id.trim() : '';
    if (!id || !r) continue;
    if (
      !allowAdult &&
      (r.rating_scope === 'adult_only' ||
        r.adult_only === true ||
        isRestrictedJsonRecord(r, ADULT_PRUNE))
    )
      continue;
    epById.set(id, r);
    const sIds = new Set<string>();
    for (const s of Array.isArray(r.scenes) ? (r.scenes as unknown[]) : []) {
      const sr = asRecord(s);
      if (typeof sr?.id === 'string' && sr.id.trim()) sIds.add(sr.id.trim());
    }
    scenesByEp.set(id, sIds);
  }
  const pulseByRef = new Map<string, AuthorPulse>();
  const curve = asRecord(doc.emotion_curve) ?? asRecord(novel?.emotion_curve);
  for (const item of Array.isArray(curve?.points) ? (curve!.points as unknown[]) : []) {
    const r = asRecord(item);
    if (!r) continue;
    if (
      !allowAdult &&
      (r.ratingScope === 'adult_only' ||
        r.rating_scope === 'adult_only' ||
        isRestrictedJsonRecord(r, ADULT_PRUNE))
    )
      continue;
    const refId = typeof r.refId === 'string' ? r.refId.trim() : '';
    if (refId && isPulse(r.authorPulse)) pulseByRef.set(refId, r.authorPulse);
  }
  return chapters.map((ch) => {
    const raw = rawChById.get(ch.chapterId);
    const epRefs = Array.isArray(raw?.episodeRefs)
      ? (raw!.episodeRefs as unknown[]).filter(
          (e): e is string => typeof e === 'string' && e.trim().length > 0,
        )
      : [];
    let authorPulse: AuthorPulse | undefined =
      ch.authorPulse ??
      (isPulse(raw?.authorPulse)
        ? raw!.authorPulse
        : isPulse(raw?.author_pulse)
          ? raw!.author_pulse
          : undefined);
    if (!authorPulse) {
      authorPulse = pulseByRef.get(ch.chapterId);
      if (!authorPulse) {
        for (const epId of epRefs) {
          authorPulse = pulseByRef.get(epId);
          if (authorPulse) break;
          for (const sid of scenesByEp.get(epId) ?? []) {
            authorPulse = pulseByRef.get(sid);
            if (authorPulse) break;
          }
          if (authorPulse) break;
        }
      }
    }
    const workMode =
      ch.workMode ??
      (isWorkMode(raw?.workMode)
        ? raw!.workMode
        : isWorkMode(raw?.work_mode)
          ? raw!.work_mode
          : undefined);
    const epDoc = epRefs.map((id) => epById.get(id)).find(Boolean);
    const conflictPattern =
      ch.conflictPattern ??
      readConflict(
        raw?.conflictPattern ??
          raw?.conflict_pattern ??
          epDoc?.conflictPattern ??
          epDoc?.conflict_pattern,
      );
    const inStoryDaysElapsed =
      ch.inStoryDaysElapsed ??
      parseNum(
        raw?.inStoryDaysElapsed ??
          raw?.in_story_days_elapsed ??
          epDoc?.inStoryDaysElapsed ??
          epDoc?.in_story_days_elapsed,
      );
    const majorEventCount =
      ch.majorEventCount ??
      parseNum(
        raw?.majorEventCount ??
          raw?.major_event_count ??
          epDoc?.majorEventCount ??
          epDoc?.major_event_count,
      );
    return {
      ...ch,
      ...(authorPulse ? { authorPulse } : {}),
      ...(workMode ? { workMode } : {}),
      ...(conflictPattern ? { conflictPattern } : {}),
      ...(inStoryDaysElapsed !== undefined ? { inStoryDaysElapsed } : {}),
      ...(majorEventCount !== undefined ? { majorEventCount } : {}),
    };
  });
}

/** Pure SQLite + parsed-doc loader for `MacroLedgerSignals` (0 sync FS; excludes `__scanned__` sentinels). */
export function loadMacroLedgerSignals(input: {
  readonly db?: Database.Database;
  readonly projectId: string;
  readonly doc: Record<string, unknown> | null;
  readonly chapters: readonly MacroChapterInput[];
  readonly allowAdult: boolean;
}): MacroLedgerSignals {
  const { db, projectId, doc, chapters, allowAdult } = input;
  const scopeClause = allowAdult
    ? "rating_scope IN ('general', 'adult_only')"
    : "rating_scope = 'general'";
  const orderById = new Map(chapters.map((c) => [c.chapterId, c.order]));
  const maxOrder = chapters.reduce((m, c) => Math.max(m, c.order), 0);

  const depictionExposures: MacroDepictionExposurePoint[] = [];
  if (db && chapters.length > 0 && hasTable(db, 'project_depiction_exposure')) {
    try {
      const rows = db
        .prepare(
          `SELECT chapter_id, entity_id, facet_id, facet_kind, excerpt FROM project_depiction_exposure WHERE project_id = ? AND ${scopeClause} AND is_flashback = 0 AND entity_id != ? AND chapter_id IN (SELECT value FROM json_each(?))`,
        )
        .all(
          projectId,
          DEPICTION_SCANNED_SENTINEL_ENTITY_ID,
          JSON.stringify(chapters.map((c) => c.chapterId)),
        ) as Array<Record<string, string>>;
      for (const r of rows) {
        if (
          r.entity_id === DEPICTION_SCANNED_SENTINEL_ENTITY_ID ||
          r.entity_id!.startsWith('indulgence:')
        )
          continue;
        depictionExposures.push({
          chapterId: r.chapter_id!,
          order: orderById.get(r.chapter_id!) ?? 0,
          entityId: r.entity_id!,
          facetId: r.facet_id!,
          facetKind: r.facet_kind!,
          excerpt: r.excerpt,
        });
      }
    } catch {
      /* optional */
    }
  }

  const promises: MacroPromiseSignalInput[] = [];
  if (db && hasTable(db, 'project_foreshadow_items')) {
    try {
      for (const r of db
        .prepare(
          `SELECT item_id, kind, title, summary, planted_chapter_order, deadline_chapter_order, status, rating_scope FROM project_foreshadow_items WHERE project_id = ? AND ${scopeClause}`,
        )
        .all(projectId) as Array<Record<string, unknown>>) {
        const rs = String(r.status ?? 'planted');
        const rk = String(r.kind ?? 'foreshadow');
        promises.push({
          itemId: String(r.item_id),
          title: String(r.title ?? ''),
          kind: rk === 'info_gap' ? 'info_gap' : rk === 'promise' ? 'promise' : 'foreshadow',
          status: rs === 'resolved' || rs === 'overdue' || rs === 'abandoned' ? rs : 'open',
          plantedOrder: Number(r.planted_chapter_order ?? 0),
          deadlineOrder: r.deadline_chapter_order == null ? null : Number(r.deadline_chapter_order),
          summary: String(r.summary ?? ''),
          ratingScope: (r.rating_scope === 'adult_only'
            ? 'adult_only'
            : 'general') as RatingScopeTag,
        });
      }
    } catch {
      /* optional */
    }
  }

  const stateBySubj = new Map<
    string,
    Array<{
      predicate: string;
      fromValue: string | null;
      toValue: string;
      chapterId: string | null;
      order: number;
    }>
  >();
  const worldEvents: NonNullable<MacroLedgerSignals['worldEvents']>[number][] = [];
  const powerByCh = new Map<
    string,
    {
      order: number;
      threatLevel?: number;
      costPaid?: number;
      scarceResourceCount?: number;
      isDepleted?: boolean;
    }
  >();
  if (db && hasTable(db, 'project_temporal_facts')) {
    try {
      const lastVal = new Map<string, string>();
      const sql = `SELECT fact_id, subject_key, subject_name, predicate, fact_kind, value, source_chapter_id, valid_from_chapter_id FROM project_temporal_facts WHERE project_id = ? AND ${scopeClause} AND status IN ('confirmed', 'superseded') ORDER BY created_at_ms ASC`;
      for (const r of db.prepare(sql).all(projectId) as Array<Record<string, unknown>>) {
        const chId =
          (typeof r.valid_from_chapter_id === 'string' && r.valid_from_chapter_id) ||
          (typeof r.source_chapter_id === 'string' && r.source_chapter_id) ||
          null;
        const ord = chId ? (orderById.get(chId) ?? 0) : 0;
        const [pred, val, sName] = [
          String(r.predicate ?? '').trim(),
          String(r.value ?? '').trim(),
          String(r.subject_name ?? ''),
        ];
        if (r.fact_kind === 'event' && chId && orderById.has(chId)) {
          worldEvents.push({
            eventId: String(r.fact_id),
            title: `${sName} ${pred} ${val}`.trim(),
            chapterId: chId,
            order: ord,
            aftermathMentions: countMentionsAfter([sName, val], chapters, ord),
          });
        } else if (r.fact_kind === 'state') {
          const sk = String(r.subject_key ?? '');
          const prev = lastVal.get(`${sk}\0${pred}`) ?? null;
          if (val !== prev) {
            const list = stateBySubj.get(sk) ?? [];
            list.push({
              predicate: pred,
              fromValue: prev,
              toValue: val,
              chapterId: chId,
              order: ord,
            });
            stateBySubj.set(sk, list);
            lastVal.set(`${sk}\0${pred}`, val);
          }
          if (chId && orderById.has(chId)) {
            const num = parseNum(val);
            const lp = pred.toLowerCase();
            const b = powerByCh.get(chId) ?? { order: ord };
            if (num !== undefined && /threat|danger|enemy|敌|危/.test(lp)) b.threatLevel = num;
            if (num !== undefined && /cost|price|injury|loss|代价|伤/.test(lp)) b.costPaid = num;
            if (num !== undefined && /resource|supply|ammo|mana|资源|灵力|弹药/.test(lp))
              b.scarceResourceCount = num;
            if (/deplet|empty|exhaust|耗尽|枯竭/.test(val.toLowerCase())) b.isDepleted = true;
            powerByCh.set(chId, b);
          }
        }
      }
    } catch {
      /* optional */
    }
  }

  const characters: MacroCharacterSignalInput[] = [];
  const settingAssets: NonNullable<MacroLedgerSignals['settingAssets']>[number][] = [];
  for (const item of Array.isArray(doc?.asset_cards) ? (doc!.asset_cards as unknown[]) : []) {
    const card = asRecord(item);
    if (!card || isRestrictedJsonRecord(card, AUTHOR_PRUNE)) continue;
    if (!allowAdult && (isAdultOnlyAssetCard(card) || isRestrictedJsonRecord(card, ADULT_PRUNE)))
      continue;
    const [id, name] = [
      typeof card.id === 'string' ? card.id.trim() : '',
      typeof card.name === 'string' ? card.name.trim() : '',
    ];
    if (!id || !name) continue;
    const basics = asRecord(card.basics);
    const aliases = (
      Array.isArray(basics?.aliases)
        ? basics!.aliases
        : Array.isArray(card.aliases)
          ? card.aliases
          : []
    ).filter((a): a is string => typeof a === 'string' && a.trim().length > 0);
    if (String(card.type ?? '').toLowerCase() === 'character') {
      const tr = stateBySubj.get(id) ?? stateBySubj.get(name) ?? [];
      const lastOrd = tr.reduce((m, t) => Math.max(m, t.order), 0);
      characters.push({
        entityId: id,
        name,
        aliases,
        revealStagnantChapters: lastOrd > 0 ? Math.max(0, maxOrder - lastOrd) : 0,
        stateTransitions: tr.map(({ predicate, fromValue, toValue, chapterId }) => ({
          predicate,
          fromValue,
          toValue,
          chapterId,
        })),
      });
    } else {
      const t = String(card.characterTier ?? card.tier ?? card.importance ?? '').toLowerCase();
      settingAssets.push({
        assetId: id,
        name,
        weight: t === 's' || t === 'core' || t === 'high' ? 3 : t === 'a' || t === 'medium' ? 2 : 1,
        volumeMentions: countMentionsAfter([name, ...aliases], chapters, -1),
      });
    }
  }

  const brief = asRecord(doc?.creative_brief);
  const commits = (
    Array.isArray(brief?.commitments) ? (brief!.commitments as unknown[]) : []
  ).filter((c) => {
    const r = asRecord(c);
    return (
      r &&
      (allowAdult || (r.ratingScope !== 'adult_only' && !isRestrictedJsonRecord(r, ADULT_PRUNE)))
    );
  });
  const revs = Array.isArray(brief?.commitment_revisions)
    ? (brief!.commitment_revisions as unknown[])
    : [];
  const fulfilled =
    commits.filter((c) =>
      ['fulfilled', 'completed', 'resolved'].includes(
        String(asRecord(c)?.status ?? '').toLowerCase(),
      ),
    ).length +
    revs.filter((c) => String(asRecord(c)?.status ?? '').toLowerCase() === 'fulfilled').length;
  const lastText = chapters[chapters.length - 1]?.text.slice(-300) ?? '';
  const monotonyVectorConfig = db ? loadMonotonyConfig(db, projectId, scopeClause) : undefined;
  const powerCostAxis = [...powerByCh.entries()]
    .map(([chapterId, p]) => ({ chapterId, ...p }))
    .sort((a, b) => a.order - b.order);

  return {
    ...(db ? { db } : {}),
    ...(monotonyVectorConfig ? { monotonyVectorConfig } : {}),
    ...(powerCostAxis.length > 0 ? { powerCostAxis } : {}),
    characters,
    worldEvents,
    settingAssets,
    promises,
    depictionExposures,
    volumeSettlementSignals: {
      ...(lastText.length > 0
        ? { nextVolumeHookIgnited: /[？?！!]|悬念|未完|然而|却在|突变/.test(lastText) }
        : {}),
      commitmentCount: commits.length,
      commitmentFulfilledCount: fulfilled,
    },
  };
}

/** Resolve whether a post-write chapter edit lands on a macro review unit/volume boundary. */
export function resolveChapterMacroBoundaryDecision(
  doc: Record<string, unknown> | null,
  chapterId: string,
  detectFn: (inp: {
    hasOutline: boolean;
    chapterOrder: number;
    isUnitEnd: boolean;
    isVolumeEnd: boolean;
    unitId?: string;
    volumeId?: string;
  }) => {
    shouldTrigger: boolean;
    scopeLevel?: 'unit' | 'volume';
    targetId?: string;
    milestoneIncluded: boolean;
  },
) {
  const chapters = Array.isArray(asRecord(doc?.novel)?.chapters)
    ? (asRecord(doc!.novel)!.chapters as Array<Record<string, unknown>>)
    : [];
  const idx = chapters.findIndex((c) => typeof c?.id === 'string' && c.id.trim() === chapterId);
  if (idx < 0) return null;
  const raw = chapters[idx]!;
  const outline = asRecord(doc?.outline_v2) ?? asRecord(doc?.outline);
  const hasOutline = Array.isArray(outline?.phases) && outline!.phases.length > 0;
  const unitId =
    typeof raw.unit_ref === 'string' && raw.unit_ref.trim() ? raw.unit_ref.trim() : undefined;
  const volumeId =
    typeof raw.volume_id === 'string' && raw.volume_id.trim() ? raw.volume_id.trim() : undefined;
  const nextRaw = chapters[idx + 1];
  const decision = detectFn({
    hasOutline,
    chapterOrder: idx + 1,
    isUnitEnd: Boolean(unitId && (!nextRaw || nextRaw.unit_ref !== unitId)),
    isVolumeEnd: Boolean(volumeId && (!nextRaw || nextRaw.volume_id !== volumeId)),
    unitId,
    volumeId,
  });
  return decision.shouldTrigger && decision.scopeLevel && decision.targetId ? decision : null;
}
