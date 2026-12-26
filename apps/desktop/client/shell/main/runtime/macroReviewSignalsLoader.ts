import type Database from 'better-sqlite3';
import {
  extractAuthorPulseFromPoint,
  isAdultOnlyAssetCard,
  readGrowthCurves,
  resolveEmotionCurveMixed,
  type AuthorPulse,
  type EmotionCurve,
} from '@closure/shared-contracts';
import type {
  MacroChapterInput,
  MacroCharacterSignalInput,
  MacroDepictionExposurePoint,
  MacroLedgerSignals,
} from '@closure/creative-domains';
import { DEPICTION_SCANNED_SENTINEL_ENTITY_ID } from '@closure/storage-engine';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  ADULT_PRUNE,
  AUTHOR_PRUNE,
  asArr,
  asRecord,
  asStr,
  buildMacroHierarchyContext,
  countMentionsAfter,
  estimateCharacterAgencySignals,
  hasTable,
  isPulse,
  isWorkMode,
  loadKnowledgeEvents,
  loadMacroPromisesAndInfoGaps,
  loadMonotonyConfig,
  parseNum,
  parseRevealLayerNumber,
  readConflict,
  resolveOrderForInfoEntry,
} from './macroReviewSignalsHelpers';

export function enrichChaptersWithAuthorialSignals(
  chapters: readonly MacroChapterInput[],
  doc: Record<string, unknown> | null,
  allowAdult: boolean,
): MacroChapterInput[] {
  if (!doc || chapters.length === 0) return [...chapters];
  const novel = asRecord(doc.novel);
  const hierarchy = buildMacroHierarchyContext(doc, allowAdult);
  const epIdxById = new Map(hierarchy.episodeAccessors.map((ep) => [ep.id, ep.index]));
  const rawChById = new Map<string, Record<string, unknown>>();
  for (const item of asArr(novel?.chapters)) {
    const r = asRecord(item);
    const id = asStr(r?.id);
    if (r && id) rawChById.set(id, r);
  }
  const rawCurve = asRecord(doc.emotion_curve) ?? asRecord(novel?.emotion_curve);
  const safePoints = asArr(rawCurve?.points).filter((item) => {
    const r = asRecord(item);
    if (!r) return false;
    return (
      allowAdult ||
      !(
        r.ratingScope === 'adult_only' ||
        r.rating_scope === 'adult_only' ||
        isRestrictedJsonRecord(r, ADULT_PRUNE)
      )
    );
  });
  const curveForResolver = rawCurve
    ? ({
        unit: typeof rawCurve.unit === 'string' ? rawCurve.unit : 'scene',
        points: safePoints,
        emotional_promises: [],
        catharsis_points: [],
      } as unknown as EmotionCurve)
    : undefined;
  const resolvedCurve = resolveEmotionCurveMixed(
    curveForResolver,
    doc.scene_graph as Parameters<typeof resolveEmotionCurveMixed>[1],
    hierarchy.episodeAccessors,
    hierarchy.phases,
  );
  const pulseByRef = new Map<string, AuthorPulse>();
  for (const item of safePoints) {
    const r = asRecord(item);
    const refId = asStr(r?.refId);
    const ext = r && refId ? extractAuthorPulseFromPoint(r) : undefined;
    if (ext?.isExplicit) pulseByRef.set(refId, ext.authorPulse);
  }
  return chapters.map((ch) => {
    const raw = rawChById.get(ch.chapterId);
    const hInfo = hierarchy.chapterInfoById.get(ch.chapterId);
    const epRefs = hInfo?.epIds ?? [];
    const epDoc = epRefs.map((id) => hierarchy.epById.get(id)).find(Boolean);
    const pick = (k1: string, k2: string) => raw?.[k1] ?? raw?.[k2] ?? epDoc?.[k1] ?? epDoc?.[k2];
    const rawPulse = raw ? extractAuthorPulseFromPoint(raw) : undefined;
    let authorPulse: AuthorPulse | undefined =
      ch.authorPulse ??
      (rawPulse?.isExplicit ? rawPulse.authorPulse : pulseByRef.get(ch.chapterId));
    for (const epId of authorPulse ? [] : epRefs) {
      authorPulse = pulseByRef.get(epId);
      if (!authorPulse) {
        for (const sid of hierarchy.scenesByEp.get(epId) ?? []) {
          authorPulse = pulseByRef.get(sid);
          if (authorPulse) break;
        }
      }
      if (!authorPulse && epIdxById.has(epId)) {
        const ext = extractAuthorPulseFromPoint(resolvedCurve.byChapter.get(epIdxById.get(epId)!));
        if (ext.isExplicit) authorPulse = ext.authorPulse;
      }
      if (authorPulse) break;
    }
    if (!authorPulse && epRefs.length === 0) {
      const sortOrd = typeof raw?.sort_order === 'number' ? raw.sort_order : ch.order;
      const fallback =
        resolvedCurve.byChapter.get(Math.max(0, sortOrd - 1)) ??
        resolvedCurve.byChapter.get(Math.max(0, ch.order - 1));
      const ext = extractAuthorPulseFromPoint(fallback);
      if (ext.isExplicit) authorPulse = ext.authorPulse;
    }
    const rawMode = raw?.workMode ?? raw?.work_mode;
    const workMode = ch.workMode ?? (isWorkMode(rawMode) ? rawMode : undefined);
    const conflictPattern =
      ch.conflictPattern ?? readConflict(pick('conflictPattern', 'conflict_pattern'));
    const inStoryDaysElapsed =
      ch.inStoryDaysElapsed ?? parseNum(pick('inStoryDaysElapsed', 'in_story_days_elapsed'));
    const majorEventCount =
      ch.majorEventCount ?? parseNum(pick('majorEventCount', 'major_event_count'));
    const unitId = ch.unitId ?? hInfo?.unitId;
    const volumeId = ch.volumeId ?? hInfo?.volumeId;
    const volumeIndex = ch.volumeIndex ?? hInfo?.volumeIndex;
    return {
      ...ch,
      ...(unitId ? { unitId } : {}),
      ...(volumeId ? { volumeId } : {}),
      ...(volumeIndex ? { volumeIndex } : {}),
      ...(authorPulse && isPulse(authorPulse) ? { authorPulse } : {}),
      ...(workMode ? { workMode } : {}),
      ...(conflictPattern ? { conflictPattern } : {}),
      ...(inStoryDaysElapsed !== undefined ? { inStoryDaysElapsed } : {}),
      ...(majorEventCount !== undefined ? { majorEventCount } : {}),
    };
  });
}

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
  const hierarchy = buildMacroHierarchyContext(doc, allowAdult);
  const knowledgeEvents = loadKnowledgeEvents(db, projectId, scopeClause, orderById);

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
          r.entity_id !== DEPICTION_SCANNED_SENTINEL_ENTITY_ID &&
          !r.entity_id!.startsWith('indulgence:')
        ) {
          depictionExposures.push({
            chapterId: r.chapter_id!,
            order: orderById.get(r.chapter_id!) ?? 0,
            entityId: r.entity_id!,
            facetId: r.facet_id!,
            facetKind: r.facet_kind!,
            excerpt: r.excerpt,
          });
        }
      }
    } catch {
      /* optional */
    }
  }

  const promises = loadMacroPromisesAndInfoGaps(
    db,
    projectId,
    scopeClause,
    doc,
    allowAdult,
    hierarchy,
    knowledgeEvents,
  );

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
  const factEventCount = new Map<string, number>();
  const relChangeCount = new Map<string, number>();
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
      const rows = db
        .prepare(
          `SELECT fact_id, subject_key, subject_name, predicate, fact_kind, value, source_chapter_id, valid_from_chapter_id FROM project_temporal_facts WHERE project_id = ? AND ${scopeClause} AND status IN ('confirmed', 'superseded') ORDER BY created_at_ms ASC`,
        )
        .all(projectId) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const chId =
          (typeof r.valid_from_chapter_id === 'string' && r.valid_from_chapter_id) ||
          (typeof r.source_chapter_id === 'string' && r.source_chapter_id) ||
          null;
        const ord = chId ? (orderById.get(chId) ?? 0) : 0;
        const [pred, val, sName, sk] = [
          String(r.predicate ?? '').trim(),
          String(r.value ?? '').trim(),
          String(r.subject_name ?? ''),
          String(r.subject_key ?? ''),
        ];
        if (r.fact_kind === 'event' && chId && orderById.has(chId)) {
          factEventCount.set(sk, (factEventCount.get(sk) ?? 0) + 1);
          if (sName && sName !== sk)
            factEventCount.set(sName, (factEventCount.get(sName) ?? 0) + 1);
          worldEvents.push({
            eventId: String(r.fact_id),
            title: `${sName} ${pred} ${val}`.trim(),
            chapterId: chId,
            order: ord,
            aftermathMentions: countMentionsAfter([sName, val], chapters, ord),
          });
        } else if (r.fact_kind === 'state') {
          const prev = lastVal.get(`${sk}\0${pred}`) ?? null;
          if (val !== prev) {
            stateBySubj.set(sk, [
              ...(stateBySubj.get(sk) ?? []),
              { predicate: pred, fromValue: prev, toValue: val, chapterId: chId, order: ord },
            ]);
            lastVal.set(`${sk}\0${pred}`, val);
            if (
              /relation|trust|bond|ally|enemy|rival|love|hate|关系|信任|敌|友|盟|恋|仇/i.test(pred)
            )
              relChangeCount.set(sk, (relChangeCount.get(sk) ?? 0) + 1);
          }
          if (chId && orderById.has(chId)) {
            const [num, lp] = [parseNum(val), pred.toLowerCase()];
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

  const [arcBeatsByChar, growthByChar] = [
    new Map<string, { lastOrd: number; revealLayer?: number }>(),
    new Map((readGrowthCurves(doc?.growth_curve) ?? []).map((g) => [g.character_id, g])),
  ];
  for (const rawBeat of asArr(asRecord(doc?.arc_registry)?.beats)) {
    const b = asRecord(rawBeat);
    const arcRef = asStr(b?.arcRef);
    if (!b || b.arcKind !== 'growth' || !arcRef) continue;
    const cid = arcRef.startsWith('growth:') ? arcRef.slice(7).trim() : arcRef;
    const ord =
      resolveOrderForInfoEntry(b, hierarchy) ??
      (typeof b.episodeIndex === 'number' ? b.episodeIndex + 1 : 0);
    const layer = parseRevealLayerNumber(b.revealLayer);
    const prev = arcBeatsByChar.get(cid) ?? { lastOrd: 0 };
    arcBeatsByChar.set(cid, {
      lastOrd: Math.max(prev.lastOrd, ord),
      revealLayer: layer !== undefined ? Math.max(prev.revealLayer ?? 0, layer) : prev.revealLayer,
    });
  }
  const relEdges = asArr(asRecord(doc?.relationship_graph)?.edges);
  const characters: MacroCharacterSignalInput[] = [];
  const settingAssets: NonNullable<MacroLedgerSignals['settingAssets']>[number][] = [];
  for (const item of asArr(doc?.asset_cards)) {
    const card = asRecord(item);
    if (
      !card ||
      isRestrictedJsonRecord(card, AUTHOR_PRUNE) ||
      (!allowAdult && (isAdultOnlyAssetCard(card) || isRestrictedJsonRecord(card, ADULT_PRUNE)))
    )
      continue;
    const [id, name] = [asStr(card.id), asStr(card.name)];
    if (!id || !name) continue;
    const aliases = asArr(asRecord(card.basics)?.aliases ?? card.aliases).filter(
      (a): a is string => typeof a === 'string' && a.trim().length > 0,
    );
    if (String(card.type ?? '').toLowerCase() === 'character') {
      const tr = stateBySubj.get(id) ?? stateBySubj.get(name) ?? [];
      const [growth, arcInfo] = [growthByChar.get(id), arcBeatsByChar.get(id)];
      const growthLast = (growth?.turning_points ?? []).reduce(
        (m, tp) =>
          Math.max(
            m,
            ...(tp.linked_episode_ids ?? []).map((ep) => hierarchy.orderByEpId.get(ep) ?? 0),
          ),
        0,
      );
      const lastOrd = Math.max(
        tr.reduce((m, t) => Math.max(m, t.order), 0),
        arcInfo?.lastOrd ?? 0,
        growthLast,
      );
      const growthLayer = (growth?.turning_points ?? []).reduce<number | undefined>((m, tp) => {
        const r = parseRevealLayerNumber(tp.revealLayer);
        return r !== undefined ? Math.max(m ?? 0, r) : m;
      }, undefined);
      const revealLayer = arcInfo?.revealLayer ?? growthLayer;
      const edgeHits = relEdges.filter((e) => {
        const er = asRecord(e);
        return er?.from === id || er?.to === id || er?.source === id || er?.target === id;
      }).length;
      const agency = estimateCharacterAgencySignals({
        entityId: id,
        name,
        aliases,
        chapters,
        knowledgeEvents,
        factEventCount: factEventCount.get(id) ?? factEventCount.get(name) ?? 0,
        relationshipChanges: (relChangeCount.get(id) ?? 0) + edgeHits,
      });
      const transitions =
        tr.length > 0
          ? tr.map(({ predicate, fromValue, toValue, chapterId }) => ({
              predicate,
              fromValue,
              toValue,
              chapterId,
            }))
          : growth
            ? [
                ...(growth.turning_points ?? []).map((tp) => ({
                  predicate: 'growth_turning_point',
                  fromValue: growth.start_state,
                  toValue: tp.turning_point,
                  chapterId: null,
                })),
                ...(growth.end_state
                  ? [
                      {
                        predicate: 'growth_arc',
                        fromValue: growth.start_state,
                        toValue: growth.end_state,
                        chapterId: null,
                      },
                    ]
                  : []),
              ]
            : [];
      const stagnant = growth || arcInfo || tr.length > 0 ? Math.max(0, maxOrder - lastOrd) : 0;
      characters.push({
        entityId: id,
        name,
        aliases,
        ...(revealLayer !== undefined ? { revealLayer } : {}),
        revealStagnantChapters: stagnant,
        ...agency,
        stateTransitions: transitions,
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
  const commits = asArr(brief?.commitments).filter((c) => {
    const r = asRecord(c);
    return (
      r &&
      (allowAdult || (r.ratingScope !== 'adult_only' && !isRestrictedJsonRecord(r, ADULT_PRUNE)))
    );
  });
  const isFulfilled = (s: unknown) =>
    ['fulfilled', 'completed', 'resolved'].includes(String(s ?? '').toLowerCase());
  const fulfilled =
    commits.filter((c) => isFulfilled(asRecord(c)?.status)).length +
    asArr(brief?.commitment_revisions).filter(
      (c) => String(asRecord(c)?.status ?? '').toLowerCase() === 'fulfilled',
    ).length;
  const lastText = chapters[chapters.length - 1]?.text.slice(-300) ?? '';
  const monotonyVectorConfig = db ? loadMonotonyConfig(db, projectId, scopeClause) : undefined;
  const powerCostAxis = [...powerByCh.entries()]
    .map(([chapterId, p]) => ({ chapterId, ...p }))
    .sort((a, b) => a.order - b.order);
  const hook =
    lastText.length > 0
      ? { nextVolumeHookIgnited: /[？?！!]|悬念|未完|然而|却在|突变/.test(lastText) }
      : {};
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
      ...hook,
      commitmentCount: commits.length,
      commitmentFulfilledCount: fulfilled,
    },
  };
}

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
    volumeIndex?: number;
  }) => {
    shouldTrigger: boolean;
    scopeLevel?: 'unit' | 'volume';
    targetId?: string;
    milestoneIncluded: boolean;
  },
) {
  const chapters = asArr(asRecord(doc?.novel)?.chapters) as Array<Record<string, unknown>>;
  const idx = chapters.findIndex((c) => asStr(c?.id) === chapterId);
  if (idx < 0) return null;
  const hierarchy = buildMacroHierarchyContext(doc, true);
  const curInfo = hierarchy.chapterInfoById.get(chapterId);
  const nextInfo = asStr(chapters[idx + 1]?.id)
    ? hierarchy.chapterInfoById.get(asStr(chapters[idx + 1]?.id))
    : undefined;
  const curEpSet = new Set(curInfo?.epIds ?? []);
  let arcUnit: string | undefined;
  let arcVol: string | undefined;
  for (const rawBeat of asArr(asRecord(doc?.arc_registry)?.beats)) {
    const b = asRecord(rawBeat);
    if (!b || b.action !== 'close' || !curEpSet.has(asStr(b.episodeId))) continue;
    if (b.arcKind === 'unit' && asStr(b.arcRef)) arcUnit = asStr(b.arcRef);
    if (b.arcKind === 'volume' && asStr(b.arcRef)) arcVol = asStr(b.arcRef);
  }
  const unitId = curInfo?.unitId ?? arcUnit;
  const volumeId = curInfo?.volumeId ?? arcVol;
  const volumeIndex = volumeId
    ? (hierarchy.phaseIndexById.get(volumeId) ?? curInfo?.volumeIndex)
    : undefined;
  const decision = detectFn({
    hasOutline: hierarchy.hasOutline,
    chapterOrder: idx + 1,
    isUnitEnd: Boolean(arcUnit) || Boolean(unitId && (!nextInfo || nextInfo.unitId !== unitId)),
    isVolumeEnd:
      Boolean(arcVol) || Boolean(volumeId && (!nextInfo || nextInfo.volumeId !== volumeId)),
    unitId,
    volumeId,
    ...(volumeIndex !== undefined ? { volumeIndex } : {}),
  });
  return decision.shouldTrigger && decision.scopeLevel && decision.targetId ? decision : null;
}
