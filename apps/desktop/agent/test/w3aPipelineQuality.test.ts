import { describe, expect, it, vi } from 'vitest';
import type { AgentNode } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import { CHAPTER_CHAIN_NODE_IDS } from '../src/nodes/chapter-chain';
import {
  COMPACT_CHAPTER_CHAIN_LOOPS,
  COMPACT_CHAPTER_CHAIN_STAGES,
  COMPACT_CHAPTER_CHAIN_STEP_IDS,
  POST_WRITE_BUDGET_MODES,
  createCompactChapterChainNodes,
  evaluatePostWriteBudgetGate,
  mapLegacyNodeToCompactStep,
} from '../src/nodes/compactChapterChain';
import {
  detectFlashbackParagraphs,
  runCompactPostWritePipeline,
  runPostWritePreprocess,
  verifyTruncationSentinel,
} from '../src/nodes/postWriteCompactPipeline';
import {
  normalizeCreativeJsonEnvelope,
  repairSafeJsonSyntax,
  safeJsonRepairSteps,
  wholeJsonContainerText,
} from '../src/nodes/safeJsonRepair';
import { extractAndRepairJson, extractJson } from '../src/nodes/extract-json';
import {
  buildWholeChapterQualityReviewRequest,
  parseWholeChapterQualityReview,
  qualityReviewAnchors,
  resolveQualityReviewRequestOptions,
  verifySixGramEvidenceSupport,
  verifyWholeChapterQualityReview,
} from '../src/nodes/anchorQualityReview';
import {
  applyQualityRevisionPatches,
  buildQualityRevisionRequest,
  extractUniqueDialogueQuotes,
  freezeQualityRevisionPlan,
  qualityRevisionProtectionError,
} from '../src/nodes/protectedQuotesRevision';
import {
  annotateParagraphsForSurgicalRewrite,
  applySurgicalParagraphRewrites,
  buildSurgicalRewriteRequest,
} from '../src/nodes/paragraphSurgicalRewrite';
import {
  createStyleCalibrationFeedback,
  createStyleRevisionPair,
  extractStylePreferenceProfile,
  formatStyleCalibrationFeedback,
  formatStyleFewShotPairs,
  parseStyleRevisionPairs,
  reviewStyleRevisionPair,
  upsertStyleRevisionPair,
} from '../src/nodes/styleLearningEngine';
import { scanSixDimAiSlop } from '../src/lint/aiSlopSixDimDetector';
import { createLintNode, LINT_SIX_DIM_SLOP_KEY } from '../src/nodes/lint-node';
import {
  ANTI_AI_WORKSHOP_DIMENSIONS,
  buildAntiAiWorkshopPrompt,
  compileAntiAiCraftWorkshopRules,
  compileLearnedStylePromptBlock,
} from '../src/writing-rules';

describe('W3A Phase 1 — 8-Step Compact Chapter Chain & <=2 LLM Post-Write Pipeline', () => {
  it('maps all 23 legacy chapter-chain nodes cleanly into the canonical 8-step model without breaking legacy exports', () => {
    expect(CHAPTER_CHAIN_NODE_IDS.length).toBe(23);
    expect(COMPACT_CHAPTER_CHAIN_STEP_IDS).toHaveLength(8);
    expect(COMPACT_CHAPTER_CHAIN_STAGES).toHaveLength(8);
    expect(COMPACT_CHAPTER_CHAIN_LOOPS[0]).toEqual({
      from: 'draft-write',
      through: 'route-decide',
      cap: 3,
    });

    for (const legacyId of CHAPTER_CHAIN_NODE_IDS) {
      const mapped = mapLegacyNodeToCompactStep(legacyId);
      expect(mapped, `legacy node ${legacyId} should map to a compact step`).not.toBeNull();
    }

    const noopNode: AgentNode = {
      contract: null,
      async run() {
        return { stateKey: 'noop', artifact: { ok: true } };
      },
    };
    const assembled = createCompactChapterChainNodes({
      briefPlanNode: noopNode,
      draftWriteNode: noopNode,
      revisionGuardNode: noopNode,
      deterministicLintNode: noopNode,
      qualityReviewNode: noopNode,
      routeDecideNode: noopNode,
    });
    expect(assembled.map((d) => d.id)).toEqual([...COMPACT_CHAPTER_CHAIN_STEP_IDS]);
    expect(assembled.find((d) => d.id === 'route-decide')?.checkpointStage).toBe('final');
  });

  it('numbers P1..P30+ paragraphs, detects flashback spans, and isolates flashbacks from main storyTime progression', async () => {
    const chapterText = [
      '林舟推开当铺木门，把账册拍在柜台上。',
      '十年前那场大雪里，师父曾把这枚铜印塞进他掌心，叮嘱他十年内不可动用。',
      '雪光刺眼，年少的他站在石阶上瑟瑟发抖，足足等了三天。',
      '思绪被柜台后的咳嗽声拉回现实，掌柜抬眼打量那枚铜印，报出三百两银子。',
    ].join('\n');

    const preprocess = runPostWritePreprocess(chapterText, 'ch-03');
    expect(preprocess.paragraphs.map((p) => p.tag)).toEqual(['P1', 'P2', 'P3', 'P4']);
    expect(preprocess.flashbackParagraphTags).toEqual(['P2', 'P3']);
    expect(preprocess.numberedText).toContain('[P2|FLASHBACK]');
    expect(preprocess.numberedText).toContain('[P3|FLASHBACK]');
    expect(preprocess.numberedText).not.toContain('[P4|FLASHBACK]');

    const fbFlags = detectFlashbackParagraphs(preprocess.paragraphs);
    expect(fbFlags.map((f) => f.isFlashback)).toEqual([false, true, true, false]);

    const generate = vi.fn<GenerateFn>(async (_msgs, system, _tools, _sig, opts) => {
      // Must force thinking: 'off' on both post-write channels
      expect(opts?.thinking).toEqual({ level: 'off' });
      if (system.includes('必成通道 #1')) {
        return {
          content: JSON.stringify({
            storyTime: 10,
            title: '铜印典当',
            synopsis: '林舟典当铜印。',
            worldPatches: [
              {
                axis: 'physical',
                subjectId: 'char:linzhou',
                path: 'inventory.copper_seal',
                op: 'set',
                value: 'pawned',
                summary: '铜印已当出',
                paragraphTag: 'P4',
              },
            ],
            foreshadowDeltas: [
              { action: 'plant', label: '铜印来历', detail: '十年前师父嘱托', paragraphTag: 'P2' },
            ],
            timelineEvents: [
              {
                what: '十年前雪夜受印',
                storyTimeDeltaDays: 3,
                paragraphTag: 'P2',
                isFlashback: false,
              },
              {
                what: '柜台前典当铜印',
                storyTimeDeltaDays: 1,
                paragraphTag: 'P4',
                isFlashback: false,
              },
            ],
            emotionDelta: {
              dominantMood: '克制',
              valence: 0.1,
              arousal: 0.4,
              turningPointTag: 'P4',
            },
            end: true,
          }),
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({
          entityCandidates: [
            { name: '当铺掌柜', type: 'character', summary: '识货掌柜', paragraphTag: 'P4' },
          ],
          relationshipChanges: [
            {
              from: '林舟',
              to: '当铺掌柜',
              relation: '交易',
              changeSummary: '达成典当',
              paragraphTag: 'P4',
            },
          ],
          end: true,
        }),
        finishReason: 'stop',
      };
    });

    const res = await runCompactPostWritePipeline({
      chapterId: 'ch-03',
      chapterText,
      baseStoryTime: 10,
      budgetPolicy: { mode: 'auto-with-budget', maxTokensPerChapter: 20_000 },
      llmDeps: { generate },
    });

    expect(res.ok).toBe(true);
    expect(res.llmCallsUsed).toBe(2);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(res.entityChannelDegraded).toBe(false);
    // P2 was auto-isolated as flashback even though LLM marked isFlashback: false!
    expect(res.flashbackEvents).toHaveLength(1);
    expect(res.flashbackEvents[0]?.paragraphTag).toBe('P2');
    expect(res.flashbackEvents[0]?.storyTimeDeltaDays).toBe(0);
    expect(res.mainTimelineEvents).toHaveLength(1);
    expect(res.effectiveStoryTime).toBe(11);
  });

  it('enforces truncation sentinel "end": true and gracefully degrades Call #2 without blocking main landing', async () => {
    expect(verifyTruncationSentinel({ storyTime: 1 }, 'stop').complete).toBe(false);
    expect(verifyTruncationSentinel({ storyTime: 1, end: true }, 'length').complete).toBe(false);
    expect(verifyTruncationSentinel({ storyTime: 1, end: true }, 'stop').complete).toBe(true);

    // Call #1 succeeds, Call #2 throws -> overall ok=true, entityChannelDegraded=true
    const generate = vi.fn<GenerateFn>(async (_msgs, system) => {
      if (system.includes('必成通道 #1')) {
        return {
          content: JSON.stringify({
            storyTime: 5,
            title: '试炼',
            synopsis: '通过初试。',
            worldPatches: [],
            foreshadowDeltas: [],
            timelineEvents: [],
            emotionDelta: null,
            end: true,
          }),
          finishReason: 'stop',
        };
      }
      throw new Error('rate-limit-503');
    });

    const res = await runCompactPostWritePipeline({
      chapterId: 'ch-05',
      chapterText: '他一步跨进考场。',
      llmDeps: { generate },
    });
    expect(res.ok).toBe(true);
    expect(res.entityChannelDegraded).toBe(true);
    expect(res.entityChannelError).toContain('rate-limit-503');
    expect(res.primary?.title).toBe('试炼');

    // Call #1 truncated (missing end:true) -> ok=false
    const truncatedGen = vi.fn<GenerateFn>(async () => ({
      content: '{"storyTime":5,"title":"半截"}',
      finishReason: 'stop',
    }));
    const bad = await runCompactPostWritePipeline({
      chapterId: 'ch-06',
      chapterText: '测试正文。',
      llmDeps: { generate: truncatedGen },
    });
    expect(bad.ok).toBe(false);
    expect(bad.primaryError).toContain('end');
  });

  it('enforces 3-tier dynamic budget gate: off | suggest | auto-with-budget (degrading to suggest on cap)', async () => {
    expect(POST_WRITE_BUDGET_MODES).toEqual(['off', 'suggest', 'auto-with-budget']);

    const offDecision = evaluatePostWriteBudgetGate({ mode: 'off' }, '短章正文');
    expect(offDecision.decision).toBe('skipped-off');
    expect(offDecision.shouldRunLlm).toBe(false);
    expect(offDecision.allowedLlmCalls).toBe(0);

    const suggestDecision = evaluatePostWriteBudgetGate({ mode: 'suggest' }, '短章正文');
    expect(suggestDecision.decision).toBe('suggest-only');
    expect(suggestDecision.shouldRunLlm).toBe(true);
    expect(suggestDecision.autoApplyAllowed).toBe(false);

    const overBudget = evaluatePostWriteBudgetGate(
      { mode: 'auto-with-budget', maxTokensPerChapter: 100 },
      '这是一段超过极小阈值的正文。'.repeat(20),
    );
    expect(overBudget.decision).toBe('budget-degraded-to-suggest');
    expect(overBudget.autoApplyAllowed).toBe(false);
    expect(overBudget.allowedLlmCalls).toBe(1);

    const generate = vi.fn<GenerateFn>();
    const offRun = await runCompactPostWritePipeline({
      chapterId: 'ch-off',
      chapterText: '零模型运行。',
      budgetPolicy: { mode: 'off' },
      llmDeps: { generate },
    });
    expect(offRun.llmCallsUsed).toBe(0);
    expect(generate).not.toHaveBeenCalled();
  });

  it('performs StoryForge MIT lossless safeJsonRepairSteps and rejects truncation/rewrites', () => {
    // 1. Escape unescaped internal prose quotes
    const rawQuotes = '{"title":"第三章","text":"他说"别动"后转身离去"}';
    const repairedQuotes = repairSafeJsonSyntax(rawQuotes);
    expect(repairedQuotes).not.toBeNull();
    expect(repairedQuotes?.steps).toContain('escape-unescaped-json-quotes');
    expect(JSON.parse(repairedQuotes!.text)).toEqual({
      title: '第三章',
      text: '他说"别动"后转身离去',
    });

    // 2. Insert missing comma between adjacent array strings
    const rawArray = '{"tags":["悬疑""日常"]}';
    const repairedArray = repairSafeJsonSyntax(rawArray);
    expect(repairedArray).not.toBeNull();
    expect(repairedArray?.steps).toContain('insert-missing-array-commas');
    expect(JSON.parse(repairedArray!.text)).toEqual({ tags: ['悬疑', '日常'] });

    // 3. Reject truncation closure (not lossless)
    expect(safeJsonRepairSteps('{"a":"b"', '{"a":"b"}')).toBeNull();
    expect(normalizeCreativeJsonEnvelope('{"a":"b"').ok).toBe(false);

    // 4. Reject competing JSON roots
    expect(normalizeCreativeJsonEnvelope('{"a":1} {"b":2}').ok).toBe(false);

    // 5. wholeJsonContainerText & extractJson integration
    expect(wholeJsonContainerText('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(() => wholeJsonContainerText('说明：\n```json\n{"ok":true}\n```')).toThrow();
    expect(JSON.parse(extractJson(rawQuotes))).toEqual({
      title: '第三章',
      text: '他说"别动"后转身离去',
    });
    expect(extractAndRepairJson(rawArray).ok).toBe(true);
  });
});

describe('W3A Phase 2 — Anchor-ID Review, 6-Gram Evidence, Protected Quotes, 6-Dim Slop, [P#] Rewrite & #1 Style Learning', () => {
  const sampleChapter = [
    '林舟推门走进药铺，柜台上的青瓷碗还冒着热气。',
    '“这味药不能少放一钱。”老掌柜头也不抬，手里的铜秤稳如磐石。',
    '空气仿佛凝固了，时间仿佛静止了，他眼中闪过一丝复杂的情绪，难以言喻的压迫感袭来。',
    '然而，林舟并不知道，真正的考验才刚刚开始。',
  ].join('\n');

  it('runs Anchor-ID zero-hallucination review, detects correlatedJudge, and filters fabricated 6-gram pseudo-evidence', () => {
    const anchors = qualityReviewAnchors(sampleChapter);
    expect(anchors.map((a) => a.anchorId)).toEqual(['p1', 'p2', 'p3', 'p4']);

    const req = buildWholeChapterQualityReviewRequest({
      mode: 'quality',
      chapterTitle: '药铺配药',
      chapterText: sampleChapter,
    });
    expect(resolveQualityReviewRequestOptions({ disableThinking: true })).toEqual({
      responseFormat: 'json_object',
      thinking: { level: 'off' },
    });

    // Valid grounded issue + fabricated quote issue
    const rawReview = JSON.stringify({
      summary: '整体清晰，后两段存在套话与预告式收尾。',
      strengths: ['青瓷碗与铜秤细节具体'],
      issues: [
        {
          dimension: 'repetition',
          confidence: 'suggestion',
          anchorId: 'p3',
          reason: '原文「空气仿佛凝固了，时间仿佛静止了」连续套用两个陈旧停顿套话。',
          suggestion: '删去抽象套话，保留具体停顿动作。',
        },
        {
          dimension: 'continuity',
          confidence: 'suggestion',
          anchorId: 'p1',
          reason: '原文「林舟拔出长剑劈碎了整张红木桌子」与药铺日常气氛冲突。',
          suggestion: '删去拔剑动作。',
        },
      ],
    });

    const artifact = parseWholeChapterQualityReview({
      raw: rawReview,
      mode: 'quality',
      chapterText: sampleChapter,
      targetTextHash: req.targetTextHash,
      messages: req.messages,
      responseCompletion: 'complete',
      reviewerIdentity: { provider: 'gemini', model: 'gemini-4-neon-xhigh' },
      generatorIdentity: { provider: 'gemini', model: 'gemini-4-neon-high' },
    });

    expect(artifact.reviewer.correlatedJudge).toBe(false);
    // Hallucinated quote issue filtered out by 6-gram evidence_supported check!
    expect(artifact.filteredUnsupportedCount).toBe(1);
    expect(artifact.issues).toHaveLength(1);
    expect(artifact.issues[0]?.anchorId).toBe('p3');
    expect(artifact.issues[0]?.evidenceSupported).toBe(true);
    expect(verifyWholeChapterQualityReview(artifact, sampleChapter)).toBe(true);

    // Same model -> correlatedJudge === true
    const selfJudged = parseWholeChapterQualityReview({
      raw: JSON.stringify({ summary: 'ok', strengths: [], issues: [] }),
      mode: 'style',
      chapterText: sampleChapter,
      targetTextHash: req.targetTextHash,
      messages: req.messages,
      responseCompletion: 'complete',
      reviewerIdentity: { provider: 'gemini', model: 'gemini-4-neon-high' },
      generatorIdentity: { provider: 'gemini', model: 'gemini-4-neon-high' },
    });
    expect(selfJudged.reviewer.correlatedJudge).toBe(true);

    // Unknown anchorId rejected outright (zero hallucinated anchors)
    expect(() =>
      parseWholeChapterQualityReview({
        raw: JSON.stringify({
          summary: 'bad',
          strengths: [],
          issues: [
            {
              dimension: 'pace',
              confidence: 'suggestion',
              anchorId: 'p999',
              reason: '不存在段落',
              suggestion: '修一下',
            },
          ],
        }),
        mode: 'quality',
        chapterText: sampleChapter,
        targetTextHash: req.targetTextHash,
        messages: req.messages,
        responseCompletion: 'complete',
        reviewerIdentity: { provider: 'gemini', model: 'gemini-4-neon-xhigh' },
      }),
    ).toThrow(/定位编号/);

    // Direct 6-gram check
    expect(
      verifySixGramEvidenceSupport(
        anchors[2]!.quote,
        '引文「空气仿佛凝固了，时间仿佛静止了」过密',
        sampleChapter,
      ).evidenceSupported,
    ).toBe(true);
    expect(
      verifySixGramEvidenceSupport(
        anchors[0]!.quote,
        '引文「完全凭空捏造的十几个字长句证据」冲突',
        sampleChapter,
      ).evidenceSupported,
    ).toBe(false);
  });

  it('applies Protected Quotes revision patches cleanly and rolls back if a protected quote is altered or duplicated', () => {
    const req = buildWholeChapterQualityReviewRequest({
      mode: 'style',
      chapterTitle: '药铺配药',
      chapterText: sampleChapter,
    });
    const report = parseWholeChapterQualityReview({
      raw: JSON.stringify({
        summary: '建议修订 p2 叙述与 p3 套话。',
        strengths: [],
        issues: [
          {
            dimension: 'voice',
            confidence: 'suggestion',
            anchorId: 'p2',
            reason: '后半句比喻可更克制。',
            suggestion: '把“稳如磐石”改成具体动作。',
          },
        ],
      }),
      mode: 'style',
      chapterText: sampleChapter,
      targetTextHash: req.targetTextHash,
      messages: req.messages,
      responseCompletion: 'complete',
      reviewerIdentity: { provider: 'gemini', model: 'gemini-4-neon-xhigh' },
    });

    const dialogueQuotes = extractUniqueDialogueQuotes(sampleChapter);
    expect(dialogueQuotes).toContain('“这味药不能少放一钱。”');

    const plan = freezeQualityRevisionPlan({
      chapterId: 'ch-01',
      report,
      originalText: sampleChapter,
      selectedIssueIds: [report.issues[0]!.id],
      protectedQuotes: dialogueQuotes,
    });
    // The protected dialogue quote is carved out of p2, leaving only the editable suffix span!
    expect(plan.allowedSpans).toHaveLength(1);
    expect(plan.allowedSpans[0]?.text).toBe('老掌柜头也不抬，手里的铜秤稳如磐石。');

    const revMsgs = buildQualityRevisionRequest({
      plan,
      report,
      originalText: sampleChapter,
    });
    expect(revMsgs[0]?.content).toContain('保护文字');

    const applied = applyQualityRevisionPatches({
      plan,
      originalText: sampleChapter,
      raw: JSON.stringify({
        edits: [
          {
            spanId: plan.allowedSpans[0]!.id,
            replacement: '老掌柜头也不抬，捏稳了秤杆。',
          },
        ],
      }),
    });
    expect(applied.ok).toBe(true);
    expect(applied.rolledBack).toBe(false);
    expect(applied.outputText).toContain('“这味药不能少放一钱。”老掌柜头也不抬，捏稳了秤杆。');
    expect(qualityRevisionProtectionError(plan, applied.outputText)).toBeNull();

    // Duplicating a protected quote inside replacement -> automatic rollback!
    const dupFail = applyQualityRevisionPatches({
      plan,
      originalText: sampleChapter,
      raw: JSON.stringify({
        edits: [
          {
            spanId: plan.allowedSpans[0]!.id,
            replacement: '“这味药不能少放一钱。”老掌柜点头。',
          },
        ],
      }),
    });
    expect(dupFail.ok).toBe(false);
    expect(dupFail.rolledBack).toBe(true);
    expect(dupFail.outputText).toBe(sampleChapter);
  });

  it('detects 0-LLM 6-dimension AI slop signals and exposes them via lint-node', async () => {
    const sloppyProse = [
      '空气仿佛凝固了，时间仿佛静止了，他眼中闪过一丝难以言喻的复杂的情绪，嘴角勾起一抹冷笑。',
      '这不是普通的交易，而是命运的抉择；既没有退路，又没有援军，更没有怜悯。',
      '“我知道了。”他说道。“你确定吗？”她说道。“我当然确定。”他说道。“那就出发。”她说道。',
      '然而，他们并不知道，一切才刚刚开始。',
    ].join('\n');

    const report = scanSixDimAiSlop(sloppyProse, { chapterId: 'ch-slop' });
    expect(report.dimensions.clicheDensity.hits).toBeGreaterThanOrEqual(3);
    expect(report.dimensions.parallelismOverload.hits).toBeGreaterThanOrEqual(2);
    expect(report.dimensions.abstractAdjectives.hits).toBeGreaterThanOrEqual(2);
    expect(report.dimensions.preachyEnding.hits).toBeGreaterThanOrEqual(1);
    expect(report.dimensions.dialogueTagMonotony.hits).toBeGreaterThanOrEqual(4);
    expect(report.overallScore).toBeGreaterThanOrEqual(35);
    expect(report.flaggedParagraphIds.length).toBeGreaterThanOrEqual(3);
    expect(report.lintIssues.length).toBeGreaterThanOrEqual(4);

    // Wire check inside lint-node
    const lintNode = createLintNode({
      getEngine: async () => ({
        upstream: { repo: 'test', commit: '0', ruleVersion: '1' },
        registry: { totalRules: 0, activeRules: 0, disabledRules: 0 },
        scanText: () => ({
          chapterId: 'ch-slop',
          issues: [],
          densityIssues: [],
          summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: sloppyProse.length },
          upstream: { repo: 'test', commit: '0', ruleVersion: '1' },
        }),
        filterByReview: (r) => r,
        projectAutoFixes: () => ({ patches: [], fixedText: sloppyProse, changed: false }),
      }),
    });
    const mockRun = {
      runId: 'r1',
      projectPath: '.',
      artifacts: { 'draft.initial': { text: sloppyProse, chapterId: 'ch-slop' } } as Record<
        string,
        unknown
      >,
    };
    const nodeRes = await lintNode.run({
      run: mockRun as never,
    });
    const art = nodeRes.artifact as { issues: unknown[] };
    const sixDimArtifact = mockRun.artifacts[LINT_SIX_DIM_SLOP_KEY] as
      | { overallScore: number }
      | undefined;
    expect(sixDimArtifact?.overallScore).toBe(report.overallScore);
    expect(art.issues.length).toBe(report.lintIssues.length);
  });

  it('performs [P#] surgical paragraph rewrite keeping untouched paragraphs byte-identical and enforcing scope', () => {
    const annotated = annotateParagraphsForSurgicalRewrite(sampleChapter);
    expect(annotated.annotatedText).toContain('[P3] 空气仿佛凝固了');

    const { plan } = buildSurgicalRewriteRequest({
      chapterId: 'ch-01',
      chapterText: sampleChapter,
      targets: [
        {
          paragraphId: 'P3',
          instruction: '去除空气仿佛凝固等套话，改为具体动作停顿',
        },
      ],
    });

    const applied = applySurgicalParagraphRewrites({
      plan,
      originalText: sampleChapter,
      raw: JSON.stringify({
        rewrites: [
          {
            paragraphId: 'P3',
            text: '[P3] 屋里静了下来，秤砣在半空晃了两下才停住。',
          },
        ],
      }),
    });
    expect(applied.ok).toBe(true);
    expect(applied.appliedParagraphIds).toEqual(['P3']);
    // Leading [P3] echo stripped cleanly & P1/P2/P4 preserved verbatim
    expect(applied.outputText).toContain('屋里静了下来，秤砣在半空晃了两下才停住。');
    expect(applied.outputText).not.toContain('[P3]');
    expect(applied.outputText).toContain(
      '“这味药不能少放一钱。”老掌柜头也不抬，手里的铜秤稳如磐石。',
    );

    // Unauthorized P1 edit -> rollback!
    const unauthorized = applySurgicalParagraphRewrites({
      plan,
      originalText: sampleChapter,
      raw: JSON.stringify({
        rewrites: [{ paragraphId: 'P1', text: '越权篡改第一段' }],
      }),
    });
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.rolledBack).toBe(true);
    expect(unauthorized.outputText).toBe(sampleChapter);
  });

  it('learns style Few-Shot pairs from author revision diffs (#1) and compiles 5-dim anti-dogmatic workshop rules', () => {
    const aiDraft =
      '空气仿佛凝固了，他眼中闪过一丝难以言喻的复杂的情绪，随后他把退票单推回去，没有签字。他用拒绝签字表明了自己的拒绝。然而，一切才刚刚开始。';
    const authorFinal = '他把退票单推回去，没有签字。“退不了就留着。”他说。';

    const pair = createStyleRevisionPair({
      sourceChapterId: 'ch-01',
      chapterTitle: '退票风波',
      beforeText: aiDraft,
      afterText: authorFinal,
      authorNote: '保留克制动作，删掉所有总结与套话',
      capturedAt: 1700000000000,
    });
    expect(pair).not.toBeNull();
    expect(pair!.status).toBe('pending');
    expect(pair!.signals.charRatio).toBeLessThan(0.85);
    expect(pair!.signals.slopScoreReduction).toBeGreaterThan(0);

    let pairs = upsertStyleRevisionPair([], pair!);
    // Pending pairs are not injected by default until author approves
    expect(formatStyleFewShotPairs(pairs)).toBe('');

    pairs = reviewStyleRevisionPair(pairs, { type: 'approve', id: pair!.id });
    const roundTripped = parseStyleRevisionPairs(JSON.stringify(pairs));
    expect(roundTripped).toHaveLength(1);
    expect(roundTripped[0]?.status).toBe('approved');

    const profile = extractStylePreferenceProfile(roundTripped);
    expect(profile.approvedPairCount).toBe(1);
    expect(profile.topTraits.length).toBeGreaterThan(0);

    const feedback = createStyleCalibrationFeedback({
      verdict: 'closer',
      note: '动作衔接更利落了',
      sourceText: aiDraft,
      resultText: authorFinal,
    });
    expect(formatStyleCalibrationFeedback([feedback])).toContain('接近作者风格');

    const styleBlock = compileLearnedStylePromptBlock({
      pairs: roundTripped,
      calibrationFeedback: [feedback],
    });
    expect(styleBlock).toContain('退票风波');
    expect(styleBlock).toContain('动作衔接更利落了');

    expect(ANTI_AI_WORKSHOP_DIMENSIONS).toHaveLength(5);
    const rulesBlock = compileAntiAiCraftWorkshopRules({ includeExamples: true });
    expect(rulesBlock).toContain('DEAI-FAITHFUL');
    expect(rulesBlock).toContain('DEAI-VOICE');
    const prompt = buildAntiAiWorkshopPrompt({ dimension: 'detail', text: '测试片段' });
    expect(prompt.system).toContain('不输出 AI 概率百分比');
    expect(prompt.user).toContain('DEAI-DETAIL');
    expect(() =>
      buildAntiAiWorkshopPrompt({ dimension: 'unknown-dim' as never, text: '测试' }),
    ).toThrow(/未知去 AI 味工坊维度/);
  });

  it('R1 regressions: budget Fail-Closed, non-sticky flashback, worldPatch isolation, CRLF rewrite, JSON array spacing & <系统提示> protection', async () => {
    // 1. Unknown mode Fail-Closed -> suggest; NaN maxLlmCalls -> 2; remainingOperationalTokens <= 0 -> skipped-off
    const unknownMode = evaluatePostWriteBudgetGate({ mode: 'bogus' as never }, '正文');
    expect(unknownMode.mode).toBe('suggest');
    expect(unknownMode.autoApplyAllowed).toBe(false);

    const nanCalls = evaluatePostWriteBudgetGate(
      { mode: 'auto-with-budget', maxLlmCallsPerChapter: Number.NaN },
      '正文',
    );
    expect(nanCalls.allowedLlmCalls).toBe(2);

    const zeroRem = evaluatePostWriteBudgetGate(
      { mode: 'auto-with-budget', remainingOperationalTokens: 0 },
      '正文',
    );
    expect(zeroRem.decision).toBe('skipped-off');
    expect(zeroRem.shouldRunLlm).toBe(false);

    // 2. Non-sticky single-sentence flashback mention does NOT poison subsequent present-tense paragraphs
    const nonSticky = detectFlashbackParagraphs([
      { text: '他想起十年前那柄铁剑。' },
      { text: '此刻门外马蹄声渐近，他提灯推开院门。' },
      { text: '来人递上一封火漆密信。' },
    ]);
    expect(nonSticky.map((f) => f.isFlashback)).toEqual([true, false, false]);

    // 3. Flashback-tagged worldPatches isolated + effectiveStoryTime immune to unisolated LLM storyTime jump + runPrimary try/catch
    const fbGen = vi.fn<GenerateFn>(async (_m, sys) => {
      if (sys.includes('必成通道 #1')) {
        return {
          content: JSON.stringify({
            storyTime: 999, // rogue unisolated jump MUST NOT override baseStoryTime + mainDeltaDays!
            title: '隔离测试',
            synopsis: '测试回忆隔离。',
            worldPatches: [
              {
                axis: 'physical',
                subjectId: 'c1',
                path: 'hp',
                op: 'set',
                value: 10,
                summary: '旧伤',
                paragraphTag: '[p1]',
              },
              {
                axis: 'physical',
                subjectId: 'c1',
                path: 'loc',
                op: 'set',
                value: '院门',
                summary: '当下',
                paragraphTag: 'p2',
              },
            ],
            foreshadowDeltas: [],
            timelineEvents: [
              {
                what: '回忆旧伤',
                storyTimeDeltaDays: 50,
                paragraphTag: '[P1]',
                isFlashback: false,
              },
              { what: '推门接信', storyTimeDeltaDays: 1, paragraphTag: 'p2', isFlashback: false },
            ],
            emotionDelta: null,
            end: true,
          }),
          finishReason: 'stop',
        };
      }
      return {
        content: JSON.stringify({ entityCandidates: [], relationshipChanges: [], end: true }),
        finishReason: 'stop',
      };
    });
    const fbRes = await runCompactPostWritePipeline({
      chapterId: 'ch-fb',
      chapterText: '他想起十年前那柄铁剑。\n此刻门外马蹄声渐近，他提灯推开院门。',
      baseStoryTime: 10,
      llmDeps: { generate: fbGen },
    });
    expect(fbRes.ok).toBe(true);
    expect(fbRes.effectiveStoryTime).toBe(11);
    const wsArt = fbRes.artifacts['world_state.events'] as {
      patches: unknown[];
      isolatedFlashbackPatches: unknown[];
    };
    expect(wsArt.patches).toHaveLength(1);
    expect(wsArt.isolatedFlashbackPatches).toHaveLength(1);

    // runPrimary throwing non-AbortError returns ok=false instead of crashing
    const throwGen = vi.fn<GenerateFn>(async () => {
      throw new Error('upstream-502');
    });
    const failedRes = await runCompactPostWritePipeline({
      chapterId: 'ch-err',
      chapterText: '正文。',
      llmDeps: { generate: throwGen },
    });
    expect(failedRes.ok).toBe(false);
    expect(failedRes.primaryError).toContain('upstream-502');

    // 4. CRLF Windows line endings in paragraphSurgicalRewrite
    const crlfChapter = '第一段原文。\r\n第二段套话空气仿佛凝固。\r\n第三段尾声。';
    const { plan: crlfPlan } = buildSurgicalRewriteRequest({
      chapterId: 'ch-crlf',
      chapterText: crlfChapter,
      targets: [{ paragraphId: 'P2', instruction: '精简' }],
    });
    const crlfApplied = applySurgicalParagraphRewrites({
      plan: crlfPlan,
      originalText: crlfChapter,
      raw: JSON.stringify({ rewrites: [{ paragraphId: 'P2', text: '第二段改后。' }] }),
    });
    expect(crlfApplied.ok).toBe(true);
    expect(crlfApplied.outputText).toBe('第一段原文。\r\n第二段改后。\r\n第三段尾声。');

    // 5. safeJsonRepair: whitespace/newline-separated array strings & `[P1]` prose outside JSON
    const spacedArray = repairSafeJsonSyntax('{"tags":["悬疑" "日常"\n"成长"]}');
    expect(spacedArray).not.toBeNull();
    expect(JSON.parse(spacedArray!.text)).toEqual({ tags: ['悬疑', '日常', '成长'] });
    const withProseTag = normalizeCreativeJsonEnvelope('针对 [P1] 的解析结果：{"ok":true}');
    expect(withProseTag.ok).toBe(true);
    expect(withProseTag.value).toEqual({ ok: true });

    // 6. Cross-chapter 8-gram repetition detection in aiSlopSixDimDetector
    const prevCh = '他推开斑驳木门听见屋檐落雨嘀嗒作响然后缓步走向柜台前坐下。';
    const currCh = '次日清晨他推开斑驳木门听见屋檐落雨嘀嗒作响然后缓步走向柜台前坐下。';
    const crossRep = scanSixDimAiSlop(currCh, { chapterId: 'ch-2', previousChapterText: prevCh });
    expect(crossRep.crossChapterEightGram?.overlapRatio).toBeGreaterThan(0.5);
    expect(crossRep.lintIssues.some((i) => i.ruleId === 'closure.slop6.cross-chapter-8gram')).toBe(
      true,
    );

    // 7. styleLearningEngine protects `<系统提示：...>` angle-bracket prose & validates malformed signals
    const anglePair = createStyleRevisionPair({
      chapterTitle: '系统提示章',
      beforeText: '<系统提示：任务激活>空气仿佛凝固了。',
      afterText: '<系统提示：任务激活>他收起了长刀。',
    });
    expect(anglePair?.afterText).toContain('<系统提示：任务激活>');
    const malformedParsed = parseStyleRevisionPairs(
      JSON.stringify([
        {
          id: 'm1',
          sourceChapterId: 'c1',
          chapterTitle: '坏信号',
          beforeText: '原句一。',
          afterText: '改句二。',
          status: 'approved',
          signals: { charRatio: 'NaN', inferredTraits: 'not-array' },
          capturedAt: 1700000000000,
        },
      ]),
    );
    expect(malformedParsed).toHaveLength(1);
    expect(Array.isArray(malformedParsed[0]!.signals.inferredTraits)).toBe(true);
    expect(Number.isFinite(malformedParsed[0]!.signals.charRatio)).toBe(true);

    // 8. Punctuation-only anchor verified safely in anchorQualityReview
    expect(
      verifySixGramEvidenceSupport('……', '此处省略号过多', '他停顿了。\n……\n然后走了。')
        .evidenceSupported,
    ).toBe(true);
  });
});
