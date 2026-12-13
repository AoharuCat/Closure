import type {
  AssetCard,
  CardTemporalStateResult,
  GraphEvidence,
  NarrativeAssertion,
  QualifiedGraphResult,
} from '@closure/shared-contracts';
import { humanizeTemporalFieldPath } from '../CardTemporalEvidenceSection';
import { coerceEvolutionStages } from '../EvolutionStagesSection';
import type { Translate } from '../fieldSpec';
import { coerceMasqueradeItems } from '../MasqueradeIdentitySection';
import { coerceSuppressionArcs } from '../SuppressionArcSection';

export interface TimelineChapterMeta {
  id: string;
  order?: number;
  sortOrder?: number;
  title?: string;
  displayNumber?: string;
}

export interface TimelineEpisodeMeta {
  id: string;
  index?: number;
  title?: string;
}

export interface TimelineFactEntry {
  id: string;
  kind: 'state_change' | 'relationship_turn';
  summary: string;
  excerpt?: string;
  evidence?: GraphEvidence;
  canJumpToQuote: boolean;
}

export interface TimelineChapterMilestone {
  key: string;
  chapterId?: string;
  chapterOrder: number;
  chapterHeading: string;
  chapterTitle?: string;
  isLatest: boolean;
  entries: TimelineFactEntry[];
}

export type PlannedTurnSource =
  | 'growth_curve'
  | 'masquerade_reveal'
  | 'suppression_arc'
  | 'evolution_stage';

export interface TimelinePlannedTurn {
  id: string;
  source: PlannedTurnSource;
  sourceBadge: string;
  anchorLabel: string;
  sortOrder: number;
  summary: string;
  detail?: string;
}

export interface CardEvolutionTimelineModel {
  establishedMilestones: TimelineChapterMilestone[];
  plannedTurns: TimelinePlannedTurn[];
  factCount: number;
  plannedCount: number;
  totalCount: number;
}

export interface BuildCardEvolutionTimelineInput {
  card: AssetCard;
  temporalState?: CardTemporalStateResult | null;
  characterGraph?: QualifiedGraphResult | null;
  growthCurveRaw?: unknown;
  chapters?: readonly TimelineChapterMeta[];
  episodes?: readonly TimelineEpisodeMeta[];
  t: Translate;
}

function extractNumericOrder(rawId: string | undefined): number | null {
  if (!rawId) return null;
  const match = rawId.match(/(\d+)/);
  if (!match) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : null;
}

function parseChapterIdFromSourceRefJson(sourceRef: string | undefined): string | undefined {
  if (!sourceRef) return undefined;
  try {
    const parsed = JSON.parse(sourceRef) as { sourceId?: unknown };
    if (typeof parsed?.sourceId === 'string' && parsed.sourceId.trim().length > 0) {
      return parsed.sourceId.trim();
    }
  } catch {
    // 非 JSON 形态时若本身是简短章节 ID 则回退使用，但排除长哈希
    if (sourceRef.length <= 48 && !sourceRef.includes('{')) {
      return sourceRef.trim();
    }
  }
  return undefined;
}

function formatScalarValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    return val
      .map((item) => formatScalarValue(item))
      .filter(Boolean)
      .join('、');
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => {
        const formatted = formatScalarValue(v);
        return formatted ? `${k}: ${formatted}` : '';
      })
      .filter(Boolean);
    return entries.join('；');
  }
  return '';
}

function formatAssertionNaturalSummary(assertion: NarrativeAssertion, t: Translate): string {
  const patchSummary = assertion.patch.summary?.trim();
  if (patchSummary) {
    return patchSummary;
  }
  const fieldLabel = humanizeTemporalFieldPath(assertion.patch.path, t);
  if (assertion.patch.op === 'remove') {
    return t('settingLocksTimeline.timeline.fieldClearedVerb', { field: fieldLabel });
  }
  const valueText = formatScalarValue(assertion.patch.value);
  if (valueText) {
    return t('settingLocksTimeline.timeline.fieldChangeVerb', {
      field: fieldLabel,
      value: valueText,
    });
  }
  return fieldLabel || t('settingLocksTimeline.timeline.evidenceSummaryFallback');
}

function pickBestEvidence(candidates: readonly GraphEvidence[]): GraphEvidence | undefined {
  if (candidates.length === 0) return undefined;
  const navigable = candidates.find(
    (ev) =>
      ev.status === 'current' &&
      typeof ev.navigationRef === 'string' &&
      ev.navigationRef.length > 0,
  );
  if (navigable) return navigable;
  const withExcerpt = candidates.find(
    (ev) => typeof ev.excerpt === 'string' && ev.excerpt.trim().length > 0,
  );
  return withExcerpt ?? candidates[0];
}

interface NormalizedGrowthCurve {
  characterId: string;
  startState?: string;
  turningPoints: Array<{ turningPoint: string; linkedEpisodeIds: string[] }>;
  regressions: string[];
  endState?: string;
  linkedEpisodeIds: string[];
}

function coerceGrowthCurvesForCard(raw: unknown, card: AssetCard): NormalizedGrowthCurve[] {
  if (!raw || typeof raw !== 'object') return [];
  const rawList: Array<Record<string, unknown>> = [];

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        rawList.push(item as Record<string, unknown>);
      }
    }
  } else {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.character_id === 'string' || typeof obj.start_state === 'string') {
      rawList.push(obj);
    } else {
      for (const [key, val] of Object.entries(obj)) {
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          const rec = val as Record<string, unknown>;
          rawList.push({
            ...rec,
            character_id: typeof rec.character_id === 'string' ? rec.character_id : key,
          });
        }
      }
    }
  }

  const out: NormalizedGrowthCurve[] = [];
  for (const item of rawList) {
    const charId = typeof item.character_id === 'string' ? item.character_id.trim() : '';
    if (!charId) continue;
    if (charId !== card.id && charId !== card.name) continue;

    const turningPoints: Array<{ turningPoint: string; linkedEpisodeIds: string[] }> = [];
    if (Array.isArray(item.turning_points)) {
      for (const tp of item.turning_points) {
        if (typeof tp === 'string' && tp.trim()) {
          turningPoints.push({ turningPoint: tp.trim(), linkedEpisodeIds: [] });
        } else if (tp && typeof tp === 'object' && !Array.isArray(tp)) {
          const tpObj = tp as Record<string, unknown>;
          const text = typeof tpObj.turning_point === 'string' ? tpObj.turning_point.trim() : '';
          if (!text) continue;
          const epIds = Array.isArray(tpObj.linked_episode_ids)
            ? tpObj.linked_episode_ids.filter(
                (id): id is string => typeof id === 'string' && id.trim().length > 0,
              )
            : [];
          turningPoints.push({ turningPoint: text, linkedEpisodeIds: epIds });
        }
      }
    }

    const regressions = Array.isArray(item.regressions)
      ? item.regressions
          .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
          .map((r) => r.trim())
      : [];

    const linkedEpisodeIds = Array.isArray(item.linked_episode_ids)
      ? item.linked_episode_ids
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          .map((id) => id.trim())
      : [];

    out.push({
      characterId: charId,
      startState: typeof item.start_state === 'string' ? item.start_state.trim() : undefined,
      turningPoints,
      regressions,
      endState: typeof item.end_state === 'string' ? item.end_state.trim() : undefined,
      linkedEpisodeIds,
    });
  }
  return out;
}

/**
 * 纯函数：聚合已落笔正文事实（`readCardTemporalState` + `queryCharacterGraph`）与
 * 未入正文的后续规划转折（`growth_curve` + 马甲预计掉马锚 + 金手指封禁弧），
 * 严格物理分轨，零底层 H/T/assertionId 调试串。
 */
export function buildCardEvolutionTimelineModel(
  input: BuildCardEvolutionTimelineInput,
): CardEvolutionTimelineModel {
  const {
    card,
    temporalState,
    characterGraph,
    growthCurveRaw,
    chapters = [],
    episodes = [],
    t,
  } = input;

  const chapterMap = new Map<string, TimelineChapterMeta>();
  chapters.forEach((ch, idx) => {
    chapterMap.set(ch.id, {
      ...ch,
      order: ch.order ?? ch.sortOrder ?? idx + 1,
    });
  });

  const episodeMap = new Map<string, TimelineEpisodeMeta>();
  episodes.forEach((ep, idx) => {
    episodeMap.set(ep.id, {
      ...ep,
      index: ep.index ?? idx + 1,
    });
  });

  const resolveChapterPresentation = (
    chapterId: string | undefined,
    fallbackStoryTime?: number,
  ): { key: string; chapterId?: string; order: number; heading: string; title?: string } => {
    if (chapterId) {
      const meta = chapterMap.get(chapterId);
      if (meta) {
        const displayNum =
          meta.displayNumber ?? String(meta.order ?? extractNumericOrder(chapterId) ?? 1);
        return {
          key: `ch:${chapterId}`,
          chapterId,
          order: meta.order ?? extractNumericOrder(chapterId) ?? fallbackStoryTime ?? 9999,
          heading: t('settingLocksTimeline.timeline.chapterLabel', { chapter: displayNum }),
          title: meta.title,
        };
      }
      const epMeta = episodeMap.get(chapterId);
      if (epMeta) {
        const epNum = epMeta.index ?? extractNumericOrder(chapterId) ?? 1;
        return {
          key: `ch:${chapterId}`,
          chapterId,
          order: epNum,
          heading: t('settingLocksTimeline.timeline.chapterLabel', { chapter: epNum }),
          title: epMeta.title,
        };
      }
      const extracted = extractNumericOrder(chapterId);
      return {
        key: `ch:${chapterId}`,
        chapterId,
        order: extracted ?? fallbackStoryTime ?? 9999,
        heading:
          extracted !== null
            ? t('settingLocksTimeline.timeline.chapterLabel', { chapter: extracted })
            : t('settingLocksTimeline.timeline.chapterFallback', { id: chapterId }),
      };
    }

    return {
      key: fallbackStoryTime !== undefined ? `time:${fallbackStoryTime}` : 'unanchored',
      order: fallbackStoryTime ?? 99999,
      heading: t('settingLocksTimeline.timeline.unanchoredFactLabel'),
    };
  };

  // ── 1. 实心主轨：已写正文事实 ──
  const milestoneBuckets = new Map<
    string,
    {
      chapterId?: string;
      chapterOrder: number;
      chapterHeading: string;
      chapterTitle?: string;
      entries: TimelineFactEntry[];
    }
  >();

  const appendFactEntry = (
    pres: ReturnType<typeof resolveChapterPresentation>,
    entry: TimelineFactEntry,
  ) => {
    const existing = milestoneBuckets.get(pres.key);
    if (existing) {
      existing.entries.push(entry);
    } else {
      milestoneBuckets.set(pres.key, {
        chapterId: pres.chapterId,
        chapterOrder: pres.order,
        chapterHeading: pres.heading,
        chapterTitle: pres.title,
        entries: [entry],
      });
    }
  };

  if (
    temporalState &&
    (temporalState.status === 'available' || temporalState.status === 'partial')
  ) {
    const evidenceByAssertion = new Map<string, GraphEvidence[]>();
    for (const item of temporalState.evidence) {
      const list = evidenceByAssertion.get(item.assertionId) ?? [];
      list.push(item.evidence);
      evidenceByAssertion.set(item.assertionId, list);
    }

    const seenAssertions = new Set<string>();
    const allAssertions: NarrativeAssertion[] = [
      ...temporalState.history,
      ...temporalState.evidenceOnly,
      ...temporalState.fields.flatMap((f) => f.history),
    ];

    for (const assertion of allAssertions) {
      if (seenAssertions.has(assertion.id)) continue;
      seenAssertions.add(assertion.id);
      // 严禁把作者计划域混入已写正文事实主轨
      if (assertion.domain === 'author-plan') continue;

      const evList = evidenceByAssertion.get(assertion.id) ?? [];
      const bestEv = pickBestEvidence(evList);
      const chapterId =
        assertion.evidence?.sourceRef?.sourceId ||
        parseChapterIdFromSourceRefJson(bestEv?.sourceRef) ||
        assertion.evidence?.episodeId;

      const pres = resolveChapterPresentation(chapterId, assertion.patch.storyTime);
      const summary = formatAssertionNaturalSummary(assertion, t);
      const canJump = Boolean(
        bestEv &&
          bestEv.status === 'current' &&
          typeof bestEv.navigationRef === 'string' &&
          bestEv.navigationRef.length > 0,
      );

      appendFactEntry(pres, {
        id: `fact-assert-${assertion.id}`,
        kind: 'state_change',
        summary,
        ...(bestEv?.excerpt?.trim() ? { excerpt: bestEv.excerpt.trim() } : {}),
        ...(bestEv ? { evidence: bestEv } : {}),
        canJumpToQuote: canJump,
      });
    }
  }

  if (characterGraph && card.type === 'character') {
    const nodeLabelMap = new Map<string, { label: string; assetCardId: string }>();
    for (const node of characterGraph.nodes) {
      nodeLabelMap.set(node.id, { label: node.label, assetCardId: node.assetCardId });
    }

    for (const edge of characterGraph.edges) {
      // 严格排除未落笔的作者规划或建议边
      if (
        edge.actuality === 'planned' ||
        edge.domain === 'authored' ||
        edge.domain === 'suggestion'
      ) {
        continue;
      }
      // 要求至少具备实际已确认状态或正文证据
      if (edge.actuality !== 'established' && edge.evidence.length === 0) {
        continue;
      }

      const fromNode = nodeLabelMap.get(edge.from);
      const toNode = nodeLabelMap.get(edge.to);
      const peerLabel =
        fromNode?.assetCardId === card.id
          ? (toNode?.label ?? edge.to)
          : toNode?.assetCardId === card.id
            ? (fromNode?.label ?? edge.from)
            : (toNode?.label ?? fromNode?.label ?? edge.to);

      const relationText =
        edge.label?.trim() || t(`settingPage.relationships.type.${edge.relationType}`);
      const summary = t('settingLocksTimeline.timeline.relationEdgeSummary', {
        peer: peerLabel,
        relation: relationText,
      });

      const bestEv = pickBestEvidence(edge.evidence);
      const chapterId = parseChapterIdFromSourceRefJson(bestEv?.sourceRef);
      const pres = resolveChapterPresentation(chapterId);
      const canJump = Boolean(
        bestEv &&
          bestEv.status === 'current' &&
          typeof bestEv.navigationRef === 'string' &&
          bestEv.navigationRef.length > 0,
      );

      appendFactEntry(pres, {
        id: `fact-edge-${edge.id}`,
        kind: 'relationship_turn',
        summary,
        ...(bestEv?.excerpt?.trim() ? { excerpt: bestEv.excerpt.trim() } : {}),
        ...(bestEv ? { evidence: bestEv } : {}),
        canJumpToQuote: canJump,
      });
    }
  }

  const sortedMilestones = Array.from(milestoneBuckets.entries())
    .sort(([, a], [, b]) => a.chapterOrder - b.chapterOrder)
    .map(([key, bucket], idx, arr) => ({
      key,
      chapterId: bucket.chapterId,
      chapterOrder: bucket.chapterOrder,
      chapterHeading: bucket.chapterHeading,
      chapterTitle: bucket.chapterTitle,
      isLatest: idx === arr.length - 1,
      entries: bucket.entries,
    }));

  const factCount = sortedMilestones.reduce((acc, m) => acc + m.entries.length, 0);

  // ── 2. 虚线预告轨：后续规划转折 · 未入正文 ──
  const plannedTurns: TimelinePlannedTurn[] = [];

  const formatEpisodeAnchor = (
    refOrIds: string | readonly string[] | undefined,
  ): {
    label: string;
    order: number;
  } => {
    const refs =
      typeof refOrIds === 'string'
        ? refOrIds.trim()
          ? [refOrIds.trim()]
          : []
        : Array.isArray(refOrIds)
          ? refOrIds.map((x) => x.trim()).filter(Boolean)
          : [];

    if (refs.length === 0) {
      return {
        label: t('settingLocksTimeline.timeline.plannedAnchorUnset'),
        order: 99999,
      };
    }

    const first = refs[0];
    const ep = episodeMap.get(first);
    const ch = chapterMap.get(first);
    const order = ep?.index ?? ch?.order ?? extractNumericOrder(first) ?? 50000;

    const formattedLabels = refs.map((ref) => {
      const matchedEp = episodeMap.get(ref);
      if (matchedEp) {
        return matchedEp.title ? `${ref} · ${matchedEp.title}` : ref;
      }
      const matchedCh = chapterMap.get(ref);
      if (matchedCh) {
        return matchedCh.title ? `${ref} · ${matchedCh.title}` : ref;
      }
      return ref;
    });

    return {
      label: formattedLabels.join(' ~ '),
      order,
    };
  };

  // 2a. 角色成长弧线（growth_curve）
  const matchedCurves = coerceGrowthCurvesForCard(growthCurveRaw, card);
  matchedCurves.forEach((curve, curveIdx) => {
    curve.turningPoints.forEach((tp, tpIdx) => {
      const anchor = formatEpisodeAnchor(
        tp.linkedEpisodeIds.length > 0 ? tp.linkedEpisodeIds : curve.linkedEpisodeIds,
      );
      plannedTurns.push({
        id: `plan-gc-tp-${curveIdx}-${tpIdx}`,
        source: 'growth_curve',
        sourceBadge: t('settingLocksTimeline.timeline.sourceGrowthCurve'),
        anchorLabel: anchor.label,
        sortOrder: anchor.order + tpIdx * 0.01,
        summary: t('settingLocksTimeline.timeline.sourceGrowthTurn', { text: tp.turningPoint }),
      });
    });

    curve.regressions.forEach((reg, regIdx) => {
      const anchor = formatEpisodeAnchor(curve.linkedEpisodeIds);
      plannedTurns.push({
        id: `plan-gc-reg-${curveIdx}-${regIdx}`,
        source: 'growth_curve',
        sourceBadge: t('settingLocksTimeline.timeline.sourceGrowthCurve'),
        anchorLabel: anchor.label,
        sortOrder: anchor.order + 0.2 + regIdx * 0.01,
        summary: t('settingLocksTimeline.timeline.sourceGrowthRegression', { text: reg }),
      });
    });

    if (curve.endState) {
      plannedTurns.push({
        id: `plan-gc-end-${curveIdx}`,
        source: 'growth_curve',
        sourceBadge: t('settingLocksTimeline.timeline.sourceGrowthCurve'),
        anchorLabel: t('settingLocksTimeline.timeline.plannedAnchorUnset'),
        sortOrder: 99990 + curveIdx,
        summary: t('settingLocksTimeline.timeline.sourceGrowthEnd', { text: curve.endState }),
      });
    }
  });

  // 2b. 角色多重马甲预计掉马锚（masqueradeIdentities）
  if (card.type === 'character') {
    const personas = coerceMasqueradeItems(card.masqueradeIdentities);
    personas.forEach((persona) => {
      if (persona.status === 'revealed') return;
      if (!persona.plannedRevealEpisodeRef && !persona.unmaskCondition) return;
      const anchor = formatEpisodeAnchor(persona.plannedRevealEpisodeRef);
      plannedTurns.push({
        id: `plan-masq-${persona.personaId}`,
        source: 'masquerade_reveal',
        sourceBadge: t('settingLocksTimeline.timeline.sourceMasquerade'),
        anchorLabel: anchor.label,
        sortOrder: anchor.order,
        summary: t('settingLocksTimeline.timeline.masqueradeRevealSummary', {
          codename: persona.codename,
        }),
        ...(persona.unmaskCondition
          ? {
              detail: t('settingLocksTimeline.timeline.masqueradeConditionNote', {
                condition: persona.unmaskCondition,
              }),
            }
          : {}),
      });
    });
  }

  // 2c. 金手指中盘封禁/休眠破局弧（suppressionArcs）
  if (card.type === 'golden_finger') {
    const arcs = coerceSuppressionArcs(card.suppressionArcs);
    arcs.forEach((arc, arcIdx) => {
      const rangeRefs = [arc.fromEpisodeId, arc.toEpisodeId].filter(
        (x): x is string => typeof x === 'string' && x.trim().length > 0,
      );
      const anchor =
        rangeRefs.length > 0
          ? formatEpisodeAnchor(rangeRefs)
          : arc.volumeIndex !== undefined
            ? { label: `V${arc.volumeIndex}`, order: arc.volumeIndex * 100 }
            : {
                label: t('settingLocksTimeline.timeline.plannedAnchorUnset'),
                order: 80000 + arcIdx,
              };

      const modeLabel = t(`settingLocksTimeline.suppression.mode.${arc.suppressionMode}`);
      const detailParts: string[] = [];
      if (arc.triggerCondition) detailParts.push(arc.triggerCondition);
      if (arc.protagonistFallbackMeans || arc.breakthroughCondition) {
        detailParts.push(
          t('settingLocksTimeline.timeline.suppressionFallbackNote', {
            means: arc.protagonistFallbackMeans ?? '—',
            condition: arc.breakthroughCondition ?? '—',
          }),
        );
      }

      plannedTurns.push({
        id: `plan-supp-${arc.arcId}`,
        source: 'suppression_arc',
        sourceBadge: t('settingLocksTimeline.timeline.sourceSuppression'),
        anchorLabel: anchor.label,
        sortOrder: anchor.order,
        summary: t('settingLocksTimeline.timeline.suppressionRangeSummary', {
          title: arc.title,
          mode: modeLabel,
        }),
        ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
      });
    });
  }

  // 2d. 全类型设定卡阶段演化规划（evolutionStages）
  const evoStages = coerceEvolutionStages(card.evolutionStages);
  evoStages.forEach((stage, stIdx) => {
    const hardRange = [stage.effectiveFromChapterId, stage.effectiveToChapterId].filter(
      (x): x is string => typeof x === 'string' && x.trim().length > 0,
    );
    const softRange = [
      stage.phaseOrEpisodeAnchor?.fromEpisodeId,
      stage.phaseOrEpisodeAnchor?.toEpisodeId,
    ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    const phaseRef = stage.phaseOrEpisodeAnchor?.phaseRef?.trim();
    const anchor =
      hardRange.length > 0
        ? formatEpisodeAnchor(hardRange)
        : softRange.length > 0
          ? formatEpisodeAnchor(softRange)
          : phaseRef
            ? { label: phaseRef, order: (extractNumericOrder(phaseRef) ?? 10) * 100 + stIdx }
            : {
                label: t('settingLocksTimeline.timeline.plannedAnchorUnset'),
                order: 70000 + stIdx,
              };

    const statusLabel = t(`settingLocksTimeline.evolution.status.${stage.status}`);
    const detailParts: string[] = [];
    if (stage.triggerSummary) detailParts.push(stage.triggerSummary);
    if (stage.residualTrace) {
      detailParts.push(
        t('settingLocksTimeline.timeline.evolutionStageTraceNote', { trace: stage.residualTrace }),
      );
    }
    if (stage.stageTaboos && stage.stageTaboos.length > 0) {
      detailParts.push(
        t('settingLocksTimeline.timeline.evolutionStageTaboosNote', {
          taboos: stage.stageTaboos.join('、'),
        }),
      );
    }

    plannedTurns.push({
      id: `plan-evo-${stage.stageId}`,
      source: 'evolution_stage',
      sourceBadge: t('settingLocksTimeline.timeline.sourceEvolutionStage'),
      anchorLabel: anchor.label,
      sortOrder: anchor.order + stIdx * 0.01,
      summary: t('settingLocksTimeline.timeline.evolutionStageSummary', {
        label: stage.label,
        status: statusLabel,
      }),
      ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
    });
  });

  plannedTurns.sort((a, b) => a.sortOrder - b.sortOrder);

  return {
    establishedMilestones: sortedMilestones,
    plannedTurns,
    factCount,
    plannedCount: plannedTurns.length,
    totalCount: factCount + plannedTurns.length,
  };
}
