import type { DeconArc, DeconChapterLabels } from '@closure/shared-contracts';
import {
  findIntersectingBlockRange,
  mapChaptersToBlockRanges,
  type BlockRange,
} from '@closure/shell-core/core/materialParagraphMap';
import type { MaterialParagraphBlock } from '../ipc/toolHandlers/materialIngest';
import { computeStructuralMetrics, isNoiseExemplarBlock } from './styleExemplarCandidates';

export const DECON_P4_STYLE_SAMPLE_CHAR_CAP = 1_200;
export const DECON_P4_STYLE_SAMPLES_TOTAL_CAP = 18_000;
export const DECON_P4_STYLE_MAX_BUCKETS = 10;

export interface DeconStyleSample {
  label: string;
  text: string;
}

export function longestBlockInChapter(
  chapter: { charStart: number; charEnd: number },
  blocks: readonly MaterialParagraphBlock[],
  range: BlockRange | null = findIntersectingBlockRange(blocks, chapter.charStart, chapter.charEnd),
): number {
  if (!range) return -1;
  let best = -1;
  let bestLen = -1;
  for (let i = range.first; i <= range.last; i++) {
    const b = blocks[i]!;
    if (b.end > chapter.charStart && b.start < chapter.charEnd && b.end - b.start > bestLen) {
      bestLen = b.end - b.start;
      best = i;
    }
  }
  return best;
}

/** Selects a denoised, structurally representative contiguous window (up to 1,200 chars) inside a chapter. */
export function representativeBlockInChapter(
  derived: string,
  chapter: { charStart: number; charEnd: number },
  blocks: readonly MaterialParagraphBlock[],
  range: BlockRange | null = findIntersectingBlockRange(blocks, chapter.charStart, chapter.charEnd),
): string | null {
  if (!range) return null;
  let best: { text: string; score: number } | null = null;
  for (let i = range.first; i <= range.last; i++) {
    const b = blocks[i]!;
    if (b.end <= chapter.charStart || b.start >= chapter.charEnd) continue;
    const bStart = Math.max(b.start, chapter.charStart);
    const bEnd = Math.min(b.end, chapter.charEnd);
    if (isNoiseExemplarBlock(derived.slice(bStart, bEnd), i === range.first)) continue;
    let end = bEnd;
    for (let j = i + 1; j <= range.last; j++) {
      const nb = blocks[j]!;
      if (nb.start >= chapter.charEnd) break;
      const nbEnd = Math.min(nb.end, chapter.charEnd);
      if (isNoiseExemplarBlock(derived.slice(nb.start, nbEnd), false)) break;
      if (nbEnd - bStart > DECON_P4_STYLE_SAMPLE_CHAR_CAP) break;
      end = nbEnd;
    }
    const text = derived.slice(bStart, end).slice(0, DECON_P4_STYLE_SAMPLE_CHAR_CAP);
    const { qualityScore } = computeStructuralMetrics(text);
    if (!best || qualityScore > best.score) best = { text, score: qualityScore };
  }
  if (best) return best.text;
  const fallback = longestBlockInChapter(chapter, blocks, range);
  return fallback < 0
    ? null
    : derived
        .slice(blocks[fallback]!.start, blocks[fallback]!.end)
        .slice(0, DECON_P4_STYLE_SAMPLE_CHAR_CAP);
}

function resolveStyleBuckets(
  chapters: ReadonlyArray<{ index: number }>,
  arcs: readonly DeconArc[],
): ReadonlyArray<Pick<DeconArc, 'fromChapter' | 'toChapter'>> {
  const rawScope: ReadonlyArray<Pick<DeconArc, 'fromChapter' | 'toChapter'>> =
    arcs.length > 1
      ? arcs
      : chapters.length > DECON_P4_STYLE_MAX_BUCKETS
        ? Array.from({ length: DECON_P4_STYLE_MAX_BUCKETS }, (_, i) => {
            const s = Math.floor((i * chapters.length) / DECON_P4_STYLE_MAX_BUCKETS);
            const e = Math.max(
              s,
              Math.floor(((i + 1) * chapters.length) / DECON_P4_STYLE_MAX_BUCKETS) - 1,
            );
            return { fromChapter: chapters[s]!.index, toChapter: chapters[e]!.index };
          })
        : arcs.length > 0
          ? arcs
          : [{ fromChapter: chapters[0]?.index ?? 0, toChapter: chapters.at(-1)?.index ?? 0 }];
  if (rawScope.length <= DECON_P4_STYLE_MAX_BUCKETS) return rawScope;
  const picks = new Set<number>([0, Math.floor((rawScope.length - 1) / 2), rawScope.length - 1]);
  for (
    let i = 0;
    i < DECON_P4_STYLE_MAX_BUCKETS && picks.size < DECON_P4_STYLE_MAX_BUCKETS;
    i += 1
  ) {
    picks.add(Math.round((i * (rawScope.length - 1)) / (DECON_P4_STYLE_MAX_BUCKETS - 1)));
  }
  return [...picks]
    .sort((a, b) => a - b)
    .slice(0, DECON_P4_STYLE_MAX_BUCKETS)
    .map((idx) => rawScope[idx]!);
}

/**
 * Stratified cross-arc style sampling:
 * reserves the climax contrast span quota first, then distributes the remaining 18K budget
 * evenly across up to 10 equidistant buckets covering opening, middle, and tail arcs.
 */
export function collectDeconStyleSamples(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  arcs: readonly DeconArc[],
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
  chapterLabel: (chapterIndex: number) => string,
): { samples: DeconStyleSample[]; droppedForCap: number } {
  const ranges = mapChaptersToBlockRanges(blocks, chapters);
  const rangeByCh = new Map(chapters.map((c, i) => [c.index, ranges[i] ?? null]));

  let climaxSample: DeconStyleSample | null = null;
  let climaxChapter = -1;
  let climaxCount = -1;
  for (const [chapterIndex, labels] of labelsByChapter) {
    if (labels.highlightSpans.length > climaxCount) {
      climaxCount = labels.highlightSpans.length;
      climaxChapter = chapterIndex;
    }
  }
  if (climaxChapter >= 0 && climaxCount > 0) {
    const spans = labelsByChapter.get(climaxChapter)!.highlightSpans;
    const longest = spans.reduce((a, b) =>
      b.charEnd - b.charStart > a.charEnd - a.charStart ? b : a,
    );
    climaxSample = {
      label: `高潮对照 · ${chapterLabel(climaxChapter)}（爽点段峰值章）`,
      text: derived
        .slice(longest.charStart, longest.charEnd)
        .slice(0, DECON_P4_STYLE_SAMPLE_CHAR_CAP),
    };
  }

  const budgetAfterClimax = Math.max(
    0,
    DECON_P4_STYLE_SAMPLES_TOTAL_CAP - (climaxSample?.text.length ?? 0),
  );
  const buckets = resolveStyleBuckets(chapters, arcs);
  const candidatesByBucket: DeconStyleSample[][] = [];
  for (const arc of buckets) {
    const inArc = chapters.filter((c) => c.index >= arc.fromChapter && c.index <= arc.toChapter);
    if (inArc.length === 0) continue;
    const picks =
      buckets.length <= 4
        ? [inArc[0]!, inArc[Math.floor((inArc.length - 1) / 2)]!, inArc[inArc.length - 1]!]
        : [inArc[Math.floor((inArc.length - 1) / 2)]!, inArc[inArc.length - 1]!];
    const seen = new Set<number>();
    const list: DeconStyleSample[] = [];
    for (const ch of picks) {
      if (seen.has(ch.index)) continue;
      seen.add(ch.index);
      const sampleText = representativeBlockInChapter(
        derived,
        ch,
        blocks,
        rangeByCh.get(ch.index) ?? null,
      );
      if (!sampleText) continue;
      const role = ch === inArc[0] ? '弧首' : ch === inArc.at(-1) ? '弧尾' : '弧中';
      list.push({
        label: `弧 ${arc.fromChapter}-${arc.toChapter} 章 · ${chapterLabel(ch.index)}（${role}）`,
        text: sampleText,
      });
    }
    if (list.length > 0) candidatesByBucket.push(list);
  }

  const picked: DeconStyleSample[] = [];
  let droppedForCap = 0;
  let total = 0;
  const maxPerBucket =
    candidatesByBucket.length > 0
      ? Math.max(
          Math.min(DECON_P4_STYLE_SAMPLE_CHAR_CAP, 600),
          Math.floor(budgetAfterClimax / candidatesByBucket.length),
        )
      : DECON_P4_STYLE_SAMPLE_CHAR_CAP;

  const push = (sample: DeconStyleSample, capChars = DECON_P4_STYLE_SAMPLE_CHAR_CAP): boolean => {
    const clipped = sample.text.slice(0, capChars);
    if (total + clipped.length > budgetAfterClimax) {
      droppedForCap += 1;
      return false;
    }
    total += clipped.length;
    picked.push({ label: sample.label, text: clipped });
    return true;
  };

  for (const list of candidatesByBucket) {
    push(list[0]!, Math.min(DECON_P4_STYLE_SAMPLE_CHAR_CAP, maxPerBucket));
  }
  for (const list of candidatesByBucket) {
    for (let i = 1; i < list.length; i += 1) {
      push(list[i]!, DECON_P4_STYLE_SAMPLE_CHAR_CAP);
    }
  }
  if (climaxSample !== null) picked.push(climaxSample);
  return { samples: picked, droppedForCap };
}
