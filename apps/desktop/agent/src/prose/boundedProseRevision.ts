/**
 * Wave 19A: L4 Bounded Surgical Prose Revision Loop & Counterfactual Gain Gate
 * (`prose/boundedProseRevision.ts`)
 *
 * - Default-on across chapters (`DEFAULT_PROSE_REVISION_ENABLED = true`, Branch 3 = B)
 * - Strictly hard-capped at `HARD_MAX_REVISION_PASSES = 2`
 * - Honors `literaryFreeform: true` & `manualPreserve: true` exemptions (zero LLM calls)
 * - Runs symmetric L2 micro-probe on BOTH before and after verdicts (zero phantom L2 delta)
 * - Emits chapter-agnostic canonical `patternSignature` (`prose:<defectKind>`) for cross-chapter
 *   Hindsight `1->2->3` evolution & retraction tombstone matching
 */

import { createHash } from 'node:crypto';
import { isRuleEligibleForAutoSurgicalRewrite } from '@closure/shared-contracts';
import {
  computeLiteraryStylometrics,
  scanSixDimAiSlop,
  splitNumberedParagraphs,
  type LiteraryStylometricsReport,
} from '../lint/aiSlopSixDimDetector';
import { analyzeDialogueVoiceConvergence } from '../lint/proseDriftAndVoiceLedger';
import {
  applySurgicalParagraphRewrites,
  buildSurgicalRewriteRequest,
  type SurgicalRewriteTarget,
} from '../nodes/paragraphSurgicalRewrite';
import { selectCrossFamilyJudgeModel } from './judgeRouting';
import {
  mapScoreToTier,
  runAnchorCalibratedPairwiseJudge,
  runDualOrderPairwiseComparison,
} from './pairwiseBradleyTerry';
import { detectProseLanguage } from './proseCalibrationAnchors';
import type {
  BoundedProseRevisionOptions,
  BoundedProseRevisionResult,
  CrossFamilyJudgeRoutingResult,
  ProseDefectKind,
  ProseJudgeVerdict,
  ProseRevisionPassRecord,
  SelfRevisionLessonCandidate,
} from './types';

export const DEFAULT_PROSE_REVISION_ENABLED = true;
export const DEFAULT_MAX_REVISION_PASSES = 2;
export const HARD_MAX_REVISION_PASSES = 2;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Chapter-agnostic canonical pattern key for Hindsight `1->2->3` cross-chapter promotion
 * and retraction tombstones (never embeds `paragraphId` or chapter-specific excerpt text).
 */
export function buildCanonicalProsePatternSignature(
  defectKind: ProseDefectKind,
  subkind?: string,
): string {
  const cleanSub = subkind
    ? subkind
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
    : '';
  return cleanSub ? `prose:${defectKind}:${cleanSub}` : `prose:${defectKind}`;
}

function collectSurgicalTargetsForPass(
  text: string,
  verdict: ProseJudgeVerdict,
  maxParagraphs: number,
  ignoreTerms?: readonly string[],
): Array<{ target: SurgicalRewriteTarget; defectKinds: ProseDefectKind[]; rationale: string }> {
  const paragraphs = splitNumberedParagraphs(text);
  const byId = new Map(paragraphs.map((p) => [p.paragraphId, p]));
  const sixDim = scanSixDimAiSlop(text, { ignoreTerms });

  const reasonsByParagraph = new Map<
    string,
    { defectKinds: Set<ProseDefectKind>; notes: string[] }
  >();

  const addReason = (pid: string, kind: ProseDefectKind, note: string) => {
    if (!byId.has(pid)) return;
    const entry = reasonsByParagraph.get(pid) ?? { defectKinds: new Set(), notes: [] };
    entry.defectKinds.add(kind);
    if (note && !entry.notes.includes(note)) entry.notes.push(note);
    reasonsByParagraph.set(pid, entry);
  };

  for (const defect of verdict.l2MicroProbe?.lineLevelDefects ?? []) {
    let pid = defect.paragraphId;
    if (!pid || !byId.has(pid)) {
      const matched = paragraphs.find((p) => p.text.includes(defect.originalSentence.slice(0, 12)));
      pid = matched?.paragraphId;
    }
    if (pid) {
      const hint = defect.surgicalRewriteSample
        ? `${defect.diagnosis}（参考改写方向：${defect.surgicalRewriteSample}）`
        : defect.diagnosis;
      addReason(pid, defect.defectKind, hint);
    }
  }

  for (const pid of verdict.l1Stylometrics.paragraphTailSummary.paragraphIds) {
    addReason(pid, 'summary_ending', '删除或改写段尾抽象总结/升华说教，落回具体动作或画面留白');
  }
  for (const pid of verdict.l1Stylometrics.directEmotionLabels.paragraphIds) {
    addReason(
      pid,
      'abstract_emotion_telling',
      '将直接情绪贴签（告诉）改为具体生理反应、动作或物象（展示）',
    );
  }
  for (const pid of sixDim.dimensions.clicheDensity.paragraphIds) {
    addReason(pid, 'ai_cliche', '替换高频 AI 套话与陈词滥调，保留原事实与节奏');
  }
  for (const pid of sixDim.dimensions.parallelismOverload.paragraphIds) {
    addReason(pid, 'flat_cadence', '打破机械排比与「不是……而是……」模板，拉开长短句起伏');
  }
  if (verdict.l1Stylometrics.modifierLoad.purpleProseRiskScore >= 40) {
    for (const para of paragraphs) {
      const pStylo = computeLiteraryStylometrics(para.text, { ignoreTerms });
      if (pStylo.modifierLoad.purpleProseRiskScore >= 40) {
        addReason(
          para.paragraphId,
          'purple_prose',
          '削减华丽形容词与四字套语堆砌，保留精确动词与具体物象',
        );
      }
    }
  }
  if (verdict.l1Stylometrics.burstiness.cv < 0.3 && reasonsByParagraph.size === 0) {
    for (const pid of sixDim.dimensions.sentenceEntropy.paragraphIds.slice(0, 2)) {
      addReason(pid, 'flat_cadence', '打破均质中长句平铺，制造长短句呼吸与节奏起伏');
    }
  }

  const ranked = [...reasonsByParagraph.entries()]
    .sort((a, b) => b[1].defectKinds.size - a[1].defectKinds.size || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, maxParagraphs));

  return ranked.map(([paragraphId, info]) => {
    const paraText = byId.get(paragraphId)!.text;
    const dialogueMatches = paraText.match(/[“「"][^”」"\n]{2,120}[”」"]/g) ?? [];
    const protectQuotes = !info.defectKinds.has('voice_convergence')
      ? dialogueMatches.slice(0, 3)
      : [];
    const instruction = [
      '【保义锁局部微创去味】仅修复以下具体文笔缺陷，严禁改变事实/人设/时间线，严禁改平人物声线：',
      ...info.notes.map((n, i) => `${i + 1}. ${n}`),
    ].join('\n');
    return {
      target: {
        paragraphId,
        instruction,
        ...(protectQuotes.length > 0 ? { protectedQuotes: protectQuotes } : {}),
      },
      defectKinds: [...info.defectKinds],
      rationale: info.notes.join('；'),
    };
  });
}

function checkVoicePreservation(params: {
  beforeText: string;
  afterText: string;
  beforeStylo: LiteraryStylometricsReport;
  afterStylo: LiteraryStylometricsReport;
  beforeVoiceMax: number;
  afterVoiceMax: number;
  afterVoiceSpeakerCount: number;
}): { preserved: boolean; reason?: string } {
  const beforeCv = params.beforeStylo.burstiness.cv;
  const afterCv = params.afterStylo.burstiness.cv;
  if (
    params.beforeStylo.burstiness.sentenceCount >= 5 &&
    beforeCv >= 0.36 &&
    afterCv < Math.min(0.28, beforeCv * 0.68)
  ) {
    return {
      preserved: false,
      reason: `改后句长突发度显著坍塌（CV ${beforeCv} → ${afterCv}），疑似压平作者原有节奏`,
    };
  }

  if (
    params.afterStylo.modifierLoad.purpleProseRiskScore >=
    params.beforeStylo.modifierLoad.purpleProseRiskScore + 15
  ) {
    return {
      preserved: false,
      reason: `改后紫散文修饰风险上升（${params.beforeStylo.modifierLoad.purpleProseRiskScore} → ${params.afterStylo.modifierLoad.purpleProseRiskScore}），拒绝华而不实改写`,
    };
  }

  if (
    params.afterVoiceSpeakerCount >= 2 &&
    params.afterVoiceMax >= 0.78 &&
    params.afterVoiceMax > params.beforeVoiceMax + 0.12
  ) {
    return {
      preserved: false,
      reason: `改后角色对白声线趋同加剧（${params.beforeVoiceMax} → ${params.afterVoiceMax}），已回退保护声线`,
    };
  }

  const beforeLen = Math.max(1, params.beforeStylo.visibleChars);
  const ratio = params.afterStylo.visibleChars / beforeLen;
  if (ratio < 0.65 || ratio > 1.38) {
    return {
      preserved: false,
      reason: `改后篇幅剧烈偏移（比例 ${ratio.toFixed(2)}），违背局部微创保义锁`,
    };
  }

  return { preserved: true };
}

function buildLessonId(
  chapterId: string | undefined,
  patternSignature: string,
  before: string,
): string {
  const digest = createHash('sha256')
    .update(`${chapterId ?? 'ch'}|${patternSignature}|${before.slice(0, 120)}`)
    .digest('hex')
    .slice(0, 12);
  return `prose-lesson-${digest}`;
}

/**
 * L4 Full-Chapter Default Bounded Surgical Revision & Counterfactual Gain Loop.
 */
export async function runBoundedProseRevisionLoop(
  options: BoundedProseRevisionOptions,
): Promise<BoundedProseRevisionResult> {
  const enabled = options.enabled ?? DEFAULT_PROSE_REVISION_ENABLED;
  const maxPassesCap = clamp(
    Math.trunc(options.maxPasses ?? DEFAULT_MAX_REVISION_PASSES),
    1,
    HARD_MAX_REVISION_PASSES,
  );
  const language = options.language ?? detectProseLanguage(options.text);
  const runMicroProbeEnabled = options.runMicroProbe !== false;

  const buildLightExemptVerdict = (): ProseJudgeVerdict => {
    const l1 = computeLiteraryStylometrics(options.text, { ignoreTerms: options.ignoreTerms });
    const routing: CrossFamilyJudgeRoutingResult = options.routingInput
      ? selectCrossFamilyJudgeModel(options.routingInput)
      : {
          mode: 'single_model_blind_isolated',
          writerFamily: 'unknown',
          judgeFamily: 'unknown',
          selectedModel: null,
          isolatedBlindContext: true,
          reason: '豁免态仅计算确定性 L1 基线。',
        };
    const score = round2(clamp(82 - l1.aiSlopCompositePenalty, 1, 99));
    return {
      candidateId: options.chapterId ?? 'chapter',
      language,
      routing,
      l1Stylometrics: l1,
      l1Penalty: l1.aiSlopCompositePenalty,
      l2MicroProbe: null,
      l3AnchorComparisons: [],
      bradleyTerryRanking: [],
      rawBradleyTerryScore: score,
      finalScore: score,
      estimatedTier: mapScoreToTier(score, l1.modifierLoad.purpleProseRiskScore),
      purpleProseTrapPenaltyApplied: false,
      summary: '豁免态：跳过自动微创改稿。',
    };
  };

  const makeExempt = (
    en: boolean,
    exemptionReason: NonNullable<BoundedProseRevisionResult['exemptionReason']>,
    advisoryOnlyTargets?: string[],
    precomputed?: ProseJudgeVerdict,
  ): BoundedProseRevisionResult => {
    const v = precomputed ?? buildLightExemptVerdict();
    return {
      enabled: en,
      exempted: true,
      exemptionReason,
      ...(advisoryOnlyTargets ? { advisoryOnlyTargets } : {}),
      originalText: options.text,
      finalText: options.text,
      changed: false,
      passesExecuted: 0,
      maxPassesCap,
      passes: [],
      initialVerdict: v,
      finalVerdict: v,
      lessonCandidates: [],
    };
  };
  if (!enabled) return makeExempt(false, 'disabled');
  if (options.literaryFreeform === true) return makeExempt(true, 'literary_freeform');
  if (options.manualPreserve === true) return makeExempt(true, 'manual_preserve');
  const maxParagraphsPerPass = Math.max(1, Math.min(6, options.maxParagraphsPerPass ?? 4));
  const enabledRules = (options.conditionalRules ?? []).filter((r) => r.enabled !== false);
  const rulesBlockAutoRewrite =
    enabledRules.length > 0 && enabledRules.every((r) => !isRuleEligibleForAutoSurgicalRewrite(r));
  if (options.autoRewrite === false || rulesBlockAutoRewrite) {
    const v = buildLightExemptVerdict();
    const advisory = collectSurgicalTargetsForPass(
      options.text,
      v,
      maxParagraphsPerPass,
      options.ignoreTerms,
    ).map((e) => e.target.paragraphId);
    return makeExempt(true, 'auto_rewrite_disabled', advisory, v);
  }

  let currentVoiceReport =
    options.voiceConvergenceReport ??
    analyzeDialogueVoiceConvergence(options.text, {
      knownCharacterNames: options.knownCharacterNames,
    });

  const initialVerdict = await runAnchorCalibratedPairwiseJudge({
    candidateId: options.chapterId ?? 'chapter',
    text: options.text,
    language,
    styleCardContext: options.styleCardContext,
    voiceConvergenceHint: currentVoiceReport.voiceConvergenceHint,
    ignoreTerms: options.ignoreTerms,
    routingInput: options.routingInput,
    calibrationTiers: options.calibrationTiers,
    runMicroProbe: runMicroProbeEnabled,
    llmRunner: options.llmRunner,
  });

  let currentText = options.text;
  let currentVerdict = initialVerdict;
  const passes: ProseRevisionPassRecord[] = [];
  const lessonCandidates: SelfRevisionLessonCandidate[] = [];
  const cleanScoreThreshold = options.cleanScoreThreshold ?? 84;
  for (let passIdx = 1; passIdx <= maxPassesCap; passIdx += 1) {
    const targetEntries = collectSurgicalTargetsForPass(
      currentText,
      currentVerdict,
      maxParagraphsPerPass,
      options.ignoreTerms,
    );

    if (
      targetEntries.length === 0 ||
      (currentVerdict.finalScore >= cleanScoreThreshold &&
        currentVerdict.l1Penalty < 5 &&
        !currentVerdict.purpleProseTrapPenaltyApplied)
    ) {
      if (passIdx === 1) {
        return {
          enabled: true,
          exempted: true,
          exemptionReason: 'clean_no_defects',
          originalText: options.text,
          finalText: currentText,
          changed: false,
          passesExecuted: 0,
          maxPassesCap,
          passes: [],
          initialVerdict,
          finalVerdict: currentVerdict,
          lessonCandidates: [],
        };
      }
      break;
    }

    const targets = targetEntries.map((e) => e.target);
    const protectedEntities = [
      ...new Set([
        ...(options.knownCharacterNames ?? []),
        ...(options.protectedEntityNames ?? []),
        ...(options.polishGuard?.protectedEntities ?? []),
      ]),
    ];
    const ratioCap = currentText.length >= 600 ? {} : { maxTouchedRatio: 1, maxAddedRatio: 1 };
    const { plan, messages } = buildSurgicalRewriteRequest({
      chapterId: options.chapterId ?? 'chapter',
      chapterText: currentText,
      targets,
      styleGuidance: options.styleCardContext,
      polishConservationGuard: {
        ...ratioCap,
        enabled: true,
        ...options.polishGuard,
        protectedEntities,
      },
    });

    const rawPatch = await options.llmRunner({
      system: messages[0]!.content,
      user: messages[1]!.content,
      model: currentVerdict.routing.selectedModel,
      purpose: 'l4_surgical_patch',
      temperature: 0.25,
    });

    const spliced = applySurgicalParagraphRewrites({
      plan,
      originalText: currentText,
      raw: rawPatch,
    });

    if (!spliced.ok || spliced.rolledBack || spliced.outputText === currentText) {
      passes.push({
        passIndex: passIdx,
        targetParagraphIds: plan.targetIds,
        accepted: false,
        rolledBackReason: spliced.error ?? '局部微创补丁未通过保义锁校验，已自动回退。',
        beforeScore: currentVerdict.finalScore,
        afterScore: currentVerdict.finalScore,
        scoreDelta: 0,
        l1PenaltyDelta: 0,
        voicePreserved: true,
        diffs: [],
      });
      break;
    }

    const afterStylo = computeLiteraryStylometrics(spliced.outputText, {
      ignoreTerms: options.ignoreTerms,
    });
    const afterVoice = analyzeDialogueVoiceConvergence(spliced.outputText, {
      knownCharacterNames: options.knownCharacterNames,
    });
    const voiceCheck = checkVoicePreservation({
      beforeText: currentText,
      afterText: spliced.outputText,
      beforeStylo: currentVerdict.l1Stylometrics,
      afterStylo,
      beforeVoiceMax: currentVoiceReport.maxConvergenceScore,
      afterVoiceMax: afterVoice.maxConvergenceScore,
      afterVoiceSpeakerCount: afterVoice.speakerCount,
    });

    const pairwiseBeforeAfter = await runDualOrderPairwiseComparison({
      itemA: { id: `${options.chapterId ?? 'chapter'}-before-p${passIdx}`, text: currentText },
      itemB: {
        id: `${options.chapterId ?? 'chapter'}-after-p${passIdx}`,
        text: spliced.outputText,
      },
      language,
      styleCardContext: options.styleCardContext,
      llmRunner: options.llmRunner,
      judgeModel: currentVerdict.routing.selectedModel,
    });

    // Symmetric L2 micro-probe on EVERY pass (including final pass) so scoreDelta can never
    // be artificially inflated by dropping prior l2Penalty.
    const afterVerdict = await runAnchorCalibratedPairwiseJudge({
      candidateId: `${options.chapterId ?? 'chapter'}-p${passIdx}`,
      text: spliced.outputText,
      language,
      styleCardContext: options.styleCardContext,
      voiceConvergenceHint: afterVoice.voiceConvergenceHint,
      ignoreTerms: options.ignoreTerms,
      routingInput: options.routingInput,
      calibrationTiers: options.calibrationTiers,
      runMicroProbe: runMicroProbeEnabled,
      llmRunner: options.llmRunner,
    });

    const l1PenaltyDelta = round2(currentVerdict.l1Penalty - afterVerdict.l1Penalty);
    const scoreDelta = round2(afterVerdict.finalScore - currentVerdict.finalScore);
    const pairwiseOutcome: 'improved' | 'tie' | 'regressed' =
      pairwiseBeforeAfter.finalWinner === 'B'
        ? 'improved'
        : pairwiseBeforeAfter.finalWinner === 'A'
          ? 'regressed'
          : 'tie';

    const pairwiseSupportsAccept =
      pairwiseOutcome === 'improved' ||
      (pairwiseOutcome === 'tie' &&
        l1PenaltyDelta >= 4 &&
        afterStylo.modifierLoad.purpleProseRiskScore <=
          currentVerdict.l1Stylometrics.modifierLoad.purpleProseRiskScore);

    const accepted = voiceCheck.preserved && pairwiseSupportsAccept && scoreDelta > 0;

    if (!accepted) {
      const rolledBackReason = !voiceCheck.preserved
        ? voiceCheck.reason
        : pairwiseOutcome === 'regressed'
          ? `反事实双序盲评改后退步（scoreDelta=${scoreDelta}），已回退原段防止越改越平`
          : `反事实增益不足（pairwise=${pairwiseOutcome}，scoreDelta=${scoreDelta}，l1Delta=${l1PenaltyDelta}），保留原段`;

      passes.push({
        passIndex: passIdx,
        targetParagraphIds: plan.targetIds,
        accepted: false,
        rolledBackReason,
        beforeScore: currentVerdict.finalScore,
        afterScore: afterVerdict.finalScore,
        scoreDelta,
        l1PenaltyDelta,
        pairwiseResult: pairwiseBeforeAfter,
        voicePreserved: voiceCheck.preserved,
        diffs: spliced.diffs,
      });
      break;
    }

    const createdAt = new Date().toISOString();
    const targetMetaById = new Map(targetEntries.map((e) => [e.target.paragraphId, e]));
    for (const diff of spliced.diffs) {
      const meta = targetMetaById.get(diff.paragraphId);
      const primaryKind: ProseDefectKind = meta?.defectKinds[0] ?? 'ai_cliche';
      const patternSignature = buildCanonicalProsePatternSignature(primaryKind);
      lessonCandidates.push({
        lessonId: buildLessonId(options.chapterId, patternSignature, diff.before),
        ...(options.chapterId ? { chapterId: options.chapterId } : {}),
        defectKind: primaryKind,
        patternSignature,
        beforeExcerpt: diff.before,
        afterExcerpt: diff.after,
        counterfactualDelta: {
          l1PenaltyDelta,
          pairwiseOutcome,
          scoreDelta,
          voicePreserved: true,
        },
        verifiedImproved: true,
        rationale: meta?.rationale || pairwiseBeforeAfter.rationale || '反事实微创去味验证增益通过',
        createdAt,
      });
    }

    passes.push({
      passIndex: passIdx,
      targetParagraphIds: plan.targetIds,
      accepted: true,
      beforeScore: currentVerdict.finalScore,
      afterScore: afterVerdict.finalScore,
      scoreDelta,
      l1PenaltyDelta,
      pairwiseResult: pairwiseBeforeAfter,
      voicePreserved: true,
      diffs: spliced.diffs,
    });

    currentText = spliced.outputText;
    currentVerdict = afterVerdict;
    currentVoiceReport = afterVoice;
  }

  return {
    enabled: true,
    exempted: false,
    originalText: options.text,
    finalText: currentText,
    changed: currentText !== options.text,
    passesExecuted: passes.length,
    maxPassesCap,
    passes,
    initialVerdict,
    finalVerdict: currentVerdict,
    lessonCandidates,
  };
}
