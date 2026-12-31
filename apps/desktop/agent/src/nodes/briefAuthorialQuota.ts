import {
  authorTasteProfileSchema,
  collectAllStoryUnits,
  resolveChapterAuthorialGovernance,
  resolveEpisodeUnitRef,
  type AuthorPulse,
  type AuthorTasteProfile,
  type ChapterWorkMode,
  type DramaticBudget,
  type EmotionCurve,
  type EmotionPointAuthorialExtension,
  type EpisodeOutline,
  type OutlinePhase,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { resolveEmotionPointsForTimeline } from '../tool/emotionTimelineResolver';

export interface StoryUnitLike {
  id?: string;
  phase_ref?: string;
  start_episode_index?: number;
  end_episode_index?: number;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function readAuthorTasteProfileFromBrief(
  creativeBrief: unknown,
): AuthorTasteProfile | undefined {
  const rec = asRecord(creativeBrief);
  const raw = rec?.author_taste_profile;
  if (!raw) return undefined;
  const parsed = authorTasteProfileSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export function matchEmotionPointForChapter(input: {
  emotionCurve?: EmotionCurve;
  episodeId?: string;
  chapterId?: string;
  chapterOrdinal?: number;
  phaseRef?: string;
  sceneIds?: readonly string[];
  episodes?: readonly EpisodeOutline[];
  phases?: readonly Pick<OutlinePhase, 'id'>[];
  sceneGraph?: SceneGraph;
}): (EmotionPointAuthorialExtension & { refId?: string }) | undefined {
  const curve = input.emotionCurve;
  if (!curve || curve.points.length === 0) return undefined;
  const byRef = new Map(curve.points.map((p) => [p.refId, p] as const));
  if (input.episodeId && byRef.has(input.episodeId)) return byRef.get(input.episodeId);
  if (input.chapterId && byRef.has(input.chapterId)) return byRef.get(input.chapterId);
  for (const sId of input.sceneIds ?? []) {
    if (byRef.has(sId)) return byRef.get(sId);
  }
  const pseudoEps =
    input.episodes && input.episodes.length > 0
      ? input.episodes
      : input.episodeId && typeof input.chapterOrdinal === 'number'
        ? [{ id: input.episodeId, index: input.chapterOrdinal, phase_ref: input.phaseRef }]
        : undefined;
  const pseudoPhases =
    input.phases && input.phases.length > 0
      ? input.phases
      : input.phaseRef
        ? [{ id: input.phaseRef }]
        : undefined;
  const resolved = resolveEmotionPointsForTimeline(
    curve,
    input.sceneGraph?.nodes,
    pseudoEps,
    pseudoPhases,
  );
  if (typeof input.chapterOrdinal === 'number' && resolved.byChapter.has(input.chapterOrdinal)) {
    return resolved.byChapter.get(input.chapterOrdinal);
  }
  for (const sId of input.sceneIds ?? []) {
    if (resolved.byNode.has(sId)) return resolved.byNode.get(sId);
  }
  return undefined;
}

const readUnitRef = (ep: EpisodeOutline | undefined): string | undefined => {
  if (!ep) return undefined;
  const ref = resolveEpisodeUnitRef(ep as EpisodeOutline & { story_unit_id?: unknown });
  return typeof ref === 'string' && ref.trim().length > 0 ? ref.trim() : undefined;
};
const unitContainsEpisode = (u: StoryUnitLike, ep: EpisodeOutline): boolean =>
  (u.id !== undefined && readUnitRef(ep) === u.id.trim()) ||
  (typeof u.start_episode_index === 'number' &&
    typeof u.end_episode_index === 'number' &&
    ep.index >= u.start_episode_index &&
    ep.index <= u.end_episode_index);

export function deriveAuthorialQuotaHistory(input: {
  run: RunSnapshot;
  episode?: {
    id?: string;
    index?: number;
    phase_ref?: string;
    dramaticBudget?: DramaticBudget;
    freeform_override?: boolean;
  };
  chapterOrdinal?: number;
  emotionCurve?: EmotionCurve;
  authorTasteProfile?: AuthorTasteProfile;
  structureStrictness?: 'commercial_tight' | 'balanced_organic' | 'literary_freeform';
  openingMode?: 'newbie_contract' | 'commercial_general' | 'literary_freeform';
  episodeOutlines?: readonly EpisodeOutline[];
  storyUnits?: readonly StoryUnitLike[];
  outlinePhases?: unknown;
  sceneGraph?: SceneGraph;
}): {
  volumeChapterOrder?: number;
  unitTotalChapters?: number;
  unitUsedIndulgentChapters?: number;
  recentWorkModes?: ChapterWorkMode[];
  recentAuthorPulses?: AuthorPulse[];
} {
  const basisProj = asRecord(asRecord(input.run.artifacts['native_chapter_source_basis'])?.project);
  const rawEpisodes =
    input.episodeOutlines ??
    (Array.isArray(input.run.artifacts['episode_outlines'])
      ? (input.run.artifacts['episode_outlines'] as EpisodeOutline[])
      : Array.isArray(basisProj?.episode_outlines)
        ? (basisProj.episode_outlines as EpisodeOutline[])
        : []);
  const sortedEps = [...rawEpisodes]
    .filter((e) => e && typeof e.id === 'string' && Number.isInteger(e.index))
    .sort((a, b) => a.index - b.index);
  const currentOrd =
    typeof input.chapterOrdinal === 'number'
      ? input.chapterOrdinal
      : typeof input.episode?.index === 'number'
        ? input.episode.index
        : undefined;
  const currentEp =
    (input.episode?.id ? sortedEps.find((e) => e.id === input.episode!.id) : undefined) ??
    (currentOrd !== undefined ? sortedEps.find((e) => e.index === currentOrd) : undefined);
  const effPhaseRef = currentEp?.phase_ref ?? input.episode?.phase_ref;
  const rawPhases = Array.isArray(input.outlinePhases)
    ? input.outlinePhases
    : Array.isArray(input.run.artifacts['outline_phases'])
      ? input.run.artifacts['outline_phases']
      : Array.isArray(basisProj?.outlinePhases)
        ? basisProj.outlinePhases
        : [];
  const phases = (rawPhases as unknown[]).filter((p): p is Pick<OutlinePhase, 'id'> =>
    Boolean(p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string'),
  );
  const rawUnits: readonly StoryUnitLike[] =
    input.storyUnits ??
    (collectAllStoryUnits({
      phases: rawPhases as ReadonlyArray<{
        id?: string;
        story_units?: ReadonlyArray<Record<string, unknown>>;
      }>,
      story_units: Array.isArray(input.run.artifacts['story_units'])
        ? (input.run.artifacts['story_units'] as ReadonlyArray<Record<string, unknown>>)
        : [],
    }) as readonly StoryUnitLike[]);
  const volumeChapterOrder =
    effPhaseRef && currentEp
      ? (() => {
          const pos = sortedEps
            .filter((e) => e.phase_ref === effPhaseRef)
            .findIndex((e) => e.id === currentEp.id);
          return pos >= 0 ? pos + 1 : undefined;
        })()
      : undefined;
  let unitEps: EpisodeOutline[] = [];
  if (currentEp) {
    const epUnitRef = readUnitRef(currentEp);
    const matchedUnit = rawUnits.find((u) => unitContainsEpisode(u, currentEp));
    unitEps = matchedUnit
      ? sortedEps.filter((e) => unitContainsEpisode(matchedUnit, e))
      : epUnitRef
        ? sortedEps.filter((e) => readUnitRef(e) === epUnitRef)
        : [];
  }
  const unitTotalChapters = unitEps.length > 0 ? unitEps.length : undefined;
  const explicitModes =
    Array.isArray(input.run.artifacts['recent_chapter_work_modes']) &&
    (input.run.artifacts['recent_chapter_work_modes'] as unknown[]).length > 0
      ? (input.run.artifacts['recent_chapter_work_modes'] as ChapterWorkMode[])
      : undefined;
  const explicitPulses =
    Array.isArray(input.run.artifacts['recent_author_pulses']) &&
    (input.run.artifacts['recent_author_pulses'] as unknown[]).length > 0
      ? (input.run.artifacts['recent_author_pulses'] as AuthorPulse[])
      : undefined;
  const sceneNodes =
    input.sceneGraph?.nodes ??
    (asRecord(input.run.artifacts['scene_graph'])?.nodes as SceneGraph['nodes'] | undefined) ??
    [];
  const derivedModes: ChapterWorkMode[] = [];
  const derivedPulses: AuthorPulse[] = [];
  const priorEps =
    currentOrd !== undefined
      ? sortedEps.filter((e) => e.index < currentOrd).slice(-Math.max(12, unitTotalChapters ?? 0))
      : [];
  const unitEpIdSet = new Set(unitEps.map((e) => e.id));
  let unitUsedIndulgentChapters = 0;
  for (const prev of priorEps) {
    const prevPoint = matchEmotionPointForChapter({
      emotionCurve: input.emotionCurve,
      episodeId: prev.id,
      chapterOrdinal: prev.index,
      phaseRef: prev.phase_ref,
      sceneIds: sceneNodes.filter((n) => n.episodeId === prev.id).map((n) => n.id),
      episodes: sortedEps,
      phases,
      sceneGraph: input.sceneGraph,
    });
    const prevVolOrder = prev.phase_ref
      ? sortedEps.filter((e) => e.phase_ref === prev.phase_ref).findIndex((e) => e.id === prev.id) +
        1
      : undefined;
    const prevGov = resolveChapterAuthorialGovernance({
      dramaticBudget: (prev as { dramaticBudget?: DramaticBudget }).dramaticBudget,
      emotionPoint: prevPoint,
      authorTasteProfile: input.authorTasteProfile,
      structureStrictness: input.structureStrictness,
      openingMode: input.openingMode,
      globalChapterOrder: prev.index + 1,
      volumeChapterOrder: prevVolOrder && prevVolOrder > 0 ? prevVolOrder : undefined,
      recentWorkModes: derivedModes,
      recentAuthorPulses: derivedPulses,
      freeformOverride: (prev as { freeform_override?: boolean }).freeform_override === true,
    });
    derivedModes.push(prevGov.workMode);
    derivedPulses.push(prevGov.authorPulse);
    if (unitEpIdSet.has(prev.id) && prevGov.workMode === 'indulgent_essay')
      unitUsedIndulgentChapters += 1;
  }
  return {
    ...(volumeChapterOrder !== undefined ? { volumeChapterOrder } : {}),
    ...(unitTotalChapters !== undefined ? { unitTotalChapters, unitUsedIndulgentChapters } : {}),
    ...(explicitModes
      ? { recentWorkModes: explicitModes }
      : derivedModes.length > 0
        ? { recentWorkModes: derivedModes }
        : {}),
    ...(explicitPulses
      ? { recentAuthorPulses: explicitPulses }
      : derivedPulses.length > 0
        ? { recentAuthorPulses: derivedPulses }
        : {}),
  };
}

/** Preserves a poetic/formal one-line title under pure-prose Phase 2 even when `# ` is omitted. */
export function preserveFormalTitleInPureProseResult(
  rawContent: string,
  result: { artifact?: unknown },
  run: RunSnapshot,
): void {
  const art = asRecord(result.artifact);
  if (!art || art.error) return;
  const profile = readAuthorTasteProfileFromBrief(run.artifacts['creative_brief']);
  const hasFormalQuirk = profile?.obsessions.some(
    (o) =>
      o.confidence === 'author_confirmed' &&
      (o.kind === 'formal_stylistic_quirk' || /诗|标题|章名/.test(`${o.title} ${o.motive}`)),
  );
  if (!hasFormalQuirk) return;
  const cleaned = rawContent
    .replace(/<(think|thinking|thought|cot)[\s\S]*?<\/\1>/gi, '')
    .replace(/\s*<DRAFT_READY>\s*$/i, '')
    .replace(/\r\n/g, '\n')
    .trim();
  const splitIdx = cleaned.indexOf('\n\n');
  if (splitIdx <= 0) return;
  const firstLine = cleaned.slice(0, splitIdx).trim();
  if (firstLine.includes('\n') || firstLine.length < 2 || firstLine.length > 48) return;
  const candidate = firstLine.replace(/^#\s+/, '').trim();
  if (!candidate) return;
  const body = cleaned.slice(splitIdx + 2).trim();
  if (!body) return;
  const curText = typeof art.text === 'string' ? art.text : '';
  const curTitle = typeof art.title === 'string' ? art.title.trim() : '';
  if (curTitle === candidate) return;
  const isBracketedOrHeading =
    firstLine.startsWith('# ') ||
    /^[《「『].+[》」』]$/.test(candidate) ||
    !/[。！？；]$/.test(candidate);
  if (isBracketedOrHeading && curText.startsWith(candidate)) {
    art.title = candidate;
    art.text = curText.slice(candidate.length).trim();
  }
}
