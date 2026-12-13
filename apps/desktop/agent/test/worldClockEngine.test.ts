import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  CAUSAL_RIPPLE_CHANNEL_FACTORS,
  CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS,
  customWorldTableDefSchema,
  type ActorAgendaClock,
  type CausalRipple,
  type CharacterAssetCard,
  type FactionWorldClock,
  type WorldPatch,
  type WorldSimAtlasOverlay,
} from '@closure/shared-contracts';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { renderTemplate } from '../src/prompt/template';
import {
  auditWorldSimProposal,
  buildActorIsolatedWorldView,
  computeCausalRippleTravelDays,
  createWorldClockEngine,
  filterActiveChessActors,
  propagateCausalRipples,
  runActorAgendaDriver,
  runFactionClockDriver,
  seedActorAgendaClockFromCard,
  serializeActorIsolatedViewForPrompt,
  shouldTriggerAutoWorldSimTick,
  type SafetyAnchorInput,
  type WorldClockEnginePorts,
  type WorldSimCommitPayload,
  type WorldSimCustomTableSnapshot,
  type WorldSimEngineStateSnapshot,
  type WorldSimLlmTickInput,
} from '../src/worldSim/index';
import {
  getPostWorldMergeUndercurrentReconciler,
  getWorldSimTickScheduler,
  setPostWorldMergeUndercurrentReconciler,
  setWorldSimTickScheduler,
  type ScheduleWorldSimTickPayload,
  type UndercurrentManifestationHookInput,
} from '../src/index';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORLD_SIM_SRC_DIR = path.resolve(__dirname, '..', 'src', 'worldSim');

function makeCharacterCard(
  id: string,
  name: string,
  overrides: Partial<CharacterAssetCard> = {},
): CharacterAssetCard {
  return {
    id,
    type: 'character',
    name,
    status: 'active',
    ...overrides,
  } as CharacterAssetCard;
}

function makeTestAtlasWorkspace(): AtlasWorkspace {
  return {
    schemaVersion: 1,
    projectId: 'proj_test',
    revision: 1,
    history: [],
    receipts: {},
    domains: {
      dom_main: {
        version: 1,
        domainId: 'dom_main',
        title: '九州主域',
        geometryKind: 'topology',
        dimension: 2,
        capabilities: {
          read: true,
          write: true,
          compute: ['finite-route'],
          generate: [],
          render: [],
        },
        ruleRefs: [],
      },
    },
    frames: {},
    floors: {},
    objects: {
      node_border: {
        version: 1,
        objectId: 'node_border',
        kind: 'settlement',
        title: '边陲青石城',
        domainId: 'dom_main',
        sourceRefs: [],
        adoption: 'adopted',
      },
      node_pass: {
        version: 1,
        objectId: 'node_pass',
        kind: 'landmark',
        title: '断龙峡关卡',
        domainId: 'dom_main',
        sourceRefs: [],
        adoption: 'adopted',
      },
      node_relay: {
        version: 1,
        objectId: 'node_relay',
        kind: 'settlement',
        title: '南境商镇',
        domainId: 'dom_main',
        sourceRefs: [],
        adoption: 'adopted',
      },
      node_capital: {
        version: 1,
        objectId: 'node_capital',
        kind: 'settlement',
        title: '宗门总坛',
        domainId: 'dom_main',
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    connections: {
      // 短路：border -> pass (1d) -> capital (1d) = 2d
      conn_short_1: {
        version: 1,
        connectionId: 'conn_short_1',
        from: { objectId: 'node_border' },
        destination: { kind: 'object', objectId: 'node_pass' },
        direction: 'bidirectional',
        passageKind: 'road',
        duration: { value: 1, unit: 'd' },
        sourceRefs: [],
        adoption: 'adopted',
      },
      conn_short_2: {
        version: 1,
        connectionId: 'conn_short_2',
        from: { objectId: 'node_pass' },
        destination: { kind: 'object', objectId: 'node_capital' },
        direction: 'bidirectional',
        passageKind: 'road',
        duration: { value: 1, unit: 'd' },
        sourceRefs: [],
        adoption: 'adopted',
      },
      // 绕行商道：border -> relay (2d) -> capital (3d) = 5d
      conn_long_1: {
        version: 1,
        connectionId: 'conn_long_1',
        from: { objectId: 'node_border' },
        destination: { kind: 'object', objectId: 'node_relay' },
        direction: 'bidirectional',
        passageKind: 'road',
        duration: { value: 2, unit: 'd' },
        sourceRefs: [],
        adoption: 'adopted',
      },
      conn_long_2: {
        version: 1,
        connectionId: 'conn_long_2',
        from: { objectId: 'node_relay' },
        destination: { kind: 'object', objectId: 'node_capital' },
        direction: 'bidirectional',
        passageKind: 'road',
        duration: { value: 3, unit: 'd' },
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    assets: {},
  };
}

function makeSiegeCustomTable(): WorldSimCustomTableSnapshot {
  return {
    tableId: 'tbl_siege_supply',
    def: customWorldTableDefSchema.parse({
      tableId: 'tbl_siege_supply',
      schemaVersion: 1,
      name: '青石城围城军备表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'id',
      columns: [
        { key: 'grain', label: '军粮', type: 'bounded_meter', min: 0, max: 1000 },
        { key: 'garrison', label: '守军人数', type: 'number', min: 0 },
        { key: 'morale', label: '军心', type: 'bounded_meter', min: 0, max: 100 },
        { key: 'silver', label: '军饷', type: 'currency', min: 0 },
        { key: 'reinforce_cd', label: '援军冷却', type: 'cooldown_timer' },
      ],
      invariants: [],
      promptTier: 'scene_brief',
    }),
    rows: [
      {
        rowKey: 'border_city',
        values: {
          grain: 350,
          garrison: 30,
          morale: 35,
          silver: 100,
          reinforce_cd: 5,
        },
      },
    ],
  };
}

function makeActorClock(
  actorId: string,
  actorName: string,
  overrides: Partial<ActorAgendaClock> = {},
): ActorAgendaClock {
  return {
    clockId: `clock_${actorId}`,
    projectId: 'proj_test',
    actorId,
    actorName,
    tier: 'A',
    agendaTitle: `${actorName}暗中布局`,
    publicStance: '维持表面同盟',
    privateScheme: '暗中吞并矿脉',
    activeSuperiorityChips: ['掌握城防兵权', '掌控商路情报网'],
    flipThreshold: {
      ruleSummary: '军饷断绝且遭盟友出卖',
      currentPressure: 20,
      triggered: false,
    },
    steps: [
      {
        stepId: `step_${actorId}_1`,
        order: 1,
        title: '调拨暗桩控制南门',
        defaultUnmannedAction: '派亲信接管南门税卡并截留军粮',
        triggerCondition: { targetStoryTimeDays: 1 },
        status: 'pending',
      },
    ],
    unmannedOutcome: '控制边城命脉',
    authorOverride: 'none',
    origin: 'seed_from_card',
    updatedAt: '2026-11-20T00:00:00.000Z',
    ...overrides,
  };
}

describe('WorldClockEngine Prompts YAML 契约', () => {
  it('world-sim-tick-agent.yaml 与 world-sim-auditor-agent.yaml 可正常加载并无残留占位符', async () => {
    const tickPrompt = await loadAgentPrompt('world-sim-tick-agent');
    expect(tickPrompt.system.length).toBeGreaterThan(100);
    expect(tickPrompt.userTemplate).toContain('{{isolatedActorViews}}');
    expect(tickPrompt.userTemplate).toContain('{{autonomyMode}}');
    const renderedTick = renderTemplate(tickPrompt.userTemplate, {
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: '3',
      asOfEpisodeId: 'ep_10',
      isolatedActorViews: '【视界测试】',
      encounterGroups: '[]',
      factionClockSnapshots: '[]',
      worldGuardrails: '{}',
    });
    expect(renderedTick).not.toMatch(/\{\{\w+\}\}/);

    const auditPrompt = await loadAgentPrompt('world-sim-auditor-agent');
    expect(auditPrompt.system.length).toBeGreaterThan(100);
    expect(auditPrompt.userTemplate).toContain('{{proposalJson}}');
    expect(auditPrompt.userTemplate).toContain('{{cognitionWhitelistSummary}}');
    const renderedAudit = renderTemplate(auditPrompt.userTemplate, {
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep_10',
      proposalJson: '{}',
      worldConstitution: '[]',
      outlineSummary: '主线稳步推进',
      cognitionWhitelistSummary: '无',
    });
    expect(renderedAudit).not.toMatch(/\{\{\w+\}\}/);
  });
});

describe('驱动一：S/A 级硬过滤 × CognitionGraph 物理认知裁切 × 四类 NPC↔NPC 交互', () => {
  it('S/A 级硬过滤：B/C 级及已死亡/弃用角色零计算，npcAutonomy 仅作只读种子不改原卡', () => {
    const cardS = Object.freeze(
      makeCharacterCard('char_s', '林渊', {
        characterTier: 'S',
        locked: true,
        lockScope: 'core_identity',
        npcAutonomy: Object.freeze({
          independentAgenda: '暗查宗门古玉下落',
          localSuperiority: '掌宗门暗卫；握执法堂令牌',
          resourceCeiling: '最多调动三百精锐',
          flipPrerequisites: '师门真相暴露且遭长老背刺',
        }),
      }),
    );
    const cardA = makeCharacterCard('char_a', '赵无极', {
      characterTier: 'A',
      npcAutonomy: {
        independentAgenda: '暗中克扣城防军粮',
        localSuperiority: '掌控边城粮仓与税卡',
        flipPrerequisites: '私吞军粮东窗事发',
      },
    });
    const cardB = makeCharacterCard('char_b', '王二麻子', { characterTier: 'B' });
    const cardC = makeCharacterCard('char_c', '酒馆小二', { characterTier: 'C' });
    const cardDead = makeCharacterCard('char_dead', '陨落长老', {
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '不应继续推演' },
    });

    const filtered = filterActiveChessActors([cardS, cardA, cardB, cardC, cardDead], undefined, {
      char_dead: 'deceased',
    });
    expect(filtered.eligible.map((a) => `${a.card.id}:${a.tier}`)).toEqual([
      'char_s:S',
      'char_a:A',
    ]);
    expect(filtered.skippedLowTierIds).toEqual(['char_b', 'char_c']);

    // seed 不修改冻结卡片
    const seeded = seedActorAgendaClockFromCard({
      projectId: 'proj_test',
      card: cardS,
      tier: 'S',
    });
    expect(seeded.actorId).toBe('char_s');
    expect(seeded.activeSuperiorityChips).toEqual(['掌宗门暗卫', '握执法堂令牌']);
    expect(cardS.npcAutonomy?.independentAgenda).toBe('暗查宗门古玉下落');

    // runActorAgendaDriver 中 B/C 级即使存在历史残留时钟也被完全零计算跳过
    const driverRes = runActorAgendaDriver({
      projectId: 'proj_test',
      simTickId: 'tick_1',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      currentStoryTimeDays: 10,
      assetCards: [cardS, cardA, cardB, cardC, cardDead],
      actorStatuses: { char_dead: 'deceased' },
      existingClocks: [makeActorClock('char_b', '王二麻子'), makeActorClock('char_c', '酒馆小二')],
    });
    expect(driverRes.isolatedViewsByActor['char_b']).toBeUndefined();
    expect(driverRes.isolatedViewsByActor['char_c']).toBeUndefined();
    expect(driverRes.isolatedViewsByActor['char_dead']).toBeUndefined();
    expect(
      driverRes.clockUpdates.some((u) => u.actorId === 'char_b' || u.actorId === 'char_c'),
    ).toBe(false);
    expect(driverRes.clockUpdates.map((u) => u.actorId).sort()).toEqual(['char_a', 'char_s']);
  });

  it('CognitionGraph 物理认知裁切：删除 unaware 主角秘密与在途涟漪，将 false_belief 置为第一决策依据', () => {
    const secretText = '主角林渊身怀上古混沌青莲且已潜入密库';
    const rivalSecretText = '大长老已在三更时分偷偷联络魔宗';
    const inTransitRipple: CausalRipple = {
      rippleId: 'rip_transit_1',
      projectId: 'proj_test',
      simTickId: 'tick_prev',
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      originEventSummary: '边城内门弟子已被林渊当场斩杀',
      channelKind: 'express_courier',
      departStoryTimeDays: 5,
      etaStoryTimeDays: 12,
      targetActorIds: ['char_zhao'],
      expectedConsequenceKind: 'lagged_antagonist_reaction',
      status: 'in_transit',
      createdAt: '2026-11-20T00:00:00.000Z',
    };
    const arrivedRipple: CausalRipple = {
      ...inTransitRipple,
      rippleId: 'rip_arrived_1',
      originEventSummary: '南境粮价已暴涨三成',
      etaStoryTimeDays: 6,
      status: 'arrived',
    };
    const cogPatches: WorldPatch[] = [
      {
        id: 'wp_cog_1',
        sliceId: 'slice_ep4',
        subjectId: 'char_zhao',
        axis: 'cognitive',
        path: '/misunderstands/protag_strength',
        op: 'replace',
        value: '以为林渊经脉已废、修为跌至炼气一层',
        storyTime: 4,
        source: 'derived',
      },
    ];

    const view = buildActorIsolatedWorldView({
      actorId: 'char_zhao',
      actorName: '赵无极',
      asOfEpisodeId: 'ep_8',
      actorLocationNodeId: 'node_capital',
      worldFacts: [
        {
          factId: 'secret_protag_lotus',
          summary: secretText,
          isSecret: true,
          sourceActorId: 'char_protag',
          secretLeakTokens: ['混沌青莲'],
        },
        {
          factId: 'secret_elder_plot',
          summary: rivalSecretText,
          isSecret: true,
          sourceActorId: 'char_elder',
        },
        {
          factId: 'fact_ally_loyalty',
          summary: '副将陈默其实已暗中投靠主角',
          isSecret: true,
          sourceActorId: 'char_chen',
          secretLeakTokens: ['暗中投靠主角'],
        },
        {
          factId: 'fact_public_tax',
          summary: '朝廷本季加征边税两成',
        },
      ],
      actorCognitionRecords: [
        { factId: 'secret_protag_lotus', status: 'unaware' },
        {
          factId: 'fact_ally_loyalty',
          status: 'deceived',
          perceivedSummary: '副将陈默对自己忠心耿耿、可托付粮仓钥匙',
        },
      ],
      worldPatches: cogPatches,
      arrivedRipples: [arrivedRipple],
      inTransitRipples: [inTransitRipple],
    });

    // 1. 物理删除 unaware 主角秘密、他方密谋及未抵达涟漪
    expect(view.prunedUnawareCount).toBe(2);
    expect(view.prunedSecretFactIds).toContain('secret_protag_lotus');
    expect(view.prunedSecretFactIds).toContain('secret_elder_plot');
    expect(view.prunedSecretFactIds).toContain('ripple:rip_transit_1');
    expect(view.allowedEvidenceFactIds).not.toContain('secret_protag_lotus');
    expect(view.allowedEvidenceFactIds).not.toContain('secret_elder_plot');
    expect(view.allowedEvidenceFactIds).not.toContain('ripple:rip_transit_1');

    // 2. 已抵达涟漪与公开常识合法可见
    expect(view.allowedEvidenceFactIds).toContain('ripple:rip_arrived_1');
    expect(view.allowedEvidenceFactIds).toContain('fact_public_tax');

    // 3. false_belief / deceived 位于第一决策依据且零真相泄露
    expect(view.primaryMisbeliefs.length).toBe(2);
    expect(
      view.primaryMisbeliefs.some(
        (m) => m.factId === 'fact_ally_loyalty' && m.status === 'deceived',
      ),
    ).toBe(true);
    expect(
      view.primaryMisbeliefs.some(
        (m) => m.factId === 'protag_strength' && m.status === 'false_belief',
      ),
    ).toBe(true);

    // 4. 序列化 Prompt 绝不泄露任何被裁切秘密原文或关键词
    const promptText = serializeActorIsolatedViewForPrompt(view);
    expect(promptText).toContain('第一决策依据');
    expect(promptText).toContain('副将陈默对自己忠心耿耿');
    expect(promptText).toContain('南境粮价已暴涨三成');
    expect(promptText).not.toContain('混沌青莲');
    expect(promptText).not.toContain(secretText);
    expect(promptText).not.toContain(rivalSecretText);
    expect(promptText).not.toContain('边城内门弟子已被林渊当场斩杀');
    expect(promptText).not.toContain('暗中投靠主角');
  });

  it('四类标准 NPC↔NPC 交互：密约结盟(仅history)、资源争抢(world_sim_v2)、露马脚涟漪、倒戈压力>=80预警与100触发', () => {
    const cardA = makeCharacterCard('actor_a', '赵无极', { characterTier: 'A' });
    const cardB = makeCharacterCard('actor_b', '周沧海', { characterTier: 'A' });
    const cardC = makeCharacterCard('actor_c', '苏冷月', { characterTier: 'S' });
    const table = makeSiegeCustomTable();

    // 1. resource_contest（两人同争 tbl_siege_supply:border_city:grain）+ slip_and_intel_leak + flipWarning(85)
    const clockA = makeActorClock('actor_a', '赵无极', {
      flipThreshold: { ruleSummary: '军粮见底', currentPressure: 85, triggered: false },
      steps: [
        {
          stepId: 's_a1',
          order: 1,
          title: '强征边城军粮',
          defaultUnmannedAction: '夜间强调边城军粮入私库',
          triggerCondition: { targetStoryTimeDays: 2, requiredLocationId: 'node_border' },
          resourceDependencies: [
            {
              kind: 'custom_table_cell',
              refId: 'tbl_siege_supply:border_city:grain',
              requirement: '军粮储备',
            },
          ],
          detectableSlipCue: '运粮车队在北门留下青铜印记车辙',
          status: 'pending',
        },
      ],
    });
    const clockB = makeActorClock('actor_b', '周沧海', {
      flipThreshold: { ruleSummary: '遭主公猜忌', currentPressure: 100, triggered: false },
      steps: [
        {
          stepId: 's_b1',
          order: 1,
          title: '截胡军粮补给',
          defaultUnmannedAction: '派黑市商队高价套购边城军粮',
          triggerCondition: { targetStoryTimeDays: 2, requiredLocationId: 'node_border' },
          resourceDependencies: [
            {
              kind: 'custom_table_cell',
              refId: 'tbl_siege_supply:border_city:grain',
              requirement: '军粮储备',
            },
            { kind: 'ally_actor', refId: 'actor_c', requirement: '名义盟友' },
          ],
          status: 'pending',
        },
      ],
    });

    const res = runActorAgendaDriver({
      projectId: 'proj_test',
      simTickId: 'tick_inter',
      autonomyMode: 'sandbox_emergent',
      storyTimeDeltaDays: 3,
      currentStoryTimeDays: 5,
      assetCards: [cardA, cardB, cardC],
      existingClocks: [clockA, clockB],
      customTables: [table],
      actorLocationNodeIds: { actor_a: 'node_border', actor_b: 'node_border' },
      llmDecisions: [],
    });

    // resource_contest 产生 source='world_sim_v2' 扣减与 history 紧张边
    expect(res.customTableMutations.length).toBeGreaterThanOrEqual(1);
    expect(res.customTableMutations[0]!.source).toBe('world_sim_v2');
    expect(
      res.edges.some(
        (e) => e.edge.relationType === 'resource_contest' && e.edge.track === 'history',
      ),
    ).toBe(true);

    // alliance_formed（sandbox_emergent 同地盘 node_border）仅写 history 轨，零 belief 边
    const allianceEdges = res.edges.filter((e) => e.edge.relationType === 'secret_alliance');
    expect(allianceEdges.length).toBeGreaterThanOrEqual(1);
    expect(allianceEdges.every((e) => e.edge.track === 'history')).toBe(true);
    expect(res.edges.some((e) => e.edge.track === 'belief')).toBe(false);

    // slip_and_intel_leak 产生延迟涟漪种子
    expect(res.rippleSeeds.some((s) => s.originEventSummary.includes('青铜印记车辙'))).toBe(true);

    // betrayal_or_flip：actor_a 压力 >= 80 进预警但未倒戈；actor_b 压力 100 触发倒戈并写 history 背叛边
    const warnA = res.flipWarnings.find((w) => w.actorId === 'actor_a');
    expect(warnA).toBeDefined();
    expect(warnA!.currentPressure).toBeGreaterThanOrEqual(ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD);
    expect(warnA!.triggered).toBe(false);

    const warnB = res.flipWarnings.find((w) => w.actorId === 'actor_b');
    expect(warnB?.triggered).toBe(true);
    expect(
      res.edges.some(
        (e) =>
          e.edge.fromActorId === 'actor_b' &&
          e.edge.sentiment === 'betrayed' &&
          e.edge.track === 'history',
      ),
    ).toBe(true);
  });
});

describe('驱动二：势力宏观时钟 × AST 零 eval × 仅写 Atlas 叠层', () => {
  it('按 Δt 执行 AST 安全公式与断言推进时钟，增量标 world_sim_v2，绝不改写作者底图', () => {
    const atlas = Object.freeze(makeTestAtlasWorkspace());
    const table = makeSiegeCustomTable();
    const clock: FactionWorldClock = {
      clockId: 'fc_siege_1',
      projectId: 'proj_test',
      category: 'siege_attrition',
      title: '青石城围城断粮倒计时',
      ownerFactionId: 'fac_northern_army',
      segmentsTotal: 4,
      segmentsFilled: 2,
      stageLabel: '粮草告急',
      customTableBindings: [
        {
          tableId: 'tbl_siege_supply',
          rowKey: 'border_city',
          columnKey: 'grain',
          // 每日消耗 garrison * 2 = 60，3 天消耗 180：350 -> 170 (< 200)
          tickFormulaExpr: 'max(0, grain - garrison * 2)',
          triggerAssertionExpr: 'grain < 200 && morale < 40',
        },
      ],
      affectedAtlasNodeIds: ['node_border'],
      nextStageEffectSummary: '守军军心动摇，城防出现缺口',
      authorOverride: 'none',
      status: 'active',
    };

    const res = runFactionClockDriver({
      projectId: 'proj_test',
      simTickId: 'tick_fac_1',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      currentStoryTimeDays: 10,
      factionClocks: [clock],
      customTables: [table],
      atlasWorkspace: atlas,
    });

    // 1. 扣减公式精确算出 350 - 3 * 60 = 170，并触发 tick_cooldown
    expect(res.customTableMutations).toHaveLength(1);
    expect(res.customTableMutations[0]!.source).toBe('world_sim_v2');
    const setOp = res.customTableMutations[0]!.ops.find((o) => o.op === 'set');
    expect(setOp && 'value' in setOp ? setOp.value : undefined).toBe(170);
    expect(res.customTableMutations[0]!.ops.some((o) => o.op === 'tick_cooldown')).toBe(true);

    // 2. AST 断言 `grain < 200 && morale < 40` 命中，时钟由 2/4 推进至 3/4
    expect(res.updatedClocks).toHaveLength(1);
    expect(res.updatedClocks[0]!.segmentsFilled).toBe(3);
    expect(res.diagnostics[0]!.triggeredAssertions).toEqual(['grain < 200 && morale < 40']);

    // 3. 仅写 WorldSimAtlasOverlay（faction_control + route_blockade），作者底图原封不动
    expect(
      res.atlasOverlays.some(
        (o) => o.kind === 'faction_control' && o.atlasNodeId === 'node_border',
      ),
    ).toBe(true);
    expect(res.atlasOverlays.some((o) => o.kind === 'route_blockade')).toBe(true);
    expect(atlas.objects.node_border.version).toBe(1);
    expect(res.rippleSeeds.length).toBeGreaterThanOrEqual(1);
  });

  it('AST 零 eval 防线：拒绝非法注入表达式，且源码全目录零 eval / new Function', () => {
    const table = makeSiegeCustomTable();
    const evilClock: FactionWorldClock = {
      clockId: 'fc_evil',
      projectId: 'proj_test',
      category: 'market_economy',
      title: '恶意公式测试',
      segmentsTotal: 4,
      segmentsFilled: 0,
      stageLabel: '初始',
      customTableBindings: [
        {
          tableId: 'tbl_siege_supply',
          rowKey: 'border_city',
          columnKey: 'grain',
          tickFormulaExpr: 'eval("999")',
          triggerAssertionExpr: 'constructor.constructor("return true")()',
        },
      ],
      nextStageEffectSummary: '不应执行',
      authorOverride: 'none',
      status: 'active',
    };

    const res = runFactionClockDriver({
      projectId: 'proj_test',
      simTickId: 'tick_evil',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      currentStoryTimeDays: 5,
      factionClocks: [evilClock],
      customTables: [table],
    });
    expect(res.updatedClocks).toHaveLength(0);
    expect(res.diagnostics[0]!.formulaErrors.length).toBeGreaterThanOrEqual(2);

    // 静态检查 worldSim 全部源码严禁使用 eval( 或 new Function(
    const files = [
      'actorAgendaDriver.ts',
      'factionClockDriver.ts',
      'causalRipplePropagator.ts',
      'worldSimAuditor.ts',
      'worldClockEngine.ts',
      'index.ts',
    ];
    for (const file of files) {
      const content = readFileSync(path.join(WORLD_SIM_SRC_DIR, file), 'utf-8');
      expect(content).not.toMatch(/\beval\s*\(/);
      expect(content).not.toMatch(/\bnew\s+Function\s*\(/);
    }
  });
});

describe('驱动三：延迟因果涟漪扩散器（Dijkstra × 4 档通道 × 封锁倍率 × 无 Atlas 降级）', () => {
  it('Atlas Dijkstra 按 4 档通道系数与封锁倍率精确计算耗时，重军遇封路自动绕行', () => {
    const atlas = makeTestAtlasWorkspace();
    const blockadeOverlay: WorldSimAtlasOverlay = {
      overlayId: 'aov_blk_pass',
      projectId: 'proj_test',
      simTickId: 'tick_0',
      kind: 'route_blockade',
      atlasConnectionId: 'conn_short_2',
      routeCondition: 'besieged_closed',
      durationMultiplier: 6,
      status: 'active',
      updatedAt: '2026-11-20T00:00:00.000Z',
    };

    // 无封锁：走 border -> pass -> capital = 2 天
    const instantClear = computeCausalRippleTravelDays({
      atlasWorkspace: atlas,
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      channelKind: 'instant_magical',
    });
    expect(instantClear.travelDays).toBeCloseTo(
      2 * CAUSAL_RIPPLE_CHANNEL_FACTORS.instant_magical,
      4,
    );
    expect(instantClear.pathNodeIds).toEqual(['node_border', 'node_pass', 'node_capital']);

    const courierClear = computeCausalRippleTravelDays({
      atlasWorkspace: atlas,
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      channelKind: 'express_courier',
    });
    expect(courierClear.travelDays).toBeCloseTo(
      2 * CAUSAL_RIPPLE_CHANNEL_FACTORS.express_courier,
      4,
    );

    // 加上断龙峡封锁（besieged_closed, x6）：
    // - heavy_logistics 禁止穿过 besieged_closed，自动绕行南境商镇 (2+3)*2.5 = 12.5d
    const heavyBlocked = computeCausalRippleTravelDays({
      atlasWorkspace: atlas,
      atlasOverlays: [blockadeOverlay],
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      channelKind: 'heavy_logistics',
    });
    expect(heavyBlocked.reachable).toBe(true);
    expect(heavyBlocked.pathNodeIds).toEqual(['node_border', 'node_relay', 'node_capital']);
    expect(heavyBlocked.travelDays).toBeCloseTo(
      5 * CAUSAL_RIPPLE_CHANNEL_FACTORS.heavy_logistics,
      4,
    );

    // - merchant_rumor 走封锁线需 1 + 1*6 = 7d > 绕行商道 5d → 自动选绕行商道 5 * 1.0 = 5d
    const rumorBlocked = computeCausalRippleTravelDays({
      atlasWorkspace: atlas,
      atlasOverlays: [blockadeOverlay],
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      channelKind: 'merchant_rumor',
    });
    expect(rumorBlocked.pathNodeIds).toEqual(['node_border', 'node_relay', 'node_capital']);
    expect(rumorBlocked.travelDays).toBeCloseTo(5.0, 4);

    // - instant_magical 忽略普通陆路围城封锁（除非显式禁制屏蔽），仍 2 * 0.05 = 0.1d
    const magicBypass = computeCausalRippleTravelDays({
      atlasWorkspace: atlas,
      atlasOverlays: [blockadeOverlay],
      originNodeId: 'node_border',
      targetNodeId: 'node_capital',
      channelKind: 'instant_magical',
    });
    expect(magicBypass.travelDays).toBeCloseTo(0.1, 4);
  });

  it('无 Atlas 降级 0.5d/3d/10d/30d 逻辑距离，且未到点不解锁、到点转 arrived 解锁目标人物认知', () => {
    // 1. 降级验证
    const fallbackCross = computeCausalRippleTravelDays({
      atlasWorkspace: null,
      channelKind: 'express_courier',
      fallbackDistanceTier: 'cross_province',
      fallbackBlockadeFactor: 2.0,
    });
    expect(fallbackCross.usedFallback).toBe(true);
    expect(fallbackCross.travelDays).toBeCloseTo(
      CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS.cross_province *
        CAUSAL_RIPPLE_CHANNEL_FACTORS.express_courier *
        2.0,
      4,
    );

    // 2. T=10 发射商旅传闻（cross_province = 10d -> ETA = 20d），此时应为 in_transit、零解锁
    const emitRes = propagateCausalRipples({
      projectId: 'proj_test',
      simTickId: 'tick_t10',
      currentStoryTimeDays: 10,
      existingRipples: [],
      newSeeds: [
        {
          rippleId: 'rip_murder',
          originEventSummary: '边城内门弟子遇袭身亡',
          channelKind: 'merchant_rumor',
          fallbackDistanceTier: 'cross_province',
          targetActorIds: ['sect_master'],
          expectedConsequenceKind: 'lagged_antagonist_reaction',
        },
      ],
    });
    expect(emitRes.updatedRipples).toHaveLength(1);
    expect(emitRes.updatedRipples[0]!.status).toBe('in_transit');
    expect(emitRes.updatedRipples[0]!.etaStoryTimeDays).toBe(20);
    expect(emitRes.cognitionUnlocks).toHaveLength(0);
    expect(emitRes.cognitionPatches).toHaveLength(0);

    // 3. T=15 仍未到点：依然 in_transit、零解锁
    const midRes = propagateCausalRipples({
      projectId: 'proj_test',
      simTickId: 'tick_t15',
      currentStoryTimeDays: 15,
      existingRipples: emitRes.updatedRipples,
      newSeeds: [],
    });
    expect(midRes.newlyArrivedRipples).toHaveLength(0);
    expect(midRes.cognitionUnlocks).toHaveLength(0);

    // 4. T=20 到点：转为 arrived 并解锁 sect_master 认知补丁
    const arriveRes = propagateCausalRipples({
      projectId: 'proj_test',
      simTickId: 'tick_t20',
      currentStoryTimeDays: 20,
      existingRipples: emitRes.updatedRipples,
      newSeeds: [],
    });
    expect(arriveRes.newlyArrivedRipples).toHaveLength(1);
    expect(arriveRes.newlyArrivedRipples[0]!.status).toBe('arrived');
    expect(arriveRes.cognitionUnlocks).toHaveLength(1);
    expect(arriveRes.cognitionUnlocks[0]!.actorId).toBe('sect_master');
    expect(arriveRes.cognitionPatches).toHaveLength(1);
    expect(arriveRes.cognitionPatches[0]!.axis).toBe('cognitive');
    expect(arriveRes.cognitionPatches[0]!.subjectId).toBe('sect_master');
  });
});

describe('WorldClockEngine 三步自动闭环 × AuthorLock 局部剔除 × 三档模式行为', () => {
  function createHarness(state: WorldSimEngineStateSnapshot) {
    const callOrder: string[] = [];
    let capturedAnchor: SafetyAnchorInput | undefined;
    let capturedCommit: WorldSimCommitPayload | undefined;

    const ports: WorldClockEnginePorts = {
      loadState: () => state,
      createSafetyAnchor: (input) => {
        callOrder.push('step2_anchor');
        capturedAnchor = input;
        return {
          saved: true,
          gitAnchorSha: 'sha_anchor_9a2',
          prevSnapshotJson: input.prevSnapshotJson,
        };
      },
      commitTick: (payload) => {
        callOrder.push('step3_commit');
        capturedCommit = payload;
        return {
          committed: true,
          customDeltaIds: payload.customTableMutations.map((m) => `delta_${m.mutationId}`),
        };
      },
      nowIso: () => '2026-11-20T09:00:00.000Z',
    };

    return {
      engine: createWorldClockEngine(ports),
      getCallOrder: () => callOrder,
      getAnchor: () => capturedAnchor,
      getCommit: () => capturedCommit,
    };
  }

  it('三档自主度行为：passive_ledger 与静默兼容老书零开销跳过，shouldTriggerAutoWorldSimTick 精准触发', async () => {
    const baseState: WorldSimEngineStateSnapshot = {
      projectId: 'proj_passive',
      configuredAutonomyMode: 'passive_ledger',
      isNewOrEnabledProject: true,
      assetCards: [
        makeCharacterCard('actor_s', '主角宿敌', {
          characterTier: 'S',
          npcAutonomy: { independentAgenda: '密谋夺权' },
        }),
      ],
      actorClocks: [],
      factionClocks: [],
      ripples: [],
      currentStoryTimeDays: 1,
    };

    const harness = createHarness(baseState);
    const res = await harness.engine.runTick({
      projectId: 'proj_passive',
      triggerKind: 'story_unit_boundary',
      storyTimeDeltaDays: 5,
    });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe('passive_ledger');
    expect(harness.getCallOrder()).toEqual([]);

    // 历史老项目：无 configuredAutonomyMode 且无 npcAutonomy，自动触发静默跳过
    const legacyHarness = createHarness({
      ...baseState,
      configuredAutonomyMode: undefined,
      isNewOrEnabledProject: false,
      assetCards: [makeCharacterCard('char_old', '老书角色', { characterTier: 'B' })],
    });
    const legacyRes = await legacyHarness.engine.runTick({
      projectId: 'proj_passive',
      triggerKind: 'story_time_jump',
      storyTimeDeltaDays: 5,
    });
    expect(legacyRes.skipped).toBe(true);
    expect(legacyRes.skipReason).toBe('legacy_silent_fallback');
    expect(legacyHarness.getCallOrder()).toEqual([]);

    // shouldTriggerAutoWorldSimTick 验证
    expect(
      shouldTriggerAutoWorldSimTick({
        configuredAutonomyMode: 'passive_ledger',
        hasAnyNpcAutonomy: true,
        isStoryUnitBoundary: true,
        storyTimeDeltaDays: 10,
      }).shouldTrigger,
    ).toBe(false);
    expect(
      shouldTriggerAutoWorldSimTick({
        configuredAutonomyMode: 'undercurrent_auto',
        hasAnyNpcAutonomy: true,
        isStoryUnitBoundary: false,
        storyTimeDeltaDays: 2,
      }).shouldTrigger,
    ).toBe(false);
    expect(
      shouldTriggerAutoWorldSimTick({
        configuredAutonomyMode: 'undercurrent_auto',
        hasAnyNpcAutonomy: true,
        isStoryUnitBoundary: false,
        storyTimeDeltaDays: 3,
      }),
    ).toMatchObject({ shouldTrigger: true, triggerKind: 'story_time_jump' });
    expect(
      shouldTriggerAutoWorldSimTick({
        configuredAutonomyMode: 'sandbox_emergent',
        hasAnyNpcAutonomy: true,
        isStoryUnitBoundary: true,
        storyTimeDeltaDays: 0,
      }),
    ).toMatchObject({ shouldTrigger: true, triggerKind: 'story_unit_boundary' });
  });

  it('AuthorLock / core_identity / 认知越权 / AST 不变量局部剔除不崩，其余安全项正常经 Step 2→Step 3 落盘', async () => {
    const lockedFullCard = makeCharacterCard('actor_locked_full', '冰封圣女', {
      characterTier: 'S',
      locked: true,
      lockScope: 'full_card',
      npcAutonomy: { independentAgenda: '绝不应被自动篡改' },
    });
    const lockedCoreCard = makeCharacterCard('actor_core_lock', '铁血将军', {
      characterTier: 'A',
      locked: true,
      lockScope: 'core_identity',
      npcAutonomy: { independentAgenda: '整备北境防线' },
    });
    const freeCard = makeCharacterCard('actor_free', '幕后商贾', {
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '低价收购药材垄断黑市' },
    });

    const table = makeSiegeCustomTable();
    const state: WorldSimEngineStateSnapshot = {
      projectId: 'proj_audit',
      configuredAutonomyMode: 'undercurrent_auto',
      isNewOrEnabledProject: true,
      assetCards: [lockedFullCard, lockedCoreCard, freeCard],
      actorClocks: [
        makeActorClock('actor_locked_full', '冰封圣女'),
        makeActorClock('actor_core_lock', '铁血将军'),
        makeActorClock('actor_free', '幕后商贾'),
      ],
      factionClocks: [],
      ripples: [],
      customTables: [table],
      worldFacts: [
        {
          factId: 'protag_secret_key',
          summary: '主角已偷换宗门宝库钥匙',
          isSecret: true,
          sourceActorId: 'protag',
        },
        {
          factId: 'public_herb_shortage',
          summary: '南境药材因暴雨减产',
        },
      ],
      cognitionByActor: {
        actor_core_lock: [{ factId: 'protag_secret_key', status: 'unaware' }],
        actor_free: [{ factId: 'public_herb_shortage', status: 'true' }],
      },
      currentStoryTimeDays: 5,
      asOfEpisodeId: 'ep_12',
    };

    const harness = createHarness(state);
    const res = await harness.engine.runTick({
      projectId: 'proj_audit',
      triggerKind: 'manual',
      asOfEpisodeId: 'ep_12',
      storyTimeDeltaDays: 3,
      externalLlmDecisions: [
        // 1. 认知越权：铁血将军偷看主角秘密，应被 blocked_cognition_leak 局部剔除
        {
          actorId: 'actor_core_lock',
          clockId: 'clock_actor_core_lock',
          interactionKind: 'step_advance',
          summary: '铁血将军突然针对被偷换的宝库钥匙设伏',
          evidenceFactIds: ['protag_secret_key'],
        },
        // 2. 合法决策：幕后商贾依据公开情报囤积药材（且尝试合理扣减 20 银两）
        {
          actorId: 'actor_free',
          clockId: 'clock_actor_free',
          interactionKind: 'resource_contest',
          summary: '幕后商贾趁暴雨减产收购边城药材',
          evidenceFactIds: ['public_herb_shortage'],
          resourceContestTarget: {
            tableId: 'tbl_siege_supply',
            rowKey: 'border_city',
            columnKey: 'silver',
            subtractAmount: 20,
          },
        },
      ],
      // 3. 越权改设定卡：应被 blocked_author_lock 拦截
      externalCardMutationAttempts: [
        {
          mutationId: 'card_mut_1',
          cardId: 'actor_core_lock',
          patch: { npcAutonomy: { independentAgenda: '篡改核心人设' } },
        },
      ],
    });

    // 整体流程成功不崩溃，Step 2 严格先于 Step 3
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(false);
    expect(harness.getCallOrder()).toEqual(['step2_anchor', 'step3_commit']);
    expect(harness.getAnchor()?.label).toContain('world-sim-v2:tick-');
    expect(res.tick?.auditSummary.safetyAnchorSaved).toBe(true);
    expect(res.tick?.gitAnchorSha).toBe('sha_anchor_9a2');

    // 冲突项全部被精准剔除并记入 blockedAuditLogs 与温和提醒
    expect(res.blockedAuditLogs.some((l) => l.verdict === 'blocked_author_lock')).toBe(true);
    expect(res.blockedAuditLogs.some((l) => l.verdict === 'blocked_cognition_leak')).toBe(true);
    expect(res.gentleReminders.length).toBeGreaterThanOrEqual(2);

    // 冰封圣女(full_card)与铁血将军(认知越权)均未进入落盘时钟；无冲突的幕后商贾正常落盘！
    expect(res.actorClocks.map((c) => c.actorId)).toEqual(['actor_free']);
    expect(res.customTableMutations).toHaveLength(1);
    expect(res.customTableMutations[0]!.source).toBe('world_sim_v2');
    expect(res.tick?.customDeltaIds).toHaveLength(1);
    expect(harness.getCommit()?.actorClocks.map((c) => c.actorId)).toEqual(['actor_free']);
  });

  it('Step 1 审核独立校验：core_identity 字段补丁拦截、AST 透支不变量拦截、undercurrent_auto 禁杀角色拦截', async () => {
    const coreLockedCard = makeCharacterCard('actor_core', '核心反派', {
      characterTier: 'S',
      locked: true,
      lockScope: 'core_identity',
    });
    const unlockedCard = makeCharacterCard('actor_open', '可演化人物', {
      characterTier: 'A',
    });
    const table = makeSiegeCustomTable();

    const auditRes = await auditWorldSimProposal({
      proposal: {
        projectId: 'proj_test',
        simTickId: 'tick_aud',
        autonomyMode: 'undercurrent_auto',
        actorClockUpdates: [],
        factionClockUpdates: [],
        actorPatches: [],
        systemPatches: [
          // 1. 触碰 core_identity 受保护前缀 /npcAutonomy → blocked_author_lock
          {
            simPatchId: 'sp_core_violation',
            projectId: 'proj_test',
            simTickId: 'tick_aud',
            subjectId: 'actor_core',
            axis: 'factional',
            fieldKey: '/npcAutonomy/independentAgenda',
            value: '改写核心独立议程',
            status: 'active',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
          // 2. undercurrent_auto 试图擅自置角色死亡 → blocked_conflict
          {
            simPatchId: 'sp_lethal',
            projectId: 'proj_test',
            simTickId: 'tick_aud',
            subjectId: 'actor_open',
            axis: 'physical',
            fieldKey: '/alive',
            value: false,
            summary: '后台擅自杀死角色',
            status: 'active',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
          // 3. 合法暗流补丁 → passed
          {
            simPatchId: 'sp_safe',
            projectId: 'proj_test',
            simTickId: 'tick_aud',
            subjectId: 'actor_open',
            axis: 'factional',
            fieldKey: '/agenda/progress',
            value: '筹集物资中',
            status: 'active',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
        ],
        ripples: [],
        edges: [],
        atlasOverlays: [],
        customTableMutations: [
          // 4. 透支军饷（100 - 500 = -400 < min 0）→ blocked_table_invariant
          {
            mutationId: 'ctm_overdraft',
            tableId: 'tbl_siege_supply',
            ops: [{ op: 'subtract', rowKey: 'border_city', column: 'silver', amount: 500 }],
            source: 'world_sim_v2',
            reason: '过度透支军饷',
          },
          // 5. 合法扣减（100 - 30 = 70 >= 0）→ passed
          {
            mutationId: 'ctm_ok',
            tableId: 'tbl_siege_supply',
            ops: [{ op: 'subtract', rowKey: 'border_city', column: 'silver', amount: 30 }],
            source: 'world_sim_v2',
            reason: '正常军费开销',
          },
        ],
      },
      assetCards: [coreLockedCard, unlockedCard],
      isolatedViewsByActor: {},
      customTables: [table],
    });

    expect(auditRes.accepted.patches.map((p) => p.simPatchId)).toEqual(['sp_safe']);
    expect(auditRes.accepted.customTableMutations.map((m) => m.mutationId)).toEqual(['ctm_ok']);
    expect(auditRes.blockedLogs.map((l) => `${l.itemRefId}:${l.verdict}`)).toEqual([
      'sp_core_violation:blocked_author_lock',
      'sp_lethal:blocked_conflict',
      'ctm_overdraft:blocked_table_invariant',
    ]);
  });

  it('轻量语义审核异常时自动温和降级，不阻断整体推演落盘', async () => {
    const freeCard = makeCharacterCard('actor_free', '幕后商贾', {
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '扩张商路' },
    });
    const semanticAuditor = vi.fn(async () => {
      throw new Error('simulated semantic timeout');
    });

    const engine = createWorldClockEngine({
      loadState: () => ({
        projectId: 'proj_deg',
        configuredAutonomyMode: 'undercurrent_auto',
        isNewOrEnabledProject: true,
        assetCards: [freeCard],
        actorClocks: [makeActorClock('actor_free', '幕后商贾')],
        factionClocks: [],
        ripples: [],
        worldFacts: [{ factId: 'f_pub', summary: '边城商道重开' }],
        currentStoryTimeDays: 5,
      }),
      createSafetyAnchor: ({ prevSnapshotJson }) => ({ saved: true, prevSnapshotJson }),
      commitTick: () => ({ committed: true, customDeltaIds: [] }),
      llm: {
        proposeActorMoves: async () => ({
          decisions: [
            {
              actorId: 'actor_free',
              clockId: 'clock_actor_free',
              interactionKind: 'step_advance',
              summary: '幕后商贾借商道重开扩大货栈',
              evidenceFactIds: ['f_pub'],
            },
          ],
        }),
        auditProposal: semanticAuditor,
      },
    });

    const res = await engine.runTick({
      projectId: 'proj_deg',
      triggerKind: 'manual',
      storyTimeDeltaDays: 3,
    });
    expect(semanticAuditor).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    expect(res.actorClocks).toHaveLength(1);
    expect(res.auditLogs.some((l) => l.ruleCode === 'SEMANTIC_AUDIT_DEGRADED')).toBe(true);
  });

  it('可选 LLM 棋手调用物理隔离：按活棋手逐一独立调用，零跨棋手视界/交集串台、拦截跨角色伪造且单点异常不拖垮全局', async () => {
    const cardAlpha = makeCharacterCard('actor_alpha', '玄冥长老', {
      characterTier: 'S',
      npcAutonomy: { independentAgenda: '暗控北境密仓' },
    });
    const cardBeta = makeCharacterCard('actor_beta', '赤焰楼主', {
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '截断南境药路' },
    });
    const cardGamma = makeCharacterCard('actor_gamma', '青霜剑主', {
      characterTier: 'A',
      npcAutonomy: { independentAgenda: '整肃宗门旧账' },
    });
    const cardLow = makeCharacterCard('actor_low', '城门小卒', {
      characterTier: 'B',
    });

    const capturedCalls: WorldSimLlmTickInput[] = [];
    const proposeActorMoves = vi.fn(async (input: WorldSimLlmTickInput) => {
      capturedCalls.push(input);
      if (input.actorId === 'actor_alpha') {
        return {
          decisions: [
            {
              actorId: 'actor_alpha',
              clockId: 'clock_actor_alpha',
              interactionKind: 'step_advance' as const,
              summary: '玄冥长老凭密仓暗语转移玄铁库存',
              evidenceFactIds: ['secret_alpha_vault'],
            },
            // 故意混入越权冒名其他棋手的决策：必须被单棋手隔离层直接过滤
            {
              actorId: 'actor_beta',
              clockId: 'clock_actor_beta',
              interactionKind: 'step_advance' as const,
              summary: '越权冒名赤焰楼主发出的非法指令',
              evidenceFactIds: ['fact_public_weather'],
            },
          ],
        };
      }
      if (input.actorId === 'actor_beta') {
        return {
          decisions: [
            {
              actorId: 'actor_beta',
              clockId: 'clock_actor_beta',
              interactionKind: 'step_advance' as const,
              summary: '赤焰楼主借南境药账抬高丹药价',
              evidenceFactIds: ['secret_beta_ledger'],
            },
          ],
        };
      }
      if (input.actorId === 'actor_gamma') {
        throw new Error('simulated single-actor llm timeout');
      }
      return null;
    });

    const engine = createWorldClockEngine({
      loadState: () => ({
        projectId: 'proj_llm_iso',
        configuredAutonomyMode: 'undercurrent_auto',
        isNewOrEnabledProject: true,
        assetCards: [cardAlpha, cardBeta, cardGamma, cardLow],
        actorClocks: [
          makeActorClock('actor_alpha', '玄冥长老'),
          makeActorClock('actor_beta', '赤焰楼主'),
          makeActorClock('actor_gamma', '青霜剑主'),
        ],
        factionClocks: [],
        ripples: [],
        actorLocationNodeIds: {
          actor_alpha: 'node_border',
          actor_beta: 'node_capital',
          actor_gamma: 'node_capital',
        },
        worldFacts: [
          {
            factId: 'secret_alpha_vault',
            summary: '北境冰窖暗格藏有玄铁密令',
            isSecret: true,
            sourceActorId: 'actor_alpha',
          },
          {
            factId: 'secret_beta_ledger',
            summary: '南境丹阁私账记录了走私清单',
            isSecret: true,
            sourceActorId: 'actor_beta',
          },
          {
            factId: 'fact_public_weather',
            summary: '今冬大雪封山七日',
          },
        ],
        cognitionByActor: {
          actor_alpha: [
            { factId: 'secret_alpha_vault', status: 'true' },
            { factId: 'secret_beta_ledger', status: 'unaware' },
            {
              factId: 'misbelief_alpha',
              status: 'deceived',
              perceivedSummary: '玄冥长老误以为宗门尚未察觉北境暗线',
            },
          ],
          actor_beta: [
            { factId: 'secret_beta_ledger', status: 'true' },
            { factId: 'secret_alpha_vault', status: 'unaware' },
            {
              factId: 'misbelief_beta',
              status: 'deceived',
              perceivedSummary: '赤焰楼主误以为青霜剑主已闭关三月',
            },
          ],
          actor_gamma: [
            { factId: 'secret_alpha_vault', status: 'unaware' },
            { factId: 'secret_beta_ledger', status: 'unaware' },
          ],
        },
        currentStoryTimeDays: 5,
        asOfEpisodeId: 'ep_15',
      }),
      createSafetyAnchor: ({ prevSnapshotJson }) => ({ saved: true, prevSnapshotJson }),
      commitTick: () => ({ committed: true, customDeltaIds: [] }),
      llm: { proposeActorMoves },
      nowIso: () => '2026-11-20T10:00:00.000Z',
    });

    const res = await engine.runTick({
      projectId: 'proj_llm_iso',
      triggerKind: 'manual',
      asOfEpisodeId: 'ep_15',
      storyTimeDeltaDays: 3,
    });

    expect(res.ok).toBe(true);
    // 严格按活跃 S/A 棋手逐一调用（3 次，B 级 actor_low 零调用）
    expect(proposeActorMoves).toHaveBeenCalledTimes(3);
    expect(capturedCalls.map((c) => c.actorId)).toEqual([
      'actor_alpha',
      'actor_beta',
      'actor_gamma',
    ]);

    const alphaCall = capturedCalls[0]!;
    const betaCall = capturedCalls[1]!;
    const gammaCall = capturedCalls[2]!;

    // 1. Alpha 的单次上下文物理不包含 Beta/Gamma 的名字、秘密、误判及无关交集
    expect(alphaCall.isolatedActorViewsText).toContain('玄冥长老');
    expect(alphaCall.isolatedActorViewsText).toContain('北境冰窖暗格藏有玄铁密令');
    expect(alphaCall.isolatedActorViewsText).toContain('玄冥长老误以为宗门尚未察觉北境暗线');
    expect(alphaCall.isolatedActorViewsText).not.toContain('赤焰楼主');
    expect(alphaCall.isolatedActorViewsText).not.toContain('青霜剑主');
    expect(alphaCall.isolatedActorViewsText).not.toContain('南境丹阁私账记录了走私清单');
    expect(alphaCall.isolatedActorViewsText).not.toContain('赤焰楼主误以为青霜剑主已闭关三月');
    expect(alphaCall.encounters).toEqual([]);

    // 2. Beta 的单次上下文物理不包含 Alpha 的秘密与误判，但包含自身在 node_capital 的交集
    expect(betaCall.isolatedActorViewsText).toContain('赤焰楼主');
    expect(betaCall.isolatedActorViewsText).toContain('南境丹阁私账记录了走私清单');
    expect(betaCall.isolatedActorViewsText).toContain('赤焰楼主误以为青霜剑主已闭关三月');
    expect(betaCall.isolatedActorViewsText).not.toContain('玄冥长老');
    expect(betaCall.isolatedActorViewsText).not.toContain('北境冰窖暗格藏有玄铁密令');
    expect(betaCall.isolatedActorViewsText).not.toContain('玄冥长老误以为宗门尚未察觉北境暗线');
    expect(betaCall.encounters.length).toBeGreaterThanOrEqual(1);
    expect(betaCall.encounters.every((e) => e.actorIds.includes('actor_beta'))).toBe(true);

    // 3. Gamma 同样不包含 Alpha/Beta 的秘密
    expect(gammaCall.isolatedActorViewsText).toContain('青霜剑主');
    expect(gammaCall.isolatedActorViewsText).not.toContain('北境冰窖暗格藏有玄铁密令');
    expect(gammaCall.isolatedActorViewsText).not.toContain('南境丹阁私账记录了走私清单');

    // 4. 聚合结果仅保留各棋手自身调用产出的合法决策，跨角色冒名被过滤，且 Gamma 单点超时不影响 Alpha/Beta 落盘
    const alphaClock = res.actorClocks.find((c) => c.actorId === 'actor_alpha');
    const betaClock = res.actorClocks.find((c) => c.actorId === 'actor_beta');
    expect(alphaClock?.recentMoves.some((m) => m.summary.includes('转移玄铁库存'))).toBe(true);
    expect(betaClock?.recentMoves.some((m) => m.summary.includes('抬高丹药价'))).toBe(true);
    expect(betaClock?.recentMoves.some((m) => m.summary.includes('越权冒名'))).toBe(false);
  });

  it('包根出口：正式导出写后暗流对账与推演调度注册钩子供 Shell 装配', () => {
    const prevReconciler = getPostWorldMergeUndercurrentReconciler();
    const prevScheduler = getWorldSimTickScheduler();
    try {
      const reconciler = vi.fn((_input: UndercurrentManifestationHookInput) => undefined);
      const scheduler = vi.fn((_payload: ScheduleWorldSimTickPayload) => undefined);
      setPostWorldMergeUndercurrentReconciler(reconciler);
      setWorldSimTickScheduler(scheduler);
      expect(getPostWorldMergeUndercurrentReconciler()).toBe(reconciler);
      expect(getWorldSimTickScheduler()).toBe(scheduler);
    } finally {
      setPostWorldMergeUndercurrentReconciler(prevReconciler);
      setWorldSimTickScheduler(prevScheduler);
    }
  });
});
