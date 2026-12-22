import type { DeconEntity } from '@closure/shared-contracts';

export const DECON_P2_CORE_PORTRAIT_LIMIT = 60;
export const DECON_P2_TIER_SHORT_MAX_CHARS = 300_000;
export const DECON_P2_TIER_MEDIUM_MAX_CHARS = 1_500_000;
export const DECON_P2_LARGE_PARAGRAPH_DISPLAY_CHARS = 450;
export const DECON_P2_DEFAULT_PARAGRAPH_DISPLAY_CHARS = 600;
export const DECON_P2_RECALL_DECILES = 10;

export interface DeconP2TierQuotas {
  readonly tier: 'short' | 'medium' | 'large';
  readonly recallMaxParagraphs: number;
  readonly recallDisplayChars: number;
  readonly useDecileRecall: boolean;
  readonly maxEntriesPerDomain: number;
  readonly timelineMaxEvents: number;
  readonly timelineBatches: 1 | 2;
}

/** Compute dynamic P2 recall/domain/timeline quotas from book length in characters. */
export function resolveDeconP2TierQuotas(charCount: number): DeconP2TierQuotas {
  if (charCount > DECON_P2_TIER_MEDIUM_MAX_CHARS) {
    return {
      tier: 'large',
      recallMaxParagraphs: 100,
      recallDisplayChars: DECON_P2_LARGE_PARAGRAPH_DISPLAY_CHARS,
      useDecileRecall: true,
      maxEntriesPerDomain: 60,
      timelineMaxEvents: 400,
      timelineBatches: 2,
    };
  }
  if (charCount > DECON_P2_TIER_SHORT_MAX_CHARS) {
    return {
      tier: 'medium',
      recallMaxParagraphs: 70,
      recallDisplayChars: DECON_P2_DEFAULT_PARAGRAPH_DISPLAY_CHARS,
      useDecileRecall: false,
      maxEntriesPerDomain: 45,
      timelineMaxEvents: 320,
      timelineBatches: 1,
    };
  }
  return {
    tier: 'short',
    recallMaxParagraphs: 40,
    recallDisplayChars: DECON_P2_DEFAULT_PARAGRAPH_DISPLAY_CHARS,
    useDecileRecall: false,
    maxEntriesPerDomain: 30,
    timelineMaxEvents: 200,
    timelineBatches: 1,
  };
}

export interface RankableCharacterLike {
  readonly canonical: string;
  readonly mentionChapters: readonly number[];
  readonly mentionEntries: number;
  readonly relationships: readonly unknown[];
}

/** Importance score used to select top-N core characters for LLM portrait synthesis. */
export function scoreDeconCharacterImportance(mat: RankableCharacterLike): number {
  return mat.mentionChapters.length * 3 + mat.mentionEntries + mat.relationships.length * 2;
}

/** Partition anchored characters into core (LLM portrait) and minor (code-only lightweight card). */
export function partitionCoreAndMinorCharacters<T extends RankableCharacterLike>(
  anchored: readonly T[],
  coreLimit = DECON_P2_CORE_PORTRAIT_LIMIT,
): { core: T[]; minor: T[] } {
  const ranked = [...anchored].sort((a, b) => {
    const diff = scoreDeconCharacterImportance(b) - scoreDeconCharacterImportance(a);
    if (diff !== 0) return diff;
    return a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0;
  });
  const limit = Math.max(0, coreLimit);
  return {
    core: ranked.slice(0, limit),
    minor: ranked.slice(limit),
  };
}

/**
 * Select top-scoring paragraph indices balanced across 10 book-length deciles so ultra-long
 * novels never starve later volumes. Falls back to unused highest-scored paragraphs if a
 * decile has fewer hits than its quota.
 */
export function selectDecileBalancedScoredIndices(
  scored: ReadonlyArray<{ i: number; score: number }>,
  totalBlocks: number,
  max: number,
  deciles = DECON_P2_RECALL_DECILES,
): number[] {
  if (scored.length === 0 || max <= 0) return [];
  const sortedAll = [...scored].sort((x, y) =>
    y.score - x.score !== 0 ? y.score - x.score : x.i - y.i,
  );
  if (scored.length <= max) return sortedAll.map((s) => s.i);

  const bucketCount = Math.max(1, deciles);
  const span = Math.max(1, totalBlocks);
  const buckets: Array<Array<{ i: number; score: number }>> = Array.from(
    { length: bucketCount },
    () => [],
  );
  for (const item of sortedAll) {
    const b = Math.min(bucketCount - 1, Math.floor((item.i / span) * bucketCount));
    buckets[b]!.push(item);
  }

  const baseQuota = Math.floor(max / bucketCount);
  let remainder = max - baseQuota * bucketCount;
  const chosen = new Set<number>();
  for (let b = 0; b < bucketCount; b += 1) {
    const quota = baseQuota + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder -= 1;
    const items = buckets[b]!;
    for (let k = 0; k < items.length && k < quota; k += 1) {
      chosen.add(items[k]!.i);
    }
  }
  if (chosen.size < max) {
    for (const item of sortedAll) {
      if (chosen.size >= max) break;
      chosen.add(item.i);
    }
  }
  return [...chosen].sort((a, b) => a - b);
}

/** Split an ordered list of timeline events into 1 or 2 balanced batches (preserving order). */
export function splitTimelineEventsIntoBatches<T>(
  selected: readonly T[],
  batchCount: 1 | 2,
): T[][] {
  if (selected.length === 0) return [];
  if (batchCount === 1 || selected.length <= 1) return [[...selected]];
  const mid = Math.ceil(selected.length / 2);
  return [selected.slice(0, mid), selected.slice(mid)];
}

/**
 * Filter material-level or job-scoped entities so canon builders always consume the active
 * scope's entity list. Helper accepts a pre-resolved optional scoped list.
 */
export function selectEffectiveP1cEntities(
  isFullScope: boolean,
  materialEntities: readonly DeconEntity[],
  scopedEntities: readonly DeconEntity[] | null,
): readonly DeconEntity[] {
  if (!isFullScope && scopedEntities !== null) return scopedEntities;
  return materialEntities;
}

/** Build a compact entity-index set for filtering facts to the active target chapter subset. */
export function filterFactsToTargetChapters<T extends { chapterIndex: number }>(
  factsRows: readonly T[],
  targetChapterIndexes: ReadonlySet<number>,
): T[] {
  return factsRows.filter((row) => targetChapterIndexes.has(row.chapterIndex));
}
