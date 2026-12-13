import { describe, expect, it } from 'vitest';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  CAUSAL_RIPPLE_CHANNEL_FACTORS,
  CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS,
  DRAMATIC_DISCREPANCY_BADGES,
  DRAMATIC_DISCREPANCY_LABELS,
  PRELOAD_BLOCK_CHAR_QUOTAS,
  WORLD_OVERLAY_PRIORITY,
  WORLD_SANDBOX_DEFAULT_ROUNDS,
  WORLD_SANDBOX_MAX_ROUNDS,
  WORLD_SANDBOX_MIN_ROUNDS,
  WORLD_SANDBOX_RECOMMENDED_ACTORS,
  WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  WORLD_SIM_V2_CHANGED_CHANNEL,
  WORLD_SIM_V2_DEFAULT_AUTONOMY_MODE,
  WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS,
  WORLD_SIM_V2_IPC_CHANNELS,
  WORLD_SIM_V2_SANDBOX_DEFAULTS,
  actorAgendaClockSchema,
  assetCardSchema,
  causalRippleSchema,
  characterGraphGetDualTrackSnapshotInputSchema,
  characterGraphGetDualTrackSnapshotResultSchema,
  creativePreferencesSchema,
  deepInquiryAdoptSandboxInputSchema,
  deepInquiryAdoptSandboxResultSchema,
  deepInquiryApplyPlanCandidateViewSchema,
  deepInquiryCreateInputSchema,
  desktopIpcSchema,
  dramaticDiscrepancySchema,
  dramaticMisalignmentSchema,
  dualTrackCharacterGraphSnapshotSchema,
  factionWorldClockSchema,
  inquiryGenrePresetSchema,
  inquiryScenarioIdSchema,
  mergeEffectiveWorldOverlays,
  projectDocumentSchema,
  promotionRecommendationSchema,
  resolveEffectiveWorldSimAutonomyMode,
  worldDisplayOriginSchema,
  worldPatchSchema,
  worldPatchSourceSchema,
  worldSandboxSetupInputSchema,
  worldSimAtlasOverlaySchema,
  worldSimAuditLogSchema,
  worldSimAutonomyModeSchema,
  worldSimDashboardStateSchema,
  worldSimEdgeSchema,
  worldSimPatchSchema,
  worldSimTickSchema,
  worldSimV2GetChapterSubtextPacketInputSchema,
  worldSimV2GetDashboardStateInputSchema,
  worldSimV2OverrideItemInputSchema,
  worldSimV2PromoteCharacterInputSchema,
  worldSimV2RollbackLastTickInputSchema,
  worldSimV2RunManualTickInputSchema,
  worldSimV2SetAutonomyModeInputSchema,
  worldSimulationSheetSchema,
  type ClosureDesktopApi,
  type GraphEdge,
  type GraphRequest,
  type WorldPatch,
  type WorldSimPatch,
  type WorldSimV2DesktopApi,
} from '../src';
import { chapterBriefSchema } from '../src/agent-tools';
import {
  worldOverviewSchema,
  worldSliceDetailSchema,
  worldSubjectDetailSchema,
} from '../src/server';
import { worldFieldClaimSchema } from '../src/contracts/world-field-evidence';

describe('Wave 9A.1 — CR49 禁区与三轨隔离基线', () => {
  it('worldPatchSourceSchema 保持严格两值（derived | amendment），绝不接受 undercurrent', () => {
    expect(worldPatchSourceSchema.options).toEqual(['derived', 'amendment']);
    expect(worldPatchSourceSchema.safeParse('undercurrent').success).toBe(false);
    expect(worldDisplayOriginSchema.options).toEqual(['derived', 'amendment', 'undercurrent']);
    expect(WORLD_OVERLAY_PRIORITY).toEqual({ derived: 0, undercurrent: 1, amendment: 2 });
  });

  it('worldFieldClaimSchema 依然严格只认 derived patch', () => {
    const baseClaim = {
      patch: {
        id: 'p-1',
        sliceId: 'ep-1:1',
        subjectId: 'char-a',
        path: '/hp',
        op: 'replace',
        value: 80,
        axis: 'physical',
        source: 'amendment',
        storyTime: 1,
      },
      generationWitness: {
        episodeId: 'ep-1',
        generation: 1,
        sourceRef: {
          domain: 'world-generation',
          work: { namespace: 'project', id: 'p1' },
          revision: 'rev-1',
          clock: 1,
        },
        basis: {},
      },
      outcome: 'applied',
      relation: 'initial',
      issues: [],
      semanticVerification: 'unverified',
    };
    expect(worldFieldClaimSchema.safeParse(baseClaim).success).toBe(false);
  });
});

describe('Wave 9A.1 — 自主度档位、锁定默认值与老项目静默兼容', () => {
  it('锁定默认值符合蓝图 §七约定', () => {
    expect(worldSimAutonomyModeSchema.options).toEqual([
      'passive_ledger',
      'undercurrent_auto',
      'sandbox_emergent',
    ]);
    expect(WORLD_SIM_V2_DEFAULT_AUTONOMY_MODE).toBe('undercurrent_auto');
    expect(WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS).toBe(3);
    expect(WORLD_SIM_V2_SANDBOX_DEFAULTS).toEqual({
      minActors: 3,
      maxActors: 5,
      defaultRounds: 3,
      minRounds: 2,
      maxRounds: 4,
    });
    expect(ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD).toBe(80);
  });

  it('resolveEffectiveWorldSimAutonomyMode：历史未配且零 npcAutonomy 静默降级为 passive_ledger，新/启用项目默认 undercurrent_auto', () => {
    expect(resolveEffectiveWorldSimAutonomyMode(undefined, false, false)).toBe('passive_ledger');
    expect(resolveEffectiveWorldSimAutonomyMode(null, false, false)).toBe('passive_ledger');
    expect(resolveEffectiveWorldSimAutonomyMode(undefined, false, true)).toBe('undercurrent_auto');
    expect(resolveEffectiveWorldSimAutonomyMode(undefined, true, false)).toBe('undercurrent_auto');
    expect(resolveEffectiveWorldSimAutonomyMode('passive_ledger', true, true)).toBe(
      'passive_ledger',
    );
    expect(resolveEffectiveWorldSimAutonomyMode('sandbox_emergent', false, false)).toBe(
      'sandbox_emergent',
    );
  });

  it('creativePreferencesSchema.worldSimAutonomyMode 与 worldSimAutonomyModeSchema 保持一致且向后兼容', () => {
    expect(creativePreferencesSchema.parse({})).toEqual({});
    expect(
      creativePreferencesSchema.parse({ worldSimAutonomyMode: 'undercurrent_auto' })
        .worldSimAutonomyMode,
    ).toBe('undercurrent_auto');
    expect(
      creativePreferencesSchema.safeParse({ worldSimAutonomyMode: 'invalid_mode' }).success,
    ).toBe(false);
  });
});

describe('Wave 9A.1 — 三驱动与六表模型 Schema 校验', () => {
  it('ActorAgendaClock：校验 S/A 棋手结构、压力阈值、authorOverride 默认 none，拒收 B 级与超限筹码', () => {
    const validClock = actorAgendaClockSchema.parse({
      clockId: 'clk-actor-1',
      projectId: '00001',
      actorId: 'char-zhao',
      actorName: '赵无极',
      tier: 'A',
      agendaTitle: '暗中克扣北境军粮',
      publicStance: '表面力主死守北境关隘',
      privateScheme: '借粮荒逼迫城主让出兵权并密联西戎',
      activeSuperiorityChips: ['掌管北境粮道印信', '城防副将系其门生'],
      flipThreshold: {
        ruleSummary: '若北境粮库密账被主角截获则彻底反水',
        currentPressure: 82,
        triggered: false,
      },
      steps: [
        {
          stepId: 'step-1',
          order: 1,
          title: '以雨季塌方为由截留三成军粮',
          defaultUnmannedAction: '将三成精粮转运至黑石渡私仓',
          triggerCondition: {
            targetEpisodeId: 'ep-12',
            targetStoryTimeDays: 14,
            customTableAssertion: 'grain < 500',
            requiredLocationId: 'atlas-node-heishi',
          },
          resourceDependencies: [
            {
              kind: 'custom_table_cell',
              refId: 'tbl-logistics:north:grain',
              requirement: '粮草存量 >= 300',
            },
          ],
          detectableSlipCue: '黑石渡夜间马车车辙异常深重',
          status: 'in_progress',
        },
      ],
      unmannedOutcome: '北境守军哗变，赵无极接管关隘',
      nextCollisionEpisodeId: 'ep-13',
      origin: 'seed_from_card',
      updatedAt: '2026-11-20T08:00:00Z',
    });

    expect(validClock.authorOverride).toBe('none');
    expect(validClock.flipThreshold.currentPressure).toBe(82);

    expect(actorAgendaClockSchema.safeParse({ ...validClock, tier: 'B' }).success).toBe(false);
    expect(
      actorAgendaClockSchema.safeParse({
        ...validClock,
        activeSuperiorityChips: ['1', '2', '3', '4', '5', '6'],
      }).success,
    ).toBe(false);
    expect(
      actorAgendaClockSchema.safeParse({
        ...validClock,
        flipThreshold: { ...validClock.flipThreshold, currentPressure: 101 },
      }).success,
    ).toBe(false);
  });

  it('FactionWorldClock：校验 2–12 格时钟与 segmentsFilled <= segmentsTotal 不变量', () => {
    const valid = factionWorldClockSchema.parse({
      clockId: 'clk-faction-1',
      projectId: '00001',
      category: 'siege_attrition',
      title: '北境孤城围困损耗',
      segmentsTotal: 6,
      segmentsFilled: 4,
      stageLabel: '军粮见底',
      customTableBindings: [
        {
          tableId: 'tbl-logistics',
          rowKey: 'north-fort',
          columnKey: 'grain',
          tickFormulaExpr: 'max(0, grain - garrison * 2)',
          triggerAssertionExpr: 'grain < 200 && morale < 40',
        },
      ],
      affectedAtlasNodeIds: ['atlas-north-fort'],
      nextStageEffectSummary: '守军士气跌破底线，发生夜间兵变',
      status: 'active',
    });
    expect(valid.authorOverride).toBe('none');

    expect(factionWorldClockSchema.safeParse({ ...valid, segmentsFilled: 7 }).success).toBe(false);
    expect(
      factionWorldClockSchema.safeParse({ ...valid, segmentsTotal: 1, segmentsFilled: 0 }).success,
    ).toBe(false);
  });

  it('CausalRipple / WorldSimTick / WorldSimPatch / WorldSimEdge / AtlasOverlay / AuditLog 全量校验', () => {
    expect(CAUSAL_RIPPLE_CHANNEL_FACTORS).toEqual({
      instant_magical: 0.05,
      express_courier: 0.35,
      merchant_rumor: 1.0,
      heavy_logistics: 2.5,
    });
    expect(CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS).toEqual({
      same_city: 0.5,
      adjacent_region: 3,
      cross_province: 10,
      remote_realm: 30,
    });

    const ripple = causalRippleSchema.parse({
      rippleId: 'rip-1',
      projectId: '00001',
      simTickId: 'tick-1',
      originNodeId: 'node-border',
      targetNodeId: 'node-capital',
      originEventSummary: '主角在边城斩杀青云宗内门执事',
      magnitude: 'faction_wide',
      channelKind: 'express_courier',
      departStoryTimeDays: 10,
      etaStoryTimeDays: 13.5,
      estimatedArrivalEpisodeId: 'ep-15',
      targetActorIds: ['char-sect-master'],
      expectedConsequenceKind: 'lagged_antagonist_reaction',
      status: 'in_transit',
      createdAt: '2026-11-20T08:00:00Z',
    });
    expect(ripple.status).toBe('in_transit');

    const tick = worldSimTickSchema.parse({
      tickId: 'tick-1',
      projectId: '00001',
      triggerKind: 'story_unit_boundary',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-12',
      storyTimeDeltaDays: 3,
      gitAnchorSha: 'a1b2c3d4',
      customDeltaIds: ['delta-101'],
      auditSummary: {
        passedCount: 4,
        blockedCount: 0,
        warningCount: 1,
        safetyAnchorSaved: true,
      },
      status: 'committed',
      createdAt: '2026-11-20T08:00:00Z',
    });
    expect(tick.customDeltaIds).toEqual(['delta-101']);

    const simPatch = worldSimPatchSchema.parse({
      simPatchId: 'sp-1',
      projectId: '00001',
      simTickId: 'tick-1',
      subjectId: 'char-zhao',
      axis: 'factional',
      fieldKey: '/alliance/west-tribe',
      value: 'secret_pact',
      status: 'manifested_in_prose',
      manifestedPatchId: 'wp-900',
      manifestedEpisodeId: 'ep-14',
      createdAt: '2026-11-20T08:00:00Z',
    });
    expect(simPatch.manifestedPatchId).toBe('wp-900');

    expect(
      worldSimEdgeSchema.safeParse({
        simEdgeId: 'se-1',
        projectId: '00001',
        simTickId: 'tick-1',
        track: 'history',
        fromActorId: 'char-zhao',
        toActorId: 'char-khan',
        relationType: 'secret_ally',
        sentiment: 'secret_pact',
        summary: '夜间密会达成军粮交易',
        status: 'active',
        createdAt: '2026-11-20T08:00:00Z',
      }).success,
    ).toBe(true);

    // belief 轨必须带 observerId
    expect(
      worldSimEdgeSchema.safeParse({
        simEdgeId: 'se-2',
        projectId: '00001',
        simTickId: 'tick-1',
        track: 'belief',
        fromActorId: 'char-zhao',
        toActorId: 'char-lord',
        relationType: 'ally',
        summary: '城主仍以为赵无极忠心耿耿',
        status: 'active',
        createdAt: '2026-11-20T08:00:00Z',
      }).success,
    ).toBe(false);

    expect(
      worldSimEdgeSchema.safeParse({
        simEdgeId: 'se-2',
        projectId: '00001',
        simTickId: 'tick-1',
        track: 'belief',
        observerId: 'char-lord',
        fromActorId: 'char-zhao',
        toActorId: 'char-lord',
        relationType: 'ally',
        summary: '城主仍以为赵无极忠心耿耿',
        status: 'active',
        createdAt: '2026-11-20T08:00:00Z',
      }).success,
    ).toBe(true);

    expect(
      worldSimAtlasOverlaySchema.parse({
        overlayId: 'ov-1',
        projectId: '00001',
        simTickId: 'tick-1',
        kind: 'route_blockade',
        atlasConnectionId: 'conn-pass-1',
        routeCondition: 'besieged_closed',
        durationMultiplier: 2.5,
        updatedAt: '2026-11-20T08:00:00Z',
      }).status,
    ).toBe('active');

    expect(
      worldSimAuditLogSchema.parse({
        auditLogId: 'aud-1',
        projectId: '00001',
        simTickId: 'tick-1',
        itemKind: 'actor_agenda',
        itemRefId: 'clk-actor-1',
        verdict: 'blocked_author_lock',
        ruleCode: 'AUTHOR_LOCK_CORE_IDENTITY',
        message: '已拦截触碰 core_identity 锁的提案子项',
        createdAt: '2026-11-20T08:00:00Z',
      }).verdict,
    ).toBe('blocked_author_lock');
  });
});

describe('Wave 9A.1 — mergeEffectiveWorldOverlays 三轨严格优先级合并', () => {
  const mkWorldPatch = (
    overrides: Partial<WorldPatch> &
      Pick<WorldPatch, 'id' | 'subjectId' | 'path' | 'source' | 'storyTime'>,
  ): WorldPatch =>
    worldPatchSchema.parse({
      sliceId: 'ep-10:10',
      op: 'replace',
      axis: 'physical',
      ...overrides,
    });

  const mkSimPatch = (
    overrides: Partial<WorldSimPatch> &
      Pick<WorldSimPatch, 'simPatchId' | 'subjectId' | 'fieldKey' | 'status'>,
  ): WorldSimPatch =>
    worldSimPatchSchema.parse({
      projectId: '00001',
      simTickId: 'tick-1',
      axis: 'physical',
      createdAt: '2026-11-20T08:00:00Z',
      ...overrides,
    });

  it('严格遵守 derived(0) < undercurrent(1, active) < amendment(2) 优先级，不受 storyTime 反向干扰', () => {
    const derivedLoc = mkWorldPatch({
      id: 'wp-d-loc',
      subjectId: 'char-zhao',
      path: '/location',
      value: '北境城',
      source: 'derived',
      storyTime: 10,
    });
    const derivedMood = mkWorldPatch({
      id: 'wp-d-mood',
      subjectId: 'char-zhao',
      path: '/stance',
      axis: 'factional',
      value: '效忠城主',
      source: 'derived',
      storyTime: 10,
    });
    const undercurrentLoc = mkSimPatch({
      simPatchId: 'sp-loc',
      subjectId: 'char-zhao',
      fieldKey: 'location', // 无前导 / 也应与 /location 归一命中
      value: '黑石渡私仓',
      status: 'active',
      storyTime: 12,
    });
    const undercurrentStance = mkSimPatch({
      simPatchId: 'sp-stance',
      subjectId: 'char-zhao',
      axis: 'factional',
      fieldKey: '/stance',
      value: '暗中勾结西戎',
      status: 'active',
      storyTime: 15,
    });
    const amendmentStance = mkWorldPatch({
      id: 'wp-a-stance',
      subjectId: 'char-zhao',
      axis: 'factional',
      path: '/stance',
      value: '奉密旨卧底西戎',
      source: 'amendment',
      storyTime: 11, // 即便 storyTime 更早，amendment 权重 2 仍必须压过 undercurrent(1)
    });

    const view = mergeEffectiveWorldOverlays({
      projectId: '00001',
      asOfEpisodeId: 'ep-12',
      derivedPatches: [derivedLoc, derivedMood],
      undercurrentPatches: [undercurrentLoc, undercurrentStance],
      amendmentPatches: [amendmentStance],
    });

    expect(view.fieldEvidenceSourceInvariant).toBe('derived_only');
    expect(view.skippedInactiveUndercurrentCount).toBe(0);
    expect(view.countsByOrigin).toEqual({ derived: 0, undercurrent: 1, amendment: 1 });

    const locEntry = view.entries.find((e) => e.axis === 'physical');
    expect(locEntry?.displayOrigin).toBe('undercurrent');
    expect(locEntry?.priority).toBe(1);
    expect(locEntry?.value).toBe('黑石渡私仓');
    expect(locEntry?.simTickId).toBe('tick-1');

    const stanceEntry = view.entries.find((e) => e.axis === 'factional');
    expect(stanceEntry?.displayOrigin).toBe('amendment');
    expect(stanceEntry?.priority).toBe(2);
    expect(stanceEntry?.value).toBe('奉密旨卧底西戎');
  });

  it('跳过 manifested_in_prose / superseded_by_amendment / rolled_back 暗流补丁，防止双重叠加', () => {
    const derived = mkWorldPatch({
      id: 'wp-d-1',
      subjectId: 'char-zhao',
      path: '/grain_status',
      value: '正文已写明私运军粮',
      source: 'derived',
      storyTime: 14,
    });
    const manifested = mkSimPatch({
      simPatchId: 'sp-manifested',
      subjectId: 'char-zhao',
      fieldKey: '/grain_status',
      value: '旧暗流猜测',
      status: 'manifested_in_prose',
      manifestedPatchId: 'wp-d-1',
      storyTime: 12,
    });
    const rolledBack = mkSimPatch({
      simPatchId: 'sp-rolled',
      subjectId: 'char-zhao',
      fieldKey: '/new_secret',
      value: '已回滚内容',
      status: 'rolled_back',
      storyTime: 13,
    });
    const superseded = mkSimPatch({
      simPatchId: 'sp-superseded',
      subjectId: 'char-zhao',
      fieldKey: '/other_secret',
      value: '被作者改写取代',
      status: 'superseded_by_amendment',
      storyTime: 13,
    });

    const view = mergeEffectiveWorldOverlays({
      projectId: '00001',
      derivedPatches: [derived],
      undercurrentPatches: [manifested, rolledBack, superseded],
    });

    expect(view.skippedInactiveUndercurrentCount).toBe(3);
    expect(view.countsByOrigin).toEqual({ derived: 1, undercurrent: 0, amendment: 0 });
    expect(view.entries).toHaveLength(1);
    expect(view.entries[0]?.displayOrigin).toBe('derived');
    expect(view.entries[0]?.value).toBe('正文已写明私运军粮');
  });
});

describe('Wave 9A.1 — 明暗双局图谱、B→A 晋升推荐与驾驶舱状态', () => {
  it('DualTrackCharacterGraphSnapshot 支持四大 dramaticDiscrepancy 徽标', () => {
    expect(DRAMATIC_DISCREPANCY_BADGES).toEqual(['明盟暗敌', '暗度陈仓', '单向误判', '幕后暗流']);
    expect(DRAMATIC_DISCREPANCY_LABELS.ally_in_name_enemy_in_fact).toBe('明盟暗敌');
    expect(DRAMATIC_DISCREPANCY_LABELS.secret_maneuver).toBe('暗度陈仓');
    expect(DRAMATIC_DISCREPANCY_LABELS.one_way_misjudgment).toBe('单向误判');
    expect(DRAMATIC_DISCREPANCY_LABELS.offstage_undercurrent).toBe('幕后暗流');

    const discrepancy = dramaticDiscrepancySchema.parse({
      discrepancyId: 'disc-1',
      fromActorId: 'char-zhao',
      toActorId: 'char-lord',
      observerId: 'char-lord',
      kind: 'ally_in_name_enemy_in_fact',
      badgeLabel: '明盟暗敌',
      actualRelationSummary: '赵无极已与西戎签下倒戈密约',
      perceivedRelationSummary: '城主仍视赵无极为铁杆心腹',
      displayOrigin: 'undercurrent',
    });

    const snapshot = dualTrackCharacterGraphSnapshotSchema.parse({
      projectId: '00001',
      viewMode: 'observer_belief_diff',
      asOfEpisodeId: 'ep-12',
      observerId: 'char-lord',
      availableEpisodeIds: ['ep-10', 'ep-11', 'ep-12'],
      nodes: [
        { actorId: 'char-zhao', name: '赵无极', tier: 'A', hasActiveClock: true, flipPressure: 85 },
        { actorId: 'char-lord', name: '林渊', tier: 'S', hasActiveClock: true, flipPressure: 10 },
      ],
      actualEdges: [
        {
          edgeId: 'e-act-1',
          fromActorId: 'char-zhao',
          toActorId: 'char-lord',
          track: 'history',
          relationType: 'secret_betrayal',
          polarity: 'negative',
          displayOrigin: 'undercurrent',
          discrepancyId: 'disc-1',
        },
      ],
      beliefEdges: [
        {
          edgeId: 'e-bel-1',
          fromActorId: 'char-zhao',
          toActorId: 'char-lord',
          track: 'belief',
          observerId: 'char-lord',
          relationType: 'trusted_ally',
          polarity: 'positive',
          displayOrigin: 'derived',
          discrepancyId: 'disc-1',
        },
      ],
      dramaticDiscrepancies: [discrepancy],
      generatedAt: '2026-11-20T08:00:00Z',
    });

    expect(snapshot.dramaticDiscrepancies[0]?.badgeLabel).toBe('明盟暗敌');
  });

  it('PromotionRecommendation 与 WorldSimDashboardState 合法解析', () => {
    const promo = promotionRecommendationSchema.parse({
      characterId: 'char-courier-su',
      characterName: '苏掌柜',
      fromTier: 'B',
      toTier: 'A',
      presentChapters: 3,
      totalCoarseMentions: 12,
      stateChangedChapters: 2,
      sTierCausalEdgeCount: 2,
      reasonSummary: '连续 3 章卷入主线粮道博弈，且与两位 S 级角色产生 2 条关键因果边',
      evidenceEpisodes: ['ep-10', 'ep-11', 'ep-12'],
      suggestedAgendaSeedReady: true,
    });

    const dashboard = worldSimDashboardStateSchema.parse({
      projectId: '00001',
      configuredAutonomyMode: 'undercurrent_auto',
      effectiveAutonomyMode: 'undercurrent_auto',
      isLegacySilentFallback: false,
      activeActorClocks: [],
      factionClocks: [],
      ripples: [],
      recentPatches: [],
      atlasOverlays: [],
      recentAuditLogs: [],
      promotionRecommendations: [promo],
      canRollbackLastTick: false,
      updatedAt: '2026-11-20T08:00:00Z',
    });

    expect(dashboard.promotionRecommendations).toHaveLength(1);
    expect(dashboard.promotionRecommendations[0]?.sTierCausalEdgeCount).toBe(2);
  });
});

describe('Wave 9A.1 — 7 份既有契约文件的 Additive 向后兼容扩展', () => {
  it('creative-fields.ts：characterFieldsSchema 支持 dramaticMisalignment 且老角色卡 100% 兼容', () => {
    const legacyCard = assetCardSchema.parse({
      id: 'char-old',
      type: 'character',
      name: '旧版角色',
    });
    expect(legacyCard.type).toBe('character');

    const withMisalignment = assetCardSchema.parse({
      id: 'char-new',
      type: 'character',
      name: '沈策',
      characterTier: 'S',
      dramaticMisalignment: {
        kind: 'forced_persona_contrast',
        innerTraitOrSkill: '顶级军政权谋与现代化工知识',
        outerRoleOrContext: '被迫在王府扮演好色草包食客',
        triggerSceneCues: ['军械坊', '密室议事', '宴席试探'],
        expectedIronyPayoff: '旁人轻视其草包表象时一语点破火药配比死穴，瞬间反客为主',
      },
    });
    expect(
      withMisalignment.type === 'character' && withMisalignment.dramaticMisalignment?.kind,
    ).toBe('forced_persona_contrast');

    // triggerSceneCues 须 1..6 条
    expect(
      dramaticMisalignmentSchema.safeParse({
        kind: 'skill_scene_mismatch',
        innerTraitOrSkill: 'a',
        outerRoleOrContext: 'b',
        triggerSceneCues: [],
        expectedIronyPayoff: 'c',
      }).success,
    ).toBe(false);
    expect(
      dramaticMisalignmentSchema.safeParse({
        kind: 'identity_value_mismatch',
        innerTraitOrSkill: 'a',
        outerRoleOrContext: 'b',
        triggerSceneCues: ['1', '2', '3', '4', '5', '6', '7'],
        expectedIronyPayoff: 'c',
      }).success,
    ).toBe(false);
  });

  it('chapter-brief.ts & world-sim-precheck.ts：undercurrentCollisions (≤900) 与 sceneAgendaSubtexts (≤1200) 遵守 .min(1).optional()', () => {
    expect(PRELOAD_BLOCK_CHAR_QUOTAS.undercurrentCollisions).toBe(
      WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
    );
    expect(PRELOAD_BLOCK_CHAR_QUOTAS.sceneAgendaSubtexts).toBe(
      WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
    );
    expect(PRELOAD_BLOCK_CHAR_QUOTAS.undercurrentCollisions).toBe(900);
    expect(PRELOAD_BLOCK_CHAR_QUOTAS.sceneAgendaSubtexts).toBe(1200);

    // 老 brief 缺省两字段完全合法
    expect(chapterBriefSchema.parse({ goal: '推进主线' }).undercurrentCollisions).toBeUndefined();
    // 空数组拒收（二态契约）
    expect(chapterBriefSchema.safeParse({ undercurrentCollisions: [] }).success).toBe(false);
    expect(chapterBriefSchema.safeParse({ sceneAgendaSubtexts: [] }).success).toBe(false);

    const populated = chapterBriefSchema.parse({
      goal: '夜探黑石渡',
      undercurrentCollisions: [
        {
          itemId: 'col-1',
          kind: 'actor_agenda',
          sourceLabel: '赵无极·暗中克扣军粮',
          whatIsHappeningOffstage: '三成精粮正连夜装船外运',
          howItMayCollideWithScene: '主角夜巡码头可能撞见私运货船',
          isOptionalHook: true,
        },
      ],
      sceneAgendaSubtexts: [
        {
          actorId: 'char-zhao',
          actorName: '赵无极',
          tier: 'A',
          publicStance: '假意慰问守军',
          privateScheme: '试探主角是否已拿到粮仓密账',
          localSuperiorityCards: ['码头暗哨归其节制'],
          cognitiveBlindSpots: ['不知主角已从苏掌柜处获知船号'],
          dramaticMisalignmentCue: '草包面具下精准识破账本暗语',
          flipPressure: 80,
        },
      ],
    });
    expect(populated.undercurrentCollisions).toHaveLength(1);
    expect(populated.sceneAgendaSubtexts).toHaveLength(1);

    const sheet = worldSimulationSheetSchema.parse({
      summaryText: '北境暗流涌动',
      undercurrentCollisions: populated.undercurrentCollisions,
      sceneAgendaSubtexts: populated.sceneAgendaSubtexts,
      dramaticMisalignmentHits: ['沈策 · 军械坊技能错位'],
    });
    expect(sheet.dramaticMisalignmentHits).toEqual(['沈策 · 军械坊技能错位']);
  });

  it('deepInquiry.ts：新增第 7 场景 world-sandbox 与 targetKind world-undercurrent-plan，且既有 5 个 genrePreset 零破坏', () => {
    expect(inquiryScenarioIdSchema.options).toContain('world-sandbox');
    expect(inquiryScenarioIdSchema.options).toHaveLength(7);
    expect(inquiryGenrePresetSchema.options).toEqual([
      'auto',
      'worldbuilding-progressive',
      'romance-psychological',
      'niche-lore-archivist',
      'mystery-asymmetry',
    ]);
    expect(WORLD_SANDBOX_DEFAULT_ROUNDS).toBe(3);
    expect(WORLD_SANDBOX_MIN_ROUNDS).toBe(2);
    expect(WORLD_SANDBOX_MAX_ROUNDS).toBe(4);
    expect(WORLD_SANDBOX_RECOMMENDED_ACTORS).toEqual({ min: 3, max: 5 });

    const setup = worldSandboxSetupInputSchema.parse({
      actorIds: ['char-1', 'char-2', 'char-3'],
      whatIfPremise: '若主角晚三天赶到断龙峡',
    });
    expect(setup.rounds).toBe(3);
    expect(setup.sandboxPreset).toBe('multi-actor-sandbox');
    expect(
      worldSandboxSetupInputSchema.safeParse({ actorIds: ['c1', 'c2'], rounds: 5 }).success,
    ).toBe(false);
    expect(
      worldSandboxSetupInputSchema.safeParse({ actorIds: ['c1', 'c2'], rounds: 1 }).success,
    ).toBe(false);

    const createInput = deepInquiryCreateInputSchema.parse({
      projectPath: 'c:/projects/demo',
      rootQuestion: '三方势力在断龙峡围绕军粮展开的博弈走向',
      scenarioId: 'world-sandbox',
      worldSandbox: {
        actorIds: ['char-1', 'char-2', 'char-3', 'char-4'],
        rounds: 4,
      },
    });
    expect(createInput.scenarioId).toBe('world-sandbox');
    expect(createInput.worldSandbox?.rounds).toBe(4);

    const planCandidate = deepInquiryApplyPlanCandidateViewSchema.parse({
      candidateId: 'cand-sandbox-1',
      targetKind: 'world-undercurrent-plan',
      title: '意外反水线 · 落入暗流计划',
      targetLabel: '世界模拟暗流时钟',
      summary: '采纳沙盘分支 B 写入 2 条活棋手步进与 1 条延迟涟漪',
      markdownBody: '## 分支计划',
      sourceCardIds: ['card-1'],
    });
    expect(planCandidate.targetKind).toBe('world-undercurrent-plan');
  });

  it('world-panel.ts / project.ts / character-graph.ts：additive 字段全部可选且向后兼容', () => {
    const overview = worldOverviewSchema.parse({
      subjects: [],
      anchors: [],
      patchTotal: 0,
      latestT: null,
      autonomyMode: 'undercurrent_auto',
      activeUndercurrentCount: 3,
      latestSimTickId: 'tick-1',
    });
    expect(overview.autonomyMode).toBe('undercurrent_auto');

    const sliceDetail = worldSliceDetailSchema.parse({
      anchor: {
        t: 1,
        subjectCount: 0,
        patchCount: 0,
        axisCounts: { physical: 0, cognitive: 0, emotional: 0, relational: 0, factional: 0 },
        undercurrentPatchCount: 1,
      },
      groups: [],
    });
    expect(sliceDetail.anchor.undercurrentPatchCount).toBe(1);

    const subjectDetail = worldSubjectDetailSchema.parse({ patches: [] });
    expect(subjectDetail.undercurrentPatches).toBeUndefined();

    const doc = projectDocumentSchema.parse({
      meta: {
        id: 'proj-1',
        name: '测试作品',
        type: 'novel',
        version: 1,
        created_at: '2026-11-20T00:00:00Z',
        updated_at: '2026-11-20T00:00:00Z',
      },
      storyboard: { shots: [] },
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
        storyTimeTriggerDeltaDays: 3,
        triggerOnStoryUnitBoundary: true,
      },
    });
    expect(doc.world_sim_v2?.autonomyMode).toBe('undercurrent_auto');

    // Type-level check for character-graph additive optional fields
    const graphReqExtension: Partial<GraphRequest> = {
      includeUndercurrent: true,
      viewMode: 'observer_belief_diff',
    };
    const graphEdgeExtension: Partial<GraphEdge> = {
      displayOrigin: 'undercurrent',
    };
    expect(graphReqExtension.includeUndercurrent).toBe(true);
    expect(graphEdgeExtension.displayOrigin).toBe('undercurrent');
  });
});

describe('Wave 9A.1 — IPC 10 通道注册与请求/响应契约校验', () => {
  it('全部 10 条 invoke 通道注册在 desktopIpcSchema 中，推送通道 WORLD_SIM_V2_CHANGED_CHANNEL 不进 invoke enum', () => {
    const expectedChannels = [
      'worldSimV2:getDashboardState',
      'worldSimV2:setAutonomyMode',
      'worldSimV2:runManualTick',
      'worldSimV2:rollbackLastTick',
      'worldSimV2:overrideItem',
      'worldSimV2:getChapterSubtextPacket',
      'worldSimV2:promoteCharacterToActiveActor',
      'characterGraph:getDualTrackSnapshot',
      'deepInquiry:adoptSandboxToUndercurrent',
      'world-sim-v2:apply-starter-pack',
    ];
    expect(Object.values(WORLD_SIM_V2_IPC_CHANNELS)).toEqual(expectedChannels);
    for (const channel of expectedChannels) {
      expect(desktopIpcSchema.safeParse({ channel }).success, channel).toBe(true);
    }
    expect(desktopIpcSchema.safeParse({ channel: WORLD_SIM_V2_CHANGED_CHANNEL }).success).toBe(
      false,
    );
  });

  it('9 通道请求/响应 Schema 与可选 ClosureDesktopApi.worldSimV2 门面校验通过', () => {
    expect(
      worldSimV2GetDashboardStateInputSchema.parse({ projectPath: 'c:/p', asOfEpisodeId: 'ep-5' })
        .asOfEpisodeId,
    ).toBe('ep-5');
    expect(
      worldSimV2SetAutonomyModeInputSchema.parse({
        projectPath: 'c:/p',
        mode: 'sandbox_emergent',
      }).mode,
    ).toBe('sandbox_emergent');
    expect(
      worldSimV2RunManualTickInputSchema.parse({
        projectPath: 'c:/p',
        storyTimeDeltaDays: 3,
      }).storyTimeDeltaDays,
    ).toBe(3);
    expect(
      worldSimV2RollbackLastTickInputSchema.parse({ projectPath: 'c:/p', simTickId: 'tick-1' })
        .simTickId,
    ).toBe('tick-1');
    expect(
      worldSimV2OverrideItemInputSchema.parse({
        projectPath: 'c:/p',
        itemKind: 'causal_ripple',
        itemId: 'rip-1',
        action: 'defer',
        deferredUntilEpisodeId: 'ep-20',
      }).action,
    ).toBe('defer');
    expect(
      worldSimV2GetChapterSubtextPacketInputSchema.parse({
        projectPath: 'c:/p',
        episodeId: 'ep-12',
        onStageCharacterIds: ['char-zhao'],
      }).episodeId,
    ).toBe('ep-12');
    expect(
      worldSimV2PromoteCharacterInputSchema.parse({
        projectPath: 'c:/p',
        characterId: 'char-su',
        confirmedByAuthor: true,
      }).confirmedByAuthor,
    ).toBe(true);
    expect(
      characterGraphGetDualTrackSnapshotInputSchema.parse({
        projectPath: 'c:/p',
        viewMode: 'actual_with_undercurrent',
        includeUndercurrent: true,
      }).viewMode,
    ).toBe('actual_with_undercurrent');
    expect(characterGraphGetDualTrackSnapshotResultSchema.parse({ ok: true }).ok).toBe(true);
    expect(
      deepInquiryAdoptSandboxInputSchema.parse({
        projectPath: 'c:/p',
        runId: 'run-1',
        branchId: 'branch-b',
      }).branchId,
    ).toBe('branch-b');
    expect(deepInquiryAdoptSandboxResultSchema.parse({ ok: true }).ok).toBe(true);

    const maybeWorldSimV2Api: ClosureDesktopApi['worldSimV2'] | undefined = undefined as
      | WorldSimV2DesktopApi
      | undefined;
    expect(maybeWorldSimV2Api).toBeUndefined();
  });
});
