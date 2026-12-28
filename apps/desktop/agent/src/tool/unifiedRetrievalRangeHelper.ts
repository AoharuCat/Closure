import {
  normalizeChapterIdParam,
  resolveChapterIdsForEpisode,
  type ReadChaptersInput,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import { readProjectDocumentAssembled } from './readShardedProjectYaml';

export const MAX_FULL_TEXT_INDEX_RANGE = 5;
export const DEFAULT_MULTI_CHAPTER_FULL_TEXT_LIMIT_CHAR = 12_000;
export const DEFAULT_ATLAS_SCENE_READBACK_LIMIT = 20;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function outcomeMatchesErrorToken(
  outcome: {
    ok: boolean;
    error?: string;
    result?: { output: string; metadata?: Record<string, unknown> };
  },
  token: string,
  hasSourceChanged: boolean,
): boolean {
  if (outcome.ok || hasSourceChanged) return false;
  const text = `${outcome.error ?? ''} ${outcome.result?.output ?? ''} ${String(outcome.result?.metadata?.error ?? '')}`;
  return text.includes(token);
}

function extractProjectEpisodesAndChapters(parsed: Record<string, unknown>): {
  episodes: ResolvableEpisode[];
  chapters: ResolvableChapter[];
} {
  const rawEpisodes = Array.isArray(parsed.episode_outlines) ? parsed.episode_outlines : [];
  const episodes: ResolvableEpisode[] = rawEpisodes.flatMap((ep) => {
    const rec = asPlainObject(ep);
    if (!rec || typeof rec.id !== 'string' || typeof rec.index !== 'number') return [];
    return [{ id: rec.id, index: rec.index }];
  });
  const novel = asPlainObject(parsed.novel);
  const rawChapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
  const chapters: ResolvableChapter[] = rawChapters.flatMap((ch) => {
    const rec = asPlainObject(ch);
    if (!rec || typeof rec.id !== 'string') return [];
    return [
      {
        id: rec.id,
        ...(typeof rec.sort_order === 'number' ? { sort_order: rec.sort_order } : {}),
        ...(Array.isArray(rec.episodeRefs)
          ? {
              episodeRefs: rec.episodeRefs.filter(
                (r): r is string => typeof r === 'string' && r.length > 0,
              ),
            }
          : {}),
      },
    ];
  });
  return { episodes, chapters };
}

export async function resolveChapterIdsByEpisodeFromProject(
  projectPath: string | undefined,
  episodeIds: readonly string[],
): Promise<string[]> {
  if (!projectPath || episodeIds.length === 0) return [];
  try {
    const parsed = asPlainObject(await readProjectDocumentAssembled(projectPath));
    if (!parsed) return [];
    const { episodes, chapters } = extractProjectEpisodesAndChapters(parsed);
    const out: string[] = [];
    for (const epId of episodeIds) {
      for (const chId of resolveChapterIdsForEpisode(episodes, chapters, epId)) {
        if (chId && !out.includes(chId)) out.push(chId);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function resolveChapterIdsByIndexRangeFromProject(
  projectPath: string | undefined,
  fromIndex: number | undefined,
  toIndex: number | undefined,
  allowedEpisodeIds: Set<string> | null,
): Promise<
  | { readonly ok: true; readonly chapterIds: string[]; readonly from: number; readonly to: number }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  const from = fromIndex ?? toIndex;
  const to = toIndex ?? fromIndex;
  if (from === undefined || to === undefined) {
    return {
      ok: false,
      reason: 'missing-index-range',
      message: 'read_chapters(mode="full_text") 缺少合法的 fromIndex / toIndex。',
    };
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) {
    return {
      ok: false,
      reason: 'invalid-index-range',
      message: `read_chapters(mode="full_text") 的 fromIndex(${from}) / toIndex(${to}) 须为非负整数。`,
    };
  }
  if (from > to) {
    return {
      ok: false,
      reason: 'invalid-index-range',
      message: `read_chapters(mode="full_text") 的 fromIndex(${from}) 不能大于 toIndex(${to})。`,
    };
  }
  if (to - from + 1 > MAX_FULL_TEXT_INDEX_RANGE) {
    return {
      ok: false,
      reason: 'index-range-too-wide',
      message: `read_chapters(mode="full_text") 单次按序号最多读取 ${MAX_FULL_TEXT_INDEX_RANGE} 章（当前请求 ${from}..${to} 共 ${to - from + 1} 章）。请缩小 fromIndex..toIndex 范围，或先调 read_chapters(mode="summaries", fromIndex=${from}, toIndex=${to}) 定位目标章后再按 chapterId 精读。`,
    };
  }
  if (!projectPath) return { ok: true, chapterIds: [], from, to };
  try {
    const parsed = asPlainObject(await readProjectDocumentAssembled(projectPath));
    if (!parsed) return { ok: true, chapterIds: [], from, to };
    const { episodes, chapters } = extractProjectEpisodesAndChapters(parsed);
    const matchedEpisodes = episodes
      .filter(
        (ep) =>
          ep.index >= from &&
          ep.index <= to &&
          (allowedEpisodeIds === null || allowedEpisodeIds.has(ep.id)),
      )
      .sort((a, b) => a.index - b.index);
    const out: string[] = [];
    for (const ep of matchedEpisodes) {
      for (const chId of resolveChapterIdsForEpisode(episodes, chapters, ep.id)) {
        if (chId && !out.includes(chId)) out.push(chId);
      }
    }
    if (out.length === 0 && episodes.length === 0 && allowedEpisodeIds === null) {
      const ordered = [...chapters].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      for (let idx = from; idx <= to; idx += 1) {
        const oneBased = idx >= 1 ? ordered[idx - 1] : ordered[idx];
        if (oneBased && !out.includes(oneBased.id)) out.push(oneBased.id);
      }
    }
    return { ok: true, chapterIds: out, from, to };
  } catch {
    return { ok: true, chapterIds: [], from, to };
  }
}

export async function delegateWorldSnapshotWithSliceFallback<
  TOutcome extends {
    ok: boolean;
    error?: string;
    result?: { output: string; metadata?: Record<string, unknown> };
  },
>(input: {
  snapshotParams: Record<string, unknown>;
  extra: Record<string, unknown>;
  at?: unknown;
  delegate: (toolName: string, params: Record<string, unknown>) => Promise<TOutcome>;
  hasSourceChanged: (outcome: TOutcome) => boolean;
}): Promise<{ outcome: TOutcome; fellBackToSlice: boolean }> {
  const snapshotOut = await input.delegate('build_world_snapshot', input.snapshotParams);
  if (
    outcomeMatchesErrorToken(
      snapshotOut,
      'workbench-session-not-found',
      input.hasSourceChanged(snapshotOut),
    )
  ) {
    const sliceFallback = await input.delegate('query_world_slice', {
      ...input.extra,
      ...(input.at !== undefined ? { toTime: input.at } : {}),
      limit: 20,
    });
    if (sliceFallback.ok) return { outcome: sliceFallback, fellBackToSlice: true };
  }
  return { outcome: snapshotOut, fellBackToSlice: false };
}

export async function resolveFullTextChapterTargets(
  params: Pick<
    ReadChaptersInput,
    'chapterId' | 'chapterIds' | 'episodeId' | 'episodeIds' | 'fromIndex' | 'toIndex'
  >,
  projectPath: string | undefined,
  allowedEpisodeIds: Set<string> | null,
): Promise<
  | {
      readonly ok: true;
      readonly targetIds: string[];
      readonly resolvedFromEpisodeId?: string;
      readonly resolvedFromIndexRange?: { from: number; to: number };
    }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  let targetIds = Array.from(
    new Set(
      [...(params.chapterIds ?? []), ...(params.chapterId ? [params.chapterId] : [])]
        .map((id) => normalizeChapterIdParam(id))
        .filter((id) => id.length > 0),
    ),
  );
  let resolvedFromEpisodeId: string | undefined;
  let resolvedFromIndexRange: { from: number; to: number } | undefined;
  if (targetIds.length === 0) {
    const fallbackEpisodeIds = Array.from(
      new Set([...(params.episodeIds ?? []), ...(params.episodeId ? [params.episodeId] : [])]),
    ).filter((id) => id.trim().length > 0);
    if (fallbackEpisodeIds.length > 0) {
      targetIds = await resolveChapterIdsByEpisodeFromProject(projectPath, fallbackEpisodeIds);
      if (targetIds.length > 0 && params.episodeId) resolvedFromEpisodeId = params.episodeId;
    }
  }
  if (targetIds.length === 0 && (params.fromIndex !== undefined || params.toIndex !== undefined)) {
    const rangeRes = await resolveChapterIdsByIndexRangeFromProject(
      projectPath,
      params.fromIndex,
      params.toIndex,
      allowedEpisodeIds,
    );
    if (!rangeRes.ok) return rangeRes;
    targetIds = rangeRes.chapterIds;
    resolvedFromIndexRange = { from: rangeRes.from, to: rangeRes.to };
  }
  if (targetIds.length === 0) {
    return {
      ok: false,
      reason: resolvedFromIndexRange ? 'no-chapters-in-index-range' : 'missing-chapter-id',
      message: resolvedFromIndexRange
        ? `read_chapters(mode="full_text") 在序号范围 ${resolvedFromIndexRange.from}..${resolvedFromIndexRange.to} 内未找到已解锁的可读章节。可先调 read_chapters(mode="list") 核对可用章节 ID 与序号。`
        : 'read_chapters(mode="full_text") 需要提供 chapterId / chapterIds、episodeId / episodeIds，或合法的 fromIndex / toIndex（单次最多 5 章）。若未知章节 ID，可先调 read_chapters(mode="list") 列出全书章节。',
    };
  }
  return {
    ok: true,
    targetIds,
    ...(resolvedFromEpisodeId ? { resolvedFromEpisodeId } : {}),
    ...(resolvedFromIndexRange ? { resolvedFromIndexRange } : {}),
  };
}

export function decorateAtlasReadBudgetHint<
  TResult extends { output: string; metadata?: Record<string, unknown> },
>(
  forwarded: TResult,
  outcome: {
    ok: boolean;
    error?: string;
    result?: { output: string; metadata?: Record<string, unknown> };
  },
  hasSourceChanged: boolean,
): TResult {
  if (!outcomeMatchesErrorToken(outcome, 'atlas-read-budget', hasSourceChanged)) {
    return forwarded;
  }
  return {
    ...forwarded,
    output: `${forwarded.output}\n\n[提示] 地图全量回读触达单次预算上限（atlas-read-budget）。请改用 inspect_atlas(mode="capabilities") 或缩小 limit（如 limit=8）分页查询，无需反复重调无参 scene_readback。`,
    metadata: { ...forwarded.metadata, reason: 'atlas-read-budget' },
  };
}
