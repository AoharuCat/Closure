/**
 * Wave 19A + Wave 21A: Barrel re-exporting L2–L4 Hybrid AI Prose Judge, Bounded Revision,
 * and EP22 Complete 3-Sense Unit Review Window slicing helper.
 */

import {
  alignExcerptToCompleteRhythmUnit,
  formatTextAsTypographicSkeleton,
  type AlignedRhythmUnitExcerpt,
} from '../lint/screenwritingProseScales';

export {
  alignExcerptToCompleteRhythmUnit,
  formatTextAsTypographicSkeleton,
  type AlignedRhythmUnitExcerpt,
};

/**
 * EP22 local excerpt review slicer for blind prose judges:
 * snaps any raw `[startOffset, endOffset]` window outward to complete 3-sense unit
 * (`开始感→进展感→结束感`) boundaries so judges never score half-sliced fragments.
 */
export function extractCompleteReviewExcerpt(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxChars?: number,
): AlignedRhythmUnitExcerpt {
  return alignExcerptToCompleteRhythmUnit(fullText, startOffset, endOffset, maxChars);
}

export * from './judgeRouting';
export * from './negativeMicroProbe';
export * from './pairwiseBradleyTerry';
export * from './boundedProseRevision';
