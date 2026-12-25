import { z } from 'zod';
import {
  SETTING_GATE_MAX_EXPR_LENGTH,
  SETTING_GATE_MAX_RULES_PER_TARGET,
  settingGateRuleSchema,
} from '../setting-gate-rules';
import { sourceRefSchema } from '../source-lifecycle';
import {
  assetCardStatusSchema,
  assetCardTypeSchema,
  characterFieldsSchema,
  locationFieldsSchema,
  narrativeSchema,
  secretsSchema,
  worldAndCanonSchema,
  writingCheatSheetSchema,
} from './assetCardDomainFields';
import {
  loreFieldsSchema,
  organizationFieldsSchema,
  propFieldsSchema,
  ruleFieldsSchema,
  visualMotifFieldsSchema,
} from './assetCardWorldFields';

export const suppressionModeSchema = z.enum([
  'full_seal', // 完全休眠断奶（核心与衍生能力全部不可调用）
  'downgraded_subaccount', // 大号封禁仅留低配衍生
  'backlash_inverted', // 动用即遭致命反噬
  'stolen_contested', // 被夺走争夺中
]);
export type SuppressionMode = z.infer<typeof suppressionModeSchema>;

export const goldenFingerSuppressionArcSchema = z.object({
  arcId: z.string().min(1),
  title: z.string().min(1),
  currentlyActive: z.boolean().default(false),
  active: z.boolean().optional(),
  volumeIndex: z.number().int().min(1).optional(),
  phaseRef: z.string().optional(),
  fromEpisodeId: z.string().optional(),
  toEpisodeId: z.string().optional(),
  triggerCondition: z.string().optional(),
  suppressionMode: suppressionModeSchema.default('full_seal'),
  forbiddenCapabilities: z.array(z.string()).default([]),
  protagonistFallbackMeans: z.string().optional(),
  breakthroughCondition: z.string().optional(),
  postEvolutionNote: z.string().optional(),
});
export type GoldenFingerSuppressionArc = z.infer<typeof goldenFingerSuppressionArcSchema>;

export const goldenFingerFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      type: z.string().optional(), // 系统型/血脉型/器物型/…（GOLDEN_FINGER_TYPE_VOCAB）
      unique: z.boolean().optional(), // 是否唯一
      awakeningTime: z.string().optional(), // 觉醒时间
      essence: z.string().optional(), // 本质（不对称类型：信息/时间/规则/资源，GOLDEN_FINGER_ESSENCE_VOCAB）
      packaging: z.string().optional(), // 包装形式
    })
    .nullish(),
  abilitySystem: z
    .object({
      // 能力体系 ⭐
      coreAbility: z.string().optional(), // 核心能力（1 个）
      derivedAbilities: z.array(z.string()).optional(), // 衍生（派生：解锁/消耗/冷却/上限）
      ultimateAbility: z.string().optional(), // 终极能力（选填）
      boundaries: z.string().optional(), // 能力边界（不能做什么）
    })
    .nullish(),
  growthSystem: z
    .object({
      // 成长系统 ⭐
      mode: z.string().optional(), // 成长模式
      resources: z.string().optional(), // 成长资源
      stages: z.string().optional(), // 阶段划分（初始→完全体）
      pacing: z.string().optional(), // 成长节奏
    })
    .nullish(),
  limitations: z
    .object({
      // 限制与代价 ⭐⭐最重要（反玛丽苏核心）
      hardLimits: z.string().optional(), // 硬性限制（天花板）
      usageCost: z.string().optional(), // 使用代价（即时·延迟·累积·极端）
      conditionLimits: z.string().optional(), // 条件限制
      cognitiveLimits: z.string().optional(), // 认知限制（持有者误解=信息差）
      emotionalMoralLimits: z.string().optional(), // 情感道德限制
    })
    .nullish(),
  origin: z
    .object({
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
  worldRelation: z
    .object({
      // 与世界关系
      legality: z.string().optional(), // 合法/非法
      powerSystemPosition: z.string().optional(), // 力量体系定位
      uniqueness: z.string().optional(), // 独特性
    })
    .nullish(),
  holderRelation: z
    .object({
      // 持有者关系 ⭐
      attitudeEvolution: z.string().optional(), // 态度演变
      dependency: z.string().optional(), // 依赖独立
      identity: z.string().optional(), // 身份认同
      sentience: z.string().optional(), // 金手指意志若 sentient→考虑角色卡
    })
    .nullish(),
  balance: z
    .object({
      // 平衡性设计 ⭐爽点
      coreLogic: z.string().optional(), // 核心平衡逻辑（一句话）
      mechanism: z.string().optional(), // 平衡机制
      unsolvableDilemma: z.string().optional(), // 不能解决的核心困境
      shuangdianAndNuedian: z.string().optional(), // 爽点与虐点（+节奏）
    })
    .nullish(),
  // 中期暂时封禁 / 断奶低谷破局弧（100% optional 向后兼容）
  suppressionArcs: z.array(goldenFingerSuppressionArcSchema).optional(),
});

// ── assetCard base（公共骨架）── 既有字段 + 4 公共 sub-schema + details(customFields) + 单卡防改锁/AI补充追踪。
// `type` 不在 base（discriminatedUnion 各 variant 自带 literal）。
export const legacyFieldSchema = z.object({ path: z.string().min(1), value: z.unknown() });
export const entityIdentitySchema = z.object({
  subjectId: z.string().min(1).optional(),
  // Author declarations only. Published aliases/identity links require source-bound assertions.
  aliases: z.array(z.string()).default([]),
});

export const assetCardLockScopeSchema = z.enum([
  'core_identity', // 默认推荐：锁死名称、核心人设/底线/核心规则，放行关系、标签与备注追加
  'full_card', // 整卡冻结：拒绝一切 AI 修改或删除
]);
export type AssetCardLockScope = z.infer<typeof assetCardLockScopeSchema>;

export const assetCardAiSupplementKindSchema = z.enum(['new_card', 'field_update']);
export type AssetCardAiSupplementKind = z.infer<typeof assetCardAiSupplementKindSchema>;

export const assetCardAiSupplementSourceSchema = z.enum(['story_sync', 'agent_tool']);
export type AssetCardAiSupplementSource = z.infer<typeof assetCardAiSupplementSourceSchema>;

export const assetCardAiSupplementSchema = z.object({
  pendingReview: z.boolean(),
  kind: assetCardAiSupplementKindSchema,
  source: assetCardAiSupplementSourceSchema,
  sourceChapterRef: z.string().optional(),
  sourceChapterDisplayNumber: z.string().optional(),
  updatedPaths: z.array(z.string()).optional(),
  previousSnapshot: z.record(z.string(), z.unknown()).optional(),
  updatedAt: z.string().optional(),
});
export type AssetCardAiSupplement = z.infer<typeof assetCardAiSupplementSchema>;

// ── 全类型设定卡阶段演化契约（cardStageAnchor + cardEvolutionStage）──

export const cardStageAnchorSchema = z.object({
  phaseRef: z.string().min(1).optional(),
  fromEpisodeId: z.string().min(1).optional(),
  toEpisodeId: z.string().min(1).optional(),
  turningPointRef: z.string().min(1).optional(),
  triggerSceneRef: z.string().min(1).optional(),
});
export type CardStageAnchor = z.infer<typeof cardStageAnchorSchema>;

export const cardEvolutionStageStatusSchema = z.enum(['planned', 'active', 'retired']);
export type CardEvolutionStageStatus = z.infer<typeof cardEvolutionStageStatusSchema>;

export const cardEvolutionStageVisibilitySchema = z.enum(['public', 'author_only']);
export type CardEvolutionStageVisibility = z.infer<typeof cardEvolutionStageVisibilitySchema>;

export const cardEvolutionStageSourceSchema = z.enum(['author', 'story_sync', 'deep_inquiry']);
export type CardEvolutionStageSource = z.infer<typeof cardEvolutionStageSourceSchema>;

export const cardEvolutionStageSchema = z.object({
  stageId: z.string().min(1),
  label: z.string().min(1),
  status: cardEvolutionStageStatusSchema.default('planned'),
  phaseOrEpisodeAnchor: cardStageAnchorSchema.nullish(),
  effectiveFromChapterId: z.string().min(1).optional(),
  effectiveToChapterId: z.string().min(1).optional(),
  triggerSummary: z.string().optional(),
  fieldOverrides: z.record(z.string(), z.unknown()).optional(),
  customDetailOverrides: z.record(z.string(), z.unknown()).optional(),
  residualTrace: z.string().optional(),
  stageTaboos: z.array(z.string()).optional(),
  visibility: cardEvolutionStageVisibilitySchema.default('public'),
  source: cardEvolutionStageSourceSchema.default('author'),
  activationCondition: z.string().min(1).max(SETTING_GATE_MAX_EXPR_LENGTH).optional(),
  activationGates: z.array(settingGateRuleSchema).max(SETTING_GATE_MAX_RULES_PER_TARGET).optional(),
});
export type CardEvolutionStage = z.infer<typeof cardEvolutionStageSchema>;

export const assetCardBaseSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().optional(),
  // 一等公民卡片自定义子分类 ID（关联 .closure/setting/card-schema.yaml customCategories[].id）
  customCategory: z.string().min(1).optional(),
  // 全类型设定卡阶段演化列表（全部 8 大基础卡及自定义卡继承）
  evolutionStages: z.array(cardEvolutionStageSchema).optional(),
  // P1-11：纯 AST 声明式设定门控规则（按预过滤自定义表快照动态激活或抑制）
  activationGates: z.array(settingGateRuleSchema).max(SETTING_GATE_MAX_RULES_PER_TARGET).optional(),
  // customFields = details（first-class 编辑自由度：套不进模板的 agent/用户自由扩展）。
  // 字段名保留 `details`（零 migration，既有 project.yaml 不动）；语义 = customFields 自由补充。
  details: z.record(z.string(), z.unknown()).optional(),
  legacyFields: z.array(legacyFieldSchema).optional(),
  identity: entityIdentitySchema.optional(),
  authorProfile: z
    .object({ domain: z.enum(['initial', 'planned', 'unspecified']).default('unspecified') })
    .optional(),
  locked: z.boolean().optional(),
  lockScope: assetCardLockScopeSchema.optional(),
  aiSupplement: assetCardAiSupplementSchema.nullish(),
  tags: z.array(z.string()).default([]),
  relationships: z
    .array(
      z.object({
        targetId: z.string().min(1),
        relationType: z.string(),
        label: z.string().optional(),
      }),
    )
    .default([]),
  firstAppearance: z.string().optional(),
  sourceRefs: z.array(z.string()).default([]),
  status: assetCardStatusSchema.default('draft'),
  // 核/微 tier 标注（未标时按卡型结构默认：character/golden_finger/rule=core，其余=micro；详 setting-prefix.ts）。
  tier: z.enum(['core', 'micro']).optional(),
  /** P1-6：设定卡可见性（author 以外视角仅暴露 known；hidden/secret/author_only/foreshadow 仅作者可见）。 */
  visibility: z.enum(['known', 'hidden', 'secret', 'author_only', 'foreshadow']).optional(),
  // 4 公共 sub-schema（所有卡共享；CR-002 用 .nullish() 防 LLM 产 null 致 parse 失败）
  narrative: narrativeSchema.nullish(),
  writingCheatSheet: writingCheatSheetSchema.nullish(),
  secrets: secretsSchema.nullish(),
  worldAndCanon: worldAndCanonSchema.nullish(),
});

// ── 8 variants（每 variant = base + type literal + per-type 字段，全 optional → backward-compat）──
const characterCardSchema = assetCardBaseSchema
  .merge(characterFieldsSchema)
  .extend({ type: z.literal('character') });
const locationCardSchema = assetCardBaseSchema
  .merge(locationFieldsSchema)
  .extend({ type: z.literal('location') });
const propCardSchema = assetCardBaseSchema
  .merge(propFieldsSchema)
  .extend({ type: z.literal('prop') });
const organizationCardSchema = assetCardBaseSchema
  .merge(organizationFieldsSchema)
  .extend({ type: z.literal('organization') });
const ruleCardSchema = assetCardBaseSchema
  .merge(ruleFieldsSchema)
  .extend({ type: z.literal('rule') });
const visualMotifCardSchema = assetCardBaseSchema
  .merge(visualMotifFieldsSchema)
  .extend({ type: z.literal('visual_motif') });
const loreCardSchema = assetCardBaseSchema
  .merge(loreFieldsSchema)
  .extend({ type: z.literal('lore') });
const goldenFingerCardSchema = assetCardBaseSchema
  .merge(goldenFingerFieldsSchema)
  .extend({ type: z.literal('golden_finger') });

// discriminatedUnion('type')：每 variant 的 per-type 字段全 optional → 既有最小 card（id+type+name）仍 validate。
export const assetCardSchema = z.discriminatedUnion('type', [
  characterCardSchema,
  locationCardSchema,
  propCardSchema,
  organizationCardSchema,
  ruleCardSchema,
  visualMotifCardSchema,
  loreCardSchema,
  goldenFingerCardSchema,
]);

export const assetCardsSchema = z.array(assetCardSchema);
export type AssetCard = z.infer<typeof assetCardSchema>;

// ── AssetCard bounded action + projector（浅合并 patch，剥除 id/type，投影后由 assetCardsSchema 复验）──
export const assetCardActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_card'), card: assetCardSchema }),
  z.object({
    op: z.literal('update_card'),
    cardId: z.string().min(1),
    patch: z.record(z.string(), z.unknown()),
  }),
  z.object({ op: z.literal('remove_card'), cardId: z.string().min(1) }),
  z.object({
    op: z.literal('set_card_lock'),
    cardId: z.string().min(1),
    locked: z.boolean(),
    lockScope: assetCardLockScopeSchema.optional(),
  }),
  z.object({
    op: z.literal('accept_ai_supplement'),
    cardId: z.string().min(1),
  }),
  z.object({
    op: z.literal('revert_ai_supplement'),
    cardId: z.string().min(1),
  }),
  z.object({
    op: z.literal('upsert_evolution_stage'),
    cardId: z.string().min(1),
    stage: cardEvolutionStageSchema,
  }),
  z.object({
    op: z.literal('remove_evolution_stage'),
    cardId: z.string().min(1),
    stageId: z.string().min(1),
  }),
]);
export type AssetCardAction = z.infer<typeof assetCardActionSchema>;

// ── 单卡防改锁（core_identity / full_card）与 AI 补充追踪引擎（自定义锁策略）──

export const assetCardMutationActorSchema = z.enum(['author_ui', 'agent_tool', 'story_sync']);
export type AssetCardMutationActor = z.infer<typeof assetCardMutationActorSchema>;
