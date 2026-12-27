import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDefaultWritingRulesConfig,
  utf8ByteLength,
  type WorldGuardrails,
} from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import type { RunSnapshot } from '../src/contracts/run';
import {
  computeDriftReportFromWindow,
  evaluateFiveChapterStyleDrift,
  loadStyleCardBaselineSync,
  readStyleDriftCorrectionNoticeSync,
  recordChapterDriftLedger,
  type ChapterStyleDriftSample,
} from '../src/lint/proseStyleDriftLedger';
import { renderWriterStablePrefixWithAcpBudget } from '../src/nodes/acpChainBudget';
import {
  compileBriefPhaseBridgeAndDriftNotices,
  compilePhaseBridgeAndReliefBlock,
} from '../src/nodes/phaseBridgePromptHelper';
import { runScreenwritingProseAuditor } from '../src/nodes/screenwritingProseAuditor';
import { loadHindsightSummaryForNote } from '../src/runtime/workflow/sessionPreflightGuards';
import * as sessionProviders from '../src/runtime/workflow/sessionStateProvidersAndRadar';
import { registerBuiltinTools } from '../src/tool/builtin';
import { CREATIVE_BRIEF_UPDATE_TOOL_FIELDS } from '../src/tool/creativeBriefUpdateTool';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { rmBestEffort } from './rmBestEffort';

const tempRoot = mkdtempSync(path.join(tmpdir(), 'eff-wave4a-'));

function makeTempProject(name: string): string {
  const dir = path.join(tempRoot, name);
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  return dir;
}

function makeSample(
  chapterId: string,
  overrides?: Partial<ChapterStyleDriftSample>,
): ChapterStyleDriftSample {
  return {
    chapterId,
    recordedAt: '2026-12-27T00:00:00.000Z',
    visibleChars: 3000,
    clauseMeanLength: 14,
    clauseMedianLength: 12,
    paragraphMeanLength: 75,
    singleSentenceRatio: 0.25,
    dialogueLineRatio: 0.3,
    punctuationPerKilo: { exclamation: 2, question: 3, ellipsis: 2, dash: 1 },
    burstinessCv: 0.48,
    mtld: 68,
    purpleProseRiskScore: 15,
    summaryTailRatio: 0.05,
    ...overrides,
  };
}

function makeRun(projectPath: string, artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-eff-4a',
    projectPath,
    status: 'running',
    nodeStatuses: {},
    artifacts,
    revisionCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as RunSnapshot;
}

afterEach(() => {
  setExecuteToolFn(undefined);
  registry.__clearForTest();
});

afterAll(() => {
  rmBestEffort(tempRoot);
});

describe('EFF-01: creative_brief_update schema exposes all 24 backend-supported fields', () => {
  it('accepts author_taste_profile, commitment_revisions, and all 5 other newly exposed fields', () => {
    registerBuiltinTools();
    const tool = registry.get('creative_brief_update');
    expect(tool).toBeDefined();

    const parsed = tool!.parameters.safeParse({
      updates: {
        narrative_perspective: {
          person: 'third_person',
          pov_mode: 'single_limited',
          viewpoint_notes: '林舟单主限知视角',
        },
        emotion_arc_template: '悬疑渐进升压',
        shuangdian_preferences: ['智斗反杀', '伏笔回响'],
        power_system_type: '低魔推理',
        creative_philosophy: {
          archetypes: ['plot_drive', 'emotion_drive'],
          emotionalRedline: '不滥杀无辜配角',
        },
        author_taste_profile: {
          writingOrientation: 'living_human_default',
          originDrive: '想写一座雨夜钟楼下的沉默守夜人',
          bridgePreference: 'balanced',
          dualClimaxDefaultStrategy: 'undecided',
          obsessions: [
            {
              id: 'obs-1',
              kind: 'motif',
              title: '旧怀表滴答',
              motive: '锚定时间压迫感',
              cadence: 'signature_constant',
            },
          ],
          structuredTaboos: [
            {
              id: 'tab-1',
              title: '反派降智',
              description: '禁止反派无理由自曝底牌',
            },
          ],
        },
        commitment_revisions: [
          {
            id: 'rev-01',
            supersedesCommitmentId: 'com-01',
            content: '主线从双人搭档升级为三人同盟破局',
            reason: '第二卷新角色化学反应超出预期',
            effectiveFromChapterId: 'ch08',
          },
        ],
      },
    });
    expect(parsed.success).toBe(true);

    // Verify all 24 backend BRIEF_UPDATE_FIELDS keys are registered on the updates object schema
    const updatesShape = (
      tool!.parameters as unknown as {
        shape: { updates: { shape: Record<string, unknown> } };
      }
    ).shape.updates.shape;
    expect(Object.keys(updatesShape).sort()).toEqual([...CREATIVE_BRIEF_UPDATE_TOOL_FIELDS].sort());
  });
});

describe('EFF-02: proseStyleDriftLedger baseline fallback & writer/auditor feedback loop', () => {
  it('returns null baseline for default uncalibrated writing-rules.json so Tier-3 rolling_first_3_chapters takes over naturally', () => {
    const dir = makeTempProject('default-rules-null');
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify(createDefaultWritingRulesConfig()),
      'utf8',
    );
    expect(loadStyleCardBaselineSync(dir)).toBeNull();

    const ch1Text = '雨水沿着屋檐滴落，石阶泛着青光。林舟收起怀表，抬头看向钟楼。'.repeat(10);
    const first = recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch01',
      text: ch1Text,
      permissionMode: 'execution',
    });
    expect(first.report.status).toBe('no_baseline');

    recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch02',
      text: ch1Text,
      permissionMode: 'execution',
    });
    const third = recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch03',
      text: ch1Text,
      permissionMode: 'execution',
    });
    expect(third.report.baselineSource).toBe('rolling_first_3_chapters');
    expect(third.report.status).toBe('aligned');
  });

  it('excludes adult_only / internal_unlocked chapters from drift notice under allowAdult: false (dual-track isolation)', () => {
    const dir = makeTempProject('drift-dual-track');
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify(createDefaultWritingRulesConfig()),
      'utf8',
    );
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch12.5': {
          distributionPolicy: {
            chapterKind: 'interlude_bonus',
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'isolated_never_recall',
          },
        },
      }),
      'utf8',
    );
    const steadyText =
      '雨水拍打着旧钟楼的青铜檐角，林舟推门走入长廊，把湿透的风衣挂在门后铁钩上，听见齿轮缓慢咬合。'.repeat(
        10,
      );
    for (const ch of ['ch01', 'ch02', 'ch03']) {
      recordChapterDriftLedger({
        projectPath: dir,
        chapterId: ch,
        text: steadyText,
        permissionMode: 'execution',
      });
    }
    const adultDriftedText = '“快点！”\n“别停！！”\n“真的吗？！”\n“啊啊啊……”\n“快看——！”\n'.repeat(
      30,
    );
    recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch12.5',
      text: adultDriftedText,
      permissionMode: 'execution',
    });

    expect(
      readStyleDriftCorrectionNoticeSync({
        projectPath: dir,
        audience: 'writer',
        allowAdult: false,
      }),
    ).toBe('');
    expect(
      readStyleDriftCorrectionNoticeSync({
        projectPath: dir,
        audience: 'writer',
        allowAdult: true,
      }),
    ).toContain('文风漂移纠偏');
  });

  it('derives baseline from settings/writing-rules.json when settings/style.md §② is absent', () => {
    const dir = makeTempProject('rules-baseline');
    const rules = {
      ...createDefaultWritingRulesConfig(),
      proseScaleCalibration: {
        expressionLight: 'popular_clarity' as const,
        targetProjection: { cadence: 'steady_cool' as const, thickness: 'single_direct' as const },
      },
      cameraDiscipline: {
        ...createDefaultWritingRulesConfig().cameraDiscipline,
        dialogue: {
          ...createDefaultWritingRulesConfig().cameraDiscipline.dialogue,
          dialogueRatioTier: 'sparse' as const,
          banNarrativeEmDash: true,
        },
      },
    };
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');

    const baseline = loadStyleCardBaselineSync(dir);
    expect(baseline).not.toBeNull();
    expect(baseline?.baselineSource).toBe('writing_rules_calibration');
    expect(baseline?.dialogueLineRatio).toBe(0.15);
    expect(baseline?.punctuationPerKilo.dash).toBe(0);

    const { report } = evaluateFiveChapterStyleDrift({
      chapterId: 'ch01',
      projectPath: dir,
      text: '“你来了？”\n“我来了！”\n“真的吗？！”\n“当然是真的！”\n“快走吧！”\n“走！”'.repeat(20),
    });
    expect(report.status).not.toBe('no_baseline');
    expect(report.baselineSource).toBe('writing_rules_calibration');
    expect(report.driftScore).toBeGreaterThan(20);
  });

  it('locks baseline from first 3 written chapters when both style.md and writing-rules.json are absent', () => {
    const baseSamples = [makeSample('ch01'), makeSample('ch02'), makeSample('ch03')];
    const tooFew = computeDriftReportFromWindow(baseSamples.slice(0, 2), null, 5);
    expect(tooFew.status).toBe('no_baseline');
    expect(tooFew.baseline).toBeNull();

    const driftedSamples = [
      ...baseSamples,
      makeSample('ch04', {
        clauseMeanLength: 28,
        paragraphMeanLength: 190,
        dialogueLineRatio: 0.72,
        punctuationPerKilo: { exclamation: 16, question: 4, ellipsis: 14, dash: 2 },
      }),
      makeSample('ch05', {
        clauseMeanLength: 30,
        paragraphMeanLength: 210,
        dialogueLineRatio: 0.75,
        punctuationPerKilo: { exclamation: 18, question: 5, ellipsis: 15, dash: 2 },
      }),
    ];
    const report = computeDriftReportFromWindow(driftedSamples.slice(-2), null, 5, driftedSamples);
    expect(report.baselineSource).toBe('rolling_first_3_chapters');
    expect(report.status).toBe('significant_drift');
    expect(report.warnings.length).toBeGreaterThan(0);
  });

  it('injects corrective drift notice into writer brief & screenwritingProseAuditor when drifted, and no-ops cleanly when healthy/missing', async () => {
    const emptyDir = makeTempProject('drift-empty');
    expect(readStyleDriftCorrectionNoticeSync({ projectPath: emptyDir, audience: 'writer' })).toBe(
      '',
    );

    const dir = makeTempProject('drift-loop');
    const rules = {
      ...createDefaultWritingRulesConfig(),
      proseScaleCalibration: {
        expressionLight: 'popular_clarity' as const,
        targetProjection: { cadence: 'steady_cool' as const },
      },
      cameraDiscipline: {
        ...createDefaultWritingRulesConfig().cameraDiscipline,
        dialogue: {
          ...createDefaultWritingRulesConfig().cameraDiscipline.dialogue,
          dialogueRatioTier: 'sparse' as const,
        },
      },
    };
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(rules), 'utf8');

    const heavyDialogueText =
      '“你怎么还在这里！”\n“我绝不会退后半步！！”\n“可是外面已经天亮了……”\n“管他天亮不天亮！”\n'.repeat(
        25,
      );
    const rec = recordChapterDriftLedger({
      projectPath: dir,
      chapterId: 'ch01',
      text: heavyDialogueText,
      permissionMode: 'execution',
    });
    expect(rec.written).toBe(true);
    expect(rec.report.status === 'mild_drift' || rec.report.status === 'significant_drift').toBe(
      true,
    );

    // Writer brief bridge injects corrective drift notice
    const writerNotices = compileBriefPhaseBridgeAndDriftNotices({
      projectPath: dir,
      rulesConfig: rules,
    });
    expect(writerNotices.some((n) => n.includes('文风漂移纠偏'))).toBe(true);

    // Independent second-eye auditor receives drift baseline notice in prompt
    let capturedPrompt = '';
    const mockGenerate = vi.fn(async (msgs: Array<{ content: string }>) => {
      capturedPrompt = msgs[0]?.content ?? '';
      return {
        content: JSON.stringify({
          classification: 'aligned',
          fiveSignals: {
            goalAndObstacleHonor: 'pass',
            polarityTurnDelivered: 'pass',
            infoGapAndIronyIntact: 'pass',
            stagingAndBlockingGrounded: 'pass',
            voiceAndProseCalibrationMatch: 'pass',
          },
          rationale: 'ok',
          organicElevationHighlights: [],
          executionDriftBlockers: [],
          sceneCraftFindings: [],
          recommendedAction: 'accept',
          verifiedLessons: [],
        }),
      };
    });
    await runScreenwritingProseAuditor({
      run: makeRun(dir, { writing_rules_config: rules }),
      draftText: '雨水打湿了青石台阶，林舟合上旧怀表，沉默地走向巷口。',
      generate: mockGenerate as never,
    });
    expect(capturedPrompt).toContain('文风漂移基线提示');
  });
});

describe('EFF-06 & EFF-08: commitment revisions, cross-volume bridges, Chinese guardrails, and ACP budget priority', () => {
  it('injects commitment_revisions (respecting dual-track) and Chinese world_guardrails summaries in sharedStoryContext', async () => {
    const dir = makeTempProject('shared-ctx');
    const worldGuardrails: WorldGuardrails = {
      rationalAntagonistAndAntiSycophancy: {
        enabled: true,
        antiSycophancy: true,
        boundedRationalityVillains: true,
        independentNpcAgendas: true,
      },
      reversalThreeConditions: {
        enabled: true,
        requireInterestOrCognitionShift: true,
        minForeshadowCount: 2,
        requireMatchingHeavyCost: true,
      },
    };
    const projectDoc = {
      meta: { id: 'p-eff', title: '钟楼守夜人' },
      creative_brief: {
        rawRequirement: '悬疑推理',
        commitments: [{ type: '结局底线', content: '全员存活且真相闭环' }],
        commitment_revisions: [
          {
            id: 'rev-pub',
            supersedesCommitmentId: 'com-1',
            content: '中盘揭晓双线真相后再收束',
            reason: '节奏前置更爽',
            effectiveFromChapterId: 'ch06',
            ratingScope: 'general',
          },
          {
            id: 'rev-r18',
            content: '番外暗线高张力情感兑现',
            reason: '成人轨专属承诺',
            ratingScope: 'adult_only',
          },
        ],
      },
      world_setting: {
        premise: '蒸汽钟楼都市',
        world_guardrails: worldGuardrails,
      },
      asset_cards: [],
    };

    const publicCtx = await compileSharedStoryContext({
      projectPath: dir,
      projectDoc,
      allowAdult: false,
    });
    expect(publicCtx.l0StaticBookBone.overviewSummary).toContain('结局底线：全员存活且真相闭环');
    expect(publicCtx.l0StaticBookBone.overviewSummary).toContain('中盘揭晓双线真相后再收束');
    expect(publicCtx.l0StaticBookBone.overviewSummary).not.toContain('番外暗线高张力情感兑现');
    expect(publicCtx.l0StaticBookBone.worldAxiomsSummary).toContain('[反讨好与有限理性]');
    expect(publicCtx.l0StaticBookBone.worldAxiomsSummary).toContain('[立场反转三条件]');
    expect(publicCtx.l0StaticBookBone.worldAxiomsSummary).not.toContain(
      'rationalAntagonistAndAntiSycophancy',
    );

    const adultDir = makeTempProject('shared-ctx-adult');
    writeFileSync(
      path.join(adultDir, 'settings', 'writing-rules.json'),
      JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'adult_native_r18',
      }),
      'utf8',
    );
    const adultCtx = await compileSharedStoryContext({
      projectPath: adultDir,
      projectDoc,
      allowAdult: true,
    });
    expect(adultCtx.l0StaticBookBone.overviewSummary).toContain('番外暗线高张力情感兑现');
  });

  it('compiles phase map_transition_trigger (highlighted in last 3 chapters), tool_faction_refs, and side_profession_relief', () => {
    const phases = [
      {
        id: 'phase-1',
        title: '第一卷·雨城',
        map_transition_trigger: '旧钟楼钟摆崩断，北港封锁令正式下达',
        tool_faction_refs: ['fac-auction', 'fac-intel'],
        side_profession_relief: '修表铺兼职古董鉴定与冷茶铺听风',
      },
    ];
    const episodes = [
      { id: 'ep-1', index: 0, phase_ref: 'phase-1' },
      { id: 'ep-2', index: 1, phase_ref: 'phase-1' },
      { id: 'ep-3', index: 2, phase_ref: 'phase-1' },
      { id: 'ep-4', index: 3, phase_ref: 'phase-1' },
      { id: 'ep-5', index: 4, phase_ref: 'phase-1' },
    ];
    const assetCards = [{ id: 'fac-auction', name: '潮汐黑市拍卖行' }];

    const earlyBlock = compilePhaseBridgeAndReliefBlock({
      outlinePhases: phases,
      currentEpisode: episodes[0],
      episodeOutlines: episodes,
      assetCards,
    });
    expect(earlyBlock).toContain('旧钟楼钟摆崩断');
    expect(earlyBlock).not.toContain('重点·临近收卷');
    expect(earlyBlock).toContain('潮汐黑市拍卖行(fac-auction)');
    expect(earlyBlock).toContain('fac-intel');
    expect(earlyBlock).toContain('修表铺兼职古董鉴定');

    const lateBlock = compilePhaseBridgeAndReliefBlock({
      outlinePhases: phases,
      currentEpisode: episodes[3], // within last 3 of 5
      episodeOutlines: episodes,
      assetCards,
    });
    expect(lateBlock).toContain('重点·临近收卷/单元转折·本卷换图触发点');

    // Blocker #3: Fail-Closed dual-track filtering hides adult_only phases & blocked tool_faction_refs without echoing raw IDs
    const adultPhaseBlock = compilePhaseBridgeAndReliefBlock({
      outlinePhases: [
        {
          id: 'phase-r18',
          title: '隐藏暗卷',
          ratingScope: 'adult_only',
          map_transition_trigger: '成人轨专属暗线转折',
          tool_faction_refs: ['fac-secret-r18'],
        },
      ],
      currentEpisode: { id: 'ep-x', index: 0, phase_ref: 'phase-r18' },
      allowAdult: false,
    });
    expect(adultPhaseBlock).toBe('');

    const filteredPublicBlock = compilePhaseBridgeAndReliefBlock({
      outlinePhases: [
        {
          id: 'phase-pub',
          title: '第二卷·港城',
          map_transition_trigger:
            '主线港口封锁令升级 <!-- adult_only --> R18隐藏段 <!-- /adult_only -->',
          tool_faction_refs: ['fac-auction', 'fac-hidden-adult'],
          side_profession_relief: '修表铺日常经营',
        },
      ],
      currentEpisode: { id: 'ep-p1', index: 0, phase_ref: 'phase-pub' },
      assetCards: [
        { id: 'fac-auction', name: '潮汐黑市拍卖行' },
        { id: 'fac-hidden-adult', name: '红灯隐阁', ratingScope: 'adult_only' },
      ],
      blockedEntityIds: new Set(['fac-hidden-adult']),
      allowAdult: false,
    });
    expect(filteredPublicBlock).toContain('潮汐黑市拍卖行(fac-auction)');
    expect(filteredPublicBlock).not.toContain('fac-hidden-adult');
    expect(filteredPublicBlock).not.toContain('红灯隐阁');
    expect(filteredPublicBlock).not.toContain('R18隐藏段');
  });

  it('preserves antiAiBlock & volumeRetroHandoff while trimming bulky projectContext FIRST under ACP budget', () => {
    const antiAiMarker = '【核心反AI味铁律：严禁总结性段尾与翻译腔】';
    const retroMarker = '【跨卷复盘交接：第一卷青铜钥匙伏笔必须在第二卷开篇回收】';
    const prevTail = '前章尾段：雨停了，铁门缓缓推开。';
    const run = makeRun('C:/tmp/fake-acp', {
      acp_byte_budget: true,
      previous_chapter_tail: prevTail,
    });

    const rendered = renderWriterStablePrefixWithAcpBudget({
      userTemplate:
        'TASK:\n{{chapterTask}}\n\nCTX:\n{{projectContext}}\n\nSTYLE:\n{{styleContext}}',
      vars: {
        chapterTask: `本章任务\n${prevTail}`,
        projectContext: `设定目录\n${'大段背景百科资料'.repeat(8000)}`,
        storyPlan: '[]',
        styleContext: '',
      },
      run,
      styleParts: {
        baseStyle: '冷峻白描',
        stablePrefixRulesBlock: '第三人称限知视角',
        conditionalFeedbackBlock: '',
        antiAiBlock: antiAiMarker,
        learnedStyleBlock: '历史学习样例'.repeat(200),
        volumeRetroHandoff: retroMarker,
      },
      acpByteBudget: true,
      maxPrefixBytes: 30_000,
    });

    expect(utf8ByteLength(rendered)).toBeLessThanOrEqual(30_000);
    expect(rendered).toContain(antiAiMarker);
    expect(rendered).toContain(retroMarker);
    expect(rendered).toContain(prevTail);
    expect(rendered).toContain('inspect_world');
  });
});

describe('EFF-07 (Agent side): dead registerHindsightOpinionsProvider slot removed while hindsight_read_summary stays intact', () => {
  it('removes dead hindsight provider exports and uses hindsight_read_summary remote tool directly', async () => {
    expect('registerHindsightOpinionsProvider' in sessionProviders).toBe(false);
    expect('getHindsightOpinionsProvider' in sessionProviders).toBe(false);

    setExecuteToolFn(async (name) =>
      name === 'hindsight_read_summary'
        ? { output: '【作者偏好】保持克制留白。', metadata: { ok: true, hasHindsightData: true } }
        : { output: '' },
    );

    const summary = await loadHindsightSummaryForNote({
      sessionId: 'sess-1',
      projectPath: tempRoot,
      signal: new AbortController().signal,
    });
    expect(summary).toBe('【作者偏好】保持克制留白。');
  });
});
