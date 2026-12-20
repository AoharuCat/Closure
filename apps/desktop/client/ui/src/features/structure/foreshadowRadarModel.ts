import type { FluentIconName } from '../../shared/components/fluent/icons';
import {
  episodeOutlineSchema,
  promiseEntrySchema,
  promiseRegistrySchema,
  type EpisodeOutline,
  type PromiseArrangement,
  type PromiseBeat,
  type PromiseBeatKind,
  type PromiseEntry,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { PENDING_CHAPTER_SENTINEL, resolveSceneChapterRange } from './workbenchLayout';

export type RadarMarkerKind = 'plant' | 'feed' | 'payoff';

export type RadarChapterMarker = {
  chapterIndex: number;
  kind: RadarMarkerKind;
  rawKind: PromiseBeatKind;
  icon: FluentIconName;
  note?: string;
  source: 'occurrence' | 'arrangement' | 'legacy_beat';
  episodeId?: string;
  sceneRef?: string;
};

export type ForeshadowRadarRow = {
  promiseId: string;
  title: string;
  summary: string;
  status: PromiseEntry['status'];
  paused: boolean;
  importance: number;
  category?: string;
  cadenceChapters?: number;
  deadlineEpisodeId?: string;
  markers: RadarChapterMarker[];
  firstChapter?: number;
  lastChapter?: number;
  /** Number of chapters elapsed since the latest marker relative to the project horizon. */
  chaptersSinceLastTouch?: number;
  /** Strictly positive when `chaptersSinceLastTouch > cadenceChapters` for an open, un-paid-off promise. */
  overdueBy: number;
  /** Suggested chapter index (0-based) for 1-click `[在对应章补喂草拍]`. */
  suggestedFeedChapter: number;
  suggestedFeedEpisodeId?: string;
  priorityScore: number;
  hasPayoff: boolean;
};

function mapBeatKindToRadar(kind: PromiseBeatKind): {
  kind: RadarMarkerKind;
  icon: FluentIconName;
} {
  if (kind === 'plant') return { kind: 'plant', icon: 'pin' };
  if (kind === 'payoff') return { kind: 'payoff', icon: 'flash' };
  return { kind: 'feed', icon: 'refresh' };
}

export const DEFAULT_VISIBLE_RADAR_ROWS = 2;

export function safeParseEpisodes(raw: unknown): EpisodeOutline[] {
  if (!Array.isArray(raw)) return [];
  const out: EpisodeOutline[] = [];
  for (const item of raw) {
    const parsed = episodeOutlineSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export function buildMarkersByColumn(
  markers: readonly RadarChapterMarker[],
): Map<number, RadarChapterMarker[]> {
  const byCol = new Map<number, RadarChapterMarker[]>();
  for (const m of markers) {
    const list = byCol.get(m.chapterIndex) ?? [];
    list.push(m);
    byCol.set(m.chapterIndex, list);
  }
  return byCol;
}

export function resolveChapterDraftCadence(
  row: Pick<ForeshadowRadarRow, 'promiseId' | 'cadenceChapters'>,
  draftById: Readonly<Record<string, string>>,
): string {
  return (
    draftById[row.promiseId] ??
    (row.cadenceChapters !== undefined ? String(row.cadenceChapters) : '')
  );
}

export function resolveRadarFeedEpisode(
  episodes: readonly EpisodeOutline[],
  row: Pick<ForeshadowRadarRow, 'suggestedFeedEpisodeId' | 'suggestedFeedChapter'>,
): EpisodeOutline | undefined {
  return (
    (row.suggestedFeedEpisodeId
      ? episodes.find((e) => e.id === row.suggestedFeedEpisodeId)
      : undefined) ??
    episodes.find((e) => e.index === row.suggestedFeedChapter) ??
    episodes[episodes.length - 1]
  );
}

export function buildRadarFeedFocus(
  ep: Pick<EpisodeOutline, 'phase_ref' | 'unit_ref' | 'id'> | undefined,
  row: Pick<ForeshadowRadarRow, 'suggestedFeedChapter'>,
  label: string,
) {
  return {
    phaseId: ep?.phase_ref,
    unitId: ep?.unit_ref,
    episodeId: ep?.id,
    chapterFrom: row.suggestedFeedChapter,
    chapterTo: row.suggestedFeedChapter,
    label,
  };
}

export function parsePositiveCadenceInput(rawValue: string): {
  valid: boolean;
  value: number | null;
} {
  const trimmed = rawValue.trim();
  const parsed = trimmed === '' ? null : Number.parseInt(trimmed, 10);
  if (trimmed !== '' && (!Number.isInteger(parsed) || (parsed ?? 0) <= 0)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: parsed };
}

export function buildRadarArrangementAction(input: {
  arrangementId: string;
  promiseId: string;
  episodeId: string;
  sceneRef?: string;
  note: string;
}) {
  return {
    type: 'set_arrangement' as const,
    arrangementId: input.arrangementId,
    expected: null,
    next: {
      id: input.arrangementId,
      promiseId: input.promiseId,
      episodeId: input.episodeId,
      ...(input.sceneRef ? { sceneRef: input.sceneRef } : {}),
      kind: 'advance' as const,
      note: input.note,
    },
  };
}

export function buildRadarCadenceAction(
  existing: Pick<PromiseEntry, 'id' | 'title' | 'summary'>,
  cadenceChapters: number | null,
) {
  return {
    type: 'add_promise' as const,
    promise: { id: existing.id, title: existing.title, summary: existing.summary, cadenceChapters },
  };
}

export function normalizePromiseRegistry(raw: unknown): PromiseRegistry {
  const parsed = promiseRegistrySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  return {
    promises: [],
    beats: [],
    arrangements: [],
    occurrences: [],
    version: 0,
    updatedBy: 'user',
  };
}

/**
 * Derive compact chapter-aligned lifelines (plant / feed / payoff) and
 * `cadenceChapters`-driven overdue alerts.
 * High-priority / overdue entries are sorted to the top so the `<= 96px` default
 * band surfaces urgent risks immediately.
 */
export function buildForeshadowRadarRows(input: {
  rawRegistry: unknown;
  rawEpisodes: unknown;
  sceneGraph?: SceneGraph;
  chapterTrackCount: number;
}): ForeshadowRadarRow[] {
  const registry = normalizePromiseRegistry(input.rawRegistry);
  if (registry.promises.length === 0) return [];

  const episodes = safeParseEpisodes(input.rawEpisodes);
  const episodeById = new Map(episodes.map((ep) => [ep.id, ep] as const));
  const episodeByIndex = new Map(episodes.map((ep) => [ep.index, ep] as const));

  const sceneChapterById = new Map<string, number>();
  if (input.sceneGraph) {
    for (const node of input.sceneGraph.nodes) {
      const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
      if (range && range.colStart >= 0 && range.colStart !== PENDING_CHAPTER_SENTINEL) {
        sceneChapterById.set(node.id, range.colStart);
      } else if (
        typeof node.presentationOrder?.chapter === 'number' &&
        node.presentationOrder.chapter >= 0 &&
        node.presentationOrder.chapter !== PENDING_CHAPTER_SENTINEL
      ) {
        sceneChapterById.set(node.id, node.presentationOrder.chapter);
      }
    }
  }

  const horizonChapter = Math.max(
    0,
    input.chapterTrackCount - 1,
    episodes.reduce((m, e) => Math.max(m, e.index), 0),
    [...sceneChapterById.values()].reduce((m, c) => Math.max(m, c), 0),
  );

  const resolveChapter = (episodeId?: string, sceneRef?: string): number | undefined => {
    if (episodeId) {
      const ep = episodeById.get(episodeId);
      if (ep) return ep.index;
    }
    if (sceneRef) {
      const ch = sceneChapterById.get(sceneRef);
      if (ch !== undefined) return ch;
    }
    return undefined;
  };

  const markersByPromise = new Map<string, RadarChapterMarker[]>();
  const pushMarker = (promiseId: string, marker: RadarChapterMarker) => {
    const list = markersByPromise.get(promiseId) ?? [];
    // Deduplicate same chapter + same radar kind (prefer occurrence > arrangement > legacy_beat)
    const existingIdx = list.findIndex(
      (m) => m.chapterIndex === marker.chapterIndex && m.kind === marker.kind,
    );
    if (existingIdx >= 0) {
      const rank = { occurrence: 3, arrangement: 2, legacy_beat: 1 };
      if (rank[marker.source] > rank[list[existingIdx]!.source]) {
        list[existingIdx] = marker;
      }
    } else {
      list.push(marker);
    }
    markersByPromise.set(promiseId, list);
  };

  for (const occ of registry.occurrences ?? []) {
    const ch = resolveChapter(occ.episodeId, occ.sceneRef);
    if (ch === undefined) continue;
    const mapped = mapBeatKindToRadar(occ.kind);
    pushMarker(occ.promiseId, {
      chapterIndex: ch,
      kind: mapped.kind,
      rawKind: occ.kind,
      icon: mapped.icon,
      note: occ.note,
      source: 'occurrence',
      episodeId: occ.episodeId,
      sceneRef: occ.sceneRef,
    });
  }

  for (const arr of registry.arrangements ?? []) {
    const ch = resolveChapter(arr.episodeId, arr.sceneRef);
    if (ch === undefined) continue;
    const mapped = mapBeatKindToRadar(arr.kind);
    pushMarker(arr.promiseId, {
      chapterIndex: ch,
      kind: mapped.kind,
      rawKind: arr.kind,
      icon: mapped.icon,
      note: arr.note,
      source: 'arrangement',
      episodeId: arr.episodeId,
      sceneRef: arr.sceneRef,
    });
  }

  for (const beat of registry.beats ?? []) {
    const ch = resolveChapter(beat.episodeId, beat.sceneRef);
    if (ch === undefined) continue;
    const mapped = mapBeatKindToRadar(beat.kind);
    pushMarker(beat.promiseId, {
      chapterIndex: ch,
      kind: mapped.kind,
      rawKind: beat.kind,
      icon: mapped.icon,
      note: beat.note,
      source: 'legacy_beat',
      episodeId: beat.episodeId,
      sceneRef: beat.sceneRef,
    });
  }

  const rows: ForeshadowRadarRow[] = registry.promises.map((p) => {
    const markers = (markersByPromise.get(p.id) ?? []).sort(
      (a, b) => a.chapterIndex - b.chapterIndex,
    );
    const firstChapter = markers.length > 0 ? markers[0]!.chapterIndex : undefined;
    const lastChapter = markers.length > 0 ? markers[markers.length - 1]!.chapterIndex : undefined;
    const hasPayoff = p.status === 'fulfilled' || markers.some((m) => m.kind === 'payoff');
    const isActive = p.status === 'open' && !p.paused && !hasPayoff;

    const chaptersSinceLastTouch =
      lastChapter !== undefined ? Math.max(0, horizonChapter - lastChapter) : undefined;

    const overdueBy =
      isActive &&
      typeof p.cadenceChapters === 'number' &&
      p.cadenceChapters > 0 &&
      chaptersSinceLastTouch !== undefined &&
      chaptersSinceLastTouch > p.cadenceChapters
        ? chaptersSinceLastTouch - p.cadenceChapters
        : 0;

    const suggestedFeedChapter =
      lastChapter !== undefined && typeof p.cadenceChapters === 'number' && p.cadenceChapters > 0
        ? Math.min(horizonChapter, lastChapter + p.cadenceChapters)
        : horizonChapter;
    const suggestedFeedEpisode =
      episodeByIndex.get(suggestedFeedChapter) ?? episodes[episodes.length - 1];

    const importance =
      typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
    const priorityScore =
      (overdueBy > 0 ? 1000 + overdueBy * 20 : 0) +
      (isActive ? 100 : 0) +
      Math.round(importance * 50);

    return {
      promiseId: p.id,
      title: p.title,
      summary: p.summary,
      status: p.status,
      paused: Boolean(p.paused),
      importance,
      category: p.category,
      cadenceChapters: p.cadenceChapters,
      deadlineEpisodeId: p.deadlineEpisodeId,
      markers,
      firstChapter,
      lastChapter,
      chaptersSinceLastTouch,
      overdueBy,
      suggestedFeedChapter,
      suggestedFeedEpisodeId: suggestedFeedEpisode?.id,
      priorityScore,
      hasPayoff,
    };
  });

  rows.sort((a, b) => b.priorityScore - a.priorityScore || a.title.localeCompare(b.title));
  return rows;
}

/**
 * Append an `advance` (喂草) arrangement + beat at the target chapter so the
 * donkey-carrot overdue alert clears immediately and stays synced across radar & list.
 */
export function applyFeedBeatToRegistry(input: {
  rawRegistry: unknown;
  promiseId: string;
  episodeId: string;
  sceneRef?: string;
  note: string;
  idSeed?: string;
}): PromiseRegistry {
  const current = normalizePromiseRegistry(input.rawRegistry);
  if (!current.promises.some((p) => p.id === input.promiseId)) return current;

  const stamp =
    input.idSeed ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const arrId = `arr-feed-${stamp}`;
  const arrangement: PromiseArrangement = {
    id: arrId,
    promiseId: input.promiseId,
    episodeId: input.episodeId,
    ...(input.sceneRef ? { sceneRef: input.sceneRef } : {}),
    kind: 'advance',
    note: input.note,
  };
  const beat: PromiseBeat = {
    id: `${input.promiseId}::${input.sceneRef ?? input.episodeId}::feed-${stamp}`,
    promiseId: input.promiseId,
    sceneRef: input.sceneRef ?? input.episodeId,
    episodeId: input.episodeId,
    kind: 'advance',
    note: input.note,
  };

  return promiseRegistrySchema.parse({
    ...current,
    arrangements: [...(current.arrangements ?? []), arrangement],
    beats: [...(current.beats ?? []), beat],
    updatedBy: 'user',
  });
}

/**
 * Update a promise's `cadenceChapters` (吊驴草周期微调).
 */
export function applyCadenceUpdateToRegistry(input: {
  rawRegistry: unknown;
  promiseId: string;
  cadenceChapters: number | undefined;
}): PromiseRegistry {
  const current = normalizePromiseRegistry(input.rawRegistry);
  const nextPromises = current.promises.map((p) => {
    if (p.id !== input.promiseId) return p;
    const next = { ...p };
    if (
      typeof input.cadenceChapters === 'number' &&
      Number.isInteger(input.cadenceChapters) &&
      input.cadenceChapters > 0
    ) {
      next.cadenceChapters = input.cadenceChapters;
    } else {
      delete next.cadenceChapters;
    }
    return promiseEntrySchema.parse(next);
  });
  return promiseRegistrySchema.parse({
    ...current,
    promises: nextPromises,
    updatedBy: 'user',
  });
}
