import {
  applyEmotionCurveActions,
  AUTHORIAL_QUOTA_CAP_RATIOS,
  COLD_CRAFT_STREAK_WARNING_THRESHOLD,
  collectAllStoryUnits,
  emotionCurveSchema,
  episodeOutlineSchema,
  outlineV2Schema,
  pacingCurveSchema,
  resolveEpisodeUnitRef,
  type AuthorPulse,
  type DualClimaxInChapterMode,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type PacingCurve,
  type PlotSignificance,
  type WritingOrientation,
} from '@closure/shared-contracts';

const VALENCE_TIER_THRESHOLD = 0.15;
const SEMANTIC_ONLY_OPACITY = 0.8;
const AROUSAL_OPACITY_FLOOR = 0.4;
const AROUSAL_OPACITY_SPAN = 0.6;
const HEAT_OPACITY_MIN = 0.4;
const HEAT_OPACITY_MAX = 1;
const INTENSITY_MAX = 10;

export type EmotionReservoirPolarity = 'rebound' | 'compress' | 'neutral' | 'semantic';

export type EmotionTint = {
  tier: 'pos' | 'neg' | 'mid' | 'semantic';
  polarity: EmotionReservoirPolarity;
  strokeVar:
    | '--plot-reservoir-rebound-stroke'
    | '--plot-reservoir-compress-stroke'
    | '--plot-reservoir-override-stroke'
    | '--plot-reservoir-arousal-stroke';
  opacity: number;
  title: string;
  authorPulse?: Exclude<AuthorPulse, 'craft'>;
  pulseStrokeVar?:
    | '--plot-reservoir-rebound-stroke'
    | '--plot-reservoir-override-stroke'
    | '--plot-reservoir-arousal-stroke';
};

const AUTHOR_PULSE_STROKE_MAP: Readonly<
  Record<Exclude<AuthorPulse, 'craft'>, NonNullable<EmotionTint['pulseStrokeVar']>>
> = {
  skip: '--plot-reservoir-override-stroke',
  fond: '--plot-reservoir-rebound-stroke',
  obsessed: '--plot-reservoir-arousal-stroke',
};

const AUTHOR_PULSE_FALLBACK_LABELS: Readonly<Record<Exclude<AuthorPulse, 'craft'>, string>> = {
  skip: '略过过门',
  fond: '顺手偏爱',
  obsessed: '倾注执念',
};

const TIER_TO_RESERVOIR: Record<
  EmotionTint['tier'],
  { polarity: EmotionReservoirPolarity; strokeVar: EmotionTint['strokeVar'] }
> = {
  pos: { polarity: 'rebound', strokeVar: '--plot-reservoir-rebound-stroke' },
  neg: { polarity: 'compress', strokeVar: '--plot-reservoir-compress-stroke' },
  mid: { polarity: 'neutral', strokeVar: '--plot-reservoir-override-stroke' },
  semantic: { polarity: 'semantic', strokeVar: '--plot-reservoir-arousal-stroke' },
};

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function deriveAuthorPulseTint(
  pulse?: AuthorPulse,
):
  | { pulse: Exclude<AuthorPulse, 'craft'>; strokeVar: NonNullable<EmotionTint['pulseStrokeVar']> }
  | undefined {
  if (!pulse || pulse === 'craft') return undefined;
  return { pulse, strokeVar: AUTHOR_PULSE_STROKE_MAP[pulse] };
}

export function deriveEmotionTint(point: EmotionPoint): EmotionTint {
  const characters = point.characters ?? [];
  const parts: string[] = [];
  if (point.sceneMood) parts.push(point.sceneMood);
  for (const c of characters) {
    parts.push(c.emotionEnd ? `${c.emotion}→${c.emotionEnd}` : c.emotion);
  }
  const pulseTint = deriveAuthorPulseTint(point.authorPulse);
  if (parts.length === 0 && pulseTint) {
    parts.push(AUTHOR_PULSE_FALLBACK_LABELS[pulseTint.pulse]);
  }
  if (point.authorImpulseNote?.trim()) {
    parts.push(point.authorImpulseNote.trim());
  }
  const title = parts.join(' · ');
  const pulseFields = pulseTint
    ? { authorPulse: pulseTint.pulse, pulseStrokeVar: pulseTint.strokeVar }
    : {};

  let v: number | null = null;
  let a = 0;
  if (point.sceneVad) {
    v = point.sceneVad.v;
    a = point.sceneVad.a;
  } else {
    const vads = characters.flatMap((c) => (c.vad ? [c.vad] : []));
    if (vads.length > 0) {
      v = mean(vads.map((x) => x.v));
      a = mean(vads.map((x) => x.a));
    }
  }
  if (v === null) {
    return {
      tier: 'semantic',
      ...TIER_TO_RESERVOIR.semantic,
      opacity: SEMANTIC_ONLY_OPACITY,
      title,
      ...pulseFields,
    };
  }
  const tier: EmotionTint['tier'] =
    v > VALENCE_TIER_THRESHOLD ? 'pos' : v < -VALENCE_TIER_THRESHOLD ? 'neg' : 'mid';
  const arousal = Math.min(1, Math.max(-1, a));
  const opacity = AROUSAL_OPACITY_FLOOR + (AROUSAL_OPACITY_SPAN / 2) * (arousal + 1);
  return {
    tier,
    ...TIER_TO_RESERVOIR[tier],
    opacity,
    title,
    ...pulseFields,
  };
}

export function pacingHeatOpacity(intensity: number): number {
  const clamped = Math.min(INTENSITY_MAX, Math.max(0, intensity));
  return HEAT_OPACITY_MIN + (clamped / INTENSITY_MAX) * (HEAT_OPACITY_MAX - HEAT_OPACITY_MIN);
}

export function resolveEmotionCurve(raw: unknown): EmotionCurve | undefined {
  const parsed = emotionCurveSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function resolvePacingCurve(raw: unknown): PacingCurve | undefined {
  const parsed = pacingCurveSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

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
