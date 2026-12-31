import {
  chapterReadEligibility,
  normalizeChapterIdParam,
  resolveChapterIdsForEpisode,
  type ReadChaptersInput,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import type { ToolContext } from '../types';
import { readProjectDocumentAssembled } from './readShardedProjectYaml';

export const MAX_FULL_TEXT_INDEX_RANGE = 5;
export const DEFAULT_MULTI_CHAPTER_FULL_TEXT_LIMIT_CHAR = 12_000;
export const DEFAULT_ATLAS_SCENE_READBACK_LIMIT = 20;

export interface DelegatedListOutcomeLike {
  readonly ok: boolean;
  readonly toolId: string;
  readonly error?: string;
  readonly result?: {
    readonly title?: string;
    readonly output: string;
    readonly metadata?: Record<string, unknown>;
  };
}

export function boundedAllowedEpisodeIdSet(
  readContext: ToolContext['readContext'],
): Set<string> | null {
  if (!readContext) return null;
  if (readContext.h?.kind === 'unavailable') return new Set();
  if (readContext.h?.kind !== 'chapter-bounded') return null;
  const ordered = readContext.presentationOrder?.orderedEpisodeIds;
  if (!Array.isArray(ordered) || ordered.length === 0 || readContext.h.targetOrdinal < 0) {
    return new Set();
  }
  const allowed = new Set<string>();
  for (let ordinal = 0; ordinal < ordered.length; ordinal++) {
    if (chapterReadEligibility(readContext.h, ordinal).eligible && ordered[ordinal]) {
      allowed.add(ordered[ordinal]!);
    }
  }
  return allowed;
}

export function resolveSummariesRangeParams(
  params: Pick<
    ReadChaptersInput,
    'episodeId' | 'episodeIds' | 'fromIndex' | 'toIndex' | 'chapterNumber'
  >,
  extra: Record<string, unknown>,
): { mapped: Record<string, unknown>; meta: Record<string, unknown> } {
  const episodeIds =
    params.episodeIds && params.episodeIds.length > 0
      ? params.episodeIds
      : params.episodeId
        ? [params.episodeId]
        : undefined;
  const zeroBased =
    !episodeIds &&
    params.fromIndex === undefined &&
    params.toIndex === undefined &&
    typeof params.chapterNumber === 'number' &&
    Number.isInteger(params.chapterNumber) &&
    params.chapterNumber >= 1
      ? params.chapterNumber - 1
      : undefined;
  const fromIndex = params.fromIndex ?? zeroBased;
  const toIndex = params.toIndex ?? zeroBased;
  return {
    mapped: {
      ...extra,
      ...(episodeIds ? { episodeIds } : {}),
      ...(fromIndex !== undefined ? { fromIndex } : {}),
      ...(toIndex !== undefined ? { toIndex } : {}),
    },
    meta: {
      ...(episodeIds ? { episodeIds } : {}),
      ...(params.episodeId ? { episodeId: params.episodeId } : {}),
      ...(fromIndex !== undefined ? { fromIndex } : {}),
      ...(toIndex !== undefined ? { toIndex } : {}),
      ...(params.chapterNumber !== undefined ? { chapterNumber: params.chapterNumber } : {}),
    },
  };
}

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

function isChapterListOutcomeRejected<TOutcome extends DelegatedListOutcomeLike>(
  outcome: TOutcome,
  hasSourceChanged: (outcome: TOutcome) => boolean,
): boolean {
  if (!outcome.ok || hasSourceChanged(outcome)) return true;
  const meta = outcome.result?.metadata;
  if (!meta) return false;
  if (meta.readContextStatus === 'unavailable' || meta.readContextStatus === 'restricted') {
    return true;
  }
  const reason = typeof meta.reason === 'string' ? meta.reason : undefined;
  return Boolean(
    reason &&
      (reason === 'read-context-character-unverified' ||
        reason === 'author-plan-scope-required' ||
        reason.startsWith('read-context-')),
  );
}

/**
 * Extracts ordered, deduplicated visible chapter IDs strictly from Shell's authoritative
 * `chapter_list` response (already filtered by dual-track rating, readContext horizon,
 * and `includeTargetPreEdit`). Never reads unfiltered `project.yaml`.
 */
export function extractVisibleChapterIdsFromChapterListResult(
  result: { readonly output: string; readonly metadata?: Record<string, unknown> } | undefined,
): string[] {
  if (!result || result.metadata?.count === 0) return [];
  const meta = result.metadata;
  const fromMetaIds = (items: readonly unknown[]): string[] => {
    const out: string[] = [];
    for (const item of items) {
      const rec = asPlainObject(item);
      const raw =
        typeof item === 'string'
          ? item
          : typeof rec?.chapterId === 'string'
            ? rec.chapterId
            : typeof rec?.id === 'string'
              ? rec.id
              : undefined;
      const norm = raw ? normalizeChapterIdParam(raw) : '';
      if (norm && !out.includes(norm)) out.push(norm);
    }
    return out;
  };
  if (Array.isArray(meta?.chapterIds)) {
    const ids = fromMetaIds(meta.chapterIds);
    if (ids.length > 0) return ids;
  }
  if (Array.isArray(meta?.chapters)) {
    const ids = fromMetaIds(meta.chapters);
    if (ids.length > 0) return ids;
  }
  const lines = result.output.split(/\r?\n/);
  const mdIds: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('_') || trimmed.startsWith('#')) continue;
    const match = /^(?:[-*•]\s+)?([^:：\r\n]+?)\.md\s*[:：]/i.exec(trimmed);
    const id = match?.[1] ? normalizeChapterIdParam(match[1]) : '';
    if (id && !mdIds.includes(id)) mdIds.push(id);
  }
  if (mdIds.length > 0) return mdIds;

  const plainIds: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^[_#(（]|^(?:当前|尚未|Error\b|错误)/i.test(trimmed)) continue;
    const match = /^(?:[-*•]\s+)?([^\s:：()（）]+)\s*[:：]/.exec(trimmed);
    const id = match?.[1] ? normalizeChapterIdParam(match[1]) : '';
    if (id && !plainIds.includes(id)) plainIds.push(id);
  }
  return plainIds;
}

async function resolveVisibleChapterIdsForEpisodes(
  projectPath: string | undefined,
  episodeIds: readonly string[],
  visibleSet: ReadonlySet<string>,
): Promise<string[]> {
  if (episodeIds.length === 0 || visibleSet.size === 0) return [];
  const out: string[] = [];
  const unresolved: string[] = [];
  for (const epId of episodeIds) {
    const norm = normalizeChapterIdParam(epId);
    if (norm && visibleSet.has(norm)) {
      if (!out.includes(norm)) out.push(norm);
    } else {
      unresolved.push(epId);
    }
  }
  if (unresolved.length === 0 || !projectPath) return out;
  try {
    const parsed = asPlainObject(await readProjectDocumentAssembled(projectPath));
    if (!parsed) return out;
    const rawEpisodes = Array.isArray(parsed.episode_outlines) ? parsed.episode_outlines : [];
    const episodes: ResolvableEpisode[] = rawEpisodes.flatMap((ep) => {
      const rec = asPlainObject(ep);
      return rec && typeof rec.id === 'string' && typeof rec.index === 'number'
        ? [{ id: rec.id, index: rec.index }]
        : [];
    });
    const rawChapters = Array.isArray(asPlainObject(parsed.novel)?.chapters)
      ? (asPlainObject(parsed.novel)!.chapters as unknown[])
      : [];
    const chapters: ResolvableChapter[] = rawChapters.flatMap((ch) => {
      const rec = asPlainObject(ch);
      if (!rec || typeof rec.id !== 'string') return [];
      const refs = Array.isArray(rec.episodeRefs)
        ? rec.episodeRefs.filter((r): r is string => typeof r === 'string' && r.length > 0)
        : undefined;
      return [
        {
          id: rec.id,
          ...(typeof rec.sort_order === 'number' ? { sort_order: rec.sort_order } : {}),
          ...(refs ? { episodeRefs: refs } : {}),
        },
      ];
    });
    for (const epId of unresolved) {
      for (const rawChId of resolveChapterIdsForEpisode(episodes, chapters, epId)) {
        const chId = normalizeChapterIdParam(rawChId);
        if (chId && visibleSet.has(chId) && !out.includes(chId)) out.push(chId);
      }
    }
    return out;
  } catch {
    return out;
  }
}

function validateIndexRangeBounds(fromIndex: number | undefined, toIndex: number | undefined) {
  const from = fromIndex ?? toIndex;
  const to = toIndex ?? fromIndex;
  if (from === undefined || to === undefined) {
    return {
      ok: false as const,
      reason: 'missing-index-range',
      message: 'read_chapters(mode="full_text") 缺少合法的 fromIndex / toIndex。',
    };
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0) {
    return {
      ok: false as const,
      reason: 'invalid-index-range',
      message: `read_chapters(mode="full_text") 的 fromIndex(${from}) / toIndex(${to}) 须为非负整数（0-based：第 1 章 = 0）。`,
    };
  }
  if (from > to) {
    return {
      ok: false as const,
      reason: 'invalid-index-range',
      message: `read_chapters(mode="full_text") 的 fromIndex(${from}) 不能大于 toIndex(${to})。`,
    };
  }
  if (to - from + 1 > MAX_FULL_TEXT_INDEX_RANGE) {
    return {
      ok: false as const,
      reason: 'index-range-too-wide',
      message: `read_chapters(mode="full_text") 单次按序号最多读取 ${MAX_FULL_TEXT_INDEX_RANGE} 章（当前请求 ${from}..${to} 共 ${to - from + 1} 章）。请缩小 fromIndex..toIndex 范围，或先调 read_chapters(mode="summaries", fromIndex=${from}, toIndex=${to}) 定位目标章后再按 chapterId 精读。`,
    };
  }
  return { ok: true as const, from, to };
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

export async function resolveFullTextChapterTargets<TOutcome extends DelegatedListOutcomeLike>(
  params: Pick<
    ReadChaptersInput,
    | 'chapterId'
    | 'chapterIds'
    | 'episodeId'
    | 'episodeIds'
    | 'fromIndex'
    | 'toIndex'
    | 'chapterNumber'
  >,
  deps: {
    readonly projectPath: string | undefined;
    readonly allowedEpisodeIds: Set<string> | null;
    readonly loadAuthoritativeChapterList: () => Promise<TOutcome>;
    readonly hasSourceChanged: (outcome: TOutcome) => boolean;
  },
): Promise<
  | {
      readonly ok: true;
      readonly targetIds: string[];
      readonly resolvedFromEpisodeId?: string;
      readonly resolvedFromIndexRange?: { from: number; to: number };
      readonly resolvedFromChapterNumber?: number;
    }
  | { readonly ok: false; readonly forwardedOutcome: TOutcome }
  | { readonly ok: false; readonly reason: string; readonly message: string }
> {
  let targetIds = Array.from(
    new Set(
      [...(params.chapterIds ?? []), ...(params.chapterId ? [params.chapterId] : [])]
        .map((id) => normalizeChapterIdParam(id))
        .filter((id) => id.length > 0),
    ),
  );
  if (targetIds.length > 0) return { ok: true, targetIds };

  const fallbackEpisodeIds = Array.from(
    new Set([...(params.episodeIds ?? []), ...(params.episodeId ? [params.episodeId] : [])]),
  )
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const wantsIndexRange = params.fromIndex !== undefined || params.toIndex !== undefined;
  const wantsChapterNumber = params.chapterNumber !== undefined;

  let validatedRange: { from: number; to: number } | undefined;
  if (fallbackEpisodeIds.length === 0 && wantsIndexRange) {
    const bounds = validateIndexRangeBounds(params.fromIndex, params.toIndex);
    if (!bounds.ok) return bounds;
    validatedRange = { from: bounds.from, to: bounds.to };
  } else if (fallbackEpisodeIds.length === 0 && wantsChapterNumber) {
    const num = params.chapterNumber!;
    if (!Number.isInteger(num) || num < 1) {
      return {
        ok: false,
        reason: 'invalid-chapter-number',
        message: `read_chapters(mode="full_text") 的 chapterNumber(${num}) 须为正整数（1-based：第 1 章 = 1）。`,
      };
    }
  } else if (fallbackEpisodeIds.length === 0) {
    return {
      ok: false,
      reason: 'missing-chapter-id',
      message:
        'read_chapters(mode="full_text") 需要提供 chapterId / chapterIds、episodeId / episodeIds、1-based chapterNumber，或合法的 0-based fromIndex / toIndex（第 1 章 = 0，单次最多 5 章）。若未知章节 ID，可先调 read_chapters(mode="list") 列出全书章节。',
    };
  }

  const listOutcome = await deps.loadAuthoritativeChapterList();
  if (isChapterListOutcomeRejected(listOutcome, deps.hasSourceChanged)) {
    return { ok: false, forwardedOutcome: listOutcome };
  }
  const visible = extractVisibleChapterIdsFromChapterListResult(listOutcome.result);
  const total = visible.length;
  const lastId = visible[total - 1];

  let resolvedFromEpisodeId: string | undefined;
  let resolvedFromIndexRange: { from: number; to: number } | undefined;
  let resolvedFromChapterNumber: number | undefined;

  if (fallbackEpisodeIds.length > 0) {
    const eligible =
      deps.allowedEpisodeIds === null
        ? fallbackEpisodeIds
        : fallbackEpisodeIds.filter((epId) => deps.allowedEpisodeIds!.has(epId));
    targetIds = await resolveVisibleChapterIdsForEpisodes(
      deps.projectPath,
      eligible,
      new Set(visible),
    );
    if (targetIds.length > 0 && params.episodeId) resolvedFromEpisodeId = params.episodeId;
  }

  if (targetIds.length === 0 && wantsIndexRange) {
    let bounds = validatedRange;
    if (!bounds) {
      const checked = validateIndexRangeBounds(params.fromIndex, params.toIndex);
      if (!checked.ok) return checked;
      bounds = { from: checked.from, to: checked.to };
    }
    const sliced = visible.slice(bounds.from, bounds.to + 1);
    if (sliced.length === 0) {
      return {
        ok: false,
        reason: 'index-out-of-range',
        message:
          total > 0 && lastId
            ? `read_chapters(mode="full_text") 请求的索引范围 ${bounds.from}..${bounds.to} 越界：当前可读共 ${total} 章，fromIndex/toIndex 为 0-based（第 1 章 = 0，第 ${total} 章 = ${total - 1}），有效范围 0..${total - 1}。最后一章为 chapterId="${lastId}"（0-based 索引 ${total - 1}，或直接传 1-based chapterNumber=${total}）。`
            : `read_chapters(mode="full_text") 在序号范围 ${bounds.from}..${bounds.to} 内未找到已解锁的可读章节（当前可读共 0 章）。可先调 read_chapters(mode="list") 核对可用章节 ID 与序号。`,
      };
    }
    targetIds = sliced;
    resolvedFromIndexRange = { from: bounds.from, to: bounds.to };
  }

  if (targetIds.length === 0 && wantsChapterNumber) {
    const num = params.chapterNumber!;
    if (!Number.isInteger(num) || num < 1) {
      return {
        ok: false,
        reason: 'invalid-chapter-number',
        message: `read_chapters(mode="full_text") 的 chapterNumber(${num}) 须为正整数（1-based：第 1 章 = 1）。`,
      };
    }
    const match = visible[num - 1];
    if (!match) {
      return {
        ok: false,
        reason: 'chapter-number-out-of-range',
        message:
          total > 0 && lastId
            ? `read_chapters(mode="full_text") 请求的 1-based chapterNumber=${num} 越界：当前可读共 ${total} 章（有效范围 1..${total}）。最后一章为 chapterId="${lastId}"（chapterNumber=${total}，0-based 索引 ${total - 1}）。`
            : `read_chapters(mode="full_text") 请求的 1-based chapterNumber=${num} 未命中：当前可读共 0 章。可先调 read_chapters(mode="list") 核对。`,
      };
    }
    targetIds = [match];
    resolvedFromChapterNumber = num;
  }

  if (targetIds.length === 0) {
    return {
      ok: false,
      reason: 'missing-chapter-id',
      message:
        'read_chapters(mode="full_text") 在当前可读章节范围内未找到匹配章节。可先调 read_chapters(mode="list") 核对可用章节 ID 与序号。',
    };
  }
  return {
    ok: true,
    targetIds,
    ...(resolvedFromEpisodeId ? { resolvedFromEpisodeId } : {}),
    ...(resolvedFromIndexRange ? { resolvedFromIndexRange } : {}),
    ...(resolvedFromChapterNumber !== undefined ? { resolvedFromChapterNumber } : {}),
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
