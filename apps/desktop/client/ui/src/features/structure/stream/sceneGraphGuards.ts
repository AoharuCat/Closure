import {
  isSceneUnscheduled,
  resolveSceneChapterIndices,
  UNSCHEDULED_CHAPTER_SENTINEL,
  type EpisodeAccessorInput,
  type PromiseEntry,
  type PromiseRegistry,
  type SceneGraph,
  type SceneLine,
  type SceneNode,
} from '@closure/shared-contracts/renderer';

/**
 * Pure zero-Zod structural normalizer for promise_registry.
 */
export function normalizePromiseRegistry(raw: unknown): PromiseRegistry {
  const empty: PromiseRegistry = {
    promises: [],
    beats: [],
    arrangements: [],
    occurrences: [],
    version: 0,
    updatedBy: 'agent',
  };
  if (!raw || typeof raw !== 'object') return empty;
  const rec = raw as Record<string, unknown>;
  const rawPromises = Array.isArray(rec.promises) ? rec.promises : [];
  const promises = rawPromises.filter(
    (item): item is PromiseEntry =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as { id?: unknown }).id === 'string' &&
      (item as { id: string }).id.trim().length > 0,
  );
  return {
    promises,
    beats: Array.isArray(rec.beats) ? (rec.beats as PromiseRegistry['beats']) : [],
    arrangements: Array.isArray(rec.arrangements)
      ? (rec.arrangements as PromiseRegistry['arrangements'])
      : [],
    occurrences: Array.isArray(rec.occurrences)
      ? (rec.occurrences as PromiseRegistry['occurrences'])
      : [],
    version:
      typeof rec.version === 'number' && Number.isInteger(rec.version) && rec.version >= 0
        ? rec.version
        : 0,
    updatedBy:
      rec.updatedBy === 'user' || rec.updatedBy === 'agent' || rec.updatedBy === 'sync'
        ? rec.updatedBy
        : 'agent',
  };
}

/** Legacy sentinel re-exported from the single-source accessor contract. */
export const PENDING_CHAPTER_SENTINEL = UNSCHEDULED_CHAPTER_SENTINEL;
export const PENDING_COLUMN_SENTINEL = -1;
export const UNASSIGNED_LINE_ID = '__unassigned__';

export type ChapterRange = {
  colStart: number;
  colEnd: number;
};

export function isSceneGraphLike(value: unknown): value is SceneGraph {
  return (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as { lines?: unknown }).lines) &&
    Array.isArray((value as { nodes?: unknown }).nodes) &&
    Array.isArray((value as { edges?: unknown }).edges)
  );
}

/**
 * Deterministic line display ordering:
 * main thread first, then explicit weight value, then original order.
 */
export function orderLinesByPriority(lines: readonly SceneLine[]): SceneLine[] {
  return lines
    .map((line, idx) => ({ line, idx }))
    .sort((a, b) => {
      const mainDiff =
        Number(Boolean(b.line.is_main_thread)) - Number(Boolean(a.line.is_main_thread));
      if (mainDiff !== 0) return mainDiff;
      const pa = a.line.weight?.value ?? 0;
      const pb = b.line.weight?.value ?? 0;
      if (pa !== pb) return pb - pa;
      return a.idx - b.idx;
    })
    .map((entry) => entry.line);
}

export function deriveReadIndexByNode(
  nodes: readonly SceneNode[],
  episodes?: readonly EpisodeAccessorInput[],
): Map<string, number> {
  const ranked = nodes
    .map((node, idx) => {
      const chs = resolveSceneChapterIndices(node, episodes);
      const firstCh = chs.length > 0 ? chs[0]! : PENDING_CHAPTER_SENTINEL;
      const pos =
        typeof node.presentationOrder?.pos === 'number' &&
        Number.isFinite(node.presentationOrder.pos)
          ? node.presentationOrder.pos
          : idx;
      return { id: node.id, firstCh, pos, idx };
    })
    .sort((a, b) => a.firstCh - b.firstCh || a.pos - b.pos || a.idx - b.idx);
  const map = new Map<string, number>();
  ranked.forEach((entry, rank) => map.set(entry.id, rank));
  return map;
}

/**
 * Single-source chapter range resolver backed by `@closure/shared-contracts/renderer`.
 */
export function resolveSceneChapterRange(
  node: SceneNode,
  episodeById?: ReadonlyMap<string, EpisodeAccessorInput>,
  episodeByIndex?: ReadonlyMap<number, EpisodeAccessorInput>,
): ChapterRange | null {
  if (isSceneUnscheduled(node)) return null;

  const episodes: EpisodeAccessorInput[] = episodeById
    ? [...episodeById.values()]
    : episodeByIndex
      ? [...episodeByIndex.values()]
      : [];

  const indices = resolveSceneChapterIndices(node, episodes);
  if (indices.length === 0) return null;

  return { colStart: indices[0]!, colEnd: indices[indices.length - 1]! };
}

export function resolveSceneOccupiedChapters(
  node: SceneNode,
  episodes?: readonly EpisodeAccessorInput[],
): number[] {
  if (isSceneUnscheduled(node)) return [];
  return resolveSceneChapterIndices(node, episodes);
}

/**
 * Build an additive `placement` patch synchronized with compatibility fields.
 * Only writes real `EpisodeOutline.id` values into `placement.episodeIds` (never fabricates `'ch-N'`).
 */
export function buildScheduledPlacementPatch(
  chapterIndices: readonly number[],
  pos: number,
  episodes?: readonly EpisodeAccessorInput[],
): {
  placement?: { status: 'scheduled'; episodeIds: string[]; orderInChapter: number };
  episodeId?: string;
  presentationOrder: { chapter: number; pos: number };
  presentationSpans?: Array<{ episodeId: string; pos: number }>;
} {
  const sorted = [...new Set(chapterIndices)]
    .filter((i) => Number.isInteger(i) && i >= 0 && i < UNSCHEDULED_CHAPTER_SENTINEL)
    .sort((a, b) => a - b);
  const firstCh = sorted[0] ?? 0;
  const epByIndex = new Map<number, EpisodeAccessorInput>();
  for (const ep of episodes ?? []) epByIndex.set(ep.index, ep);

  const realEpisodeIds = sorted
    .map((idx) => epByIndex.get(idx)?.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const firstEpId = epByIndex.get(firstCh)?.id;

  if (realEpisodeIds.length === 0) {
    return {
      ...(firstEpId ? { episodeId: firstEpId } : {}),
      presentationOrder: { chapter: firstCh, pos },
    };
  }

  return {
    placement: {
      status: 'scheduled',
      episodeIds: realEpisodeIds,
      orderInChapter: pos,
    },
    ...(firstEpId ? { episodeId: firstEpId } : {}),
    presentationOrder: { chapter: firstCh, pos },
    presentationSpans: realEpisodeIds.map((epId, spanIdx) => ({
      episodeId: epId,
      pos: spanIdx === 0 ? pos : 0,
    })),
  };
}

export function buildUnscheduledPlacementPatch(pos = 0): {
  placement: { status: 'unscheduled' };
  episodeId: undefined;
  presentationOrder: { chapter: number; pos: number };
  presentationSpans: undefined;
} {
  return {
    placement: { status: 'unscheduled' },
    episodeId: undefined,
    presentationOrder: { chapter: UNSCHEDULED_CHAPTER_SENTINEL, pos },
    presentationSpans: undefined,
  };
}
