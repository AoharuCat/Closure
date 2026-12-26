import type { ScenePlacement } from './creativeFields/sceneGraph';

/**
 * Legacy sentinel chapter index previously used to represent unscheduled scenes.
 * Recognized by read accessors for backward compatibility; never capped at 512.
 */
export const UNSCHEDULED_CHAPTER_SENTINEL = 999_999 as const;

export interface SceneNodeAccessorInput {
  readonly id?: string;
  readonly placement?: ScenePlacement | null;
  readonly presentationSpans?: ReadonlyArray<{
    readonly episodeId?: string | null;
    readonly pos?: number | null;
  }> | null;
  readonly episodeId?: string | null;
  readonly presentationOrder?: {
    readonly chapter?: number | null;
    readonly pos?: number | null;
  } | null;
  readonly locationIds?: readonly (string | null | undefined)[] | null;
  readonly location_refs?: readonly (string | null | undefined)[] | null;
  readonly assetRefs?: readonly (string | null | undefined)[] | null;
  readonly lineTags?: readonly (string | null | undefined)[] | null;
  readonly lineId?: string | null;
}

export interface EpisodeAccessorInput {
  readonly id: string;
  readonly index: number;
}

export interface AssetCardKindInput {
  readonly id: string;
  readonly type?: string | null;
}

export interface ResolveSceneLocationOptions {
  readonly assetCards?: readonly AssetCardKindInput[];
  readonly locationCardIds?: ReadonlySet<string>;
}

const LOCATION_ASSET_REF_PREFIX_RE =
  /^(?:loc|location|place|atlas|map|site|region|venue|scene_loc)[-_:.]/i;

function dedupeNonEmptyStrings(items: Iterable<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isValidChapterOrdinal(chapter: unknown): chapter is number {
  return (
    typeof chapter === 'number' &&
    Number.isInteger(chapter) &&
    chapter >= 0 &&
    chapter < UNSCHEDULED_CHAPTER_SENTINEL
  );
}

/**
 * Single-source read-only resolver for episode IDs bound to a scene node.
 * Precedence:
 * 1. `node.placement` (`unscheduled` returns `[]`; `scheduled` returns deduped `episodeIds`)
 * 2. `node.presentationSpans[].episodeId`
 * 3. `node.episodeId`
 * 4. `node.presentationOrder.chapter` matched against `episodes` (ignores `>= 999_999`, no 512 cap)
 */
export function resolveSceneEpisodeIds(
  node: SceneNodeAccessorInput | null | undefined,
  episodes?: readonly EpisodeAccessorInput[],
): string[] {
  if (!node) return [];

  if (node.placement) {
    if (node.placement.status === 'unscheduled') return [];
    if (node.placement.status === 'scheduled') {
      return dedupeNonEmptyStrings(node.placement.episodeIds ?? []);
    }
  }

  if (Array.isArray(node.presentationSpans) && node.presentationSpans.length > 0) {
    const spanIds = dedupeNonEmptyStrings(node.presentationSpans.map((span) => span?.episodeId));
    if (spanIds.length > 0) return spanIds;
  }

  if (typeof node.episodeId === 'string' && node.episodeId.trim().length > 0) {
    return [node.episodeId.trim()];
  }

  const chapter = node.presentationOrder?.chapter;
  if (isValidChapterOrdinal(chapter) && Array.isArray(episodes) && episodes.length > 0) {
    const matched = episodes.find((ep) => ep && ep.index === chapter);
    if (matched?.id?.trim()) return [matched.id.trim()];
  }

  return [];
}

/**
 * Single-source read-only check for whether a scene is unscheduled.
 * Recognizes explicit `placement.status === 'unscheduled'`, empty scheduled `episodeIds`,
 * legacy `presentationOrder.chapter >= 999_999` sentinel, or all chapter pointers empty.
 */
export function isSceneUnscheduled(node: SceneNodeAccessorInput | null | undefined): boolean {
  if (!node) return true;

  if (node.placement) {
    if (node.placement.status === 'unscheduled') return true;
    if (node.placement.status === 'scheduled') {
      return dedupeNonEmptyStrings(node.placement.episodeIds ?? []).length === 0;
    }
  }

  if (Array.isArray(node.presentationSpans)) {
    const hasSpan = node.presentationSpans.some(
      (span) => typeof span?.episodeId === 'string' && span.episodeId.trim().length > 0,
    );
    if (hasSpan) return false;
  }

  if (typeof node.episodeId === 'string' && node.episodeId.trim().length > 0) {
    return false;
  }

  return !isValidChapterOrdinal(node.presentationOrder?.chapter);
}

/**
 * Single-source read-only resolver for location IDs referenced by a scene node.
 * Prefers `node.locationIds`; falls back to merging `node.location_refs` + location entries
 * inside `node.assetRefs` (preserving order and deduplicating).
 */
export function resolveSceneLocationIds(
  node: SceneNodeAccessorInput | null | undefined,
  options?: ResolveSceneLocationOptions,
): string[] {
  if (!node) return [];

  if (Array.isArray(node.locationIds)) {
    const direct = dedupeNonEmptyStrings(node.locationIds);
    if (direct.length > 0) return direct;
  }

  const combined: string[] = [];
  if (Array.isArray(node.location_refs)) {
    for (const ref of node.location_refs) {
      if (typeof ref === 'string') combined.push(ref);
    }
  }

  if (Array.isArray(node.assetRefs) && node.assetRefs.length > 0) {
    const knownLocationIds =
      options?.locationCardIds ??
      (options?.assetCards
        ? new Set(
            options.assetCards
              .filter((card) => card && card.type === 'location' && typeof card.id === 'string')
              .map((card) => card.id.trim())
              .filter(Boolean),
          )
        : undefined);

    for (const ref of node.assetRefs) {
      if (typeof ref !== 'string') continue;
      const trimmed = ref.trim();
      if (!trimmed) continue;
      if (knownLocationIds) {
        if (knownLocationIds.has(trimmed)) combined.push(trimmed);
      } else if (LOCATION_ASSET_REF_PREFIX_RE.test(trimmed)) {
        combined.push(trimmed);
      }
    }
  }

  return dedupeNonEmptyStrings(combined);
}

/**
 * Single-source read-only resolver for storyline IDs attached to a scene node.
 * Unifies `lineTags` and legacy single-line `lineId`, returning deduplicated non-empty strings
 * in stable order. Optional `fallbackLineId` is used only when no line tag is present.
 */
export function resolveSceneLineIds(
  node: SceneNodeAccessorInput | null | undefined,
  fallbackLineId?: string,
): string[] {
  if (!node) {
    return fallbackLineId?.trim() ? [fallbackLineId.trim()] : [];
  }

  const raw: Array<string | null | undefined> = [];
  if (Array.isArray(node.lineTags)) raw.push(...node.lineTags);
  if (typeof node.lineId === 'string') raw.push(node.lineId);

  const resolved = dedupeNonEmptyStrings(raw);
  if (resolved.length > 0) return resolved;
  return fallbackLineId?.trim() ? [fallbackLineId.trim()] : [];
}

/**
 * Single-source read-only resolver for 0-based chapter indices occupied by a scene node.
 * - Includes chapter index `0` (fixes legacy `chapter > 0` first-chapter omission).
 * - Unbounded upper chapter count (removes legacy 512 hard cap).
 * - Ignores `>= 999_999` sentinel values and explicit `placement.status === 'unscheduled'`.
 */
export function resolveSceneChapterIndices(
  node: SceneNodeAccessorInput | null | undefined,
  episodes?: readonly EpisodeAccessorInput[],
): number[] {
  if (!node || node.placement?.status === 'unscheduled') return [];

  const indexByEpisodeId = new Map<string, number>();
  if (Array.isArray(episodes)) {
    for (const ep of episodes) {
      if (ep && typeof ep.id === 'string' && ep.id.trim() && isValidChapterOrdinal(ep.index)) {
        indexByEpisodeId.set(ep.id.trim(), ep.index);
      }
    }
  }

  const resolvedSet = new Set<number>();
  const episodeIds = resolveSceneEpisodeIds(node, episodes);
  for (const epId of episodeIds) {
    const idx = indexByEpisodeId.get(epId);
    if (idx !== undefined) resolvedSet.add(idx);
  }

  if (resolvedSet.size > 0) {
    return Array.from(resolvedSet).sort((a, b) => a - b);
  }

  // Fallback to presentationOrder.chapter only when scheduled placement has episode IDs
  // that cannot be looked up because no episode table was provided.
  if (
    node.placement?.status === 'scheduled' &&
    (episodeIds.length === 0 || indexByEpisodeId.size > 0)
  ) {
    return [];
  }

  const chapter = node.presentationOrder?.chapter;
  if (isValidChapterOrdinal(chapter)) {
    return [chapter];
  }

  return [];
}
