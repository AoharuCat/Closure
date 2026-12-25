import { z } from 'zod';
import { authorTasteProfileSchema, commitmentRevisionEntrySchema } from '../author-taste';
import { creativePhilosophySchema } from '../screenwritingBlueprint';
import {
  commitmentEntrySchema,
  narrativePerspectiveSchema,
  plotRulerProfileSchema,
  structurePatternSchema,
  structureStrictnessSchema,
} from './fieldMetadata';

export const creativeBriefSchema = z.object({
  genre: z.string().optional(),
  theme: z.string().optional(),
  tone: z.string().optional(),
  audience: z.string().optional(),
  length: z.string().optional(),
  // Story 1.4：作者选的结构 pattern（6 预铸 + 4 网文五族模板 + blank）。optional 零 migration；
  // 缺省视同 blank（story-planner 无 pattern 注入，自由产）。
  structure_pattern: structurePatternSchema.optional(),
  // ：主视角与叙事人称锚点（additive optional/nullish，零迁移）。
  narrative_perspective: narrativePerspectiveSchema.nullish(),
  taboos: z.array(z.string()).default([]),
  userConstraints: z.array(z.string()).default([]),
  rawRequirement: z.string(),
  // ── Story 2.4：顶层设定字段（零 migration additive optional）──
  // 既有 loose genre/audience/length 保留 back-compat；下列为结构化路由/检索/承诺字段。
  // 范式判据：字段路由/查询 = 纯代码；设定值判断 = LLM（2.5 GenreContract / Reader-Audit）。
  // genre_tags：flat 自由填 + 多值（题材方向/世界观/玩法/风格基调(爽文⭐)/叙事套路/角色处境/受众/篇幅），
  //   词表仅参考组织（POWER/题材词表）非 schema 结构。消费：2.5 GenreContract 路由 + query_craft + 2.3 cache 前缀。
  // CR-006：元素 .min(1) 拒空串 + .default([]) 一致性（与 shuangdian_preferences/commitments 对齐）。
  genre_tags: z.array(z.string().min(1)).default([]),
  // commitments：题材/叙事承诺（HE/CP/爽点底线/题材核心承诺）。消费：2.5 GenreContract。
  //   世界规则单源在 world_setting.world_constitution；commitments 引用（design §5）。
  // CR-006：type/content .min(1) 拒空 + .default([]) 一致性（optional→default，缺省 [] 非 undefined）。
  // 9.4 CR-16：元素 schema 具名导出（workflow.ts 等消费方 import CommitmentEntry 推导类型，
  //   防内联 { type: string; content: string } 与 schema 漂移——schema 收紧时编译器同步报）。
  commitments: z.array(commitmentEntrySchema).default([]),
  // emotion_arc_template：流派情绪弧模板选择（自由填+词表）。下游 Epic 5.1 建完整 EmotionArc 结构。
  emotion_arc_template: z.string().optional(),
  // shuangdian_preferences：爽点类型子集。下游 D1 知识蒸馏 / 金手指卡 / GenreContract / Director。
  // CR-006：元素 .min(1) 拒空串 + .default([]) 一致性。
  shuangdian_preferences: z.array(z.string().min(1)).default([]),
  // power_system_type：力量体系范式（修炼/系统/网游/超能/无，自由值+词表先验 POWER_SYSTEM_TYPE_VOCAB）。
  //   下游 D5 力量体系 / 规则卡 / 路由。
  power_system_type: z.string().optional(),
  // ：商业核心卖点与主要情节模式（100% additive optional）。
  core_selling_point: z.string().optional(),
  reader_desire_substitute: z.string().optional(),
  primary_plot_modes: z.array(z.string()).optional(),
  // + V3：全书结构节奏松紧度、分布区间节奏标尺档案与卖点 L1 候选线索词（100% additive optional）。
  structure_strictness: structureStrictnessSchema.optional(),
  plot_ruler_profile: plotRulerProfileSchema.optional(),
  selling_point_keywords: z.array(z.string()).optional(),
  // L1 全书构思哲学与开局/光源锚点（100% additive optional）。
  creative_philosophy: creativePhilosophySchema.optional(),
  author_taste_profile: authorTasteProfileSchema.optional(),
  commitment_revisions: z.array(commitmentRevisionEntrySchema).optional(),
});

// ── Creative Preferences 创作深度偏好（Story 8.6 R3，design D3/D4）──
//
// 分项目的作者工作方式偏好（对话问清落盘，非表单——prd R3）。四轴逐域独立不搞总档（世界深 + 大纲轻的
// 作者真实存在——世界设定型灵感）；absent = 未问 = 标准档（fresh 项目不产假偏好，引导按标准档走，D4）。
// 分项目保存不跨项目搬移（用户拍板 P3：创作风格逐项目变，上次答案是污染源；跨项目记忆归作者档案沟通层，
// R4 红线不反哺）。与既有档位正交：participationGear（写作问什么/何时问）、behaviorMode/permissionMode
// （单轮风格/工具权限）互不替代（KD1 不加旋钮——偏好只调引导深度与提议时机，不 block 任何 readiness gate）。
//
// 存储：project.yaml 顶层 creative_preferences（project.ts additive optional 零 migration），进 creative
// field 体系（creativeFieldKeys/FIELD_TO_KEY/field_metadata 版本）——复用 onFieldEdited 落盘 + PatchReview
// 人审全套，零新通道。写通道 creative_preferences_update（bounded partial set，Step 2/3）。
//
// expected_downstream_consumers:
// - Story 8.6 R5：computePipelineStage.preferencesSet（pipeline-stage.ts——四轴至少一轴或 note 非空）。
// - Story 8.6 R6：雷达段 / 8.5 弧段按 arc_timing 等轴分档措辞（workflow.ts Step 4；缺省回退标准档 =
//   8.5 原行为零回归，design §6 兼容性）。
// - Story 8.6 R2/R3：creative_preferences_update handler（Step 2/3，partial merge mirror genreContract）。

export * from '../creative-preferences';

// ── World Setting 世设 & 六大防写崩护栏（）──

/** 通用支柱 A：反派有限理性 + 配角独立生存线 + 反讨好主角症。 */
export const rationalAntagonistAndAntiSycophancySchema = z.object({
  enabled: z.boolean().default(true),
  antiSycophancy: z.boolean().default(true),
  boundedRationalityVillains: z.boolean().default(true),
  independentNpcAgendas: z.boolean().default(true),
  defaultResourceHierarchyRule: z.string().optional(),
  notes: z.string().optional(),
});
export type RationalAntagonistAndAntiSycophancyGuard = z.infer<
  typeof rationalAntagonistAndAntiSycophancySchema
>;

/** 通用支柱 B：配角立场大反转（背叛 / 洗白 / 倒戈）刚性三条件。 */
export const reversalThreeConditionsSchema = z.object({
  enabled: z.boolean().default(true),
  requireInterestOrCognitionShift: z.boolean().default(true),
  minForeshadowCount: z.number().int().min(1).max(5).default(2),
  requireMatchingHeavyCost: z.boolean().default(true),
  customBottomLine: z.string().optional(),
});
export type ReversalThreeConditionsGuard = z.infer<typeof reversalThreeConditionsSchema>;

/** 通用支柱 C：防“机械降神”与桑德森定律（死局破局与新强敌合法登场三入口）。 */
export const antiDeusExMachinaAndSandersonSchema = z.object({
  enabled: z.boolean().default(true),
  forbidUnplantedSaviorOrPower: z.boolean().default(true),
  enforceThreeLegalEntrances: z.boolean().default(true),
  preferDepthOverNewSystems: z.boolean().default(true),
  notes: z.string().optional(),
});
export type AntiDeusExMachinaAndSandersonGuard = z.infer<
  typeof antiDeusExMachinaAndSandersonSchema
>;

/** 男频/升级系核心境界具象物理锚定标尺条目。 */
export const powerTierAnchorSchema = z.object({
  tierName: z.string().min(1),
  concreteBenchmark: z.string().min(1),
  scarcityNote: z.string().optional(),
});
export type PowerTierAnchor = z.infer<typeof powerTierAnchorSchema>;

/** 分频道专项 D（男频 / 升级 / 无限 / 系统专项）：战力具象锚定、社会基准常数与换地图衔接。 */
export const powerAndMapGuardSchema = z.object({
  enabled: z.boolean().default(false),
  ceilingSummary: z.string().optional(),
  socialReferenceConstant: z.string().optional(),
  tierAnchors: z.array(powerTierAnchorSchema).default([]),
  crossTierRule: z.string().optional(),
  mapTransitionRule: z.string().optional(),
});
export type PowerAndMapGuard = z.infer<typeof powerAndMapGuardSchema>;

/** 分频道专项 E（女频 / 情感博弈 / 纯 R18 专项）：防恋爱脑与亲密戏模板化 OOC + 防强行闭嘴误会。 */
export const romanceAndPersonaGuardSchema = z.object({
  enabled: z.boolean().default(false),
  antiLoveBrainOoc: z.boolean().default(true),
  forbidArtificialMisunderstanding: z.boolean().default(true),
  intimacyPersonaAnchor: z.string().optional(),
});
export type RomanceAndPersonaGuard = z.infer<typeof romanceAndPersonaGuardSchema>;

/** 分频道专项 F（二次元同人 / 规则怪谈专项）：同人蝴蝶效应能量守恒与怪谈底层真规则锁定。 */
export const canonAndRuleGuardSchema = z.object({
  enabled: z.boolean().default(false),
  immutableMacroEvents: z.array(z.string()).default([]),
  butterflyConservationRule: z.string().optional(),
  immutableCoreRules: z.array(z.string()).default([]),
});
export type CanonAndRuleGuard = z.infer<typeof canonAndRuleGuardSchema>;

/** 世界防写崩护栏总配置（三大通用支柱 + 三大分频道专项，CR-002 nullish 兼容）。 */
export const worldGuardrailsSchema = z.object({
  presetPackId: z.string().optional(),
  rationalAntagonistAndAntiSycophancy: rationalAntagonistAndAntiSycophancySchema.nullish(),
  reversalThreeConditions: reversalThreeConditionsSchema.nullish(),
  antiDeusExMachinaAndSanderson: antiDeusExMachinaAndSandersonSchema.nullish(),
  powerAndMapGuard: powerAndMapGuardSchema.nullish(),
  romanceAndPersonaGuard: romanceAndPersonaGuardSchema.nullish(),
  canonAndRuleGuard: canonAndRuleGuardSchema.nullish(),
});
export type WorldGuardrails = z.infer<typeof worldGuardrailsSchema>;

/** ：权力生存规则、阶层金字塔、功能副业与核心资源货币。 */
export const worldSocietyAndEcologySchema = z.object({
  power_regime: z.string().optional(),
  social_hierarchy: z.union([z.string(), z.array(z.string())]).optional(),
  functional_professions: z.array(z.string()).optional(),
  resource_currencies: z.array(z.string()).optional(),
});
export type WorldSocietyAndEcology = z.infer<typeof worldSocietyAndEcologySchema>;

export const worldSettingSchema = z.object({
  premise: z.string().optional(),
  era: z.string().optional(),
  // Story 2.4：世界 impossible list（硬承诺）。消费：Reader-Audit 世界一致性 + 2.5 GenreContract。
  // vs 规则卡 rule：world_constitution 是 project-level 承诺「绝不X」；规则卡是「Y 如何运作」（design §4.5）。
  world_constitution: z.array(z.string()).optional(),
  // 按题材动态适配的六大网文防写崩护栏（additive nullish，存量项目零迁移）。
  world_guardrails: worldGuardrailsSchema.nullish(),
  // 社会权力规则 7 原型、阶层梯队、生活功能副业与核心资源货币（additive nullish）。
  society_and_ecology: worldSocietyAndEcologySchema.nullish(),
  /**
   * @deprecated Story 2.4：实体归并到地点卡（asset_cards type=location，design §6 D5 统一实体）。
   * 旧字段保留 back-compat（additive）；用户数据迁移工具后续（非 2.4 阻塞）。
   */
  locations: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        description: z.string().optional(),
      }),
    )
    .default([]),
  /**
   * @deprecated Story 2.4：归并到规则卡（asset_cards type=rule）；world_setting 留 world_constitution。
   * 旧字段保留 back-compat（additive）。
   */
  rules: z.array(z.string()).default([]),
  /**
   * @deprecated Story 2.4：归并到组织卡（asset_cards type=organization）。旧字段保留 back-compat（additive）。
   */
  power_structures: z.array(z.string()).default([]),
  /**
   * @deprecated Story 2.4：归并到规则卡（asset_cards type=rule）。旧字段保留 back-compat（additive）。
   */
  taboos: z.array(z.string()).default([]),
  /**
   * @deprecated Story 2.4：归并到视觉母题卡（asset_cards type=visual_motif）。旧字段保留 back-compat（additive）。
   */
  visual_language: z.array(z.string()).default([]),
  tone_rules: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
});

// ── Outline Phase & Story Units（中观小故事单元 3–10 章六步闭环）──

export const storyUnitSixStepsSchema = z.object({
  incident: z.string().optional(), // 情绪事件（起）
  desire: z.string().optional(), // 单元欲望目标（起）
  obstacle: z.string().optional(), // 困境阻碍（承）
  solution: z.string().optional(), // 破局方法途径（承）
  climax_twist: z.string().optional(), // 行动解决与高潮转折（转）
  harvest_hook: z.string().optional(), // 四维收获结算与持续线转续钩子（合）
});
export type StoryUnitSixSteps = z.infer<typeof storyUnitSixStepsSchema>;

export const storyUnitFunctionalCastMemberSchema = z.union([
  z.string().min(1),
  z.object({
    characterId: z.string().min(1).optional(),
    name: z.string().optional(),
    functionalRole: z.string().optional(),
    purpose: z.string().optional(),
  }),
]);
export type StoryUnitFunctionalCastMember = z.infer<typeof storyUnitFunctionalCastMemberSchema>;

export const storyUnitAntiBlockLockSchema = z.object({
  conflict_category: z.string().optional(),
  obstacle_category: z.string().optional(),
  solution_source: z.string().optional(),
  solution_asset_refs: z.array(z.string().min(1)).optional(),
});
export type StoryUnitAntiBlockLock = z.infer<typeof storyUnitAntiBlockLockSchema>;

export const storyUnitRenewalTypeSchema = z.enum([
  'escalate_goal',
  'new_threat',
  'unlock_higher_map',
  'unsolved_cost',
  'mystery_deepen',
]);
export type StoryUnitRenewalType = z.infer<typeof storyUnitRenewalTypeSchema>;

export const storyUnitAntiDeflationRenewalSchema = z.object({
  continuous_line_ref: z.string().min(1).optional(),
  next_desire_seed: z.string().optional(),
  renewal_type: storyUnitRenewalTypeSchema.optional(),
});
export type StoryUnitAntiDeflationRenewal = z.infer<typeof storyUnitAntiDeflationRenewalSchema>;

export const mapChangePrecursorsSchema = z.object({
  next_map_hint: z.string().optional(),
  current_map_exhausted: z.string().optional(),
  protagonist_ready: z.string().optional(),
});
export type MapChangePrecursors = z.infer<typeof mapChangePrecursorsSchema>;

// ── Atlas 情节五级空间联动契约（严格 Additive Optional，旧项目零迁移）──

export const phaseTransitionPrecursorKindSchema = z.enum([
  'upper_envoy',
  'ceiling_reached',
  'gateway_or_crisis',
  'custom',
]);
export type PhaseTransitionPrecursorKind = z.infer<typeof phaseTransitionPrecursorKindSchema>;

export const phaseTransitionPrecursorSchema = z.object({
  kind: phaseTransitionPrecursorKindSchema,
  summary: z.string().min(1),
  targetEpisodeId: z.string().min(1).optional(),
});
export type PhaseTransitionPrecursor = z.infer<typeof phaseTransitionPrecursorSchema>;

export const phaseSpatialAnchorSchema = z.object({
  primaryDomainId: z.string().min(1).optional(),
  primaryMapId: z.string().min(1).optional(),
  primaryRegionObjectId: z.string().min(1).optional(),
  mapTierRank: z.number().int().nonnegative().optional(),
  transitionPrecursors: z.array(phaseTransitionPrecursorSchema).max(6).optional(),
  freeformOverride: z
    .object({
      enabled: z.boolean(),
      reason: z.string().min(1),
    })
    .optional(),
});
export type PhaseSpatialAnchor = z.infer<typeof phaseSpatialAnchorSchema>;

export const storyUnitExpeditionObjectiveKindSchema = z.enum([
  'treasure',
  'rescue',
  'intel',
  'diplomacy',
  'siege',
  'escape',
  'other',
]);
export type StoryUnitExpeditionObjectiveKind = z.infer<
  typeof storyUnitExpeditionObjectiveKindSchema
>;

export const storyUnitSpatialTrajectorySchema = z.object({
  originObjectId: z.string().min(1).optional(),
  waypointObjectIds: z.array(z.string().min(1)).max(16).optional(),
  destinationObjectId: z.string().min(1).optional(),
  prerequisiteExpedition: z
    .object({
      targetLineId: z.string().min(1).optional(),
      objectiveKind: storyUnitExpeditionObjectiveKindSchema.optional(),
      returnRequired: z.boolean().optional(),
    })
    .optional(),
});
export type StoryUnitSpatialTrajectory = z.infer<typeof storyUnitSpatialTrajectorySchema>;

export const spatialTransitionModeSchema = z.enum([
  'continuous',
  'montage_skip',
  'hard_cut',
  'flashback',
  'freeform_override',
]);
export type SpatialTransitionMode = z.infer<typeof spatialTransitionModeSchema>;

export const spatialTransitionSchema = z.object({
  mode: spatialTransitionModeSchema.default('continuous'),
  travelModeHint: z.string().optional(),
  freeformOverride: z
    .object({
      reason: z.string().min(1),
    })
    .optional(),
});
export type SpatialTransition = z.infer<typeof spatialTransitionSchema>;
