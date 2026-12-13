/**
 * Wave 19A: L3 Anchor-Calibrated Dual-Order Pairwise Blind Judge & Bradley-Terry Fitter
 * (`prose/pairwiseBradleyTerry.ts`)
 *
 * Eliminates LLM position bias via A/B + B/A swap, maps pairwise outcomes through an iterative
 * MM Bradley-Terry MLE onto a continuous [0..100] scale (ending 7.5–8.5 Likert collapse),
 * suppresses purple-prose traps via L1 deterministic fusion, and powers multi-variant Opening Arena.
 */

import {
  computeLiteraryStylometrics,
  type LiteraryStylometricsReport,
} from '../lint/aiSlopSixDimDetector';
import { normalizeCreativeJsonEnvelope } from '../nodes/safeJsonRepair';
import { selectCrossFamilyJudgeModel } from './judgeRouting';
import { runNegativeMicroProbe } from './negativeMicroProbe';
import {
  detectProseLanguage,
  getCalibrationAnchors,
  PROSE_ANCHOR_TIER_ORDER,
} from './proseCalibrationAnchors';
import type {
  BradleyTerryComparisonEdge,
  BradleyTerryItemScore,
  CrossFamilyJudgeRoutingInput,
  CrossFamilyJudgeRoutingResult,
  DualOrderPairwiseResult,
  JudgeModelCandidate,
  PairwiseOutcome,
  PairwiseSinglePassResult,
  ProseAnchorTier,
  ProseArenaCandidate,
  ProseArenaRankingResult,
  ProseJudgeLlmRunner,
  ProseJudgeVerdict,
  ProseLanguage,
} from './types';

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function flipOutcome(outcome: PairwiseOutcome): PairwiseOutcome {
  if (outcome === 'A') return 'B';
  if (outcome === 'B') return 'A';
  return 'tie';
}

export function mapScoreToTier(score: number, purpleRisk: number): ProseAnchorTier {
  if (purpleRisk >= 52 && score < 60) return 'D_purple_prose_trap';
  if (score >= 84) return 'S_master_precise';
  if (score >= 70) return 'A_commercial_vivid';
  if (score >= 52) return 'B_competent_plain';
  if (score >= 34) return 'C_ai_fluent_flat';
  return 'D_purple_prose_trap';
}

export function buildDualOrderPairwisePrompt(input: {
  excerptA: string;
  excerptB: string;
  language?: ProseLanguage;
  styleCardContext?: string;
}): { system: string; user: string } {
  const language = input.language ?? detectProseLanguage(input.excerptA + input.excerptB);
  const system =
    language === 'en'
      ? [
          'You are a strict, blind literary prose pairwise judge comparing Passage A vs Passage B.',
          'Judge ONLY on prose craft: concrete sensory precision, varied sentence burstiness, distinct character voice, subtext over telling, and earned dramatic tension.',
          'HARD ANTI-PURPLE-PROSE RULE: NEVER prefer ornate adjective stacking, shimmering clichés, or moralizing paragraph-end summaries (`D_purple_prose_trap`). If one passage relies on faux-poetic purple prose while the other is concrete and restrained, the concrete passage MUST win.',
          'Return strictly one JSON object: {"winner":"A"|"B"|"tie","confidence":0.0-1.0,"purpleProseTrapTriggered":boolean,"rationale":"concise evidence-based reason"}.',
        ].join('\n')
      : [
          '你是严格的盲态文学文笔成对判别裁判，比较【文本 A】与【文本 B】的文笔质量。',
          '仅依据文学硬指标裁决：具体物象与动作精确度、句长突发度与呼吸感、人物对白声线区分度、潜台词克制留白、真实戏剧张力。',
          '【反紫散文硬规则】严禁偏好辞藻华丽堆砌、空洞意象叠加或段尾升华金句（D档紫散文陷阱）。若一篇堆砌华丽形容词而另一篇精确白描克制，精确白描篇必须胜出！',
          '严格输出单个 JSON 对象：{"winner":"A"|"B"|"tie","confidence":0.0-1.0,"purpleProseTrapTriggered":boolean,"rationale":"简明原句证据理由"}。',
        ].join('\n');

  const user = [
    ...(input.styleCardContext?.trim()
      ? [`【参考风格卡（盲评参照）】\n${input.styleCardContext.trim().slice(0, 1600)}`]
      : []),
    `【文本 A】\n${input.excerptA}`,
    `【文本 B】\n${input.excerptB}`,
  ].join('\n\n---\n\n');

  return { system, user };
}

export function parsePairwiseJudgeResponse(raw: string): PairwiseSinglePassResult | null {
  const env = normalizeCreativeJsonEnvelope<Record<string, unknown>>(raw, {
    root: 'object',
    maxChars: 32_000,
  });
  if (!env.ok || !env.value) return null;
  const v = env.value;
  const rawWinner = typeof v.winner === 'string' ? v.winner.trim().toUpperCase() : '';
  const winner: PairwiseOutcome = rawWinner === 'A' ? 'A' : rawWinner === 'B' ? 'B' : 'tie';
  const confidence = clamp(typeof v.confidence === 'number' ? v.confidence : 0.65, 0, 1);
  const rationale = typeof v.rationale === 'string' ? v.rationale.trim() : '';
  const purpleProseTrapTriggered = v.purpleProseTrapTriggered === true;
  return { winner, confidence, rationale, purpleProseTrapTriggered };
}

/**
 * Execute dual-order (A/B + B/A) blind pairwise comparison to eliminate LLM position bias.
 */
export async function runDualOrderPairwiseComparison(input: {
  itemA: { id: string; text: string };
  itemB: { id: string; text: string };
  language?: ProseLanguage;
  styleCardContext?: string;
  llmRunner: ProseJudgeLlmRunner;
  judgeModel?: JudgeModelCandidate | null;
}): Promise<DualOrderPairwiseResult> {
  const language =
    input.language ?? detectProseLanguage(`${input.itemA.text}\n${input.itemB.text}`);

  const forwardPrompt = buildDualOrderPairwisePrompt({
    excerptA: input.itemA.text,
    excerptB: input.itemB.text,
    language,
    styleCardContext: input.styleCardContext,
  });
  const reversedPrompt = buildDualOrderPairwisePrompt({
    excerptA: input.itemB.text,
    excerptB: input.itemA.text,
    language,
    styleCardContext: input.styleCardContext,
  });

  const [forwardRaw, reversedRaw] = await Promise.all([
    input.llmRunner({
      system: forwardPrompt.system,
      user: forwardPrompt.user,
      model: input.judgeModel ?? null,
      purpose: 'l3_pairwise',
      temperature: 0.05,
    }),
    input.llmRunner({
      system: reversedPrompt.system,
      user: reversedPrompt.user,
      model: input.judgeModel ?? null,
      purpose: 'l3_pairwise',
      temperature: 0.05,
    }),
  ]);

  const forwardParsed = parsePairwiseJudgeResponse(forwardRaw) ?? {
    winner: 'tie' as PairwiseOutcome,
    confidence: 0,
    rationale: 'forward-parse-fallback',
  };
  const reversedParsedRaw = parsePairwiseJudgeResponse(reversedRaw) ?? {
    winner: 'tie' as PairwiseOutcome,
    confidence: 0,
    rationale: 'reversed-parse-fallback',
  };

  const forwardWinner = forwardParsed.winner;
  const reversedWinner = flipOutcome(reversedParsedRaw.winner);

  let finalWinner: PairwiseOutcome;
  let positionBiasDetected = false;
  let confidence: number;

  if (forwardWinner === reversedWinner) {
    finalWinner = forwardWinner;
    confidence = round2((forwardParsed.confidence + reversedParsedRaw.confidence) / 2);
  } else if (forwardWinner === 'tie' || reversedWinner === 'tie') {
    positionBiasDetected = true;
    finalWinner = 'tie';
    confidence = round2(Math.min(forwardParsed.confidence, reversedParsedRaw.confidence) * 0.6);
  } else {
    positionBiasDetected = true;
    finalWinner = 'tie';
    confidence = 0.25;
  }

  const rationale = positionBiasDetected
    ? `位置偏差已中和（正序=${forwardWinner}，逆序映射=${reversedWinner} → 判平）。正序：${forwardParsed.rationale}；逆序：${reversedParsedRaw.rationale}`
    : forwardParsed.rationale || reversedParsedRaw.rationale;

  return {
    itemAId: input.itemA.id,
    itemBId: input.itemB.id,
    forwardWinner,
    reversedWinner,
    positionBiasDetected,
    finalWinner,
    confidence,
    rationale,
  };
}

/**
 * Iterative MM Bradley-Terry MLE fitter with gentle Bayesian tie prior.
 */
export function fitBradleyTerryScores(input: {
  itemIds: readonly string[];
  comparisons: readonly BradleyTerryComparisonEdge[];
  iterations?: number;
  priorStrength?: number;
}): BradleyTerryItemScore[] {
  const uniqueIds = [...new Set(input.itemIds)];
  const n = uniqueIds.length;
  if (n === 0) return [];

  const idxOf = new Map<string, number>(uniqueIds.map((id, idx) => [id, idx]));
  const wins = new Array<number>(n).fill(0);
  const losses = new Array<number>(n).fill(0);
  const ties = new Array<number>(n).fill(0);
  const pairTotal: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const winMass = new Array<number>(n).fill(0);

  for (const edge of input.comparisons) {
    const i = idxOf.get(edge.itemAId);
    const j = idxOf.get(edge.itemBId);
    if (i === undefined || j === undefined || i === j) continue;
    const w = typeof edge.weight === 'number' && edge.weight > 0 ? edge.weight : 1;
    pairTotal[i]![j]! += w;
    pairTotal[j]![i]! += w;
    if (edge.winner === 'A') {
      winMass[i]! += w;
      wins[i]! += 1;
      losses[j]! += 1;
    } else if (edge.winner === 'B') {
      winMass[j]! += w;
      wins[j]! += 1;
      losses[i]! += 1;
    } else {
      winMass[i]! += 0.5 * w;
      winMass[j]! += 0.5 * w;
      ties[i]! += 1;
      ties[j]! += 1;
    }
  }

  const prior = input.priorStrength ?? 0.15;
  const iterations = Math.max(20, Math.min(400, input.iterations ?? 120));
  let p = new Array<number>(n).fill(1);

  for (let iter = 0; iter < iterations; iter += 1) {
    const next = new Array<number>(n).fill(1);
    for (let i = 0; i < n; i += 1) {
      let denom = prior / (p[i]! + 1);
      for (let j = 0; j < n; j += 1) {
        if (i === j) continue;
        const nij = pairTotal[i]![j]!;
        if (nij > 0) denom += nij / (p[i]! + p[j]!);
      }
      const numer = winMass[i]! + 0.5 * prior;
      next[i] = denom > 0 ? Math.max(1e-6, numer / denom) : 1;
    }
    const logMean = next.reduce((sum, val) => sum + Math.log(val), 0) / n;
    const scale = Math.exp(logMean);
    p = next.map((val) => val / scale);
  }

  const logits = p.map((val) => Math.log(val));
  const items: BradleyTerryItemScore[] = uniqueIds.map((id, i) => {
    const logit = logits[i]!;
    const logistic = 1 / (1 + Math.exp(-logit * 0.95));
    return {
      id,
      strength: round2(p[i]!),
      logit: round2(logit),
      normalizedScore: round2(clamp(logistic * 100, 1, 99)),
      rank: 1,
      wins: wins[i]!,
      losses: losses[i]!,
      ties: ties[i]!,
    };
  });

  items.sort((a, b) => b.logit - a.logit || b.wins - a.wins || a.id.localeCompare(b.id));
  items.forEach((item, idx) => {
    item.rank = idx + 1;
  });
  return items;
}

function buildAnchorPriorEdges(
  anchors: readonly { id: string; expectedRank: number }[],
): BradleyTerryComparisonEdge[] {
  const edges: BradleyTerryComparisonEdge[] = [];
  for (let i = 0; i < anchors.length; i += 1) {
    for (let j = i + 1; j < anchors.length; j += 1) {
      const a = anchors[i]!;
      const b = anchors[j]!;
      if (a.expectedRank === b.expectedRank) continue;
      edges.push({
        itemAId: a.id,
        itemBId: b.id,
        winner: a.expectedRank < b.expectedRank ? 'A' : 'B',
        weight: 1.0,
      });
    }
  }
  return edges;
}

/**
 * Full L1 + L2 + L3 Anchor-Calibrated Dual-Order Pairwise Blind Judge.
 */
export async function runAnchorCalibratedPairwiseJudge(input: {
  candidateId?: string;
  text: string;
  language?: ProseLanguage;
  styleCardContext?: string;
  voiceConvergenceHint?: string | null;
  ignoreTerms?: readonly string[];
  routingInput?: CrossFamilyJudgeRoutingInput;
  calibrationTiers?: readonly ProseAnchorTier[];
  runMicroProbe?: boolean;
  llmRunner: ProseJudgeLlmRunner;
}): Promise<ProseJudgeVerdict> {
  const candidateId = input.candidateId ?? 'candidate';
  const language = input.language ?? detectProseLanguage(input.text);
  const routing: CrossFamilyJudgeRoutingResult = input.routingInput
    ? selectCrossFamilyJudgeModel(input.routingInput)
    : {
        mode: 'single_model_blind_isolated',
        writerFamily: 'unknown',
        judgeFamily: 'unknown',
        selectedModel: null,
        isolatedBlindContext: true,
        reason: '未提供多模型清单，使用隔离盲评默认通道。',
      };

  const l1Stylometrics = computeLiteraryStylometrics(input.text, {
    ignoreTerms: input.ignoreTerms,
  });

  const anchors = getCalibrationAnchors(
    language,
    input.calibrationTiers ?? PROSE_ANCHOR_TIER_ORDER,
  );

  const l2MicroProbe =
    input.runMicroProbe !== false
      ? await runNegativeMicroProbe({
          text: input.text,
          language,
          styleCardContext: input.styleCardContext,
          voiceConvergenceHint: input.voiceConvergenceHint,
          l1Stylometrics,
          llmRunner: input.llmRunner,
          judgeModel: routing.selectedModel,
        })
      : null;

  const l3AnchorComparisons: DualOrderPairwiseResult[] = [];
  for (const anchor of anchors) {
    l3AnchorComparisons.push(
      await runDualOrderPairwiseComparison({
        itemA: { id: candidateId, text: input.text },
        itemB: { id: anchor.id, text: anchor.excerpt },
        language,
        styleCardContext: input.styleCardContext,
        llmRunner: input.llmRunner,
        judgeModel: routing.selectedModel,
      }),
    );
  }

  const btEdges: BradleyTerryComparisonEdge[] = [
    ...buildAnchorPriorEdges(anchors),
    ...l3AnchorComparisons.map((c) => ({
      itemAId: c.itemAId,
      itemBId: c.itemBId,
      winner: c.finalWinner,
      weight: 1.0,
    })),
  ];

  const bradleyTerryRanking = fitBradleyTerryScores({
    itemIds: [candidateId, ...anchors.map((a) => a.id)],
    comparisons: btEdges,
  });

  const candidateBt = bradleyTerryRanking.find((r) => r.id === candidateId);
  const rawBradleyTerryScore = candidateBt?.normalizedScore ?? 50;

  let l1Penalty = l1Stylometrics.aiSlopCompositePenalty;
  const purpleProseTrapPenaltyApplied =
    l1Stylometrics.modifierLoad.purpleProseRiskScore >= 45 ||
    l1Stylometrics.archetypeHint === 'purple_prose_trap';
  if (purpleProseTrapPenaltyApplied) {
    l1Penalty = round2(Math.min(48, l1Penalty + l1Stylometrics.purpleProsePenalty * 0.55));
  }

  let l2Penalty = 0;
  if (l2MicroProbe) {
    if (!l2MicroProbe.adjectiveStripSurvival.passed) l2Penalty += 6;
    if (!l2MicroProbe.voiceMaskDistinction.passed) l2Penalty += 5;
    if (l2MicroProbe.dramaticPolarityBalance.screenplayDrynessRisk === 'high') l2Penalty += 4;
  }

  const finalScore = round2(clamp(rawBradleyTerryScore - l1Penalty * 0.65 - l2Penalty, 1, 99));
  const estimatedTier = mapScoreToTier(
    finalScore,
    l1Stylometrics.modifierLoad.purpleProseRiskScore,
  );

  const summary = [
    `文笔终判 ${finalScore}/100（${estimatedTier}，BT连续分 ${rawBradleyTerryScore}，L1扣分 ${round2(l1Penalty * 0.65)}）`,
    `路由：${routing.mode}`,
    ...(purpleProseTrapPenaltyApplied ? ['已触发紫散文陷阱压制'] : []),
    ...(l1Stylometrics.signals.length > 0
      ? [`L1信号：${l1Stylometrics.signals.slice(0, 3).join('；')}`]
      : []),
  ].join('｜');

  return {
    candidateId,
    language,
    routing,
    l1Stylometrics,
    l1Penalty: round2(l1Penalty),
    l2MicroProbe,
    l3AnchorComparisons,
    bradleyTerryRanking,
    rawBradleyTerryScore,
    finalScore,
    estimatedTier,
    purpleProseTrapPenaltyApplied,
    summary,
  };
}

/**
 * Multi-variant Arena ranker (directly supports Wave 19B Opening Arena 5-way comparison).
 */
export async function rankProseVariantsArena(input: {
  candidates: readonly ProseArenaCandidate[];
  language?: ProseLanguage;
  styleCardContext?: string;
  routingInput?: CrossFamilyJudgeRoutingInput;
  includeAnchorTiers?: readonly ProseAnchorTier[];
  llmRunner: ProseJudgeLlmRunner;
}): Promise<ProseArenaRankingResult> {
  const sampleText = input.candidates.map((c) => c.text).join('\n');
  const language = input.language ?? detectProseLanguage(sampleText);
  const routing: CrossFamilyJudgeRoutingResult = input.routingInput
    ? selectCrossFamilyJudgeModel(input.routingInput)
    : {
        mode: 'single_model_blind_isolated',
        writerFamily: 'unknown',
        judgeFamily: 'unknown',
        selectedModel: null,
        isolatedBlindContext: true,
        reason: '未提供多模型清单，使用隔离盲评默认通道。',
      };

  const stylometricsById: Record<string, LiteraryStylometricsReport> = {};
  for (const cand of input.candidates) {
    stylometricsById[cand.id] = computeLiteraryStylometrics(cand.text);
  }

  const anchors = input.includeAnchorTiers?.length
    ? getCalibrationAnchors(language, input.includeAnchorTiers)
    : [];

  const comparisons: DualOrderPairwiseResult[] = [];
  for (let i = 0; i < input.candidates.length; i += 1) {
    for (let j = i + 1; j < input.candidates.length; j += 1) {
      const a = input.candidates[i]!;
      const b = input.candidates[j]!;
      comparisons.push(
        await runDualOrderPairwiseComparison({
          itemA: { id: a.id, text: a.text },
          itemB: { id: b.id, text: b.text },
          language,
          styleCardContext: input.styleCardContext,
          llmRunner: input.llmRunner,
          judgeModel: routing.selectedModel,
        }),
      );
    }
  }

  for (const cand of input.candidates) {
    for (const anchor of anchors) {
      comparisons.push(
        await runDualOrderPairwiseComparison({
          itemA: { id: cand.id, text: cand.text },
          itemB: { id: anchor.id, text: anchor.excerpt },
          language,
          styleCardContext: input.styleCardContext,
          llmRunner: input.llmRunner,
          judgeModel: routing.selectedModel,
        }),
      );
    }
  }

  const edges: BradleyTerryComparisonEdge[] = [
    ...buildAnchorPriorEdges(anchors),
    ...comparisons.map((c) => ({
      itemAId: c.itemAId,
      itemBId: c.itemBId,
      winner: c.finalWinner,
      weight: 1.0,
    })),
  ];

  const ranking = fitBradleyTerryScores({
    itemIds: [...input.candidates.map((c) => c.id), ...anchors.map((a) => a.id)],
    comparisons: edges,
  });

  const candidateIdSet = new Set(input.candidates.map((c) => c.id));
  const candidateRanking = ranking
    .filter((r) => candidateIdSet.has(r.id))
    .map((r, idx) => ({ ...r, rank: idx + 1 }));

  return {
    language,
    routing,
    ranking,
    candidateRanking,
    comparisons,
    stylometricsById,
  };
}
