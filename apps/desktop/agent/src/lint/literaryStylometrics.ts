/**
 * L1 Deterministic Computational Stylometrics Probe (0-LLM, Zero Model Bias)
 * (`literaryStylometrics.ts`)
 *
 * Single-source Rust kernel via `@closure/native-core:computeLiteraryStylometricsNative`.
 */

import {
  computeLiteraryStylometricsNative,
  type DirectEmotionLabelMetrics,
  type LexicalDiversityMetrics,
  type LiteraryStylometricsReport,
  type ModifierLoadMetrics,
  type ParagraphTailSummaryMetrics,
  type SentenceBurstinessMetrics,
} from '@closure/native-core';
import {
  computeScreenwritingProseScales,
  type LightSourceDistribution,
  type LightSourceIntensity,
  type LightSourceParagraphEndingTendency,
  type LightSourcePrimaryOrientation,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesOptions,
  type ScreenwritingProseScalesReport,
  type TriadBalanceShares,
} from './screenwritingProseScales';

export {
  computeScreenwritingProseScales,
  type LightSourceDistribution,
  type LightSourceIntensity,
  type LightSourceParagraphEndingTendency,
  type LightSourcePrimaryOrientation,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesOptions,
  type ScreenwritingProseScalesReport,
  type TriadBalanceShares,
  type SentenceBurstinessMetrics,
  type LexicalDiversityMetrics,
  type ModifierLoadMetrics,
  type ParagraphTailSummaryMetrics,
  type DirectEmotionLabelMetrics,
  type LiteraryStylometricsReport,
};

export type LiteraryArchetypeHint = LiteraryStylometricsReport['archetypeHint'];

export interface LiteraryStylometricsOptions {
  ignoreTerms?: readonly string[];
  /** Skip quoted dialogue for narrative-scoped modifier/cliché checks (default true). */
  respectDialogueMask?: boolean;
  /** Optional known character names for close-POV pronoun/name pullback detection. */
  knownCharacterNames?: readonly string[];
  /** Optional author-declared expression light (forwards `steady_cool` exemption to EP18 metrics). */
  expressionLight?: ScreenwritingProseScalesOptions['expressionLight'];
  /** Optional target cadence projection (forwards `steady_cool` exemption to EP18 metrics). */
  cadenceProjection?: ScreenwritingProseScalesOptions['cadenceProjection'];
}

/**
 * L1 确定性计算文体学探针（0-LLM，单源委托 Rust `@closure/native-core`）。
 */
export function computeLiteraryStylometrics(
  text: string,
  options: LiteraryStylometricsOptions = {},
): LiteraryStylometricsReport {
  return computeLiteraryStylometricsNative(text, {
    ignoreTerms: options.ignoreTerms ? [...options.ignoreTerms] : undefined,
    respectDialogueMask: options.respectDialogueMask,
    knownCharacterNames: options.knownCharacterNames ? [...options.knownCharacterNames] : undefined,
    expressionLight: options.expressionLight,
    cadenceProjection: options.cadenceProjection,
  });
}
