import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  GENRE_PLOT_RULER_PRESETS,
  insertTwistOpSchema,
  type EmotionCurve,
  type EmotionVerifyResult,
  type EpisodeOutline,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { createCompletenessVerifyNode } from '../src/nodes/completeness-verify-node';
import { createEmotionVerifyNode, derivePayoffEvents } from '../src/nodes/emotion-verify-node';
import {
  buildDirectorClimaxDirectiveContext,
  dispatchDirectorAndAuthorInfoRelease,
  parseDirectorClimaxTwistPlan,
} from '../src/tool/write-chapter';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext } from '../src/types';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    id: 'run-w8a2',
    sessionId: 'sess-w8a2',
    workflowId: 'chapter-chain',
    projectPath: 'C:/tmp/w8a2-project',
    status: 'running',
    currentNodeId: 'brief-compiler-node',
    stepIndex: 0,
    artifacts,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  };
}

function makeMockToolContext(content: string): {
  ctx: ToolContext;
  runAgentWithExplicitSystem: ReturnType<typeof vi.fn>;
} {
  const runAgentWithExplicitSystem = vi.fn().mockResolvedValue({ content });
  return {
    runAgentWithExplicitSystem,
    ctx: {
      sessionId: 'sess-w8a2',
      projectPath: 'C:/tmp/w8a2-project',
      abort: new AbortController().signal,
      skillExecutor: {
        runAgentWithExplicitSystem,
        runChapterChain: vi.fn(),
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
      },
    },
  };
}

function makeBaseSceneGraph(): SceneGraph {
  return {
    nodes: [
      {
        id: 'sc-1',
        label: '暗巷察觉账册疑点',
        episodeId: 'ep-1',
        storyTime: 10,
        role: 'normal',
        lineTags: ['line-main'],
        assetRefs: ['char-mc', 'char-spy'],
      },
      {
        id: 'sc-2',
        label: '库房密室发现双印',
        episodeId: 'ep-2',
        storyTime: 20,
        role: 'normal',
        lineTags: ['line-main'],
        assetRefs: ['char-mc', 'char-spy'],
      },
      {
        id: 'sc-3',
        label: '堂审对质爆发',
        episodeId: 'ep-3',
        storyTime: 30,
        role: 'core-anchor',
        pacingRole: 'climax',
        lineTags: ['line-main'],
        assetRefs: ['char-mc', 'char-spy'],
      },
      {
        id: 'sc-4',
        label: '战后清点余波',
        episodeId: 'ep-4',
        storyTime: 40,
        role: 'normal',
        lineTags: ['line-main'],
        assetRefs: ['char-mc'],
      },
    ],
    edges: [
      { id: 'e1', from: 'sc-1', to: 'sc-2', type: 'CAUSAL' },
      { id: 'e2', from: 'sc-2', to: 'sc-3', type: 'CAUSAL' },
      { id: 'e3', from: 'sc-3', to: 'sc-4', type: 'CAUSAL' },
    ],
    lines: [
      {
        id: 'line-main',
        name: '商路主线',
        topology_role: 'converging',
        convergence_target: 'sc-4',
        line_family: 'continuous',
      },
    ],
    art_overrides: [],
    version: 1,
    updatedBy: 'agent',
  };
}

function makeOkGenerate(payload: unknown): ReturnType<typeof vi.fn<GenerateFn>> {
  return vi.fn<GenerateFn>(async () => ({
    text: JSON.stringify(payload),
    content: JSON.stringify(payload),
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 10 },
  }));
}

describe('Wave 8A Batch 8A.2: Director 高潮执导台 × 反套路自由度 × Completeness/Brief V3 闭环', () => {
  beforeAll(() => {
    registerBuiltinTools();
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 1. Prompt YAML 解析与反套路红线契约校验
  // ══════════════════════════════════════════════════════════════════════════

  describe('1. Prompt YAML 解析与契约校验', () => {
    it('director-agent.yaml 解析有效且完整落实精选 1-2 项结算、非完美结局、反向护栏与 insert_twist 公平锁', async () => {
      const prompt = await loadAgentPrompt('director-agent');
      expect(prompt.system.length).toBeGreaterThan(200);
      expect(prompt.userTemplate).toContain('{{climaxDirectiveContext}}');

      // 四重结算严禁四选全满 + 禁路人倒吸凉气
      expect(prompt.system).toContain('严禁场场四选全满');
      expect(prompt.system).toContain('1–2 项');
      expect(prompt.system).toContain('倒吸凉气');

      // 同等尊重惨胜 / 无功而返 / 静水深流留白 / 黑色幽默
      expect(prompt.system).toContain('惨胜');
      expect(prompt.system).toContain('无功而返');
      expect(prompt.system).toContain('静水深流留白');
      expect(prompt.system).toContain('黑色幽默');

      // 反向护栏：命中 freeform_override / intentional_variance_reason 严禁拉回标准爽文钩子
      expect(prompt.system).toContain('freeform_override');
      expect(prompt.system).toContain('intentional_variance_reason');
      expect(prompt.system).toContain('严禁把本章拉回标准爽文钩子');

      // ⑥伪装人物节制 + insert_twist 公平锁参数
      expect(prompt.system).toContain('⑥伪装人物');
      expect(prompt.system).toContain('priorForeshadowRefs');
      expect(prompt.system).toContain('remediationStrategy');
      expect(prompt.system).toContain('retroactive_mortise');
      expect(prompt.system).toContain('deferred_plant_bridge');
      expect(prompt.system).toContain('disguiserAssetId');
    });

    it('completeness-verify-agent.yaml 解析有效且涵盖四大纯代码 V3 信号与 literary_freeform 最高尊重', async () => {
      const prompt = await loadAgentPrompt('completeness-verify-agent');
      expect(prompt.system.length).toBeGreaterThan(200);
      expect(prompt.userTemplate).toContain('{{candidates}}');
      expect(prompt.userTemplate).toContain('{{draftText}}');

      for (const token of [
        'sellingPointStarvation',
        'antiDeflation',
        'fiveFamilyPlotLines',
        'antiFormulaicMonotony',
        'plotRulerContext',
        'literary_freeform',
        'freeformOverride',
        'intentionalVarianceReason',
        '绝非硬门禁',
        '惨胜',
        '无功而返',
        '静水深流留白',
        '黑色幽默',
      ]) {
        expect(prompt.system).toContain(token);
      }
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. Director 按需高潮执导台 & 反向护栏 & 反套路自由度解析
  // ══════════════════════════════════════════════════════════════════════════

  describe('2. Director 按需高潮执导台与反套路自由度', () => {
    it('普通铺垫章（无 climax/harvest/stakes/twist/freeform）返回空串，绝不灌注高潮模板', () => {
      const ctx = buildDirectorClimaxDirectiveContext({
        episodeId: 'ep-1',
        episodeOutlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '日常采购',
            unit_ref: 'u-1',
            unit_phase: 'setup',
          } as unknown as EpisodeOutline,
        ],
        initialArtifacts: {
          creative_brief: {
            structure_strictness: 'balanced_organic',
            plot_ruler_profile: GENRE_PLOT_RULER_PRESETS.urban,
          },
        },
        sceneGraph: {
          ...makeBaseSceneGraph(),
          nodes: [
            {
              id: 'sc-1',
              label: '茶馆闲谈',
              episodeId: 'ep-1',
              storyTime: 10,
              role: 'normal',
              lineTags: ['line-main'],
            },
          ],
        },
        leaderBrief: { goal: '铺垫人物日常' },
      });
      expect(ctx).toBe('');
    });

    it('高潮/收束/climax_stakes_card/twist_type 章按需注入六步、因果前提、筹码卡、未收伏笔、在场⑥伪装人物与 PlotRulerProfile 分布区间', () => {
      const promiseRegistry: PromiseRegistry = {
        promises: [
          {
            id: 'p-ledger',
            title: '双印假账伏笔',
            summary: '账册右下角有暗记',
            status: 'open',
            importance: 0.9,
            deadlineEpisodeId: 'ep-3',
          },
          {
            id: 'p-done',
            title: '已兑现旧伏笔',
            summary: '已回收',
            status: 'fulfilled',
          },
        ],
        beats: [
          { id: 'b1', promiseId: 'p-ledger', sceneRef: 'sc-1', kind: 'plant', episodeId: 'ep-1' },
        ],
        version: 1,
        updatedBy: 'agent',
      };

      const raw = buildDirectorClimaxDirectiveContext({
        episodeId: 'ep-3',
        episodeOutlines: [
          {
            id: 'ep-3',
            index: 2,
            title: '堂审拆穿假账',
            unit_ref: 'u-1',
            unit_phase: 'climax',
            climax_stakes_card: {
              build_mode: '蓄压反转',
              protagonist_at_stake: '家族商号查封危局',
              target_reward: '夺回北关货权',
              compression_episodes: ['ep-1', 'ep-2'],
              payoff_settlement: {
                direct_gain: '保住商号并拿回盐引',
                psychological_release: '反手洗清十年冤名',
              },
            },
            conflict_chain: {
              twist_type: '伪装跳反',
            },
          } as unknown as EpisodeOutline,
        ],
        initialArtifacts: {
          outline_v2: {
            phases: [
              {
                id: 'ph-1',
                title: '卷一',
                story_units: [
                  {
                    id: 'u-1',
                    title: '商路反杀',
                    plot_mode: '智谋破局',
                    six_steps: {
                      incident: '货船被扣',
                      desire: '追回账本',
                      obstacle: '掌柜作伪证',
                      solution: '双印比对',
                      climax_twist: '亲信掌柜实为敌方卧底当堂掉马',
                      harvest_hook: '北关真正幕后人浮现',
                    },
                    supplies_prerequisite_for: ['u-2'],
                    anti_block_lock: {
                      unlocks_resource_or_info: '北关密印与旧账母本',
                      required_by_unit_id: 'u-2',
                    },
                    anti_deflation_renewal: {
                      continuous_line_ref: 'line-main',
                      next_desire_seed: '追查密印背后的京城贵人',
                      renewal_type: 'escalate_goal',
                    },
                  },
                ],
              },
            ],
          },
          promise_registry: promiseRegistry,
          asset_cards: [
            {
              id: 'char-spy',
              type: 'character',
              name: '周掌柜',
              basics: { functionalRole: '伪装人物' },
              personality: { surface: '忠厚老实的老账房', innerTruth: '盐帮安插十年的暗桩' },
            },
            {
              id: 'char-mc',
              type: 'character',
              name: '沈砚',
              basics: { functionalRole: '全局人物' },
            },
          ],
          creative_brief: {
            structure_strictness: 'balanced_organic',
            plot_ruler_profile: GENRE_PLOT_RULER_PRESETS.mystery,
          },
        },
        sceneGraph: makeBaseSceneGraph(),
        leaderBrief: { goal: '当堂反转揭破周掌柜卧底身份' },
      });

      expect(raw.length).toBeGreaterThan(0);
      expect(raw).toContain('unitPhase: climax');
      expect(raw).toContain('unitTitle: 商路反杀');
      expect(raw).toContain('sixSteps:');
      expect(raw).toContain('climax_twist:');
      expect(raw).toContain('卧底当堂掉马');
      expect(raw).toContain('suppliesPrerequisiteFor: u-2');
      expect(raw).toContain('protagonist_at_stake: 家族商号查封危局');
      expect(raw).toContain('uncollectedPromises:');
      expect(raw).toContain('id: p-ledger');
      expect(raw).toContain('title: 双印假账伏笔');
      expect(raw).toContain('plantSceneRefs: sc-1');
      expect(raw).toContain('inSceneDisguisers:');
      expect(raw).toContain('char-spy');
      expect(raw).toContain('周掌柜');
      expect(raw).toContain('伪装人物');
      expect(raw).toContain('plotRuler:');
      expect(raw).toContain('structureStrictness: balanced_organic');
      const band = GENRE_PLOT_RULER_PRESETS.mystery.compressionToReboundRatioBand;
      expect(raw).toContain('compressionToReboundRatioBand:');
      expect(raw).toContain(`min:${band.min}`);
      expect(raw).toContain(`p25:${band.p25}`);
      expect(raw).toContain(`p75:${band.p75}`);
      expect(raw).toContain(`max:${band.max}`);
      expect(raw).toContain(band.variance_note);
      expect(raw).toContain('settlementDiscipline:');
      expect(raw).toContain('1-2 项');
      expect(raw).toContain('惨胜/无功而返/静水深流留白/黑色幽默');
    });

    it('普通非高潮章命中 freeform_override / intentional_variance_reason 时仅注入反向护栏（严禁拉回标准爽文钩子）', () => {
      const raw = buildDirectorClimaxDirectiveContext({
        episodeId: 'ep-1',
        episodeOutlines: [
          {
            id: 'ep-1',
            index: 0,
            title: '雪夜空屋',
            unit_ref: 'u-quiet',
            unit_phase: 'setup',
            freeform_override: true,
            intentional_variance_reason: '刻意写静水深流留白，不留商业强钩子',
          } as unknown as EpisodeOutline,
        ],
        initialArtifacts: {},
        sceneGraph: {
          ...makeBaseSceneGraph(),
          nodes: [
            {
              id: 'sc-1',
              label: '炉火独坐',
              episodeId: 'ep-1',
              storyTime: 10,
              role: 'normal',
              lineTags: ['line-main'],
            },
          ],
        },
        leaderBrief: { goal: '静水深流日常留白' },
      });

      expect(raw).not.toContain('sixSteps');
      expect(raw).toContain('freeformGuardrail:');
      expect(raw).toContain('freeformOverride: true');
      expect(raw).toContain('intentionalVarianceReason: 刻意写静水深流留白，不留商业强钩子');
      expect(raw).toContain('严禁拉回标准爽文钩子');
    });

    it('parseDirectorClimaxTwistPlan 与 dispatchDirectorAndAuthorInfoRelease 完整写入反套路自由度标记到 director_climax_twist_plan', async () => {
      const directorJson = JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '悲凉', emotionEnd: '沉静', steer: '克制惨胜余震' },
        atomicEditProposals: [],
        storyDecisions: [],
        climaxAndTwistPlan: {
          buildMode: '惨胜代价',
          payoffSettlement: {
            directGain: '守住了孤城但折损半数老兵',
          },
          endingStyle: '惨胜',
          tacticalFoilGlimpse: '城楼老卒望见残旗未倒，默默合上战友双眼',
          freeformOverride: true,
          intentionalVarianceReason: '保留悲剧余味，严禁拉回欢呼爽点',
        },
      });

      const parsed = parseDirectorClimaxTwistPlan(directorJson);
      expect(parsed).toEqual({
        buildMode: '惨胜代价',
        payoffSettlement: { directGain: '守住了孤城但折损半数老兵' },
        endingStyle: '惨胜',
        tacticalFoilGlimpse: '城楼老卒望见残旗未倒，默默合上战友双眼',
        freeformOverride: true,
        intentionalVarianceReason: '保留悲剧余味，严禁拉回欢呼爽点',
      });

      const { ctx } = makeMockToolContext(directorJson);
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
      };
      const result = await dispatchDirectorAndAuthorInfoRelease(
        'ep-3',
        { goal: '守城惨胜' },
        initialArtifacts,
        ctx,
        false,
        [
          {
            id: 'ep-3',
            index: 2,
            title: '孤城惨胜',
            unit_phase: 'climax',
          } as unknown as EpisodeOutline,
        ],
      );
      expect(result?.climaxAndTwistPlan).toEqual(parsed);
      expect(initialArtifacts['director_climax_twist_plan']).toEqual(parsed);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. write-chapter.ts insert_twist V3 双向公平锁接线验证
  // ══════════════════════════════════════════════════════════════════════════

  describe('3. write-chapter.ts insert_twist V3 反转双向公平锁', () => {
    const basePromises: PromiseRegistry = {
      promises: [
        { id: 'p-1', title: '伏笔一：掌柜左手旧疤', summary: '暗示盐帮出身', status: 'open' },
        { id: 'p-2', title: '伏笔二：假账双印墨渍', summary: '暗示账册被调包', status: 'open' },
      ],
      beats: [
        { id: 'b-1', promiseId: 'p-1', sceneRef: 'sc-1', kind: 'plant', episodeId: 'ep-1' },
        { id: 'b-2', promiseId: 'p-2', sceneRef: 'sc-2', kind: 'plant', episodeId: 'ep-2' },
      ],
      version: 1,
      updatedBy: 'agent',
    };

    const baseCards = [
      { id: 'char-spy', type: 'character', name: '周掌柜', basics: { functionalRole: '伪装人物' } },
      {
        id: 'char-innocent',
        type: 'character',
        name: '阿福',
        basics: { functionalRole: '情绪人物' },
      },
    ];

    it('前置伏笔不足 2 处且无补救策略 → Director 通道阻断（blocking），防机械降神', async () => {
      const directorOutput = JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '震惊' },
        atomicEditProposals: [
          {
            op: {
              op: 'insert_twist',
              afterSceneId: 'sc-3',
              twistScene: {
                id: 'sc-twist-1',
                label: '周掌柜突兀跳反',
                storyTime: 35,
                outcomeType: '反转',
              },
              rewireEdgesTo: ['sc-4'],
              twistMechanism: '伪装跳反',
              disguiserAssetId: 'char-spy',
              priorForeshadowRefs: ['p-1'],
            },
            rationale: '在堂审后插反转',
          },
        ],
        storyDecisions: [],
      });

      const { ctx } = makeMockToolContext(directorOutput);
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        promise_registry: basePromises,
        asset_cards: baseCards,
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
      };

      const res = await dispatchDirectorAndAuthorInfoRelease(
        'ep-3',
        { goal: '反转测试' },
        initialArtifacts,
        ctx,
        false,
        [{ id: 'ep-3', index: 2, title: '堂审' } as unknown as EpisodeOutline],
      );

      expect(res?.atomicEdits).not.toBeNull();
      expect(res?.atomicEdits?.validation.valid).toBe(false);
      expect(
        res?.atomicEdits?.validation.blockingIssues.some(
          (i) => i.code === 'twist_insufficient_foreshadow',
        ),
      ).toBe(true);
      expect(res?.atomicEdits?.validation.twistDiagnostics?.[0]?.foreshadowDeficit).toBe(1);
      expect(res?.atomicEdits?.validation.twistDiagnostics?.[0]?.disguiserCheck?.status).toBe(
        'valid',
      );
    });

    it('附足 ≥2 处严格前置伏笔 + 在场 ⑥伪装人物 disguiserAssetId → 放行并自动合入 assetRefs', async () => {
      const directorOutput = JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '震惊' },
        atomicEditProposals: [
          {
            op: {
              op: 'insert_twist',
              afterSceneId: 'sc-3',
              twistScene: {
                id: 'sc-twist-fair',
                label: '周掌柜当堂掉马',
                storyTime: 35,
                outcomeType: '反转',
              },
              rewireEdgesTo: ['sc-4'],
              twistMechanism: '伪装跳反',
              disguiserAssetId: 'char-spy',
              priorForeshadowRefs: ['p-1', 'p-2'],
            },
            rationale: '两处前置伏笔齐备后在堂审枢纽引爆伪装掉马',
          },
        ],
        storyDecisions: [],
      });

      const { ctx } = makeMockToolContext(directorOutput);
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        promise_registry: basePromises,
        asset_cards: baseCards,
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
      };

      const res = await dispatchDirectorAndAuthorInfoRelease(
        'ep-3',
        { goal: '公平反转' },
        initialArtifacts,
        ctx,
        false,
        [{ id: 'ep-3', index: 2, title: '堂审' } as unknown as EpisodeOutline],
      );

      expect(res?.atomicEdits?.validation.valid).toBe(true);
      expect(res?.atomicEdits?.validation.blockingIssues).toHaveLength(0);
      const addSceneAction = res?.atomicEdits?.sceneGraphActions.find(
        (a): a is Extract<typeof a, { op: 'add_scene' }> => a.op === 'add_scene',
      );
      expect(addSceneAction?.scene.assetRefs).toContain('char-spy');
    });

    it('前置伏笔不足但显式声明 remediationStrategy: "retroactive_mortise" → 合法放行', async () => {
      const directorOutput = JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '震惊' },
        atomicEditProposals: [
          {
            op: {
              op: 'insert_twist',
              afterSceneId: 'sc-3',
              twistScene: {
                id: 'sc-twist-remedy',
                label: '逆向接榫反转',
                storyTime: 35,
                outcomeType: '反转',
              },
              rewireEdgesTo: ['sc-4'],
              twistMechanism: '认知误导逆转',
              priorForeshadowRefs: ['p-1'],
              remediationStrategy: 'retroactive_mortise',
            },
            rationale: '已声明逆向接榫补救策略，回扣第一章伏笔细节',
          },
        ],
        storyDecisions: [],
      });

      const { ctx } = makeMockToolContext(directorOutput);
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        promise_registry: basePromises,
        asset_cards: baseCards,
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
      };

      const res = await dispatchDirectorAndAuthorInfoRelease(
        'ep-3',
        { goal: '补救反转' },
        initialArtifacts,
        ctx,
        false,
        [{ id: 'ep-3', index: 2, title: '堂审' } as unknown as EpisodeOutline],
      );

      expect(res?.atomicEdits?.validation.valid).toBe(true);
      expect(res?.atomicEdits?.validation.blockingIssues).toHaveLength(0);
    });

    it('前置伏笔不足但命中 freeform_override / intentional_variance_reason → 降级警告放行，绝不卡死作者', async () => {
      const directorOutput = JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '荒诞' },
        atomicEditProposals: [
          {
            op: {
              op: 'insert_twist',
              afterSceneId: 'sc-3',
              twistScene: {
                id: 'sc-twist-free',
                label: '荒诞黑色幽默急转',
                storyTime: 35,
                outcomeType: '反转',
              },
              rewireEdgesTo: ['sc-4'],
              twistMechanism: '认知误导逆转',
              priorForeshadowRefs: [],
            },
            rationale: '作者明确声明黑色幽默荒诞急转',
          },
        ],
        storyDecisions: [],
      });

      const { ctx } = makeMockToolContext(directorOutput);
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        promise_registry: basePromises,
        asset_cards: baseCards,
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
      };

      const res = await dispatchDirectorAndAuthorInfoRelease(
        'ep-3',
        { goal: '黑色幽默转折' },
        initialArtifacts,
        ctx,
        false,
        [
          {
            id: 'ep-3',
            index: 2,
            title: '荒诞堂审',
            freeform_override: true,
            intentional_variance_reason: '黑色幽默刻意荒诞急转',
          } as unknown as EpisodeOutline,
        ],
      );

      expect(res?.atomicEdits?.validation.valid).toBe(true);
      expect(res?.atomicEdits?.validation.blockingIssues).toHaveLength(0);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. completeness-verify-node.ts 四大纯代码信号 + 豁免 + 反剧透视野
  // ══════════════════════════════════════════════════════════════════════════

  describe('4. completeness-verify-node.ts 四大纯代码信号接线与自由破格尊重', () => {
    function buildV3CompletenessArtifacts(overrides?: {
      structureStrictness?: 'commercial_tight' | 'balanced_organic' | 'literary_freeform';
      freeformOverride?: boolean;
      intentionalVarianceReason?: string;
    }): Record<string, unknown> {
      const strictness = overrides?.structureStrictness ?? 'balanced_organic';
      const epFreeform = overrides?.freeformOverride ?? false;
      const varianceReason = overrides?.intentionalVarianceReason;

      const episodeOutlines = [
        {
          id: 'ep-1',
          index: 0,
          title: '第一章',
          unit_ref: 'u-1',
          unit_phase: 'setup',
          selling_point_beat: true,
        },
        {
          id: 'ep-2',
          index: 1,
          title: '第二章',
          unit_ref: 'u-1',
          unit_phase: 'escalate',
          selling_point_beat: false,
        },
        {
          id: 'ep-3',
          index: 2,
          title: '第三章',
          unit_ref: 'u-1',
          unit_phase: 'climax',
          selling_point_beat: false,
        },
        {
          id: 'ep-4',
          index: 3,
          title: '第四章',
          unit_ref: 'u-2',
          unit_phase: 'setup',
          selling_point_beat: false,
        },
        {
          id: 'ep-5',
          index: 4,
          title: '第五章',
          unit_ref: 'u-2',
          unit_phase: 'escalate',
          selling_point_beat: false,
        },
        {
          id: 'ep-6',
          index: 5,
          title: '第六章',
          unit_ref: 'u-2',
          unit_phase: 'climax',
          selling_point_beat: false,
        },
        {
          id: 'ep-7',
          index: 6,
          title: '第七章',
          unit_ref: 'u-3',
          unit_phase: 'setup',
          selling_point_beat: false,
        },
        {
          id: 'ep-8',
          index: 7,
          title: '第八章',
          unit_ref: 'u-3',
          unit_phase: 'escalate',
          selling_point_beat: false,
        },
        {
          id: 'ep-9',
          index: 8,
          title: '第九章',
          unit_ref: 'u-3',
          unit_phase: 'escalate',
          selling_point_beat: false,
        },
        {
          id: 'ep-10',
          index: 9,
          title: '第十章',
          unit_ref: 'u-3',
          unit_phase: 'harvest',
          selling_point_beat: false,
          ...(epFreeform ? { freeform_override: true } : {}),
          ...(varianceReason ? { intentional_variance_reason: varianceReason } : {}),
        },
        {
          id: 'ep-future',
          index: 10,
          title: '未来剧透章',
          unit_ref: 'u-future',
          unit_phase: 'setup',
        },
      ];

      const storyUnits = [
        { id: 'u-1', title: '单元一', estimated_episodes: 3, plot_mode: '打脸逆袭' },
        { id: 'u-2', title: '单元二', estimated_episodes: 3, plot_mode: '打脸逆袭' },
        {
          id: 'u-3',
          title: '单元三',
          estimated_episodes: 4,
          plot_mode: '打脸逆袭',
          ...(epFreeform ? { freeform_override: true } : {}),
          ...(varianceReason ? { intentional_variance_reason: varianceReason } : {}),
        },
      ];

      const sceneGraph: SceneGraph = {
        nodes: [
          {
            id: 's-1',
            label: '开局主线',
            episodeId: 'ep-1',
            storyTime: 1,
            role: 'normal',
            lineTags: ['line-cont'],
          },
          {
            id: 's-7',
            label: '前提线迟到交付',
            episodeId: 'ep-7',
            storyTime: 7,
            role: 'normal',
            lineTags: ['line-prereq'],
          },
          {
            id: 's-future',
            label: '未来隐藏结局场景',
            episodeId: 'ep-future',
            storyTime: 99,
            role: 'core-anchor',
            lineTags: ['line-cont'],
          },
        ],
        edges: [],
        lines: [
          {
            id: 'line-cont',
            name: '复仇持续线',
            topology_role: 'converging',
            convergence_target: 's-1',
            line_family: 'continuous',
            cadence_chapters: 3,
          },
          {
            id: 'line-prereq',
            name: '秘宝前提线',
            topology_role: 'converging',
            line_family: 'prerequisite',
            supplies_prerequisite_for: ['u-2'],
          },
        ],
        art_overrides: [],
        version: 1,
        updatedBy: 'agent',
      };

      return {
        'draft.initial': { text: '第十章正文：众人散去，庭院寂静。' },
        chapter_brief_input: { episodeId: 'ep-10' },
        episode_outlines: episodeOutlines,
        outline_v2: {
          phases: [{ id: 'ph-1', title: '卷一', story_units: storyUnits }],
        },
        scene_graph: sceneGraph,
        creative_brief: {
          core_selling_point: '废柴矿奴以星盘反向做局收割反派',
          reader_desire_substitute: '以弱胜强的掌控感',
          primary_plot_modes: ['悬疑破局'],
          selling_point_keywords: ['星盘', '做局'],
          structure_strictness: strictness,
          plot_ruler_profile: {
            ...GENRE_PLOT_RULER_PRESETS.urban,
            sellingPointMaxStarvationChapters: 3,
          },
        },
      };
    }

    it('balanced_organic 下同时接线 sellingPointStarvation + antiFormulaicMonotony + fiveFamilyPlotLines + PlotRulerContext，且严格屏蔽未来章 ep-future', async () => {
      const generate = makeOkGenerate({ findings: [], summary: '已核查' });
      const node = createCompletenessVerifyNode({ generate });

      await node.run({
        run: makeRun(buildV3CompletenessArtifacts()),
        requirement: '',
      });

      const userPrompt = generate.mock.calls[0]?.[0]?.[0]?.content ?? '';
      // 1. 反剧透：未来章与未来场景绝对不泄露
      expect(userPrompt).not.toContain('ep-future');
      expect(userPrompt).not.toContain('未来隐藏结局场景');

      // 2. 纯代码信号均已进入 L2 candidates 载荷
      expect(userPrompt).toContain('antiDeflation:');
      expect(userPrompt).toContain('sellingPointStarvation:');
      expect(userPrompt).toContain('selling_point_starvation');
      expect(userPrompt).toContain('antiFormulaicMonotony:');
      expect(userPrompt).toContain('repeated_plot_mode');
      expect(userPrompt).toContain('fiveFamilyPlotLines:');
      expect(userPrompt).toContain('prerequisite_delivered_too_late');
      expect(userPrompt).toContain('line_cadence_silent');

      // 3. PlotRulerProfile 分布区间透传
      expect(userPrompt).toContain('plotRulerContext:');
      expect(userPrompt).toContain('compressionToReboundRatioBand:');
      expect(userPrompt).toContain('variance_note:');
    });

    it('高潮/收官无续命种子且无跨单元持续线时接线 antiDeflation (post_climax_void_risk)，命中 freeform_override 自动豁免', async () => {
      const generate1 = makeOkGenerate({ findings: [], summary: '检出贤者时间空档风险' });
      const node1 = createCompletenessVerifyNode({ generate: generate1 });
      await node1.run({
        run: makeRun({
          'draft.initial': { text: '第三章高潮收官，风波平息。' },
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-1', index: 0, title: '起', unit_ref: 'u-1', unit_phase: 'setup' },
            { id: 'ep-2', index: 1, title: '承', unit_ref: 'u-1', unit_phase: 'escalate' },
            { id: 'ep-3', index: 2, title: '合', unit_ref: 'u-1', unit_phase: 'harvest' },
          ],
          outline_v2: {
            phases: [
              {
                id: 'ph-1',
                title: '卷一',
                story_units: [{ id: 'u-1', title: '单单元', estimated_episodes: 3 }],
              },
            ],
          },
          creative_brief: { structure_strictness: 'balanced_organic' },
        }),
        requirement: '',
      });
      const prompt1 = generate1.mock.calls[0]?.[0]?.[0]?.content ?? '';
      expect(prompt1).toContain('post_climax_void_risk');

      const generate2 = makeOkGenerate({ findings: [], summary: '尊重作者留白' });
      const node2 = createCompletenessVerifyNode({ generate: generate2 });
      await node2.run({
        run: makeRun({
          'draft.initial': { text: '第三章惨胜后静默留白。' },
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-1', index: 0, title: '起', unit_ref: 'u-1', unit_phase: 'setup' },
            { id: 'ep-2', index: 1, title: '承', unit_ref: 'u-1', unit_phase: 'escalate' },
            {
              id: 'ep-3',
              index: 2,
              title: '合',
              unit_ref: 'u-1',
              unit_phase: 'harvest',
              freeform_override: true,
              intentional_variance_reason: '无功而返留白结局，不硬挂续命强钩',
            },
          ],
          outline_v2: {
            phases: [
              {
                id: 'ph-1',
                title: '卷一',
                story_units: [{ id: 'u-1', title: '单单元', estimated_episodes: 3 }],
              },
            ],
          },
          creative_brief: { structure_strictness: 'balanced_organic' },
        }),
        requirement: '',
      });
      const prompt2 = generate2.mock.calls[0]?.[0]?.[0]?.content ?? '';
      expect(prompt2).toContain('antiDeflation: []');
      expect(prompt2).toContain('无功而返留白结局，不硬挂续命强钩');
    });

    it('literary_freeform 与作者 intentional_variance_reason 全面豁免商业信号并向 L2 注入最高自由度护栏', async () => {
      const generate = makeOkGenerate({ findings: [], summary: '尊重文学留白' });
      const node = createCompletenessVerifyNode({ generate });

      await node.run({
        run: makeRun(
          buildV3CompletenessArtifacts({
            structureStrictness: 'literary_freeform',
            freeformOverride: true,
            intentionalVarianceReason: '三连静水深流慢炖，刻意不挂商业强钩',
          }),
        ),
        requirement: '',
      });

      const userPrompt = generate.mock.calls[0]?.[0]?.[0]?.content ?? '';
      expect(userPrompt).toContain('antiDeflation: []');
      expect(userPrompt).toContain('sellingPointStarvation: null');
      expect(userPrompt).toContain('antiFormulaicMonotony: []');
      expect(userPrompt).not.toContain('line_cadence_silent');
      expect(userPrompt).toContain('structureStrictness: literary_freeform');
      expect(userPrompt).toContain('三连静水深流慢炖，刻意不挂商业强钩');
      expect(userPrompt).toContain('严禁按商业节奏标尺/卖点断粮/高潮强钩子报商业化缺漏');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. brief-compiler-node.ts V3 分布标尺 / 筹码卡 / 防泄气 / 自由破格紧凑透传
  // ══════════════════════════════════════════════════════════════════════════

  describe('5. brief-compiler-node.ts V3 紧凑透传与 schema 严格守形', () => {
    it('将 PlotRulerProfile 分布区间、climax_stakes_card、anti_deflation_renewal、intentional_variance_reason 与 director_climax_twist_plan 完整透传并过 chapterBriefSchema', async () => {
      const node = createBriefCompilerNode();
      const res = await node.run({
        run: makeRun({
          chapter_brief_input: {
            episodeId: 'ep-3',
            brief: { goal: '堂审惨胜收束' },
          },
          scene_graph: makeBaseSceneGraph(),
          episode_outlines: [
            {
              id: 'ep-3',
              index: 2,
              title: '孤堂余烬',
              unit_ref: 'u-1',
              unit_phase: 'climax',
              climax_stakes_card: {
                build_mode: '惨胜收束',
                protagonist_at_stake: '家族声誉与仅存证人',
                target_reward: '保下盐引执照',
                compression_episodes: ['ep-1', 'ep-2'],
                payoff_settlement: {
                  direct_gain: '拿回执照却失了旧宅',
                },
              },
              freeform_override: true,
              intentional_variance_reason: '惨胜留白收尾，禁止拉回标准打脸爽文钩子',
            },
          ],
          outline_phases: [
            {
              id: 'ph-1',
              title: '第一卷',
              story_units: [
                {
                  id: 'u-1',
                  title: '商路危局',
                  anti_deflation_renewal: {
                    continuous_line_ref: 'line-main',
                    next_desire_seed: '追查失踪账册背后的盐司暗手',
                    renewal_type: 'mystery_deepen',
                  },
                },
              ],
            },
          ],
          creative_brief: {
            structure_strictness: 'balanced_organic',
            plot_ruler_profile: GENRE_PLOT_RULER_PRESETS.history,
          },
          director_climax_twist_plan: {
            buildMode: '惨胜收束',
            twistMechanism: '以残页旧账证伪',
            payoffSettlement: {
              directGain: '拿回执照却失了旧宅',
            },
            endingStyle: '惨胜',
            tacticalFoilGlimpse: '书吏合拢案卷时指节发白，未吐一字',
            freeformOverride: true,
            intentionalVarianceReason: '惨胜留白收尾，禁止拉回标准打脸爽文钩子',
          },
        }),
        requirement: '',
      });

      const brief = res.artifact as Record<string, unknown>;
      expect(brief.error).toBeUndefined();

      // chapterBrief.climaxAndTwistPlan 严格符合 briefClimaxAndTwistPlanSchema（仅标准键，不留脏键）
      const climaxPlan = brief.climaxAndTwistPlan as Record<string, unknown>;
      expect(climaxPlan).toEqual({
        buildMode: '惨胜收束',
        twistMechanism: '以残页旧账证伪',
        payoffSettlement: { directGain: '拿回执照却失了旧宅' },
      });

      // preloadedSections.curves 含 PlotRulerProfile 分布区间（min/p25/p75/max + variance_note）
      const sections = brief.preloadedSections as { curves?: string; episodeAnchors?: string };
      expect(sections.curves).toContain('节奏分布标尺');
      expect(sections.curves).toContain('压弹比[min=');
      expect(sections.curves).toContain('p25=');
      expect(sections.curves).toContain('p75=');
      expect(sections.curves).toContain('max=');
      expect(sections.curves).toContain('变奏=');

      // preloadedSections.episodeAnchors 含 climax_stakes_card、anti_deflation_renewal、自由破格护栏与导演标记
      expect(sections.episodeAnchors).toContain('家族声誉与仅存证人');
      expect(sections.episodeAnchors).toContain('防贤者时间续命');
      expect(sections.episodeAnchors).toContain('追查失踪账册背后的盐司暗手');
      expect(sections.episodeAnchors).toContain('收尾味型=惨胜');
      expect(sections.episodeAnchors).toContain('自由破格反向护栏');
      expect(sections.episodeAnchors).toContain('惨胜留白收尾，禁止拉回标准打脸爽文钩子');

      // doNotWrite 同步携带自由破格反向护栏
      expect(String(brief.doNotWrite)).toContain('严禁拉回标准爽文钩子');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 6. builtin.ts V3 透传 & Draft-7 JSON Schema 100% 校验
  // ══════════════════════════════════════════════════════════════════════════

  describe('6. builtin.ts V3 可选字段透传与 Draft-7 JSON Schema 校验', () => {
    it('creative_brief_update / outline_update / episode_outlines_update / scene_graph_update 完整透传 V3 字段且支持 Draft-7 转换', () => {
      const cbTool = registry.get('creative_brief_update')!;
      const cbParsed = cbTool.parameters.parse({
        updates: {
          core_selling_point: '双线权谋逆袭',
          selling_point_keywords: ['盐引', '翻案'],
          structure_strictness: 'balanced_organic',
          plot_ruler_profile: {
            ...GENRE_PLOT_RULER_PRESETS.history,
            customAuthorTag: 'keep-me',
          },
        },
      }) as { updates: Record<string, unknown> };
      expect(cbParsed.updates.selling_point_keywords).toEqual(['盐引', '翻案']);
      expect((cbParsed.updates.plot_ruler_profile as Record<string, unknown>).customAuthorTag).toBe(
        'keep-me',
      );

      const epTool = registry.get('episode_outlines_update')!;
      const epParsed = epTool.parameters.parse({
        actions: [
          {
            op: 'update_episode',
            episodeId: 'ep-3',
            patch: {
              selling_point_beat: true,
              freeform_override: true,
              intentional_variance_reason: '黑色幽默反差收尾',
              climax_stakes_card: {
                build_mode: '黑色幽默',
                payoff_settlement: { psychological_release: '反派搬石砸脚' },
              },
            },
          },
        ],
      }) as { actions: Array<{ patch: Record<string, unknown> }> };
      expect(epParsed.actions[0]?.patch.freeform_override).toBe(true);
      expect(epParsed.actions[0]?.patch.selling_point_beat).toBe(true);
      expect(epParsed.actions[0]?.patch.climax_stakes_card).toEqual({
        build_mode: '黑色幽默',
        payoff_settlement: { psychological_release: '反派搬石砸脚' },
      });

      const outlineTool = registry.get('outline_update')!;
      const outlineParsed = outlineTool.parameters.parse({
        actions: [
          {
            op: 'add_story_unit',
            phaseId: 'ph-1',
            unit: {
              id: 'u-v3',
              title: 'V3 单元',
              supplies_prerequisite_for: ['u-next'],
              anti_block_lock: { unlocks_resource_or_info: '密信', required_by_unit_id: 'u-next' },
              anti_deflation_renewal: { next_desire_seed: '新目标', renewal_type: 'escalate_goal' },
              freeform_override: true,
              intentional_variance_reason: '慢炖留白',
            },
          },
        ],
      }) as { actions: Array<{ unit: Record<string, unknown> }> };
      expect(outlineParsed.actions[0]?.unit.supplies_prerequisite_for).toEqual(['u-next']);
      expect(outlineParsed.actions[0]?.unit.anti_deflation_renewal).toEqual({
        next_desire_seed: '新目标',
        renewal_type: 'escalate_goal',
      });

      const sgTool = registry.get('scene_graph_update')!;
      const sgParsed = sgTool.parameters.parse({
        actions: [
          {
            op: 'add_line',
            line: {
              id: 'line-v3',
              name: '密药前提线',
              line_family: 'prerequisite',
              line_function: '资源前置筹备线',
              weaving_mode: 'interleaved',
              cadence_chapters: 5,
              supplies_prerequisite_for: ['u-next'],
            },
          },
        ],
      }) as { actions: Array<{ line: Record<string, unknown> }> };
      expect(sgParsed.actions[0]?.line.line_family).toBe('prerequisite');
      expect(sgParsed.actions[0]?.line.supplies_prerequisite_for).toEqual(['u-next']);

      // Draft-7 JSON Schema 转换全通过（含 insertTwistOpSchema V3 原子操作）
      for (const toolId of [
        'creative_brief_update',
        'outline_update',
        'episode_outlines_update',
        'scene_graph_update',
      ]) {
        const schema = toolInputJsonSchema(registry.get(toolId)!.parameters);
        expect(schema.type).toBe('object');
      }
      const twistJsonSchema = toolInputJsonSchema(insertTwistOpSchema);
      expect(twistJsonSchema.type).toBe('object');
      const twistProps = (twistJsonSchema.properties ?? {}) as Record<string, unknown>;
      expect(twistProps.twistMechanism).toBeDefined();
      expect(twistProps.disguiserAssetId).toBeDefined();
      expect(twistProps.priorForeshadowRefs).toBeDefined();
      expect(twistProps.remediationStrategy).toBeDefined();
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 7. emotion-verify-node.ts V3 标尺、三档松紧度、自由破格豁免与防贤者时间闭环
  // ══════════════════════════════════════════════════════════════════════════

  describe('7. emotion-verify-node.ts 链内 V3 标尺 / 松紧度 / 自由破格 / 防贤者时间闭环', () => {
    /** 浅蓄压（depth=0.25）→ 高爽点（rebound=0.85），压爽比 ≈ 0.294（低于默认 0.35，高于 0.20）。 */
    function makeShallowDipHighPayoffCurve(): EmotionCurve {
      return {
        unit: 'scene',
        points: [
          {
            refId: 'sc-1',
            sceneMood: '微压试探',
            sceneVad: { v: -0.25, a: 0.4, d: -0.25 },
            characters: [
              { characterId: 'char-mc', emotion: '警惕', vad: { v: -0.25, a: 0.4, d: -0.25 } },
            ],
          },
          {
            refId: 'sc-2',
            sceneMood: '高爽反击',
            sceneVad: { v: 0.85, a: 0.9, d: 0.85 },
            characters: [
              { characterId: 'char-mc', emotion: '畅快', vad: { v: 0.85, a: 0.9, d: 0.85 } },
            ],
          },
        ],
        emotional_promises: [],
        catharsis_points: [],
      };
    }

    it('基线无豁免触发 unearned_payoff_shallow_dip；creative_brief.structure_strictness="literary_freeform" 时静默豁免并标记 freeformOverrideApplied', async () => {
      const node = createEmotionVerifyNode();

      const baselineRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
        }),
        requirement: '',
      });
      const baseline = baselineRes.artifact as EmotionVerifyResult;
      expect(baseline.flags).toContain('unearned_payoff_shallow_dip');
      expect(baseline.readerTopology.unearnedPayoffDetected).toBe(true);
      expect(baseline.freeformOverrideApplied).toBeUndefined();

      const literaryRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          creative_brief: { structure_strictness: 'literary_freeform' },
        }),
        requirement: '',
      });
      const literary = literaryRes.artifact as EmotionVerifyResult;
      expect(literary.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(literary.suppressedFlags).toContain('unearned_payoff_shallow_dip');
      expect(literary.readerTopology.unearnedPayoffDetected).toBe(false);
      expect(literary.freeformOverrideApplied).toBe(true);
      expect(literary.freeformExemptSource).toBe('literary_freeform');
      expect(literary.structureStrictness).toBe('literary_freeform');
    });

    it('当前章、所属 StoryUnit（含根级 story_units 与 story_unit_id 别名）、所属卷 outline_phases 的 freeform_override / intentional_variance_reason 均正确生效', async () => {
      const node = createEmotionVerifyNode();

      // 1) 当前章 episode_outlines 设 freeform_override + intentional_variance_reason
      const epRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-1', index: 0, title: '第一章' },
            {
              id: 'ep-3',
              index: 2,
              title: '雪夜清谈',
              freeform_override: true,
              intentional_variance_reason: '刻意轻盈转折留白',
            },
          ],
        }),
        requirement: '',
      });
      const epArt = epRes.artifact as EmotionVerifyResult;
      expect(epArt.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(epArt.freeformOverrideApplied).toBe(true);
      expect(epArt.freeformExemptSource).toBe('freeform_override');
      expect(epArt.intentionalVarianceReason).toBe('刻意轻盈转折留白');
      expect(epArt.intentionalVarianceLabel).toContain('刻意轻盈转折留白');

      // 2) 所属根级 StoryUnit（通过 collectAllStoryUnits + story_unit_id 兼容别名命中）设 freeform_override
      const unitRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-3', index: 2, title: '单元中段', story_unit_id: 'u-root-free' },
          ],
          story_units: [
            {
              id: 'u-root-free',
              title: '慢炖日常单元',
              freeform_override: true,
              intentional_variance_reason: '单元级自由破格',
            },
          ],
        }),
        requirement: '',
      });
      const unitArt = unitRes.artifact as EmotionVerifyResult;
      expect(unitArt.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(unitArt.freeformOverrideApplied).toBe(true);
      expect(unitArt.intentionalVarianceReason).toBe('单元级自由破格');

      // 3) 所属卷 outline_phases 设 freeform_override（episode 未写 phase_ref，通过嵌套 unit 自动回溯 phase.id）
      const phaseRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [{ id: 'ep-3', index: 2, title: '卷内章', unit_ref: 'u-in-phase' }],
          outline_phases: [
            {
              id: 'ph-free',
              title: '散文化过渡卷',
              freeform_override: true,
              intentional_variance_reason: '整卷刻意去套路留白',
              story_units: [{ id: 'u-in-phase', title: '单元甲' }],
            },
          ],
        }),
        requirement: '',
      });
      const phaseArt = phaseRes.artifact as EmotionVerifyResult;
      expect(phaseArt.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(phaseArt.freeformOverrideApplied).toBe(true);
      expect(phaseArt.intentionalVarianceReason).toBe('整卷刻意去套路留白');

      // 4) 多路径真实运行态（native_chapter_source_basis.project + draft.initial.chapterId + chapters 反查）
      const basisRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          'draft.initial': { chapterId: 'ch-3', text: '第三章正文' },
          native_chapter_source_basis: {
            project: {
              novel: { chapters: [{ id: 'ch-3', episodeId: 'ep-3', sort_order: 2 }] },
              episode_outlines: [{ id: 'ep-3', index: 2, title: '第三章', phase_ref: 'ph-basis' }],
              outline_v2: {
                phases: [{ id: 'ph-basis', title: '第一卷', freeform_override: true }],
              },
            },
          },
        }),
        requirement: '',
      });
      const basisArt = basisRes.artifact as EmotionVerifyResult;
      expect(basisArt.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(basisArt.freeformOverrideApplied).toBe(true);
    });

    it('自定义 creative_brief.plot_ruler_profile 真实影响蓄压-回弹比门槛，并与 structure_strictness 协同生效', async () => {
      const node = createEmotionVerifyNode();
      const customRuler = {
        label: '自定义快节奏轻蓄压标尺',
        compressionToReboundRatioBand: {
          min: 0.2,
          p25: 0.4,
          p75: 1.2,
          max: 1.8,
          variance_note: '允许短蓄轻反弹，商业紧绷档收窄至 [0.4, 1.2]',
        },
      };

      // balanced_organic 用宽容区间 [0.2, 1.8] → 压爽比 0.294 落入区间，判定 balanced 不告警
      const balancedRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          creative_brief: {
            structure_strictness: 'balanced_organic',
            plot_ruler_profile: customRuler,
          },
        }),
        requirement: '',
      });
      const balanced = balancedRes.artifact as EmotionVerifyResult;
      expect(balanced.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(balanced.readerTopology.unearnedPayoffDetected).toBe(false);
      expect(balanced.readerTopology.compressionReboundDetected).toBe(true);
      expect(balanced.appliedRatioBand).toEqual(
        expect.objectContaining({
          min: 0.2,
          p25: 0.4,
          p75: 1.2,
          max: 1.8,
          effectiveMin: 0.2,
          effectiveMax: 1.8,
        }),
      );

      // commercial_tight 自动收窄至内区间 [p25=0.4, p75=1.2] → 0.294 < 0.4 触发 unearned_payoff_shallow_dip
      const tightRes = await node.run({
        run: makeRun({
          emotion_curve: makeShallowDipHighPayoffCurve(),
          chapter_brief_input: { episodeId: 'ep-3' },
          creative_brief: {
            structure_strictness: 'commercial_tight',
            plot_ruler_profile: customRuler,
          },
        }),
        requirement: '',
      });
      const tight = tightRes.artifact as EmotionVerifyResult;
      expect(tight.flags).toContain('unearned_payoff_shallow_dip');
      expect(tight.readerTopology.unearnedPayoffDetected).toBe(true);
      expect(tight.appliedRatioBand?.effectiveMin).toBe(0.4);
      expect(tight.appliedRatioBand?.effectiveMax).toBe(1.2);
    });

    it('derivePayoffEvents 透传 importance/promiseId 且 emotion-verify-node 接线 desireRenewalContext（防贤者时间仅锁本章兑现、支持续命与自由破格豁免）', async () => {
      const node = createEmotionVerifyNode();
      const balancedCurve: EmotionCurve = {
        unit: 'scene',
        points: [
          {
            refId: 'sc-1',
            sceneMood: '高压受挫',
            sceneVad: { v: -0.6, a: 0.6, d: -0.5 },
            characters: [
              { characterId: 'char-mc', emotion: '压抑', vad: { v: -0.6, a: 0.6, d: -0.5 } },
            ],
          },
          {
            refId: 'sc-2',
            sceneMood: '大仇得报',
            sceneVad: { v: 0.8, a: 0.9, d: 0.75 },
            characters: [
              { characterId: 'char-mc', emotion: '畅快', vad: { v: 0.8, a: 0.9, d: 0.75 } },
            ],
          },
        ],
        emotional_promises: [],
        catharsis_points: [],
      };

      const highPromiseRegistry: PromiseRegistry = {
        promises: [
          {
            id: 'p-grand-arc',
            title: '十年灭门大仇',
            summary: '终局清算',
            status: 'open',
            importance: 0.9,
            tags: [],
            autoFulfill: true,
            related_asset_ids: [],
            related_promise_ids: [],
            source_type: 'emergent',
          },
        ],
        beats: [
          {
            id: 'b-payoff',
            promiseId: 'p-grand-arc',
            kind: 'payoff',
            sceneRef: 'sc-3',
            episodeId: 'ep-3',
            state: 'confirmed',
          },
        ],
        version: 1,
      };

      // 1) derivePayoffEvents 保留 importance 与 promiseId
      expect(
        derivePayoffEvents(highPromiseRegistry, 'ep-3', [
          { id: 'ep-3', index: 2 } as EpisodeOutline,
        ]),
      ).toEqual([{ fulfilled: true, importance: 0.9, promiseId: 'p-grand-arc' }]);

      // 2) 本章（ep-3）兑现高权重期待且无任何续命锚 → 发射 premature_desire_deflation
      const deflateRes = await node.run({
        run: makeRun({
          emotion_curve: balancedCurve,
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-3', index: 2, title: '大仇得报', unit_ref: 'u-1', unit_phase: 'harvest' },
          ],
          outline_v2: {
            phases: [
              { id: 'ph-1', title: '卷一', story_units: [{ id: 'u-1', title: '复仇单元' }] },
            ],
          },
          promise_registry: highPromiseRegistry,
        }),
        requirement: '',
      });
      const deflateArt = deflateRes.artifact as EmotionVerifyResult;
      expect(deflateArt.flags).toContain('premature_desire_deflation');
      expect(deflateArt.prematureDesireDeflation).toEqual(
        expect.objectContaining({
          triggered: true,
          fulfilledHighImportanceIds: ['p-grand-arc'],
        }),
      );

      // 3) 所属单元已填 anti_deflation_renewal.next_desire_seed → 不触发 premature_desire_deflation
      const renewedRes = await node.run({
        run: makeRun({
          emotion_curve: balancedCurve,
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            { id: 'ep-3', index: 2, title: '大仇得报', unit_ref: 'u-1', unit_phase: 'harvest' },
          ],
          outline_v2: {
            phases: [
              {
                id: 'ph-1',
                title: '卷一',
                story_units: [
                  {
                    id: 'u-1',
                    title: '复仇单元',
                    anti_deflation_renewal: {
                      next_desire_seed: '血书指向幕后真正主使仍在皇城',
                      renewal_type: 'mystery_deepen',
                    },
                  },
                ],
              },
            ],
          },
          promise_registry: highPromiseRegistry,
        }),
        requirement: '',
      });
      const renewedArt = renewedRes.artifact as EmotionVerifyResult;
      expect(renewedArt.flags).not.toContain('premature_desire_deflation');
      expect(renewedArt.prematureDesireDeflation?.triggered).toBe(false);

      // 4) 历史早章（ep-3）已兑现的高权重期待，在后续章节（ep-5）绝不跨章重复误报
      const laterRes = await node.run({
        run: makeRun({
          emotion_curve: balancedCurve,
          chapter_brief_input: { episodeId: 'ep-5' },
          episode_outlines: [
            { id: 'ep-3', index: 2, title: '大仇得报' },
            { id: 'ep-5', index: 4, title: '新程伊始' },
          ],
          promise_registry: highPromiseRegistry,
        }),
        requirement: '',
      });
      const laterArt = laterRes.artifact as EmotionVerifyResult;
      expect(laterArt.flags).not.toContain('premature_desire_deflation');
      expect(laterArt.prematureDesireDeflation).toBeUndefined();

      // 5) 命中 freeform_override 时防贤者时间报警同样进入 suppressedFlags
      const freeformDeflateRes = await node.run({
        run: makeRun({
          emotion_curve: balancedCurve,
          chapter_brief_input: { episodeId: 'ep-3' },
          episode_outlines: [
            {
              id: 'ep-3',
              index: 2,
              title: '大仇得报·留白',
              freeform_override: true,
              intentional_variance_reason: '大结局静默收束',
            },
          ],
          promise_registry: highPromiseRegistry,
        }),
        requirement: '',
      });
      const freeformDeflateArt = freeformDeflateRes.artifact as EmotionVerifyResult;
      expect(freeformDeflateArt.flags).not.toContain('premature_desire_deflation');
      expect(freeformDeflateArt.suppressedFlags).toContain('premature_desire_deflation');
      expect(freeformDeflateArt.prematureDesireDeflation?.suppressedByFreeform).toBe(true);
    });
  });
});
