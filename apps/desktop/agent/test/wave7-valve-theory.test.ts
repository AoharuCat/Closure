import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type AssetCard,
  type EmotionCurve,
  type EpisodeOutline,
  type InfoReleaseMap,
  type NativeReadContext,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import {
  CARD_SCHEMA_TOOL_CLASSES,
  CARD_SCHEMA_TOOL_IDS,
  cardSchemaTools,
  cardSchemaUpdateTool,
  relationshipGraphUpdateTool,
} from '../src/tool/card-schema-tools';
import {
  WORLD_TABLE_TOOL_CLASSES,
  WORLD_TABLE_TOOL_IDS,
  worldTableMutateTool,
  worldTableTools,
} from '../src/tool/world-table-tools';
import {
  SAFE_DELETE_TOOL_CLASSES,
  SAFE_DELETE_TOOL_IDS,
  proposeChapterRollbackTool,
  proposeSafeDeleteTool,
  safeDeleteTools,
} from '../src/tool/safe-delete-tools';
import {
  GIT_TIMELINE_TOOL_CLASSES,
  GIT_TIMELINE_TOOL_IDS,
  gitCreateCheckpointTool,
  gitTimelineTools,
  proposeGitRestoreTool,
} from '../src/tool/git-tools';
import { isRemoteProxyTool, setExecuteToolFn } from '../src/tool/remote';
import { registry } from '../src/tool/registry';
import { assessChapterImportance } from '../src/tool/batch-signals';
import {
  batchStatusTool,
  collectBatchWorldAndCustomTableRadar,
  endBatchTool,
  startBatchTool,
} from '../src/tool/batch-tools';
import {
  buildPreWriteValveRemediationPlan,
  collectAgentPreWriteValveInput,
  executeChapterWorkflow,
  formatPreWriteValveFailureOutput,
  runPreFreezeWorldPreflight,
  triggerMilestoneCheckpointBestEffort,
} from '../src/tool/write-chapter';
import { compileCameraDiscipline } from '../src/writing-rules/cameraDisciplineCompiler';
import { applyStyleSuiteToConfig } from '../src/writing-rules/styleSuites';
import {
  compilePlannerWritingRules,
  compileWriterChapterRules,
} from '../src/writing-rules/projectRulesLoader';
import { buildDeterministicEpisodeBatchReviewReport } from '../src/writing-rules/episodeBatchReviewGuardrails';
import {
  getLintEngine,
  resolveChapterLintScanContext,
  shouldRelaxFoilPerspectiveGate,
} from '../src/lint/lintEngine';
import {
  buildEpisodeAnchorsSection,
  buildStaticOverviewAnchorsSection,
  compileWorldSimulationGate,
  ON_STAGE_STATE_SUMMARY_CHAR_LIMIT,
} from '../src/nodes/world-sim-precheck';
import {
  collectCadenceRenewalReminders,
  createBriefCompilerNode,
} from '../src/nodes/brief-compiler-node';
import { createEmotionVerifyNode } from '../src/nodes/emotion-verify-node';
import {
  buildHookLandingPrecheckContext,
  runEpisodeBatchReview,
} from '../src/nodes/episode-batch-reviewer-node';
import { computeCharacterPromotionCandidates } from '../src/nodes/mention-ledger-node';
import { createStorySyncNode } from '../src/nodes/story-sync-agent/index';
import { createSession, updateSessionPermissionMode } from '../src/agent/session';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

function makeCompleteProtagonistCard(): AssetCard {
  return {
    id: 'char-hero',
    type: 'character',
    name: '沈砚',
    characterTier: 'S',
    summary: '神识受封却精通古机括拆解的年轻机关师',
    basics: {
      functionalRole: '主角',
      occupation: '古机括修复师',
    },
    appearance: {
      visualSignature: '左手缠着渗青铜微光的旧绷带',
    },
    personality: {
      coreTraits: ['冷静算计', '护短记仇'],
      personaApproach: '表里反差人设',
      surface: '温吞寡言的修表匠',
      innerTruth: '步步设局讨回血债的破阵人',
    },
    desireAndBottomline: {
      coreDesire: '拆毁天枢锁脉大阵夺回师门遗骸',
      coreFear: '连累仅存的同门师妹',
      oocAnchors: ['绝不为虚名暴露底牌'],
    },
    voice: {
      speechStyle: '短句冷淡，常以机括齿轮作比',
      behaviorStyle: '思考时习惯摩挲左腕青铜暗簧',
    },
    background: {
      keyPastEvents: ['十年前天枢锁脉血案幸存，神识被封'],
    },
    abilities: {
      core: ['盲拆三阶机括锁', '残缺灵枢逆推阵眼'],
      cost: '每次强催灵枢左臂经脉灼裂半日',
    },
    soulCraft: {
      readerHook: '盲拆绝活配渗青铜微光左腕',
      humanNoise: '修表前必须擦拭三遍放大镜',
      beliefLieAndCage: '信奉万物皆可拆解，不肯把后背交给人',
      arcType: 'positive',
    },
    narrative: {
      storyFunction: '第一主角',
      coreConflict: '凡躯机括术对抗神识垄断宗门',
    },
    tags: ['主角'],
    relationships: [],
    sourceRefs: [],
    status: 'active',
  } as unknown as AssetCard;
}

function makeReadySkeletonProjectDoc() {
  const hero = makeCompleteProtagonistCard();
  const episodes: EpisodeOutline[] = [
    {
      id: 'ep-01',
      index: 0,
      title: '锈表惊雷',
      purpose: '第 1 章切入黑市修表杀局，立住沈砚盲拆机括绝活',
      summary: '执法队深夜封锁暗巷搜查逆党，沈砚借修表台暗簧反杀探子并截获地脉密匙',
      core_event: '暗巷反杀执法探子夺取地脉密匙',
      hook: '密匙内层刻着已故师尊十年前的绝笔血印',
      unit_ref: 'unit-01',
      unit_phase: 'setup',
      conflict_chain: {
        inciting_cause: '执法队搜捕旧怀表',
        obstacle_escalation: '暗巷出入口被三阶封灵网锁死',
        solution_means: '逆拆修表台地下排风簧片引爆铜粉',
        twist_type: '目标颠覆·偏差转折',
        payoff_settlement: '直接收益',
      },
      character_progressions: [],
      emotional_beats: ['紧绷', '反杀痛快'],
      pacing_beats: ['铺垫', '推进'],
      foreshadowing: ['密匙血印'],
      payoffs: [],
      dependsOn: [],
      status: 'planned',
    },
    {
      id: 'ep-02',
      index: 1,
      title: '铜粉破网',
      purpose: '承接密匙血印线索，突破外城封灵关卡',
      summary: '沈砚顺血印暗码潜入废矿，借矿道风压破开追兵合围',
      core_event: '废矿风压破阵甩脱执法追兵',
      hook: '矿底石门后坐着本该死于十年前的大师兄',
      unit_ref: 'unit-01',
      unit_phase: 'escalate',
      character_progressions: [],
      emotional_beats: ['压迫', '惊愕'],
      pacing_beats: ['推进'],
      foreshadowing: [],
      payoffs: ['密匙血印'],
      dependsOn: ['ep-01'],
      status: 'planned',
    },
  ];
  const sceneGraph: SceneGraph = {
    nodes: [
      {
        id: 'sc-01',
        episodeId: 'ep-01',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'normal',
        lineTags: ['line-main'],
        title: '修表铺夜袭',
        summary: '执法探子上门盘查，沈砚盲拆暗簧反杀',
        assetRefs: ['char-hero'],
      },
      {
        id: 'sc-02',
        episodeId: 'ep-02',
        storyTime: 2,
        presentationOrder: { chapter: 1, pos: 0 },
        role: 'core-anchor',
        lineTags: ['line-main'],
        title: '废矿破封灵网',
        summary: '借风压引爆铜粉冲出合围',
        assetRefs: ['char-hero'],
      },
    ],
    edges: [{ id: 'e-1', from: 'sc-01', to: 'sc-02', type: 'CAUSAL' }],
    lines: [
      {
        id: 'line-main',
        name: '破锁复仇主线',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
        is_main_thread: true,
      },
    ],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };

  return {
    meta: { title: '机括残夜', logline: '盲眼机关师拆碎宗门封灵大阵' },
    storyboard: { scenes: [] },
    creative_preferences: {
      outline_depth: 'skeleton',
    },
    creative_brief: {
      genre: '东方玄幻',
      tone: '冷峻凌厉逆袭',
      rawRequirement: '机括流逆袭爽文',
      core_selling_point: '凡人精密机括术越阶拆解神识碾压',
      creative_philosophy: { characterDesignSchools: ['classic_dramatic_web'] },
    },
    world_setting: {
      premise: '天枢宗垄断神识修炼，民间严禁私造超阶机括',
      world_constitution: ['神识修士无法感知纯机械无灵力簧片陷阱'],
      society_and_ecology: {
        power_regime: '领主城邦个人强权式',
        resource_currencies: ['灵髓晶', '青铜母坯'],
      },
    },
    outline_v2: {
      main_goal: '拆毁天枢锁脉大阵夺回师门遗骸',
      central_conflict: '凡躯机括术与宗门神识霸权的生死博弈',
      opening_anchor: {
        premise_snapshot: '外城黑市修表铺寒夜',
        inciting_conflict: '执法队封巷搜捕旧怀表',
        protagonist_start_state: '神识被封的底层修表匠',
        opening_hook: '密匙浮现已故师尊绝笔血印',
      },
      phases: [], // skeleton 模式合法允许暂不拆多分卷 phases
      story_units: [
        {
          id: 'unit-01',
          title: '暗巷密匙破封局',
          estimated_episodes: 4,
          plot_mode: '冲突对抗',
          six_steps: {
            incident: '执法队深夜封巷搜查逆党遗物',
            desire: '保住师门怀表并查明密匙指向',
            obstacle: '三阶封灵网封死退路且左臂旧伤反噬',
            solution: '利用无灵力纯机械铜粉爆燃盲区破网',
            climax_twist: '废矿石门揭开大师兄假死潜伏真相',
            harvest_hook: '取得地脉副图，引出内城拍卖会暗标',
          },
        },
      ],
    },
    episode_outlines: episodes,
    scene_graph: sceneGraph,
    asset_cards: [hero],
    growth_curve: [
      {
        character_id: 'char-hero',
        start_state: '隐忍藏拙的黑市修表匠',
        wound_or_lack: '师门覆灭、神识被天谴锁封',
        desire: '查明血案夺回遗骸',
        need: '重建信任并开创凡人机括新道',
        turning_points: [{ turning_point: '废矿重逢破除孤狼执念', linked_episode_ids: ['ep-02'] }],
        regressions: [],
        end_state: '执掌天枢新秩序的总工',
        linked_episode_ids: ['ep-01', 'ep-02'],
      },
    ],
    novel: {
      chapters: [
        { id: 'ch-01', title: '锈表惊雷', sort_order: 0, episodeRefs: ['ep-01'], sections: [] },
        { id: 'ch-02', title: '铜粉破网', sort_order: 1, episodeRefs: ['ep-02'], sections: [] },
      ],
      story_decisions: [],
    },
  };
}

function makeToolCtx(projectPath: string, sessionId = 'sess-w7'): ToolContext {
  return {
    sessionId,
    messageId: 'msg-w7',
    agent: 'closure',
    projectPath,
    abort: new AbortController().signal,
    metadata: vi.fn(),
  };
}

function makeQualifiedReadContext(
  targetEpisodeId: string,
  orderedEpisodeIds: readonly string[],
  targetOrdinal: number,
  storyTimeCeiling = 10,
): NativeReadContext {
  return {
    pov: { kind: 'author' },
    h: {
      kind: 'chapter-bounded',
      targetOrdinal,
    },
    t: {
      kind: 'ordinal-bound',
      ceiling: storyTimeCeiling,
    },
    target: {
      episodeId: targetEpisodeId,
      targetOrdinal,
    },
    presentationOrder: {
      orderedEpisodeIds: [...orderedEpisodeIds],
    },
  } as unknown as NativeReadContext;
}

describe('Wave 7 Batch 3B — M7 写前总阀门、M6 世界状态与自定义表、M9 里程碑检查点、新工具族与 M10 写作思维原理闭环', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-w7-valve-theory-'));
    setExecuteToolFn(undefined);
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    for (const id of [
      'query_world_slice',
      'query_chapter_summary',
      'query_world_tables',
      'git_create_checkpoint',
    ]) {
      (registry as unknown as { tools?: Map<string, unknown> }).tools?.delete(id);
    }
    rmBestEffort(projectPath);
  });

  it('1. M7 PreWriteReadinessValve：skeleton 大纲仅豁免多分卷 phases，缺冲突/空壳集纲/缺主角/缺场景仍硬拦截并输出双轨补齐方案（write_chapter + start_batch）', async () => {
    // 写入初始化写作规则与文风基线以使 foundation.writing_rules_initialized & foundation.writing_style_established 就绪
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify({ ...createDefaultWritingRulesConfig(), styleConfirmed: true }),
      'utf8',
    );
    writeFileSync(
      path.join(projectPath, 'settings', 'style.md'),
      '# 本书文风指南\n冷峻克制、动作先于心理、善用感官实写推进节奏。\n',
      'utf8',
    );

    // (a) skeleton 完整就绪文档 → 5 域全绿放行（即使 phases=[] 也零误报）
    const readyDoc = makeReadySkeletonProjectDoc();
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(readyDoc), 'utf8');
    const readyInput = await collectAgentPreWriteValveInput({
      projectPath,
      rawProjectDoc: readyDoc as unknown as Record<string, unknown>,
      targetEpisodeId: 'ep-01',
      chapterBrief: { goal: '暗巷反杀执法探子夺取地脉密匙' },
      ctx: makeToolCtx(projectPath),
    });
    expect(readyInput.outlineDepth).toBe('skeleton');
    const readyEval = evaluatePreWriteReadinessValve(readyInput);
    expect(readyEval.passed).toBe(true);
    expect(readyEval.nextAction).toBe('PASS');
    expect(readyEval.failedChecks).toHaveLength(0);

    // (b) skeleton 但缺 central_conflict/main_goal + 空壳集纲 + 缺主角卡 + 缺场景节点 + 有未决 story_decision → 硬拦截且双轨分流
    const brokenDoc = {
      ...readyDoc,
      outline_v2: {
        phases: [], // skeleton 下不报 plot.volume_phase_goal，但必报 plot.outline_core！
      },
      episode_outlines: [
        {
          id: 'ep-01',
          index: 0,
          title: '第1章', // 空壳标题，无 summary/purpose/core_event
          status: 'planned',
        },
      ],
      asset_cards: [],
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      novel: {
        ...readyDoc.novel,
        story_decisions: [
          {
            id: 'dec-open-1',
            summary: '大师兄究竟是真叛变还是卧底？',
            status: 'open',
            relatedEpisodeId: 'ep-01',
          },
        ],
      },
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(brokenDoc), 'utf8');

    const runChapterChainSpy = vi.fn();
    const qualifiedChapterCtx: ToolContext = {
      ...makeToolCtx(projectPath),
      nativeTurnReference: { turnId: 'turn-1' } as never,
      skillExecutor: {
        executeSubskill: vi.fn() as never,
        runChapterChain: runChapterChainSpy as never,
        resolveNativeReadContext: vi.fn(async () => ({
          status: 'qualified' as const,
          context: makeQualifiedReadContext('ep-01', ['ep-01'], 0),
        })),
      },
    };

    const blockedChapterRes = await executeChapterWorkflow(
      { episodeId: 'ep-01', enforceReadinessValve: true },
      qualifiedChapterCtx,
    );
    // 铁律：未过总阀门前绝不调用 runChapterChain 烧 Token！
    expect(runChapterChainSpy).not.toHaveBeenCalled();
    const chMeta = blockedChapterRes.metadata as {
      type?: string;
      readinessValve?: {
        passed: boolean;
        autoRemediationSteps: Array<{ checkId: string }>;
        askAuthorQuestions: Array<{ checkId: string; options: Array<{ id: string }> }>;
      };
    };
    expect(chMeta.type).toBe('prewrite-readiness-blocked');
    expect(chMeta.readinessValve?.passed).toBe(false);
    const autoCheckIds = (chMeta.readinessValve?.autoRemediationSteps ?? []).map((s) => s.checkId);
    const authorCheckIds = (chMeta.readinessValve?.askAuthorQuestions ?? []).map((q) => q.checkId);
    // P0-04：skeleton 下豁免多分卷 plot.volume_phase_goal 且 plot.episode_scenes 改为降级告警放行，
    // 但严格拦下核心冲突/空壳单集/主角缺失/未决分歧！
    expect([...autoCheckIds, ...authorCheckIds]).not.toContain('plot.volume_phase_goal');
    expect([...autoCheckIds, ...authorCheckIds]).not.toContain('plot.episode_scenes');
    expect(autoCheckIds).toContain('plot.chapter_brief_goal');
    expect(authorCheckIds).toContain('plot.outline_core');
    expect(authorCheckIds).toContain('plot.current_episode_substantive');
    expect(authorCheckIds).toContain('foundation.protagonist_card');
    expect(authorCheckIds).toContain('decisions.open_story_decisions');
    expect(blockedChapterRes.output).toContain('A 轨：Leader 可自动补齐项');
    expect(blockedChapterRes.output).toContain('B 轨：需作者拍板决策项');

    // (c) start_batch 入口同样执行总阀门拦截（保留拓扑场以便进入总阀门检查，移除冲突/主角触发拦截），换回 readyDoc 后放行启动！
    const batchBrokenDoc = {
      ...readyDoc,
      outline_v2: { phases: [] }, // 缺 central_conflict & main_goal
      asset_cards: [], // 缺主角卡
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(batchBrokenDoc), 'utf8');

    const session = createSession({
      agentName: 'closure',
      projectPath,
      permissionMode: 'auto',
    });
    const blockedBatchRes = await startBatchTool.execute(
      { lineTag: 'line-main' },
      makeToolCtx(projectPath, session.id),
    );
    expect((blockedBatchRes.metadata as { type?: string }).type).toBe('prewrite-readiness-blocked');
    expect(blockedBatchRes.output).toContain('被写前总阀门拦截');

    // 写回完整就绪 skeleton 项目后，start_batch 顺利通过阀门并启动批量！
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(readyDoc), 'utf8');
    const passedBatchRes = await startBatchTool.execute(
      { lineTag: 'line-main' },
      makeToolCtx(projectPath, session.id),
    );
    expect((passedBatchRes.metadata as { type?: string } | undefined)?.type).not.toBe(
      'prewrite-readiness-blocked',
    );
    expect(passedBatchRes.output).toContain('批量已启动');

    // 纯函数双轨格式化直验
    const plan = buildPreWriteValveRemediationPlan(readyEval);
    expect(plan.autoRemediationSteps).toEqual([]);
    const brokenEval = evaluatePreWriteReadinessValve(
      await collectAgentPreWriteValveInput({
        projectPath,
        rawProjectDoc: brokenDoc as unknown as Record<string, unknown>,
        targetEpisodeId: 'ep-01',
        ctx: makeToolCtx(projectPath),
      }),
    );
    const brokenPlan = buildPreWriteValveRemediationPlan(brokenEval);
    const formatted = formatPreWriteValveFailureOutput(
      'write_chapter(ep-01) 被拦截',
      brokenEval,
      brokenPlan,
    );
    expect(formatted).toContain('A 轨：Leader 可自动补齐项');
    expect(formatted).toContain('B 轨：需作者拍板决策项');
  });

  it('2. M6 世界状态修订层 + 自定义系统表雷达 + 420 字状态保留 + 预检草稿 0 摘要修复 + M9 里程碑非阻塞挂钩', async () => {
    const z = (await import('zod')).z;
    const sliceCalls: unknown[] = [];
    const summaryCalls: unknown[] = [];
    const tableCalls: unknown[] = [];

    registry.register({
      id: 'query_world_slice',
      description: 'mock world slice with amendments',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        sliceCalls.push(params);
        return {
          title: 'ok',
          output: '',
          metadata: {
            ok: true,
            patches: [{ id: 'p1', subjectId: 'char-hero' }],
            amendmentOverlay: [
              {
                id: 'amend-1',
                subjectId: 'char-hero',
                path: '/injury',
                op: 'replace',
                value: '左臂经脉灼伤（作者修订覆盖）',
              },
            ],
          },
        };
      },
    });
    registry.register({
      id: 'query_chapter_summary',
      description: 'mock chapter summary',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        summaryCalls.push(params);
        return {
          title: 'ok',
          output: '',
          metadata: {
            ok: true,
            summaries: [{ episodeId: 'ep-01', synopsis: '沈砚暗巷反杀夺取密匙' }],
          },
        };
      },
    });
    registry.register({
      id: 'query_world_tables',
      description: 'mock custom world tables',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        tableCalls.push(params);
        return {
          title: 'ok',
          output: '',
          metadata: {
            ok: true,
            tables: [
              {
                tableId: 'tbl_mech',
                def: { name: '机括耐久表', mode: 'singleton_kv' },
                hud: '【机括耐久：72/100】',
              },
            ],
            radarSummary: ['机括耐久表(singleton_kv)：耐久=72/100'],
          },
        };
      },
    });

    // (a) collectBatchWorldAndCustomTableRadar 真实拉取章节摘要 + 修订态世界切片 + 自定义系统表雷达（修复 0 摘要死状态 bug）
    const readyDoc = makeReadySkeletonProjectDoc();
    const { worldStatePatchCounts, radar } = await collectBatchWorldAndCustomTableRadar(
      makeToolCtx(projectPath, 'sess-radar'),
      {
        sceneGraph: readyDoc.scene_graph,
        episodeOutlines: readyDoc.episode_outlines,
        novelChapters: readyDoc.novel.chapters as never,
        rawDoc: readyDoc as unknown as Record<string, unknown>,
      },
    );
    expect(sliceCalls).toHaveLength(1);
    expect(sliceCalls[0]).toMatchObject({ withPatches: true, includeAmendments: true });
    expect(summaryCalls).toHaveLength(1);
    expect(tableCalls).toHaveLength(1);
    expect(radar.worldStateEnabled).toBe(true);
    expect(radar.chapterSummaryCount).toBe(1);
    expect(radar.activeAmendmentCount).toBe(1);
    expect(radar.customTableCount).toBeGreaterThanOrEqual(1);
    expect(worldStatePatchCounts.get('char-hero')).toBe(2); // 1 derived patch + 1 amendment

    // (b) runPreFreezeWorldPreflight：当前序集纲已标 drafted 但章节摘要返回 0 条时，精准产出 world-slice-missing 警告而非静默跳过
    (registry as unknown as { tools?: Map<string, unknown> }).tools?.set('query_chapter_summary', {
      id: 'query_chapter_summary',
      description: 'empty summary mock',
      parameters: z.object({}).passthrough(),
      async execute() {
        return { title: 'ok', output: '', metadata: { ok: true, summaries: [] } };
      },
    });
    const readCtx = makeQualifiedReadContext('ep-02', ['ep-01', 'ep-02'], 1, 10);
    const abortSignal = new AbortController().signal;
    const preflightRes = await runPreFreezeWorldPreflight({
      projectPath,
      sessionId: 'sess-pf',
      abort: abortSignal,
      readContext: readCtx,
      worldQuerySession: {
        sessionId: 'sess-pf',
        abort: abortSignal,
        readContext: readCtx,
      },
      episodeOutlines: [
        { id: 'ep-01', index: 0, status: 'drafted' },
        { id: 'ep-02', index: 1, status: 'planned' },
      ],
      writablePreflight: false,
    });
    expect(preflightRes.warnings.some((w) => w.code === 'world-slice-missing')).toBe(true);

    // (c) world-sim-precheck：解除 130 字截断（放宽至 420 字）并注入 amendmentOverlay + customSystemTables 非水字数面板纪律
    expect(ON_STAGE_STATE_SUMMARY_CHAR_LIMIT).toBeGreaterThanOrEqual(400);
    const longLocationNote =
      '天枢外城第七废矿地下三百丈青铜水闸密室，' +
      '四周布满失修的引风铜管与半坍塌的锁灵石柱、'.repeat(6) +
      '且主闸石壁最末端清晰残留师尊十年前亲手刻下的逆阵图谱';
    expect(longLocationNote.length).toBeGreaterThan(130);

    const gate = compileWorldSimulationGate({
      episodeId: 'ep-02',
      isColdStartFirstChapter: false,
      brief: { goal: '潜入废矿破阵' },
      chapterScenes: [
        {
          id: 'sc-02',
          episodeId: 'ep-02',
          storyTime: 2,
          presentationOrder: { chapter: 1, pos: 0 },
          role: 'normal',
          lineTags: [],
          assetRefs: ['char-hero'],
        },
      ],
      assetCards: [makeCompleteProtagonistCard()],
      worldStateSnapshot: {
        subjects: [
          {
            subjectId: 'char-hero',
            sourceCardId: 'char-hero',
            name: '沈砚',
            state: {
              location: longLocationNote,
              inventory: '地脉密匙、三枚爆燃铜丸、师门残谱',
            },
          },
        ],
      },
      amendmentOverlay: [
        { subjectId: 'char-hero', path: '/injury', value: '左手小指骨裂已用铜夹固定' },
      ],
      customSystemTables: [
        { tableId: 'tbl_mech', name: '机括面板', hud: '【灵枢负荷：68%｜铜丸余量：3】' },
      ],
      hasWorldStoreData: true,
    });
    expect(gate.worldSimulationSheet).toBeDefined();
    expect(gate.worldSimulationSheet!.summaryText).toContain('逆阵图谱');
    expect(gate.worldSimulationSheet!.summaryText).toContain('左手小指骨裂已用铜夹固定');
    expect(gate.worldSimulationSheet!.summaryText).toContain('【灵枢负荷：68%｜铜丸余量：3】');
    expect(gate.worldSimulationSheet!.summaryText).toContain('非首秀/大突破严禁刷全量面板');

    // (d) M9 createMilestoneCheckpoint：start_batch / end_batch / 直接调用均非阻塞触发，且回调抛错绝不崩主流程
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify({ ...createDefaultWritingRulesConfig(), styleConfirmed: true }),
      'utf8',
    );
    writeFileSync(
      path.join(projectPath, 'settings', 'style.md'),
      '# 本书文风指南\n冷峻克制、动作先于心理、善用感官实写推进节奏。\n',
      'utf8',
    );
    writeFileSync(path.join(projectPath, 'project.yaml'), yaml.stringify(readyDoc), 'utf8');

    const milestoneMock = vi.fn().mockResolvedValue({ ok: true, commitHash: 'abc1234' });
    const session = createSession({
      agentName: 'closure',
      projectPath,
      permissionMode: 'execution',
    });
    updateSessionPermissionMode(session.id, 'execution');
    const ctxWithMilestone = {
      ...makeToolCtx(projectPath, session.id),
      skillExecutor: {
        executeSubskill: vi.fn() as never,
        createMilestoneCheckpoint: milestoneMock,
      } as never,
    };
    await startBatchTool.execute({ lineTag: 'line-main' }, ctxWithMilestone);
    expect(milestoneMock).toHaveBeenCalledWith(expect.objectContaining({ category: 'batch' }));
    await batchStatusTool.execute({}, ctxWithMilestone);
    await endBatchTool.execute({ outcome: 'done' }, ctxWithMilestone);
    expect(milestoneMock.mock.calls.length).toBeGreaterThanOrEqual(2);

    // 抛错容错验证（best-effort non-blocking）
    const throwingCtx = {
      ...makeToolCtx(projectPath, session.id),
      skillExecutor: {
        executeSubskill: vi.fn() as never,
        createMilestoneCheckpoint: vi.fn().mockRejectedValue(new Error('git lock busy')),
      } as never,
    };
    await expect(
      triggerMilestoneCheckpointBestEffort(throwingCtx, {
        category: 'chapter-settle',
        label: '测试异常不阻塞',
        episodeId: 'ep-01',
      }),
    ).resolves.toBeUndefined();
  });

  it('3. 新 Agent 工具模块（4 组共 10 个工具）：导出齐全、isRemoteProxyTool 标记保持为 true、diff 工具剥离 autoApply、world_table_mutate 支持 dryRun、propose_* 严守只读提案态', async () => {
    const allNewTools = [
      ...cardSchemaTools,
      ...worldTableTools,
      ...safeDeleteTools,
      ...gitTimelineTools,
    ];
    // 3 (card-schema) + 3 (world-table) + 3 (safe-delete) + 2 (git-timeline) = 11 个工具！
    expect(allNewTools).toHaveLength(11);
    expect(CARD_SCHEMA_TOOL_IDS).toEqual([
      'card_schema_read',
      'card_schema_update',
      'relationship_graph_update',
    ]);
    expect(WORLD_TABLE_TOOL_IDS).toEqual([
      'query_world_tables',
      'world_table_define',
      'world_table_mutate',
    ]);
    expect(SAFE_DELETE_TOOL_IDS).toEqual([
      'delete_impact_preview',
      'propose_safe_delete',
      'propose_chapter_rollback',
    ]);
    expect(GIT_TIMELINE_TOOL_IDS).toEqual(['git_create_checkpoint', 'propose_git_restore']);

    // 全部 11 个工具必须保持 isRemoteProxyTool === true（满足 toolRegistryLocalMarking 契约）
    for (const tool of allNewTools) {
      expect(isRemoteProxyTool(tool), `${tool.id} 必须带 REMOTE_PROXY_TOOL_FLAG`).toBe(true);
    }

    // ToolClass 映射精确核对（propose_* 严禁标 write，确保永不绕过 UI 确认直执删除/回滚/检出）
    expect(CARD_SCHEMA_TOOL_CLASSES).toEqual({
      card_schema_read: 'read',
      card_schema_update: 'diff',
      relationship_graph_update: 'diff',
    });
    expect(WORLD_TABLE_TOOL_CLASSES).toEqual({
      query_world_tables: 'read',
      world_table_define: 'write',
      world_table_mutate: 'write',
    });
    expect(SAFE_DELETE_TOOL_CLASSES).toEqual({
      delete_impact_preview: 'read',
      propose_safe_delete: 'read',
      propose_chapter_rollback: 'read',
    });
    expect(GIT_TIMELINE_TOOL_CLASSES).toEqual({
      git_create_checkpoint: 'write',
      propose_git_restore: 'read',
    });

    // Bridge 转发实测：card_schema_update / relationship_graph_update 自动剥离网关注入的 autoApply；world_table_mutate 透传 dryRun: true
    const forwardedCalls: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    setExecuteToolFn(async (toolId, params) => {
      forwardedCalls.push({ toolId, params: params as Record<string, unknown> });
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const ctx = makeToolCtx(projectPath);
    await cardSchemaUpdateTool.execute(
      {
        action: {
          op: 'register_field',
          field: { key: 'spirit_root', label: '灵根品阶', type: 'text', appliesTo: ['character'] },
        },
        autoApply: true,
      } as never,
      ctx,
    );
    expect(forwardedCalls[0]!.toolId).toBe('card_schema_update');
    expect(forwardedCalls[0]!.params).not.toHaveProperty('autoApply');

    await relationshipGraphUpdateTool.execute(
      {
        actions: [
          {
            op: 'add_edge',
            edge: { id: 'rel-1', from: 'char-a', to: 'char-b', relationType: 'rivalry' },
          },
        ],
        autoApply: false,
      } as never,
      ctx,
    );
    expect(forwardedCalls[1]!.toolId).toBe('relationship_graph_update');
    expect(forwardedCalls[1]!.params).not.toHaveProperty('autoApply');

    await worldTableMutateTool.execute(
      {
        action: { op: 'set_kv', tableId: 'tbl_1', key: 'hp', value: 95 },
        dryRun: true,
      } as never,
      ctx,
    );
    expect(forwardedCalls[2]).toEqual({
      toolId: 'world_table_mutate',
      params: {
        action: { op: 'set_kv', tableId: 'tbl_1', key: 'hp', value: 95 },
        dryRun: true,
      },
    });

    await proposeSafeDeleteTool.execute(
      { targetKind: 'asset_card', targetIds: ['card-x'], reason: '清理废弃草稿卡' } as never,
      ctx,
    );
    await proposeChapterRollbackTool.execute(
      {
        targetEpisodeId: 'ep-02',
        mode: 'unpublish_keep_outline',
        reason: '重写第二章切入点',
      } as never,
      ctx,
    );
    await gitCreateCheckpointTool.execute(
      { label: '第一卷封盘快照', category: 'milestone' } as never,
      ctx,
    );
    await proposeGitRestoreTool.execute(
      { commitOid: 'abc1234567', mode: 'preview', reason: '比对旧稿' } as never,
      ctx,
    );
    expect(forwardedCalls.map((c) => c.toolId)).toEqual([
      'card_schema_update',
      'relationship_graph_update',
      'world_table_mutate',
      'propose_safe_delete',
      'propose_chapter_rollback',
      'git_create_checkpoint',
      'propose_git_restore',
    ]);
  });

  it('4. M10 黄金三章预算（batch-signals >=3）、story_units 规划指引、视角机动侧写（third_person_flexible_foil）与 Lint f09 门控（零触碰 vendor/llmlint）', async () => {
    // (a) batch-signals.ts:316 修复：黄金前三章（currentEpIndex = 0..2）即便无高危锚点也直接命中 score >= 3（level='high'，autoTriggered=true）
    const ch1Ep = { id: 'ep-01', index: 0, title: '开篇', status: 'planned' } as EpisodeOutline;
    const ch1Signal = assessChapterImportance({
      episodeId: 'ep-01',
      episode: ch1Ep,
      episodeOutlines: [
        ch1Ep,
        { id: 'ep-02', index: 1, title: '第2章', status: 'planned' } as EpisodeOutline,
        { id: 'ep-03', index: 2, title: '第3章', status: 'planned' } as EpisodeOutline,
        { id: 'ep-04', index: 3, title: '第4章', status: 'planned' } as EpisodeOutline,
      ],
    });
    expect(ch1Signal.score).toBeGreaterThanOrEqual(3);
    expect(ch1Signal.level).toBe('high');
    expect(ch1Signal.autoTriggered).toBe(true);
    expect(ch1Signal.reasons.some((r) => r.startsWith('golden-opening-first-3'))).toBe(true);

    // (b) projectRulesLoader：story-planner / episode-planner / writer 黄金三章与九反转四结算规则注入
    const defaultCfg = createDefaultWritingRulesConfig();
    defaultCfg.fiveStageStyle = applyStyleSuiteToConfig('suite-05-suspense-noir-hardboiled')!;
    const storyPlannerRules = compilePlannerWritingRules(defaultCfg, {
      target: 'story-planner',
    });
    expect(storyPlannerRules).toContain('story_units');
    expect(storyPlannerRules).toContain('six_steps');
    expect(storyPlannerRules).toContain('冲突对抗');

    const epPlannerCh1Rules = compilePlannerWritingRules(defaultCfg, {
      target: 'episode-planner',
      chapterOrdinal: 0,
    });
    expect(epPlannerCh1Rules).toContain('黄金三章分集节拍');
    expect(epPlannerCh1Rules).toContain('TWIST_MECHANISM_VOCAB');
    expect(epPlannerCh1Rules).toContain('PAYOFF_SETTLEMENT_VOCAB');
    expect(epPlannerCh1Rules).toContain('Full vs Compact HUD');
    expect(epPlannerCh1Rules).toContain(defaultCfg.fiveStageStyle.opening!.label);

    const bareCfg = createDefaultWritingRulesConfig();
    const writerCh2Rules = compileWriterChapterRules(bareCfg, {
      chapterOrdinal: 1,
      manipulationModes: ['reveal_first'],
    });
    expect(writerCh2Rules.cameraResult.arbitrations.map((a) => a.code)).toContain(
      'INFO_GAP_RELAXES_SINGLE_ANCHOR',
    );
    expect(writerCh2Rules.stablePrefixRulesBlock).toContain('黄金三章正文执行基线');

    // (c) cameraDisciplineCompiler + lintEngine f09 门控（不碰 vendor/llmlint 任何字节）
    const flexCamera = compileCameraDiscipline({
      ...bareCfg.cameraDiscipline,
      pov: {
        ...bareCfg.cameraDiscipline.pov,
        mode: 'third_person_flexible_foil',
      },
    });
    expect(flexCamera.effectiveConfig.mind.introspectionMode).toBe('tactical_foil_glimpse');
    expect(flexCamera.stableRulesBlock).toContain('第三人称机动侧写');
    expect(flexCamera.stableRulesBlock).toContain('战术侧写微露');

    const engine = await getLintEngine();
    expect(engine).not.toBeNull();
    const foilTransitionProse =
      '沈砚收起青铜簧片转身走入雨幕。他并不知道，此刻的苏晚内心正因那枚残印掀起波澜。';
    const hardMindReadProse = '沈砚抬眸冷笑，一眼就看穿了她灵魂深处的悔恨与秘密。';

    const strictScan = engine!.scanText(foilTransitionProse, {
      chapterId: 'ch-f09-strict',
      povMode: 'third_person_single',
      introspectionMode: 'strict_external',
    });
    expect(
      strictScan.issues.some((i) => i.ruleId === 'closure.slop12.f09.blackbox-mind-reading'),
    ).toBe(true);

    expect(shouldRelaxFoilPerspectiveGate({ povMode: 'third_person_flexible_foil' })).toBe(true);
    expect(shouldRelaxFoilPerspectiveGate({ manipulationModes: ['reveal_first'] })).toBe(true);
    const flexScan = engine!.scanText(foilTransitionProse, {
      chapterId: 'ch-f09-flex',
      povMode: 'third_person_flexible_foil',
      introspectionMode: 'tactical_foil_glimpse',
    });
    expect(
      flexScan.issues.some((i) => i.ruleId === 'closure.slop12.f09.blackbox-mind-reading'),
    ).toBe(false);

    const flexHardViolationScan = engine!.scanText(hardMindReadProse, {
      chapterId: 'ch-f09-hard',
      povMode: 'third_person_flexible_foil',
      introspectionMode: 'tactical_foil_glimpse',
    });
    expect(
      flexHardViolationScan.issues.some(
        (i) => i.ruleId === 'closure.slop12.f09.blackbox-mind-reading',
      ),
    ).toBe(true);

    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        cameraDiscipline: flexCamera.effectiveConfig,
      }),
      'utf8',
    );
    const resolvedLintCtx = resolveChapterLintScanContext({
      projectPath,
      artifacts: {
        chapter_brief: {
          manipulationDirectives: [{ mode: 'omniscient_coincidence', actions: ['dramatic_irony'] }],
        },
      },
    });
    expect(resolvedLintCtx.povMode).toBe('third_person_flexible_foil');
    expect(resolvedLintCtx.manipulationModes).toContain('omniscient_coincidence');

    const vendorDiff = execSync(
      'git status --porcelain -- apps/desktop/agent/src/lint/vendor/llmlint',
      { cwd: REPO_ROOT, encoding: 'utf8' },
    ).trim();
    expect(vendorDiff).toBe('');
  });

  it('5. M10 brief-compiler 六种信息差真值表 + cadenceChapters 周期续草 + story_units 分卷合并 + climaxAndTwistPlan 透传', async () => {
    const infoReleaseMap: InfoReleaseMap = {
      version: 1,
      updatedBy: 'agent',
      entries: [
        {
          id: 'ir-1',
          sceneRef: 'sc-01',
          episodeId: 'ep-02',
          directive: {
            mode: 'protagonist_advantage',
            actions: ['dramatic_irony'],
            target: '沈砚提前拆掉了拍卖台下的自毁铜芯',
          },
        },
        {
          id: 'ir-2',
          sceneRef: 'sc-01',
          episodeId: 'ep-02',
          directive: {
            mode: 'method_foreseen',
            actions: ['withhold', 'plant'],
            target: '沈砚袖中藏着逆转磁极的母簧（严禁提前向读者揭穿具体拆法）',
          },
        },
        {
          id: 'ir-3',
          sceneRef: 'sc-01',
          episodeId: 'ep-02',
          directive: {
            mode: 'omniscient_coincidence',
            actions: ['release'],
            target: '两拨死敌正从南北暗渠同时摸向同一座废矿石门',
          },
        },
      ],
    };

    const episodes: EpisodeOutline[] = [
      { id: 'ep-01', index: 0, title: '第1章', status: 'drafted' } as EpisodeOutline,
      { id: 'ep-02', index: 1, title: '第2章', status: 'drafted' } as EpisodeOutline,
      { id: 'ep-03', index: 2, title: '第3章', status: 'drafted' } as EpisodeOutline,
      {
        id: 'ep-04',
        index: 3,
        title: '第4章',
        unit_ref: 'unit-vol1-a',
        unit_phase: 'climax',
        summary: '拍卖台引爆母簧反制长老',
        status: 'planned',
      } as EpisodeOutline,
      { id: 'ep-05', index: 4, title: '第5章', status: 'planned' } as EpisodeOutline,
    ];

    const promiseRegistry: PromiseRegistry = {
      version: 1,
      updatedBy: 'agent',
      promises: [
        {
          id: 'prom-due-cadence',
          title: '地脉血印三年之约',
          summary: '每 2 章需有血印异动回响',
          status: 'open',
          category: 'countdown_crisis',
          cadenceChapters: 2,
          importance: 0.8,
          tags: [],
          autoFulfill: true,
          source_type: 'manual',
          related_asset_ids: [],
          related_promise_ids: [],
          sourceRefs: [],
        },
        {
          id: 'prom-future-only',
          title: '第五章才首次埋下的远期悬念',
          summary: '后章才登场，不应在第4章误报逾期',
          status: 'open',
          cadenceChapters: 2,
          importance: 0.5,
          tags: [],
          autoFulfill: true,
          source_type: 'manual',
          related_asset_ids: [],
          related_promise_ids: [],
          sourceRefs: [],
        },
      ],
      beats: [
        {
          id: 'b-1',
          promiseId: 'prom-due-cadence',
          episodeId: 'ep-01',
          sceneRef: 'sc-00',
          kind: 'plant',
        },
        {
          id: 'b-future',
          promiseId: 'prom-future-only',
          episodeId: 'ep-05',
          sceneRef: 'sc-99',
          kind: 'plant',
        },
      ],
    };

    const reminders = collectCadenceRenewalReminders(
      promiseRegistry,
      undefined,
      episodes,
      3,
      undefined,
    );
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain('[countdown_crisis] 地脉血印三年之约');
    expect(reminders[0]).toContain('连续 3 章未续草');

    const staticOverview = buildStaticOverviewAnchorsSection({
      outlineV2: {
        main_goal: '破阵',
        phases: [
          {
            id: 'vol-1',
            title: '外城破局卷',
            story_units: [
              {
                id: 'unit-vol1-a',
                title: '黑市暗标争夺单元',
                estimated_episodes: 5,
                plot_mode: '博弈谋略',
                six_steps: {
                  desire: '拍下母坯并反杀设局执事',
                  climax_twist: '母簧逆转磁极令执事法器自毁',
                },
              },
            ],
          } as never,
        ],
      },
    });
    expect(staticOverview).toContain('黑市暗标争夺单元');
    expect(staticOverview).toContain('博弈谋略');

    const anchorSec = buildEpisodeAnchorsSection({
      episode: episodes[3],
      allEpisodes: episodes,
      outlinePhases: [
        {
          id: 'vol-1',
          title: '外城破局卷',
          story_units: [
            {
              id: 'unit-vol1-a',
              title: '黑市暗标争夺单元',
              plot_mode: '博弈谋略',
              six_steps: {
                incident: '拍卖行放出假母坯诱饵',
                desire: '掉包真母坯并全身而退',
                obstacle: '金丹执事神识锁场',
                solution: '无灵力磁极母簧暗度陈仓',
                climax_twist: '当众引爆执事本命阵盘',
                harvest_hook: '母坯内藏上界工造局坐标',
              },
            },
          ],
        } as never,
      ],
      targetOrdinal: 3,
      totalEpisodes: 5,
    });
    expect(anchorSec).toContain('黑市暗标争夺单元');
    expect(anchorSec).toContain('破局方法=无灵力磁极母簧暗度陈仓');

    const compilerNode = createBriefCompilerNode();
    const runSnap: RunSnapshot = {
      runId: 'run-brief-w7',
      status: 'running',
      currentNodeId: 'brief-compiler-node',
      projectPath,
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        chapter_brief_input: {
          episodeId: 'ep-02',
          brief: {
            goal: '潜入拍卖台布设逆磁母簧',
          },
        },
        scene_graph: {
          nodes: [
            {
              id: 'sc-01',
              episodeId: 'ep-02',
              storyTime: 2,
              presentationOrder: { chapter: 1, pos: 0 },
              role: 'normal',
              lineTags: [],
            },
          ],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 1,
          updatedBy: 'user',
        },
        episode_outlines: episodes,
        info_release_map: infoReleaseMap,
        director_climax_twist_plan: {
          buildMode: '转折颠覆布局',
          twistMechanism: '阻碍递进·方法转折',
          payoffSettlement: {
            directGain: '夺得青铜母坯',
            spiritualFeedback: '洗刷师门污名',
            reactionTiers: ['执事破防失态', '外城散修哗然敬畏'],
            residualThread: '母坯夹层浮现内城总坛密图',
          },
        },
        settings_context: '世界设定已就绪',
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };

    const compiledRes = await compilerNode.run({ run: runSnap, requirement: '' });
    const brief = compiledRes.artifact as Record<string, unknown>;
    expect(String(brief.protagonistKnows ?? '')).toContain('自毁铜芯');
    expect(String(brief.protagonistKnows ?? '')).toContain('母簧');
    expect(String(brief.mustHide ?? '')).toContain('严禁向读者与对手提前剧透具体破局手段');
    expect(String(brief.readerKnows ?? '')).toContain('两拨死敌');
    expect(brief.climaxAndTwistPlan).toMatchObject({
      buildMode: '转折颠覆布局',
      twistMechanism: '阻碍递进·方法转折',
    });
  });

  it('6. M10 双轴情绪拓扑验证（emotion-verify-node）、连排细纲 Hook.unlanded 体检、S/A/B/C 角色升格候选与 story-sync 阶段演化/系统表非破坏提议', async () => {
    const emotionNode = createEmotionVerifyNode();
    const crisisEscalationCurve: EmotionCurve = {
      unit: 'scene',
      points: [
        {
          refId: 's1',
          sceneMood: '危机初现',
          sceneVad: { v: -0.3, a: 0.3, d: -0.2 },
          characters: [],
        },
        {
          refId: 's2',
          sceneMood: '追兵合围',
          sceneVad: { v: -0.5, a: 0.55, d: -0.4 },
          characters: [],
        },
        {
          refId: 's3',
          sceneMood: '退路封死',
          sceneVad: { v: -0.7, a: 0.8, d: -0.6 },
          characters: [],
        },
        {
          refId: 's4',
          sceneMood: '绝境反杀大爽',
          sceneVad: { v: 0.8, a: 0.95, d: 0.85 },
          characters: [],
        },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
    const crisisRes = await emotionNode.run({
      run: {
        runId: 'r-emo-1',
        status: 'running',
        currentNodeId: null,
        projectPath,
        completedNodes: [],
        pendingNodes: [],
        artifacts: { emotion_curve: crisisEscalationCurve },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      },
      requirement: '',
    });
    const crisisVerify = crisisRes.artifact as {
      flags: string[];
      readerTopology: { compressionReboundDetected?: boolean; unearnedPayoffDetected?: boolean };
    };
    expect(crisisVerify.flags).not.toContain('consecutive_climax_fatigue');
    expect(crisisVerify.readerTopology.compressionReboundDetected).toBe(true);
    expect(crisisVerify.readerTopology.unearnedPayoffDetected).toBe(false);

    const shallowDipCurve: EmotionCurve = {
      unit: 'scene',
      points: [
        {
          refId: 's1',
          sceneMood: '顺风日常',
          sceneVad: { v: 0.2, a: 0.4, d: 0.3 },
          characters: [],
        },
        {
          refId: 's2',
          sceneMood: '无压硬爽',
          sceneVad: { v: 0.85, a: 0.9, d: 0.85 },
          characters: [],
        },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
    const shallowRes = await emotionNode.run({
      run: {
        runId: 'r-emo-2',
        status: 'running',
        currentNodeId: null,
        projectPath,
        completedNodes: [],
        pendingNodes: [],
        artifacts: { emotion_curve: shallowDipCurve },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      },
      requirement: '',
    });
    const shallowVerify = shallowRes.artifact as { flags: string[] };
    expect(shallowVerify.flags).toContain('unearned_payoff_shallow_dip');

    const unlandedEpisodes: EpisodeOutline[] = [
      {
        id: 'ep-01',
        index: 0,
        title: '血刃临喉',
        purpose: '暗杀突袭',
        summary: '刺客撞碎修表铺木门',
        core_event: '暗杀突袭',
        hook: '黑衣死士破门而入，淬毒刀锋已抵住沈砚咽喉，生死一线',
        dependsOn: [],
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        status: 'planned',
      },
      {
        id: 'ep-02',
        index: 1,
        title: '集市买菜',
        purpose: '日常闲逛',
        summary: '三年后风平浪静，主角在清晨集市悠闲度日挑拣白菜',
        core_event: '日常闲聊',
        hook: '',
        dependsOn: [],
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        status: 'planned',
      },
      {
        id: 'ep-03',
        index: 2,
        title: '城门盘查',
        purpose: '入城冲突',
        summary: '城门守卫盘查路引',
        core_event: '路引风波',
        hook: '守卫认出通缉画像',
        dependsOn: ['ep-02'],
        character_progressions: [],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        status: 'planned',
      },
    ];

    const hookCtx = buildHookLandingPrecheckContext(unlandedEpisodes);
    expect(hookCtx.hints.map((h) => h.kind)).toEqual(['dangling_prior_hook', 'missing_hook']);

    const detReport = buildDeterministicEpisodeBatchReviewReport({
      episodes: unlandedEpisodes,
      rangePreset: 'first_5',
    });
    expect(detReport.findings.some((f) => f.findingId.startsWith('Hook.unlanded'))).toBe(true);

    const llmOnce = vi.fn(async () => ({
      content: JSON.stringify({
        verdict: 'pass',
        summary: '模型未注意钩子断档',
        dimensionStatuses: [],
        findings: [],
      }),
      finishReason: 'stop' as const,
    }));
    const mergedReview = await runEpisodeBatchReview(
      { episodes: unlandedEpisodes, rangePreset: 'first_5' },
      { generate: llmOnce as never },
    );
    expect(llmOnce).toHaveBeenCalledTimes(1);
    expect(mergedReview.verdict).toBe('needs_attention');
    expect(mergedReview.findings.filter((f) => f.title.includes('[Hook.unlanded]'))).toHaveLength(
      2,
    );

    const promoCandidates = computeCharacterPromotionCandidates({
      assetCards: [
        { id: 'c-mob', type: 'character', name: '赵铁匠', characterTier: 'C' },
        { id: 'c-func', type: 'character', name: '林执事', characterTier: 'B' },
        { id: 'c-heavy', type: 'character', name: '苏璃', characterTier: 'A' },
      ],
      mentionRows: [
        {
          entryId: 'c-mob',
          episodeId: 'ep-01',
          presence: 'present',
          coarseCount: 4,
          stateChanged: 1,
        },
        {
          entryId: 'c-mob',
          episodeId: 'ep-02',
          presence: 'present',
          coarseCount: 4,
          stateChanged: 0,
        },
        {
          entryId: 'c-func',
          episodeId: 'ep-01',
          presence: 'present',
          coarseCount: 5,
          stateChanged: 1,
        },
        {
          entryId: 'c-func',
          episodeId: 'ep-02',
          presence: 'present',
          coarseCount: 5,
          stateChanged: 1,
        },
        {
          entryId: 'c-func',
          episodeId: 'ep-03',
          presence: 'present',
          coarseCount: 4,
          stateChanged: 0,
        },
        {
          entryId: 'c-func',
          episodeId: 'ep-04',
          presence: 'present',
          coarseCount: 4,
          stateChanged: 0,
        },
        ...Array.from({ length: 8 }, (_, idx) => ({
          entryId: 'c-heavy',
          episodeId: `ep-0${idx + 1}`,
          presence: 'present',
          coarseCount: 5,
          stateChanged: 1,
        })),
      ],
    });
    expect(promoCandidates.map((c) => `${c.cardId}:${c.fromTier}->${c.toTier}`)).toEqual([
      'c-mob:C->B',
      'c-func:B->A',
      'c-heavy:A->S',
    ]);

    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      yaml.stringify(makeReadySkeletonProjectDoc()),
      'utf8',
    );
    mkdirSync(path.join(projectPath, '.closure', 'world'), { recursive: true });
    writeFileSync(
      path.join(projectPath, '.closure', 'world', 'custom-tables.json'),
      JSON.stringify({
        tables: [
          {
            id: 'tbl_mech',
            name: '机括面板',
            mode: 'singleton_kv',
            columns: [{ key: 'durability', label: '耐久', type: 'number' }],
          },
        ],
      }),
      'utf8',
    );

    const syncGenerateSpy = vi.fn(async (_msgs: unknown, _sys: string, tools: unknown[]) => {
      expect(tools).toEqual([]);
      return {
        content: JSON.stringify({
          summary: '提取灵枢二阶演化与机括耐久结算建议',
          patches: [],
          evolutionStageHints: [
            {
              cardId: 'char-hero',
              stageId: 'stage-unlock-2',
              label: '双核灵枢态',
              structuralSummary: '永久解封左手副灵枢',
            },
          ],
          customTableSuggestions: [
            {
              kind: 'custom_table_delta',
              tableId: 'tbl_mech',
              op: 'set_kv',
              key: 'durability',
              values: { durability: 100 },
              reason: '重锻铜芯恢复满耐久',
            },
            {
              kind: 'custom_table_delta',
              tableId: 'tbl_mech',
              op: 'delete_row',
              rowId: 'bad',
              reason: '破坏性删行必须被过滤',
            },
          ],
        }),
        finishReason: 'stop' as const,
      };
    });

    const storySyncNode = createStorySyncNode({
      projectPath,
      llm: { generate: syncGenerateSpy as never },
    });
    const syncOut = await storySyncNode.run({
      run: {
        runId: 'run-sync-w7',
        status: 'running',
        currentNodeId: 'story-sync-agent',
        projectPath,
        completedNodes: [],
        pendingNodes: [],
        artifacts: {
          chapter_brief_input: { episodeId: 'ep-01' },
          'draft.initial': { chapterId: 'ch-01', text: '沈砚重锻铜芯，左手副灵枢彻底贯通。' },
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      },
      requirement: '',
    });
    expect(syncGenerateSpy).toHaveBeenCalledTimes(1);
    const syncArt = syncOut.artifact as {
      evolutionStageHints?: Array<{ stageId: string }>;
      customTableSuggestions?: Array<{ op: string; tableId: string }>;
    };
    expect(syncArt.evolutionStageHints).toHaveLength(1);
    expect(syncArt.evolutionStageHints![0]!.stageId).toBe('stage-unlock-2');
    expect(syncArt.customTableSuggestions).toHaveLength(1);
    expect(syncArt.customTableSuggestions![0]!.op).toBe('set_kv');
  });
});
