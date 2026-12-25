/**
 * L1 Deterministic Screenwriting Prose Scales (0-LLM, Non-Judgmental)
 *
 * Single-source Rust kernel via `@closure/native-core`.
 */

import {
  alignExcerptToCompleteRhythmUnitNative,
  computeScreenwritingProseScalesNative,
  hasConcretePhysicalActionNative,
  type AlignedRhythmUnitExcerpt,
  type ClauseNodeWaveProfile,
  type DialogueDescClusterProfile,
  type DialogueLengthAsymmetryShiftMetrics,
  type EmotionalPunctuationDensityMetrics,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesReport,
  type TriadBalanceShares,
} from '@closure/native-core';
import { formatTextAsTypographicSkeleton } from '@closure/shared-contracts';

export {
  formatTextAsTypographicSkeleton,
  type LightSourceProjectionProfile,
  type TriadBalanceShares,
  type DialogueDescClusterProfile,
  type DialogueLengthAsymmetryShiftMetrics,
  type ClauseNodeWaveProfile,
  type EmotionalPunctuationDensityMetrics,
  type AlignedRhythmUnitExcerpt,
  type ScreenwritingProseScalesReport,
};

export type LightSourceDistribution = LightSourceProjectionProfile['distribution'];
export type LightSourceIntensity = LightSourceProjectionProfile['intensity'];
export type LightSourceParagraphEndingTendency =
  LightSourceProjectionProfile['paragraphEndingTendency'];
export type LightSourcePrimaryOrientation = LightSourceProjectionProfile['primaryOrientation'];

export interface ScreenwritingProseScalesOptions {
  knownCharacterNames?: readonly string[];
  language?: 'zh' | 'en';
  expressionLight?:
    | 'popular_clarity'
    | 'dramatic_immersion'
    | 'literary_resonance'
    | 'steady_cool'
    | 'custom';
  cadenceProjection?: 'steady_cool' | 'dynamic_surge';
}

/** True when text contains at least one concrete physical action verb (single-source Rust kernel). */
export function hasConcretePhysicalAction(text: string): boolean {
  return hasConcretePhysicalActionNative(text);
}

/** EP22 Complete 3-Sense Unit Review Window (`开始感 → 进展感 → 结束感`), respecting scene breaks & `maxChars`. */
export function alignExcerptToCompleteRhythmUnit(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxChars = 2400,
): AlignedRhythmUnitExcerpt {
  return alignExcerptToCompleteRhythmUnitNative(fullText, startOffset, endOffset, maxChars);
}

/** Pure deterministic 0-LLM screenwriting prose scale analyzer (Rust single-source kernel). */
export function computeScreenwritingProseScales(
  text: string,
  options: ScreenwritingProseScalesOptions = {},
): ScreenwritingProseScalesReport {
  return computeScreenwritingProseScalesNative(text, {
    knownCharacterNames: options.knownCharacterNames ? [...options.knownCharacterNames] : undefined,
    language: options.language,
    expressionLight: options.expressionLight,
    cadenceProjection: options.cadenceProjection,
  });
}
