import { describe, expect, it, vi } from 'vitest';
import {
  WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  mergeEffectiveWorldOverlays,
  promotionRecommendationSchema,
  sceneAgendaSubtextItemSchema,
  undercurrentCollisionItemSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CausalRipple,
  type EpisodeOutline,
  type FactionWorldClock,
  type SceneGraph,
  type SceneNode,
  type WorldPatch,
  type WorldSimEdge,
  type WorldSimPatch,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import type { RunSnapshot } from '../src/contracts/run';
import {
  compileSceneAgendaSubtexts,
  compileUndercurrentCollisions,
  compileWorldSimulationGate,
  matchDramaticMisalignmentCue,
} from '../src/nodes/world-sim-precheck';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { buildAntiCollapseAuditContext } from '../src/nodes/multi-review-node';
import {
  buildDerivedPatchManifestCandidates,
  createWorldMergeNode,
  evaluateWorldSimTickTrigger,
  reconcileUndercurrentManifestation,
  type WorldStateEventsArtifact,
} from '../src/nodes/world-extractor-node';
import { buildExtractionSegment } from '../src/nodes/chapter-chain';
import {
  computeCharacterPromotionCandidates,
  computePromotionRecommendations,
} from '../src/nodes/mention-ledger-node';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test/project'): RunSnapshot {
  return {
    runId: 'run_w9a_hooks',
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
    errors: [],
  };
}

function makeScene(overrides: Partial<SceneNode> & { id: string; episodeId: string }): SceneNode {
  return {
    storyTime: 100,
    presentationOrder: { chapter: 0, pos: 0 },
    role: 'normal',
    lineTags: [],
    ...overrides,
  } as SceneNode;
}

function makeActorClock(
  overrides: Partial<ActorAgendaClock> & { clockId: string; actorId: string; actorName: string },
): ActorAgendaClock {
  return {
    projectId: 'proj-1',
    tier: 'S',
    agendaTitle: '夺取北境盐引',
    publicStance: '表面恭顺配合巡盐御史清查账册',
    privateScheme: '暗中调包运河暗仓盐引并嫁祸盐帮二当家',
    activeSuperiorityChips: ['掌握漕运密账', '私藏北境兵符副本'],
    flipThreshold: {
      ruleSummary: '若密账外泄或家族嫡系遇险则立即撕破脸反扑',
      currentPressure: 65,
      triggered: false,
    },
    steps: [
      {
        stepId: `step-${overrides.clockId}-1`,
        order: 1,
        title: '暗调盐仓账簿',
        defaultUnmannedAction: '派心腹连夜替换码头旧账并烧毁存根',
        triggerCondition: { targetEpisodeId: 'ep-5', requiredLocationId: 'loc-dock' },
        detectableSlipCue: '码头伙计身上残留异常松烟墨气',
        status: 'in_progress',
      },
    ],
    unmannedOutcome: '顺利吞并北境盐引控制权',
    nextCollisionEpisodeId: 'ep-5',
    nextCollisionHint: '码头夜查时极易与主角撞个正着',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: '2026-11-20T08:00:00Z',
    ...overrides,
  };
}

function makeFactionClock(
  overrides: Partial<FactionWorldClock> & { clockId: string; title: string },
): FactionWorldClock {
  return {
    projectId: 'proj-1',
    category: 'siege_attrition',
    segmentsTotal: 6,
    segmentsFilled: 5,
    stageLabel: '粮道告急',
    nextStageEffectSummary: '城内粮价翻倍并引发守军哗变前兆',
    estimatedImpactEpisodeId: 'ep-5',
    authorOverride: 'none',
    status: 'active',
    ...overrides,
  };
}

function makeRipple(overrides: Partial<CausalRipple> & { rippleId: string }): CausalRipple {
  return {
    projectId: 'proj-1',
    simTickId: 'tick-1',
    originNodeId: 'loc-north-pass',
    targetNodeId: 'loc-dock',
    originEventSummary: '北关兵变斩断官道商队补给线',
    channelKind: 'express_courier',
    departStoryTimeDays: 1,
    etaStoryTimeDays: 4,
    estimatedArrivalEpisodeId: 'ep-5',
    targetActorIds: ['char-s1'],
    expectedConsequenceKind: 'delayed_reinforcement',
    consequenceSummary: '八百里加急密报于本章抵达码头，动摇在场各方军心',
    status: 'arrived',
    createdAt: '2026-11-20T08:00:00Z',
    ...overrides,
  };
}

describe('Wave 9A.2: 写前暗流编译（undercurrentCollisions <= 900 字）', () => {
  it('筛选 Top 4 撞车暗流与涟漪，严格排除 deferred / ignored / manifested 项并严守 <= 900 字配额', () => {
    const longDesc = '这是一段极长且详尽的幕后多方势力串联情报与盐引暗账推演细节说明'.repeat(12);
    const actorClocks: ActorAgendaClock[] = [
      makeActorClock({
        clockId: 'clk-pinned',
        actorId: 'char-s1',
        actorName: '沈砚',
        authorOverride: 'pinned',
        nextCollisionHint: longDesc,
      }),
      makeActorClock({
        clockId: 'clk-deferred',
        actorId: 'char-s2',
        actorName: '顾长风',
        authorOverride: 'deferred',
      }),
      makeActorClock({
        clockId: 'clk-ignored',
        actorId: 'char-s3',
        actorName: '柳明月',
        authorOverride: 'ignored',
      }),
      makeActorClock({
        clockId: 'clk-active-2',
        actorId: 'char-a1',
        actorName: '周司丞',
        tier: 'A',
        nextCollisionEpisodeId: 'ep-5',
        nextCollisionHint: longDesc,
      }),
    ];
    const factionClocks: FactionWorldClock[] = [
      makeFactionClock({
        clockId: 'fclk-1',
        title: '北境围城粮耗倒计时',
        nextStageEffectSummary: longDesc,
      }),
      makeFactionClock({
        clockId: 'fclk-deferred',
        title: '被延后的商盟风波',
        authorOverride: 'deferred',
      }),
      makeFactionClock({
        clockId: 'fclk-ignored',
        title: '被忽略的边镇谣言',
        authorOverride: 'ignored',
      }),
    ];
    const ripples: CausalRipple[] = [
      makeRipple({
        rippleId: 'rip-arrived',
        originEventSummary: longDesc,
        consequenceSummary: longDesc,
      }),
      makeRipple({
        rippleId: 'rip-deferred',
        status: 'deferred_by_author',
      }),
      makeRipple({
        rippleId: 'rip-ignored',
        status: 'ignored_by_author',
      }),
      makeRipple({
        rippleId: 'rip-manifested',
        status: 'manifested_in_prose',
      }),
      makeRipple({
        rippleId: 'rip-unit-2',
        status: 'in_transit',
        estimatedArrivalEpisodeId: 'ep-6',
        originEventSummary: longDesc,
      }),
    ];

    const collisions = compileUndercurrentCollisions({
      autonomyMode: 'undercurrent_auto',
      episodeId: 'ep-5',
      storyUnitEpisodeIds: ['ep-4', 'ep-5', 'ep-6'],
      currentStoryTimeDays: 4,
      onStageCharacterIds: ['char-s1'],
      sceneLocationIds: ['loc-dock'],
      actorClocks,
      factionClocks,
      ripples,
    });

    expect(collisions).toBeDefined();
    expect(collisions!.length).toBeGreaterThan(0);
    expect(collisions!.length).toBeLessThanOrEqual(4);
    expect(JSON.stringify(collisions).length).toBeLessThanOrEqual(
      WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
    );

    const ids = collisions!.map((c) => c.itemId);
    expect(ids).toContain('clk-pinned');
    expect(ids).not.toContain('clk-deferred');
    expect(ids).not.toContain('clk-ignored');
    expect(ids).not.toContain('fclk-deferred');
    expect(ids).not.toContain('fclk-ignored');
    expect(ids).not.toContain('rip-deferred');
    expect(ids).not.toContain('rip-ignored');
    expect(ids).not.toContain('rip-manifested');

    for (const item of collisions!) {
      expect(() => undercurrentCollisionItemSchema.parse(item)).not.toThrow();
    }
  });

  it('passive_ledger 模式下严格省略 undercurrentCollisions（Omission over Stub）', () => {
    const collisions = compileUndercurrentCollisions({
      autonomyMode: 'passive_ledger',
      episodeId: 'ep-5',
      actorClocks: [makeActorClock({ clockId: 'clk-1', actorId: 'char-s1', actorName: '沈砚' })],
      ripples: [makeRipple({ rippleId: 'rip-1' })],
    });
    expect(collisions).toBeUndefined();
  });
});

describe('Wave 9A.2: 在场 S/A 潜台词卡（<= 1200 字）+ 戏剧错位命中 + multi-review 透传', () => {
  const sCard: AssetCard = {
    id: 'char-s1',
    type: 'character',
    name: '沈砚',
    characterTier: 'S',
    personality: {
      surface: '温润谦和的礼部文官',
      innerTruth: '冷酷精密的兵法布局者',
    },
    npcAutonomy: {
      independentAgenda: '借茶宴试探巡抚底牌并反扣私盐罪名',
      localSuperiority: '手握密账原件；提前买通宴厅掌灯内侍',
      resourceCeiling: '最多动用两名暗卫而不暴露真身',
      flipPrerequisites: '若对方当场提及北关旧案便翻脸扣押人质',
    },
    dramaticMisalignment: {
      kind: 'skill_scene_mismatch',
      innerTraitOrSkill: '战场杀伐与毒理审讯本能',
      outerRoleOrContext: '优雅闲适的江南诗画茶宴',
      triggerSceneCues: ['茶宴', '品茗', '诗会'],
      expectedIronyPayoff: '以闲谈茶水温候的口吻精准拆穿对手藏毒杀招，反差拉满',
    },
  } as AssetCard;

  const aCard: AssetCard = {
    id: 'char-a1',
    type: 'character',
    name: '周司丞',
    characterTier: 'A',
    npcAutonomy: {
      independentAgenda: '在两位大人物夹缝中保全账房私库并暗中下注'.repeat(8),
      localSuperiority: '掌控盐场进出关防令牌；熟知江南水师换防时刻'.repeat(5),
    },
  } as AssetCard;

  const bCard: AssetCard = {
    id: 'char-b1',
    type: 'character',
    name: '茶童阿福',
    characterTier: 'B',
    npcAutonomy: {
      independentAgenda: '偷听两句风声换碎银',
    },
  } as AssetCard;

  const offstageSCard: AssetCard = {
    id: 'char-s-offstage',
    type: 'character',
    name: '北境统帅',
    characterTier: 'S',
    npcAutonomy: {
      independentAgenda: '在千里外调兵',
    },
  } as AssetCard;

  const teaBanquetScene = makeScene({
    id: 'scene-tea-1',
    episodeId: 'ep-5',
    title: '画舫秋雨茶宴',
    summary: '众人于画舫品茗对诗，实则暗流涌动',
    assetRefs: ['char-s1', 'char-a1', 'char-b1'],
  });

  it('仅在场 S/A 角色生成潜台词卡，B/C 与离场 S 角色零计算；命中 triggerSceneCues 生成 dramaticMisalignmentCue 并严守 <= 1200 字', () => {
    const match = matchDramaticMisalignmentCue({
      actorName: sCard.name,
      misalignment: sCard.dramaticMisalignment,
      chapterScenes: [teaBanquetScene],
      assetCards: [sCard],
    });
    expect(match).toBeDefined();
    expect(match!.matchedCues).toEqual(['茶宴', '品茗']);
    expect(match!.cueText).toContain('技能-场景错位');

    const compiled = compileSceneAgendaSubtexts({
      assetCards: [sCard, aCard, bCard, offstageSCard],
      chapterScenes: [teaBanquetScene],
      actorClocks: [
        makeActorClock({
          clockId: 'clk-s1',
          actorId: 'char-s1',
          actorName: '沈砚',
          publicStance: '笑语晏晏的江南诗画茶宴东道主'.repeat(12),
          privateScheme: '借茶宴试探巡抚底牌并暗中替换盐引账册'.repeat(12),
        }),
      ],
      cognitionSnapshot: {
        characters: [
          {
            characterSubjectId: 'char-s1',
            facts: [
              {
                path: '/secret/ambush',
                status: 'unaware',
                summary: '尚不知码头暗哨已被主角提前拔除',
              },
              {
                path: '/identity/envoy',
                status: 'false_belief',
                summary: '误以为来客只是普通商贾',
              },
            ],
          },
        ],
      },
      ripples: [
        makeRipple({
          rippleId: 'rip-transit',
          status: 'in_transit',
          originEventSummary: '城西盐仓半个时辰前已起火',
          targetActorIds: ['char-s1'],
        }),
      ],
    });

    expect(compiled.sceneAgendaSubtexts).toBeDefined();
    expect(JSON.stringify(compiled.sceneAgendaSubtexts).length).toBeLessThanOrEqual(
      WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
    );
    const actorIds = compiled.sceneAgendaSubtexts!.map((s) => s.actorId);
    expect(actorIds).toContain('char-s1');
    expect(actorIds).not.toContain('char-b1');
    expect(actorIds).not.toContain('char-s-offstage');

    const sSubtext = compiled.sceneAgendaSubtexts!.find((s) => s.actorId === 'char-s1')!;
    expect(sSubtext.dramaticMisalignmentCue).toContain('技能-场景错位');
    expect(sSubtext.dramaticMisalignmentCue).toContain('茶宴');
    expect(compiled.dramaticMisalignmentHits?.[0]).toContain('沈砚');

    for (const item of compiled.sceneAgendaSubtexts!) {
      expect(() => sceneAgendaSubtextItemSchema.parse(item)).not.toThrow();
    }
  });

  it('brief-compiler-node 编译产出 schema 合规的 undercurrentCollisions 与 sceneAgendaSubtexts，并同步喂入 multi-review buildAntiCollapseAuditContext', async () => {
    const sceneGraph: SceneGraph = {
      nodes: [teaBanquetScene],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    const compiler = createBriefCompilerNode();
    const res = await compiler.run({
      run: makeRun({
        chapter_brief_input: {
          episodeId: 'ep-5',
          brief: { goal: '在画舫茶宴上与沈砚正面交锋' },
        },
        scene_graph: sceneGraph,
        settings_context: '世界设定锚点',
        asset_cards: [sCard, bCard],
        world_sim_v2_state: {
          configuredAutonomyMode: 'undercurrent_auto',
          effectiveAutonomyMode: 'undercurrent_auto',
          activeActorClocks: [
            makeActorClock({ clockId: 'clk-s1', actorId: 'char-s1', actorName: '沈砚' }),
          ],
          factionClocks: [makeFactionClock({ clockId: 'fclk-1', title: '北境围城粮耗' })],
          ripples: [makeRipple({ rippleId: 'rip-1' })],
        },
      }),
      requirement: 'ep-5',
    });

    const brief = chapterBriefSchema.parse(res.artifact);
    expect(brief.undercurrentCollisions?.length).toBeGreaterThan(0);
    expect(brief.sceneAgendaSubtexts?.length).toBe(1);
    expect(brief.sceneAgendaSubtexts![0]!.actorId).toBe('char-s1');
    expect(brief.sceneAgendaSubtexts![0]!.dramaticMisalignmentCue).toContain('技能-场景错位');
    expect(brief.worldSimulationSheet?.undercurrentCollisions?.length).toBeGreaterThan(0);
    expect(brief.worldSimulationSheet?.dramaticMisalignmentHits?.[0]).toContain('沈砚');

    const auditCtx = buildAntiCollapseAuditContext(
      {
        chapter_brief: brief,
        scene_graph: sceneGraph,
        asset_cards: [sCard, bCard],
      },
      'ep-5',
    );
    expect(auditCtx).toContain('dramaticMisalignmentCues');
    expect(auditCtx).toContain('技能-场景错位');
    expect(auditCtx).toContain('sceneAgendaSubtexts');
    expect(auditCtx).toContain('undercurrentCollisions');

    // Direct card+scene path without precompiled brief also emits dramaticMisalignmentCues
    const directAuditCtx = buildAntiCollapseAuditContext(
      {
        scene_graph: sceneGraph,
        asset_cards: [sCard],
      },
      'ep-5',
    );
    expect(directAuditCtx).toContain('dramaticMisalignmentCues');
    expect(directAuditCtx).toContain('技能-场景错位');
    expect(buildAntiCollapseAuditContext({})).toBe('');
  });

  it('compileWorldSimulationGate 冷启动无暗流且无在场 S/A 自主性数据时严格 Omission over Stub', () => {
    const gate = compileWorldSimulationGate({
      episodeId: 'ep-1',
      isColdStartFirstChapter: true,
      chapterScenes: [makeScene({ id: 's1', episodeId: 'ep-1', assetRefs: ['char-b1'] })],
      brief: { goal: '开篇' },
      assetCards: [bCard],
      hasActiveAtlas: false,
    });
    expect(gate.undercurrentCollisions).toBeUndefined();
    expect(gate.sceneAgendaSubtexts).toBeUndefined();
    expect(gate.worldSimulationSheet).toBeUndefined();
  });
});

describe('Wave 9A.2: Prompt YAML 占位符对称与温和消费指令', () => {
  it('draft-writer-agent.yaml 与 director-agent.yaml 保持既有 {{var}} 对称并包含 Wave 9A 消费指导', async () => {
    const writer = await loadAgentPrompt('draft-writer-agent');
    const director = await loadAgentPrompt('director-agent');

    const writerVars = [...writer.userTemplate.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    expect(writerVars).toEqual([
      'chapterTask',
      'storyPlan',
      'projectContext',
      'styleContext',
      'revisionFeedback',
      'revisionIntent',
    ]);
    expect(writer.system).toContain('undercurrentCollisions');
    expect(writer.system).toContain('sceneAgendaSubtexts');
    expect(writer.system).toContain('dramaticMisalignmentCue');

    const directorVars = [...director.userTemplate.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
    expect(directorVars).toEqual([
      'episodeId',
      'autoApplyFlag',
      'chapterScenes',
      'blueprintAuthorityContext',
      'existingInfoRelease',
      'existingEmotionCurve',
      'emotionVerifyFeedback',
      'completenessFeedback',
      'arcFeedback',
      'auditFindings',
      'existingDecisions',
      'spatialAndWorldSimContext',
      'writingRulesAndContract',
      'climaxDirectiveContext',
      'briefGoal',
      'briefParams',
      'briefDoNotWrite',
      'briefEmotionTarget',
    ]);
    expect(director.system).toContain('undercurrentCollisions');
    expect(director.system).toContain('sceneAgendaSubtexts');
    expect(director.system).toContain('dramaticMisalignmentCue');
  });
});

describe('Wave 9A.2: 写后正文显化对账（manifested_in_prose 去重）与异步非阻断触发', () => {
  it('reconcileUndercurrentManifestation 命中 (subjectId, axis, targetRef) 标 manifested_in_prose + manifestedPatchId，与三轨合并零双重叠加', () => {
    const activeSimPatch: WorldSimPatch = {
      simPatchId: 'sp-1',
      projectId: 'proj-1',
      simTickId: 'tick-1',
      subjectId: 'char-s1',
      axis: 'physical',
      fieldKey: '/location',
      value: 'loc-dock',
      summary: '暗流推演：沈砚潜至码头',
      storyTime: 50,
      status: 'active',
      createdAt: '2026-11-20T08:00:00Z',
    };
    const unrelatedSimPatch: WorldSimPatch = {
      ...activeSimPatch,
      simPatchId: 'sp-2',
      fieldKey: '/possession/ledger',
      summary: '暗流推演：暗中藏起盐账',
    };
    const alreadyManifested: WorldSimPatch = {
      ...activeSimPatch,
      simPatchId: 'sp-old',
      status: 'manifested_in_prose',
      manifestedPatchId: 'ep-4:40#0',
    };
    const ripple = makeRipple({
      rippleId: 'rip-dock',
      targetNodeId: 'loc-dock',
      targetActorIds: ['char-s1'],
    });
    const clock = makeActorClock({ clockId: 'clk-s1', actorId: 'char-s1', actorName: '沈砚' });

    const derivedPatches = buildDerivedPatchManifestCandidates(
      [
        {
          sliceId: 'ep-5:50',
          episodeId: 'ep-5',
          storyTime: 50,
          title: '码头夜会',
          patches: [
            {
              subjectId: 'char-s1',
              axis: 'physical',
              path: '/location',
              op: 'replace',
              value: 'loc-dock',
              summary: '正文实写：沈砚现身码头',
            },
          ],
          subjects: [],
        },
      ],
      'ep-5',
    );

    const reconciled = reconcileUndercurrentManifestation({
      episodeId: 'ep-5',
      derivedPatches,
      activeSimPatches: [activeSimPatch, unrelatedSimPatch, alreadyManifested],
      activeRipples: [ripple],
      activeActorClocks: [clock],
    });

    expect(reconciled.manifestedPatches).toHaveLength(1);
    expect(reconciled.manifestedPatches[0]).toEqual({
      simPatchId: 'sp-1',
      manifestedPatchId: 'ep-5:50#0',
      subjectId: 'char-s1',
      axis: 'physical',
      targetRef: '/location',
    });
    expect(reconciled.simPatches[0]!.status).toBe('manifested_in_prose');
    expect(reconciled.simPatches[0]!.manifestedPatchId).toBe('ep-5:50#0');
    expect(reconciled.simPatches[1]!.status).toBe('active');
    expect(reconciled.simPatches[2]!.manifestedPatchId).toBe('ep-4:40#0');
    expect(reconciled.ripples[0]!.status).toBe('manifested_in_prose');
    expect(reconciled.ripples[0]!.manifestedPatchId).toBe('ep-5:50#0');
    expect(reconciled.actorClocks[0]!.steps[0]!.status).toBe('manifested_in_prose');

    // Verify zero double-counting when merged with CR49 derived patch
    const derivedWorldPatch: WorldPatch = {
      id: 'ep-5:50#0',
      sliceId: 'ep-5:50',
      subjectId: 'char-s1',
      axis: 'physical',
      path: '/location',
      op: 'replace',
      value: 'loc-dock',
      storyTime: 50,
      source: 'derived',
      createdAt: '2026-11-20T09:00:00Z',
    };
    const merged = mergeEffectiveWorldOverlays({
      projectId: 'proj-1',
      derivedPatches: [derivedWorldPatch],
      undercurrentPatches: reconciled.simPatches,
    });
    const locEntries = merged.entries.filter(
      (e) => e.subjectId === 'char-s1' && e.fieldKey === '/location',
    );
    expect(locEntries).toHaveLength(1);
    expect(locEntries[0]!.displayOrigin).toBe('derived');
    expect(merged.skippedInactiveUndercurrentCount).toBe(2); // sp-1 + sp-old skipped
  });

  it('evaluateWorldSimTickTrigger: passive_ledger 与静默老书零触发；StoryUnit 收尾与 Δt >= 3 天精准触发', () => {
    const outlines: EpisodeOutline[] = [
      {
        id: 'ep-1',
        index: 0,
        title: '起局',
        summary: '',
        status: 'drafted',
        unit_ref: 'u-1',
        unit_phase: 'setup',
      } as EpisodeOutline,
      {
        id: 'ep-2',
        index: 1,
        title: '升温',
        summary: '',
        status: 'drafted',
        unit_ref: 'u-1',
        unit_phase: 'escalate',
      } as EpisodeOutline,
      {
        id: 'ep-3',
        index: 2,
        title: '收网',
        summary: '',
        status: 'drafted',
        unit_ref: 'u-1',
        unit_phase: 'harvest',
      } as EpisodeOutline,
    ];

    // passive_ledger -> never triggers even at harvest + 10 days
    expect(
      evaluateWorldSimTickTrigger({
        episodeId: 'ep-3',
        configuredAutonomyMode: 'passive_ledger',
        hasAnyNpcAutonomy: true,
        isNewOrEnabledProject: true,
        explicitStoryTimeDeltaDays: 10,
        episodeOutlines: outlines,
      }),
    ).toMatchObject({
      shouldTrigger: false,
      autonomyMode: 'passive_ledger',
      reason: 'passive_ledger',
    });

    // Legacy silent fallback -> never triggers
    expect(
      evaluateWorldSimTickTrigger({
        episodeId: 'ep-3',
        configuredAutonomyMode: undefined,
        hasAnyNpcAutonomy: false,
        isNewOrEnabledProject: false,
        explicitStoryTimeDeltaDays: 10,
        episodeOutlines: outlines,
      }),
    ).toMatchObject({
      shouldTrigger: false,
      autonomyMode: 'passive_ledger',
      reason: 'passive_ledger',
    });

    // undercurrent_auto + mid-unit + delta 1 day -> does NOT trigger
    expect(
      evaluateWorldSimTickTrigger({
        episodeId: 'ep-2',
        configuredAutonomyMode: 'undercurrent_auto',
        explicitStoryTimeDeltaDays: 1,
        episodeOutlines: outlines,
      }),
    ).toMatchObject({
      shouldTrigger: false,
      autonomyMode: 'undercurrent_auto',
      reason: 'threshold_not_met',
    });

    // undercurrent_auto + StoryUnit harvest boundary -> triggers story_unit_boundary
    expect(
      evaluateWorldSimTickTrigger({
        episodeId: 'ep-3',
        configuredAutonomyMode: 'undercurrent_auto',
        explicitStoryTimeDeltaDays: 0,
        episodeOutlines: outlines,
      }),
    ).toMatchObject({
      shouldTrigger: true,
      autonomyMode: 'undercurrent_auto',
      triggerKind: 'story_unit_boundary',
      isStoryUnitBoundary: true,
    });

    // sandbox_emergent + Δt >= 3 days via scene storyTimeLabel -> triggers story_time_jump
    const sg: SceneGraph = {
      nodes: [
        makeScene({ id: 's1', episodeId: 'ep-1', storyTime: 1, storyTimeLabel: '第1天清晨' }),
        makeScene({ id: 's2', episodeId: 'ep-2', storyTime: 2, storyTimeLabel: '第5天黄昏' }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 1,
      updatedBy: 'agent',
    };
    expect(
      evaluateWorldSimTickTrigger({
        episodeId: 'ep-2',
        configuredAutonomyMode: 'sandbox_emergent',
        episodeOutlines: outlines,
        sceneGraph: sg,
      }),
    ).toMatchObject({
      shouldTrigger: true,
      autonomyMode: 'sandbox_emergent',
      triggerKind: 'story_time_jump',
      storyTimeDeltaDays: 4,
    });
  });

  it('world-merge-node 与 buildExtractionSegment 挂载后：对账执行且 scheduleWorldSimTick 异步非阻断（绝不阻塞主链）', async () => {
    let resolveSlowTick!: () => void;
    let slowTickCompleted = false;
    const scheduleSpy = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowTick = () => {
            slowTickCompleted = true;
            resolve();
          };
        }),
    );
    const reconcileSpy = vi.fn(async ({ derivedPatches }) => ({
      manifestedPatchCount: derivedPatches.length,
      manifestedRippleCount: 0,
      manifestedStepCount: 0,
      manifestedPatches: derivedPatches.map(
        (dp: { patchId: string; subjectId: string; axis: 'physical'; targetRef: string }) => ({
          simPatchId: 'sp-1',
          manifestedPatchId: dp.patchId,
          subjectId: dp.subjectId,
          axis: dp.axis,
          targetRef: dp.targetRef,
        }),
      ),
    }));

    const nodes = buildExtractionSegment({
      llmDeps: { generate: vi.fn() as never },
      writeWorldEvents: vi.fn(),
      projectPath: '/test/project',
      reconcileUndercurrentManifestation: reconcileSpy,
      scheduleWorldSimTick: scheduleSpy,
    });
    const mergeDef = nodes.find((n) => n.id === 'world-merge-node');
    expect(mergeDef).toBeDefined();

    const startedAt = Date.now();
    const res = await mergeDef!.node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-3' },
        'world_events.physical': {
          storyTime: 30,
          title: '收网',
          subjects: [{ id: 'char-s1', type: 'character', name: '沈砚' }],
          patches: [
            {
              subjectId: 'char-s1',
              axis: 'physical',
              path: '/location',
              op: 'replace',
              value: 'loc-dock',
            },
          ],
          outcome: 'succeeded',
        },
        'world_events.cognitive': {
          storyTime: 30,
          title: 'c',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.emotional': {
          storyTime: 30,
          title: 'e',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.relational': {
          storyTime: 30,
          title: 'r',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.factional': {
          storyTime: 30,
          title: 'f',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        world_sim_autonomy_mode: 'undercurrent_auto',
        world_sim_story_time_delta_days: 4,
      }),
      requirement: '',
    });
    const elapsedMs = Date.now() - startedAt;

    // Must return immediately while slowTick is still pending (zero blocking!)
    expect(slowTickCompleted).toBe(false);
    expect(elapsedMs).toBeLessThan(200);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(scheduleSpy.mock.calls[0]![0]).toMatchObject({
      projectPath: '/test/project',
      episodeId: 'ep-3',
      autonomyMode: 'undercurrent_auto',
      triggerKind: 'story_time_jump',
      storyTimeDeltaDays: 4,
      manifestedCount: 1,
    });

    const artifact = res.artifact as WorldStateEventsArtifact;
    expect(artifact.worldSimV2).toMatchObject({
      manifestedPatchCount: 1,
      tickScheduled: true,
      autonomyMode: 'undercurrent_auto',
      triggerKind: 'story_time_jump',
    });

    resolveSlowTick();
    await Promise.resolve();
    expect(slowTickCompleted).toBe(true);
  });

  it('passive_ledger 下 world-merge-node 绝不调用 scheduleWorldSimTick', async () => {
    const scheduleSpy = vi.fn();
    const mergeNode = createWorldMergeNode({
      writeWorldEvents: vi.fn(),
      scheduleWorldSimTick: scheduleSpy,
    });
    const res = await mergeNode.run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep-3' },
        'world_events.physical': {
          storyTime: 30,
          title: 'p',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.cognitive': {
          storyTime: 30,
          title: 'c',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.emotional': {
          storyTime: 30,
          title: 'e',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.relational': {
          storyTime: 30,
          title: 'r',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        'world_events.factional': {
          storyTime: 30,
          title: 'f',
          subjects: [],
          patches: [],
          outcome: 'succeeded',
        },
        world_sim_autonomy_mode: 'passive_ledger',
        world_sim_story_unit_boundary: true,
        world_sim_story_time_delta_days: 10,
      }),
      requirement: '',
    });
    expect(scheduleSpy).not.toHaveBeenCalled();
    const artifact = res.artifact as WorldStateEventsArtifact;
    expect(artifact.worldSimV2?.tickScheduled).toBe(false);
    expect(artifact.worldSimV2?.skippedReason).toBe('passive_ledger');
  });
});

describe('Wave 9A.2: B→A 自然晋升探测（S 级因果边权重 + AuthorLock 尊重）', () => {
  it('B 级角色满足 sTierCausalEdgeCount >= 2 && presentChapters >= 2（derived + undercurrent）时产出 PromotionRecommendation，且不改写原卡 characterTier', () => {
    const sHero: AssetCard = {
      id: 'char-s-hero',
      type: 'character',
      name: '林渊',
      characterTier: 'S',
    } as AssetCard;
    const sRival: AssetCard = {
      id: 'char-s-rival',
      type: 'character',
      name: '沈砚',
      characterTier: 'S',
    } as AssetCard;
    const bRising: AssetCard = {
      id: 'char-b-rising',
      type: 'character',
      name: '白掌柜',
      characterTier: 'B',
      desireAndBottomline: { coreDesire: '保住盐号并摆脱官府控制' },
    } as AssetCard;
    const bLocked: AssetCard = {
      id: 'char-b-locked',
      type: 'character',
      name: '铁面守卫',
      characterTier: 'B',
      locked: true,
      lockScope: 'core_identity',
    } as AssetCard;
    const bInsufficient: AssetCard = {
      id: 'char-b-low',
      type: 'character',
      name: '路人掌柜',
      characterTier: 'B',
    } as AssetCard;

    const undercurrentEdges: WorldSimEdge[] = [
      {
        simEdgeId: 'se-1',
        projectId: 'proj-1',
        simTickId: 'tick-1',
        track: 'history',
        fromActorId: 'char-b-rising',
        toActorId: 'char-s-rival',
        relationType: 'secret_debt',
        sentiment: 'tense',
        summary: '白掌柜暗中掌握沈砚的私盐把柄',
        status: 'active',
        createdAt: '2026-11-20T08:00:00Z',
      },
      // Belief edge & rolled_back edge must NOT count toward objective causal weight
      {
        simEdgeId: 'se-belief',
        projectId: 'proj-1',
        simTickId: 'tick-1',
        track: 'belief',
        observerId: 'char-s-hero',
        fromActorId: 'char-b-low',
        toActorId: 'char-s-rival',
        relationType: 'suspected_spy',
        summary: '单向怀疑',
        status: 'active',
        createdAt: '2026-11-20T08:00:00Z',
      },
      {
        simEdgeId: 'se-rolled-back',
        projectId: 'proj-1',
        simTickId: 'tick-0',
        track: 'history',
        fromActorId: 'char-b-low',
        toActorId: 'char-s-hero',
        relationType: 'ally',
        summary: '已回滚边',
        status: 'rolled_back',
        createdAt: '2026-11-20T07:00:00Z',
      },
    ];

    const input = {
      assetCards: [sHero, sRival, bRising, bLocked, bInsufficient],
      mentionRows: [
        {
          entryId: 'char-b-rising',
          episodeId: 'ep-1',
          presence: 'present',
          coarseCount: 3,
          stateChanged: 0,
        },
        {
          entryId: 'char-b-rising',
          episodeId: 'ep-2',
          presence: 'present',
          coarseCount: 4,
          stateChanged: 1,
        },
        {
          entryId: 'char-b-locked',
          episodeId: 'ep-1',
          presence: 'present',
          coarseCount: 6,
          stateChanged: 1,
        },
        {
          entryId: 'char-b-locked',
          episodeId: 'ep-2',
          presence: 'present',
          coarseCount: 6,
          stateChanged: 1,
        },
        {
          entryId: 'char-b-locked',
          episodeId: 'ep-3',
          presence: 'present',
          coarseCount: 6,
          stateChanged: 1,
        },
        {
          entryId: 'char-b-locked',
          episodeId: 'ep-4',
          presence: 'present',
          coarseCount: 6,
          stateChanged: 1,
        },
        {
          entryId: 'char-b-low',
          episodeId: 'ep-1',
          presence: 'present',
          coarseCount: 2,
          stateChanged: 0,
        },
        {
          entryId: 'char-b-low',
          episodeId: 'ep-2',
          presence: 'present',
          coarseCount: 2,
          stateChanged: 0,
        },
      ],
      relationshipGraph: {
        edges: [
          { from: 'char-s-hero', to: 'char-b-rising', type: 'informant', displayOrigin: 'derived' },
          { from: 'char-s-hero', to: 'char-b-low', type: 'acquaintance', displayOrigin: 'derived' },
          { from: 'char-s-hero', to: 'char-b-locked', type: 'rival', displayOrigin: 'derived' },
          {
            from: 'char-s-rival',
            to: 'char-b-locked',
            type: 'subordinate',
            displayOrigin: 'derived',
          },
        ],
      },
      undercurrentEdges,
    };

    const recs = computePromotionRecommendations(input);
    expect(recs).toHaveLength(1);
    const rec = promotionRecommendationSchema.parse(recs[0]);
    expect(rec.characterId).toBe('char-b-rising');
    expect(rec.fromTier).toBe('B');
    expect(rec.toTier).toBe('A');
    expect(rec.presentChapters).toBe(2);
    expect(rec.sTierCausalEdgeCount).toBe(2);
    expect(rec.evidenceEpisodes).toEqual(['ep-1', 'ep-2']);
    expect(rec.suggestedAgendaSeedReady).toBe(true);

    // Locked card is respected (not recommended) & original card characterTier is NEVER mutated
    const candidates = computeCharacterPromotionCandidates(input);
    expect(candidates.map((c) => c.cardId)).toEqual(['char-b-rising']);
    expect(candidates[0]!.sTierCausalEdgeCount).toBe(2);
    expect(bRising.characterTier).toBe('B');
    expect(bLocked.characterTier).toBe('B');
  });
});
