import {
  extractAuthorPulseFromPoint,
  resolveEmotionCurveMixed,
  type AuthorPulse,
  type EmotionCurve,
  type EmotionPoint,
  type OutlinePhase,
  type PlotSignificance,
  type SceneNode,
} from '@closure/shared-contracts';

export interface EpisodeOrdinalLike {
  readonly id: string;
  readonly index: number;
  readonly phase_ref?: string;
}

export interface ResolvedTimelineEmotions {
  byNode: Map<string, EmotionPoint>;
  byChapter: Map<number, EmotionPoint>;
}

/**
 * Single-source mixed-granularity emotion curve resolver for L0 `desktop-agent`,
 * delegating directly to `@closure/shared-contracts` `resolveEmotionCurveMixed`
 * so `unit: 'scene'` and `unit: 'episode'` points coexist without blanking `byChapter`.
 */
export function resolveEmotionPointsForTimeline(
  curve: EmotionCurve | undefined,
  nodes: readonly SceneNode[] | undefined,
  episodes?: readonly EpisodeOrdinalLike[],
  phases?: readonly Pick<OutlinePhase, 'id'>[],
): ResolvedTimelineEmotions {
  const { byNode, byChapter } = resolveEmotionCurveMixed(curve, nodes, episodes, phases);
  return { byNode, byChapter };
}

/** Backward-compatible reader supporting canonical `authorPulse`, legacy snake_case, and aliases. */
export function readAuthorPulseFromEmotionPoint(
  point: EmotionPoint | undefined,
): AuthorPulse | undefined {
  if (!point) return undefined;
  const extracted = extractAuthorPulseFromPoint(point);
  return extracted.isExplicit ? extracted.authorPulse : undefined;
}

export function readPlotSignificanceFromEmotionPoint(
  point: EmotionPoint | undefined,
): PlotSignificance | undefined {
  if (!point) return undefined;
  return extractAuthorPulseFromPoint(point).plotSignificance;
}
