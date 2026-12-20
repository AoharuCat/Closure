import type { FluentIconName } from '../../shared/components/fluent/icons';
import {
  applyEpisodeActions,
  applyOutlineV2Actions,
  collectAllStoryUnits,
  collectAntiDeflationCandidates,
  collectAntiFormulaicMonotonyCandidates,
  collectSellingPointStarvationCandidate,
  creativeBriefSchema,
  episodeOutlineSchema,
  INTENTIONAL_VARIANCE_BADGE_PREFIX,
  outlineV2Schema,
  promiseRegistrySchema,
  resolveEmotionVerifyThresholds,
  resolveEpisodeUnitRef,
  verifyReaderTopology,
  type AntiDeflationCandidate,
  type AntiFormulaicMonotonyCandidate,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type OutlineV2,
  type PlotRulerProfile,
  type PromiseRegistry,
  type ResolvedEmotionVerifyThresholds,
  type ResolvedStoryUnit,
  type SceneGraph,
  type SellingPointStarvationCandidate,
  type StructureStrictness,
  type VadTriple,
} from '@closure/shared-contracts';
import {
  deriveEmotionTint,
  resolveEmotionCurve,
  resolveEmotionPointsForTimeline,
} from './EmotionOverlay';
import { resolvePacingCurve } from './PacingOverlay';
import { PENDING_CHAPTER_SENTINEL, resolveSceneChapterRange } from './workbenchLayout';
import type { StructureOutlineJumpTarget } from './outlineJumpBridge';

export type ReservoirPolarity = 'compress' | 'rebound' | 'neutral' | 'semantic' | 'empty';

export type ReservoirChapterSample = {
  chapterIndex: number;
  episodeId?: string;
  episodeTitle?: string;
  phaseId?: string;
  unitId?: string;
  valence: number | null;
  arousal: number | null;
  dominance: number | null;
  moodLabel: string;
  hasVad: boolean;
  polarity: ReservoirPolarity;
  freeformOverride: boolean;
  intentionalVarianceReason?: string;
  pointSource: EmotionCurve['unit'] | 'pacing' | 'none';
};

export type ReservoirDiagnosticKind =
  | 'unearned_payoff'
  | 'post_climax_void'
  | 'selling_point_starvation'
  | 'anti_formulaic_monotony';

export type ReservoirDiagnosticCapsule = {
  id: string;
  kind: ReservoirDiagnosticKind;
  severity: 'alert' | 'warning' | 'soft';
  icon: FluentIconName;
  badge: string;
  summary: string;
  chapterIndex?: number;
  jumpTarget?: StructureOutlineJumpTarget;
  /** For `anti_formulaic_monotony`: target unit IDs eligible for `[刻意为之 · 标记破格]`. */
  monotonyUnitIds?: string[];
  monotonyEpisodeIds?: string[];
};

export type ReservoirBandModel = {
  granularity: EmotionCurve['unit'] | 'none';
  samples: ReservoirChapterSample[];
  thresholds: ResolvedEmotionVerifyThresholds;
  diagnostics: ReservoirDiagnosticCapsule[];
  activeOverrides: Array<{
    targetKind: 'phase' | 'unit' | 'episode';
    id: string;
    label: string;
    reason?: string;
    badgeText: string;
  }>;
  antiDeflation: AntiDeflationCandidate[];
  sellingPointStarvation: SellingPointStarvationCandidate | null;
  antiFormulaicMonotony: AntiFormulaicMonotonyCandidate[];
};

function extractPointVad(point: EmotionPoint): VadTriple | null {
  if (point.sceneVad) return point.sceneVad;
  const vads = (point.characters ?? []).flatMap((c) => (c.vad ? [c.vad] : []));
  if (vads.length === 0) return null;
  return {
    v: vads.reduce((s, x) => s + x.v, 0) / vads.length,
    a: vads.reduce((s, x) => s + x.a, 0) / vads.length,
    d: vads.reduce((s, x) => s + x.d, 0) / vads.length,
  };
}

function classifyReservoirPolarity(v: number | null, hasMood: boolean): ReservoirPolarity {
  if (v === null) return hasMood ? 'semantic' : 'empty';
  if (v > 0.15) return 'rebound';
  if (v < -0.15) return 'compress';
  return 'neutral';
}

function readVarianceReason(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function isFreeformOverrideActive(
  target: { freeform_override?: boolean; intentional_variance_reason?: string } | undefined,
): boolean {
  return Boolean(
    target?.freeform_override === true || readVarianceReason(target?.intentional_variance_reason),
  );
}

function safeParseEpisodes(raw: unknown): EpisodeOutline[] {
  if (!Array.isArray(raw)) return [];
  const out: EpisodeOutline[] = [];
  for (const item of raw) {
    const parsed = episodeOutlineSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function buildReservoirBandModel(input: {
  chapterTrackCount: number;
  rawEmotionCurve: unknown;
  rawPacingCurve?: unknown;
  rawOutline?: unknown;
  rawEpisodes?: unknown;
  rawCreativeBrief?: unknown;
  rawPromiseRegistry?: unknown;
  sceneGraph?: SceneGraph;
}): ReservoirBandModel {
  const emotionCurve = resolveEmotionCurve(input.rawEmotionCurve);
  const pacingCurve = resolvePacingCurve(input.rawPacingCurve);
  const parsedOutline = outlineV2Schema.safeParse(input.rawOutline);
  const outline: OutlineV2 | undefined = parsedOutline.success ? parsedOutline.data : undefined;
  const phases = outline?.phases ?? [];
  const phaseById = new Map(phases.map((p) => [p.id, p] as const));
  const storyUnits: ResolvedStoryUnit[] = outline ? collectAllStoryUnits(outline) : [];
  const unitById = new Map(storyUnits.map((u) => [u.id, u] as const));

  const episodes = safeParseEpisodes(input.rawEpisodes);
  const episodeById = new Map(episodes.map((ep) => [ep.id, ep] as const));
  const episodeByIndex = new Map(episodes.map((ep) => [ep.index, ep] as const));

  const parsedBrief = creativeBriefSchema.safeParse(input.rawCreativeBrief);
  const brief = parsedBrief.success ? parsedBrief.data : undefined;
  const strictness: StructureStrictness | undefined = brief?.structure_strictness;
  const plotRuler: PlotRulerProfile | undefined = brief?.plot_ruler_profile;

  const parsedPromises = promiseRegistrySchema.safeParse(input.rawPromiseRegistry);
  const promiseRegistry: PromiseRegistry | undefined = parsedPromises.success
    ? parsedPromises.data
    : undefined;

  // Full-granularity resolution: chapter / episode / act via resolveEmotionPointsForTimeline,
  // AND scene granularity aggregated cleanly into per-chapter samples so scene-unit projects
  // never render a blank reservoir band!
  const resolved = resolveEmotionPointsForTimeline(
    emotionCurve,
    input.sceneGraph?.nodes,
    episodes,
    phases,
  );

  const chapterPoints = new Map<number, EmotionPoint[]>();
  for (const [ch, pt] of resolved.byChapter) {
    chapterPoints.set(ch, [pt]);
  }
  if (emotionCurve?.unit === 'scene' && input.sceneGraph) {
    for (const node of input.sceneGraph.nodes) {
      const pt = resolved.byNode.get(node.id);
      if (!pt) continue;
      const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
      const ch = range ? range.colStart : node.presentationOrder?.chapter;
      if (typeof ch !== 'number' || ch < 0 || ch === PENDING_CHAPTER_SENTINEL) continue;
      const list = chapterPoints.get(ch) ?? [];
      list.push(pt);
      chapterPoints.set(ch, list);
    }
  }

  // Fallback pacing intensity by chapter for projects that only have pacing_curve
  const pacingByChapter = new Map<number, number>();
  if (pacingCurve && input.sceneGraph) {
    const intensityByRef = new Map(pacingCurve.points.map((p) => [p.refId, p.intensity] as const));
    for (const ep of episodes) {
      const direct = intensityByRef.get(ep.id);
      if (direct !== undefined) pacingByChapter.set(ep.index, direct);
    }
    for (const node of input.sceneGraph.nodes) {
      const v = intensityByRef.get(node.id);
      if (v === undefined) continue;
      const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
      const ch = range ? range.colStart : node.presentationOrder?.chapter;
      if (typeof ch === 'number' && ch >= 0 && ch !== PENDING_CHAPTER_SENTINEL) {
        const prev = pacingByChapter.get(ch);
        if (prev === undefined || v > prev) pacingByChapter.set(ch, v);
      }
    }
  }

  const trackCount = Math.max(
    input.chapterTrackCount,
    episodes.reduce((m, e) => Math.max(m, e.index + 1), 0),
    [...chapterPoints.keys()].reduce((m, k) => Math.max(m, k + 1), 0),
  );

  const samples: ReservoirChapterSample[] = [];
  const orderedVadSeries: (VadTriple | null)[] = [];
  const sampleIndexToChapter: number[] = [];

  for (let c = 0; c < trackCount; c++) {
    const ep = episodeByIndex.get(c);
    const unitRef = ep ? resolveEpisodeUnitRef(ep) : undefined;
    const unit = unitRef ? unitById.get(unitRef) : undefined;
    const phase =
      (ep?.phase_ref ? phaseById.get(ep.phase_ref) : undefined) ??
      (unit?.phase_ref ? phaseById.get(unit.phase_ref) : undefined);
    const phaseId = phase?.id ?? ep?.phase_ref ?? unit?.phase_ref;
    const pts = chapterPoints.get(c) ?? [];

    let valence: number | null = null;
    let arousal: number | null = null;
    let dominance: number | null = null;
    let moodLabel = '';
    let pointSource: ReservoirChapterSample['pointSource'] = 'none';

    if (pts.length > 0) {
      pointSource = emotionCurve?.unit ?? 'chapter';
      const vads = pts.map(extractPointVad).filter((v): v is VadTriple => v !== null);
      if (vads.length > 0) {
        // Choose signed peak magnitude for valence so strong dips/rebounds inside a chapter aren't washed out
        const dominantVad = vads.reduce(
          (best, cur) => (Math.abs(cur.v) >= Math.abs(best.v) ? cur : best),
          vads[0]!,
        );
        valence = Number(dominantVad.v.toFixed(2));
        arousal = Number((vads.reduce((s, x) => s + x.a, 0) / vads.length).toFixed(2));
        dominance = Number((vads.reduce((s, x) => s + x.d, 0) / vads.length).toFixed(2));
      }
      moodLabel = pts
        .map((p) => deriveEmotionTint(p).title)
        .filter(Boolean)
        .join(' / ');
    } else if (pacingByChapter.has(c)) {
      pointSource = 'pacing';
      const intensity = pacingByChapter.get(c)!;
      // Map pacing intensity (0..10) to arousal (-1..1), keeping valence neutral so it doesn't fabricate polarity
      arousal = Number(Math.max(-1, Math.min(1, intensity / 5 - 1)).toFixed(2));
    }

    const freeformOverride =
      isFreeformOverrideActive(ep) ||
      isFreeformOverrideActive(unit) ||
      isFreeformOverrideActive(phase);
    const intentionalVarianceReason =
      readVarianceReason(ep?.intentional_variance_reason) ??
      readVarianceReason(unit?.intentional_variance_reason) ??
      readVarianceReason(phase?.intentional_variance_reason);

    const sample: ReservoirChapterSample = {
      chapterIndex: c,
      episodeId: ep?.id,
      episodeTitle: ep?.title,
      phaseId,
      unitId: unitRef,
      valence,
      arousal,
      dominance,
      moodLabel,
      hasVad: valence !== null,
      polarity: classifyReservoirPolarity(valence, moodLabel.length > 0),
      freeformOverride,
      intentionalVarianceReason,
      pointSource,
    };
    samples.push(sample);

    if (valence !== null && arousal !== null && dominance !== null) {
      orderedVadSeries.push({ v: valence, a: arousal, d: dominance });
      sampleIndexToChapter.push(c);
    }
  }

  const thresholds = resolveEmotionVerifyThresholds({
    plotRuler,
    structureStrictness: strictness,
  });

  const readerTopology = verifyReaderTopology(orderedVadSeries, {
    plotRuler,
    structureStrictness: strictness,
  });

  const indexByEpisodeId = new Map(episodes.map((ep) => [ep.id, ep.index] as const));

  const antiDeflation = collectAntiDeflationCandidates({
    structureStrictness: strictness,
    episodes,
    storyUnits,
    sceneGraph: input.sceneGraph,
    promiseRegistry,
    indexByEpisodeId,
  });

  const sellingPointStarvation = collectSellingPointStarvationCandidate({
    episodes,
    storyUnits,
    sceneGraph: input.sceneGraph,
    promiseRegistry,
    coreSellingPoint: brief?.core_selling_point,
    readerDesireSubstitute: brief?.reader_desire_substitute,
    primaryPlotModes: brief?.primary_plot_modes,
    sellingPointKeywords: brief?.selling_point_keywords,
    structureStrictness: strictness,
    plotRuler,
  });
  const antiFormulaicMonotony = collectAntiFormulaicMonotonyCandidates({
    storyUnits,
    episodes,
  });
  const diagnostics: ReservoirDiagnosticCapsule[] = [];

  // 1. 未蓄势廉价爽点
  // 尊重 `literary_freeform` 全局豁免及单章/所属单元/分卷级 `freeform_override` 豁免，
  // 避免底层 `reboundEvents` 遥测绕过豁免与平和 `刻意破格/留白` 徽章并排冲突。
  const unearnedEvents =
    strictness === 'literary_freeform' || !readerTopology.unearnedPayoffDetected
      ? []
      : (readerTopology.reboundEvents ?? []).filter((ev) => {
          if (ev.band !== 'under_compressed') return false;
          const evChapter =
            ev.sceneIndex !== undefined ? sampleIndexToChapter[ev.sceneIndex] : undefined;
          return !(evChapter !== undefined && samples[evChapter]?.freeformOverride);
        });
  if (unearnedEvents.length > 0) {
    const firstEv = unearnedEvents[0]!;
    const reboundChapter =
      firstEv.sceneIndex !== undefined && sampleIndexToChapter[firstEv.sceneIndex] !== undefined
        ? sampleIndexToChapter[firstEv.sceneIndex]!
        : (samples.find((s) => s.polarity === 'rebound' && !s.freeformOverride)?.chapterIndex ?? 0);
    const priorChapter = Math.max(0, reboundChapter - 1);
    const priorEp = episodeByIndex.get(priorChapter) ?? episodeByIndex.get(reboundChapter);
    diagnostics.push({
      id: 'diag-unearned-payoff',
      kind: 'unearned_payoff',
      severity: 'alert',
      icon: 'error',
      badge: '未蓄势廉价爽点',
      summary: `第 ${reboundChapter + 1} 章爽点前缺少足够下压蓄水，建议在第 ${priorChapter + 1} 章补足受挫或危机压迫`,
      chapterIndex: priorChapter,
      jumpTarget: {
        section: 'episode',
        phaseId: priorEp?.phase_ref,
        episodeId: priorEp?.id,
        episodeIndex: priorEp?.index ?? priorChapter,
      },
    });
  }

  // 2. 贤者时间平线（缺续命钩）
  if (antiDeflation.length > 0) {
    const first = antiDeflation[0]!;
    const targetUnit = first.scope === 'story_unit' ? unitById.get(first.targetId) : undefined;
    const targetEp =
      first.scope !== 'story_unit'
        ? episodeById.get(first.targetId)
        : (episodes.find(
            (e) =>
              resolveEpisodeUnitRef(e) === first.targetId &&
              (e.unit_phase === 'climax' || e.unit_phase === 'harvest'),
          ) ?? episodes.find((e) => resolveEpisodeUnitRef(e) === first.targetId));
    const jumpTarget: StructureOutlineJumpTarget = targetUnit
      ? { section: 'storyUnit', phaseId: targetUnit.phase_ref, unitId: targetUnit.id }
      : {
          section: 'episode',
          phaseId: targetEp?.phase_ref,
          episodeId: targetEp?.id,
          episodeIndex: targetEp?.index ?? 0,
        };
    diagnostics.push({
      id: 'diag-post-climax-void',
      kind: 'post_climax_void',
      severity: 'warning',
      icon: 'warning',
      badge: '贤者时间平线（缺续命钩）',
      summary: first.summary,
      chapterIndex: targetEp?.index,
      jumpTarget,
    });
  }

  // 3. 核心卖点断粮
  if (sellingPointStarvation) {
    const firstEpId = sellingPointStarvation.starvedEpisodeIds[0];
    const targetEp = firstEpId ? episodeById.get(firstEpId) : episodes[episodes.length - 1];
    diagnostics.push({
      id: 'diag-selling-point-starvation',
      kind: 'selling_point_starvation',
      severity: 'warning',
      icon: 'warning',
      badge: '核心卖点断粮',
      summary: sellingPointStarvation.summary,
      chapterIndex: targetEp?.index,
      jumpTarget: targetEp
        ? {
            section: 'episode',
            phaseId: targetEp.phase_ref,
            episodeId: targetEp.id,
            episodeIndex: targetEp.index,
          }
        : undefined,
    });
  }

  // 4. 节奏过于工整（柔和提示 + [刻意为之 · 标记破格]）
  if (antiFormulaicMonotony.length > 0) {
    const first = antiFormulaicMonotony[0]!;
    const unitIds = first.unitIds;
    const lastUnitId = unitIds[unitIds.length - 1];
    const lastUnit = lastUnitId ? unitById.get(lastUnitId) : undefined;
    const lastUnitEp = lastUnitId
      ? episodes.find((e) => resolveEpisodeUnitRef(e) === lastUnitId)
      : undefined;
    diagnostics.push({
      id: 'diag-anti-formulaic-monotony',
      kind: 'anti_formulaic_monotony',
      severity: 'soft',
      icon: 'review',
      badge: '节奏过于工整',
      summary: first.message,
      chapterIndex: lastUnitEp?.index,
      jumpTarget: lastUnit
        ? { section: 'storyUnit', phaseId: lastUnit.phase_ref, unitId: lastUnit.id }
        : undefined,
      monotonyUnitIds: unitIds,
      monotonyEpisodeIds: episodes
        .filter((e) => {
          const uRef = resolveEpisodeUnitRef(e);
          return uRef !== undefined && unitIds.includes(uRef);
        })
        .map((e) => e.id),
    });
  }

  // Collect active `刻意破格` overrides (phase / unit / episode)
  const activeOverrides: ReservoirBandModel['activeOverrides'] = [];
  const pushOverride = (
    targetKind: 'phase' | 'unit' | 'episode',
    target: {
      id: string;
      title: string;
      freeform_override?: boolean;
      intentional_variance_reason?: string;
    },
  ) => {
    if (!isFreeformOverrideActive(target)) return;
    const reason = readVarianceReason(target.intentional_variance_reason);
    activeOverrides.push({
      targetKind,
      id: target.id,
      label: target.title,
      reason,
      badgeText: reason
        ? `${INTENTIONAL_VARIANCE_BADGE_PREFIX}：${reason}`
        : INTENTIONAL_VARIANCE_BADGE_PREFIX,
    });
  };
  for (const phase of phases) pushOverride('phase', phase);
  for (const unit of storyUnits) pushOverride('unit', unit);
  for (const ep of episodes) pushOverride('episode', ep);
  return {
    granularity: emotionCurve?.unit ?? 'none',
    samples,
    thresholds,
    diagnostics,
    activeOverrides,
    antiDeflation,
    sellingPointStarvation,
    antiFormulaicMonotony,
  };
}

/**
 * Persist `freeform_override: true` + `intentional_variance_reason` onto the target
 * StoryUnit(s) in `outline` (or fallback Episode(s) in `episode_outlines`) so the
 * `anti_formulaic_monotony` warning clears immediately and the intentional-variance badge lights up.
 */
export function buildIntentionalVariancePersistence(input: {
  rawOutline: unknown;
  rawEpisodes: unknown;
  unitIds?: readonly string[];
  episodeIds?: readonly string[];
  reason: string;
}): { nextOutline?: OutlineV2; nextEpisodes?: EpisodeOutline[] } {
  const trimmedReason = input.reason.trim() || '刻意变奏留白';
  const parsedOutline = outlineV2Schema.safeParse(input.rawOutline);
  const targetUnitIds = (input.unitIds ?? []).filter(Boolean);
  if (parsedOutline.success && targetUnitIds.length > 0) {
    const nextOutline = applyOutlineV2Actions(
      parsedOutline.data,
      targetUnitIds.map((unitId) => ({
        op: 'update_story_unit' as const,
        unitId,
        patch: {
          freeform_override: true,
          intentional_variance_reason: trimmedReason,
        },
      })),
    );
    return { nextOutline };
  }
  const episodes = safeParseEpisodes(input.rawEpisodes);
  const targetEpisodeIds = (input.episodeIds ?? []).filter(Boolean);
  if (episodes.length > 0 && targetEpisodeIds.length > 0) {
    const nextEpisodes = applyEpisodeActions(
      episodes,
      targetEpisodeIds.map((episodeId) => ({
        op: 'update_episode' as const,
        episodeId,
        patch: {
          freeform_override: true,
          intentional_variance_reason: trimmedReason,
        },
      })),
    );
    return { nextEpisodes };
  }
  return {};
}
