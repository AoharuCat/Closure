import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import {
  PRELOAD_BLOCK_CHAR_QUOTAS,
  collectAssetCardAliases,
  composePrioritySections,
  composeWithProtectedTail,
  createDefaultWritingRulesConfig,
  episodeOutlineSchema,
  formatWorldSimulationSheetForRevision,
  inspectPlotInputSchema,
  type AssetCard,
  type SceneGraph,
  type SceneNode,
  type WorldSimulationSheet,
} from '@closure/shared-contracts';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE,
  buildFeedbackAndMemoryPreloadSection,
  compileWorldSimulationGate,
  summarizeAtlasWorkspace,
} from '../src/nodes/world-sim-precheck';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import {
  applyDualTrackCanonIsolationToArtifacts,
  dispatchDirectorAndAuthorInfoRelease,
} from '../src/tool/write-chapter';
import { loadStorySyncContext } from '../src/nodes/story-sync-agent';
import { buildCompactStorySyncTopLevelArtifact } from '../src/nodes/compactChapterChain';
import { CHAPTER_CHAIN_LOOPS, createStandardChapterChainNodes } from '../src/nodes/chapter-chain';
import { runChain } from '../src/runtime/chainRunner';
import { buildCompactPostWriteNodes } from '../src/nodes/postWriteCompactPipeline';
import {
  clearPendingStorySyncDraftNotice,
  recordPendingStorySyncDraftNotice,
  saveBatchRuns,
} from '../src/tool/batch-state';
import {
  batchStatusTool,
  endBatchTool,
  setParticipationGearTool,
  startBatchTool,
} from '../src/tool/batch-tools';
import { createSession } from '../src/agent/session';
import { registry } from '../src/tool/registry';
import { defineTool } from '../src/tool/define';
import { inspectPlotTool } from '../src/tool/unified-retrieval';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway';
import { z } from 'zod';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'w10-line2-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeScene(overrides: Partial<SceneNode> & { id: string }): SceneNode {
  return {
    role: 'normal',
    lineTags: ['main'],
    storyTime: 10,
    ...overrides,
  };
}

function makeRun(artifacts: Record<string, unknown>, projectPath = ''): any {
  return {
    runId: 'run-w10-hardening',
    projectPath,
    sessionId: 'sess-w10',
    status: 'running',
    artifacts,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows
    }
  }
});

describe('Wave 10 Line 2 — S2-P0-1/2 & S2-P1-3: 写前预装区防尾截吞块满载压力测试', () => {
  it('S2-P0-1: 4600 字扩展 episodeAnchors 叠满 V3 + Wave7 + 人物假面 + 防剧透铁律时不回落 1400 且无一尾块被吞', async () => {
    const node = createBriefCompilerNode();
    const episodes = Array.from({ length: 24 }, (_, i) =>
      episodeOutlineSchema.parse({
        id: `ep-${i + 1}`,
        index: i,
        title: `第${i + 1}集·北境暗潮之变局与盐司迷案详纲`,
        purpose: `推进第${i + 1}集的核心冲突、势力暗线、人物试探与关键证据链铺垫，包含足够长的集纲说明以压满金字塔配额。`,
        ...(i === 7
          ? {
              unit_ref: 'unit-1',
              unit_phase: 'climax' as const,
              summary:
                '朝堂对峙进入白热化阶段，沈砚必须在不暴露暗桩的前提下逼出盐政主使真容并保住家族最后证人。'.repeat(
                  4,
                ),
              key_beats: [
                '大殿初审试探',
                '伪账册遭拆穿',
                '抛出密折引诱对手反咬',
                '惨胜收官留下京城暗线',
              ],
              foreshadowing: ['盐船换旗的真实目的', '礼部尚书袖中半枚铜印'],
              payoffs: ['兑现前七章埋下的盐税缺口账本线索'],
              climax_stakes_card: {
                build_mode: '惨胜收束',
                protagonist_at_stake: '家族声誉与仅存证人',
                target_reward: '当堂亮出真账册保下盐引执照',
                compression_episodes: ['ep-6', 'ep-7'],
              },
              freeform_override: true,
              intentional_variance_reason: '惨胜留白收尾，禁止拉回标准打脸爽文钩子',
            }
          : {}),
      }),
    );
    const sg: SceneGraph = {
      nodes: [
        makeScene({
          id: 's-8a',
          episodeId: 'ep-8',
          storyTime: 80,
          summary: '朝堂对峙博弈',
          assetRefs: ['c1', 'c2', 'c3'],
        }),
        makeScene({
          id: 's-8b',
          episodeId: 'ep-8',
          storyTime: 81,
          summary: '账册反转结算',
          assetRefs: ['c1', 'c2', 'c3'],
        }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
    };
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-8', brief: { goal: '朝堂对峙高潮反转与留白收官' } },
      scene_graph: sg,
      episode_outlines: episodes,
      outline_phases: [
        {
          id: 'vol-1',
          title: '第一卷·风起盐司',
          summary: '围绕北境盐司巨额亏空与朝堂党争展开的多线布局卷纲说明。'.repeat(4),
          episodeIds: episodes.map((e) => e.id),
          story_units: [
            {
              id: 'unit-1',
              title: '盐司账册破局单元',
              episode_ids: episodes.slice(4, 10).map((e) => e.id),
              anti_deflation_renewal: {
                continuous_line_ref: 'line-main',
                next_desire_seed: '追查幕后京城盐政暗手',
                renewal_type: 'mystery_deepen',
              },
            },
          ],
        },
      ],
      creative_brief: { genre_tags: ['历史'] },
      asset_cards: [
        {
          id: 'c1',
          type: 'character',
          name: '沈砚',
          characterTier: 'S',
          summary: '礼部主事，表面温润守礼，实则暗中追查盐司旧案多年的布局者。'.repeat(3),
          personality: { socialMask: '温和寡言却步步杀机的礼部主事' },
          appearance: { ironicProp: '缺角的旧铜镇纸' },
        },
        {
          id: 'c2',
          type: 'character',
          name: '裴相',
          summary: '权倾朝野的盐政后台，老谋深算且疑心极重。'.repeat(3),
        },
        {
          id: 'c3',
          type: 'character',
          name: '赵衡',
          summary: '御史台硬骨头，手握半份秘档但立场摇摆。'.repeat(3),
        },
      ],
    });
    const res = await node.run({ run, requirement: '' });

    const brief = res.artifact as { preloadedSections?: { episodeAnchors?: string } };
    const anchors = brief.preloadedSections?.episodeAnchors ?? '';
    expect(anchors.length).toBeGreaterThan(1400);
    expect(anchors.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.episodeAnchors);
    expect(anchors).toContain('家族声誉与仅存证人');
    expect(anchors).toContain('追查幕后京城盐政暗手');
    expect(anchors).toContain('惨胜留白收尾，禁止拉回标准打脸爽文钩子');
    expect(anchors).toContain('wave7-climax-twists-fourfold-settlement');
    expect(anchors).not.toContain('【人物假面/私物/待机微动作】');
    const contractMd = String(run.artifacts['scene_execution_contract_markdown'] ?? '');
    expect(contractMd).toContain('温和寡言却步步杀机的礼部主事');
    expect(contractMd).toContain('缺角的旧铜镇纸');
    expect(anchors).toContain(STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE);
  });

  it('S2-P0-2: canonAndTerms 满载拆书正典/术语 + 视觉正典 + 题材法则时不回落 1200 且全量保留必需尾块', async () => {
    const dir = makeTempDir('w10-canon-');
    const prevCraftTerms = registry.get('craft_terms_read');
    const prevDeconCanon = registry.get('decon_canon_read');
    registry.register(
      defineTool({
        id: 'craft_terms_read',
        description: 'mock heavy craft terms',
        parameters: z.object({}).passthrough(),
        async execute() {
          return {
            title: 'craft_terms_read',
            output: 'ok',
            metadata: {
              ok: true,
              terms: Array.from({ length: 8 }, (_, i) => ({
                name: `核准技法_${i + 1}`,
                definition:
                  `这是第${i + 1}条非常详尽的考据与技法定义，用于模拟成熟长篇项目中超过一千八百字的术语库与正典证据负载_${i}。`.repeat(
                    2,
                  ),
              })),
            },
          };
        },
      }),
    );
    registry.register(
      defineTool({
        id: 'decon_canon_read',
        description: 'mock heavy decon canon',
        parameters: z.object({}).passthrough(),
        async execute() {
          return {
            title: 'decon_canon_read',
            output: 'ok',
            metadata: {
              ok: true,
              canonEntries: Array.from({ length: 6 }, (_, i) => ({
                name: `拆解正典_${i + 1}`,
                domain: 'rule',
                payload: {
                  description:
                    `这是第${i + 1}条极其详尽的正史考据与世界机制说明，用来压满两千字以上前缀验证不会被二次硬裁回1200字。`.repeat(
                      3,
                    ),
                },
              })),
              reports: [],
            },
          };
        },
      }),
    );

    try {
      const node = createBriefCompilerNode();
      const res = await node.run({
        run: makeRun(
          {
            chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '夜班便利店异常规则切入' } },
            scene_graph: {
              nodes: [makeScene({ id: 's-1', episodeId: 'ep-1', storyTime: 1, assetRefs: ['c1'] })],
              edges: [],
              lines: [],
              art_overrides: [],
              version: 0,
              updatedBy: 'agent',
            },
            episode_outlines: [
              episodeOutlineSchema.parse({ id: 'ep-1', index: 0, title: '夜班守则' }),
            ],
            creative_brief: { genre_tags: ['规则怪谈'] },
            asset_cards: [{ id: 'c1', type: 'character', name: '林昼' }],
            canonical_visual_evidence: {
              version: 1,
              projectId: 'proj-w10',
              mode: 'text_anchor_fallback',
              scopesIncluded: ['character'],
              asOfHorizon: null,
              asOfStoryTime: '0',
              viewpointCharacterId: null,
              images: [
                {
                  assetId: 'vis-1',
                  sha256: 'a'.repeat(64),
                  scope: 'character',
                  subjectId: 'c1',
                  subjectName: '林昼',
                  slot: 'portrait',
                  disguiseRedacted: false,
                  asOfStoryTime: '0',
                  visualSummaryAnchor: '左眼角有淡青疤痕，常穿洗白灰蓝工装外套',
                },
              ],
              fallbackTextSummary: '视觉正典：林昼左眼角有淡青疤痕，常穿洗白灰蓝工装外套',
              totalEstimatedTokens: 120,
              omittedCount: 0,
              spoilerFirewallApplied: true,
            },
          },
          dir,
        ),
        requirement: '',
      });

      const brief = res.artifact as { preloadedSections?: { canonAndTerms?: string } };
      const canon = brief.preloadedSections?.canonAndTerms ?? '';
      expect(canon.length).toBeGreaterThan(1200);
      expect(canon.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.canonAndTerms);
      expect(canon).toContain('核准技法_1');
      expect(canon).toContain('拆解正典_1');
      expect(canon).toContain('rule-horror-time-loop');
      expect(canon).toContain('左眼角有淡青疤痕');
    } finally {
      if (prevCraftTerms) registry.register(prevCraftTerms);
      if (prevDeconCanon) registry.register(prevDeconCanon);
    }
  });

  it('S2-P1-3: curves / atlas / feedbackAndMemory 在前序条目满载时均保住尾部高危约束', () => {
    // 1) composeWithProtectedTail 保底 PlotRuler 标尺
    const bulkyCurvesHead = '【三曲线本章目标切片】\n' + '情绪与节奏与成长曲线详单。'.repeat(160);
    const rulerTail =
      '【节奏分布标尺】压弹比[min=0.25, p25=0.40, p75=0.65, max=0.80] 变奏=允许长铺垫';
    const mergedCurves = composeWithProtectedTail(
      bulkyCurvesHead,
      [rulerTail],
      PRELOAD_BLOCK_CHAR_QUOTAS.curves,
    );
    expect(mergedCurves.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.curves);
    expect(mergedCurves).toContain('节奏分布标尺');
    expect(mergedCurves).toContain('允许长铺垫');

    // 2) summarizeAtlasWorkspace 多地点+多路线+雷达满载时保住【空间迷雾红线】
    const atlasRes = summarizeAtlasWorkspace(
      {
        version: 1,
        revision: 3,
        maps: [{ id: 'm1', title: '北境大地图', kind: 'region', width: 1000, height: 1000 }],
        objects: [
          {
            id: 'loc-1',
            mapId: 'm1',
            title: '盐司主衙大堂',
            kind: 'building',
            linkedAssetCardId: 'l1',
            description:
              '潮湿冷肃的石砖大堂，四周环列铁皮档案柜与官印案台，终年弥漫陈旧盐霜气味。'.repeat(3),
            storyState: '昨夜偏厅起火后西侧回廊封锁，仅余正门通行。',
          },
          {
            id: 'loc-2',
            mapId: 'm1',
            title: '地下秘密盐窖密道',
            kind: 'room',
            visibility: 'secret_author_only',
            description: '仅作者可见的秘密通道',
          },
        ] as any,
        routes: [
          {
            id: 'r1',
            mapId: 'm1',
            fromObjectId: 'loc-1',
            toObjectId: 'loc-2',
            kind: 'secret_passage',
            direction: 'bidirectional',
            status: 'open',
            travelTimeText: '5分钟',
          },
        ] as any,
      } as any,
      [makeScene({ id: 's1', episodeId: 'ep1', storyTime: 10, assetRefs: ['l1', 'c1'] })],
      [
        { id: 'l1', type: 'location', name: '盐司主衙大堂', summary: '重兵把守'.repeat(20) } as any,
        { id: 'c1', type: 'character', name: '沈砚' } as any,
      ],
      ['l1', 'c1'],
      {
        readContext: {
          h: { kind: 'bounded', chapterId: 'ch1', episodeId: 'ep1' },
          t: { kind: 'known', storyTime: 10 },
          pov: { kind: 'character', characterId: 'c1' },
        } as any,
      },
    );
    expect(atlasRes.hasActiveAtlas).toBe(true);
    expect((atlasRes.summaryText ?? '').length).toBeLessThanOrEqual(
      PRELOAD_BLOCK_CHAR_QUOTAS.atlas,
    );
    if (atlasRes.fogBoundaries && atlasRes.fogBoundaries.length > 0) {
      expect(atlasRes.summaryText).toContain('【空间迷雾红线】');
    }

    // 3) buildFeedbackAndMemoryPreloadSection 满载时保住历史扣分与故事记忆锚点
    const fb = buildFeedbackAndMemoryPreloadSection({
      duePromises: Array.from({ length: 6 }, (_, i) => ({
        id: `p-${i}`,
        title: `到期重磅伏笔_${i}`,
        summary:
          `这是非常长的伏笔详情说明，用于压满到期伏笔区域并测试尾部扣分是否会被裁空_${i}。`.repeat(
            2,
          ),
        deadlineEpisodeId: 'ep-8',
        beats: [],
      })) as any,
      cadenceRenewalReminders: Array.from({ length: 5 }, (_, i) =>
        `续草周期提醒第${i}项需要持续维持读者期待感避免断档`.repeat(2),
      ),
      longAbsentReminders: Array.from({ length: 5 }, (_, i) =>
        `长期未出场核心配角_${i}已超过十二章未露面建议适时客串`.repeat(2),
      ),
      feedbackDeductions: ['近章高频扣分：禁用旁白直接替读者总结情绪'],
      storyMemoryNotes: ['故事记忆铁锚：主角左手虎口仍有旧疤'],
    });
    expect(fb).toBeDefined();
    expect(fb!.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.feedbackAndMemory);
    expect(fb).toContain('近章高频扣分：禁用旁白直接替读者总结情绪');
    expect(fb).toContain('故事记忆铁锚：主角左手虎口仍有旧疤');
  });
});

describe('Wave 10 Line 2 — S2-P0-3: worldSimulationSheet.summaryText 优先级保尾与改稿不致盲', () => {
  it('在场角色状态超长压满时，summaryText 仍完整保住禁忌红线、幕后暗流与活棋手潜台词', () => {
    const heavyCards: AssetCard[] = Array.from({ length: 5 }, (_, i) => ({
      id: `c-${i}`,
      type: 'character',
      name: `角${i}`,
      characterTier: i === 0 ? 'S' : 'A',
      summary: `极长的角色设定基线与状态记录_${i}。`.repeat(12),
    })) as any;
    const result = compileWorldSimulationGate({
      episodeId: 'ep-8',
      isColdStartFirstChapter: false,
      chapterScenes: [
        makeScene({
          id: 's-8',
          episodeId: 'ep-8',
          storyTime: 80,
          assetRefs: heavyCards.map((c) => c.id),
        }),
      ],
      brief: {
        goal: '朝堂对峙',
        doNotWrite: '绝对禁止主角在第三幕前暴露前朝血脉',
        mustHide: '密折真印藏于香炉底座',
      },
      assetCards: heavyCards,
      taboos: ['绝不出现机械降神解围'],
      userConstraints: ['保持克制冷峻文风'],
      duePromises: [
        { id: 'pr-1', title: '失踪半块虎符', summary: '必须在本章亮出半块虎符真伪', beats: [] },
      ] as any,
      amendmentOverlay: Array.from({ length: 6 }, (_, i) => ({
        subjectId: `c-${i % 5}`,
        axis: 'physical',
        summary: `叠加世界状态修正第${i}条：携带沉重铁匣与暗伤未愈且处于监视状态`.repeat(3),
      })),
      precomputedUndercurrentCollisions: [
        {
          id: 'uc-1',
          sourceKind: 'faction_clock',
          sourceLabel: '盐司暗桩',
          whatIsHappeningOffstage: '城南渡口私盐船正趁夜换旗出港',
          howItMayCollideWithScene: '官差中途递来急报打断盘问',
          urgency: 'imminent',
        } as any,
      ],
      precomputedSceneAgendaSubtexts: [
        {
          actorId: 'c-0',
          actorName: '角0',
          tier: 'S',
          publicStance: '装作对账册一无所知',
          privateScheme: '借对方急于灭口引出幕后盐政主使',
          cognitiveBlindSpots: ['未知渡口已换旗'],
        } as any,
      ],
    });

    const summary = result.worldSimulationSheet?.summaryText ?? '';
    expect(summary.length).toBeGreaterThan(0);
    expect(summary.length).toBeLessThanOrEqual(PRELOAD_BLOCK_CHAR_QUOTAS.worldSimulationSheet);
    expect(summary).toContain('【到期伏笔与禁忌红线】');
    expect(summary).toContain('绝对禁止主角在第三幕前暴露前朝血脉');
    expect(summary).toContain('失踪半块虎符');
    expect(summary).toContain('【幕后暗流与将抵涟漪（可选碰撞钩子）】');
    expect(summary).toContain('城南渡口私盐船正趁夜换旗出港');
    expect(summary).toContain('【在场活棋手明暗潜台词】');
    expect(summary).toContain('借对方急于灭口引出幕后盐政主使');

    // 兜底校验：手工截断的旧 summaryText 经 formatWorldSimulationSheetForRevision 仍补回关键红线
    const legacyTruncated: WorldSimulationSheet = {
      promiseAndTabooLines: ['绝对禁忌：不得提前揭晓凶手身份'],
      summaryText: '【在场角色物理/持物/状态基线】\n- 角0：状态被截断…',
    };
    const recovered = formatWorldSimulationSheetForRevision(legacyTruncated);
    expect(recovered).toContain('绝对禁忌：不得提前揭晓凶手身份');

    // composePrioritySections 纯函数边界校验
    const composed = composePrioritySections(
      [
        { text: '普通前缀'.repeat(300), priority: 'normal' },
        { text: '【关键红线】严禁剧透底牌', priority: 'critical', minBudget: 200 },
      ],
      400,
    );
    expect(composed.length).toBeLessThanOrEqual(400);
    expect(composed).toContain('【关键红线】严禁剧透底牌');
  });
});

describe('Wave 10 Line 2 — S2-P1-1 & S4-P1-3: Director 执导上下文对齐与 discussion 态决策拦截', () => {
  it('Director 接收 M:N 合章场景、排除废弃决策保留 reason、注入空间暗流与写作硬规，且 discussion 态禁调 story_decisions_update', async () => {
    const prompt = await loadAgentPrompt('director-agent');
    expect(prompt.userTemplate).toContain('{{spatialAndWorldSimContext}}');
    expect(prompt.userTemplate).toContain('{{writingRulesAndContract}}');

    const dir = makeTempDir('w10-director-');
    const settingsDir = path.join(dir, 'settings');
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      path.join(settingsDir, 'writing-rules.json'),
      JSON.stringify(
        createDefaultWritingRulesConfig({ bookDistributionProfile: 'public_serialized' }),
      ),
      'utf-8',
    );

    const session = createSession({
      agentName: 'leader',
      projectPath: dir,
      permissionMode: 'discussion',
    });
    let capturedVars: Record<string, string> = {};
    const decisionToolSpy = vi.fn(async () => ({
      title: 'ok',
      output: 'ok',
      metadata: { applied: true },
    }));
    const prevDecisionTool = registry.get('story_decisions_update');
    registry.register(
      defineTool({
        id: 'story_decisions_update',
        description: 'test spy',
        parameters: z.object({}).passthrough(),
        execute: decisionToolSpy,
      }),
    );

    try {
      const sg: SceneGraph = {
        nodes: [
          makeScene({ id: 's-ep1', title: '城门暗哨', episodeId: 'ep-1', storyTime: 10 }),
          makeScene({
            id: 's-ep2',
            title: '夜渡盐河',
            episodeId: 'ep-2',
            storyTime: 20,
            spatialTransition: 'montage_skip',
          } as any),
        ],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 0,
        updatedBy: 'agent',
      };
      const result = await dispatchDirectorAndAuthorInfoRelease(
        'ep-1',
        { goal: '合章完成潜入与渡河' },
        {
          scene_graph: sg,
          creative_brief: { commitments: ['硬核推理公平性'], taboos: ['禁止主角无端降智'] },
          world_setting: { world_constitution: ['盐铁官营严禁私运'] },
          previous_chapter_tail: '上一章尾声：城门钟声三响，黑衣人隐入长街雾色。',
          world_sim_v2_undercurrent_collisions: [
            {
              id: 'uc-1',
              sourceKind: 'faction_clock',
              sourceLabel: '巡城司',
              whatIsHappeningOffstage: '提早一炷香封锁南门',
              howItMayCollideWithScene: '迫使主角改道水路',
              urgency: 'imminent',
            },
          ],
          story_decisions: [
            {
              id: 'dec-active',
              summary: '主角暂不亮明身份',
              reason: '保留长线悬念',
              risk: '节奏偏慢',
              status: 'decided',
              source: 'director',
              createdAt: '2026-11-28T00:00:00Z',
            },
            {
              id: 'dec-old',
              summary: '已废弃旧路线',
              reason: '旧草案',
              risk: '无',
              status: 'superseded',
              source: 'director',
              createdAt: '2026-11-01T00:00:00Z',
            },
            {
              id: 'dec-drop',
              summary: '已丢弃路线',
              reason: '放弃',
              risk: '无',
              status: 'dropped',
              source: 'director',
              createdAt: '2026-11-02T00:00:00Z',
            },
          ],
        },
        {
          sessionId: session.id,
          projectPath: dir,
          abort: new AbortController().signal,
          skillExecutor: {
            runAgentWithExplicitSystem: async (_sid, _agent, vars) => {
              capturedVars = vars;
              return {
                content: JSON.stringify({
                  entries: [],
                  emotionPoints: [],
                  emotionTarget: { emotion: '紧张' },
                  atomicEditProposals: [],
                  storyDecisions: [
                    {
                      id: 'dec-new-director',
                      summary: '新增伏笔分叉',
                      reason: '测试讨论态阻断',
                      alternatives: ['维持原线'],
                      risk: '中',
                      status: 'open',
                      landingState: '下一章验证',
                    },
                  ],
                }),
              };
            },
          },
        } as any,
        false,
        [
          episodeOutlineSchema.parse({ id: 'ep-1', index: 0, title: '第一集' }),
          episodeOutlineSchema.parse({ id: 'ep-2', index: 1, title: '第二集' }),
        ],
        ['ep-1', 'ep-2'],
      );

      // M:N 合章两场均进入 Director chapterScenes
      expect(capturedVars.chapterScenes).toContain('s-ep1');
      expect(capturedVars.chapterScenes).toContain('s-ep2');
      expect(capturedVars.chapterScenes).toContain('spatialTransition=montage_skip');
      // 废弃决策被排除且保留活跃决策 reason
      expect(capturedVars.existingDecisions).toContain('dec-active');
      expect(capturedVars.existingDecisions).toContain('保留长线悬念');
      expect(capturedVars.existingDecisions).not.toContain('dec-old');
      expect(capturedVars.existingDecisions).not.toContain('dec-drop');
      // 空间暗流与写作硬规已注入
      expect(capturedVars.spatialAndWorldSimContext).toContain('提早一炷香封锁南门');
      expect(capturedVars.writingRulesAndContract).toContain('public_serialized');
      expect(capturedVars.writingRulesAndContract).toContain('禁止主角无端降智');
      expect(capturedVars.writingRulesAndContract).toContain('黑衣人隐入长街雾色');
      // S4-P1-3：discussion 态不调用 story_decisions_update，返回文字建议
      expect(decisionToolSpy).not.toHaveBeenCalled();
      expect(result?.decisionNote).toContain('discussion 档只呈现不落盘');
    } finally {
      if (prevDecisionTool) registry.register(prevDecisionTool);
    }
  });
});

describe('Wave 10 Line 2 — S2-P1-2 & S1-P0-5 & S1-P1-1: CompactChain 结算闭环、双轨 loadStorySyncContext 与别名统一', () => {
  it('S1-P0-5: loadStorySyncContext 默认 Fail-Closed 隔离成人卡/关系/Schema/系统表，00000 沙盒强禁 allowAdult', async () => {
    const dir = makeTempDir('w10-story-sync-');
    writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify({
        name: '双轨测试书',
        asset_cards: [
          { id: 'c-pub', type: 'character', name: '公开主角' },
          { id: 'c-adult', type: 'character', name: '隐藏成人角', adultOnly: true },
        ],
        relationship_graph: {
          version: 1,
          updatedBy: 'author',
          nodes: [
            {
              id: 'n-pub',
              assetCardId: 'c-pub',
              label: '公开主角',
              type: 'character',
              locked: false,
            },
            {
              id: 'n-adult',
              assetCardId: 'c-adult',
              label: '隐藏成人角',
              type: 'character',
              locked: false,
            },
          ],
          edges: [
            {
              id: 'e-adult',
              from: 'n-pub',
              to: 'n-adult',
              relationType: 'custom',
              label: '隐秘关系',
              actuality: 'established',
              direction: 'directed',
              sourceRefs: [],
              locked: false,
            },
          ],
        },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '公开第一章' },
          { id: 'ep-x', index: 1, title: '成人里章', distributionMode: 'internal_unlocked' },
        ],
      }),
      'utf-8',
    );
    mkdirSync(path.join(dir, '.closure', 'setting'), { recursive: true });
    writeFileSync(
      path.join(dir, '.closure', 'setting', 'card-schema.yaml'),
      yaml.stringify({
        customCategories: [
          { id: 'cat-pub', label: '门派' },
          { id: 'cat-adult', label: '禁忌分类', adultOnly: true },
        ],
      }),
      'utf-8',
    );
    mkdirSync(path.join(dir, '.closure', 'world'), { recursive: true });
    writeFileSync(
      path.join(dir, '.closure', 'world', 'custom-tables.json'),
      JSON.stringify({
        tables: [
          {
            id: 't-pub',
            name: '声望表',
            mode: 'numeric',
            columns: [{ key: 'rep', label: '声望', type: 'number' }],
          },
          { id: 't-adult', name: '成人密表', mode: 'numeric', adultOnly: true, columns: [] },
        ],
      }),
      'utf-8',
    );

    const pubCtx = await loadStorySyncContext(dir, 'ep-1');
    expect(pubCtx).not.toBeNull();
    expect((pubCtx!.assetCards as any[]).map((c) => c.id)).toEqual(['c-pub']);
    expect((pubCtx!.relationshipGraph as any).nodes.map((n: any) => n.id)).toEqual(['n-pub']);
    expect((pubCtx!.relationshipGraph as any).edges).toHaveLength(0);
    expect((pubCtx!.episodeOutlines as any[]).map((e) => e.id)).toEqual(['ep-1']);
    expect((pubCtx!.cardSchema as any).customCategories.map((c: any) => c.id)).toEqual(['cat-pub']);
    expect((pubCtx!.customWorldTables as any[]).map((t) => t.id)).toEqual(['t-pub']);

    const adultCtx = await loadStorySyncContext(dir, 'ep-x', { allowAdult: true });
    expect((adultCtx!.assetCards as any[]).map((c) => c.id)).toEqual(['c-pub', 'c-adult']);

    // 00000 沙盒路径即使显式传 allowAdult: true 也强拒成人内容
    const sandboxRoot = makeTempDir('w10-sandbox-');
    const sandboxProject = path.join(sandboxRoot, '00000');
    mkdirSync(sandboxProject, { recursive: true });
    writeFileSync(
      path.join(sandboxProject, 'project.yaml'),
      yaml.stringify({
        asset_cards: [
          { id: 'c-pub', type: 'character', name: '公开角' },
          { id: 'c-adult', type: 'character', name: '成人角', adultOnly: true },
        ],
      }),
      'utf-8',
    );
    const sandboxCtx = await loadStorySyncContext(sandboxProject, 'ep-1', { allowAdult: true });
    expect((sandboxCtx!.assetCards as any[]).map((c) => c.id)).toEqual(['c-pub']);
  });

  it('S1-P1-1: collectAssetCardAliases 与 buildCompactStorySyncTopLevelArtifact 统一识别 basics.aliases / identity.aliases / masqueradeIdentities', () => {
    const card: any = {
      id: 'char-linye',
      type: 'character',
      name: '林夜',
      basics: { aliases: ['阿夜'], shortName: '夜哥' },
      identity: { aliases: ['墨影'] },
      masqueradeIdentities: [{ alias: '白衣账房' }],
    };
    const aliases = collectAssetCardAliases(card);
    expect(aliases).toEqual(expect.arrayContaining(['阿夜', '夜哥', '墨影', '白衣账房']));

    const synced = buildCompactStorySyncTopLevelArtifact({
      runId: 'run-alias',
      fallbackTitle: '第2章',
      existingAssetCards: [card],
      rawStorySync: {
        summary: '阿夜与陌生人密谈',
        entityCandidates: [{ name: '阿夜', type: 'character', summary: '新增潜伏线索' }],
        relationshipChanges: [
          { from: '白衣账房', to: '新角色甲', relation: 'rival', changeSummary: '初次试探' },
        ],
      },
    });
    const patches = synced.patches as Array<{ field: string; data: any }>;
    const cardPatch = patches.find((p) => p.field === 'asset_cards');
    // 命中既有 char-linye，严禁新建重复卡
    expect(cardPatch?.data.id).toBe('char-linye');
    const graphPatch = patches.find((p) => p.field === 'relationship_graph');
    const linyeNodes = (graphPatch?.data.nodes as Array<{ assetCardId: string }>).filter(
      (n) => n.assetCardId === 'char-linye',
    );
    expect(linyeNodes).toHaveLength(1);
  });

  it('S2-P1-2: 单主干 compact_budgeted 复用 brief-reviewer/completeness-verify，且 post-write-extract 注入实体/伏笔表 + post-write-settle 完成四路结算', async () => {
    // 1) 单主干规划环在 compact_budgeted 下于 brief-reviewer revise 时触发重编，且共享 multi-review-agent + completeness-verify-node
    let compileRuns = 0;
    let reviewRuns = 0;
    const stdCompact = createStandardChapterChainNodes(
      vi.fn(async () => ({ content: '{}', finishReason: 'stop' })),
      undefined,
      {
        id: 'sess-w10',
        agentName: 'chapter-chain',
        projectPath: '/tmp/w10-proj',
        status: 'idle',
        messages: [],
        children: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { postWriteMode: 'compact_budgeted' },
    );
    expect(stdCompact.chain.map((n) => n.id)).toContain('brief-compiler-node');
    expect(stdCompact.chain.map((n) => n.id)).toContain('brief-reviewer-node');
    expect(stdCompact.chain.map((n) => n.id)).toContain('multi-review-agent');
    expect(stdCompact.chain.map((n) => n.id)).toContain('completeness-verify-node');
    expect(stdCompact.loops).toEqual(CHAPTER_CHAIN_LOOPS);

    const planAndReviewChain = stdCompact.chain
      .filter((def) =>
        [
          'brief-compiler-node',
          'brief-reviewer-node',
          'multi-review-agent',
          'completeness-verify-node',
        ].includes(def.id),
      )
      .map((def) => ({
        ...def,
        node: {
          contract: null,
          async run() {
            if (def.id === 'brief-compiler-node') {
              compileRuns++;
              return { stateKey: 'chapter_brief', artifact: { goal: `compiled-${compileRuns}` } };
            }
            if (def.id === 'brief-reviewer-node') {
              reviewRuns++;
              return {
                stateKey: 'plan_review',
                artifact:
                  reviewRuns === 1
                    ? { verdict: 'revise', findings: [{ dimension: 'plot' }] }
                    : { verdict: 'pass', findings: [] },
              };
            }
            if (def.id === 'multi-review-agent') {
              return { stateKey: 'review.latest', artifact: { findings: [] } };
            }
            return { stateKey: 'completeness_verify_result', artifact: { ok: true } };
          },
        },
      }));
    const snap = await runChain(
      {
        chain: planAndReviewChain,
        loops: [CHAPTER_CHAIN_LOOPS[0]!],
        requirement: '测试单主干重编与审校节点',
        initialArtifacts: {},
      },
      {
        signal: new AbortController().signal,
        sessionContext: { projectPath: '/tmp/w10-proj', sessionId: 'sess-w10' },
      },
    );
    expect(compileRuns).toBe(2);
    expect(snap.artifacts['plan_review']).toBeDefined();
    expect(snap.artifacts['review.latest']).toBeDefined();
    expect(snap.artifacts['completeness_verify_result']).toBeDefined();

    // 3) post-write-extract 注入实体/伏笔表 + post-write-settle 调 promise/summary/feedback 并写 mention_ledger_rows
    const dir = makeTempDir('w10-compact-settle-');
    const promiseSpy = vi.fn(async () => ({
      title: 'ok',
      output: 'ok',
      metadata: { ok: true, applied: true },
    }));
    const summarySpy = vi.fn(async () => ({ title: 'ok', output: 'ok', metadata: { ok: true } }));
    const feedbackSpy = vi.fn(async () => ({ title: 'ok', output: 'ok', metadata: { ok: true } }));

    const prevPromise = registry.get('promise_ledger_update');
    const prevSummary = registry.get('materialize_chapter_summary');
    const prevFeedback = registry.get('feedback_ledger_write');

    registry.register(
      defineTool({
        id: 'promise_ledger_update',
        description: 'p',
        parameters: z.object({}).passthrough(),
        execute: promiseSpy,
      }),
    );
    registry.register(
      defineTool({
        id: 'materialize_chapter_summary',
        description: 's',
        parameters: z.object({}).passthrough(),
        execute: summarySpy,
      }),
    );
    registry.register(
      defineTool({
        id: 'feedback_ledger_write',
        description: 'f',
        parameters: z.object({}).passthrough(),
        execute: feedbackSpy,
      }),
    );
    let invSeq = 0;
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      beginInvocation: () => ({ status: 'started', invocationId: `inv-compact-test-${++invSeq}` }),
      recordEffectIntent: () => undefined,
      settleEffect: () => undefined,
      readInvocation: ({ invocationId }) => ({ invocationId, state: 'confirmed' }) as any,
    });

    try {
      let seenUserPrompt = '';
      const [extractDef, settleDef] = buildCompactPostWriteNodes({
        projectPath: dir,
        sessionId: 'sess-compact',
        llmDeps: {
          generate: async (messages) => {
            seenUserPrompt = typeof messages[0]?.content === 'string' ? messages[0].content : '';
            return {
              content: JSON.stringify({
                storyTime: 12,
                title: '第二章',
                synopsis: '阿夜交出半块虎符',
                worldPatches: [],
                foreshadowDeltas: [
                  { action: 'advance', label: '失踪虎符', detail: '确认半块在盐司' },
                ],
                emotionDelta: { summary: '交付虎符，气氛紧绷' },
                timelineEvents: [],
                entityCandidates: [],
                relationshipChanges: [],
                end: true,
              }),
              finishReason: 'stop',
            };
          },
        },
      });
      const compactRun = makeRun(
        {
          chapter_brief_input: { episodeId: 'ep-2', brief: { goal: '推进虎符线' } },
          'draft.initial': {
            chapterId: 'ch-2',
            title: '第二章',
            text: '阿夜推开门，将半块虎符拍在案上。',
          },
          asset_cards: [
            { id: 'char-linye', type: 'character', name: '林夜', basics: { aliases: ['阿夜'] } },
            { id: 'char-secret', type: 'character', name: '成人角色', adultOnly: true },
          ],
          promise_registry: {
            promises: [{ id: 'pr-tiger', title: '失踪虎符', summary: '寻回虎符', beats: [] }],
          },
          'review.latest': { findings: [{ severity: 'warn', msg: '节奏略快' }] },
        },
        dir,
      );

      const exRes = await extractDef!.node.run({ run: compactRun, requirement: '' });
      compactRun.artifacts[exRes.stateKey] = exRes.artifact;
      expect(seenUserPrompt).toContain('char-linye');
      expect(seenUserPrompt).toContain('pr-tiger');
      expect(seenUserPrompt).not.toContain('char-secret');

      const stRes = await settleDef!.node.run({ run: compactRun, requirement: '' });
      const report = stRes.artifact as { settlementSummary?: Record<string, any> };
      expect(promiseSpy).toHaveBeenCalledTimes(1);
      expect(summarySpy).toHaveBeenCalledTimes(1);
      expect(feedbackSpy).toHaveBeenCalledTimes(2);
      expect(feedbackSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          episodeId: 'ep-2',
          artifactKey: 'review.latest',
        }),
        expect.anything(),
      );
      expect(feedbackSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          episodeId: 'ep-2',
          artifactKey: 'emotion_verify_result',
        }),
        expect.anything(),
      );
      expect(report.settlementSummary?.promiseLedger?.applied).toBe(true);
      expect(report.settlementSummary?.chapterSummary?.materialized).toBe(true);
      expect(report.settlementSummary?.feedbackLedger).toBeDefined();
      expect(compactRun.artifacts['mention_ledger_rows']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entityId: 'char-linye', presence: 'present' }),
        ]),
      );
    } finally {
      __clearGatewayServicesForTest();
      if (prevPromise) registry.register(prevPromise);
      if (prevSummary) registry.register(prevSummary);
      if (prevFeedback) registry.register(prevFeedback);
    }
  });
});

describe('Wave 10 Line 2 — S2-P1-6 & S1-P0-6 & S3-P1-2: 批写前章尾段解耦、沙盒/权限守卫与 timeQuery 对齐', () => {
  it('S2-P1-6: 无 settings/writing-rules.json 时仍装配 previous_chapter_tail，且 batch_status 提醒未落盘 story-sync 草稿', async () => {
    const dir = makeTempDir('w10-batch-cont-');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(dir, 'chapters', 'ch-1.md'),
      '---\nid: ch-1\norder: 1\n---\n# 第一章\n夜色如墨，沈砚合上账册，听见门外急促的马蹄声由远及近。',
      'utf-8',
    );
    writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify({
        name: '轻装冷启动项目',
        novel: { chapters: [{ id: 'ch-1', title: '第一章', file: 'chapters/ch-1.md', order: 1 }] },
        scene_graph: {
          nodes: [
            makeScene({ id: 's-1', episodeId: 'ep-1', storyTime: 1 }),
            makeScene({ id: 's-2', episodeId: 'ep-2', storyTime: 2 }),
          ],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 0,
          updatedBy: 'author',
        },
        episode_outlines: [
          { id: 'ep-1', index: 0, title: '第一章' },
          { id: 'ep-2', index: 1, title: '第二章' },
        ],
      }),
      'utf-8',
    );

    const artifacts: Record<string, unknown> = {
      novel_chapters: [{ id: 'ch-1', title: '第一章', file: 'chapters/ch-1.md', order: 1 }],
    };
    const res = applyDualTrackCanonIsolationToArtifacts({
      projectPath: dir,
      episodeId: 'ep-2',
      chapterId: 'ch-2',
      initialArtifacts: artifacts,
    });
    expect(res).not.toBeNull();
    expect(String(artifacts['previous_chapter_tail'] ?? '')).toContain('急促的马蹄声');

    // pending story-sync 草稿提醒
    const session = createSession({
      agentName: 'leader',
      projectPath: dir,
      permissionMode: 'auto',
    });
    saveBatchRuns(dir, [
      {
        batchId: 'batch-1',
        createdAt: Date.now(),
        orderedSceneIds: ['s-1', 's-2'],
        doneSceneIds: ['s-1'],
        gear: 'smart',
        status: 'running',
        chapterMap: { 's-1': 'ch-1', 's-2': 'ch-2' },
        sessionId: session.id,
      },
    ]);
    recordPendingStorySyncDraftNotice(dir, {
      episodeId: 'ep-1',
      chapterId: 'ch-1',
      runId: 'run-1',
      patchCount: 11,
      reason: '超过单次 8 条的既有落盘上限',
      recordedAt: Date.now(),
    });
    const st = await batchStatusTool.execute(
      {},
      { sessionId: session.id, projectPath: dir, abort: new AbortController().signal },
    );
    expect(st.output).toContain('未落盘的 story-sync 草稿');
    expect((st.metadata as any)?.pendingStorySyncDrafts).toHaveLength(1);

    clearPendingStorySyncDraftNotice(dir, 'ep-1', 'ch-1');
    const st2 = await batchStatusTool.execute(
      {},
      { sessionId: session.id, projectPath: dir, abort: new AbortController().signal },
    );
    expect(st2.output).not.toContain('未落盘的 story-sync 草稿');
  });

  it('S1-P0-6: 00000 沙盒与 readonly/discussion 模式下拦截 batch 写操作与 saveBatchRuns', async () => {
    const sandboxRoot = makeTempDir('w10-sb-batch-');
    const sandboxProject = path.join(sandboxRoot, '00000');
    mkdirSync(sandboxProject, { recursive: true });
    expect(() =>
      saveBatchRuns(sandboxProject, [
        {
          batchId: 'b-sb',
          createdAt: Date.now(),
          orderedSceneIds: ['s-1'],
          doneSceneIds: [],
          gear: 'smart',
          status: 'running',
          chapterMap: { 's-1': 'ch-1' },
        },
      ]),
    ).toThrow(/showcase sandbox/i);

    const sbSession = createSession({
      agentName: 'leader',
      projectPath: sandboxProject,
      permissionMode: 'auto',
    });
    const sbCtx = {
      sessionId: sbSession.id,
      projectPath: sandboxProject,
      abort: new AbortController().signal,
    };
    const startSb = await startBatchTool.execute({ sceneIds: ['s-1'] }, sbCtx);
    expect((startSb.metadata as any)?.ok).toBe(false);
    const endSb = await endBatchTool.execute({ outcome: 'done' }, sbCtx);
    expect((endSb.metadata as any)?.ok).toBe(false);
    const gearSb = await setParticipationGearTool.execute({ gear: 'steer' }, sbCtx);
    expect((gearSb.metadata as any)?.ok).toBe(false);
    expect(existsSync(path.join(sandboxProject, '.closure', 'batches.json'))).toBe(false);

    // readonly / discussion 模式下拒绝 end_batch 与 set_participation_gear
    const normalDir = makeTempDir('w10-ro-batch-');
    const roSession = createSession({
      agentName: 'leader',
      projectPath: normalDir,
      permissionMode: 'readonly',
    });
    const roCtx = {
      sessionId: roSession.id,
      projectPath: normalDir,
      abort: new AbortController().signal,
    };
    const endRo = await endBatchTool.execute({ outcome: 'done' }, roCtx);
    expect((endRo.metadata as any)?.ok).toBe(false);
    const gearRo = await setParticipationGearTool.execute({ gear: 'hands_off' }, roCtx);
    expect((gearRo.metadata as any)?.ok).toBe(false);
  });

  it('S3-P1-2: inspectPlotInputSchema 保留顶层 timeQuery 并原样透传至 scene_graph_read', async () => {
    const sampleTimeQuery = {
      workId: 'work-main',
      query: { kind: 'resolve', target: { kind: 'scene', sceneId: 's-1' } },
    };
    const parsed = inspectPlotInputSchema.safeParse({
      mode: 'scene_graph',
      chapterTimeHorizon: true,
      timeQuery: sampleTimeQuery,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.timeQuery).toEqual(sampleTimeQuery);
    }

    let forwardedParams: Record<string, unknown> | undefined;
    const prevDelegate = registry.getInternalDelegate('scene_graph_read');
    registry.registerInternalDelegate(
      defineTool({
        id: 'scene_graph_read',
        description: 'spy',
        parameters: z.object({}).passthrough(),
        async execute(p) {
          forwardedParams = p as Record<string, unknown>;
          return { title: 'scene_graph_read', output: '{"ok":true}', metadata: { ok: true } };
        },
      }),
    );
    try {
      await inspectPlotTool.execute(
        { mode: 'scene_graph', chapterTimeHorizon: true, timeQuery: sampleTimeQuery },
        { sessionId: 'sess-tq', projectPath: process.cwd(), abort: new AbortController().signal },
      );
      expect(forwardedParams?.timeQuery).toEqual(sampleTimeQuery);
      expect(forwardedParams?.chapterTimeHorizon).toBe(true);
    } finally {
      if (prevDelegate) registry.registerInternalDelegate(prevDelegate);
    }
  });
});
