import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  atlasSyncReviewResultSchema,
  type ArcBeat,
  type AtlasSyncReviewResult,
  type EmotionCurve,
  type EpisodeOutline,
  type PromiseRegistry,
  type SceneGraph,
} from '@closure/shared-contracts';
import type { RunSnapshot, RunSnapshotSummary } from '../src/contracts/run';
import type { ToolContext } from '../src/types';
import { registry } from '../src/tool/registry';
import {
  buildEpisodeAnchorsSection,
  buildStaticOverviewAnchorsSection,
  loadSafeAtlasPreloadSync,
} from '../src/nodes/world-sim-precheck';
import {
  collectCadenceRenewalReminders,
  createBriefCompilerNode,
} from '../src/nodes/brief-compiler-node';
import {
  buildReservoirCarryInFromPriorResults,
  createEmotionVerifyNode,
  EMOTION_VERIFY_RESULT_KEY,
} from '../src/nodes/emotion-verify-node';
import {
  createArcEmergenceNode,
  extractUnitArcCandidates,
  type ArcEmergenceArtifact,
} from '../src/nodes/arc-emergence-node';
import {
  buildExtractionSegment,
  setPostAcceptAtlasAutoReflowHandler,
  type AtlasPostWriteAutoReflowInput,
  type AtlasSyncConflictSummary,
  type StorySyncAtlasAutoReflowSummary,
} from '../src/nodes/chapter-chain';
import {
  buildPreWriteConsultationEnrichment,
  dispatchDirectorAndAuthorInfoRelease,
  parseArcAuditOutput,
  parseDirectorClimaxTwistPlan,
  runArcAuditPostSettle,
} from '../src/tool/write-chapter';
import {
  createChainConsultationBudget,
  runPreWriteImportanceConsultation,
  type ChainConsultationChildRunArgs,
  type ChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import type { LlmNodeDeps } from '../src/nodes/llm-node';
import {
  EPISODE_PLANNER_CRAFT_GUIDE,
  STORY_UNITS_PLANNER_GUIDE,
} from '../src/writing-rules/projectRulesLoader';
import { rmBestEffort } from './rmBestEffort';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test/project'): RunSnapshot {
  return {
    runId: 'run_wave8_p0',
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

function makeBaseSceneGraph(): SceneGraph {
  return {
    nodes: [
      {
        id: 's1',
        episodeId: 'ep1',
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'core-anchor',
        outcomeType: '反转',
        pacingRole: 'climax',
      },
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 1,
    updatedBy: 'agent',
  };
}

describe('Wave 8 Stage 0.2 — Agent 节点、规则与提示词 P0 止血回归套件', () => {
  const tempDirs: string[] = [];

  function makeTempProject(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w8-s0-nodes-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    setPostAcceptAtlasAutoReflowHandler(undefined);
    registry.__clearForTest();
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // P0-04: 单源 StoryUnit 读写统一 + Atlas 空间绑定 ID 归一化
  // ══════════════════════════════════════════════════════════════════════════

  describe('P0-04: StoryUnit 单源统一与 Atlas 空间绑定比较', () => {
    it('projectRulesLoader 注入规范 StoryUnit 六步字段名并明禁废弃别名', () => {
      const combined = `${STORY_UNITS_PLANNER_GUIDE}\n${EPISODE_PLANNER_CRAFT_GUIDE}`;
      expect(combined).toContain('incident');
      expect(combined).toContain('desire');
      expect(combined).toContain('obstacle');
      expect(combined).toContain('solution');
      expect(combined).toContain('climax_twist');
      expect(combined).toContain('harvest_hook');
      expect(combined).toContain('unit_ref');
      expect(combined).toContain('unit_phase');
      expect(combined).toContain('严禁写废弃键 `story_unit_id`');
      expect(combined).toContain('opening_situation');
    });

    it('world-sim-precheck 通过 collectAllStoryUnits 兼容 phases[].story_units、根级 story_units 与旧别名', () => {
      const overview = buildStaticOverviewAnchorsSection({
        outlineV2: {
          main_goal: '破局出城',
          phases: [
            {
              id: 'p1',
              title: '第一卷',
              story_units: [
                {
                  id: 'u-phase',
                  title: '黑市夺图（phase 嵌套优先）',
                  six_steps: {
                    incident: '城门封锁',
                    desire: '拿到布防图',
                    obstacle: '守将设伏',
                    solution: '暗道换防',
                    climax_twist: '假图反杀守将',
                    harvest_hook: '发现幕后密信',
                  },
                },
              ],
            },
          ],
          story_units: [
            {
              id: 'u-phase',
              title: '旧根级副本应被 phase 覆盖',
            },
            {
              id: 'u-legacy',
              title: '旧六步兼容单元',
              six_step_arc: {
                opening_situation: '旧开局困局',
                goal_anchor: '旧目标',
                obstacle_escalation: '旧阻力升级',
                turning_point: '旧破局转折',
                climax_payoff: '旧高潮反转',
                hook_to_next_unit: '旧收官钩子',
              },
            },
          ],
        },
      });

      expect(overview).toContain('黑市夺图（phase 嵌套优先）');
      expect(overview).not.toContain('旧根级副本应被 phase 覆盖');
      expect(overview).toContain('旧六步兼容单元');
      expect(overview).toContain('目标=拿到布防图');
      expect(overview).toContain('兑现=假图反杀守将');
      expect(overview).toContain('兑现=旧高潮反转');

      const epAnchors = buildEpisodeAnchorsSection({
        episode: {
          id: 'ep1',
          index: 0,
          title: '第一集',
          story_unit_id: 'u-legacy',
          unit_phase: 'escalation',
        } as unknown as EpisodeOutline,
        storyUnits: [
          {
            id: 'u-legacy',
            title: '旧六步兼容单元',
            six_step_arc: {
              opening_situation: '旧开局困局',
              obstacle_escalation: '旧阻力升级',
              turning_point: '旧破局转折',
              climax_payoff: '旧高潮反转',
              hook_to_next_unit: '旧收官钩子',
            },
          },
        ],
      });

      expect(epAnchors).toContain('旧六步兼容单元');
      expect(epAnchors).toContain('所属单元=u-legacy');
      expect(epAnchors).toContain('单元节拍=escalate');
      expect(epAnchors).toContain('破局方法=旧破局转折');
    });

    it('world-sim-precheck loadSafeAtlasPreloadSync 使用 extractAtlasBindingTargetId 匹配 location:<id> / scene:<id> 绑定', () => {
      const dir = makeTempProject();
      mkdirSync(path.join(dir, 'maps'), { recursive: true });
      writeFileSync(
        path.join(dir, 'maps', 'atlas.json'),
        JSON.stringify({
          schemaVersion: 1,
          projectId: 'proj-atlas-bind',
          revision: 2,
          history: [],
          receipts: {},
          domains: {
            d1: {
              version: 1,
              domainId: 'd1',
              title: '北境',
              geometryKind: 'topology',
              dimension: 2,
              capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
              ruleRefs: [],
            },
          },
          frames: {},
          floors: {},
          objects: {
            objGate: {
              version: 1,
              objectId: 'objGate',
              kind: 'building',
              title: '断龙关',
              domainId: 'd1',
              sourceRefs: [],
              adoption: 'adopted',
            },
            objUnrelated: {
              version: 1,
              objectId: 'objUnrelated',
              kind: 'building',
              title: '远方客栈',
              domainId: 'd1',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          connections: {},
          maps: {},
          layers: {},
          features: {},
          bindings: {
            b1: {
              version: 1,
              bindingId: 'b1',
              objectId: 'objGate',
              targetKind: 'scene',
              relationKind: 'takes_place_in',
              target: { authority: 'closure:atlas-target', id: 'scene:s1' },
            },
            b2: {
              version: 1,
              bindingId: 'b2',
              objectId: 'objGate',
              targetKind: 'location',
              relationKind: 'represents',
              target: { authority: 'closure:atlas-target', id: 'location:loc-gate' },
            },
          },
          assets: {},
        }),
        'utf8',
      );

      const preload = loadSafeAtlasPreloadSync({
        projectPath: dir,
        chapterScenes: [
          {
            id: 's1',
            episodeId: 'ep1',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
          },
        ],
        assetCards: [{ id: 'loc-gate', type: 'location', name: '断龙关' } as never],
        cardIds: ['loc-gate'],
      });

      expect(preload.hasActiveAtlas).toBe(true);
      expect(preload.summaryText).toContain('断龙关');
      expect(preload.summaryText).toContain('objGate');
      // 只有真正命中 scene:s1 / location:loc-gate 绑定时才会精确筛掉未绑定的 objUnrelated
      expect(preload.summaryText).not.toContain('远方客栈');
    });

    it('brief-compiler-node 从 phases[].story_units 统一提取单元并注入 director_climax_twist_plan', async () => {
      const node = createBriefCompilerNode();
      const res = await node.run({
        run: makeRun({
          chapter_brief_input: {
            episodeId: 'ep1',
            brief: { goal: '夺下城门' },
          },
          scene_graph: makeBaseSceneGraph(),
          episode_outlines: [
            {
              id: 'ep1',
              index: 0,
              title: '破关之夜',
              unit_ref: 'u-1',
              unit_phase: 'climax',
            },
          ],
          outline_phases: [
            {
              id: 'phase-1',
              title: '第一卷',
              story_units: [
                {
                  id: 'u-1',
                  title: '破关单元',
                  six_steps: {
                    incident: '大军压境',
                    desire: '夺回城门',
                    obstacle: '铁闸封死',
                    solution: '内应毁锁',
                    climax_twist: '假降反杀',
                    harvest_hook: '王旗现身',
                  },
                },
              ],
            },
          ],
          director_climax_twist_plan: {
            buildMode: '蓄压反转',
            accumulatedChips: ['内应令牌', '暗道钥匙'],
            twistMechanism: '利用敌将骄兵心理假降夺闸',
            solutionForeshadowRef: 'p-token',
            payoffSettlement: {
              directGain: '夺回断龙关控制权',
              residualThread: '敌军真正主力已在北坡集结',
            },
          },
        }),
        requirement: '',
      });

      const brief = res.artifact as {
        climaxAndTwistPlan?: { buildMode?: string; twistMechanism?: string };
        preloadedSections?: { episodeAnchors?: string };
      };
      expect(brief.climaxAndTwistPlan?.buildMode).toBe('蓄压反转');
      expect(brief.climaxAndTwistPlan?.twistMechanism).toContain('假降夺闸');
      expect(brief.preloadedSections?.episodeAnchors).toContain('破关单元');
      expect(brief.preloadedSections?.episodeAnchors).toContain('单元节拍=climax');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // P0-05: director-agent.yaml 6 态/双轴/爽点段 + write-chapter.ts 读写接入
  // ══════════════════════════════════════════════════════════════════════════

  describe('P0-05: director-agent.yaml 修正与 climaxAndTwistPlan 闭环', () => {
    it('director-agent.yaml 含 6 态信息差（修正 method_foreseen）、双轴/蓄水池 flag 与 climaxAndTwistPlan', () => {
      const yamlText = readFileSync(
        path.join(REPO_ROOT, 'apps', 'desktop', 'agent', 'prompts', 'director-agent.yaml'),
        'utf8',
      );
      for (const mode of [
        'protagonist_advantage',
        'reveal_first',
        'sustain_unknown',
        'method_foreseen',
        'omniscient_coincidence',
        'subjective_mislead',
      ]) {
        expect(yamlText).toContain(mode);
      }
      expect(yamlText).toContain('严禁向读者与对手提前剧透');
      expect(yamlText).not.toContain('方法预期（读者知方法待结果）');

      for (const flag of [
        'unearned_payoff_shallow_dip',
        'under_released_payoff',
        'over_suppression_no_hope',
        'consecutive_climax_fatigue',
        'reader_stagnation_flat',
      ]) {
        expect(yamlText).toContain(flag);
      }

      expect(yamlText).not.toContain('# 【爽点段｜场景级爽点指令】');
      expect(yamlText).toContain('climaxAndTwistPlan');
      expect(yamlText).toContain('{{climaxDirectiveContext}}');
      expect(yamlText).toContain('solutionForeshadowRef');
      expect(yamlText).toContain('payoffSettlement');
    });

    it('parseDirectorClimaxTwistPlan 支持规范字段、兼容别名并拒绝空对象', () => {
      const canonical = parseDirectorClimaxTwistPlan(
        JSON.stringify({
          entries: [],
          climaxAndTwistPlan: {
            buildMode: '阶梯加码',
            accumulatedChips: ['寒玉剑', '长老密旨'],
            twistMechanism: '当众亮出密旨逆转审讯',
            solutionForeshadowRef: 'ep3-密旨伏笔',
            payoffSettlement: {
              directGain: '保住弟子名额',
              spiritualFeedback: '彻底粉碎叛徒指控',
              residualThread: '密旨印泥藏着第三派暗记',
            },
          },
        }),
      );
      expect(canonical).toEqual({
        buildMode: '阶梯加码',
        accumulatedChips: ['寒玉剑', '长老密旨'],
        twistMechanism: '当众亮出密旨逆转审讯',
        solutionForeshadowRef: 'ep3-密旨伏笔',
        payoffSettlement: {
          directGain: '保住弟子名额',
          spiritualFeedback: '彻底粉碎叛徒指控',
          residualThread: '密旨印泥藏着第三派暗记',
        },
      });

      const aliased = parseDirectorClimaxTwistPlan(
        '```json\n{"climax_and_twist_plan":{"climaxBuildMode":"克制收束","foreshadowBackrefs":["伏笔A","伏笔B"],"payoffSettlementPlan":{"directGain":"惨胜守城","reactionTiers":[]}}}\n```',
      );
      expect(aliased).toEqual({
        buildMode: '克制收束',
        solutionForeshadowRef: '伏笔A；伏笔B',
        payoffSettlement: { directGain: '惨胜守城' },
      });

      expect(
        parseDirectorClimaxTwistPlan(JSON.stringify({ entries: [], climaxAndTwistPlan: null })),
      ).toBeUndefined();
      expect(
        parseDirectorClimaxTwistPlan(JSON.stringify({ entries: [], climaxAndTwistPlan: {} })),
      ).toBeUndefined();
    });

    it('dispatchDirectorAndAuthorInfoRelease 传入 climaxDirectiveContext 并写入 initialArtifacts["director_climax_twist_plan"]', async () => {
      const runAgentWithExplicitSystem = vi.fn().mockResolvedValue({
        content: JSON.stringify({
          entries: [],
          emotionPoints: [],
          emotionTarget: { emotion: '紧张', emotionEnd: '振奋', steer: '蓄压后反杀' },
          atomicEditProposals: [],
          storyDecisions: [],
          climaxAndTwistPlan: {
            buildMode: '蓄压反转',
            twistMechanism: '揭开假账反制城主',
            payoffSettlement: { directGain: '掌控商路令牌' },
          },
        }),
      });

      const ctx: ToolContext = {
        sessionId: 'sess-1',
        projectPath: '/test/proj',
        abort: new AbortController().signal,
        skillExecutor: {
          runAgentWithExplicitSystem,
          runChapterChain: vi.fn(),
          runSubagent: vi.fn(),
          executeSkillByName: vi.fn(),
        },
      };
      const initialArtifacts: Record<string, unknown> = {
        scene_graph: makeBaseSceneGraph(),
        info_release_map: { entries: [], version: 0, updatedBy: 'agent' },
        emotion_curve: { unit: 'scene', points: [], emotional_promises: [], catharsis_points: [] },
        outline_v2: {
          phases: [
            {
              id: 'p1',
              title: '卷一',
              story_units: [
                {
                  id: 'u1',
                  title: '商路反杀',
                  six_steps: {
                    obstacle: '城主扣货',
                    solution: '账册备份',
                    climax_twist: '当堂拆穿假账',
                  },
                },
              ],
            },
          ],
        },
      };
      const episodes = [
        {
          id: 'ep1',
          index: 0,
          title: '堂审反杀',
          unit_ref: 'u1',
          unit_phase: 'climax',
        } as unknown as EpisodeOutline,
      ];

      const dispatched = await dispatchDirectorAndAuthorInfoRelease(
        'ep1',
        { goal: '当堂反杀城主' },
        initialArtifacts,
        ctx,
        false,
        episodes,
      );

      expect(dispatched).not.toBeNull();
      expect(dispatched?.climaxAndTwistPlan?.buildMode).toBe('蓄压反转');
      expect(initialArtifacts['director_climax_twist_plan']).toEqual({
        buildMode: '蓄压反转',
        twistMechanism: '揭开假账反制城主',
        payoffSettlement: { directGain: '掌控商路令牌' },
      });

      const [, role, vars] = runAgentWithExplicitSystem.mock.calls[0];
      expect(role).toBe('director-agent');
      expect(vars.climaxDirectiveContext).toContain('商路反杀');
      expect(vars.climaxDirectiveContext).toContain('当堂拆穿假账');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // P0-06: emotion-verify-node 跨 4 章蓄水池滑窗
  // ══════════════════════════════════════════════════════════════════════════

  describe('P0-06: emotion-verify-node 跨章蓄水池 4 章滑窗', () => {
    it('无历史记录时优雅返回 undefined，不引发伪高潮误报', () => {
      expect(buildReservoirCarryInFromPriorResults([], 0)).toBeUndefined();
      expect(buildReservoirCarryInFromPriorResults([], 5)).toBeUndefined();
    });

    it('从前 4 章 feedback_ledger 提取 reservoirCarryIn，使高潮章开场爆发正确判定为 compressionRebound 而非 unearnedPayoff', async () => {
      const ledgerByEp: Record<string, Record<string, unknown>> = {
        ep1: {
          readerTopology: {
            directions: ['flat', 'rise'],
            maxConsecutiveRise: 1,
            maxConsecutiveFlat: 1,
            degraded: false,
            payoffValenceDomSeries: [-0.55, -0.7],
            reservoirState: {
              setpoint: 0,
              reservoirDepth: 0.72,
              compressionSpan: 2,
              hopeSparkPresent: false,
            },
          },
        },
        ep2: {
          readerTopology: {
            directions: ['rise', 'peak'],
            maxConsecutiveRise: 2,
            maxConsecutiveFlat: 0,
            degraded: false,
            payoffValenceDomSeries: [-0.65, -0.78],
            reservoirState: {
              setpoint: 0,
              reservoirDepth: 0.8,
              compressionSpan: 4,
              hopeSparkPresent: true,
              lastUnitId: 'u-revenge',
            },
          },
        },
      };

      registry.register({
        id: 'feedback_ledger_read',
        description: 'mock prior feedback ledger',
        parameters: z.object({ episodeId: z.string() }),
        async execute(params) {
          const payload = ledgerByEp[params.episodeId];
          return {
            title: 'feedback_ledger_read',
            output: '',
            metadata: {
              entries: payload ? [{ artifactKey: EMOTION_VERIFY_RESULT_KEY, payload }] : [],
            },
          };
        },
      });

      const climaxCurve: EmotionCurve = {
        unit: 'scene',
        points: [
          {
            refId: 's-climax',
            sceneMood: '绝地反杀爆发',
            sceneVad: { v: 0.8, a: 0.9, d: 0.75 },
            characters: [{ characterId: 'c1', emotion: '畅快', vad: { v: 0.8, a: 0.85, d: 0.75 } }],
          },
        ],
        emotional_promises: [],
        catharsis_points: [],
      };

      const node = createEmotionVerifyNode();
      const res = await node.run({
        run: makeRun({
          emotion_curve: climaxCurve,
          chapter_brief_input: { episodeId: 'ep3' },
          episode_outlines: [
            { id: 'ep1', index: 0, unit_ref: 'u-revenge' },
            { id: 'ep2', index: 1, unit_ref: 'u-revenge' },
            { id: 'ep3', index: 2, unit_ref: 'u-revenge' },
          ],
        }),
        requirement: '',
      });

      const art = res.artifact as {
        flags: string[];
        readerTopology: {
          compressionReboundDetected?: boolean;
          unearnedPayoffDetected?: boolean;
          reservoirState?: { lastUnitId?: string; reservoirDepth: number };
        };
      };
      expect(art.readerTopology.compressionReboundDetected).toBe(true);
      expect(art.readerTopology.unearnedPayoffDetected).toBe(false);
      expect(art.flags).not.toContain('unearned_payoff_shallow_dip');
      expect(art.readerTopology.reservoirState?.lastUnitId).toBe('u-revenge');
    });

    it('无历史账本 / corruptPayload 时优雅降级不崩链且不误报 unearned_payoff_shallow_dip', async () => {
      registry.register({
        id: 'feedback_ledger_read',
        description: 'mock corrupt feedback ledger',
        parameters: z.object({ episodeId: z.string() }),
        async execute() {
          return {
            title: 'feedback_ledger_read',
            output: '',
            metadata: {
              entries: [
                { artifactKey: EMOTION_VERIFY_RESULT_KEY, payload: null, corruptPayload: true },
              ],
            },
          };
        },
      });

      const climaxCurve: EmotionCurve = {
        unit: 'scene',
        points: [
          {
            refId: 's-open',
            sceneMood: '开篇高燃',
            sceneVad: { v: 0.75, a: 0.85, d: 0.7 },
            characters: [{ characterId: 'c1', emotion: '喜悦', vad: { v: 0.7, a: 0.8, d: 0.6 } }],
          },
        ],
        emotional_promises: [],
        catharsis_points: [],
      };

      const node = createEmotionVerifyNode();
      const res = await node.run({
        run: makeRun({
          emotion_curve: climaxCurve,
          chapter_brief_input: { episodeId: 'ep2' },
          episode_outlines: [
            { id: 'ep1', index: 0 },
            { id: 'ep2', index: 1 },
          ],
        }),
        requirement: '',
      });

      const art = res.artifact as {
        flags: string[];
        readerTopology: { unearnedPayoffDetected?: boolean };
      };
      expect(art.readerTopology.unearnedPayoffDetected).toBe(false);
      expect(art.flags).not.toContain('unearned_payoff_shallow_dip');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // P0-07: collectCadenceRenewalReminders 基准章号 + 真实 category + SKILL.md
  // ══════════════════════════════════════════════════════════════════════════

  describe('P0-07: 伏笔续草基准章与 category 修正', () => {
    it('第 31 章新埋无拍承诺不再回落 0 误报 gap=31；真实 category 正确显示', () => {
      const episodes: EpisodeOutline[] = Array.from({ length: 32 }, (_, idx) => ({
        id: `ep-${idx + 1}`,
        index: idx,
        title: `第${idx + 1}章`,
      })) as EpisodeOutline[];

      const promiseRegistry: PromiseRegistry = {
        promises: [
          {
            id: 'p-new',
            title: '第30章新埋秘密',
            summary: '刚埋下，尚无 beat',
            status: 'open',
            importance: 0.8,
            tags: [],
            autoFulfill: true,
            related_asset_ids: [],
            related_promise_ids: [],
            source_type: 'emergent',
            cadenceChapters: 5,
            category: 'mystery_secret',
          },
          {
            id: 'p-overdue',
            title: '第25章创建的境界伏笔',
            summary: '已过 6 章未续草',
            status: 'open',
            importance: 0.9,
            tags: [],
            autoFulfill: true,
            related_asset_ids: [],
            related_promise_ids: [],
            source_type: 'emergent',
            cadenceChapters: 5,
            category: 'power_progression',
            createdEpisodeOrd: 24,
          } as PromiseRegistry['promises'][number],
        ],
        beats: [],
        version: 1,
      };

      const reminders = collectCadenceRenewalReminders(
        promiseRegistry,
        undefined,
        episodes,
        30, // 第 31 章（0-based ordinal=30）
        undefined,
      );

      expect(reminders).toHaveLength(1);
      expect(reminders[0]).toContain('[power_progression]');
      expect(reminders[0]).toContain('p-overdue');
      expect(reminders[0]).toContain('已连续 6 章未续草');
      expect(reminders.join('\n')).not.toContain('p-new');
    });

    it('information-gap-method/SKILL.md 已将 promiseCategory 修正为 category', () => {
      const skillText = readFileSync(
        path.join(
          REPO_ROOT,
          'apps',
          'desktop',
          'client',
          'shell',
          'resources',
          'skills',
          'information-gap-method',
          'SKILL.md',
        ),
        'utf8',
      );
      expect(skillText).not.toContain('promiseCategory');
      expect(skillText).toContain('`category`');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // P0-08: 'unit' 弧涌现与轻量闭合审计接通
  // ══════════════════════════════════════════════════════════════════════════

  describe('P0-08: StoryUnit 单元弧涌现与 detectUnitClosure 轻量审计', () => {
    it('extractUnitArcCandidates + arc-emergence-node 消费 StoryUnit 并登记 unit close 节拍', async () => {
      const candidates = extractUnitArcCandidates({
        outlinePhases: [
          {
            id: 'phase-1',
            title: '第一卷',
            story_units: [
              { id: 'u1', title: '城门暗战', six_steps: { climax_twist: '内应倒戈' } },
              { id: 'u2', title: '黑市夺丹', six_steps: { climax_twist: '真假丹炉反转' } },
            ],
          },
        ],
        episodeOutlines: [{ id: 'ep5', index: 4, unit_ref: 'u2', unit_phase: 'harvest' }],
        episodeId: 'ep5',
      });
      expect(candidates).toHaveLength(2);
      expect(candidates[0]).toMatchObject({
        id: 'u2',
        isCurrentEpisodeUnit: true,
        currentUnitPhase: 'harvest',
      });

      const persistedBeats: ArcBeat[] = [];
      registry.register({
        id: 'arc_ledger_update',
        description: 'mock arc ledger update',
        parameters: z.object({ actions: z.array(z.any()), autoApply: z.boolean().optional() }),
        async execute(params) {
          for (const a of params.actions) {
            if (a.type === 'add_beat') persistedBeats.push(a.beat);
          }
          return { title: 'arc_ledger_update', output: 'ok', metadata: { applied: true } };
        },
      });

      const generate = vi.fn().mockResolvedValue({
        content: JSON.stringify({
          actions: [
            {
              type: 'add_beat',
              beat: {
                episodeId: 'ep5',
                episodeIndex: 4,
                arcRef: 'u2',
                arcKind: 'unit',
                action: 'close',
                note: '黑市夺丹单元收束并引出下单元密函',
                grounding: '丹炉炸裂的余烟里，林动攥紧了藏在炉底的赤金密函。',
              },
            },
          ],
        }),
      });

      const node = createArcEmergenceNode({ generate });
      const res = await node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: 'ep5', brief: { goal: '夺丹收官' } },
          episode_outlines: [{ id: 'ep5', index: 4, unit_ref: 'u2', unit_phase: 'harvest' }],
          draft: undefined,
          'draft.initial': { text: '丹炉炸裂的余烟里，林动攥紧了藏在炉底的赤金密函。' },
          scene_graph: {
            nodes: [],
            edges: [],
            lines: [],
            art_overrides: [],
            version: 1,
            updatedBy: 'agent',
          },
          outline_phases: [
            {
              id: 'phase-1',
              title: '第一卷',
              story_units: [
                { id: 'u2', title: '黑市夺丹', six_steps: { harvest_hook: '赤金密函' } },
              ],
            },
          ],
        }),
        requirement: '',
      });

      const art = res.artifact as ArcEmergenceArtifact;
      expect(art.unitCandidates).toBe(1);
      expect(art.beats).toHaveLength(1);
      expect(art.beats[0]).toMatchObject({ arcRef: 'u2', arcKind: 'unit', action: 'close' });
      expect(art.applied).toBe(true);
      expect(persistedBeats).toHaveLength(1);

      const genArg = generate.mock.calls[0][0] as {
        prompt?: string;
        user?: string;
        messages?: Array<{ content?: unknown }>;
      };
      const userPrompt = String(
        genArg.prompt ?? genArg.user ?? genArg.messages?.at(-1)?.content ?? JSON.stringify(genArg),
      );
      expect(userPrompt).toContain('黑市夺丹');
    });

    it('parseArcAuditOutput 与 runArcAuditPostSettle 接通 detectUnitClosure 触发轻量单元闭合审计', async () => {
      const parsed = parseArcAuditOutput(
        JSON.stringify({
          findings: [
            {
              category: 'emotion-arc',
              route: 'gray',
              verdict: 'under-developed',
              entityId: 'u2',
              entityLabel: '黑市夺丹',
              quote: '林动收起丹炉转身离去。',
              location: 'ep5 第3段',
              explanation: '高潮余韵略急，可补一笔对手失算反应',
              suggestedFix: '下章开篇补写拍卖行管事的震怒反应',
            },
          ],
          degraded: false,
        }),
        { arcRef: 'u2', arcKind: 'unit', span: { fromEpisodeIndex: 2, toEpisodeIndex: 4 } },
      );
      expect(parsed?.arcKind).toBe('unit');

      const unitBeats: ArcBeat[] = [
        {
          id: 'u2:ep3:advance',
          episodeId: 'ep3',
          episodeIndex: 2,
          arcRef: 'u2',
          arcKind: 'unit',
          action: 'advance',
        },
        {
          id: 'u2:ep5:close',
          episodeId: 'ep5',
          episodeIndex: 4,
          arcRef: 'u2',
          arcKind: 'unit',
          action: 'close',
          grounding: '林动攥紧了藏在炉底的赤金密函。',
        },
      ];

      registry.register({
        id: 'query_arc',
        description: 'mock query_arc',
        parameters: z.object({ arcRef: z.string().optional() }),
        async execute() {
          return { title: 'query_arc', output: '', metadata: { beats: unitBeats } };
        },
      });
      const recordedCalls: unknown[] = [];
      registry.register({
        id: 'record_arc_audit',
        description: 'mock record_arc_audit',
        parameters: z.object({ auditKind: z.string(), result: z.any() }),
        async execute(params) {
          recordedCalls.push(params);
          return {
            title: 'record_arc_audit',
            output: 'ok',
            metadata: {
              ok: true,
              recorded: true,
              arcRef: params.result.arcRef,
              auditKind: params.auditKind,
            },
          };
        },
      });

      const runAgentWithExplicitSystem = vi.fn().mockResolvedValue({
        content: JSON.stringify({
          findings: [
            {
              category: 'foreshadow-payoff',
              route: 'defect',
              verdict: 'missing',
              entityId: 'u2',
              entityLabel: '黑市夺丹',
              quote: '林动突然掏出一枚从无铺垫的破禁符。',
              location: 'ep5 第2段',
              explanation: '破局方法缺少前文伏笔铺垫',
              suggestedFix: '在前章补写获取破禁符的来源',
            },
          ],
          degraded: false,
        }),
      });

      const ctx: ToolContext = {
        sessionId: 'sess-unit-audit',
        projectPath: '/test/proj',
        abort: new AbortController().signal,
        skillExecutor: {
          runAgentWithExplicitSystem,
          runChapterChain: vi.fn(),
          runSubagent: vi.fn(),
          executeSkillByName: vi.fn(),
        },
      };

      const summary: RunSnapshotSummary = {
        status: 'completed',
        routeDecision: { decision: 'accept_as_truth', reason: '通过' },
        reviewVerdict: 'pass',
        errors: [],
        arcEmergenceBeats: [unitBeats[1]],
      };

      const lines = await runArcAuditPostSettle({
        summary,
        ctx,
        episodeId: 'ep5',
        episodeOutlines: [
          { id: 'ep3', index: 2, title: '入局' },
          { id: 'ep4', index: 3, title: '竞价' },
          { id: 'ep5', index: 4, title: '夺丹收官' },
        ] as EpisodeOutline[],
        sceneGraph: undefined,
        outlinePhases: [
          {
            id: 'phase-1',
            title: '第一卷',
            story_units: [{ id: 'u2', title: '黑市夺丹', six_steps: { solution: '真假丹炉掉包' } }],
          },
        ],
      });

      expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(1);
      const [, role, vars, opts] = runAgentWithExplicitSystem.mock.calls[0];
      expect(role).toBe('arc-audit-agent');
      expect(vars.arcContext).toContain('arcKind: unit');
      expect(vars.arcContext).toContain('真假丹炉掉包');
      expect(vars.requirement).toContain('单元弧轻量闭合专注审');
      // @closure/shared-contracts #553 已扩展 PiNativeArcAuditRequest.arcKind 含 'unit'，正常透传原生 arcAudit 端口
      expect(opts.arcAudit).toEqual({
        auditKind: 'closure',
        arcRef: 'u2',
        arcKind: 'unit',
        span: { fromEpisodeIndex: 2, toEpisodeIndex: 4 },
      });
      expect(recordedCalls).toHaveLength(1);
      expect(lines.join('\n')).toContain('单元弧「u2」轻量闭合专注审');
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Atlas P0: chapter-chain 写后消费 atlasSyncProposals 触发自动回流并保留冲突项
  // ══════════════════════════════════════════════════════════════════════════

  describe('Atlas P0: chapter-chain 写后自动回流消费闭环', () => {
    function createAtlasProjectDir(): string {
      const dir = makeTempProject();
      mkdirSync(path.join(dir, 'maps'), { recursive: true });
      writeFileSync(
        path.join(dir, 'maps', 'atlas.json'),
        JSON.stringify({
          schemaVersion: 1,
          projectId: 'proj-reflow',
          revision: 4,
          history: [],
          receipts: {},
          domains: {
            d1: {
              version: 1,
              domainId: 'd1',
              title: '主城',
              geometryKind: 'topology',
              dimension: 2,
              capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
              ruleRefs: [],
            },
          },
          frames: {},
          floors: {},
          objects: {
            locGate: {
              version: 1,
              objectId: 'locGate',
              kind: 'building',
              title: '南城门',
              locationId: 'loc-gate',
              domainId: 'd1',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          connections: {},
          maps: {},
          layers: {},
          features: {},
          bindings: {},
          assets: {},
        }),
        'utf8',
      );
      return dir;
    }

    it('story-sync-agent 消费 atlasSyncProposals 经模块级自动回流桥执行自动审核→存档→落稿，并保留冲突收件箱摘要', async () => {
      const dir = createAtlasProjectDir();
      const receivedInputs: AtlasPostWriteAutoReflowInput[] = [];
      const mockConflict: AtlasSyncConflictSummary = {
        id: 'conflict-1',
        projectId: 'proj-reflow',
        status: 'open',
        reason: 'author-lock',
        summary: '南城门受作者锁定保护，已转入冲突收件箱',
        source: {
          episodeId: 'ep1',
          chapterId: 'ch1',
          locationObjectId: 'locGate',
          intent: 'story_change',
        },
        targetIds: ['locGate'],
        lockedTargetIds: ['locGate'],
        findings: [{ code: 'author_locked', message: '目标对象已锁定' }],
        diagnostics: [],
        createdAt: '2026-11-20T00:00:00Z',
        updatedAt: '2026-11-20T00:00:00Z',
      };

      setPostAcceptAtlasAutoReflowHandler(async (input) => {
        receivedInputs.push(input);
        return {
          appliedCount: 0,
          conflictCount: 1,
          skippedCount: 0,
          conflicts: [mockConflict],
          results: [
            {
              status: 'deferred-to-conflict-inbox',
              applied: false,
              reason: 'author-lock',
              conflictId: 'conflict-1',
            },
          ],
        };
      });

      const nodes = buildExtractionSegment({
        llmDeps: {
          generate: vi.fn().mockResolvedValue({ content: '{"patches":[]}' }),
        },
        writeWorldEvents: vi.fn().mockResolvedValue(undefined),
        projectPath: dir,
        sessionId: 'sess-reflow',
      });
      const storySyncDef = nodes.find((n) => n.id === 'story-sync-agent');
      expect(storySyncDef).toBeDefined();

      const res = await storySyncDef!.node.run({
        run: makeRun(
          {
            chapter_brief_input: { episodeId: 'ep1' },
            'draft.initial': { text: '破城槌轰然撞塌了南城门。' },
            route_decision: { decision: 'accept_as_truth' },
            chapter_accept: { chapterId: 'ch1' },
            'world_events.physical': {
              patches: [
                {
                  subjectId: 'locGate',
                  path: '/damage',
                  op: 'replace',
                  value: '坍塌',
                  summary: '南城门被破城槌撞塌',
                },
              ],
            },
          },
          dir,
        ),
        requirement: '',
      });

      expect(receivedInputs).toHaveLength(1);
      expect(receivedInputs[0]).toMatchObject({
        projectPath: dir,
        episodeId: 'ep1',
        chapterId: 'ch1',
        sessionId: 'sess-reflow',
        workspaceRevision: 4,
      });
      expect(receivedInputs[0].candidates).toHaveLength(1);
      expect(receivedInputs[0].candidates[0].suggestedIntent).toBe('story_change');

      const artifact = res.artifact as {
        atlasSyncProposals?: { candidates: unknown[] };
        atlasSyncAutoReflow?: StorySyncAtlasAutoReflowSummary;
      };
      expect(artifact.atlasSyncProposals?.candidates).toHaveLength(1);
      expect(artifact.atlasSyncAutoReflow).toMatchObject({
        status: 'deferred-to-conflict-inbox',
        appliedCount: 0,
        conflictCount: 1,
      });
      expect(artifact.atlasSyncAutoReflow?.conflicts).toEqual([mockConflict]);
    });

    it('deps.autoReflowAtlasSync 抛错时优雅降级（保留 proposals 且不中断链段）', async () => {
      const dir = createAtlasProjectDir();
      const nodes = buildExtractionSegment({
        llmDeps: {
          generate: vi.fn().mockResolvedValue({ content: '{"patches":[]}' }),
        },
        writeWorldEvents: vi.fn().mockResolvedValue(undefined),
        projectPath: dir,
        autoReflowAtlasSync: async () => {
          throw new Error('simulated host ipc failure');
        },
      });
      const storySyncDef = nodes.find((n) => n.id === 'story-sync-agent')!;
      const res = await storySyncDef.node.run({
        run: makeRun(
          {
            chapter_brief_input: { episodeId: 'ep1' },
            'draft.initial': { text: '南城门被彻底封锁。' },
            route_decision: { decision: 'accept_as_truth' },
            'world_events.physical': {
              patches: [
                {
                  subjectId: 'locGate',
                  path: '/state',
                  op: 'replace',
                  value: '封印',
                  summary: '南城门被法阵封锁',
                },
              ],
            },
          },
          dir,
        ),
        requirement: '',
      });

      const artifact = res.artifact as {
        atlasSyncProposals?: { candidates: unknown[] };
        atlasSyncAutoReflow?: StorySyncAtlasAutoReflowSummary;
      };
      expect(artifact.atlasSyncProposals?.candidates).toHaveLength(1);
      expect(artifact.atlasSyncAutoReflow?.status).toBe('failed');
      expect(artifact.atlasSyncAutoReflow?.error).toContain('simulated host ipc failure');
    });

    it('M-2: 有 llmDeps.generate 时自动构造只读语义审核回调 review 并通过三态校验（qualified-no-impact / impact / unknown fail-closed）', async () => {
      const dir = createAtlasProjectDir();
      const mockWorkspace = JSON.parse(readFileSync(path.join(dir, 'maps', 'atlas.json'), 'utf8'));
      const mockCommand = {
        operationId: 'op-auto-1',
        projectId: 'proj-reflow',
        baseRevision: 4,
        actor: { id: 'sess-reflow', kind: 'ai' },
        intent: 'story_change',
        preconditions: [],
        deltas: [],
        storyPatches: [
          {
            collection: 'objects',
            id: 'locGate',
            version: 1,
            fields: {},
            properties: { storyState: { after: 'destroyed' } },
          },
        ],
      };

      const runReviewWithModelOutput = async (
        modelBehavior: () => Promise<{ content: string }>,
      ): Promise<{
        result: AtlasSyncReviewResult;
        reviewCallTools: unknown[];
        userPrompt: string;
      }> => {
        const generate = vi.fn().mockImplementation(async (messages, system, tools) => {
          if (typeof system === 'string' && system.includes('atlas_sync_review')) {
            return modelBehavior();
          }
          return { content: '{"patches":[],"summary":"南城门在围城战中被撞塌"}' };
        });

        let capturedReview: AtlasPostWriteAutoReflowInput['review'];
        const nodes = buildExtractionSegment({
          llmDeps: { generate },
          writeWorldEvents: vi.fn().mockResolvedValue(undefined),
          projectPath: dir,
          sessionId: 'sess-reflow',
          autoReflowAtlasSync: async (input) => {
            capturedReview = input.review;
            return {
              appliedCount: 1,
              conflictCount: 0,
              skippedCount: 0,
              conflicts: [],
              results: [{ status: 'applied', applied: true, revision: 5 }],
            };
          },
        });
        const storySyncDef = nodes.find((n) => n.id === 'story-sync-agent')!;
        await storySyncDef.node.run({
          run: makeRun(
            {
              chapter_brief_input: { episodeId: 'ep2' },
              episode_outlines: [
                {
                  id: 'ep1',
                  index: 0,
                  title: '第一章 守城',
                  core_event: '南城门完好无损，守军布防完毕',
                },
                { id: 'ep2', index: 1, title: '第二章 破门', core_event: '破城槌撞塌南城门' },
              ],
              'draft.initial': { title: '第二章 破门', text: '破城槌轰然撞塌了南城门，砖石四溅。' },
              route_decision: { decision: 'accept_as_truth' },
              chapter_accept: { chapterId: 'ch2' },
              'world_events.physical': {
                patches: [
                  {
                    subjectId: 'locGate',
                    path: '/damage',
                    op: 'replace',
                    value: '坍塌',
                    summary: '南城门被破城槌撞塌',
                  },
                ],
              },
            },
            dir,
          ),
          requirement: '',
        });

        expect(typeof capturedReview).toBe('function');
        const result = (await capturedReview!({
          workspace: mockWorkspace,
          command: mockCommand,
        })) as AtlasSyncReviewResult;
        const reviewCall = generate.mock.calls.find(
          (c) => typeof c[1] === 'string' && c[1].includes('atlas_sync_review'),
        );
        expect(reviewCall).toBeDefined();
        const userPrompt = String(
          (reviewCall?.[0]?.[0] as { content?: unknown } | undefined)?.content ?? '',
        );
        return {
          result,
          reviewCallTools: (reviewCall?.[2] as unknown[]) ?? [],
          userPrompt,
        };
      };

      // 1) no-impact -> 100% schema-valid qualified-no-impact + strict read-only tools=[]
      const noImpact = await runReviewWithModelOutput(async () => ({
        content: JSON.stringify({
          verdict: 'no-impact',
          summary: '南城门由完好转为坍塌符合本章剧情推进，与前文无矛盾。',
          findings: [],
        }),
      }));
      expect(noImpact.reviewCallTools).toEqual([]);
      expect(noImpact.userPrompt).toContain('南城门');
      expect(noImpact.userPrompt).toContain('第一章 守城');
      expect(atlasSyncReviewResultSchema.safeParse(noImpact.result).success).toBe(true);
      expect(noImpact.result.status).toBe('qualified-no-impact');
      if (noImpact.result.status === 'qualified-no-impact') {
        expect(noImpact.result.evidence.raw.verdict).toBe('no-impact');
        expect(noImpact.result.evidence.raw.findings).toEqual([]);
      }

      // 2) impact -> 100% schema-valid impact with old-plot-conflict finding
      const impact = await runReviewWithModelOutput(async () => ({
        content:
          '```json\n' +
          JSON.stringify({
            verdict: 'impact',
            summary: '前文第一章已写明南城门早被彻底夷平，本章不应再次被破城槌撞塌。',
            findings: [
              {
                code: 'old-plot-conflict',
                target: { collection: 'objects', id: 'locGate' },
                message: '第一章已摧毁南城门，存在前后文硬矛盾',
              },
            ],
          }) +
          '\n```',
      }));
      expect(atlasSyncReviewResultSchema.safeParse(impact.result).success).toBe(true);
      expect(impact.result.status).toBe('impact');
      if (impact.result.status === 'impact') {
        expect(impact.result.coverage).toBe('complete');
        expect(impact.result.evidence.raw.findings).toHaveLength(1);
        expect(impact.result.evidence.raw.findings[0]).toMatchObject({
          code: 'old-plot-conflict',
          target: { collection: 'objects', id: 'locGate' },
          message: '第一章已摧毁南城门，存在前后文硬矛盾',
        });
      }

      // 3a) unknown verdict -> fail-closed unknown (model-uncertain)
      const unknownVerdict = await runReviewWithModelOutput(async () => ({
        content: JSON.stringify({
          verdict: 'unknown',
          summary: '缺少前文城防状态证据，无法确认是否存在冲突',
          findings: [],
        }),
      }));
      expect(atlasSyncReviewResultSchema.safeParse(unknownVerdict.result).success).toBe(true);
      expect(unknownVerdict.result).toMatchObject({
        status: 'unknown',
        reason: 'model-uncertain',
      });

      // 3b) non-JSON / malformed response -> fail-closed unknown (model-uncertain)
      const malformed = await runReviewWithModelOutput(async () => ({
        content: '这里是一段非法的非 JSON 回复',
      }));
      expect(atlasSyncReviewResultSchema.safeParse(malformed.result).success).toBe(true);
      expect(malformed.result).toMatchObject({
        status: 'unknown',
        reason: 'model-uncertain',
      });

      // 3c) inconsistent no-impact with non-empty findings -> fail-closed unknown
      const inconsistent = await runReviewWithModelOutput(async () => ({
        content: JSON.stringify({
          verdict: 'no-impact',
          summary: '自相矛盾的输出',
          findings: [
            {
              code: 'spatial-conflict',
              target: { collection: 'objects', id: 'locGate' },
              message: '存在空间冲突',
            },
          ],
        }),
      }));
      expect(atlasSyncReviewResultSchema.safeParse(inconsistent.result).success).toBe(true);
      expect(inconsistent.result).toMatchObject({
        status: 'unknown',
        reason: 'model-uncertain',
      });

      // 3d) model throws error -> fail-closed unknown
      const modelError = await runReviewWithModelOutput(async () => {
        throw new Error('upstream rate limit');
      });
      expect(atlasSyncReviewResultSchema.safeParse(modelError.result).success).toBe(true);
      expect(modelError.result).toMatchObject({
        status: 'unknown',
        reason: 'model-uncertain',
      });
      if (modelError.result.status === 'unknown') {
        expect(modelError.result.diagnostic).toContain('upstream rate limit');
      }
    });

    it('M-2: 离线无 llmDeps.generate 时不伪造 review（保持 undefined 交由 Shell 保守入冲突池）；显式注入 deps.reviewAtlasSync 时原样透传', async () => {
      const dir = createAtlasProjectDir();
      const receivedOffline: AtlasPostWriteAutoReflowInput[] = [];
      const offlineNodes = buildExtractionSegment({
        llmDeps: {} as LlmNodeDeps,
        writeWorldEvents: vi.fn().mockResolvedValue(undefined),
        projectPath: dir,
        autoReflowAtlasSync: async (input) => {
          receivedOffline.push(input);
          return {
            appliedCount: 0,
            conflictCount: 1,
            skippedCount: 0,
            conflicts: [],
            results: [
              { status: 'deferred-to-conflict-inbox', applied: false, reason: 'review-uncertain' },
            ],
          };
        },
      });
      const offlineStorySync = offlineNodes.find((n) => n.id === 'story-sync-agent')!;
      await offlineStorySync.node.run({
        run: makeRun(
          {
            chapter_brief_input: { episodeId: 'ep1' },
            'draft.initial': { text: '南城门被撞塌。' },
            route_decision: { decision: 'accept_as_truth' },
            'world_events.physical': {
              patches: [
                {
                  subjectId: 'locGate',
                  path: '/damage',
                  op: 'replace',
                  value: '坍塌',
                  summary: '南城门坍塌',
                },
              ],
            },
          },
          dir,
        ),
        requirement: '',
      });
      expect(receivedOffline).toHaveLength(1);
      expect(receivedOffline[0].review).toBeUndefined();

      // Explicit deps.reviewAtlasSync takes precedence and is passed through untouched
      const explicitReview = vi.fn(async () => ({
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: 'explicit reviewer',
      }));
      const receivedInjected: AtlasPostWriteAutoReflowInput[] = [];
      const injectedNodes = buildExtractionSegment({
        llmDeps: {} as LlmNodeDeps,
        writeWorldEvents: vi.fn().mockResolvedValue(undefined),
        projectPath: dir,
        reviewAtlasSync: explicitReview,
        autoReflowAtlasSync: async (input) => {
          receivedInjected.push(input);
          return {
            appliedCount: 0,
            conflictCount: 1,
            skippedCount: 0,
            conflicts: [],
            results: [
              { status: 'deferred-to-conflict-inbox', applied: false, reason: 'review-uncertain' },
            ],
          };
        },
      });
      const injectedStorySync = injectedNodes.find((n) => n.id === 'story-sync-agent')!;
      await injectedStorySync.node.run({
        run: makeRun(
          {
            chapter_brief_input: { episodeId: 'ep1' },
            'draft.initial': { text: '南城门被撞塌。' },
            route_decision: { decision: 'accept_as_truth' },
            'world_events.physical': {
              patches: [
                {
                  subjectId: 'locGate',
                  path: '/damage',
                  op: 'replace',
                  value: '坍塌',
                  summary: '南城门坍塌',
                },
              ],
            },
          },
          dir,
        ),
        requirement: '',
      });
      expect(receivedInjected).toHaveLength(1);
      expect(receivedInjected[0].review).toBe(explicitReview);
    });
  });

  // ══════════════════════════════════════════════════════════════════════════
  // m-4: write-chapter 写前重要章会诊补传 episodeIndex / coreSellingPoint / namedCharacterAuditSummary
  // ══════════════════════════════════════════════════════════════════════════

  describe('m-4: buildPreWriteConsultationEnrichment 富化黄金前三章会诊上下文', () => {
    it('从 creative_brief / episode_outlines / scene_graph / asset_cards 准确提取 episodeIndex、coreSellingPoint 与前 3 章具名人物预算审计（含超标告警）', async () => {
      const episodes = [
        { id: 'ep1', index: 0, title: '第一章 矿洞死兆', core_event: '星盘初醒' },
        { id: 'ep2', index: 1, title: '第二章 暗巷反制', core_event: '首次小反击' },
        { id: 'ep3', index: 2, title: '第三章 账簿铁证', core_event: '开局小高潮' },
        { id: 'ep4', index: 3, title: '第四章 入外门', core_event: '离开矿区' },
      ] as EpisodeOutline[];
      const cards = [
        { id: 'c1', type: 'character', name: '林渊' },
        { id: 'c2', type: 'character', name: '周奎' },
        { id: 'c3', type: 'character', name: '老石' },
        { id: 'c4', type: 'character', name: '苏青' },
        { id: 'c5', type: 'character', name: '王执事' },
        { id: 'c6', type: 'character', name: '张巡检' },
        { id: 'loc1', type: 'location', name: '黑石矿' },
      ];
      const sceneGraph: SceneGraph = {
        nodes: [
          {
            id: 's1',
            episodeId: 'ep1',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 0 },
            assetRefs: ['c1', 'c2', 'c3', 'loc1'],
          },
          {
            id: 's2',
            episodeId: 'ep2',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            assetRefs: ['c1', 'c4', 'c5', 'c6'],
          },
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'agent',
      };

      const enriched = buildPreWriteConsultationEnrichment({
        episodeId: 'ep1',
        episodeOutlines: episodes,
        creativeBrief: {
          core_selling_point: '废柴矿奴手握倒映死兆的星盘反向做局',
          reader_desire_substitute: '以弱胜强智谋反杀',
          primary_plot_modes: ['悬疑破局', '扮猪吃虎'],
        },
        sceneGraph,
        assetCards: cards,
        isGoldenOpening: true,
      });

      expect(enriched.episodeIndex).toBe(0);
      expect(enriched.coreSellingPoint).toContain('废柴矿奴手握倒映死兆的星盘反向做局');
      expect(enriched.coreSellingPoint).toContain('代入渴望=以弱胜强智谋反杀');
      expect(enriched.coreSellingPoint).toContain('主打模式=悬疑破局/扮猪吃虎');
      expect(enriched.namedCharacterAuditSummary).toContain('6/5 人');
      expect(enriched.namedCharacterAuditSummary).toContain('已超 5 人预算');
      expect(enriched.namedCharacterAuditSummary).toContain('林渊');
      expect(enriched.namedCharacterAuditSummary).not.toContain('黑石矿');

      // Forwarded cleanly into runPreWriteImportanceConsultation
      const calls: ChainConsultationChildRunArgs[] = [];
      const consultCtx: ChainConsultationContext = {
        projectPath: '/test/proj',
        leaderSessionId: 'sess-m4',
        episodeId: 'ep1',
        abort: new AbortController().signal,
        consultDepth: 0,
        budget: createChainConsultationBudget(),
        runChildAgent: async (args) => {
          calls.push(args);
          return {
            content:
              '方向：降格王执事与张巡检为无名职称\n理由：控人物≤5\n展开：前500字直入死兆危机。',
          };
        },
      };
      await runPreWriteImportanceConsultation({
        assessment: {
          level: 'high',
          score: 3,
          reasons: ['golden-opening-first-3(index=0)'],
          mode: 'auto',
          autoTriggered: true,
        },
        episodeId: 'ep1',
        chapterTitle: '第一章 矿洞死兆',
        episodeIndex: enriched.episodeIndex,
        coreSellingPoint: enriched.coreSellingPoint,
        namedCharacterAuditSummary: enriched.namedCharacterAuditSummary,
        goal: '前500字亮出星盘死兆',
        ctx: consultCtx,
      });

      const researcherCall = calls.find((c) => c.operationRole === 'chain-researcher');
      expect(researcherCall?.vars.brief).toContain('核心卖点：废柴矿奴手握倒映死兆的星盘反向做局');
      expect(researcherCall?.vars.brief).toContain('6/5 人');
      expect(researcherCall?.vars.brief).toContain('已超 5 人预算');

      // Graceful undefined when optional metadata absent
      expect(buildPreWriteConsultationEnrichment({ episodeId: 'ep-missing' })).toEqual({});
    });
  });
});
