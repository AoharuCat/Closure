import {
  applyEmotionCurveActions,
  AUTHORIAL_QUOTA_CAP_RATIOS,
  COLD_CRAFT_STREAK_WARNING_THRESHOLD,
  collectAllStoryUnits,
  emotionCurveSchema,
  episodeOutlineSchema,
  outlineV2Schema,
  resolveEpisodeUnitRef,
  type AuthorPulse,
  type DualClimaxInChapterMode,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type PlotSignificance,
  type WritingOrientation,
} from '@closure/shared-contracts';

export function mapDramaticBudgetToPlotSignificance(budget: string | undefined): PlotSignificance {
  if (budget === 'functional_summary') return 'transition';
  if (budget === 'heavy_dramatize') return 'turning_point';
  return 'backbone';
}

export function resolveEffectivePlotSignificance(
  point: EmotionPoint | undefined,
  dramaticBudget: string | undefined,
): PlotSignificance {
  return point?.plotSignificance ?? mapDramaticBudgetToPlotSignificance(dramaticBudget);
}

export function isDualClimaxNode(
  plotSignificance: PlotSignificance,
  authorPulse: AuthorPulse,
): boolean {
  return (
    plotSignificance === 'turning_point' && (authorPulse === 'obsessed' || authorPulse === 'fond')
  );
}

export function findEmotionPointForEpisode(
  rawCurve: unknown,
  episode: Pick<EpisodeOutline, 'id' | 'index'>,
): EmotionPoint | undefined {
  const parsed = emotionCurveSchema.safeParse(rawCurve);
  if (!parsed.success) return undefined;
  const candidates = new Set([
    episode.id,
    `ch-${episode.index + 1}`,
    `chapter-${episode.index + 1}`,
    `ep-${episode.index + 1}`,
  ]);
  return parsed.data.points.find((pt) => candidates.has(pt.refId));
}

export function findEmotionPointForScene(
  rawCurve: unknown,
  sceneId: string,
): EmotionPoint | undefined {
  const parsed = emotionCurveSchema.safeParse(rawCurve);
  if (!parsed.success) return undefined;
  return parsed.data.points.find((pt) => pt.refId === sceneId);
}

export interface AuthorialPointPatch {
  authorPulse?: AuthorPulse;
  authorImpulseNote?: string;
  dualClimaxInChapterMode?: DualClimaxInChapterMode;
  expandWordBudget?: boolean;
  clearDualClimax?: boolean;
}

export function upsertEmotionPointAuthorialPatch(
  rawCurve: unknown,
  input: {
    unit: EmotionCurve['unit'];
    refId: string;
    existingPoint?: EmotionPoint;
    patch: AuthorialPointPatch;
  },
): EmotionCurve {
  const parsed = emotionCurveSchema.safeParse(rawCurve);
  const baseCurve: EmotionCurve = parsed.success
    ? parsed.data
    : {
        unit: input.unit,
        points: [],
        emotional_promises: [],
        catharsis_points: [],
      };
  const targetRefId = input.existingPoint?.refId ?? input.refId;
  const current: EmotionPoint = input.existingPoint ?? {
    refId: targetRefId,
    characters: [],
  };
  const next: EmotionPoint = { ...current };

  if (input.patch.authorPulse !== undefined) {
    next.authorPulse = input.patch.authorPulse;
  }
  if (input.patch.authorImpulseNote !== undefined) {
    const trimmed = input.patch.authorImpulseNote.trim().slice(0, 400);
    if (trimmed) next.authorImpulseNote = trimmed;
    else delete next.authorImpulseNote;
  }
  if (input.patch.clearDualClimax) {
    delete next.dualClimaxInChapterMode;
    delete next.expandWordBudget;
  } else {
    if (input.patch.dualClimaxInChapterMode !== undefined) {
      next.dualClimaxInChapterMode = input.patch.dualClimaxInChapterMode;
    }
    if (input.patch.expandWordBudget !== undefined) {
      if (input.patch.expandWordBudget) next.expandWordBudget = true;
      else delete next.expandWordBudget;
    }
  }

  return applyEmotionCurveActions(baseCurve, [{ op: 'update_point', point: next }]);
}

export interface AuthorialQuotaImbalanceTip {
  unitId: string;
  unitTitle: string;
  used: number;
  cap: number;
}

export interface AuthorialFlowTips {
  coldCraftStreak: number | null;
  quotaImbalanceUnits: AuthorialQuotaImbalanceTip[];
}

export function readWritingOrientationFromBrief(rawBrief: unknown): WritingOrientation {
  if (!rawBrief || typeof rawBrief !== 'object') return 'living_human_default';
  const taste = (rawBrief as { author_taste_profile?: { writingOrientation?: unknown } })
    .author_taste_profile;
  const val = taste?.writingOrientation;
  if (val === 'commercial' || val === 'living_human_default' || val === 'expressive') {
    return val;
  }
  return 'living_human_default';
}

export function computeAuthorialFlowTips(input: {
  chapterCount: number;
  emotionByChapter: ReadonlyMap<number, EmotionPoint>;
  writingOrientation: WritingOrientation;
  rawOutline: unknown;
  rawEpisodes: unknown;
}): AuthorialFlowTips {
  // Cold craft streak: only check when explicit emotion points exist on >= 6 consecutive chapters
  // under `living_human_default` and every chapter in that run is pure `craft`.
  let coldCraftStreak: number | null = null;
  if (
    input.writingOrientation === 'living_human_default' &&
    input.emotionByChapter.size >= COLD_CRAFT_STREAK_WARNING_THRESHOLD
  ) {
    let run = 0;
    let maxRun = 0;
    for (let c = 0; c < input.chapterCount; c++) {
      const pt = input.emotionByChapter.get(c);
      if (pt && (pt.authorPulse ?? 'craft') === 'craft') {
        run += 1;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
    if (maxRun >= COLD_CRAFT_STREAK_WARNING_THRESHOLD) {
      coldCraftStreak = maxRun;
    }
  }

  // Unit prose/indulgent quota imbalance
  const quotaImbalanceUnits: AuthorialQuotaImbalanceTip[] = [];
  const parsedOutline = outlineV2Schema.safeParse(input.rawOutline);
  const episodes: EpisodeOutline[] = [];
  if (Array.isArray(input.rawEpisodes)) {
    for (const item of input.rawEpisodes) {
      const p = episodeOutlineSchema.safeParse(item);
      if (p.success) episodes.push(p.data);
    }
  }
  if (parsedOutline.success && episodes.length > 0) {
    const units = collectAllStoryUnits(parsedOutline.data);
    const capRatio = AUTHORIAL_QUOTA_CAP_RATIOS[input.writingOrientation];
    for (const unit of units) {
      const unitEps = episodes.filter((ep) => resolveEpisodeUnitRef(ep) === unit.id);
      if (unitEps.length === 0) continue;
      let used = 0;
      for (const ep of unitEps) {
        const pt = input.emotionByChapter.get(ep.index);
        if (!pt) continue;
        const pulse = pt.authorPulse ?? 'craft';
        const sig = resolveEffectivePlotSignificance(pt, ep.dramaticBudget);
        if (pulse === 'obsessed' || (sig === 'transition' && pulse === 'fond')) {
          used += 1;
        }
      }
      const cap = Math.max(1, Math.floor(unitEps.length * capRatio));
      if (used > cap) {
        quotaImbalanceUnits.push({
          unitId: unit.id,
          unitTitle: unit.title || unit.id,
          used,
          cap,
        });
      }
    }
  }

  return { coldCraftStreak, quotaImbalanceUnits };
}
