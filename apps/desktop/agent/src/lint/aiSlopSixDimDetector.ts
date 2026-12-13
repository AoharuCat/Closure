/**
 * 0-LLM 6-Dimension Quantitative AI-Slop Detector (`aiSlopSixDimDetector.ts`)
 *
 * Pure deterministic static analysis for Chinese/multilingual fiction prose.
 * Measures 6 orthogonal dimensions without any LLM calls and maps findings
 * back to stable paragraph anchors (`P1..PN`) and `LintIssue` projections:
 *
 *   1. `clicheDensity`      — High-frequency AI cliché & stock transition density
 *   2. `parallelismOverload`— Tricolon / parallel structure & "不是……而是……" overload
 *   3. `abstractAdjectives` — Abstract emotion/modifier stacking without concrete action
 *   4. `sentenceEntropy`    — Sentence-length uniformity / mechanical rhythm stiffness
 *   5. `preachyEnding`      — Moralizing / trailer-style summary sentences at paragraph ends
 *   6. `dialogueTagMonotony`— Repetitive dialogue attribution verbs & stock tag patterns
 *
 * Notice: Anti-dogmatic philosophy — signals highlight high-density mechanical patterns
 * for author/reviewer attention; they never claim an "AI probability %" or forbid
 * intentional stylistic choices.
 */

import type { LintIssue } from '@closure/shared-contracts';
import {
  computeLiteraryStylometrics,
  type LiteraryStylometricsReport,
} from './literaryStylometrics';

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

export const AI_SLOP_SIX_DIMENSIONS = [
  'clicheDensity',
  'parallelismOverload',
  'abstractAdjectives',
  'sentenceEntropy',
  'preachyEnding',
  'dialogueTagMonotony',
] as const;

export type AiSlopDimensionId = (typeof AI_SLOP_SIX_DIMENSIONS)[number];

export interface AiSlopDimensionScore {
  dimension: AiSlopDimensionId;
  label: string;
  /** 0..100 normalized pressure score (higher = stronger mechanical signal). */
  score: number;
  level: 'ok' | 'low' | 'medium' | 'high';
  hits: number;
  perKilo: number;
  samples: string[];
  paragraphIds: string[];
}

export interface AiSlopParagraphSpan {
  paragraphId: string;
  paragraphIndex: number;
  start: number;
  end: number;
  line: number;
  text: string;
}

export interface CrossChapterEightGramReport {
  checked: boolean;
  overlapRatio: number;
  matchedGrams: number;
  totalCurrentGrams: number;
  samplePhrases: string[];
}

export interface PseudoTransitionHit {
  paragraphId: string;
  line: number;
  matchedPhrase: string;
  rewriteHint: string;
}

export interface PseudoTransitionFormulaReport {
  detected: boolean;
  hits: PseudoTransitionHit[];
  paragraphIds: string[];
  samples: string[];
}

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
  /** Wave 19A L1 deterministic literary stylometrics probe (0-LLM). */
  literaryStylometrics?: LiteraryStylometricsReport;
  /** Wave 21A EP22 deterministic pseudo-transition formula filter (0-LLM). */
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

const CLICHE_PATTERNS: readonly RegExp[] = [
  /空气仿佛凝固/g,
  /时间仿佛静止/g,
  /死一般的寂静/g,
  /眼中闪过一丝/g,
  /眼底闪过一抹/g,
  /唇角勾起一抹/g,
  /嘴角勾起一抹/g,
  /瞳孔猛地一缩/g,
  /倒吸一口凉气/g,
  /如遭雷击/g,
  /五味杂陈/g,
  /百感交集/g,
  /掀起了惊涛骇浪/g,
  /命运的齿轮/g,
  /空气中弥漫着/g,
  /一阵寒意从脚底/g,
  /不由自主地/g,
  /仿佛在诉说着/g,
  /无声地诉说着/g,
  /这一刻，/g,
];

const PARALLELISM_PATTERNS: readonly RegExp[] = [
  /不是[^，。！？\n]{1,24}，而是[^，。！？\n]{1,24}/g,
  /既[^，。！？\n]{1,18}，又[^，。！？\n]{1,18}，(?:更|还)[^，。！？\n]{1,18}/g,
  /没有[^，。！？\n]{1,14}，没有[^，。！？\n]{1,14}，(?:只有|也没有)[^，。！？\n]{1,18}/g,
  /有的[^，。！？\n]{1,14}，有的[^，。！？\n]{1,14}，有的[^，。！？\n]{1,14}/g,
  /仿佛[^，。！？\n]{1,16}，又仿佛[^，。！？\n]{1,16}/g,
  /一[边面][^，。！？\n]{1,16}，一[边面][^，。！？\n]{1,16}/g,
];

const ABSTRACT_ADJECTIVE_PATTERNS: readonly RegExp[] = [
  /难以言喻/g,
  /无法形容/g,
  /不可名状/g,
  /莫名的(?:情绪|感觉|悸动|压迫|哀伤|恐惧)/g,
  /复杂的情绪/g,
  /深深地(?:震撼|触动|烙印|刺痛)/g,
  /无比(?:震撼|震惊|沉重|压抑|复杂|荒诞)/g,
  /极致的(?:压迫|冷静|温柔|恐惧|痛苦)/g,
  /一种说不清道不明的/g,
  /某种无形的(?:力量|压力|契约|枷锁)/g,
  /深沉而(?:压抑|克制|冰冷|复杂)/g,
  /淡淡的(?:忧伤|笑意|寒意|哀愁|疏离)/g,
];

const PREACHY_ENDING_PATTERNS: readonly RegExp[] = [
  /(?:然而|但是|可是)?[^。！？\n]{0,20}(?:一切才刚刚开始|真正的考验才刚刚开始|风暴才刚刚拉开序幕|序幕才刚刚拉开)[。！]?$/,
  /(?:他|她|他们|众人)并不知道[，,][^。！？\n]{4,40}[。！]?$/,
  /(?:殊不知|却不知)[，,][^。！？\n]{4,40}[。！]?$/,
  /(?:也许|或许|原来)[，,]?(?:这就是|这正是)[^。！？\n]{4,36}(?:代价|命运|成长|意义|真相)[。！]?$/,
  /这一刻[^。！？\n]{2,32}(?:彻底明白|终于懂得|注定改变)[。！]?$/,
  /属于[^。！？\n]{1,16}的(?:时代|篇章|故事|命运)[^。！？\n]{0,16}(?:开始了|落下了帷幕|就此改写)[。！]?$/,
];

const PSEUDO_TRANSITION_PATTERNS: readonly RegExp[] = [
  /气氛(?:陡然|骤然|瞬间|一下子|顿时|一时|忽然|突然)(?:一变|凝固|凝重|剑拔弩张|紧张起来|僵住|沉了下来|冷了下来|压抑起来)/g,
  /场中气氛(?:骤然|陡然|瞬间|顿时|一时)(?:一变|凝重|紧张|剑拔弩张|凝固)/g,
  /空气(?:仿佛|似乎|瞬间|顿时|一下子)(?:凝固|凝滞|静止|沉重|结冰|焦灼)(?:了)?/g,
  /四周(?:瞬间|顿时|一下子)(?:安静下来|寂静下来|鸦雀无声|气氛凝重)/g,
  /场面(?:一度|瞬间|顿时|陡然)(?:失控|陷入僵局|陷入死寂|变得紧张|剑拔弩张)/g,
  /局势(?:陡然|骤然|瞬间|顿时)(?:逆转|紧张起来|一变)/g,
  /剑拔弩张的气氛(?:瞬间|顿时|迅速)?(?:蔓延|笼罩|弥漫)/g,
  /\bthe (?:atmosphere|air) (?:suddenly |instantly )?(?:shifted|changed|froze|grew (?:tense|heavy|thick)|seemed to freeze)\b/gi,
];

const EP22_PSEUDO_TRANSITION_HINT =
  '删去旁白式伪进展宣告，改用 EP22 三感范式之一：①三要素切入（借环境声/路人动作立情景空出主角位）；②强情绪砸场（用精准踩拍的强台词或具体动作直接掀开转折）；③定论吐槽做结（以斩钉截铁金句或犀利吐槽自然切段）。';

/** EP22 0-LLM filter detecting formulaic pseudo-progression narrator transitions. */
export function detectPseudoTransitionFormulas(
  text: string,
  options?: { ignoreTerms?: readonly string[]; respectDialogueMask?: boolean },
): PseudoTransitionFormulaReport {
  const paragraphs = splitNumberedParagraphs(text);
  const ignoreSet = new Set((options?.ignoreTerms ?? []).map((t) => t.trim()).filter(Boolean));
  const respectDialogueMask = options?.respectDialogueMask ?? true;
  const hits: PseudoTransitionHit[] = [],
    paragraphIds: string[] = [],
    samples: string[] = [];
  const seenPids = new Set<string>(),
    seenSamples = new Set<string>();
  for (const para of paragraphs) {
    const target = respectDialogueMask ? stripDialogueQuotesForNarrative(para.text) : para.text;
    for (const pat of PSEUDO_TRANSITION_PATTERNS) {
      const re = new RegExp(pat.source, pat.flags);
      for (let m = re.exec(target); m !== null; m = re.exec(target)) {
        const phrase = m[0]!.trim();
        if (!phrase || matchesIgnored(phrase, ignoreSet)) continue;
        hits.push({
          paragraphId: para.paragraphId,
          line: para.line,
          matchedPhrase: phrase,
          rewriteHint: EP22_PSEUDO_TRANSITION_HINT,
        });
        if (!seenPids.has(para.paragraphId)) {
          seenPids.add(para.paragraphId);
          paragraphIds.push(para.paragraphId);
        }
        if (!seenSamples.has(phrase) && samples.length < 5) {
          seenSamples.add(phrase);
          samples.push(phrase);
        }
      }
    }
  }
  return { detected: hits.length > 0, hits, paragraphIds, samples };
}

const DIALOGUE_TAG_PATTERN =
  /(?:[”」』])\s*[^，。！？\n]{0,12}?(说道|问道|答道|笑道|冷笑道|淡声道|沉声道|轻声道|低声道|开口道|缓缓道|淡淡地说|冷冷地说|轻声说|低声说|说道：|问道：)/g;

const DIMENSION_META: Record<AiSlopDimensionId, { label: string; ruleId: string; weight: number }> =
  {
    clicheDensity: {
      label: '高频AI套话密度',
      ruleId: 'closure.slop6.cliche-density',
      weight: 0.24,
    },
    parallelismOverload: {
      label: '排比与三段式过载',
      ruleId: 'closure.slop6.parallelism-overload',
      weight: 0.16,
    },
    abstractAdjectives: {
      label: '抽象形容词与情绪贴签堆砌',
      ruleId: 'closure.slop6.abstract-adjectives',
      weight: 0.18,
    },
    sentenceEntropy: {
      label: '句长熵与节奏板结度',
      ruleId: 'closure.slop6.sentence-entropy',
      weight: 0.16,
    },
    preachyEnding: {
      label: '说教总结与预告尾句',
      ruleId: 'closure.slop6.preachy-ending',
      weight: 0.14,
    },
    dialogueTagMonotony: {
      label: '对话标签单调度',
      ruleId: 'closure.slop6.dialogue-tag-monotony',
      weight: 0.12,
    },
  };

export function splitNumberedParagraphs(text: string): AiSlopParagraphSpan[] {
  const spans: AiSlopParagraphSpan[] = [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let offset = 0;
  let paragraphIndex = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      paragraphIndex += 1;
      spans.push({
        paragraphId: `P${paragraphIndex}`,
        paragraphIndex,
        start: offset,
        end: offset + rawLine.length,
        line: i + 1,
        text: rawLine,
      });
    }
    offset += rawLine.length + 1;
  }
  return spans;
}

function stripDialogueQuotesForNarrative(text: string): string {
  return text
    .replace(/“[^”\n]*”/g, (m) => ' '.repeat(m.length))
    .replace(/「[^」\n]*」/g, (m) => ' '.repeat(m.length))
    .replace(/『[^』\n]*』/g, (m) => ' '.repeat(m.length));
}

function countVisibleChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function scoreToLevel(score: number): 'ok' | 'low' | 'medium' | 'high' {
  if (score >= 70) return 'high';
  if (score >= 45) return 'medium';
  if (score >= 22) return 'low';
  return 'ok';
}

function matchesIgnored(snippet: string, ignoreSet: ReadonlySet<string>): boolean {
  for (const term of ignoreSet) {
    if (term.length >= 2 && snippet.includes(term)) return true;
  }
  return false;
}

function collectPatternHits(
  paragraphs: readonly AiSlopParagraphSpan[],
  patterns: readonly RegExp[],
  opts: {
    ignoreSet: ReadonlySet<string>;
    respectDialogueMask: boolean;
    matchTailOnly?: boolean;
  },
): {
  hits: number;
  samples: string[];
  paragraphIds: string[];
  firstMatch?: { line: number; text: string; snippet: string };
} {
  let hits = 0;
  const samples: string[] = [];
  const seenSamples = new Set<string>();
  const paragraphIds: string[] = [];
  const seenParagraphs = new Set<string>();
  let firstMatch: { line: number; text: string; snippet: string } | undefined;

  for (const para of paragraphs) {
    const target = opts.matchTailOnly
      ? para.text.trim()
      : opts.respectDialogueMask
        ? stripDialogueQuotesForNarrative(para.text)
        : para.text;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      const re = new RegExp(pattern.source, pattern.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(target)) !== null) {
        const snippet = m[0]!.trim();
        if (!snippet || matchesIgnored(snippet, opts.ignoreSet)) {
          if (!re.global) break;
          continue;
        }
        hits += 1;
        if (!firstMatch) {
          firstMatch = { line: para.line, text: para.text, snippet };
        }
        if (!seenParagraphs.has(para.paragraphId)) {
          seenParagraphs.add(para.paragraphId);
          paragraphIds.push(para.paragraphId);
        }
        const shortSample = snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet;
        if (!seenSamples.has(shortSample) && samples.length < 5) {
          seenSamples.add(shortSample);
          samples.push(shortSample);
        }
        if (!re.global) break;
      }
    }
  }

  return { hits, samples, paragraphIds, firstMatch };
}

/**
 * Compute Shannon entropy & coefficient of variation of sentence lengths.
 * Monotonous, uniformly-sized sentences (typical AI cadence) produce low CV & low entropy.
 */
function analyzeSentenceEntropy(paragraphs: readonly AiSlopParagraphSpan[]): {
  score: number;
  hits: number;
  samples: string[];
  paragraphIds: string[];
  firstLine: number;
} {
  const sentences: Array<{ len: number; paragraphId: string; line: number; text: string }> = [];
  for (const para of paragraphs) {
    const parts = para.text
      .split(/[。！？!?]+/)
      .map((s) => s.replace(/\s+/g, ''))
      .filter((s) => s.length >= 4);
    for (const s of parts) {
      sentences.push({ len: s.length, paragraphId: para.paragraphId, line: para.line, text: s });
    }
  }

  if (sentences.length < 6) {
    return { score: 0, hits: 0, samples: [], paragraphIds: [], firstLine: 1 };
  }

  const lengths = sentences.map((s) => s.len);
  const mean = lengths.reduce((sum, n) => sum + n, 0) / lengths.length;
  const variance = lengths.reduce((sum, n) => sum + (n - mean) ** 2, 0) / lengths.length;
  const stdDev = Math.sqrt(variance);
  const cv = mean > 0 ? stdDev / mean : 0;

  // Bucketed Shannon entropy over 6 length bins (bits, max ~2.585)
  const bins = [0, 0, 0, 0, 0, 0];
  for (const len of lengths) {
    if (len < 10) bins[0]! += 1;
    else if (len < 18) bins[1]! += 1;
    else if (len < 28) bins[2]! += 1;
    else if (len < 40) bins[3]! += 1;
    else if (len < 56) bins[4]! += 1;
    else bins[5]! += 1;
  }
  let entropy = 0;
  for (const count of bins) {
    if (count > 0) {
      const p = count / lengths.length;
      entropy -= p * Math.log2(p);
    }
  }
  const normalizedEntropy = entropy / Math.log2(bins.length); // 0..1

  // Detect runs of >= 4 consecutive sentences with near-identical length (within ±4 chars)
  const monotonousRuns: Array<{ paragraphId: string; line: number; sample: string }> = [];
  let runStart = 0;
  for (let i = 1; i <= sentences.length; i += 1) {
    const prev = sentences[i - 1]!;
    const curr = sentences[i];
    if (curr && Math.abs(curr.len - prev.len) <= 4) {
      continue;
    }
    const runLen = i - runStart;
    if (runLen >= 4) {
      const head = sentences[runStart]!;
      monotonousRuns.push({
        paragraphId: head.paragraphId,
        line: head.line,
        sample: `连续 ${runLen} 句字长齐整（约 ${Math.round(head.len)} 字）`,
      });
    }
    runStart = i;
  }

  // Healthy fiction prose typically has CV >= 0.45 and normalizedEntropy >= 0.70
  const cvPenalty = cv < 0.42 ? ((0.42 - cv) / 0.42) * 55 : 0;
  const entropyPenalty = normalizedEntropy < 0.68 ? ((0.68 - normalizedEntropy) / 0.68) * 35 : 0;
  const runPenalty = Math.min(30, monotonousRuns.length * 14);
  const score = clampScore(cvPenalty + entropyPenalty + runPenalty);

  const paragraphIds = [...new Set(monotonousRuns.map((r) => r.paragraphId))];
  const samples = [
    ...(score >= 22
      ? [`句长变异系数 CV=${cv.toFixed(2)}，熵=${normalizedEntropy.toFixed(2)}`]
      : []),
    ...monotonousRuns.slice(0, 3).map((r) => r.sample),
  ];

  return {
    score,
    hits: monotonousRuns.length + (cv < 0.3 ? 1 : 0),
    samples,
    paragraphIds,
    firstLine: monotonousRuns[0]?.line ?? paragraphs[0]?.line ?? 1,
  };
}

function analyzeDialogueTagMonotony(paragraphs: readonly AiSlopParagraphSpan[]): {
  score: number;
  hits: number;
  samples: string[];
  paragraphIds: string[];
  firstLine: number;
} {
  const tagCounts = new Map<string, number>();
  const tagParagraphs = new Map<string, string[]>();
  let totalTags = 0;
  let firstLine = 1;

  for (const para of paragraphs) {
    DIALOGUE_TAG_PATTERN.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DIALOGUE_TAG_PATTERN.exec(para.text)) !== null) {
      const tag = (m[1] ?? m[0]!).replace(/：$/, '');
      if (totalTags === 0) firstLine = para.line;
      totalTags += 1;
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      const list = tagParagraphs.get(tag) ?? [];
      if (!list.includes(para.paragraphId)) list.push(para.paragraphId);
      tagParagraphs.set(tag, list);
    }
  }

  if (totalTags < 3) {
    return { score: 0, hits: 0, samples: [], paragraphIds: [], firstLine };
  }

  const sorted = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]);
  const [topTag, topCount] = sorted[0]!;
  const dominanceRatio = topCount / totalTags;
  const uniqueRatio = tagCounts.size / totalTags;

  // High dominance of a single speech tag across >= 3 dialogues indicates monotony
  const dominancePenalty = dominanceRatio > 0.55 ? ((dominanceRatio - 0.55) / 0.45) * 65 : 0;
  const repetitionBonus = topCount >= 4 ? Math.min(35, (topCount - 3) * 10) : 0;
  const lowDiversityPenalty = uniqueRatio < 0.4 ? 15 : 0;
  const score = clampScore(dominancePenalty + repetitionBonus + lowDiversityPenalty);

  const samples =
    score >= 22
      ? sorted.slice(0, 3).map(([tag, count]) => `「${tag}」重复 ${count}/${totalTags} 次`)
      : [];

  return {
    score,
    hits: score >= 22 ? topCount : 0,
    samples,
    paragraphIds: score >= 22 ? (tagParagraphs.get(topTag) ?? []) : [],
    firstLine,
  };
}

/**
 * Run deterministic 0-LLM 6-dimension AI slop analysis on chapter prose.
 */
export function scanSixDimAiSlop(
  text: string,
  options: AiSlopScanOptions = {},
): AiSlopSixDimReport {
  const chapterId = options.chapterId ?? 'chapter';
  const ignoreSet = new Set((options.ignoreTerms ?? []).map((t) => t.trim()).filter(Boolean));
  const respectDialogueMask = options.respectDialogueMask ?? true;
  const paragraphs = splitNumberedParagraphs(text);
  const visibleChars = countVisibleChars(text);
  const kilo = Math.max(0.25, visibleChars / 1000);

  const cliche = collectPatternHits(paragraphs, CLICHE_PATTERNS, {
    ignoreSet,
    respectDialogueMask,
  });
  const clichePerKilo = Number((cliche.hits / kilo).toFixed(2));
  const clicheScore = clampScore(clichePerKilo * 18);

  const parallel = collectPatternHits(paragraphs, PARALLELISM_PATTERNS, {
    ignoreSet,
    respectDialogueMask,
  });
  const parallelPerKilo = Number((parallel.hits / kilo).toFixed(2));
  const parallelScore = clampScore(parallelPerKilo * 24);

  const abstract = collectPatternHits(paragraphs, ABSTRACT_ADJECTIVE_PATTERNS, {
    ignoreSet,
    respectDialogueMask,
  });
  const abstractPerKilo = Number((abstract.hits / kilo).toFixed(2));
  const abstractScore = clampScore(abstractPerKilo * 20);

  const entropy = analyzeSentenceEntropy(paragraphs);
  const entropyPerKilo = Number((entropy.hits / kilo).toFixed(2));

  const preachy = collectPatternHits(paragraphs, PREACHY_ENDING_PATTERNS, {
    ignoreSet,
    respectDialogueMask: false,
    matchTailOnly: true,
  });
  const preachyPerKilo = Number((preachy.hits / kilo).toFixed(2));
  const preachyScore = clampScore(preachy.hits * 28);

  const dialogue = analyzeDialogueTagMonotony(paragraphs);
  const dialoguePerKilo = Number((dialogue.hits / kilo).toFixed(2));

  const dimensions: Record<AiSlopDimensionId, AiSlopDimensionScore> = {
    clicheDensity: {
      dimension: 'clicheDensity',
      label: DIMENSION_META.clicheDensity.label,
      score: clicheScore,
      level: scoreToLevel(clicheScore),
      hits: cliche.hits,
      perKilo: clichePerKilo,
      samples: cliche.samples,
      paragraphIds: cliche.paragraphIds,
    },
    parallelismOverload: {
      dimension: 'parallelismOverload',
      label: DIMENSION_META.parallelismOverload.label,
      score: parallelScore,
      level: scoreToLevel(parallelScore),
      hits: parallel.hits,
      perKilo: parallelPerKilo,
      samples: parallel.samples,
      paragraphIds: parallel.paragraphIds,
    },
    abstractAdjectives: {
      dimension: 'abstractAdjectives',
      label: DIMENSION_META.abstractAdjectives.label,
      score: abstractScore,
      level: scoreToLevel(abstractScore),
      hits: abstract.hits,
      perKilo: abstractPerKilo,
      samples: abstract.samples,
      paragraphIds: abstract.paragraphIds,
    },
    sentenceEntropy: {
      dimension: 'sentenceEntropy',
      label: DIMENSION_META.sentenceEntropy.label,
      score: entropy.score,
      level: scoreToLevel(entropy.score),
      hits: entropy.hits,
      perKilo: entropyPerKilo,
      samples: entropy.samples,
      paragraphIds: entropy.paragraphIds,
    },
    preachyEnding: {
      dimension: 'preachyEnding',
      label: DIMENSION_META.preachyEnding.label,
      score: preachyScore,
      level: scoreToLevel(preachyScore),
      hits: preachy.hits,
      perKilo: preachyPerKilo,
      samples: preachy.samples,
      paragraphIds: preachy.paragraphIds,
    },
    dialogueTagMonotony: {
      dimension: 'dialogueTagMonotony',
      label: DIMENSION_META.dialogueTagMonotony.label,
      score: dialogue.score,
      level: scoreToLevel(dialogue.score),
      hits: dialogue.hits,
      perKilo: dialoguePerKilo,
      samples: dialogue.samples,
      paragraphIds: dialogue.paragraphIds,
    },
  };

  let weighted = 0;
  for (const id of AI_SLOP_SIX_DIMENSIONS) {
    weighted += dimensions[id].score * DIMENSION_META[id].weight;
  }
  const overallScore = clampScore(weighted);
  const severity: AiSlopSixDimReport['severity'] =
    overallScore >= 65
      ? 'high'
      : overallScore >= 40
        ? 'elevated'
        : overallScore >= 20
          ? 'watch'
          : 'clean';

  const flaggedSet = new Set<string>();
  const lintIssues: LintIssue[] = [];

  const firstLines: Record<AiSlopDimensionId, number> = {
    clicheDensity: cliche.firstMatch?.line ?? 1,
    parallelismOverload: parallel.firstMatch?.line ?? 1,
    abstractAdjectives: abstract.firstMatch?.line ?? 1,
    sentenceEntropy: entropy.firstLine,
    preachyEnding: preachy.firstMatch?.line ?? 1,
    dialogueTagMonotony: dialogue.firstLine,
  };

  for (const id of AI_SLOP_SIX_DIMENSIONS) {
    const dim = dimensions[id];
    if (dim.level === 'ok') continue;
    for (const pid of dim.paragraphIds) flaggedSet.add(pid);
    const line = firstLines[id];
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

  const literaryStylometrics = computeLiteraryStylometrics(text, {
    ignoreTerms: options.ignoreTerms,
    respectDialogueMask,
  });
  const pseudoTransitionFormula = detectPseudoTransitionFormulas(text, {
    ignoreTerms: options.ignoreTerms,
    respectDialogueMask,
  });
  if (pseudoTransitionFormula.detected) {
    for (const pid of pseudoTransitionFormula.paragraphIds) flaggedSet.add(pid);
    const firstHit = pseudoTransitionFormula.hits[0]!;
    lintIssues.push({
      ruleId: 'closure.slop6.pseudo-transition-formula',
      namespace: 'closure.slop6',
      title: '伪进展套话旁白',
      level: pseudoTransitionFormula.hits.length >= 2 ? 'medium' : 'low',
      review: 'agent',
      fixability: 'manual',
      chapterId,
      line: firstHit.line,
      column: 1,
      endLine: firstHit.line,
      endColumn: Math.max(1, firstHit.matchedPhrase.length),
      match: firstHit.matchedPhrase,
      detail: `命中 ${pseudoTransitionFormula.hits.length} 处伪进展转场（${pseudoTransitionFormula.samples.join('、')}）——${firstHit.rewriteHint}`,
      context: { before: '', current: firstHit.matchedPhrase, after: '' },
    });
  }

  return {
    chapterId,
    visibleChars,
    paragraphCount: paragraphs.length,
    overallScore,
    severity,
    dimensions,
    flaggedParagraphIds: [...flaggedSet],
    lintIssues,
    literaryStylometrics,
    pseudoTransitionFormula,
    ...(options.previousChapterText
      ? (() => {
          const cross = computeCrossChapterEightGramOverlap(text, options.previousChapterText);
          if (cross.overlapRatio >= 0.08 && cross.matchedGrams >= 2) {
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
          return { crossChapterEightGram: cross };
        })()
      : {}),
  };
}

export function computeCrossChapterEightGramOverlap(
  currentText: string,
  previousChapterText: string,
): CrossChapterEightGramReport {
  const clean = (s: string) =>
    s
      .replace(/[\s\u3000]+/g, '')
      .replace(/[“”"'‘’「」『』《》〈〉（）()【】\[\]，。！？、；：,.!?;:…—\-]/g, '');
  const prev = clean(previousChapterText);
  const curr = clean(currentText);
  if (prev.length < 8 || curr.length < 8) {
    return {
      checked: true,
      overlapRatio: 0,
      matchedGrams: 0,
      totalCurrentGrams: 0,
      samplePhrases: [],
    };
  }
  const prevSet = new Set<string>();
  for (let i = 0; i <= prev.length - 8; i += 1) {
    prevSet.add(prev.slice(i, i + 8));
  }
  let matchedGrams = 0;
  const totalCurrentGrams = curr.length - 7;
  const samplePhrases: string[] = [];
  const seenSamples = new Set<string>();
  for (let i = 0; i <= curr.length - 8; i += 1) {
    const gram = curr.slice(i, i + 8);
    if (prevSet.has(gram)) {
      matchedGrams += 1;
      if (!seenSamples.has(gram) && samplePhrases.length < 5) {
        seenSamples.add(gram);
        samplePhrases.push(gram);
      }
    }
  }
  return {
    checked: true,
    overlapRatio: totalCurrentGrams > 0 ? Number((matchedGrams / totalCurrentGrams).toFixed(4)) : 0,
    matchedGrams,
    totalCurrentGrams,
    samplePhrases,
  };
}
