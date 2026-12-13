import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createAuthorGregorianCalendar,
  sceneNarrativeTimeSchema,
  structureOnlyProjection,
  type AssetCard,
  type EpisodeOutline,
  type PlanVsDraftAuditVerdict,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import {
  applyDirectorSceneBlueprintGate,
  classifyChapterSceneBlueprintTier,
  parseDirectorScenePlanDirectives,
  summarizeSceneForDirector,
} from '../src/tool/write-chapter';
import { compilePlotPoints, createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { createMultiReviewNode, type ReviewArtifact } from '../src/nodes/multi-review-node';
import {
  mergeDualReviewResults,
  SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY,
  SELF_REVISION_LESSONS_ARTIFACT_KEY,
  type ScreenwritingProseAuditResult,
} from '../src/nodes/screenwritingProseAuditor';
import { createStandardChapterChainNodes } from '../src/nodes/chapter-chain';
import { createFeedbackLedgerNode } from '../src/nodes/feedback-ledger-node';
import { buildCompactPostWriteNodes } from '../src/nodes/postWriteCompactPipeline';
import {
  registerPostWriteSelfEvolutionCallback,
  settleChapterProseAndEvolution,
} from '../src/nodes/postWriteEvolutionSettle';
import {
  selectCrossFamilyReviewModel,
  setTaskSlotResolver,
  YAML_AGENT_SLOT,
} from '../src/runtime/taskModelRouting';
import { compileSceneAgendaSubtexts } from '../src/nodes/world-sim-precheck';
import { seedActorAgendaClockFromCard } from '../src/worldSim/actorAgendaDriver';
import { computeLiteraryStylometrics } from '../src/lint/aiSlopSixDimDetector';
import { driftLedgerPath } from '../src/lint/proseStyleDriftLedger';
import { evaluateProseLightSourceIntentFitness } from '../src/prose/negativeMicroProbe';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { registry } from '../src/tool/registry';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setTaskSlotResolver(undefined);
  registerPostWriteSelfEvolutionCallback(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeSceneNode(overrides: Partial<SceneNode> & { id: string }): SceneNode {
  return {
    id: overrides.id,
    episodeId: overrides.episodeId ?? 'ep-1',
    title: overrides.title ?? '茶馆对峙',
    summary: overrides.summary ?? '林彻在雨夜茶馆试探掌柜底牌。',
    storyTime: overrides.storyTime ?? 1,
    storyTimeLabel: overrides.storyTimeLabel ?? '第一夜子时',
    presentationOrder: overrides.presentationOrder ?? { chapter: 0, pos: 0 },
    role: overrides.role ?? 'core-anchor',
    lineTags: overrides.lineTags ?? ['line-main'],
    outcomeType: overrides.outcomeType ?? '受挫',
    pacingRole: overrides.pacingRole ?? '推进',
    assetRefs: overrides.assetRefs ?? ['char-linche', 'char-zhanggui'],
    location_refs: overrides.location_refs ?? ['loc-teahouse'],
    ...overrides,
  };
}

function makeSceneGraph(
  nodes: SceneNode[],
  narrativeTime?: SceneGraph['narrativeTime'],
): SceneGraph {
  return {
    ...(narrativeTime ? { narrativeTime } : {}),
    nodes,
    edges: [],
    lines: [
      {
        id: 'line-main',
        name: '主线',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
}

describe('Wave 19B-2 Phase 1: Autonomous Tier 0/1/2 Scene Blueprint Gate + Bug D + WorldSim v2', () => {
  it('Bug D1: summarizeSceneForDirector includes summary, assetRefs, location_refs, lineTags, and craftBlueprint', () => {
    const node = makeSceneNode({
      id: 'sc-1',
      craftBlueprint: {
        authoredBy: 'author_discussion',
        weight: 'heavy_dramatize',
        goal: '逼出账本下落',
        obstacle: '掌柜借官差巡夜拖延',
        tacticShift: '改用假账反诈',
        polarity: { entry: '试探占优', turnPoint: '茶杯碎裂露破绽', exit: '反被锁定行踪' },
        staging: {
          stageTonePermit: '压抑冷雨',
          physicalBlockingProps: '缺口青瓷茶碗与湿伞',
          subtext: '表面问茶价，实则试探灭门夜证人',
        },
      },
    });
    const summary = summarizeSceneForDirector(node);
    expect(summary).toContain('summary=林彻在雨夜茶馆试探掌柜底牌');
    expect(summary).toContain('assetRefs=[char-linche,char-zhanggui]');
    expect(summary).toContain('location_refs=[loc-teahouse]');
    expect(summary).toContain('lineTags=[line-main]');
    expect(summary).toContain('goal=逼出账本下落');
    expect(summary).toContain('polarity=试探占优->茶杯碎裂露破绽->反被锁定行踪');
    expect(summary).toContain('subtext=表面问茶价，实则试探灭门夜证人');
  });

  it('Autonomous Tier 0 / Tier 1 / Tier 2 classification, sanitization & timePlanRef protection', async () => {
    // Tier 0: Author-locked blueprint with real bound narrativeTime & timePlanRef -> Director MUST NOT overwrite
    const workDomain = { workId: 'work-1', domainId: 'main', revision: '1' };
    const cal = createAuthorGregorianCalendar(workDomain, '1');
    const sampleNarrativeTime = sceneNarrativeTimeSchema.parse({
      workId: 'work-1',
      revision: 'rev-1',
      calendars: [cal],
      anchors: [
        {
          anchorId: 'anc-1',
          revision: '1',
          domain: workDomain,
          calendar: { calendarId: cal.calendarId, revision: cal.revision },
          value: { kind: 'exact', tick: '1000', quantum: '1' },
          original: { text: '第一夜子时', unit: 'hour', precision: 'subday' },
        },
      ],
      plans: [
        {
          planId: 'plan-anc-1',
          revision: '1',
          kind: 'point',
          at: { anchorId: 'anc-1', revision: '1' },
          original: { text: '第一夜子时', unit: 'hour', precision: 'subday' },
          provenance: { kind: 'author-plan' },
        },
      ],
    });
    const lockedNode = makeSceneNode({
      id: 'sc-locked',
      timePlanRef: { planId: 'plan-anc-1' },
      craftBlueprint: {
        authoredBy: 'manual_ui',
        goal: '作者亲定目标',
      },
    });
    const tier0Graph = makeSceneGraph([lockedNode], sampleNarrativeTime);
    const tier0Class = classifyChapterSceneBlueprintTier(tier0Graph, 'ep-1');
    expect(tier0Class.tier).toBe('tier0_author_locked');
    expect(tier0Class.authorLockedSceneIds).toEqual(['sc-locked']);
    const tier0Directives = parseDirectorScenePlanDirectives(
      JSON.stringify({
        scenePlanActions: [
          { op: 'update_scene', scene: { id: 'sc-locked', craftBlueprint: { goal: 'AI强改' } } },
        ],
      }),
      { classification: tier0Class, episodeId: 'ep-1', existingSceneGraph: tier0Graph },
    );
    expect(tier0Directives.scenePlanActions).toEqual([]);

    // Tier 1: Bare legacy scene alongside locked scene -> enriches ONLY bare scene, strips timePlanRef
    const bareNode = makeSceneNode({ id: 'sc-bare', presentationOrder: { chapter: 0, pos: 1 } });
    const tier1Graph = makeSceneGraph([lockedNode, bareNode], sampleNarrativeTime);
    const tier1Class = classifyChapterSceneBlueprintTier(tier1Graph, 'ep-1');
    expect(tier1Class.tier).toBe('tier1_legacy_enrich');
    expect(tier1Class.bareSceneIds).toEqual(['sc-bare']);
    const tier1Directives = parseDirectorScenePlanDirectives(
      JSON.stringify({
        scenePlanActions: [
          { op: 'update_scene', scene: { id: 'sc-locked', craftBlueprint: { goal: '越权篡改' } } },
          {
            op: 'update_scene',
            scene: {
              id: 'sc-bare',
              timePlanRef: { planId: 'plan-hack' },
              craftBlueprint: { goal: '补齐阻力', obstacle: '雨夜封锁' },
            },
          },
        ],
      }),
      { classification: tier1Class, episodeId: 'ep-1', existingSceneGraph: tier1Graph },
    );
    expect(tier1Directives.scenePlanActions).toHaveLength(1);
    const act1 = tier1Directives.scenePlanActions[0]!;
    expect(act1.op).toBe('update_scene');
    if (act1.op === 'update_scene') {
      expect(act1.scene.id).toBe('sc-bare');
      expect((act1.scene as Record<string, unknown>).timePlanRef).toBeUndefined();
      expect(act1.scene.craftBlueprint?.authoredBy).toBe('director_auto');
    }

    // Tier 2: 0 scenes -> breaks chapter into 2-4 real structured scenes, NEVER bypass prefix
    const emptyGraph = makeSceneGraph([]);
    const tier2Class = classifyChapterSceneBlueprintTier(emptyGraph, 'ep-2');
    expect(tier2Class.tier).toBe('tier2_autonomous_breakdown');
    const forbiddenPrefix = ['auto', 'ep', 'scene', '1'].join('-');
    const tier2Directives = parseDirectorScenePlanDirectives(
      JSON.stringify({
        scenePlanActions: [
          {
            op: 'add_scene',
            scene: {
              id: forbiddenPrefix,
              title: '夜入旧仓',
              summary: '主角潜入旧仓查账',
              craftBlueprint: { goal: '取回旧账', obstacle: '暗哨巡逻' },
            },
          },
          {
            op: 'add_scene',
            scene: {
              id: 'sc-ep2-real-2',
              title: '仓顶脱身',
              summary: '引火调虎离山',
              craftBlueprint: { goal: '脱身', obstacle: '屋瓦湿滑' },
            },
          },
        ],
        antiClicheBlacklist: ['眼中闪过一丝冷意'],
        sceneVoiceAndSensoryLens: { 'sc-ep2-real-2': { sensoryChannel: '潮湿瓦片与火烟味' } },
      }),
      {
        classification: tier2Class,
        episodeId: 'ep-2',
        episodeIndex: 1,
        existingSceneGraph: emptyGraph,
      },
    );
    expect(tier2Directives.scenePlanActions).toHaveLength(2);
    expect(tier2Directives.antiClicheBlacklist).toEqual(['眼中闪过一丝冷意']);
    for (const act of tier2Directives.scenePlanActions) {
      expect(act.op).toBe('add_scene');
      if (act.op === 'add_scene') {
        expect(act.scene.id.startsWith(['auto', 'ep', 'scene', ''].join('-'))).toBe(false);
        expect(act.scene.craftBlueprint?.authoredBy).toBe('director_auto');
      }
    }

    // Non-auto mode (`readonly`/`discussion`/`suggest`) emits transient proposal without touching disk
    const nonAutoRes = await applyDirectorSceneBlueprintGate({
      baseSceneGraph: emptyGraph,
      actions: tier2Directives.scenePlanActions,
      tier: 'tier2_autonomous_breakdown',
      episodeId: 'ep-2',
      autoApply: false,
      ctx: { sessionId: 's1', projectPath: '/tmp/fake', abort: new AbortController().signal },
    });
    expect(nonAutoRes.persisted).toBe(false);
    expect(nonAutoRes.proposal?.actions).toHaveLength(2);

    // Auto/Execution mode persists via scene_graph_update & passes assertScenePlanStateUnchanged
    const origTool = registry.get('scene_graph_update');
    const updatedGraph = makeSceneGraph(
      [
        lockedNode,
        makeSceneNode({
          id: 'sc-bare',
          presentationOrder: { chapter: 0, pos: 1 },
          craftBlueprint: { authoredBy: 'director_auto', goal: '补齐阻力', obstacle: '雨夜封锁' },
        }),
      ],
      sampleNarrativeTime,
    );
    registry.register({
      id: 'scene_graph_update',
      description: 'mock scene_graph_update',
      parameters: z.object({}).passthrough(),
      execute: async () => ({
        title: 'scene_graph_update',
        output: 'ok',
        metadata: { applied: true, data: updatedGraph },
      }),
    });
    try {
      const autoRes = await applyDirectorSceneBlueprintGate({
        baseSceneGraph: tier1Graph,
        actions: tier1Directives.scenePlanActions,
        tier: 'tier1_legacy_enrich',
        episodeId: 'ep-1',
        autoApply: true,
        ctx: { sessionId: 's1', projectPath: '/tmp/fake', abort: new AbortController().signal },
      });
      expect(autoRes.persisted).toBe(true);
      expect(
        autoRes.sceneGraphRefreshed?.nodes.find((n) => n.id === 'sc-locked')?.timePlanRef,
      ).toEqual({
        planId: 'plan-anc-1',
      });
    } finally {
      if (origTool) registry.register(origTool);
    }
  });

  it('Bug D2: compilePlotPoints & createBriefCompilerNode preserve all scene fields & compile Tier S/D contracts', async () => {
    const node = makeSceneNode({
      id: 'sc-1',
      spatialTransition: 'hard_cut',
      craftBlueprint: {
        authoredBy: 'author_discussion',
        weight: 'heavy_dramatize',
        goal: '夺回密信',
        obstacle: '封门暗锁',
        tacticShift: '借雷声掩盖撬锁声',
        polarity: { entry: '被动受困', turnPoint: '听出暗号真意', exit: '反客为主' },
        staging: { physicalBlockingProps: '铜钥匙与湿布', subtext: '嘴上认输，袖口藏针' },
      },
    });
    const graph = makeSceneGraph([node]);
    const episodes: EpisodeOutline[] = [
      {
        id: 'ep-1',
        index: 0,
        title: '雨夜茶馆',
        purpose: '立局并引出假账线索',
        core_event: '林彻与掌柜雨夜交锋',
        emotional_beats: ['试探', '绷紧', '反击'],
        pacing_beats: ['慢入', '急转'],
      },
    ];
    const plotPoints = compilePlotPoints(graph, 'ep-1', episodes, undefined);
    expect(plotPoints).toHaveLength(1);
    const pp = plotPoints[0]!;
    expect(pp.outcomeType).toBe('受挫');
    expect(pp.pacingRole).toBe('推进');
    expect(pp.role).toBe('core-anchor');
    expect(pp.assetRefs).toEqual(['char-linche', 'char-zhanggui']);
    expect(pp.location_refs).toEqual(['loc-teahouse']);
    expect(pp.spatialTransition).toBe('hard_cut');
    expect(pp.craftBlueprint?.goal).toBe('夺回密信');
    expect(pp.authoredBy).toBe('author_discussion');

    const charCards: AssetCard[] = [
      {
        id: 'char-linche',
        type: 'character',
        name: '林彻',
        characterTier: 'S',
        dramaticBone: {
          sociology: '失势账房庶子',
          dramaticFlaw: '宁折不弯',
          coreNeed: '查清父亡真相',
        },
        namingProfile: {
          addressMatrix: [
            { speakerId: 'char-zhanggui', speakerLabel: '掌柜', address: '小林东家' },
          ],
        },
      } as unknown as AssetCard,
      {
        id: 'char-zhanggui',
        type: 'character',
        name: '周掌柜',
        characterTier: 'A',
      } as unknown as AssetCard,
    ];

    const run: RunSnapshot = {
      runId: 'run-brief-1',
      projectPath: makeTempDir('closure-w19b-brief-'),
      status: 'running',
      currentNodeId: 'brief-compiler-node',
      artifacts: {
        chapter_brief_input: {
          episodeId: 'ep-1',
          chapterId: 'ch-0001',
          brief: { goal: '夺回密信' },
        },
        scene_graph: graph,
        episode_outlines: episodes,
        asset_cards: charCards,
        creative_brief: {
          core_selling_point: '市井账房反杀权贵',
          creative_philosophy: {
            archetypes: ['character_study'],
            controllingIdea: '算盘能救人也能杀人',
            openingMode: 'commercial_general',
          },
        },
        hindsight_author_opinions_block: '- 严禁心理说明书式总结，动作落地',
      },
      history: [],
    };
    const compilerNode = createBriefCompilerNode();
    await compilerNode.run({ run, requirement: 'ep-1' });
    const constitution = run.artifacts['book_screenwriting_constitution'] as { markdown: string };
    const contractMd = run.artifacts['scene_execution_contract_markdown'] as string;
    expect(constitution?.markdown).toContain('算盘能救人也能杀人');
    expect(constitution?.markdown).toContain('严禁心理说明书式总结');
    expect(contractMd).toContain('《导演场次执行单》');
    expect(contractMd).toContain('夺回密信');
    expect(contractMd).toContain('小林东家');
    expect(contractMd).toContain('查清父亡真相');
  });

  it('WorldSim v2 Hook #4: reads dramaticBone fallback & honors author-locked craftBlueprint.staging.subtext', () => {
    const card: AssetCard = {
      id: 'char-s1',
      type: 'character',
      name: '沈青',
      characterTier: 'S',
      dramaticBone: {
        sociology: '表面温顺的书院学正',
        psychology: '绝不让旧案波及师妹',
        dramaticFlaw: '疑心过重',
        coreNeed: '暗中调换卷宗印泥',
      },
    } as unknown as AssetCard;

    const clock = seedActorAgendaClockFromCard({
      projectId: 'proj-1',
      card: card as Extract<AssetCard, { type: 'character' }>,
      tier: 'S',
    });
    expect(clock.privateScheme).toContain('暗中调换卷宗印泥');
    expect(clock.publicStance).toContain('表面温顺的书院学正');
    expect(clock.flipThreshold.ruleSummary).toContain('疑心过重');

    const lockedScene = makeSceneNode({
      id: 'sc-subtext',
      assetRefs: ['char-s1'],
      craftBlueprint: {
        authoredBy: 'author_discussion',
        staging: { subtext: '借还书名义试探对方是否见过红蜡印' },
      },
    });
    const compiled = compileSceneAgendaSubtexts({
      assetCards: [card],
      onStageCharacterIds: ['char-s1'],
      chapterScenes: [lockedScene],
    });
    expect(compiled.sceneAgendaSubtexts).toHaveLength(1);
    expect(compiled.sceneAgendaSubtexts![0]!.privateScheme).toContain(
      '作者锁定场潜台词（权威约束）',
    );
    expect(compiled.sceneAgendaSubtexts![0]!.privateScheme).toContain(
      '借还书名义试探对方是否见过红蜡印',
    );
  });
});

describe('Wave 19B-2 Phase 2: Mode B Parallel Dual Independent Review (23-Step + 8-Step Unified) & Precedence', () => {
  it('Hook #9: YAML_AGENT_SLOT registers screenwriting-prose-auditor & selectCrossFamilyReviewModel picks cross-family or degrades gracefully', () => {
    expect(YAML_AGENT_SLOT['screenwriting-prose-auditor']).toBe('multi-review');

    // Cross-family available: writer=openai -> reviewer=google
    setTaskSlotResolver((slot) => {
      if (slot === 'writer-draft') return { keyId: 'k-oa', modelId: 'gpt-5' };
      if (slot === 'multi-review') return { keyId: 'k-gg', modelId: 'gemini-4-neon-xhigh' };
      return undefined;
    });
    const cross = selectCrossFamilyReviewModel();
    expect(cross.mode).toBe('cross_family_blind');
    expect(cross.modelRef?.modelId).toBe('gemini-4-neon-xhigh');

    // Same-family only -> graceful single_model_blind_isolated fallback
    setTaskSlotResolver((slot) => {
      if (slot === 'writer-draft') return { keyId: 'k-gg1', modelId: 'gemini-4-neon-high' };
      if (slot === 'multi-review') return { keyId: 'k-gg2', modelId: 'gemini-4-neon-xhigh' };
      return undefined;
    });
    const single = selectCrossFamilyReviewModel();
    expect(single.mode).toBe('single_model_blind_isolated');
    expect(single.modelRef?.modelId).toBe('gemini-4-neon-xhigh');
  });

  it('mergeDualReviewResults enforces AuthorLock > StoryConsistency > SceneCraft > ProseCraft & separates Organic Elevation vs Lazy Drift', () => {
    const primary: ReviewArtifact = {
      verdict: 'pass',
      summary: '主审通过',
      dimensions: [
        {
          name: 'consistency',
          findings: [
            {
              subClass: 'Timeline.causality',
              severity: 'warn',
              quote: '铜钥匙落在青砖上',
              location: 'P2',
              explanation: '主审：铜钥匙前文尚未交给林彻',
            },
          ],
        },
      ],
      reasons: [],
    };
    const draft = '雨点打在青砖上。林彻把铜钥匙落在青砖上，抬眼看了掌柜一眼。';
    const l1 = computeLiteraryStylometrics(draft);
    const fitnessAligned = evaluateProseLightSourceIntentFitness(
      l1.screenwritingScales.lightSourceProfile,
      { expressionLight: 'popular_clarity' },
      l1.screenwritingScales,
    );

    // 1. Organic elevation MUST stay non-blocking info & never flip pass -> revise
    const organicVerdict: PlanVsDraftAuditVerdict = {
      classification: 'organic_elevation',
      fiveSignals: {
        goalAndObstacleHonor: 'elevated',
        polarityTurnDelivered: 'pass',
        infoGapAndIronyIntact: 'pass',
        stagingAndBlockingGrounded: 'elevated',
        voiceAndProseCalibrationMatch: 'pass',
      },
      rationale: '借雨声替代原计划独白，显著提升张力',
      organicElevationHighlights: ['雨声压迫感优于原计划'],
      executionDriftBlockers: [],
      sceneCraftFindings: [
        {
          sceneId: 'sc-1',
          dimension: 'staging',
          classification: 'organic_elevation',
          severity: 'info',
          evidence: '「雨点打在青砖上」自然立出压迫感',
          recommendation: '保留并同步场次蓝图',
        },
      ],
      recommendedAction: 'accept_and_sync_plan',
    };
    const organicMerged = mergeDualReviewResults(primary, {
      ok: true,
      degraded: false,
      routingMode: 'cross_family_blind',
      writerFamily: 'openai',
      reviewerFamily: 'google',
      verdict: organicVerdict,
      l1Stylometrics: l1,
      intentFitness: fitnessAligned,
      lessonCandidates: [],
    });
    expect(organicMerged.verdict).toBe('pass');
    expect(organicMerged.reasons.some((r) => r.includes('有机升格'))).toBe(true);

    // 2. Overlapping quote: StoryConsistency (rank 3) outranks ProseCraft (rank 1) -> zero ping-pong duplicate;
    //    AND AuthorLock collision flips verdict to escalate!
    const driftVerdict: PlanVsDraftAuditVerdict = {
      classification: 'execution_drift',
      fiveSignals: {
        goalAndObstacleHonor: 'drifted',
        polarityTurnDelivered: 'drifted',
        infoGapAndIronyIntact: 'pass',
        stagingAndBlockingGrounded: 'pass',
        voiceAndProseCalibrationMatch: 'pass',
      },
      rationale: '未落作者锁定场极性反转',
      organicElevationHighlights: [],
      executionDriftBlockers: ['作者锁定场极性反转缺失'],
      sceneCraftFindings: [
        {
          sceneId: 'sc-1',
          dimension: 'prose_scale',
          classification: 'execution_drift',
          severity: 'warning',
          evidence: '「铜钥匙落在青砖上」节奏偏平',
          recommendation: '缩短句长',
        },
        {
          sceneId: 'sc-locked',
          dimension: 'polarity',
          classification: 'execution_drift',
          severity: 'error',
          evidence: '「抬眼看了掌柜一眼」未触发既定翻盘拐点',
          recommendation: '补出翻盘事件',
        },
      ],
      recommendedAction: 'revise_draft',
    };
    const driftMerged = mergeDualReviewResults(
      primary,
      {
        ok: true,
        degraded: false,
        routingMode: 'cross_family_blind',
        writerFamily: 'openai',
        reviewerFamily: 'google',
        verdict: driftVerdict,
        l1Stylometrics: l1,
        intentFitness: fitnessAligned,
        lessonCandidates: [],
      },
      { authorLockedSceneIds: new Set(['sc-locked']) },
    );
    expect(driftMerged.verdict).toBe('escalate');
    const scFindings =
      driftMerged.dimensions.find((d) => d.name === 'scene-craft-fidelity')?.findings ?? [];
    // Lower-rank ProseCraft finding on same quote as StoryConsistency was deduplicated!
    expect(scFindings.some((f) => f.quote.includes('铜钥匙落在青砖上'))).toBe(false);
    // AuthorLock collision preserved with AuthorLock prefix
    expect(scFindings.some((f) => f.subClass.startsWith('AuthorLock.'))).toBe(true);
  });

  it('Hazard #3 + Bug E: Mode B parallel dual review runs identically on BOTH 23-step AND 8-step chains and preserves craftBlueprint in storyPlan', async () => {
    const draftText =
      '林彻推开湿冷木门，雨丝斜打在门槛上。周掌柜搁下算盘，抬眸问道：“小林东家，夜深何事？”';
    const sceneWithBlueprint = makeSceneNode({
      id: 'sc-ep1-1',
      episodeId: 'ep-1',
      title: '夜叩茶馆',
      summary: '林彻雨夜试探周掌柜',
      craftBlueprint: { authoredBy: 'author_discussion', goal: '试探账本下落' },
    });

    const runDualChainStep = async (compactMode: boolean) => {
      const capturedPrompts: Array<{
        system: string;
        user: string;
        lane?: string;
        taskType?: string;
      }> = [];
      const mockGenerate: GenerateFn = async (messages, system, _tools, _signal, opts) => {
        const userText = typeof messages[0]?.content === 'string' ? messages[0].content : '';
        capturedPrompts.push({
          system,
          user: userText,
          lane: opts?.lane,
          taskType: opts?.taskType,
        });
        if (system.includes('编剧执行与文笔双目审查官')) {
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
              rationale: '双目审查通过，无剧本腔',
              organicElevationHighlights: [],
              executionDriftBlockers: [],
              sceneCraftFindings: [],
              recommendedAction: 'accept',
              verifiedLessons: [],
            }),
            finishReason: 'stop',
          };
        }
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: '主审通过',
            dimensions: [],
            reasons: [],
          }),
          finishReason: 'stop',
        };
      };

      const mockSession = {
        id: `sess-${compactMode ? '8' : '23'}`,
        projectPath: makeTempDir('closure-w19b-sess-'),
        status: 'idle' as const,
        permissionMode: 'execution' as const,
        messages: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const { chain } = createStandardChapterChainNodes(
        mockGenerate,
        undefined,
        mockSession as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { compactMode },
      );
      const reviewNodeId = 'multi-review-agent';
      const nodeDef = chain.find((n) => n.id === reviewNodeId);
      expect(nodeDef).toBeDefined();

      const run: RunSnapshot = {
        runId: `run-${compactMode ? '8' : '23'}`,
        projectPath: makeTempDir('closure-w19b-dual-'),
        status: 'running',
        currentNodeId: reviewNodeId,
        artifacts: {
          'draft.initial': {
            title: '雨夜',
            text: draftText,
            wordCount: draftText.length,
            chapterId: 'ch-0001',
          },
          chapter_brief_input: {
            episodeId: 'ep-1',
            episodeIds: ['ep-1'],
            chapterId: 'ch-0001',
            brief: { goal: '试探账本下落' },
          },
          chapter_brief: { goal: '试探账本下落' },
          scene_graph: makeSceneGraph([sceneWithBlueprint]),
          scene_execution_contract_markdown: '## 《导演场次执行单》\n- 人物目标「试探账本下落」',
        },
        history: [],
      };
      const res = await nodeDef!.node.run({ run, requirement: 'ep-1' });
      return { run, res, capturedPrompts };
    };

    const full23 = await runDualChainStep(false);
    const compact8 = await runDualChainStep(true);

    for (const { run, capturedPrompts } of [full23, compact8]) {
      const primaryCalls = capturedPrompts.filter(
        (c) => !c.system.includes('编剧执行与文笔双目审查官'),
      );
      const auditorCalls = capturedPrompts.filter((c) =>
        c.system.includes('编剧执行与文笔双目审查官'),
      );
      expect(primaryCalls.length).toBeGreaterThanOrEqual(1);
      expect(auditorCalls.length).toBe(1);
      // Verify background lane & multi-review taskType telemetry on auditor
      expect(auditorCalls[0]!.lane).toBe('background');
      expect(auditorCalls[0]!.taskType).toBe('multi-review');
      // Verify Bug E: primary multi-review storyPlan preserves title, summary, and craftBlueprint
      expect(primaryCalls[0]!.user).toContain('夜叩茶馆');
      expect(primaryCalls[0]!.user).toContain('试探账本下落');
      // Verify dual review audit artifact persisted
      const auditArtifact = run.artifacts[
        SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY
      ] as ScreenwritingProseAuditResult;
      expect(auditArtifact?.ok).toBe(true);
      expect(auditArtifact?.verdict?.classification).toBe('aligned');
    }
  });

  it('createMultiReviewNode gracefully degrades when auditor throws without breaking primary review', async () => {
    const mockGenerate: GenerateFn = async (_messages, system) => {
      if (system.includes('编剧执行与文笔双目审查官')) {
        throw new Error('simulated-auditor-timeout');
      }
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: '主审正常通过',
          dimensions: [],
          reasons: [],
        }),
        finishReason: 'stop',
      };
    };
    const node = createMultiReviewNode({ generate: mockGenerate });
    const run: RunSnapshot = {
      runId: 'run-degrade',
      projectPath: makeTempDir('closure-w19b-degrade-'),
      status: 'running',
      currentNodeId: 'multi-review-agent',
      artifacts: {
        'draft.initial': {
          title: '雨夜',
          text: '林彻推开门，檐水滴落石阶。',
          wordCount: 12,
          chapterId: 'ch-1',
        },
        chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '试探' } },
        scene_graph: makeSceneGraph([makeSceneNode({ id: 'sc-1' })]),
      },
      history: [],
    };
    const res = await node.run({ run, requirement: 'ep-1' });
    expect((res.artifact as ReviewArtifact).verdict).toBe('pass');
    const audit = run.artifacts[
      SCREENWRITING_PROSE_AUDITOR_ARTIFACT_KEY
    ] as ScreenwritingProseAuditResult;
    expect(audit.ok).toBe(false);
    expect(audit.degraded).toBe(true);
  });
});

describe('Wave 19B-2 Phase 3: Unified Post-Write Settle across 23-step & 8-step + Prompts Integrity', () => {
  it('settleChapterProseAndEvolution enforces 00000 sandbox, permissionMode, and verified positive-delta lesson forwarding', async () => {
    const projDir = makeTempDir('closure-w19b-settle-');
    const forwarded: Array<unknown> = [];
    registerPostWriteSelfEvolutionCallback((payload) => {
      forwarded.push(payload);
      return {
        forwardedCount: payload.lessons.length,
        skippedCount: 0,
        outcomes: payload.lessons.map((l) => ({
          lessonId: l.lessonId,
          patternSignature: l.patternSignature,
          outcome: 'recorded_experience',
          proofCount: 1,
        })),
      };
    });

    const verifiedLesson = {
      lessonId: 'l-1',
      chapterId: 'ch-0001',
      defectKind: 'abstract_emotion_telling',
      patternSignature: 'prose:abstract_emotion_telling:emotion_label',
      beforeExcerpt: '他感到一阵难以言喻的愤怒。',
      afterExcerpt: '他指节捏得发白，茶碗沿磕在桌角发出脆响。',
      counterfactualDelta: {
        l1PenaltyDelta: 4,
        pairwiseOutcome: 'improved',
        scoreDelta: 5.5,
        voicePreserved: true,
      },
      verifiedImproved: true,
      rationale: '用具体动作取代情绪贴签',
      createdAt: new Date().toISOString(),
    };
    const unverifiedLesson = {
      ...verifiedLesson,
      lessonId: 'l-2',
      counterfactualDelta: {
        l1PenaltyDelta: 0,
        pairwiseOutcome: 'tie',
        scoreDelta: 0,
        voicePreserved: true,
      },
    };

    // 1. Readonly / Discussion mode -> ZERO disk write & ZERO callback invocation
    const readonlyRes = await settleChapterProseAndEvolution({
      projectPath: projDir,
      chapterId: 'ch-0001',
      text: '他指节捏得发白，茶碗沿磕在桌角发出脆响。',
      permissionMode: 'discussion',
      lessonCandidates: [verifiedLesson, unverifiedLesson],
    });
    expect(readonlyRes.driftLedger.written).toBe(false);
    expect(readonlyRes.evolution.skippedReason).toBe('unauthorized_mode');
    expect(existsSync(driftLedgerPath(projDir))).toBe(false);
    expect(forwarded).toHaveLength(0);

    // 2. Execution mode -> writes drift-ledger.json & forwards ONLY verified positive-delta lesson
    const execRes = await settleChapterProseAndEvolution({
      projectPath: projDir,
      chapterId: 'ch-0001',
      episodeId: 'ep-1',
      text: '他指节捏得发白，茶碗沿磕在桌角发出脆响。',
      permissionMode: 'execution',
      lessonCandidates: [verifiedLesson, unverifiedLesson],
    });
    expect(execRes.driftLedger.written).toBe(true);
    expect(existsSync(driftLedgerPath(projDir))).toBe(true);
    expect(execRes.evolution.forwardedCount).toBe(1);
    expect(execRes.evolution.skippedCount).toBe(1);
    expect(forwarded).toHaveLength(1);

    // 3. Shared settle fires in BOTH 23-step feedback-ledger-node AND 8-step post-write-settle
    const spyCb = vi.fn(() => ({ forwardedCount: 1, skippedCount: 0, outcomes: [] }));
    registerPostWriteSelfEvolutionCallback(spyCb);

    const run23: RunSnapshot = {
      runId: 'r-23',
      projectPath: makeTempDir('closure-w19b-23-'),
      status: 'running',
      currentNodeId: 'feedback-ledger-node',
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-0002' },
        'draft.initial': { chapterId: 'ch-0002', text: '雨停了，青石板泛着冷光。' },
        session_permission_mode: 'execution',
        [SELF_REVISION_LESSONS_ARTIFACT_KEY]: [verifiedLesson],
      },
      history: [],
    };
    await createFeedbackLedgerNode().run({ run: run23, requirement: 'ep-1' });
    expect(existsSync(driftLedgerPath(run23.projectPath))).toBe(true);

    const [, settle8Def] = buildCompactPostWriteNodes({});
    const run8: RunSnapshot = {
      runId: 'r-8',
      projectPath: makeTempDir('closure-w19b-8-'),
      status: 'running',
      currentNodeId: 'post-write-settle',
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-0003' },
        'draft.initial': { chapterId: 'ch-0003', text: '铜铃轻晃，门缝里漏进一缕茶香。' },
        session_permission_mode: 'auto',
        [SELF_REVISION_LESSONS_ARTIFACT_KEY]: [verifiedLesson],
        compact_post_write_raw: {
          ok: true,
          budgetDecision: {
            mode: 'auto-with-budget',
            decision: 'auto-execute',
            shouldRunLlm: true,
            autoApplyAllowed: true,
            allowedLlmCalls: 2,
            estimatedTokens: 1000,
            reason: 'ok',
          },
          artifacts: {},
        },
      },
      history: [],
    };
    await settle8Def!.node.run({ run: run8, requirement: 'ep-1' });
    expect(existsSync(driftLedgerPath(run8.projectPath))).toBe(true);
    expect(spyCb).toHaveBeenCalledTimes(2);
  });

  it('all upgraded prompt YAMLs load cleanly with Wave 19B-2 screenwriting, 8-rule decoder & 5-Signal contracts', async () => {
    const director = await loadAgentPrompt('director-agent');
    expect(director.system).toContain('scenePlanActions');
    expect(director.system).toContain('antiClicheBlacklist');
    expect(director.userTemplate).toContain('{{blueprintAuthorityContext}}');

    const writer = await loadAgentPrompt('draft-writer-agent');
    expect(writer.system).toContain('编剧蓝图→小说转译八律');
    expect(writer.system).toContain('有机升格条款');

    const multiReview = await loadAgentPrompt('multi-review-agent');
    expect(multiReview.system).toContain('scene-craft-fidelity');

    const route = await loadAgentPrompt('route-agent');
    expect(route.system).toContain('organic_elevation');
    expect(route.system).toContain('AuthorLock.*');

    const style = await loadAgentPrompt('style-analyzer-agent');
    expect(style.system).toContain('禁式 → 正面替代动作');

    const optimizer = await loadAgentPrompt('revision-optimizer-agent');
    expect(optimizer.system).toContain('[organic_elevation]');

    const readerAudit = await loadAgentPrompt('reader-audit');
    expect(readerAudit.system).toContain('organic_elevation');
    expect(readerAudit.userTemplate).toContain('{{bookConstitution}}');
    expect(readerAudit.userTemplate).toContain('{{sceneExecutionContract}}');
  });

  it('Verifier #8 regression: applyDirectorSceneBlueprintGate re-attaches narrativeTime/timePlanRef on structureOnlyProjection & rejects bound-scene removal', async () => {
    const projectPath = makeTempDir('closure-w19b-f8-');
    const workDomain = { workId: 'work-f8', domainId: 'main', revision: '1' };
    const cal = createAuthorGregorianCalendar(workDomain, '1');
    const narrativeTime = sceneNarrativeTimeSchema.parse({
      workId: 'work-f8',
      revision: 'rev-1',
      calendars: [cal],
      anchors: [
        {
          anchorId: 'anc-f8',
          revision: '1',
          domain: workDomain,
          calendar: { calendarId: cal.calendarId, revision: cal.revision },
          value: { kind: 'exact', tick: '2000', quantum: '1' },
          original: { text: '第二夜丑时', unit: 'hour', precision: 'subday' },
        },
      ],
      plans: [
        {
          planId: 'plan-f8',
          revision: '1',
          kind: 'point',
          at: { anchorId: 'anc-f8', revision: '1' },
          original: { text: '第二夜丑时', unit: 'hour', precision: 'subday' },
          provenance: { kind: 'author-plan' },
        },
      ],
    });
    const planRef = { planId: 'plan-f8' };
    const baseGraph: SceneGraph = makeSceneGraph(
      [makeSceneNode({ id: 'sc-bound', episodeId: 'ep-1', timePlanRef: planRef })],
      narrativeTime,
    );
    const mockToolExecute = vi.fn(async () => {
      const updatedFull: SceneGraph = makeSceneGraph(
        [
          makeSceneNode({
            id: 'sc-bound',
            episodeId: 'ep-1',
            timePlanRef: planRef,
            craftBlueprint: {
              authoredBy: 'director_auto',
              goal: '封住码头退路',
              obstacle: '潮汐提前上涨',
            },
          }),
        ],
        narrativeTime,
      );
      // Real `sceneGraphUpdateHandler` returns `structureOnlyProjection(graph)` (plan state stripped!)
      return {
        title: 'scene_graph_update',
        output: 'ok',
        metadata: { applied: true, data: structureOnlyProjection(updatedFull) },
      };
    });
    const prevTool = registry.get('scene_graph_update');
    registry.register({
      id: 'scene_graph_update',
      description: 'mock scene_graph_update returning structureOnlyProjection',
      parameters: z.object({}).passthrough(),
      execute: mockToolExecute,
    } as never);
    try {
      const res = await applyDirectorSceneBlueprintGate({
        baseSceneGraph: baseGraph,
        actions: [
          {
            op: 'update_scene',
            scene: {
              id: 'sc-bound',
              craftBlueprint: {
                authoredBy: 'director_auto',
                goal: '封住码头退路',
                obstacle: '潮汐提前上涨',
              },
            },
          },
        ],
        tier: 'tier1_legacy_enrich',
        episodeId: 'ep-1',
        autoApply: true,
        ctx: { sessionId: 'sess-f8', projectPath, abort: new AbortController().signal },
      });
      expect(res.persisted).toBe(true);
      expect(res.sceneGraphRefreshed?.narrativeTime).toEqual(narrativeTime);
      expect(res.sceneGraphRefreshed?.nodes[0]?.timePlanRef).toEqual(planRef);
      expect(res.sceneGraphRefreshed?.nodes[0]?.craftBlueprint?.goal).toBe('封住码头退路');

      // Bound-scene removal action MUST be rejected before invoking scene_graph_update
      mockToolExecute.mockClear();
      const blocked = await applyDirectorSceneBlueprintGate({
        baseSceneGraph: baseGraph,
        actions: [{ op: 'remove_scene', sceneId: 'sc-bound' } as never],
        tier: 'tier1_legacy_enrich',
        episodeId: 'ep-1',
        autoApply: true,
        ctx: { sessionId: 'sess-f8', projectPath, abort: new AbortController().signal },
      });
      expect(blocked.persisted).toBe(false);
      expect(mockToolExecute).not.toHaveBeenCalled();
    } finally {
      if (prevTool) registry.register(prevTool);
      else
        (registry as unknown as { tools?: Map<string, unknown> }).tools?.delete(
          'scene_graph_update',
        );
    }
  });

  it('Verifier #9 regression: brief-compiler reads pinnedCraftGuideIds from creative_preferences into book_screenwriting_constitution', async () => {
    const run: RunSnapshot = {
      runId: 'run-f9',
      projectPath: makeTempDir('closure-w19b-f9-'),
      status: 'running',
      currentNodeId: 'brief-compiler-node',
      artifacts: {
        chapter_brief_input: {
          episodeId: 'ep-1',
          chapterId: 'ch-0001',
          brief: { goal: '夜探当铺' },
        },
        creative_brief: { core_selling_point: '市井智斗' },
        creative_preferences: {
          pinnedCraftGuideIds: ['craft-scene-polarity-01', 'craft-subtext-02'],
        },
      },
      history: [],
    };
    const compilerNode = createBriefCompilerNode();
    await compilerNode.run({ run, requirement: 'ep-1' });
    const constitution = run.artifacts['book_screenwriting_constitution'] as
      | { markdown: string }
      | undefined;
    expect(constitution?.markdown).toContain('craft-scene-polarity-01');
    expect(constitution?.markdown).toContain('craft-subtext-02');
  });

  it('Verifier #10 regression: mergeDualReviewResults removes multiple lower-rank findings in the same dimension without index-shift corruption', () => {
    const primary: ReviewArtifact = {
      verdict: 'pass',
      summary: '初审通过',
      dimensions: [
        {
          name: 'prose-polish',
          findings: [
            {
              severity: 'warn',
              quote: '他心中忽然涌起一股说不出的愤怒，情绪彻底失控。',
              issue: '文笔略直白',
              suggestion: '润色',
              subClass: 'ProseCraft.AbstractEmotion',
            },
            {
              severity: 'info',
              quote: '铜壶里的沸水咕嘟冒着热气，茶盖轻颤。',
              issue: '可保留的无关兄弟项',
              suggestion: '保留',
              subClass: 'ProseCraft.Pacing',
            },
            {
              severity: 'warn',
              quote: '镜头缓缓推近他的双眼，给了一个长达三秒的特写。',
              issue: '略显干涩',
              suggestion: '润色',
              subClass: 'ProseCraft.CameraFlavor',
            },
          ],
        },
      ],
      reasons: [],
      reviewRound: 1,
    };
    const l1 = computeLiteraryStylometrics(
      '他心中忽然涌起一股说不出的愤怒。铜壶里的沸水咕嘟冒着热气。镜头缓缓推近他的双眼。',
    );
    const intentFitness = evaluateProseLightSourceIntentFitness(
      l1.screenwritingScales.lightSourceProfile,
      { expressionLight: 'popular_clarity' },
      l1.screenwritingScales,
    );
    const auditorResult: ScreenwritingProseAuditResult = {
      ok: true,
      degraded: false,
      routingMode: 'cross_family_blind',
      writerFamily: 'openai',
      reviewerFamily: 'google',
      l1Stylometrics: l1,
      intentFitness,
      lessonCandidates: [],
      verdict: {
        classification: 'execution_drift',
        recommendedAction: 'revise_draft',
        fiveSignals: {
          goalAndObstacleHonor: 'pass',
          polarityTurnDelivered: 'pass',
          infoGapAndIronyIntact: 'pass',
          stagingAndBlockingGrounded: 'drifted',
          voiceAndProseCalibrationMatch: 'drifted',
        },
        organicElevationHighlights: [],
        executionDriftBlockers: ['两处场次违背'],
        sceneCraftFindings: [
          {
            sceneId: 'sc-1',
            dimension: 'staging',
            classification: 'execution_drift',
            severity: 'error',
            evidence: '「他心中忽然涌起一股说不出的愤怒，情绪彻底失控。」潜台词直接心理说破',
            recommendation: '改为动作承载',
          },
          {
            sceneId: 'sc-1',
            dimension: 'staging',
            classification: 'execution_drift',
            severity: 'error',
            evidence: '「镜头缓缓推近他的双眼，给了一个长达三秒的特写。」禁用剧本镜头术语',
            recommendation: '改为角色视线与呼吸细节',
          },
        ],
        rationale: '两处同维低优先项均应被高优先 SceneCraft 覆盖，兄弟项保留',
      },
    };
    const merged = mergeDualReviewResults(primary, auditorResult);
    const proseFindings = merged.dimensions.find((d) => d.name === 'prose-polish')?.findings ?? [];
    const sceneFindings =
      merged.dimensions.find((d) => d.name === 'scene-craft-fidelity')?.findings ?? [];
    // Both lower-rank findings in prose-polish MUST be removed while the untouched middle sibling survives!
    expect(proseFindings).toHaveLength(1);
    expect(proseFindings[0]!.quote).toContain('铜壶里的沸水');
    expect(sceneFindings).toHaveLength(2);
    expect(merged.verdict).toBe('revise');
  });

  it('Verifier #5 regression (agent guard): settleChapterProseAndEvolution blocks voicePreserved=false and pairwiseOutcome=regressed lessons', async () => {
    const projectPath = makeTempDir('closure-w19b-f5-');
    const spyCb = vi.fn(() => ({ forwardedCount: 0, skippedCount: 0, outcomes: [] }));
    const result = await settleChapterProseAndEvolution({
      projectPath,
      chapterId: 'ch-0009',
      text: '雨滴敲在青瓦上，他收紧衣领走出巷口。',
      permissionMode: 'execution',
      onRecordSelfEvolution: spyCb,
      lessonCandidates: [
        {
          lessonId: 'l-voice-broken',
          defectKind: 'abstract_emotion_telling',
          patternSignature: 'sig-voice-broken',
          beforeExcerpt: '他心里很慌。',
          afterExcerpt: '茶盏磕在桌沿。',
          counterfactualDelta: {
            l1PenaltyDelta: 4,
            pairwiseOutcome: 'improved',
            scoreDelta: 6,
            voicePreserved: false,
          },
          verifiedImproved: true,
          rationale: '声线被磨平应拦截',
          createdAt: new Date().toISOString(),
        },
        {
          lessonId: 'l-regressed',
          defectKind: 'summary_ending_lecturing',
          patternSignature: 'sig-regressed',
          beforeExcerpt: '这一刻他懂了。',
          afterExcerpt: '灯芯噼啪爆开。',
          counterfactualDelta: {
            l1PenaltyDelta: 4,
            pairwiseOutcome: 'regressed',
            scoreDelta: 3,
            voicePreserved: true,
          },
          verifiedImproved: true,
          rationale: '退化样本应拦截',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(spyCb).not.toHaveBeenCalled();
    expect(result.evolution.skippedReason).toBe('no_verified_lessons');
    expect(result.evolution.skippedCount).toBe(2);
  });
});
