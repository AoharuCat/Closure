import { describe, expect, it } from 'vitest';
import {
  resolveEffectivePhilosophyLens,
  type PlanVsDraftAuditVerdict,
  type SceneNode,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import {
  alignExcerptToCompleteRhythmUnit,
  computeScreenwritingProseScales,
  formatTextAsTypographicSkeleton,
} from '../src/lint/screenwritingProseScales';
import {
  computeLiteraryStylometrics,
  detectPseudoTransitionFormulas,
  scanSixDimAiSlop,
} from '../src/lint/aiSlopSixDimDetector';
import {
  buildNegativeMicroProbePrompt,
  detectFlatPoliteExchanges,
  detectUnprimedEmotionFlood,
  evaluateProseLightSourceIntentFitness,
  extractCompleteReviewExcerpt,
  PROSE_MICRO_PROBE_IDS,
  runNegativeMicroProbe,
  scanEpCraftProbes,
  type ProseJudgeLlmRunner,
} from '../src/prose';
import {
  buildEp20SurgicalRewriteGuidance,
  buildSurgicalRewriteRequest,
} from '../src/nodes/paragraphSurgicalRewrite';
import { runScreenwritingProseAuditor } from '../src/nodes/screenwritingProseAuditor';
import {
  compileChapterTypedWave7Guidance,
  compileEffectivePhilosophyCraftInjection,
} from '../src/context/preWriteCraftInjection';
import { summarizeSceneForDirector } from '../src/tool/write-chapter';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_w21a_test',
    status: 'running',
    currentNodeId: null,
    projectPath: '.',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('Wave 21A · 1) EP18 书面条理 4-Dim 0-LLM Metrics & Skeleton Transformer', () => {
  it('formatTextAsTypographicSkeleton replaces CJK/Latin/digits with uniform placeholder while preserving line breaks, quotes, and punctuation', () => {
    const raw = ['“你先走！”陈砚按住Door-3门栓，低声道。', '「等等……账本还在——第12页？」'].join(
      '\n',
    );

    const skeleton = formatTextAsTypographicSkeleton(raw);
    expect(skeleton).toBe(
      ['“口口口！”口口口口口口口口-口口口，口口口。', '「口口……口口口口——口口口口？」'].join('\n'),
    );
    expect(skeleton).toContain('\n');
    expect(skeleton).toContain('“');
    expect(skeleton).toContain('”');
    expect(skeleton).toContain('「');
    expect(skeleton).toContain('」');
    expect(skeleton).toContain('……');
    expect(skeleton).toContain('——');
    expect(skeleton.replace(/口/g, '')).not.toMatch(/[\u4e00-\u9fffA-Za-z0-9]/u);

    expect(formatTextAsTypographicSkeleton('你好，世界！', '■')).toBe('■■，■■！');
    expect(formatTextAsTypographicSkeleton('')).toBe('');

    // Single-source 10-locale coverage: accented Latin (fr/es/de/pt) + Cyrillic (ru)
    const multiLocale = 'Café, Straße — Привет, 42!';
    const maskedMulti = formatTextAsTypographicSkeleton(multiLocale);
    expect(maskedMulti).toBe('口口口口, 口口口口口口 — 口口口口口口, 口口!');
    expect(maskedMulti.replace(/口/g, '')).toBe(',  — , !');
  });

  it('a) dialogueDescClusterScore distinguishes monotonous 1:1 ping-pong from cohesive clusters and deliberate single-line emphasis', () => {
    const pingPong = [
      '“你来了？”',
      '门外的风吹过青石巷，檐角油灯微微晃动。',
      '“刚下船。”',
      '茶壶嘴冒出一缕白气，桌布边角还沾着水渍。',
      '“东西带了吗？”',
      '远处钟声沉沉响起，雨点砸在瓦片上沙沙作响。',
    ].join('\n');

    const cohesiveClusters = [
      '“你来了？”',
      '“刚下船。”',
      '“东西带了吗？”',
      '门外的风吹过青石巷，檐角油灯微微晃动。',
      '茶壶嘴冒出一缕白气，桌布边角还沾着水渍。',
      '远处钟声沉沉响起，雨点砸在瓦片上沙沙作响。',
    ].join('\n');

    const singleLineEmphasis = [
      '门外的风吹过青石巷，檐角油灯微微晃动。',
      '茶壶嘴冒出一缕白气，案上的账册被压在铜镇纸下。',
      '“他死了。”',
      '屋里没人动，连檐角滴水的声响都显得刺耳。',
      '烛芯爆出一颗火花，照亮门缝后那半截靴尖。',
    ].join('\n');

    const pingReport = computeScreenwritingProseScales(pingPong);
    const clusterReport = computeScreenwritingProseScales(cohesiveClusters);
    const emphasisReport = computeScreenwritingProseScales(singleLineEmphasis);

    expect(pingReport.dialogueDescClusterScore).toBeLessThan(0.3);
    expect(pingReport.dialogueDescClusterProfile?.pattern).toBe('ping_pong');

    expect(clusterReport.dialogueDescClusterScore).toBeGreaterThanOrEqual(0.8);
    expect(clusterReport.dialogueDescClusterProfile?.pattern).toBe('clustered');

    expect(emphasisReport.dialogueDescClusterScore).toBeGreaterThanOrEqual(0.8);
    expect(emphasisReport.dialogueDescClusterProfile?.singleLineEmphasisCount).toBe(1);
    expect(emphasisReport.dialogueDescClusterProfile?.pattern).toBe('clustered');
  });

  it('b) dialogueLengthAsymmetryShift detects abrupt single-speaker turn-length reversal while staying quiet on balanced exchanges', () => {
    const shiftedExchange = [
      '“昨晚去哪了？”',
      '“城南仓库。”',
      '“看见谁了？”',
      '“没人，就我自己，门锁着，灯没开，账本还在柜子里，我什么都没碰，你别老用那种眼神盯着我行不行？”',
    ].join('\n');

    const balancedExchange = ['“昨晚去哪了？”', '“城南仓库。”', '“账本呢？”', '“还在柜里。”'].join(
      '\n',
    );

    const shiftReport = computeScreenwritingProseScales(shiftedExchange);
    const balancedReport = computeScreenwritingProseScales(balancedExchange);

    expect(shiftReport.dialogueLengthAsymmetryShift?.detected).toBe(true);
    expect(shiftReport.dialogueLengthAsymmetryShift?.maxLengthRatio).toBeGreaterThanOrEqual(2.5);
    expect(shiftReport.dialogueLengthAsymmetryShift?.shiftParagraphIds).toContain('P4');

    expect(balancedReport.dialogueLengthAsymmetryShift?.detected).toBe(false);
  });

  it('c) clauseNodeWaveProfile detects dense-short bursts, 0–2 node anaerobic slow-mo closeups, and wave contrast', () => {
    const waveText = [
      '他转身、拔刀、跨步、劈落，一气呵成。',
      '门开，风进，灯灭，刃起，血落。',
      '铁锈斑斑的铜门在潮湿的夜风里缓缓推开一道仅容半身挤入的窄缝。',
      '烛火摇晃，茶烟升起，桌角水痕顺着木纹慢慢渗进砖缝里。',
    ].join('\n');

    const flatText = [
      '他走进院子，看见树下摆着一张旧木桌。',
      '桌上放着茶壶，旁边还有两个缺口瓷碗。',
      '掌柜坐在椅上，手里正翻着一本薄册子。',
    ].join('\n');

    const waveReport = computeScreenwritingProseScales(waveText);
    const flatReport = computeScreenwritingProseScales(flatText);

    expect(waveReport.clauseNodeWaveProfile?.anaerobicCloseupCount).toBeGreaterThanOrEqual(1);
    expect(waveReport.clauseNodeWaveProfile?.denseShortBurstCount).toBeGreaterThanOrEqual(2);
    expect(waveReport.clauseNodeWaveProfile?.hasWaveContrast).toBe(true);
    expect(waveReport.clauseNodeWaveProfile?.clauseNodeAvg).toBeGreaterThan(1);

    expect(flatReport.clauseNodeWaveProfile?.anaerobicCloseupCount).toBe(0);
    expect(flatReport.clauseNodeWaveProfile?.denseShortBurstCount).toBe(0);
    expect(flatReport.clauseNodeWaveProfile?.hasWaveContrast).toBe(false);
  });

  it('d) emotionalPunctuationDensity tracks all 5 marks and explicitly exempts steady_cool / restrained prose from false penalties', () => {
    const restrainedText = [
      '陈砚把茶碗推回桌沿，平静地合上账册，起身扣好衣领。',
      '外面雨势不大，石板路泛着浅灰水光，他顺着廊檐慢慢走到门口。',
    ].join('\n');

    const noisyText = [
      '“你疯了吗？！怎么可能……难道、难道连你也——不可能！”',
      '“住手！别过来！求你了……我真的、真的什么都没做——啊！”',
    ].join('\n');

    const steadyReport = computeScreenwritingProseScales(restrainedText, {
      expressionLight: 'steady_cool',
    });
    expect(steadyReport.emotionalPunctuationDensity?.restrainedStyleExempt).toBe(true);
    expect(steadyReport.emotionalPunctuationDensity?.alert).toBe(false);
    expect(steadyReport.emotionalPunctuationDensity?.note).toContain('steady_cool');

    const noisyReport = computeScreenwritingProseScales(noisyText, {
      expressionLight: 'dramatic_immersion',
    });
    expect(noisyReport.emotionalPunctuationDensity?.restrainedStyleExempt).toBe(false);
    expect(noisyReport.emotionalPunctuationDensity?.counts.dunhao).toBeGreaterThanOrEqual(2);
    expect(noisyReport.emotionalPunctuationDensity?.counts.ellipsis).toBeGreaterThanOrEqual(2);
    expect(noisyReport.emotionalPunctuationDensity?.counts.exclamation).toBeGreaterThanOrEqual(4);
    expect(noisyReport.emotionalPunctuationDensity?.counts.question).toBeGreaterThanOrEqual(1);
    expect(noisyReport.emotionalPunctuationDensity?.counts.emDash).toBeGreaterThanOrEqual(2);
    expect(noisyReport.emotionalPunctuationDensity?.alert).toBe(true);

    // P1-2: Non-'!' punctuation spam (……/？/——/、) must NOT be auto-exempted as steady_cool
    const nonBangSpam = [
      '“你到底……怎么了？难道、难道连这点事——都要瞒着我吗？”',
      '“不是……可是、可是他们——真的会来吗？万一、万一……”',
    ].join('\n');
    const spamReport = computeScreenwritingProseScales(nonBangSpam);
    expect(spamReport.emotionalPunctuationDensity?.restrainedStyleExempt).toBe(false);
    expect(spamReport.emotionalPunctuationDensity?.alert).toBe(true);

    // Explicit steady_cool forwards cleanly through computeLiteraryStylometrics
    const styloSteady = computeLiteraryStylometrics(nonBangSpam, {
      expressionLight: 'steady_cool',
    });
    expect(styloSteady.screenwritingScales.emotionalPunctuationDensity?.restrainedStyleExempt).toBe(
      true,
    );
    expect(styloSteady.screenwritingScales.emotionalPunctuationDensity?.alert).toBe(false);
  });
});

describe('Wave 21A · 2) EP19 flat_polite_exchange, EP20 unprimedEmotionFlood & EP22 pseudoTransitionFormula Probes', () => {
  it('EP19 detects >=4-turn flat polite Q&A exchanges (distinct from staticExpositionStallRatio) while sparing tense exchanges', () => {
    const politeInfoDump = [
      '“你好，请问这里是北境盐务司吗？”',
      '“是的，请坐。按照规定新来的商队都要先登记。”',
      '“谢谢，请问登记需要准备哪些材料？”',
      '“是这样的，因为税制调整，所以需要路引和货单。”',
      '“原来如此，明白了，多谢告知。”',
    ].join('\n');

    const tenseConflict = [
      '“账本呢？”陈砚一掌拍桌，茶碗蹦起半寸。',
      '“少废话，凭什么给你看！”掌柜冷笑一声退后半步。',
      '“凭你袖口那枚官印——昨晚巡检司丢的就是它！”',
      '“你敢污蔑我？！”',
    ].join('\n');

    const politeScales = computeScreenwritingProseScales(politeInfoDump);
    expect(politeScales.staticExpositionStallRatio).toBe(0); // distinct from static exposition!

    const politeProbe = detectFlatPoliteExchanges(politeInfoDump);
    expect(politeProbe.detected).toBe(true);
    expect(politeProbe.exchanges[0]?.turnCount).toBe(5);
    expect(politeProbe.exchanges[0]?.rewriteHint).toContain('表演策源');

    const tenseProbe = detectFlatPoliteExchanges(tenseConflict);
    expect(tenseProbe.detected).toBe(false);

    // P1-1: Calm / subtext pure-dialogue poker-face negotiation must NOT be falsely flagged
    const calmSubtextDialogue = [
      '“账册少了一页。”',
      '“我没翻过第三栏。”',
      '“印泥还是湿的。”',
      '“城南昨晚下雨，纸容易返潮。”',
      '“我要见管库房的人，条件免谈，拿证据说话。”',
    ].join('\n');
    expect(detectFlatPoliteExchanges(calmSubtextDialogue).detected).toBe(false);
  });

  it('EP20 detects unprimedEmotionFlood with zero preceding contrast priming and clears contrast/sensory-primed passages', () => {
    const unprimedFlood = [
      '她生得倾国倾城、美得不可方物，一双娇艳欲滴的眸子勾魂摄魄，极致的美丽与暧昧气息撩人心弦，令他心潮澎湃、深情款款。',
    ].join('\n');

    const contrastPrimed = [
      '灶房里满是油烟和发黄的旧墙皮，案台上摆着两只粗糙的破碗，她往常素来寡言冷淡，穿着洗得发白的素净麻衣。',
      '直到炉火映上眼尾，那抹绝美与柔情似水的弧度才骤然惊艳，令他一时心潮澎湃。',
    ].join('\n');

    // P2-1: Sensory/action-grounded short mourning climax must NOT be falsely flagged
    const sensoryGroundedClimax = [
      '细雨打在灵堂檐下，香灰落进青铜炉，他合上木箱扣好铜锁。',
      '他只觉心如刀绞、热泪盈眶。',
    ].join('\n');

    const floodReport = detectUnprimedEmotionFlood(unprimedFlood);
    expect(floodReport.detected).toBe(true);
    expect(floodReport.paragraphIds).toEqual(['P1']);
    expect(floodReport.hits[0]?.matchedTerms.length).toBeGreaterThanOrEqual(3);
    expect(floodReport.hits[0]?.rewriteHint).toContain('以垫为主');

    const primedReport = detectUnprimedEmotionFlood(contrastPrimed);
    expect(primedReport.detected).toBe(false);
    expect(detectUnprimedEmotionFlood(sensoryGroundedClimax).detected).toBe(false);
  });

  it('EP22 detects pseudoTransitionFormula with 3-paradigm rewrite hints while keeping 6-dim scoring & 7 Probe IDs backward compatible', async () => {
    const text = [
      '陈砚把信纸放在桌上。',
      '场中气氛骤然一变，空气仿佛凝固了一般，四周瞬间安静下来。',
      '掌柜低头看了眼落款，没接话。',
    ].join('\n');

    const pseudoReport = detectPseudoTransitionFormulas(text);
    expect(pseudoReport.detected).toBe(true);
    expect(pseudoReport.samples).toContain('场中气氛骤然一变');
    expect(pseudoReport.samples.some((s) => s.includes('空气仿佛凝固'))).toBe(true);
    expect(pseudoReport.hits[0]?.rewriteHint).toContain('三要素切入');
    expect(pseudoReport.hits[0]?.rewriteHint).toContain('强情绪砸场');
    expect(pseudoReport.hits[0]?.rewriteHint).toContain('定论吐槽做结');

    const slopReport = scanSixDimAiSlop(text, { chapterId: 'ch-ep22' });
    expect(slopReport.pseudoTransitionFormula?.detected).toBe(true);
    expect(
      slopReport.lintIssues.some((i) => i.ruleId === 'closure.slop6.pseudo-transition-formula'),
    ).toBe(true);

    // Backward compatibility: PROSE_MICRO_PROBE_IDS stays exact length 7
    expect(PROSE_MICRO_PROBE_IDS).toHaveLength(7);

    const combined = scanEpCraftProbes(text);
    expect(combined.pseudoTransitionFormula.detected).toBe(true);

    const fakeRunner: ProseJudgeLlmRunner = async () =>
      JSON.stringify({
        adjectiveStripSurvival: {
          passed: true,
          survivalRatio: 0.85,
          verdict: 'ok',
          weakSentences: [],
        },
        voiceMaskDistinction: {
          passed: true,
          distinguishableRatio: 0.85,
          verdict: 'ok',
          blurredPairs: [],
        },
        lineLevelDefects: [
          {
            defectKind: 'pseudo_transition_formula',
            paragraphId: 'P2',
            originalSentence: '场中气氛骤然一变，空气仿佛凝固了一般。',
            diagnosis: '旁白式伪进展宣告',
            surgicalRewriteSample: '“滚出去。”掌柜把茶碗扣在信纸上。',
            severity: 'medium',
          },
        ],
        dramaticPolarityBalance: { polarityShifts: 1, screenplayDrynessRisk: 'low', verdict: 'ok' },
        summaryVerdict: '需替换伪进展旁白',
      });

    const probeResult = await runNegativeMicroProbe({ text, llmRunner: fakeRunner });
    expect(probeResult?.epCraftProbes?.pseudoTransitionFormula.detected).toBe(true);
    expect(probeResult?.lineLevelDefects[0]?.defectKind).toBe('pseudo_transition_formula');
  });
});

describe('Wave 21A · 3) EP20 Surgical Rewrite Guidance (4-Layout & 以垫为主)', () => {
  it('injects concise EP20 4-layout & 以垫为主 rewrite guidance when triggered by unprimedEmotionFlood or adjective/cliche clutter, and skips on factual edits', () => {
    const chapter = [
      '她生得倾国倾城、美得不可方物，娇艳欲滴的神情摄人心魄，极致的暧昧令人心潮澎湃。',
      '陈砚推开铁门，把钥匙放进抽屉。',
    ].join('\n');

    const floodedReq = buildSurgicalRewriteRequest({
      chapterId: 'ch-01',
      chapterText: chapter,
      targets: [
        {
          paragraphId: 'P1',
          instruction: '优化这段情感描写',
          defectKinds: ['unprimed_emotion_flood'],
        },
      ],
    });
    expect(floodedReq.plan.ep20GuidanceInjected).toBe(true);
    const userMsg = floodedReq.messages[1]!.content;
    expect(userMsg).toContain('以垫为主');
    expect(userMsg).toContain('多多益善');
    expect(userMsg).toContain('万里挑一');
    expect(userMsg).toContain('对立平分');
    expect(userMsg).toContain('数三');
    expect(userMsg).toContain('保留作者原本词汇品味');

    // Auto-detection from target text even without explicit defectKinds
    const autoGuidance = buildEp20SurgicalRewriteGuidance({
      targets: [{ paragraphId: 'P1', instruction: '微调本段' }],
      targetTexts: [chapter.split('\n')[0]!],
    });
    expect(autoGuidance).not.toBeNull();
    expect(autoGuidance).toContain('以垫为主');

    // Unrelated factual edit does NOT inject EP20 clutter
    const plainReq = buildSurgicalRewriteRequest({
      chapterId: 'ch-01',
      chapterText: chapter,
      targets: [{ paragraphId: 'P2', instruction: '把抽屉改为木匣以对齐前文道具名' }],
    });
    expect(plainReq.plan.ep20GuidanceInjected).toBeUndefined();
    expect(plainReq.messages[1]!.content).not.toContain('多多益善');
  });
});

describe('Wave 21A · 4) EP22 Complete 3-Sense Unit Review Window Slicing', () => {
  it('snaps raw mid-paragraph offsets outward to complete 3-sense units while respecting scene breaks and maxChars', () => {
    const scene1 = [
      '檐下铜铃被夜风撞响，小贩远远吆喝着收摊，茶馆门口一下子空出半条街。',
      '接着陈砚跨进门槛，把那张被雨水泡软的借据按在掌柜手背上。',
      '“利息我替他清了，底账该拿出来了吧？”',
      '掌柜盯着印泥看了两息，冷笑一声合上算盘，起身关上门闩。',
    ].join('\n');
    const scene2 = [
      '***',
      '次日清晨，码头的雾还没散尽。',
      '巡检司的马车停在石阶下，车帘掀开了一角。',
    ].join('\n');
    const fullText = `${scene1}\n${scene2}`;

    // Slice starting right in the middle of P2 ("把那张被雨水") to middle of P3
    const midP2 = fullText.indexOf('把那张被雨水');
    const midP3 = fullText.indexOf('底账该拿出来');
    const aligned = alignExcerptToCompleteRhythmUnit(fullText, midP2, midP3, 600);

    expect(aligned.expandedToUnitBoundary).toBe(true);
    expect(aligned.excerpt).toContain('檐下铜铃被夜风撞响'); // snapped back to 开始感
    expect(aligned.excerpt).toContain('起身关上门闩'); // snapped forward to 结束感
    expect(aligned.excerpt).not.toContain('次日清晨'); // MUST NOT cross *** scene break!
    expect(fullText.slice(aligned.startOffset, aligned.endOffset)).toBe(aligned.excerpt);

    // Barrel wrapper matches exact behavior
    const viaBlindJudge = extractCompleteReviewExcerpt(fullText, midP2, midP3, 600);
    expect(viaBlindJudge).toEqual(aligned);

    // Respects tight maxChars strictly even when initial paragraph span exceeds maxChars (P2-3)
    const tight = alignExcerptToCompleteRhythmUnit(fullText, midP2, midP3, 75);
    expect(tight.excerpt.length).toBeLessThanOrEqual(75);
    expect(fullText.slice(tight.startOffset, tight.endOffset)).toBe(tight.excerpt);

    const longSinglePara =
      '第一句交代码头夜雨的冷清气氛与守夜人的疲惫神情。第二句写陈砚推门亮出铜牌震住全场的干脆动作。第三句是掌柜合上算盘后的低声妥协与退让。';
    const cappedLong = alignExcerptToCompleteRhythmUnit(
      longSinglePara,
      0,
      longSinglePara.length,
      55,
    );
    expect(cappedLong.excerpt.length).toBeLessThanOrEqual(55);
    expect(cappedLong.excerpt.endsWith('。')).toBe(true);
  });

  it('wires complete 3-sense unit alignment into buildNegativeMicroProbePrompt & screenwritingProseAuditor excerptRange', async () => {
    const fullText = [
      '雨点砸在瓦片上，巷口巡夜梆子刚敲过三更。',
      '接着林默推门进屋，把湿漉漉的账册甩在桌上。',
      '老周合上烟盒起身灭灯，转身走进里间。',
    ].join('\n');
    const midStart = fullText.indexOf('把湿漉漉');
    const midEnd = fullText.indexOf('甩在桌上') + 2;

    const prompt = buildNegativeMicroProbePrompt({
      text: fullText,
      excerptRange: { startOffset: midStart, endOffset: midEnd },
    });
    expect(prompt.alignedExcerptWindow?.expandedToUnitBoundary).toBe(true);
    expect(prompt.user).toContain('雨点砸在瓦片上');
    expect(prompt.user).toContain('转身走进里间');

    const fakeVerdict: PlanVsDraftAuditVerdict = {
      classification: 'aligned',
      fiveSignals: {
        goalAndObstacleHonor: 'pass',
        polarityTurnDelivered: 'pass',
        infoGapAndIronyIntact: 'pass',
        stagingAndBlockingGrounded: 'pass',
        voiceAndProseCalibrationMatch: 'pass',
      },
      rationale: '三感节奏完整，执行到位。',
      organicElevationHighlights: [],
      executionDriftBlockers: [],
      sceneCraftFindings: [],
      recommendedAction: 'accept',
    };
    let capturedPrompt = '';
    const generate: GenerateFn = async (messages) => {
      capturedPrompt = String(messages[0]?.content ?? '');
      return { content: JSON.stringify(fakeVerdict) };
    };

    const audit = await runScreenwritingProseAuditor({
      run: makeRun({}),
      draftText: fullText,
      excerptRange: { startOffset: midStart, endOffset: midEnd },
      generate,
    });
    expect(audit.ok).toBe(true);
    expect(audit.alignedExcerptWindow?.expandedToUnitBoundary).toBe(true);
    expect(capturedPrompt).toContain('雨点砸在瓦片上');
    expect(capturedPrompt).toContain('转身走进里间');
  });
});

describe('Wave 21A · 5) Non-Exclusive Multi-Scale Philosophy Lens Injection & Auditing', () => {
  it('resolves scene > episode > phase > book lens precedence in preWriteCraftInjection & director summary without forcing emotion_drive rules', () => {
    const book = { archetypes: ['emotion_drive' as const] };
    const phaseBudget = { activePhilosophyLens: ['setting_collision' as const] };
    const episodeBudget = { activePhilosophyLens: ['theme_academy' as const] };
    const scene = {
      activePhilosophyLens: ['plot_drive' as const],
      staging: {
        performanceMotivation: {
          source: 'character_source' as const,
          beatHook: '伙计故意打翻茶壶制造空档偷换账册',
          respectsStoryMotive: true,
        },
      },
    };

    const resolved = resolveEffectivePhilosophyLens({ book, phaseBudget, episodeBudget, scene });
    expect(resolved.source).toBe('scene');
    expect(resolved.effectiveArchetypes).toEqual(['plot_drive']);
    expect(resolved.inherited).toBe(false);

    const injection = compileEffectivePhilosophyCraftInjection({
      book,
      phaseBudget,
      episodeBudget,
      scene,
    });
    expect(injection).not.toBeNull();
    expect(injection!.effectivePhilosophyLens.source).toBe('scene');
    expect(injection!.text).toContain('剧情流(plot_drive)');
    expect(injection!.text).toContain('局部切换');
    expect(injection!.text).toContain('非情绪流段位不强行灌入高燃独白');
    expect(injection!.text).toContain('EP19 表演动机（角色策源）');
    expect(injection!.text).not.toContain('先定压抑→释放情绪弧线');

    const wave7 = compileChapterTypedWave7Guidance({
      sceneCount: 2,
      creativePhilosophy: book,
      phaseBudget,
      episodeBudget,
      sceneBlueprint: scene,
    });
    expect(wave7?.effectivePhilosophyLens?.effectiveArchetypes).toEqual(['plot_drive']);
    expect(wave7?.text).toContain('剧情流');

    const node: SceneNode = {
      id: 'sc-plot-1',
      episodeId: 'ep-1',
      title: '密室盘账',
      summary: '通过信息差识破假账',
      storyTime: 1,
      presentationOrder: { chapter: 0, pos: 0 },
      role: 'core-anchor',
      lineTags: ['line-main'],
      assetRefs: [],
      location_refs: [],
      craftBlueprint: scene,
    };
    const directorSummary = summarizeSceneForDirector(node);
    expect(directorSummary).toContain('lens=[plot_drive]');
    expect(directorSummary).toContain(
      'perfMotive=character_source:伙计故意打翻茶壶制造空档偷换账册',
    );
  });

  it('protects plot_drive, setting_collision, and theme_academy from emotion_drive-only false penalties in Stage 2 & screenwritingProseAuditor', async () => {
    const coolCausalText = [
      '其实这座城的盐税分账很清楚，因为外城巡防归卫所管，内城账目归盐司管，所以商队进门前必须办妥两张路引。',
      '林默心里平静地核对了两张底单的日期，意识到对方漏改了第三栏印号，暗自记下这处破绽。',
      '事实上原本也没有硬闯的必要，按规则先递交副册便能逼出幕后签押人。',
    ].join('\n');

    const scales = computeScreenwritingProseScales(coolCausalText, {
      knownCharacterNames: ['林默'],
    });

    for (const arch of ['plot_drive', 'setting_collision', 'theme_academy'] as const) {
      const fit = evaluateProseLightSourceIntentFitness(
        scales.lightSourceProfile,
        { expressionLight: 'dramatic_immersion', activePhilosophyLens: [arch] },
        scales,
      );
      expect(fit.protectedFromFalsePenalty, `${arch} should be protected`).toBe(true);
      expect(fit.verdict, `${arch} should not be misaligned by emotion-only rules`).toBe('aligned');
    }

    let capturedAuditorUser = '';
    const generate: GenerateFn = async (messages) => {
      capturedAuditorUser = String(messages[0]?.content ?? '');
      const verdict: PlanVsDraftAuditVerdict = {
        classification: 'aligned',
        fiveSignals: {
          goalAndObstacleHonor: 'pass',
          polarityTurnDelivered: 'pass',
          infoGapAndIronyIntact: 'pass',
          stagingAndBlockingGrounded: 'pass',
          voiceAndProseCalibrationMatch: 'pass',
        },
        rationale: '按剧情流因果推演段位合格。',
        organicElevationHighlights: [],
        executionDriftBlockers: [],
        sceneCraftFindings: [],
        recommendedAction: 'accept',
      };
      return { content: JSON.stringify(verdict) };
    };

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-2', chapterId: 'ch-02', brief: {} },
      creative_brief: { creative_philosophy: { archetypes: ['emotion_drive'] } },
      episode_outlines: [
        { id: 'ep-2', index: 2, title: '盘账', activePhilosophyLens: ['plot_drive'] },
      ],
      writing_rules_config: {
        proseScaleCalibration: {
          expressionLight: 'dramatic_immersion',
          primaryRulers: ['paragraph_clarity'],
        },
      },
    });

    const audit = await runScreenwritingProseAuditor({
      run,
      draftText: coolCausalText,
      generate,
    });
    expect(audit.ok).toBe(true);
    expect(audit.effectivePhilosophyLens?.source).toBe('episode');
    expect(audit.effectivePhilosophyLens?.effectiveArchetypes).toEqual(['plot_drive']);
    expect(audit.effectivePhilosophyLens?.inherited).toBe(false);
    expect(audit.intentFitness.protectedFromFalsePenalty).toBe(true);
    expect(capturedAuditorUser).toContain('剧情流(plot_drive)');
    expect(capturedAuditorUser).toContain('严禁按情绪流标准误罚');

    // P2-2: Multi-scene chapter mixing plot_drive + emotion_drive aggregates ALL scenes and preserves plot_drive protection
    let multiScenePrompt = '';
    const multiSceneAudit = await runScreenwritingProseAuditor({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-3', chapterId: 'ch-03', brief: {} },
        creative_brief: { creative_philosophy: { archetypes: ['plot_drive'] } },
        episode_outlines: [
          { id: 'ep-3', index: 3, title: '双场合写', sceneRefs: ['sc-a', 'sc-b'] },
        ],
        scene_graph: {
          nodes: [
            {
              id: 'sc-a',
              episodeId: 'ep-3',
              title: '密室盘账',
              summary: '信息差推理',
              storyTime: 1,
              presentationOrder: { chapter: 0, pos: 0 },
              role: 'core-anchor',
              lineTags: ['line-main'],
              assetRefs: [],
              location_refs: [],
              craftBlueprint: { activePhilosophyLens: ['plot_drive'] },
            },
            {
              id: 'sc-b',
              episodeId: 'ep-3',
              title: '当众反杀',
              summary: '情绪宣泄',
              storyTime: 2,
              presentationOrder: { chapter: 0, pos: 1 },
              role: 'normal',
              lineTags: ['line-main'],
              assetRefs: [],
              location_refs: [],
              craftBlueprint: { activePhilosophyLens: ['emotion_drive'] },
            },
          ],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 1,
          updatedBy: 'user',
        },
        writing_rules_config: {
          proseScaleCalibration: {
            expressionLight: 'dramatic_immersion',
            primaryRulers: ['paragraph_clarity'],
          },
        },
      }),
      draftText: coolCausalText,
      generate: async (messages) => {
        multiScenePrompt = String(messages[0]?.content ?? '');
        return generate(messages, '', [], new AbortController().signal);
      },
    });
    expect(multiSceneAudit.ok).toBe(true);
    expect(multiSceneAudit.effectivePhilosophyLens?.effectiveArchetypes).toEqual([
      'plot_drive',
      'emotion_drive',
    ]);
    expect(multiSceneAudit.intentFitness.protectedFromFalsePenalty).toBe(true);
    expect(multiScenePrompt).toContain('分场 密室盘账(sc-a) 局部透镜：剧情流(plot_drive)');
    expect(multiScenePrompt).toContain('分场 当众反杀(sc-b) 局部透镜：情绪流(emotion_drive)');
    expect(multiScenePrompt).toContain('严禁按情绪流标准误罚');
  });
});
