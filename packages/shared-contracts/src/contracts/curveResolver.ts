import type {
  AuthorPulse,
  DualClimaxInChapterMode,
  PlotSignificance,
} from './author-taste-constants';
import type {
  EmotionCurve,
  EmotionPoint,
  PacingCurve,
  VadTriple,
} from './creativeFields/curvesAndInfoRelease';
import {
  resolveSceneChapterIndices,
  UNSCHEDULED_CHAPTER_SENTINEL,
  type EpisodeAccessorInput,
  type SceneNodeAccessorInput,
} from './narrativeAccessors';

export type PacingPoint = PacingCurve['points'][number];
export interface CurveEpisodeInput extends EpisodeAccessorInput {
  readonly phase_ref?: string;
}
export interface CurvePhaseInput {
  readonly id: string;
}
export type CurveSceneGraphInput =
  | { readonly nodes?: readonly SceneNodeAccessorInput[] | null }
  | readonly SceneNodeAccessorInput[]
  | null
  | undefined;

export interface ExtractedAuthorPulse {
  readonly authorPulse: AuthorPulse;
  readonly isExplicit: boolean;
  readonly authorImpulseNote?: string;
  readonly plotSignificance?: PlotSignificance;
  readonly dualClimaxInChapterMode?: DualClimaxInChapterMode;
  readonly expandWordBudget?: boolean;
}

export interface MixedCurveResolution<TPoint> {
  readonly byChapter: Map<number, TPoint>;
  readonly byNode: Map<string, TPoint>;
  readonly chapterPoints: Map<number, TPoint[]>;
}

const PULSE_PRIORITY: Readonly<Record<AuthorPulse, number>> = {
  skip: 0,
  craft: 1,
  fond: 2,
  obsessed: 3,
};
const SIGNIFICANCE_PRIORITY: Readonly<Record<PlotSignificance, number>> = {
  transition: 0,
  backbone: 1,
  turning_point: 2,
};
const PULSE_ALIAS_GROUPS: ReadonlyArray<readonly [AuthorPulse, readonly string[]]> = [
  ['skip', ['skip', '过门', '略过', '略过过门', '省墨']],
  ['craft', ['craft', '主干', '常规']],
  ['fond', ['fond', '偏爱', '顺手偏爱']],
  ['obsessed', ['obsessed', '执念', '倾注执念']],
];
const AUTHOR_PULSE_ALIASES: Readonly<Record<string, AuthorPulse>> = Object.fromEntries(
  PULSE_ALIAS_GROUPS.flatMap(([key, aliases]) => aliases.map((alias) => [alias, key] as const)),
);

const isValidChapterIndex = (idx: number): boolean =>
  Number.isInteger(idx) && idx >= 0 && idx < UNSCHEDULED_CHAPTER_SENTINEL;

function parseOrdinal(rawDigits: string, allowZeroBased: boolean): number | null {
  const num = Number.parseInt(rawDigits, 10);
  if (!Number.isFinite(num) || num < 0 || num >= UNSCHEDULED_CHAPTER_SENTINEL) return null;
  if (!allowZeroBased) {
    if (num === 0) return null;
    const idx = num - 1;
    return isValidChapterIndex(idx) ? idx : null;
  }
  return isValidChapterIndex(num) ? num : null;
}

/**
 * Single-source chapter refId parser unifying previously divergent regexes across UI, Agent,
 * and Shell. Supports unbounded chapter indices (no 512 cap) while ignoring `>= 999_999`.
 */
export function parseCurveChapterRefId(
  refId: string,
  episodeById?: ReadonlyMap<string, CurveEpisodeInput>,
  numericIsZeroBased = false,
): number | null {
  const trimmed = refId.trim();
  if (!trimmed) return null;
  const exactEp = episodeById?.get(trimmed);
  if (exactEp && isValidChapterIndex(exactEp.index)) return exactEp.index;

  const oneBasedMatch =
    /^(?:ch|chapter|ep|episode)[-_:\s]*0*(\d+)$/i.exec(trimmed) ??
    /^第\s*0*(\d+)\s*[章集回]$/.exec(trimmed);
  if (oneBasedMatch) return parseOrdinal(oneBasedMatch[1]!, false);

  const shortEpMatch = /^e(\d+)$/i.exec(trimmed);
  if (shortEpMatch) return parseOrdinal(shortEpMatch[1]!, numericIsZeroBased);
  if (/^\d+$/.test(trimmed)) return parseOrdinal(trimmed, numericIsZeroBased);
  return null;
}

function resolvePhaseIdForActRef(refId: string, phases: readonly CurvePhaseInput[]): string | null {
  const trimmed = refId.trim();
  if (!trimmed || phases.length === 0) return null;
  const direct = phases.find((p) => p.id === trimmed);
  if (direct) return direct.id;
  const m =
    /^(?:act|phase|vol|volume)[-_:\s]*0*(\d+)$/i.exec(trimmed) ??
    /^第\s*0*(\d+)\s*[卷幕]$/.exec(trimmed);
  if (!m) return null;
  const idx = Number.parseInt(m[1]!, 10) - 1;
  return idx >= 0 && idx < phases.length ? phases[idx]!.id : null;
}

function normalizeNodes(sceneGraph: CurveSceneGraphInput): readonly SceneNodeAccessorInput[] {
  if (!sceneGraph) return [];
  if (Array.isArray(sceneGraph)) return sceneGraph;
  const maybeNodes = (sceneGraph as { nodes?: unknown }).nodes;
  return Array.isArray(maybeNodes) ? (maybeNodes as readonly SceneNodeAccessorInput[]) : [];
}

/**
 * Single-source extractor for authorial pulse & governance metadata on an `EmotionPoint`
 * (or legacy untyped record), preserving `authorPulse`, `authorImpulseNote`,
 * `plotSignificance`, `dualClimaxInChapterMode`, and `expandWordBudget`.
 */
export function extractAuthorPulseFromPoint(
  point: EmotionPoint | Record<string, unknown> | null | undefined,
): ExtractedAuthorPulse {
  if (!point || typeof point !== 'object') return { authorPulse: 'craft', isExplicit: false };
  const rec = point as Record<string, unknown>;
  const rawPulse = rec.authorPulse ?? rec.author_pulse;
  const explicitPulse =
    typeof rawPulse === 'string'
      ? (AUTHOR_PULSE_ALIASES[rawPulse.trim()] ??
        AUTHOR_PULSE_ALIASES[rawPulse.trim().toLowerCase()])
      : undefined;
  const rawNote = rec.authorImpulseNote ?? rec.author_impulse_note;
  const trimmedNote = typeof rawNote === 'string' ? rawNote.trim().slice(0, 400) : '';
  const rawSig = rec.plotSignificance ?? rec.plot_significance;
  const plotSignificance: PlotSignificance | undefined =
    rawSig === 'transition' || rawSig === 'backbone' || rawSig === 'turning_point'
      ? rawSig
      : undefined;
  const rawMode = rec.dualClimaxInChapterMode ?? rec.dual_climax_in_chapter_mode;
  const dualClimaxInChapterMode: DualClimaxInChapterMode | undefined =
    rawMode === 'split_beats' || rawMode === 'intertwined' ? rawMode : undefined;
  const rawExpand = rec.expandWordBudget ?? rec.expand_word_budget;

  return {
    authorPulse: explicitPulse ?? 'craft',
    isExplicit: explicitPulse !== undefined,
    ...(trimmedNote ? { authorImpulseNote: trimmedNote } : {}),
    ...(plotSignificance ? { plotSignificance } : {}),
    ...(dualClimaxInChapterMode ? { dualClimaxInChapterMode } : {}),
    ...(typeof rawExpand === 'boolean' ? { expandWordBudget: rawExpand } : {}),
  };
}

function mergeChapterEmotionPoints(points: readonly EmotionPoint[]): EmotionPoint {
  if (points.length === 1) return points[0]!;
  const moods = Array.from(
    new Set(points.map((p) => p.sceneMood?.trim()).filter(Boolean) as string[]),
  );
  const vads = points.map((p) => p.sceneVad).filter((v): v is VadTriple => Boolean(v));
  const round3 = (n: number) => Math.round(n * 1000) / 1000;
  const mergedVad: VadTriple | undefined = vads.length
    ? {
        v: round3(vads.reduce((a, x) => a + x.v, 0) / vads.length),
        a: round3(vads.reduce((a, x) => a + x.a, 0) / vads.length),
        d: round3(vads.reduce((a, x) => a + x.d, 0) / vads.length),
      }
    : undefined;
  const characters = points.flatMap((p) => (Array.isArray(p.characters) ? p.characters : []));
  const notes = Array.from(new Set(points.map((p) => p.note?.trim()).filter(Boolean) as string[]));

  let bestPulse: AuthorPulse | undefined;
  let bestSig: PlotSignificance | undefined;
  let impulseNote: string | undefined;
  let dualMode: DualClimaxInChapterMode | undefined;
  let expandWordBudget = false;

  for (const pt of points) {
    const ext = extractAuthorPulseFromPoint(pt);
    if (
      ext.isExplicit &&
      (!bestPulse || PULSE_PRIORITY[ext.authorPulse] > PULSE_PRIORITY[bestPulse])
    ) {
      bestPulse = ext.authorPulse;
    }
    if (
      ext.plotSignificance &&
      (!bestSig || SIGNIFICANCE_PRIORITY[ext.plotSignificance] > SIGNIFICANCE_PRIORITY[bestSig])
    ) {
      bestSig = ext.plotSignificance;
    }
    impulseNote ??= ext.authorImpulseNote;
    dualMode ??= ext.dualClimaxInChapterMode;
    if (ext.expandWordBudget) expandWordBudget = true;
  }

  return {
    refId: points[0]!.refId,
    ...(moods.length > 0 ? { sceneMood: moods.join(' / ') } : {}),
    ...(mergedVad ? { sceneVad: mergedVad } : {}),
    characters,
    ...(notes.length > 0 ? { note: notes.join('；') } : {}),
    ...(bestSig ? { plotSignificance: bestSig } : {}),
    ...(bestPulse ? { authorPulse: bestPulse } : {}),
    ...(impulseNote ? { authorImpulseNote: impulseNote } : {}),
    ...(dualMode ? { dualClimaxInChapterMode: dualMode } : {}),
    ...(expandWordBudget ? { expandWordBudget: true } : {}),
  };
}

function mergeChapterPacingPoints(points: readonly PacingPoint[]): PacingPoint {
  if (points.length === 1) return points[0]!;
  const meanOf = (vals: number[]): number | undefined =>
    vals.length > 0
      ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100
      : undefined;
  const numField = (pick: (p: PacingPoint) => number | undefined) =>
    meanOf(points.map(pick).filter((v): v is number => typeof v === 'number'));
  const informationDensity = numField((p) => p.informationDensity);
  const actionLevel = numField((p) => p.actionLevel);
  const recoveryLevel = numField((p) => p.recoveryLevel);
  const notes = Array.from(new Set(points.map((p) => p.note?.trim()).filter(Boolean) as string[]));

  return {
    refId: points[0]!.refId,
    intensity: meanOf(points.map((p) => p.intensity)) ?? points[0]!.intensity,
    ...(informationDensity !== undefined ? { informationDensity } : {}),
    ...(actionLevel !== undefined ? { actionLevel } : {}),
    ...(recoveryLevel !== undefined ? { recoveryLevel } : {}),
    ...(notes.length > 0 ? { note: notes.join('；') } : {}),
  };
}

function resolveCurveMixedGeneric<TPoint extends { readonly refId: string }>(
  points: readonly TPoint[],
  sceneGraph: CurveSceneGraphInput,
  episodes: readonly CurveEpisodeInput[] | undefined,
  phases: readonly CurvePhaseInput[] | undefined,
  mergePoints: (items: readonly TPoint[]) => TPoint,
): MixedCurveResolution<TPoint> {
  const byChapter = new Map<number, TPoint>();
  const byNode = new Map<string, TPoint>();
  const chapterPoints = new Map<number, TPoint[]>();
  if (points.length === 0) return { byChapter, byNode, chapterPoints };

  const safeEpisodes = Array.isArray(episodes) ? episodes : [];
  const episodeById = new Map<string, CurveEpisodeInput>();
  for (const ep of safeEpisodes) if (ep?.id?.trim()) episodeById.set(ep.id.trim(), ep);

  const safeNodes = normalizeNodes(sceneGraph);
  const nodeById = new Map<string, SceneNodeAccessorInput>();
  for (const node of safeNodes) if (node?.id?.trim()) nodeById.set(node.id.trim(), node);

  const safePhases = Array.isArray(phases) ? phases : [];
  const numericIsZeroBased = points.some((p) => /^(?:e)?0$/i.test(p.refId.trim()));
  const directCh = new Map<number, TPoint[]>();
  const sceneCh = new Map<number, TPoint[]>();
  const actCh = new Map<number, TPoint[]>();
  const add = (map: Map<number, TPoint[]>, key: number, pt: TPoint) => {
    const bucket = map.get(key);
    if (bucket) bucket.push(pt);
    else map.set(key, [pt]);
  };

  for (const point of points) {
    const refId = point.refId.trim();
    if (!refId) continue;
    // Scene ref resolution runs under ANY curve.unit so `unit: 'scene'` never blanks `byChapter`.
    const matchedNode = nodeById.get(refId);
    if (matchedNode) {
      byNode.set(refId, point);
      for (const chIdx of resolveSceneChapterIndices(matchedNode, safeEpisodes))
        add(sceneCh, chIdx, point);
      continue;
    }
    const chIdx = parseCurveChapterRefId(refId, episodeById, numericIsZeroBased);
    if (chIdx !== null) {
      add(directCh, chIdx, point);
      continue;
    }
    const phaseId = resolvePhaseIdForActRef(refId, safePhases);
    if (phaseId) {
      for (const ep of safeEpisodes) {
        if (ep.phase_ref === phaseId && isValidChapterIndex(ep.index)) add(actCh, ep.index, point);
      }
    }
  }

  for (const chIdx of new Set<number>([...directCh.keys(), ...sceneCh.keys(), ...actCh.keys()])) {
    const chosen = directCh.get(chIdx) ?? sceneCh.get(chIdx) ?? actCh.get(chIdx)!;
    chapterPoints.set(chIdx, [
      ...(directCh.get(chIdx) ?? []),
      ...(sceneCh.get(chIdx) ?? []),
      ...(actCh.get(chIdx) ?? []),
    ]);
    byChapter.set(chIdx, mergePoints(chosen));
  }

  // Only chapter/act-level points project onto unannotated scene nodes; never copy across sibling scenes.
  const chapterLevelByIdx = new Map<number, TPoint>();
  for (const chIdx of new Set<number>([...directCh.keys(), ...actCh.keys()])) {
    chapterLevelByIdx.set(chIdx, mergePoints(directCh.get(chIdx) ?? actCh.get(chIdx)!));
  }

  for (const node of safeNodes) {
    const nodeId = node?.id?.trim();
    if (!nodeId || byNode.has(nodeId)) continue;
    for (const chIdx of resolveSceneChapterIndices(node, safeEpisodes)) {
      const chPoint = chapterLevelByIdx.get(chIdx);
      if (chPoint) {
        byNode.set(nodeId, chPoint);
        break;
      }
    }
  }

  return { byChapter, byNode, chapterPoints };
}

export function resolveEmotionCurveMixed(
  curve: EmotionCurve | null | undefined,
  sceneGraph?: CurveSceneGraphInput,
  episodes?: readonly CurveEpisodeInput[],
  phases?: readonly CurvePhaseInput[],
): MixedCurveResolution<EmotionPoint> {
  return resolveCurveMixedGeneric(
    curve?.points ?? [],
    sceneGraph,
    episodes,
    phases,
    mergeChapterEmotionPoints,
  );
}

export const resolveEmotionPointsByChapter = (
  curve: EmotionCurve | null | undefined,
  sceneGraph?: CurveSceneGraphInput,
  episodes?: readonly CurveEpisodeInput[],
  phases?: readonly CurvePhaseInput[],
): Map<number, EmotionPoint> =>
  resolveEmotionCurveMixed(curve, sceneGraph, episodes, phases).byChapter;

export function resolvePacingCurveMixed(
  curve: PacingCurve | null | undefined,
  sceneGraph?: CurveSceneGraphInput,
  episodes?: readonly CurveEpisodeInput[],
  phases?: readonly CurvePhaseInput[],
): MixedCurveResolution<PacingPoint> {
  return resolveCurveMixedGeneric(
    curve?.points ?? [],
    sceneGraph,
    episodes,
    phases,
    mergeChapterPacingPoints,
  );
}

export const resolvePacingPointsByChapter = (
  curve: PacingCurve | null | undefined,
  sceneGraph?: CurveSceneGraphInput,
  episodes?: readonly CurveEpisodeInput[],
  phases?: readonly CurvePhaseInput[],
): Map<number, PacingPoint> =>
  resolvePacingCurveMixed(curve, sceneGraph, episodes, phases).byChapter;
