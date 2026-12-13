import { z } from 'zod';
import { worldPatchAxisSchema, type WorldPatch, type WorldPatchAxis } from './world-state';

// ── Wave 9A：世界模拟系统 V2（活棋手 × 暗流时钟 × 明暗双局）共享契约 ──
//
// CR49 三轨独立溯源硬边界：
// - 绝不修改 `world-state.ts` 中的 `worldPatchSourceSchema = z.enum(['derived', 'amendment'])`，
//   绝不修改 `world-field-evidence.ts`（`worldFieldClaimSchema` 恒只认 `patch.source === 'derived'`）。
// - V2 暗流模拟全部运行于第三独立车道 `undercurrent`（落表 `closure_world_sim_*`），通过
//   只读投影合并函数 `mergeEffectiveWorldOverlays` 按 `derived(0) < undercurrent(1, active) < amendment(2)`
//   呈现最终有效视图，正文显化后标为 `manifested_in_prose` 并绑定 `manifestedPatchId` 杜绝双重叠加。

// ── 1. 三档世界自主度与已审定默认值 ──

export const WORLD_SIM_AUTONOMY_MODES = [
  'passive_ledger',
  'undercurrent_auto',
  'sandbox_emergent',
] as const;
export const worldSimAutonomyModeSchema = z.enum(WORLD_SIM_AUTONOMY_MODES);
export type WorldSimAutonomyMode = z.infer<typeof worldSimAutonomyModeSchema>;

/** 新作品与已启用项目的默认自主度（Wave 9 蓝图 §七已审定）。 */
export const WORLD_SIM_V2_DEFAULT_AUTONOMY_MODE: WorldSimAutonomyMode = 'undercurrent_auto';

/** 后台自动异步推演的故事时间跨度默认阈值（天；配合 StoryUnit 收尾边界触发）。 */
export const WORLD_SIM_V2_DEFAULT_STORY_TIME_DELTA_DAYS = 3;

/** DeepInquiry 多方棋手世界沙盘已审定默认规模：3–5 位 S/A 棋手 × 3 回合（2–4 可调）。 */
export const WORLD_SIM_V2_SANDBOX_DEFAULTS = Object.freeze({
  minActors: 3,
  maxActors: 5,
  defaultRounds: 3,
  minRounds: 2,
  maxRounds: 4,
});

/** 活棋手倒戈压力临近预警阈值（0–100，达到 80+ 进入临近倒戈预警，100 触发倒戈）。 */
export const ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD = 80;

/** 写前暗流编译块字符配额上限（Omission over Stub）。 */
export const WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS = 900;
export const WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS = 1200;

/**
 * 解析项目最终生效的世界模拟自主度（100% 向后兼容）：
 * - 作者显式配置 `configuredMode` 时始终以显式配置为准；
 * - 未配置时：新建或已显式启用项目默认 `'undercurrent_auto'`；已有 S/A `npcAutonomy` 种子的项目默认 `'undercurrent_auto'`；
 * - 历史老项目既无配置又零 `npcAutonomy` 时静默回退为 `'passive_ledger'`（不自动扣算、零额外 Token）。
 */
export function resolveEffectiveWorldSimAutonomyMode(
  configuredMode: WorldSimAutonomyMode | null | undefined,
  hasAnyNpcAutonomy: boolean,
  isNewOrEnabledProject: boolean,
): WorldSimAutonomyMode {
  if (configuredMode !== undefined && configuredMode !== null) {
    return configuredMode;
  }
  if (isNewOrEnabledProject || hasAnyNpcAutonomy) {
    return WORLD_SIM_V2_DEFAULT_AUTONOMY_MODE;
  }
  return 'passive_ledger';
}

/** 项目级世界模拟 V2 可选配置块（落点 project.yaml，additive optional，零 migration）。 */
export const worldSimProjectConfigSchema = z.object({
  autonomyMode: worldSimAutonomyModeSchema.optional(),
  enabled: z.boolean().optional(),
  storyTimeTriggerDeltaDays: z.number().positive().optional(),
  triggerOnStoryUnitBoundary: z.boolean().optional(),
});
export type WorldSimProjectConfig = z.infer<typeof worldSimProjectConfigSchema>;

// ── 2. 三轨展示溯源标签与 CR49 严格优先级合并 ──

/** UI 只读展示投影溯源标签（不改动 `closure_world_patch.source` 的 derived/amendment 枚举）。 */
export const worldDisplayOriginSchema = z.enum(['derived', 'amendment', 'undercurrent']);
export type WorldDisplayOrigin = z.infer<typeof worldDisplayOriginSchema>;

/** 严格合并优先级：derived(0) < undercurrent(1, 仅 active) < amendment(2)。 */
export const WORLD_OVERLAY_PRIORITY = Object.freeze({
  derived: 0,
  undercurrent: 1,
  amendment: 2,
} as const satisfies Record<WorldDisplayOrigin, 0 | 1 | 2>);

// ── 3. 驱动一：活棋手人物时钟（ActorAgendaClock / ActorAgendaStep）──

export const actorAgendaStepStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed_offstage',
  'blocked_by_resource',
  'blocked_by_countermove',
  'manifested_in_prose',
  'deferred_by_author',
  'abandoned',
]);
export type ActorAgendaStepStatus = z.infer<typeof actorAgendaStepStatusSchema>;

export const actorAgendaResourceDependencySchema = z.object({
  kind: z.enum(['custom_table_cell', 'atlas_location', 'ally_actor', 'intel_fact']),
  refId: z.string().min(1),
  requirement: z.string().min(1),
});
export type ActorAgendaResourceDependency = z.infer<typeof actorAgendaResourceDependencySchema>;

export const actorAgendaTriggerConditionSchema = z.object({
  targetEpisodeId: z.string().min(1).optional(),
  targetStoryTimeDays: z.number().optional(),
  /** 复用 CustomSystemTables AST 安全断言 `evaluateSafeAssertion`。 */
  customTableAssertion: z.string().min(1).optional(),
  /** 绑定 Atlas `SpatialObject.id`。 */
  requiredLocationId: z.string().min(1).optional(),
});
export type ActorAgendaTriggerCondition = z.infer<typeof actorAgendaTriggerConditionSchema>;

export const actorAgendaStepSchema = z.object({
  stepId: z.string().min(1),
  order: z.number().int().min(1),
  title: z.string().min(1),
  /** 若主角不干预时的默认幕后推进动作。 */
  defaultUnmannedAction: z.string().min(1),
  triggerCondition: actorAgendaTriggerConditionSchema,
  resourceDependencies: z.array(actorAgendaResourceDependencySchema).min(1).optional(),
  /** 执行此步可能暴露的马脚 / 可被侦测信号。 */
  detectableSlipCue: z.string().min(1).optional(),
  status: actorAgendaStepStatusSchema,
  manifestedEpisodeId: z.string().min(1).optional(),
});
export type ActorAgendaStep = z.infer<typeof actorAgendaStepSchema>;

export const actorFlipThresholdSchema = z.object({
  ruleSummary: z.string().min(1),
  /** 0–100，达到 80+ 进入临近倒戈预警，100 触发倒戈。 */
  currentPressure: z.number().min(0).max(100),
  triggered: z.boolean(),
  triggerReason: z.string().min(1).optional(),
});
export type ActorFlipThreshold = z.infer<typeof actorFlipThresholdSchema>;

export const actorAgendaAuthorOverrideSchema = z.enum(['none', 'deferred', 'ignored', 'pinned']);
export type ActorAgendaAuthorOverride = z.infer<typeof actorAgendaAuthorOverrideSchema>;

export const actorAgendaOriginSchema = z.enum([
  'seed_from_card',
  'auto_sim_tick',
  'deep_inquiry_adopted',
  'promotion_seeded',
]);
export type ActorAgendaOrigin = z.infer<typeof actorAgendaOriginSchema>;

export const actorOffstageInteractionKindSchema = z.enum([
  'step_advance',
  'alliance_formed',
  'resource_contest',
  'slip_and_intel_leak',
  'betrayal_or_flip',
]);
export type ActorOffstageInteractionKind = z.infer<typeof actorOffstageInteractionKindSchema>;

export const actorOffstageMoveSchema = z.object({
  moveId: z.string().min(1),
  simTickId: z.string().min(1),
  interactionKind: actorOffstageInteractionKindSchema,
  summary: z.string().min(1),
  involvedActorIds: z.array(z.string().min(1)).min(1).optional(),
  asOfEpisodeId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type ActorOffstageMove = z.infer<typeof actorOffstageMoveSchema>;

export const actorAgendaClockSchema = z.object({
  clockId: z.string().min(1),
  projectId: z.string().min(1),
  /** 对应 `asset_cards[].id`（仅活跃 S/A 级角色，B/C 级零计算）。 */
  actorId: z.string().min(1),
  actorName: z.string().min(1),
  tier: z.enum(['S', 'A']),
  agendaTitle: z.string().min(1),
  /** 明面公开立场。 */
  publicStance: z.string().min(1),
  /** 私下真实算计。 */
  privateScheme: z.string().min(1),
  /** 源自 `npcAutonomy.localSuperiority` 的当前可用优势筹码（防降智）。 */
  activeSuperiorityChips: z.array(z.string().min(1)).max(5),
  /** 源自 `npcAutonomy.flipPrerequisites` 的结构化底线门槛。 */
  flipThreshold: actorFlipThresholdSchema,
  steps: z.array(actorAgendaStepSchema).min(1),
  /** 主角不干预时的默认最终结局预测。 */
  unmannedOutcome: z.string().min(1),
  /** 预计与主线相撞的下一章/单元。 */
  nextCollisionEpisodeId: z.string().min(1).optional(),
  nextCollisionHint: z.string().min(1).optional(),
  authorOverride: actorAgendaAuthorOverrideSchema.default('none'),
  deferredUntilEpisodeId: z.string().min(1).optional(),
  origin: actorAgendaOriginSchema,
  recentMoves: z.array(actorOffstageMoveSchema).min(1).optional(),
  lastSimTickId: z.string().min(1).optional(),
  updatedAt: z.string().min(1),
});
export type ActorAgendaClock = z.infer<typeof actorAgendaClockSchema>;

// ── 4. 驱动二：势力与宏观环境时钟（FactionWorldClock）──

export const factionWorldClockCategorySchema = z.enum([
  'war_front',
  'siege_attrition',
  'secret_realm_countdown',
  'market_economy',
  'disaster_tide',
  'faction_politics',
]);
export type FactionWorldClockCategory = z.infer<typeof factionWorldClockCategorySchema>;

export const factionClockCustomTableBindingSchema = z.object({
  tableId: z.string().min(1),
  rowKey: z.string().min(1),
  columnKey: z.string().min(1),
  /** 每时间单位纯代码 AST 公式（复用 `evaluateSafeFormula`）。 */
  tickFormulaExpr: z.string().min(1).optional(),
  /** 触发下一格时钟的纯代码 AST 断言（复用 `evaluateSafeAssertion`）。 */
  triggerAssertionExpr: z.string().min(1).optional(),
});
export type FactionClockCustomTableBinding = z.infer<typeof factionClockCustomTableBindingSchema>;

export const factionWorldClockAuthorOverrideSchema = z.enum([
  'none',
  'deferred',
  'ignored',
  'paused',
]);
export type FactionWorldClockAuthorOverride = z.infer<typeof factionWorldClockAuthorOverrideSchema>;

export const factionWorldClockStatusSchema = z.enum([
  'active',
  'triggered',
  'manifested_in_prose',
  'archived',
]);
export type FactionWorldClockStatus = z.infer<typeof factionWorldClockStatusSchema>;

export const factionWorldClockSchema = z
  .object({
    clockId: z.string().min(1),
    projectId: z.string().min(1),
    category: factionWorldClockCategorySchema,
    title: z.string().min(1),
    ownerFactionId: z.string().min(1).optional(),
    /** 时钟总格数（2–12 格）。 */
    segmentsTotal: z.number().int().min(2).max(12),
    /** 已推进格数（0..segmentsTotal）。 */
    segmentsFilled: z.number().int().min(0),
    stageLabel: z.string().min(1),
    customTableBindings: z.array(factionClockCustomTableBindingSchema).min(1).optional(),
    affectedAtlasNodeIds: z.array(z.string().min(1)).min(1).optional(),
    nextStageEffectSummary: z.string().min(1),
    estimatedImpactEpisodeId: z.string().min(1).optional(),
    authorOverride: factionWorldClockAuthorOverrideSchema.default('none'),
    deferredUntilEpisodeId: z.string().min(1).optional(),
    status: factionWorldClockStatusSchema,
    lastSimTickId: z.string().min(1).optional(),
    updatedAt: z.string().min(1).optional(),
  })
  .superRefine((clock, ctx) => {
    if (clock.segmentsFilled > clock.segmentsTotal) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['segmentsFilled'],
        message: `segmentsFilled (${clock.segmentsFilled}) cannot exceed segmentsTotal (${clock.segmentsTotal})`,
      });
    }
  });
export type FactionWorldClock = z.infer<typeof factionWorldClockSchema>;

// ── 5. 驱动三：延迟因果涟漪扩散器（CausalRipple）──

export const causalRippleChannelKindSchema = z.enum([
  'instant_magical',
  'express_courier',
  'merchant_rumor',
  'heavy_logistics',
]);
export type CausalRippleChannelKind = z.infer<typeof causalRippleChannelKindSchema>;

/** 4 档情报通道扩散耗时系数（供 Dijkstra 延迟投递队列确定性使用）。 */
export const CAUSAL_RIPPLE_CHANNEL_FACTORS = Object.freeze({
  instant_magical: 0.05,
  express_courier: 0.35,
  merchant_rumor: 1.0,
  heavy_logistics: 2.5,
} as const satisfies Record<CausalRippleChannelKind, number>);

/** 无 Atlas 路网时的降级逻辑距离档（天）。 */
export const CAUSAL_RIPPLE_FALLBACK_DISTANCE_DAYS = Object.freeze({
  same_city: 0.5,
  adjacent_region: 3,
  cross_province: 10,
  remote_realm: 30,
} as const);

export const causalRippleStatusSchema = z.enum([
  'in_transit',
  'arrived',
  'manifested_in_prose',
  'deferred_by_author',
  'ignored_by_author',
  'rolled_back',
]);
export type CausalRippleStatus = z.infer<typeof causalRippleStatusSchema>;

export const causalRippleMagnitudeSchema = z.enum(['regional', 'faction_wide', 'world_shaking']);
export type CausalRippleMagnitude = z.infer<typeof causalRippleMagnitudeSchema>;

export const causalRippleConsequenceKindSchema = z.enum([
  'delayed_reinforcement',
  'price_spike',
  'power_vacuum',
  'lagged_antagonist_reaction',
  'rumor_distortion',
]);
export type CausalRippleConsequenceKind = z.infer<typeof causalRippleConsequenceKindSchema>;

export const causalRippleSchema = z.object({
  rippleId: z.string().min(1),
  projectId: z.string().min(1),
  simTickId: z.string().min(1),
  originNodeId: z.string().min(1).optional(),
  targetNodeId: z.string().min(1).optional(),
  originEventSummary: z.string().min(1),
  magnitude: causalRippleMagnitudeSchema.optional(),
  channelKind: causalRippleChannelKindSchema,
  departStoryTimeDays: z.number(),
  etaStoryTimeDays: z.number(),
  estimatedArrivalEpisodeId: z.string().min(1).optional(),
  targetActorIds: z.array(z.string().min(1)).min(1).optional(),
  expectedConsequenceKind: causalRippleConsequenceKindSchema,
  consequenceSummary: z.string().min(1).optional(),
  deferredUntilEpisodeId: z.string().min(1).optional(),
  manifestedEpisodeId: z.string().min(1).optional(),
  manifestedPatchId: z.string().min(1).optional(),
  status: causalRippleStatusSchema,
  createdAt: z.string().min(1),
});
export type CausalRipple = z.infer<typeof causalRippleSchema>;

// ── 6. 独立暗流表契约（Tick / Patch / Edge / AtlasOverlay / AuditLog）──

export const worldSimTickTriggerKindSchema = z.enum([
  'story_unit_boundary',
  'story_time_jump',
  'manual',
  'deep_inquiry_adopted',
  'promotion_seeded',
]);
export type WorldSimTickTriggerKind = z.infer<typeof worldSimTickTriggerKindSchema>;

export const worldSimTickStatusSchema = z.enum(['committed', 'rolled_back']);
export type WorldSimTickStatus = z.infer<typeof worldSimTickStatusSchema>;

export const worldSimTickAuditSummarySchema = z.object({
  passedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  safetyAnchorSaved: z.boolean(),
  note: z.string().optional(),
});
export type WorldSimTickAuditSummary = z.infer<typeof worldSimTickAuditSummarySchema>;

export const worldSimTickSchema = z.object({
  tickId: z.string().min(1),
  projectId: z.string().min(1),
  triggerKind: worldSimTickTriggerKindSchema,
  autonomyMode: worldSimAutonomyModeSchema,
  asOfEpisodeId: z.string().min(1).optional(),
  storyTimeDeltaDays: z.number().nonnegative(),
  gitAnchorSha: z.string().min(1).optional(),
  prevSnapshotJson: z.string().optional(),
  /** 本次推演写入自定义系统表的 delta ID 列表（`source = 'world_sim_v2'`），一键回滚时同步撤回。 */
  customDeltaIds: z.array(z.string().min(1)).default([]),
  auditSummary: worldSimTickAuditSummarySchema,
  status: worldSimTickStatusSchema,
  createdAt: z.string().min(1),
});
export type WorldSimTick = z.infer<typeof worldSimTickSchema>;

export const worldSimPatchStatusSchema = z.enum([
  'active',
  'manifested_in_prose',
  'superseded_by_amendment',
  'rolled_back',
]);
export type WorldSimPatchStatus = z.infer<typeof worldSimPatchStatusSchema>;

export const worldSimPatchSchema = z.object({
  simPatchId: z.string().min(1),
  projectId: z.string().min(1),
  simTickId: z.string().min(1),
  subjectId: z.string().min(1),
  axis: worldPatchAxisSchema,
  fieldKey: z.string().min(1),
  value: z.unknown().optional(),
  summary: z.string().optional(),
  storyTimeDays: z.number().optional(),
  storyTime: z.number().int().optional(),
  asOfEpisodeId: z.string().min(1).optional(),
  status: worldSimPatchStatusSchema,
  /** 正文完稿提取命中后绑定的 `closure_world_patch.id`（防双重叠加）。 */
  manifestedPatchId: z.string().min(1).optional(),
  manifestedEpisodeId: z.string().min(1).optional(),
  supersededByPatchId: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type WorldSimPatch = z.infer<typeof worldSimPatchSchema>;

export const worldSimEdgeTrackSchema = z.enum(['history', 'belief']);
export type WorldSimEdgeTrack = z.infer<typeof worldSimEdgeTrackSchema>;

export const worldSimEdgeStatusSchema = z.enum([
  'active',
  'manifested_in_prose',
  'superseded_by_amendment',
  'rolled_back',
]);
export type WorldSimEdgeStatus = z.infer<typeof worldSimEdgeStatusSchema>;

export const worldSimEdgeSentimentSchema = z.enum([
  'allied',
  'neutral',
  'tense',
  'hostile',
  'betrayed',
  'secret_pact',
]);
export type WorldSimEdgeSentiment = z.infer<typeof worldSimEdgeSentimentSchema>;

export const worldSimEdgeSchema = z
  .object({
    simEdgeId: z.string().min(1),
    projectId: z.string().min(1),
    simTickId: z.string().min(1),
    track: worldSimEdgeTrackSchema,
    /** 当 `track === 'belief'` 时指定观察者角色 ID。 */
    observerId: z.string().min(1).optional(),
    fromActorId: z.string().min(1),
    toActorId: z.string().min(1),
    relationType: z.string().min(1),
    sentiment: worldSimEdgeSentimentSchema.optional(),
    summary: z.string().min(1),
    asOfEpisodeId: z.string().min(1).optional(),
    status: worldSimEdgeStatusSchema,
    createdAt: z.string().min(1),
  })
  .superRefine((edge, ctx) => {
    if (edge.track === 'belief' && !edge.observerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['observerId'],
        message: "observerId is required when WorldSimEdge track === 'belief'",
      });
    }
  });
export type WorldSimEdge = z.infer<typeof worldSimEdgeSchema>;

export const worldSimAtlasOverlayKindSchema = z.enum([
  'actor_presence',
  'faction_control',
  'route_blockade',
  'ripple_front',
]);
export type WorldSimAtlasOverlayKind = z.infer<typeof worldSimAtlasOverlayKindSchema>;

export const worldSimAtlasOverlaySchema = z.object({
  overlayId: z.string().min(1),
  projectId: z.string().min(1),
  simTickId: z.string().min(1),
  kind: worldSimAtlasOverlayKindSchema,
  atlasNodeId: z.string().min(1).optional(),
  atlasConnectionId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  controlFactionId: z.string().min(1).optional(),
  routeCondition: z.enum(['open', 'slowed', 'besieged_closed']).optional(),
  durationMultiplier: z.number().positive().optional(),
  pressureLevel: z.number().min(0).max(100).optional(),
  label: z.string().min(1).optional(),
  status: z.enum(['active', 'rolled_back', 'archived']).default('active'),
  updatedAt: z.string().min(1),
});
export type WorldSimAtlasOverlay = z.infer<typeof worldSimAtlasOverlaySchema>;

export const worldSimAuditVerdictSchema = z.enum([
  'passed',
  'passed_with_warning',
  'blocked_conflict',
  'blocked_author_lock',
  'blocked_cognition_leak',
  'blocked_table_invariant',
]);
export type WorldSimAuditVerdict = z.infer<typeof worldSimAuditVerdictSchema>;

export const worldSimAuditLogSchema = z.object({
  auditLogId: z.string().min(1),
  projectId: z.string().min(1),
  simTickId: z.string().min(1),
  itemKind: z.enum([
    'actor_agenda',
    'faction_clock',
    'sim_patch',
    'causal_ripple',
    'sim_edge',
    'atlas_overlay',
    'custom_table_delta',
  ]),
  itemRefId: z.string().min(1),
  verdict: worldSimAuditVerdictSchema,
  ruleCode: z.string().min(1),
  message: z.string().min(1),
  createdAt: z.string().min(1),
});
export type WorldSimAuditLog = z.infer<typeof worldSimAuditLogSchema>;

// ── 7. 三轨只读合并视图（QualifiedEffectiveWorldView + mergeEffectiveWorldOverlays）──

export const qualifiedEffectiveWorldEntrySchema = z.object({
  subjectId: z.string().min(1),
  axis: worldPatchAxisSchema,
  fieldKey: z.string().min(1),
  value: z.unknown().optional(),
  summary: z.string().optional(),
  displayOrigin: worldDisplayOriginSchema,
  priority: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  sourcePatchId: z.string().min(1),
  simTickId: z.string().min(1).optional(),
  storyTime: z.number().optional(),
  asOfEpisodeId: z.string().min(1).optional(),
});
export type QualifiedEffectiveWorldEntry = z.infer<typeof qualifiedEffectiveWorldEntrySchema>;

export const qualifiedEffectiveWorldViewSchema = z.object({
  projectId: z.string().min(1),
  asOfEpisodeId: z.string().min(1).optional(),
  asOfStoryTime: z.number().int().optional(),
  entries: z.array(qualifiedEffectiveWorldEntrySchema),
  countsByOrigin: z.object({
    derived: z.number().int().nonnegative(),
    undercurrent: z.number().int().nonnegative(),
    amendment: z.number().int().nonnegative(),
  }),
  skippedInactiveUndercurrentCount: z.number().int().nonnegative(),
  /** CR49 铁律标记：证据链 `worldFieldEvidence` 恒只消费 `derived`，绝不混入暗流。 */
  fieldEvidenceSourceInvariant: z.literal('derived_only'),
});
export type QualifiedEffectiveWorldView = z.infer<typeof qualifiedEffectiveWorldViewSchema>;

export interface MergeEffectiveWorldOverlaysInput {
  projectId: string;
  asOfEpisodeId?: string;
  asOfStoryTime?: number;
  /** 可选混合 CR49 WorldPatch 列表（内部按 `source === 'derived' | 'amendment'` 严格分轨）。 */
  worldPatches?: readonly WorldPatch[];
  /** 轨道 1（优先级 0）：正文派生真相（仅接受 `source === 'derived'`）。 */
  derivedPatches?: readonly WorldPatch[];
  /** 轨道 2（优先级 2）：作者修订裁决（仅接受 `source === 'amendment'`）。 */
  amendmentPatches?: readonly WorldPatch[];
  /** 轨道 3（优先级 1）：V2 暗流模拟补丁（仅 `status === 'active'` 参与合并）。 */
  undercurrentPatches?: readonly WorldSimPatch[];
}

function normalizeOverlayPathKey(fieldKey: string): string {
  const trimmed = fieldKey.trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function overlayCompositeKey(subjectId: string, axis: WorldPatchAxis, fieldKey: string): string {
  return `${subjectId}\u0000${axis}\u0000${normalizeOverlayPathKey(fieldKey)}`;
}

interface OverlayCandidate {
  entry: QualifiedEffectiveWorldEntry;
  orderIndex: number;
}

function shouldReplaceOverlayCandidate(
  existing: OverlayCandidate | undefined,
  incoming: OverlayCandidate,
): boolean {
  if (!existing) return true;
  if (incoming.entry.priority !== existing.entry.priority) {
    return incoming.entry.priority > existing.entry.priority;
  }
  const existingTime = existing.entry.storyTime ?? Number.NEGATIVE_INFINITY;
  const incomingTime = incoming.entry.storyTime ?? Number.NEGATIVE_INFINITY;
  if (incomingTime !== existingTime) {
    return incomingTime > existingTime;
  }
  return incoming.orderIndex >= existing.orderIndex;
}

/**
 * 纯代码确定性三轨只读合并：`derived(0) < undercurrent(1, active) < amendment(2)`。
 *
 * - CR49 零污染：绝不改写任何输入 patch 的 `source`，不产 `worldFieldEvidence`；
 * - 暗流去重：`undercurrentPatches` 中非 `'active'`（如 `manifested_in_prose` / `superseded_by_amendment` / `rolled_back`）
 *   自动跳过，绝不与正文派生真相双重叠加；
 * - `amendment` 永远压过同键 `undercurrent` 与 `derived`，确保作者最高裁决权。
 */
export function mergeEffectiveWorldOverlays(
  input: MergeEffectiveWorldOverlaysInput,
): QualifiedEffectiveWorldView {
  const merged = new Map<string, OverlayCandidate>();
  let orderSeq = 0;
  let skippedInactiveUndercurrentCount = 0;

  const insertCandidate = (entry: QualifiedEffectiveWorldEntry): void => {
    const key = overlayCompositeKey(entry.subjectId, entry.axis, entry.fieldKey);
    const candidate: OverlayCandidate = { entry, orderIndex: orderSeq++ };
    if (shouldReplaceOverlayCandidate(merged.get(key), candidate)) {
      merged.set(key, candidate);
    }
  };

  const ingestWorldPatch = (patch: WorldPatch, expectedSource?: 'derived' | 'amendment'): void => {
    if (expectedSource && patch.source !== expectedSource) return;
    if (input.asOfStoryTime !== undefined && patch.storyTime > input.asOfStoryTime) return;
    const origin: WorldDisplayOrigin = patch.source === 'amendment' ? 'amendment' : 'derived';
    insertCandidate({
      subjectId: patch.subjectId,
      axis: patch.axis,
      fieldKey: patch.path,
      ...(patch.value !== undefined ? { value: patch.value } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      displayOrigin: origin,
      priority: WORLD_OVERLAY_PRIORITY[origin],
      sourcePatchId: patch.id,
      storyTime: patch.storyTime,
    });
  };

  for (const patch of input.worldPatches ?? []) {
    ingestWorldPatch(patch);
  }
  for (const patch of input.derivedPatches ?? []) {
    ingestWorldPatch(patch, 'derived');
  }
  for (const simPatch of input.undercurrentPatches ?? []) {
    if (simPatch.status !== 'active') {
      skippedInactiveUndercurrentCount += 1;
      continue;
    }
    if (
      input.asOfStoryTime !== undefined &&
      simPatch.storyTime !== undefined &&
      simPatch.storyTime > input.asOfStoryTime
    ) {
      continue;
    }
    insertCandidate({
      subjectId: simPatch.subjectId,
      axis: simPatch.axis,
      fieldKey: simPatch.fieldKey,
      ...(simPatch.value !== undefined ? { value: simPatch.value } : {}),
      ...(simPatch.summary !== undefined ? { summary: simPatch.summary } : {}),
      displayOrigin: 'undercurrent',
      priority: WORLD_OVERLAY_PRIORITY.undercurrent,
      sourcePatchId: simPatch.simPatchId,
      simTickId: simPatch.simTickId,
      ...(simPatch.storyTime !== undefined
        ? { storyTime: simPatch.storyTime }
        : simPatch.storyTimeDays !== undefined
          ? { storyTime: simPatch.storyTimeDays }
          : {}),
      ...(simPatch.asOfEpisodeId !== undefined ? { asOfEpisodeId: simPatch.asOfEpisodeId } : {}),
    });
  }
  for (const patch of input.amendmentPatches ?? []) {
    ingestWorldPatch(patch, 'amendment');
  }

  const entries = Array.from(merged.values())
    .map((c) => c.entry)
    .sort((a, b) => {
      if (a.subjectId !== b.subjectId) return a.subjectId.localeCompare(b.subjectId);
      if (a.axis !== b.axis) return a.axis.localeCompare(b.axis);
      return normalizeOverlayPathKey(a.fieldKey).localeCompare(normalizeOverlayPathKey(b.fieldKey));
    });

  const countsByOrigin = { derived: 0, undercurrent: 0, amendment: 0 };
  for (const entry of entries) {
    countsByOrigin[entry.displayOrigin] += 1;
  }

  return {
    projectId: input.projectId,
    ...(input.asOfEpisodeId !== undefined ? { asOfEpisodeId: input.asOfEpisodeId } : {}),
    ...(input.asOfStoryTime !== undefined ? { asOfStoryTime: input.asOfStoryTime } : {}),
    entries,
    countsByOrigin,
    skippedInactiveUndercurrentCount,
    fieldEvidenceSourceInvariant: 'derived_only',
  };
}

// ── 8. 写前暗流碰撞与在场活棋手潜台词包（ChapterBrief / world-sim-precheck 共用）──

export const undercurrentCollisionKindSchema = z.enum([
  'actor_agenda',
  'faction_clock',
  'causal_ripple',
]);
export type UndercurrentCollisionKind = z.infer<typeof undercurrentCollisionKindSchema>;

/** 写前世界暗流碰撞简报单条（最多 Top 4 条，整体预算 ≤ 900 字）。 */
export const undercurrentCollisionItemSchema = z.object({
  itemId: z.string().min(1),
  kind: undercurrentCollisionKindSchema,
  sourceLabel: z.string().min(1),
  whatIsHappeningOffstage: z.string().min(1),
  howItMayCollideWithScene: z.string().min(1),
  isOptionalHook: z.boolean().default(true),
  targetEpisodeId: z.string().min(1).optional(),
});
export type UndercurrentCollisionItem = z.infer<typeof undercurrentCollisionItemSchema>;

/** 在场 S/A 活棋手明暗潜台词卡单条（仅在场有 S/A 时生成，整体预算 ≤ 1200 字）。 */
export const sceneAgendaSubtextItemSchema = z.object({
  actorId: z.string().min(1),
  actorName: z.string().min(1),
  tier: z.enum(['S', 'A']),
  publicStance: z.string().min(1),
  privateScheme: z.string().min(1),
  localSuperiorityCards: z.array(z.string().min(1)).min(1).max(5).optional(),
  cognitiveBlindSpots: z.array(z.string().min(1)).min(1).max(6).optional(),
  dramaticMisalignmentCue: z.string().min(1).optional(),
  flipPressure: z.number().min(0).max(100).optional(),
});
export type SceneAgendaSubtextItem = z.infer<typeof sceneAgendaSubtextItemSchema>;

export const chapterSubtextPacketSchema = z.object({
  projectId: z.string().min(1),
  episodeId: z.string().min(1),
  autonomyMode: worldSimAutonomyModeSchema,
  /** 世界暗流碰撞简报（≤ 900 字，二态 .min(1).optional()）。 */
  undercurrentCollisions: z.array(undercurrentCollisionItemSchema).min(1).optional(),
  /** 在场 S/A 活棋手明暗潜台词卡（≤ 1200 字，二态 .min(1).optional()）。 */
  sceneAgendaSubtexts: z.array(sceneAgendaSubtextItemSchema).min(1).optional(),
  totalCharsEstimated: z.number().int().nonnegative().optional(),
});
export type ChapterSubtextPacket = z.infer<typeof chapterSubtextPacketSchema>;

// ── 9. B→A 自然晋升探测推荐（PromotionRecommendation）──

export const promotionRecommendationSchema = z.object({
  characterId: z.string().min(1),
  characterName: z.string().min(1),
  fromTier: z.enum(['B', 'C']),
  toTier: z.literal('A'),
  presentChapters: z.number().int().nonnegative(),
  totalCoarseMentions: z.number().int().nonnegative(),
  stateChangedChapters: z.number().int().nonnegative(),
  /** 与 S 级核心角色的有效关系因果边与状态翻转数。 */
  sTierCausalEdgeCount: z.number().int().nonnegative(),
  reasonSummary: z.string().min(1),
  evidenceEpisodes: z.array(z.string().min(1)).min(1),
  suggestedAgendaSeedReady: z.boolean(),
});
export type PromotionRecommendation = z.infer<typeof promotionRecommendationSchema>;

// ── 10. 明暗双局关系图谱快照（DualTrackCharacterGraphSnapshot）──

export const DRAMATIC_DISCREPANCY_BADGES = [
  '明盟暗敌',
  '暗度陈仓',
  '单向误判',
  '幕后暗流',
] as const;
export const dramaticDiscrepancyBadgeSchema = z.enum(DRAMATIC_DISCREPANCY_BADGES);
export type DramaticDiscrepancyBadge = z.infer<typeof dramaticDiscrepancyBadgeSchema>;

export const dramaticDiscrepancyKindSchema = z.enum([
  'ally_in_name_enemy_in_fact',
  'secret_maneuver',
  'one_way_misjudgment',
  'offstage_undercurrent',
]);
export type DramaticDiscrepancyKind = z.infer<typeof dramaticDiscrepancyKindSchema>;

export const DRAMATIC_DISCREPANCY_LABELS: Readonly<
  Record<DramaticDiscrepancyKind, DramaticDiscrepancyBadge>
> = Object.freeze({
  ally_in_name_enemy_in_fact: '明盟暗敌',
  secret_maneuver: '暗度陈仓',
  one_way_misjudgment: '单向误判',
  offstage_undercurrent: '幕后暗流',
});

export const dramaticDiscrepancySchema = z.object({
  discrepancyId: z.string().min(1),
  fromActorId: z.string().min(1),
  toActorId: z.string().min(1),
  observerId: z.string().min(1).optional(),
  kind: dramaticDiscrepancyKindSchema,
  badgeLabel: dramaticDiscrepancyBadgeSchema,
  actualRelationSummary: z.string().min(1),
  perceivedRelationSummary: z.string().min(1),
  displayOrigin: worldDisplayOriginSchema,
  severity: z.enum(['info', 'notable', 'critical']).default('notable'),
});
export type DramaticDiscrepancy = z.infer<typeof dramaticDiscrepancySchema>;

export const dualTrackGraphViewModeSchema = z.enum([
  'authored',
  'actual_with_undercurrent',
  'observer_belief_diff',
]);
export type DualTrackGraphViewMode = z.infer<typeof dualTrackGraphViewModeSchema>;

export const dualTrackGraphEdgeSchema = z.object({
  edgeId: z.string().min(1),
  fromActorId: z.string().min(1),
  toActorId: z.string().min(1),
  track: z.enum(['authored', 'history', 'belief']),
  observerId: z.string().min(1).optional(),
  relationType: z.string().min(1),
  label: z.string().optional(),
  polarity: z.enum(['positive', 'neutral', 'negative', 'complex']).optional(),
  displayOrigin: worldDisplayOriginSchema,
  summary: z.string().optional(),
  asOfEpisodeId: z.string().min(1).optional(),
  discrepancyId: z.string().min(1).optional(),
});
export type DualTrackGraphEdge = z.infer<typeof dualTrackGraphEdgeSchema>;

export const dualTrackGraphNodeSchema = z.object({
  actorId: z.string().min(1),
  name: z.string().min(1),
  tier: z.enum(['S', 'A', 'B', 'C']).optional(),
  hasActiveClock: z.boolean(),
  flipPressure: z.number().min(0).max(100).optional(),
  recentMoves: z.array(actorOffstageMoveSchema).min(1).optional(),
});
export type DualTrackGraphNode = z.infer<typeof dualTrackGraphNodeSchema>;

export const dualTrackCharacterGraphSnapshotSchema = z.object({
  projectId: z.string().min(1),
  viewMode: dualTrackGraphViewModeSchema,
  asOfEpisodeId: z.string().min(1).optional(),
  asOfStoryTime: z.number().int().optional(),
  observerId: z.string().min(1).optional(),
  availableEpisodeIds: z.array(z.string().min(1)).default([]),
  nodes: z.array(dualTrackGraphNodeSchema),
  actualEdges: z.array(dualTrackGraphEdgeSchema),
  beliefEdges: z.array(dualTrackGraphEdgeSchema),
  dramaticDiscrepancies: z.array(dramaticDiscrepancySchema),
  latestSimTickId: z.string().min(1).optional(),
  generatedAt: z.string().min(1),
});
export type DualTrackCharacterGraphSnapshot = z.infer<typeof dualTrackCharacterGraphSnapshotSchema>;

// ── 11. 世界模拟驾驶舱总览状态（WorldSimDashboardState）──

export const worldSimDashboardStateSchema = z.object({
  projectId: z.string().min(1),
  configuredAutonomyMode: worldSimAutonomyModeSchema.optional(),
  effectiveAutonomyMode: worldSimAutonomyModeSchema,
  isLegacySilentFallback: z.boolean(),
  activeActorClocks: z.array(actorAgendaClockSchema),
  factionClocks: z.array(factionWorldClockSchema),
  ripples: z.array(causalRippleSchema),
  recentPatches: z.array(worldSimPatchSchema),
  atlasOverlays: z.array(worldSimAtlasOverlaySchema),
  recentAuditLogs: z.array(worldSimAuditLogSchema),
  promotionRecommendations: z.array(promotionRecommendationSchema),
  latestTick: worldSimTickSchema.optional(),
  canRollbackLastTick: z.boolean(),
  updatedAt: z.string().min(1),
});
export type WorldSimDashboardState = z.infer<typeof worldSimDashboardStateSchema>;

// ── 12. IPC 请求/响应契约（9 条 V2 通道，供 ipc.ts / shell handlers / renderer 共用单源）──

export const worldSimV2GetDashboardStateInputSchema = z.object({
  projectPath: z.string().min(1),
  asOfEpisodeId: z.string().min(1).optional(),
});
export type WorldSimV2GetDashboardStateInput = z.infer<
  typeof worldSimV2GetDashboardStateInputSchema
>;

export const worldSimV2GetDashboardStateResultSchema = z.object({
  ok: z.boolean(),
  state: worldSimDashboardStateSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2GetDashboardStateResult = z.infer<
  typeof worldSimV2GetDashboardStateResultSchema
>;

export const worldSimV2SetAutonomyModeInputSchema = z.object({
  projectPath: z.string().min(1),
  mode: worldSimAutonomyModeSchema,
});
export type WorldSimV2SetAutonomyModeInput = z.infer<typeof worldSimV2SetAutonomyModeInputSchema>;

export const worldSimV2SetAutonomyModeResultSchema = z.object({
  ok: z.boolean(),
  configuredMode: worldSimAutonomyModeSchema.optional(),
  effectiveMode: worldSimAutonomyModeSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2SetAutonomyModeResult = z.infer<typeof worldSimV2SetAutonomyModeResultSchema>;

export const worldSimV2RunManualTickInputSchema = z.object({
  projectPath: z.string().min(1),
  asOfEpisodeId: z.string().min(1).optional(),
  storyTimeDeltaDays: z.number().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});
export type WorldSimV2RunManualTickInput = z.infer<typeof worldSimV2RunManualTickInputSchema>;

export const worldSimV2RunManualTickResultSchema = z.object({
  ok: z.boolean(),
  tick: worldSimTickSchema.optional(),
  dashboard: worldSimDashboardStateSchema.optional(),
  blockedAuditLogs: z.array(worldSimAuditLogSchema).optional(),
  error: z.string().optional(),
});
export type WorldSimV2RunManualTickResult = z.infer<typeof worldSimV2RunManualTickResultSchema>;

export const worldSimV2RollbackLastTickInputSchema = z.object({
  projectPath: z.string().min(1),
  simTickId: z.string().min(1).optional(),
});
export type WorldSimV2RollbackLastTickInput = z.infer<typeof worldSimV2RollbackLastTickInputSchema>;

export const worldSimV2RollbackLastTickResultSchema = z.object({
  ok: z.boolean(),
  rolledBackTickId: z.string().min(1).optional(),
  restoredCustomDeltaCount: z.number().int().nonnegative().optional(),
  dashboard: worldSimDashboardStateSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2RollbackLastTickResult = z.infer<
  typeof worldSimV2RollbackLastTickResultSchema
>;

export const worldSimV2OverrideItemKindSchema = z.enum([
  'actor_agenda',
  'faction_clock',
  'causal_ripple',
]);
export type WorldSimV2OverrideItemKind = z.infer<typeof worldSimV2OverrideItemKindSchema>;

export const worldSimV2OverrideActionSchema = z.enum(['defer', 'ignore', 'restore', 'pin']);
export type WorldSimV2OverrideAction = z.infer<typeof worldSimV2OverrideActionSchema>;

export const worldSimV2OverrideItemInputSchema = z.object({
  projectPath: z.string().min(1),
  itemKind: worldSimV2OverrideItemKindSchema,
  itemId: z.string().min(1),
  action: worldSimV2OverrideActionSchema,
  deferredUntilEpisodeId: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
});
export type WorldSimV2OverrideItemInput = z.infer<typeof worldSimV2OverrideItemInputSchema>;

export const worldSimV2OverrideItemResultSchema = z.object({
  ok: z.boolean(),
  itemKind: worldSimV2OverrideItemKindSchema.optional(),
  itemId: z.string().min(1).optional(),
  dashboard: worldSimDashboardStateSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2OverrideItemResult = z.infer<typeof worldSimV2OverrideItemResultSchema>;

export const worldSimV2GetChapterSubtextPacketInputSchema = z.object({
  projectPath: z.string().min(1),
  episodeId: z.string().min(1),
  onStageCharacterIds: z.array(z.string().min(1)).optional(),
  sceneSummary: z.string().optional(),
  locationIds: z.array(z.string().min(1)).optional(),
});
export type WorldSimV2GetChapterSubtextPacketInput = z.infer<
  typeof worldSimV2GetChapterSubtextPacketInputSchema
>;

export const worldSimV2GetChapterSubtextPacketResultSchema = z.object({
  ok: z.boolean(),
  packet: chapterSubtextPacketSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2GetChapterSubtextPacketResult = z.infer<
  typeof worldSimV2GetChapterSubtextPacketResultSchema
>;

export const worldSimV2PromoteCharacterInputSchema = z.object({
  projectPath: z.string().min(1),
  characterId: z.string().min(1),
  confirmedByAuthor: z.boolean(),
  initialAgendaTitle: z.string().min(1).optional(),
  initialPublicStance: z.string().min(1).optional(),
  initialPrivateScheme: z.string().min(1).optional(),
});
export type WorldSimV2PromoteCharacterInput = z.infer<typeof worldSimV2PromoteCharacterInputSchema>;

export const worldSimV2PromoteCharacterResultSchema = z.object({
  ok: z.boolean(),
  characterId: z.string().min(1).optional(),
  newTier: z.literal('A').optional(),
  clock: actorAgendaClockSchema.optional(),
  blockedByLock: z.boolean().optional(),
  error: z.string().optional(),
});
export type WorldSimV2PromoteCharacterResult = z.infer<
  typeof worldSimV2PromoteCharacterResultSchema
>;

export const characterGraphGetDualTrackSnapshotInputSchema = z.object({
  projectPath: z.string().min(1),
  viewMode: dualTrackGraphViewModeSchema.optional(),
  asOfEpisodeId: z.string().min(1).optional(),
  asOfStoryTime: z.number().int().optional(),
  observerId: z.string().min(1).optional(),
  includeUndercurrent: z.boolean().optional(),
});
export type CharacterGraphGetDualTrackSnapshotInput = z.infer<
  typeof characterGraphGetDualTrackSnapshotInputSchema
>;

export const characterGraphGetDualTrackSnapshotResultSchema = z.object({
  ok: z.boolean(),
  snapshot: dualTrackCharacterGraphSnapshotSchema.optional(),
  error: z.string().optional(),
});
export type CharacterGraphGetDualTrackSnapshotResult = z.infer<
  typeof characterGraphGetDualTrackSnapshotResultSchema
>;

export const deepInquiryAdoptSandboxInputSchema = z.object({
  projectPath: z.string().min(1),
  runId: z.string().min(1),
  branchId: z.string().min(1),
  asOfEpisodeId: z.string().min(1).optional(),
  confirmedByAuthor: z.boolean().optional(),
});
export type DeepInquiryAdoptSandboxInput = z.infer<typeof deepInquiryAdoptSandboxInputSchema>;

export const deepInquiryAdoptSandboxResultSchema = z.object({
  ok: z.boolean(),
  tick: worldSimTickSchema.optional(),
  createdClockIds: z.array(z.string().min(1)).optional(),
  createdRippleIds: z.array(z.string().min(1)).optional(),
  dashboard: worldSimDashboardStateSchema.optional(),
  error: z.string().optional(),
});
export type DeepInquiryAdoptSandboxResult = z.infer<typeof deepInquiryAdoptSandboxResultSchema>;

export const worldSimV2ApplyStarterPackInputSchema = z.object({
  projectPath: z.string().min(1),
  packId: z.string().min(1),
  autonomyMode: worldSimAutonomyModeSchema.optional(),
});
export type WorldSimV2ApplyStarterPackInput = z.infer<typeof worldSimV2ApplyStarterPackInputSchema>;

export const worldSimV2ApplyStarterPackResultSchema = z.object({
  ok: z.boolean(),
  packId: z.string().min(1).optional(),
  autonomyMode: worldSimAutonomyModeSchema.optional(),
  createdFactionClockCount: z.number().int().nonnegative().optional(),
  createdActorClockCount: z.number().int().nonnegative().optional(),
  skippedDuplicateCount: z.number().int().nonnegative().optional(),
  dashboard: worldSimDashboardStateSchema.optional(),
  error: z.string().optional(),
});
export type WorldSimV2ApplyStarterPackResult = z.infer<
  typeof worldSimV2ApplyStarterPackResultSchema
>;

export interface WorldSimV2DesktopApi {
  getDashboardState(
    input: WorldSimV2GetDashboardStateInput,
  ): Promise<WorldSimV2GetDashboardStateResult>;
  setAutonomyMode(input: WorldSimV2SetAutonomyModeInput): Promise<WorldSimV2SetAutonomyModeResult>;
  runManualTick(input: WorldSimV2RunManualTickInput): Promise<WorldSimV2RunManualTickResult>;
  rollbackLastTick(
    input: WorldSimV2RollbackLastTickInput,
  ): Promise<WorldSimV2RollbackLastTickResult>;
  overrideItem(input: WorldSimV2OverrideItemInput): Promise<WorldSimV2OverrideItemResult>;
  getChapterSubtextPacket(
    input: WorldSimV2GetChapterSubtextPacketInput,
  ): Promise<WorldSimV2GetChapterSubtextPacketResult>;
  promoteCharacterToActiveActor(
    input: WorldSimV2PromoteCharacterInput,
  ): Promise<WorldSimV2PromoteCharacterResult>;
  getDualTrackCharacterGraphSnapshot(
    input: CharacterGraphGetDualTrackSnapshotInput,
  ): Promise<CharacterGraphGetDualTrackSnapshotResult>;
  adoptSandboxToUndercurrent(
    input: DeepInquiryAdoptSandboxInput,
  ): Promise<DeepInquiryAdoptSandboxResult>;
  applyStarterPack?(
    input: WorldSimV2ApplyStarterPackInput,
  ): Promise<WorldSimV2ApplyStarterPackResult>;
}
