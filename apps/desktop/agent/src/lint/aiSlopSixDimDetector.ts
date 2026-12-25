/**
 * 0-LLM 6-Dimension Quantitative AI-Slop Detector (`aiSlopSixDimDetector.ts`)
 *
 * Single-source fused Rust kernel via `@closure/native-core:scanProseFullFused`.
 * Projects native findings back into `LintIssue` entries while avoiding duplicate scans.
 */

import {
  computeCrossChapterEightGramOverlapNative,
  detectPseudoTransitionFormulasNative,
  scanProseFullFused,
  splitNumberedParagraphsNative,
  type AiSlopDimensionScore,
  type AiSlopParagraphSpan,
  type CrossChapterEightGramReport,
  type PseudoTransitionFormulaReport,
  type PseudoTransitionHit,
} from '@closure/native-core';
import type { LintIssue } from '@closure/shared-contracts';
import type { LiteraryStylometricsReport } from './literaryStylometrics';

export {
  computeLiteraryStylometrics,
  type SentenceBurstinessMetrics,
  type LexicalDiversityMetrics,
  type ModifierLoadMetrics,
  type ParagraphTailSummaryMetrics,
  type DirectEmotionLabelMetrics,
  type LiteraryArchetypeHint,
  type LiteraryStylometricsReport,
  type LiteraryStylometricsOptions,
} from './literaryStylometrics';

export type {
  AiSlopDimensionScore,
  AiSlopParagraphSpan,
  CrossChapterEightGramReport,
  PseudoTransitionHit,
  PseudoTransitionFormulaReport,
};

export const AI_SLOP_SIX_DIMENSIONS = [
  'clicheDensity',
  'parallelismOverload',
  'abstractAdjectives',
  'sentenceEntropy',
  'preachyEnding',
  'dialogueTagMonotony',
] as const;

export type AiSlopDimensionId = (typeof AI_SLOP_SIX_DIMENSIONS)[number];

export interface AiSlopSixDimReport {
  chapterId: string;
  visibleChars: number;
  paragraphCount: number;
  /** Weighted composite score 0..100 across all 6 dimensions. */
  overallScore: number;
  severity: 'clean' | 'watch' | 'elevated' | 'high';
  dimensions: Record<AiSlopDimensionId, AiSlopDimensionScore>;
  flaggedParagraphIds: string[];
  lintIssues: LintIssue[];
  /** Optional cross-chapter 8-gram repetition check against previous chapter prose. */
  crossChapterEightGram?: CrossChapterEightGramReport;
  /** L1 deterministic literary stylometrics probe (0-LLM). */
  literaryStylometrics?: LiteraryStylometricsReport;
  /** EP22 deterministic pseudo-transition formula filter (0-LLM). */
  pseudoTransitionFormula?: PseudoTransitionFormulaReport;
}

export interface AiSlopScanOptions {
  chapterId?: string;
  ignoreTerms?: readonly string[];
  /** Skip dialogue-only lines for narrative-scoped dimensions (default true). */
  respectDialogueMask?: boolean;
  /** Optional previous chapter text for deterministic cross-chapter 8-gram repetition check. */
  previousChapterText?: string;
}

const DIMENSION_META: Record<AiSlopDimensionId, { ruleId: string }> = {
  clicheDensity: { ruleId: 'closure.slop6.cliche-density' },
  parallelismOverload: { ruleId: 'closure.slop6.parallelism-overload' },
  abstractAdjectives: { ruleId: 'closure.slop6.abstract-adjectives' },
  sentenceEntropy: { ruleId: 'closure.slop6.sentence-entropy' },
  preachyEnding: { ruleId: 'closure.slop6.preachy-ending' },
  dialogueTagMonotony: { ruleId: 'closure.slop6.dialogue-tag-monotony' },
};

export function splitNumberedParagraphs(text: string): AiSlopParagraphSpan[] {
  return splitNumberedParagraphsNative(text);
}

/** EP22 0-LLM filter detecting formulaic pseudo-progression narrator transitions. */
export function detectPseudoTransitionFormulas(
  text: string,
  options?: { ignoreTerms?: readonly string[]; respectDialogueMask?: boolean },
): PseudoTransitionFormulaReport {
  return detectPseudoTransitionFormulasNative(text, {
    ignoreTerms: options?.ignoreTerms ? [...options.ignoreTerms] : undefined,
    respectDialogueMask: options?.respectDialogueMask,
  });
}

export function computeCrossChapterEightGramOverlap(
  currentText: string,
  previousChapterText: string,
): CrossChapterEightGramReport {
  return computeCrossChapterEightGramOverlapNative(currentText, previousChapterText);
}

/**
 * Run deterministic 0-LLM 6-dimension AI slop analysis on chapter prose via single fused Rust scan.
 */
export function scanSixDimAiSlop(
  text: string,
  options: AiSlopScanOptions = {},
): AiSlopSixDimReport {
  const chapterId = options.chapterId ?? 'chapter';
  const fused = scanProseFullFused(text, {
    ignoreTerms: options.ignoreTerms ? [...options.ignoreTerms] : undefined,
    respectDialogueMask: options.respectDialogueMask,
    previousChapterText: options.previousChapterText,
  });

  const lintIssues: LintIssue[] = [];
  for (const id of AI_SLOP_SIX_DIMENSIONS) {
    const dim = fused.dimensions[id];
    if (dim.level === 'ok') continue;
    const line = fused.firstLines[id];
    const sample = dim.samples[0] ?? dim.label;
    lintIssues.push({
      ruleId: DIMENSION_META[id].ruleId,
      namespace: 'closure.slop6',
      title: dim.label,
      level: dim.level,
      review: 'agent',
      fixability: 'manual',
      chapterId,
      line,
      column: 1,
      endLine: line,
      endColumn: Math.max(1, sample.length),
      match: sample,
      detail: `${dim.label}得分 ${dim.score}/100（命中 ${dim.hits} 次，${dim.perKilo}/千字${dim.paragraphIds.length > 0 ? `，段落 ${dim.paragraphIds.slice(0, 6).join('/')}` : ''}）`,
      context: { before: '', current: sample, after: '' },
    });
  }

  if (fused.pseudoTransitionFormula.detected) {
    const firstHit = fused.pseudoTransitionFormula.hits[0]!;
    lintIssues.push({
      ruleId: 'closure.slop6.pseudo-transition-formula',
      namespace: 'closure.slop6',
      title: '伪进展套话旁白',
      level: fused.pseudoTransitionFormula.hits.length >= 2 ? 'medium' : 'low',
      review: 'agent',
      fixability: 'manual',
      chapterId,
      line: firstHit.line,
      column: 1,
      endLine: firstHit.line,
      endColumn: Math.max(1, firstHit.matchedPhrase.length),
      match: firstHit.matchedPhrase,
      detail: `命中 ${fused.pseudoTransitionFormula.hits.length} 处伪进展转场（${fused.pseudoTransitionFormula.samples.join('、')}）——${firstHit.rewriteHint}`,
      context: { before: '', current: firstHit.matchedPhrase, after: '' },
    });
  }

  const cross = fused.crossChapterEightGram;
  if (cross && cross.overlapRatio >= 0.08 && cross.matchedGrams >= 2) {
    lintIssues.push({
      ruleId: 'closure.slop6.cross-chapter-8gram',
      namespace: 'closure.slop6',
      title: '跨章8-gram高重复率',
      level: cross.overlapRatio >= 0.18 ? 'high' : 'medium',
      review: 'agent',
      fixability: 'manual',
      chapterId,
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: Math.max(1, (cross.samplePhrases[0] ?? '8-gram').length),
      match: cross.samplePhrases[0] ?? '跨章8-gram重复',
      detail: `与上一章 8-gram 重复率 ${(cross.overlapRatio * 100).toFixed(1)}%（命中 ${cross.matchedGrams}/${cross.totalCurrentGrams}）`,
      context: { before: '', current: cross.samplePhrases[0] ?? '', after: '' },
    });
  }

  return {
    chapterId,
    visibleChars: fused.visibleChars,
    paragraphCount: fused.paragraphCount,
    overallScore: fused.overallScore,
    severity: fused.severity,
    dimensions: fused.dimensions,
    flaggedParagraphIds: fused.flaggedParagraphIds,
    lintIssues,
    literaryStylometrics: fused.literaryStylometrics,
    pseudoTransitionFormula: fused.pseudoTransitionFormula,
    ...(cross ? { crossChapterEightGram: cross } : {}),
  };
}
