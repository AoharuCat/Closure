import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeStyleStats, renderStyleStatsBlock } from '@closure/shared-contracts/agent-tools';
import { lintChapterReportSchema } from '@closure/shared-contracts/server';
import type { RunSnapshot } from '../src/contracts/run';
import { computeLiteraryStylometrics } from '../src/lint/aiSlopSixDimDetector';
import {
  analyzeDialogueVoiceConvergence,
  driftLedgerPath,
  evaluateFiveChapterStyleDrift,
  parseStyleStatsBaselineFromStyleCard,
  recordChapterDriftLedger,
} from '../src/lint/proseDriftAndVoiceLedger';
import {
  createLintNode,
  LINT_PROSE_DIAGNOSTICS_KEY,
  LINT_REPORT_KEY,
  LINT_SIX_DIM_SLOP_KEY,
  type LintProseDiagnosticsArtifact,
} from '../src/nodes/lint-node';
import {
  buildNegativeMicroProbePrompt,
  fitBradleyTerryScores,
  getCalibrationAnchorByTier,
  HARD_MAX_REVISION_PASSES,
  parseNegativeMicroProbeResponse,
  rankProseVariantsArena,
  runAnchorCalibratedPairwiseJudge,
  runBoundedProseRevisionLoop,
  runDualOrderPairwiseComparison,
  selectCrossFamilyJudgeModel,
  type ProseJudgeLlmRunner,
} from '../src/prose';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_w19a_test',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('Wave 19A · 1) lint-node 跨章 8-gram 雷达唤醒与诊断挂载', () => {
  it('从相邻前章安全只读载入上一章正文并触发 closure.slop6.cross-chapter-8gram，且保持 lintChapterReportSchema 严格合法', async () => {
    const projectDir = makeTempDir('closure-w19a-lint-');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    const sharedPassage =
      '灰蒙蒙的雨水顺着铁皮屋檐不断往下滴落，陈砚将生锈的煤炉风口轻轻拧紧半寸，桌上的搪瓷碗里还剩着半碗发凉的姜茶。';
    const ch1Text = `${sharedPassage}\n他起身拉上窗帘，走廊尽头的木楼梯发出一声沉闷的吱呀。`;
    const ch2Text = `${sharedPassage}\n门外传来两声轻敲，他把信纸塞进烟盒底下，没有立刻去开门。`;

    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'meta:',
        '  name: w19a-test',
        'novel:',
        '  chapters:',
        '    - id: ch-0001',
        '      title: 第一章',
        '      sort_order: 1',
        '      sections:',
        '        - content_file: chapters/ch-0001.md',
        '    - id: ch-0002',
        '      title: 第二章',
        '      sort_order: 2',
        '      sections:',
        '        - content_file: chapters/ch-0002.md',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(path.join(projectDir, 'chapters', 'ch-0001.md'), ch1Text, 'utf-8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch-0002.md'), ch2Text, 'utf-8');

    const run = makeRun(projectDir, {
      'draft.initial': { text: ch2Text, wordCount: ch2Text.length, chapterId: 'ch-0002' },
      chapter_brief_input: { episodeId: 'ch-0002', brief: { goal: 'test' } },
    });

    const node = createLintNode();
    const res = await node.run({ run, requirement: '' });

    expect(res.stateKey).toBe(LINT_REPORT_KEY);
    const report = lintChapterReportSchema.parse(res.artifact);
    expect(report.issues.some((i) => i.ruleId === 'closure.slop6.cross-chapter-8gram')).toBe(true);

    const sixDim = run.artifacts[LINT_SIX_DIM_SLOP_KEY] as {
      crossChapterEightGram?: { checked: boolean; overlapRatio: number; matchedGrams: number };
    };
    expect(sixDim.crossChapterEightGram?.checked).toBe(true);
    expect(sixDim.crossChapterEightGram?.matchedGrams).toBeGreaterThanOrEqual(10);
    expect(sixDim.crossChapterEightGram?.overlapRatio).toBeGreaterThan(0.2);

    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.previousChapterLoaded).toBe(true);
    expect(diag.previousChapterSourceId).toBe('ch-0001');
    expect(diag.literaryStylometrics.visibleChars).toBeGreaterThan(0);
    expect(diag.fiveChapterDrift).toBeDefined();
    expect(diag.dialogueVoiceConvergence.checked).toBe(true);
  });

  it('00000 示范书沙盒下安全为空，不读取相邻章且零落盘', async () => {
    const sandboxRoot = makeTempDir('closure-w19a-sb-');
    const sandboxDir = path.join(sandboxRoot, '00000');
    mkdirSync(path.join(sandboxDir, 'chapters'), { recursive: true });
    const text = '雨停了，他把伞收起来，转身进了屋。';
    writeFileSync(path.join(sandboxDir, 'chapters', 'ch-0001.md'), text, 'utf-8');

    const run = makeRun(sandboxDir, {
      'draft.initial': { text, wordCount: text.length, chapterId: 'ch-0002' },
      chapter_brief_input: { episodeId: 'ch-0002' },
      previous_chapter_text: text,
    });

    const res = await createLintNode().run({ run, requirement: '' });
    const report = lintChapterReportSchema.parse(res.artifact);
    expect(report.issues.some((i) => i.ruleId === 'closure.slop6.cross-chapter-8gram')).toBe(false);

    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.previousChapterLoaded).toBe(false);
    expect(existsSync(driftLedgerPath(sandboxDir))).toBe(false);
  });

  it('回归 #9：Step 2 内存 artifact 回退强制剥离 [ADULT_ONLY]/受限块，剥离后为空则视为不可用', async () => {
    const projectDir = makeTempDir('closure-w19a-dualtrack-');
    const sharedText = '雨夜里铁门缓缓打开，走廊尽头亮起一盏孤灯，脚步声在潮湿的石阶上慢慢靠近。';
    const adultWrapped = `[ADULT_ONLY]\n${sharedText}\n[/ADULT_ONLY]`;
    const run = makeRun(projectDir, {
      'draft.initial': { text: sharedText, wordCount: sharedText.length, chapterId: 'ch-0013' },
      chapter_brief_input: { episodeId: 'ch-0013', distributionMode: 'public_platform' },
      previous_chapter_text: adultWrapped,
    });
    const res = await createLintNode().run({ run, requirement: '' });
    const report = lintChapterReportSchema.parse(res.artifact);
    expect(report.issues.some((i) => i.ruleId === 'closure.slop6.cross-chapter-8gram')).toBe(false);
    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.previousChapterLoaded).toBe(false);
  });
});

describe('Wave 19A · 2) L1 计算文体学精准区分精确白描 vs 紫散文陷阱 vs AI 塑料稿（中英双语）', () => {
  it('中文三档标杆清晰分离：S精确白描 < C塑料稿 / D紫散文陷阱', () => {
    const sAnchor = getCalibrationAnchorByTier('S_master_precise', 'zh');
    const cAnchor = getCalibrationAnchorByTier('C_ai_fluent_flat', 'zh');
    const dAnchor = getCalibrationAnchorByTier('D_purple_prose_trap', 'zh');

    const s = computeLiteraryStylometrics(sAnchor.excerpt);
    const c = computeLiteraryStylometrics(cAnchor.excerpt);
    const d = computeLiteraryStylometrics(dAnchor.excerpt);

    // S档：突发度高、紫散文风险极低、无情绪贴签与段尾说教
    expect(s.burstiness.cv).toBeGreaterThan(0.35);
    expect(s.modifierLoad.purpleProseRiskScore).toBeLessThan(20);
    expect(s.paragraphTailSummary.summaryTailHits).toBe(0);
    expect(s.directEmotionLabels.hits).toBe(0);
    expect(s.archetypeHint).toBe('precise_literary');

    // D档紫散文陷阱：紫散文风险极高、修饰/动词比高、命中段尾升华
    expect(d.modifierLoad.purpleProseRiskScore).toBeGreaterThanOrEqual(55);
    expect(d.purpleProsePenalty).toBeGreaterThan(15);
    expect(d.paragraphTailSummary.summaryTailHits).toBeGreaterThanOrEqual(1);
    expect(d.archetypeHint).toBe('purple_prose_trap');

    // C档AI流畅塑料稿：套话/直接情绪贴签/段尾总结全触发，综合扣分远高于S档
    expect(c.clicheDensityPerKilo).toBeGreaterThan(5);
    expect(c.directEmotionLabels.hits).toBeGreaterThanOrEqual(1);
    expect(c.paragraphTailSummary.summaryTailHits).toBeGreaterThanOrEqual(1);
    expect(c.aiSlopCompositePenalty).toBeGreaterThan(s.aiSlopCompositePenalty + 12);
    expect(c.archetypeHint).toBe('ai_fluent_flat');

    // MTLD 词法多样性正常计算（有限正数）
    expect(s.lexicalDiversity.mtld).toBeGreaterThan(10);
    expect(s.lexicalDiversity.languageProfile).toBe('zh');
  });

  it('英文三档标杆清晰分离（Bilingual MTLD + 紫散文/套话识别）', () => {
    const sEn = computeLiteraryStylometrics(
      getCalibrationAnchorByTier('S_master_precise', 'en').excerpt,
    );
    const cEn = computeLiteraryStylometrics(
      getCalibrationAnchorByTier('C_ai_fluent_flat', 'en').excerpt,
    );
    const dEn = computeLiteraryStylometrics(
      getCalibrationAnchorByTier('D_purple_prose_trap', 'en').excerpt,
    );

    expect(sEn.lexicalDiversity.languageProfile).toBe('en');
    expect(sEn.lexicalDiversity.mtld).toBeGreaterThan(15);
    expect(sEn.modifierLoad.purpleProseRiskScore).toBeLessThan(15);

    expect(dEn.modifierLoad.purpleProseRiskScore).toBeGreaterThanOrEqual(55);
    expect(dEn.archetypeHint).toBe('purple_prose_trap');

    expect(cEn.clicheDensityPerKilo).toBeGreaterThan(4);
    expect(cEn.paragraphTailSummary.summaryTailHits).toBeGreaterThanOrEqual(1);
    expect(cEn.directEmotionLabels.hits).toBeGreaterThanOrEqual(1);
    expect(cEn.aiSlopCompositePenalty).toBeGreaterThan(sEn.aiSlopCompositePenalty + 10);
  });
});

describe('Wave 19A · 3) 5 章滑窗风格漂移账本 & 角色对白声线趋同预筛', () => {
  it('解析 settings/style.md 第②节基准，5 章滑窗准确检测风格漂移并原子写盘；00000 沙盒与 readonly 严格零落盘', () => {
    const projectDir = makeTempDir('closure-w19a-drift-');
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

    // 短促高对话比例的基准文风
    const baselineProse = [
      '“走吗？”',
      '“走。”',
      '他拎起包。门没锁。',
      '“钥匙呢？”',
      '“桌上。”',
      '雨还在下。路灯灭了一盏。',
    ].join('\n');
    const baselineStats = computeStyleStats(baselineProse);
    const styleMd = [
      '# 风格卡片',
      '## ① 声音画像',
      '极简冷硬短句，高对话密度。',
      '## ② 机械统计',
      renderStyleStatsBlock(baselineStats),
    ].join('\n\n');
    writeFileSync(path.join(projectDir, 'settings', 'style.md'), styleMd, 'utf-8');

    const parsed = parseStyleStatsBaselineFromStyleCard(styleMd);
    expect(parsed).not.toBeNull();
    expect(parsed!.dialogueLineRatio).toBeCloseTo(baselineStats.dialogueLineRatio, 2);

    // 连续写入 5 章截然不同的超长无对话叙述段，触发显著漂移
    const driftedProse = [
      '黄昏时分整个城市都被厚重而潮湿的灰色云层紧紧包裹着，沿着河岸延伸出去的老旧石板街道上已经看不见几个匆匆赶路的行人身影，只有远处的钟楼在潮湿的晚风里断断续续地传出低沉而悠长的回响，让每一个驻足张望的过客都忍不住回想起多年前那场改变了所有命运走向的漫长冬雨，以及那些早已在岁月尘埃里逐渐褪色却始终无法彻底抹去的旧日记忆与漫长遗憾！！！！！',
      '沿着码头向南走过三座生锈的铁桥之后，大片废弃多年的红砖仓库便在渐浓的暮色里显露出残破而沉默的轮廓，潮水一遍又一遍地拍打着长满青苔的堤坝石阶，将漂浮在水面上的枯枝与碎纸推向更深更暗的涵洞深处，仿佛整座港口都在等待着某个永远不会再按时归来的旧时代船队缓缓靠岸停泊……',
    ].join('\n');

    let lastRes = recordChapterDriftLedger({
      projectPath: projectDir,
      chapterId: 'ch-1',
      text: driftedProse,
      permissionMode: 'execution',
    });
    for (let i = 2; i <= 5; i += 1) {
      lastRes = recordChapterDriftLedger({
        projectPath: projectDir,
        chapterId: `ch-${i}`,
        text: driftedProse,
        permissionMode: 'execution',
      });
    }

    expect(lastRes.written).toBe(true);
    expect(existsSync(driftLedgerPath(projectDir))).toBe(true);
    expect(lastRes.report.chaptersEvaluated).toEqual(['ch-1', 'ch-2', 'ch-3', 'ch-4', 'ch-5']);
    expect(lastRes.report.hasStyleCardBaseline).toBe(true);
    expect(lastRes.report.status).toBe('significant_drift');
    expect(lastRes.report.driftScore).toBeGreaterThanOrEqual(42);
    expect(lastRes.report.warnings.length).toBeGreaterThan(0);

    // 回归 #10：readonly / discussion / suggest 全部拒绝落盘
    for (const deniedMode of ['readonly', 'discussion', 'suggest'] as const) {
      const deniedDir = makeTempDir(`closure-w19a-${deniedMode}-`);
      const deniedRes = recordChapterDriftLedger({
        projectPath: deniedDir,
        chapterId: 'ch-1',
        text: driftedProse,
        permissionMode: deniedMode,
      });
      expect(deniedRes.written).toBe(false);
      expect(deniedRes.skippedReason).toBe(
        deniedMode === 'readonly' ? 'readonly_mode' : 'unauthorized_mode',
      );
      expect(existsSync(driftLedgerPath(deniedDir))).toBe(false);
    }

    // 回归 #10：00000 沙盒在读盘之前短路（即使目录内已有旧文件也不读不写）
    const sbDir = path.join(makeTempDir('closure-w19a-sb-drift-'), '00000');
    mkdirSync(path.dirname(driftLedgerPath(sbDir)), { recursive: true });
    writeFileSync(
      driftLedgerPath(sbDir),
      JSON.stringify({ version: 1, updatedAt: '2026-01-01', entries: [{ chapterId: 'sentinel' }] }),
      'utf-8',
    );
    const sbRes = recordChapterDriftLedger({
      projectPath: sbDir,
      chapterId: 'ch-1',
      text: driftedProse,
      permissionMode: 'execution',
    });
    expect(sbRes.written).toBe(false);
    expect(sbRes.skippedReason).toBe('showcase_sandbox');
    expect(sbRes.ledger.entries).toEqual([]);

    // 跨平台防污染回归：不存在的 projectPath 绝不擅自建目录（防 POSIX EACCES 与 Win 根盘污染）
    const missingProjDir = path.join(
      makeTempDir('closure-w19a-missing-parent-'),
      'nonexistent-book',
    );
    const missingRes = recordChapterDriftLedger({
      projectPath: missingProjDir,
      chapterId: 'ch-1',
      text: driftedProse,
      permissionMode: 'execution',
    });
    expect(missingRes.written).toBe(false);
    expect(missingRes.skippedReason).toBe('project_dir_missing');
    expect(existsSync(missingProjDir)).toBe(false);

    // 纯读评估不写盘
    const pureDir = makeTempDir('closure-w19a-pure-');
    const pureEval = evaluateFiveChapterStyleDrift({
      chapterId: 'ch-1',
      text: baselineProse,
      projectPath: pureDir,
      styleCardBody: styleMd,
    });
    expect(pureEval.report.status).toBe('aligned');
    expect(existsSync(driftLedgerPath(pureDir))).toBe(false);
  });

  it('角色对白声线趋同预筛：同声线双人触发 voiceConvergenceHint，高区分度双人不误报', () => {
    const convergentText = [
      '林默说道：“其实我觉得这件事根本没有那么简单，我们必须保持冷静，先仔细分析局势。”',
      '苏晴说道：“其实我觉得这件事根本没有那么简单，我们必须保持理智，先仔细观察局势。”',
      '林默说道：“无论接下来发生什么变化，我们都不能轻易放弃，必须坚持找到最终真相。”',
      '苏晴说道：“无论接下来面临什么危机，我们都不能轻易动摇，必须坚持查明最终真相。”',
    ].join('\n');

    const conv = analyzeDialogueVoiceConvergence(convergentText, {
      knownCharacterNames: ['林默', '苏晴'],
    });
    expect(conv.speakerCount).toBe(2);
    expect(conv.convergentPairs.length).toBe(1);
    expect(conv.maxConvergenceScore).toBeGreaterThanOrEqual(0.72);
    expect(conv.voiceConvergenceHint).toContain('林默');
    expect(conv.voiceConvergenceHint).toContain('苏晴');

    const distinctText = [
      '老周冷哼：“滚。”',
      '沈念笑道：“哎呀老周你别急嘛，茶还没凉呢，咱们慢慢算清楚这笔账行不行？你说是不是这个理？”',
      '老周说道：“不谈。”',
      '沈念笑道：“行行行，那我先去码头把货单核三遍，回头再拿真凭实据来跟你讨杯热酒喝，怎么样？”',
    ].join('\n');

    const dist = analyzeDialogueVoiceConvergence(distinctText, {
      knownCharacterNames: ['老周', '沈念'],
    });
    expect(dist.speakerCount).toBe(2);
    expect(dist.convergentPairs).toEqual([]);
    expect(dist.voiceConvergenceHint).toBeNull();
  });
});

describe('Wave 19A · 4) 跨模型家族路由 + 双序互换消除位置偏差 + Bradley-Terry 连续排位 + 紫散文压制', () => {
  it('跨模型家族防自恋路由：优先选异源家族；单模型配置平滑降级为 single_model_blind_isolated', () => {
    const cross = selectCrossFamilyJudgeModel({
      writerModel: { keyId: 'k-claude', modelId: 'claude-sonnet-4-5', provider: 'anthropic' },
      availableModels: [
        { keyId: 'k-claude', modelId: 'claude-sonnet-4-5', provider: 'anthropic', priority: 10 },
        { keyId: 'k-gemini', modelId: 'gemini-4-neon-xhigh', provider: 'google', priority: 9 },
        { keyId: 'k-gpt', modelId: 'gpt-5', provider: 'openai', priority: 5 },
      ],
    });
    expect(cross.mode).toBe('cross_family_blind');
    expect(cross.writerFamily).toBe('anthropic');
    expect(cross.judgeFamily).toBe('google');
    expect(cross.selectedModel?.modelId).toBe('gemini-4-neon-xhigh');
    expect(cross.isolatedBlindContext).toBe(true);

    const degraded = selectCrossFamilyJudgeModel({
      writerModel: { keyId: 'k-ds', modelId: 'deepseek-reasoner', provider: 'deepseek' },
      availableModels: [{ keyId: 'k-ds', modelId: 'deepseek-reasoner', provider: 'deepseek' }],
    });
    expect(degraded.mode).toBe('single_model_blind_isolated');
    expect(degraded.writerFamily).toBe('deepseek');
    expect(degraded.judgeFamily).toBe('deepseek');
    expect(degraded.selectedModel?.modelId).toBe('deepseek-reasoner');
    expect(degraded.isolatedBlindContext).toBe(true);
  });

  it('双序 A/B + B/A 互换彻底消除纯位置偏差（总是偏爱首位的裁判自动判平）', async () => {
    const firstPositionBiasedRunner: ProseJudgeLlmRunner = async () =>
      JSON.stringify({ winner: 'A', confidence: 0.9, rationale: 'biased toward first slot' });

    const res = await runDualOrderPairwiseComparison({
      itemA: { id: 'var-1', text: '文本一内容' },
      itemB: { id: 'var-2', text: '文本二内容' },
      llmRunner: firstPositionBiasedRunner,
    });

    expect(res.forwardWinner).toBe('A');
    expect(res.reversedWinner).toBe('B');
    expect(res.positionBiasDetected).toBe(true);
    expect(res.finalWinner).toBe('tie');
  });

  it('Bradley-Terry 拟合器产出宽幅连续可比排位（告别 7.5-8.5 坍缩），并支持 5 变体 Opening Arena 互评', async () => {
    // 模拟 5 篇开篇变体存在真实严格梯度 v1 > v2 > v3 > v4 > v5
    const rankMap: Record<string, number> = {
      OPENING_V1: 5,
      OPENING_V2: 4,
      OPENING_V3: 3,
      OPENING_V4: 2,
      OPENING_V5: 1,
    };
    const scoreOf = (excerpt: string): number => {
      for (const [tag, val] of Object.entries(rankMap)) {
        if (excerpt.includes(tag)) return val;
      }
      return 0;
    };

    const arenaRunner: ProseJudgeLlmRunner = async (req) => {
      const parts = req.user.split('【文本 B】');
      const a = parts[0] ?? '';
      const b = parts[1] ?? '';
      const sa = scoreOf(a);
      const sb = scoreOf(b);
      const winner = sa > sb ? 'A' : sb > sa ? 'B' : 'tie';
      return JSON.stringify({ winner, confidence: 0.88, rationale: `score ${sa} vs ${sb}` });
    };

    const arena = await rankProseVariantsArena({
      candidates: [
        { id: 'v3', text: 'OPENING_V3 巷口的铁门半开着。' },
        { id: 'v5', text: 'OPENING_V5 空气仿佛凝固了一样。' },
        { id: 'v1', text: 'OPENING_V1 雨停了，水珠隔三秒砸在铁箱上。' },
        { id: 'v4', text: 'OPENING_V4 街上行人很多。' },
        { id: 'v2', text: 'OPENING_V2 码头吊臂的红灯扫过水洼。' },
      ],
      llmRunner: arenaRunner,
    });

    expect(arena.candidateRanking.map((r) => r.id)).toEqual(['v1', 'v2', 'v3', 'v4', 'v5']);
    const topScore = arena.candidateRanking[0]!.normalizedScore;
    const bottomScore = arena.candidateRanking[4]!.normalizedScore;
    // 连续拉宽区分度，远超传统 7.5-8.5（10 分内）坍缩
    expect(topScore - bottomScore).toBeGreaterThan(50);

    // 直接验证 fitBradleyTerryScores 纯数学收敛性
    const bt = fitBradleyTerryScores({
      itemIds: ['a', 'b', 'c'],
      comparisons: [
        { itemAId: 'a', itemBId: 'b', winner: 'A' },
        { itemAId: 'b', itemBId: 'c', winner: 'A' },
        { itemAId: 'a', itemBId: 'c', winner: 'A' },
      ],
    });
    expect(bt.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(bt[0]!.normalizedScore).toBeGreaterThan(bt[1]!.normalizedScore);
    expect(bt[1]!.normalizedScore).toBeGreaterThan(bt[2]!.normalizedScore);
  });

  it('L3+L1 联合终判：即使裁判给出平局，紫散文诱骗稿仍被 L1 压制显著低于精确白描稿', async () => {
    const tieRunner: ProseJudgeLlmRunner = async (req) => {
      if (req.purpose === 'l2_micro_probe') {
        return JSON.stringify({
          adjectiveStripSurvival: {
            passed: true,
            survivalRatio: 0.8,
            verdict: 'ok',
            weakSentences: [],
          },
          voiceMaskDistinction: {
            passed: true,
            distinguishableRatio: 0.8,
            verdict: 'ok',
            blurredPairs: [],
          },
          lineLevelDefects: [],
          dramaticPolarityBalance: {
            polarityShifts: 2,
            screenplayDrynessRisk: 'low',
            verdict: 'ok',
          },
          summaryVerdict: 'neutral',
        });
      }
      return JSON.stringify({ winner: 'tie', confidence: 0.7, rationale: 'tie' });
    };

    const sVerdict = await runAnchorCalibratedPairwiseJudge({
      candidateId: 'precise',
      text: getCalibrationAnchorByTier('S_master_precise', 'zh').excerpt,
      llmRunner: tieRunner,
    });
    const dVerdict = await runAnchorCalibratedPairwiseJudge({
      candidateId: 'purple',
      text: getCalibrationAnchorByTier('D_purple_prose_trap', 'zh').excerpt,
      llmRunner: tieRunner,
    });

    expect(dVerdict.purpleProseTrapPenaltyApplied).toBe(true);
    expect(sVerdict.purpleProseTrapPenaltyApplied).toBe(false);
    expect(sVerdict.finalScore).toBeGreaterThan(dVerdict.finalScore + 15);
  });

  it('L2 证据链微探针提示词与解析器完整覆盖 4 项文学硬测试与声线趋同触发', () => {
    const prompt = buildNegativeMicroProbePrompt({
      text: '雨停了。\n“走吧。”林默说。\n“好吧。”苏晴说。',
      voiceConvergenceHint: '对白声线趋同预警：林默与苏晴趋同度 88%',
    });
    expect(prompt.user).toContain('遮人名辨声');
    expect(prompt.system).toContain('adjectiveStripSurvival');
    expect(prompt.system).toContain('voiceMaskDistinction');
    expect(prompt.system).toContain('dramaticPolarityBalance');

    const parsed = parseNegativeMicroProbeResponse(
      '```json\n' +
        JSON.stringify({
          adjectiveStripSurvival: {
            passed: false,
            survivalRatio: 0.35,
            verdict: '修饰语过多',
            weakSentences: ['璀璨夺目的晚霞'],
          },
          voiceMaskDistinction: {
            passed: false,
            distinguishableRatio: 0.4,
            verdict: '两人说话同质',
            blurredPairs: ['林默 vs 苏晴'],
          },
          lineLevelDefects: [
            {
              defectKind: 'summary_ending',
              paragraphId: 'P3',
              originalSentence: '他并不知道，命运的齿轮才刚刚开始转动。',
              diagnosis: '段尾预告式说教',
              surgicalRewriteSample: '他合上箱扣，提灯推门进了雨里。',
              severity: 'high',
            },
          ],
          dramaticPolarityBalance: {
            polarityShifts: 2,
            screenplayDrynessRisk: 'low',
            verdict: '张力合理',
          },
          summaryVerdict: '需微创去味',
        }) +
        '\n```',
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.adjectiveStripSurvival.passed).toBe(false);
    expect(parsed!.voiceMaskDistinction.blurredPairs).toEqual(['林默 vs 苏晴']);
    expect(parsed!.lineLevelDefects[0]!.defectKind).toBe('summary_ending');
  });
});

describe('Wave 19A · 5) L4 有界微创改稿与反事实增益闭环', () => {
  const sloppyDraft = [
    '大厅里的空气仿佛凝固了一样，四周陷入了死一般的寂静。林默站在窗前，眼中闪过一丝复杂的光芒，内心五味杂陈。',
    '他不是没有想过放弃，而是深知自己已经没有退路了。他感到一阵难以言喻的悲伤涌上心头。',
    '“你真的要走吗？”苏晴站在桌边，指尖压着一张湿透的船票。',
    '“明天七点开船。”林默拎起帆布包。他并不知道，命运的齿轮在这一刻才刚刚开始转动。',
  ].join('\n');

  const improvedP1 =
    '厅里没人说话。林默站到窗边，指节抵在发凉的玻璃上，看着院里的积水一层层漫过门槛。';
  const improvedP2 = '他把辞呈折了两折，塞回大衣内袋，喉结动了一下，最终没把那句话说出口。';
  const improvedP4 = '“明天七点开船。”林默拎起帆布包，拉开门闩走进细雨里。';

  it('正增益场景：仅微创改写缺陷段、保留完好段逐字不变，验证正增益后采纳并产出 verifiedImproved SelfRevisionLessonCandidate', async () => {
    const qualityScore = (txt: string): number => {
      const s = computeLiteraryStylometrics(txt);
      return 100 - s.aiSlopCompositePenalty - s.purpleProsePenalty;
    };

    const runner: ProseJudgeLlmRunner = async (req) => {
      if (req.purpose === 'l2_micro_probe') {
        const hasSlop = req.user.includes('空气仿佛凝固') || req.user.includes('命运的齿轮');
        return JSON.stringify({
          adjectiveStripSurvival: {
            passed: !hasSlop,
            survivalRatio: hasSlop ? 0.5 : 0.9,
            verdict: 'ok',
            weakSentences: [],
          },
          voiceMaskDistinction: {
            passed: true,
            distinguishableRatio: 0.85,
            verdict: 'ok',
            blurredPairs: [],
          },
          lineLevelDefects: hasSlop
            ? [
                {
                  defectKind: 'ai_cliche',
                  paragraphId: 'P1',
                  originalSentence: '大厅里的空气仿佛凝固了一样',
                  diagnosis: '高频AI套话',
                  surgicalRewriteSample: improvedP1,
                  severity: 'high',
                },
                {
                  defectKind: 'abstract_emotion_telling',
                  paragraphId: 'P2',
                  originalSentence: '他感到一阵难以言喻的悲伤涌上心头。',
                  diagnosis: '直接情绪贴签',
                  surgicalRewriteSample: improvedP2,
                  severity: 'high',
                },
                {
                  defectKind: 'summary_ending',
                  paragraphId: 'P4',
                  originalSentence: '他并不知道，命运的齿轮在这一刻才刚刚开始转动。',
                  diagnosis: '段尾预告升华',
                  surgicalRewriteSample: improvedP4,
                  severity: 'high',
                },
              ]
            : [],
          dramaticPolarityBalance: {
            polarityShifts: 2,
            screenplayDrynessRisk: 'low',
            verdict: 'ok',
          },
          summaryVerdict: hasSlop ? 'needs surgical fix' : 'clean',
        });
      }

      if (req.purpose === 'l4_surgical_patch') {
        return JSON.stringify({
          rewrites: [
            { paragraphId: 'P1', text: improvedP1 },
            { paragraphId: 'P2', text: improvedP2 },
            { paragraphId: 'P4', text: improvedP4 },
          ],
        });
      }

      // l3_pairwise: deterministic quality comparison based on L1 metrics
      const parts = req.user.split('【文本 B】');
      const qa = qualityScore(parts[0] ?? '');
      const qb = qualityScore(parts[1] ?? '');
      const winner = qa > qb + 2 ? 'A' : qb > qa + 2 ? 'B' : 'tie';
      return JSON.stringify({
        winner,
        confidence: 0.9,
        rationale: `qA=${qa.toFixed(1)} vs qB=${qb.toFixed(1)}`,
      });
    };

    const res = await runBoundedProseRevisionLoop({
      chapterId: 'ch-0009',
      text: sloppyDraft,
      maxPasses: 99, // must be hard-capped to 2
      llmRunner: runner,
    });

    expect(res.enabled).toBe(true);
    expect(res.exempted).toBe(false);
    expect(res.maxPassesCap).toBe(HARD_MAX_REVISION_PASSES);
    expect(res.changed).toBe(true);
    expect(res.passes[0]!.accepted).toBe(true);
    expect(res.passes[0]!.scoreDelta).toBeGreaterThan(0);
    expect(res.passes[0]!.l1PenaltyDelta).toBeGreaterThan(0);

    // P3 未在目标内，必须保持逐字不变
    expect(res.finalText).toContain('“你真的要走吗？”苏晴站在桌边，指尖压着一张湿透的船票。');
    expect(res.finalText).not.toContain('命运的齿轮');
    expect(res.finalText).not.toContain('空气仿佛凝固');

    // 自动产出可供 Wave 19B Hindsight recordSelfRevisionLesson 消费的 verifiedImproved 教训
    expect(res.lessonCandidates.length).toBeGreaterThanOrEqual(3);
    for (const lesson of res.lessonCandidates) {
      expect(lesson.verifiedImproved).toBe(true);
      expect(lesson.chapterId).toBe('ch-0009');
      expect(lesson.counterfactualDelta.scoreDelta).toBeGreaterThan(0);
      expect(lesson.counterfactualDelta.voicePreserved).toBe(true);
      expect(lesson.beforeExcerpt.length).toBeGreaterThan(0);
      expect(lesson.afterExcerpt.length).toBeGreaterThan(0);
    }
  });

  it('负增益 / 紫散文劣化 / 压平声线场景：反事实校验自动回退原段，不采纳且零教训误产', async () => {
    // 坏补丁：把原稿改写成更浮夸的紫散文陷阱
    const worsePurpleP1 =
      '璀璨夺目的晚霞如星河倾泻般泼洒在大厅之中，流光溢彩的光影交错着斑驳陆离的沧桑岁月，灵魂深处激荡起波澜壮阔而又痛彻心扉的无尽悲鸣。';
    const worsePurpleP2 =
      '风起云涌的苍穹之下，一种华丽而哀伤、缥缈虚无却又刻骨铭心的史诗般悸动席卷了他，仿佛命运交织的宿命交响曲在幽深静谧的夜色中回荡。';
    const worsePurpleP4 =
      '“明天七点开船。”林默吟唱般低语。或许这就是人类在浩瀚无垠的命运长河中注定背负的璀璨代价。';

    const regressRunner: ProseJudgeLlmRunner = async (req) => {
      if (req.purpose === 'l2_micro_probe') {
        return JSON.stringify({
          adjectiveStripSurvival: {
            passed: false,
            survivalRatio: 0.5,
            verdict: 'slop',
            weakSentences: [],
          },
          voiceMaskDistinction: {
            passed: true,
            distinguishableRatio: 0.8,
            verdict: 'ok',
            blurredPairs: [],
          },
          lineLevelDefects: [
            {
              defectKind: 'ai_cliche',
              paragraphId: 'P1',
              originalSentence: '大厅里的空气仿佛凝固了一样',
              diagnosis: '套话',
              surgicalRewriteSample: '',
              severity: 'high',
            },
          ],
          dramaticPolarityBalance: {
            polarityShifts: 1,
            screenplayDrynessRisk: 'low',
            verdict: 'ok',
          },
          summaryVerdict: 'needs fix',
        });
      }
      if (req.purpose === 'l4_surgical_patch') {
        return JSON.stringify({
          rewrites: [
            { paragraphId: 'P1', text: worsePurpleP1 },
            { paragraphId: 'P2', text: worsePurpleP2 },
            { paragraphId: 'P4', text: worsePurpleP4 },
          ],
        });
      }
      // Pairwise judge rejects purple bloat (original wins)
      const parts = req.user.split('【文本 B】');
      const aPurple = (parts[0] ?? '').includes('璀璨夺目');
      const bPurple = (parts[1] ?? '').includes('璀璨夺目');
      const winner = aPurple && !bPurple ? 'B' : !aPurple && bPurple ? 'A' : 'tie';
      return JSON.stringify({ winner, confidence: 0.92, rationale: 'rejected purple regression' });
    };

    const res = await runBoundedProseRevisionLoop({
      chapterId: 'ch-0010',
      text: sloppyDraft,
      llmRunner: regressRunner,
    });

    expect(res.changed).toBe(false);
    expect(res.finalText).toBe(sloppyDraft);
    expect(res.passes.length).toBe(1);
    expect(res.passes[0]!.accepted).toBe(false);
    expect(res.passes[0]!.voicePreserved).toBe(false);
    expect(res.passes[0]!.rolledBackReason).toContain('紫散文');
    expect(res.lessonCandidates).toEqual([]);
  });

  it('literaryFreeform 与 manualPreserve 豁免生效：零 LLM 调用直接保留原文', async () => {
    let calls = 0;
    const countingRunner: ProseJudgeLlmRunner = async () => {
      calls += 1;
      return '{}';
    };

    const freeformRes = await runBoundedProseRevisionLoop({
      chapterId: 'ch-exp',
      text: sloppyDraft,
      literaryFreeform: true,
      llmRunner: countingRunner,
    });
    expect(freeformRes.exempted).toBe(true);
    expect(freeformRes.exemptionReason).toBe('literary_freeform');
    expect(freeformRes.changed).toBe(false);
    expect(freeformRes.passesExecuted).toBe(0);
    expect(calls).toBe(0);

    const manualRes = await runBoundedProseRevisionLoop({
      chapterId: 'ch-man',
      text: sloppyDraft,
      manualPreserve: true,
      llmRunner: countingRunner,
    });
    expect(manualRes.exempted).toBe(true);
    expect(manualRes.exemptionReason).toBe('manual_preserve');
    expect(manualRes.changed).toBe(false);
    expect(calls).toBe(0);
  });

  it('回归 #7：末轮对称执行 L2 微探针（含 afterVoice 提示），平庸改动无法借丢弃 L2 扣分偷渡幽灵 +15 分', async () => {
    let microProbeCalls = 0;
    const flatEditP1 =
      '大厅里的空气仿佛凝固了一样，四周陷入了死一般的寂静。林默站在窗前，眼中闪过一丝复杂的光芒，内心五味杂陈。他轻叹。';
    const phantomGuardRunner: ProseJudgeLlmRunner = async (req) => {
      if (req.purpose === 'l2_micro_probe') {
        microProbeCalls += 1;
        return JSON.stringify({
          adjectiveStripSurvival: {
            passed: false,
            survivalRatio: 0.4,
            verdict: 'weak',
            weakSentences: [],
          },
          voiceMaskDistinction: {
            passed: false,
            distinguishableRatio: 0.4,
            verdict: 'blurred',
            blurredPairs: [],
          },
          lineLevelDefects: [
            {
              defectKind: 'ai_cliche',
              paragraphId: 'P1',
              originalSentence: '大厅里的空气仿佛凝固了一样',
              diagnosis: '套话',
              surgicalRewriteSample: '',
              severity: 'high',
            },
          ],
          dramaticPolarityBalance: {
            polarityShifts: 0,
            screenplayDrynessRisk: 'high',
            verdict: 'dry',
          },
          summaryVerdict: 'still failing all L2 probes',
        });
      }
      if (req.purpose === 'l4_surgical_patch') {
        return JSON.stringify({ rewrites: [{ paragraphId: 'P1', text: flatEditP1 }] });
      }
      // Pairwise always returns tie so any phantom +15 from skipped L2 would falsely accept!
      return JSON.stringify({ winner: 'tie', confidence: 0.7, rationale: 'tie' });
    };

    const res = await runBoundedProseRevisionLoop({
      chapterId: 'ch-sym',
      text: sloppyDraft,
      maxPasses: 1,
      maxParagraphsPerPass: 1,
      llmRunner: phantomGuardRunner,
    });
    expect(microProbeCalls).toBe(2); // initial + symmetric afterVerdict on final pass
    expect(res.passes[0]!.scoreDelta).toBeLessThanOrEqual(0.5);
    expect(res.passes[0]!.accepted).toBe(false);
    expect(res.changed).toBe(false);
    expect(res.lessonCandidates).toEqual([]);
  });

  it('回归 #8：跨章同类缺陷产出规范化一致的 chapter-agnostic patternSignature（不含 paragraphId/正文前缀）', async () => {
    const chA = '他拎起旧提箱站在雨檐下。他并不知道，命运的齿轮在这一刻才刚刚开始转动。';
    const chB = '灯油快烧干了。\n街角空无一人。\n她关上窗扣。她并不知道，真正的考验才刚刚开始。';
    const fixA = '他拎起旧提箱站在雨檐下，鞋底踩进积水，转身走入巷口。';
    const fixB = '她关上窗扣，吹熄桌上的煤油灯，听见屋顶瓦片咔哒一响。';

    const makeRunner =
      (pid: string, fixed: string): ProseJudgeLlmRunner =>
      async (req) => {
        if (req.purpose === 'l2_micro_probe') {
          const dirty = req.user.includes('并不知道');
          return JSON.stringify({
            adjectiveStripSurvival: {
              passed: true,
              survivalRatio: 0.9,
              verdict: 'ok',
              weakSentences: [],
            },
            voiceMaskDistinction: {
              passed: true,
              distinguishableRatio: 0.9,
              verdict: 'ok',
              blurredPairs: [],
            },
            lineLevelDefects: dirty
              ? [
                  {
                    defectKind: 'summary_ending',
                    paragraphId: pid,
                    originalSentence: '并不知道',
                    diagnosis: '段尾说教',
                    surgicalRewriteSample: fixed,
                    severity: 'high',
                  },
                ]
              : [],
            dramaticPolarityBalance: {
              polarityShifts: 1,
              screenplayDrynessRisk: 'low',
              verdict: 'ok',
            },
            summaryVerdict: dirty ? 'fix' : 'clean',
          });
        }
        if (req.purpose === 'l4_surgical_patch') {
          return JSON.stringify({ rewrites: [{ paragraphId: pid, text: fixed }] });
        }
        const parts = req.user.split('【文本 B】');
        const aClean = !(parts[0] ?? '').includes('并不知道');
        const bClean = !(parts[1] ?? '').includes('并不知道');
        const winner = aClean && !bClean ? 'A' : !aClean && bClean ? 'B' : 'tie';
        return JSON.stringify({ winner, confidence: 0.9, rationale: 'clean wins' });
      };

    const resA = await runBoundedProseRevisionLoop({
      chapterId: 'ch-01',
      text: chA,
      maxPasses: 1,
      llmRunner: makeRunner('P1', fixA),
    });
    const resB = await runBoundedProseRevisionLoop({
      chapterId: 'ch-02',
      text: chB,
      maxPasses: 1,
      llmRunner: makeRunner('P3', fixB),
    });

    expect(resA.lessonCandidates.length).toBe(1);
    expect(resB.lessonCandidates.length).toBe(1);
    expect(resA.lessonCandidates[0]!.patternSignature).toBe('prose:summary_ending');
    expect(resB.lessonCandidates[0]!.patternSignature).toBe('prose:summary_ending');
    expect(resA.lessonCandidates[0]!.patternSignature).not.toContain('P1');
    expect(resB.lessonCandidates[0]!.patternSignature).not.toContain('P3');
    expect(resA.lessonCandidates[0]!.beforeExcerpt).not.toBe(
      resB.lessonCandidates[0]!.beforeExcerpt,
    );
  });
});
