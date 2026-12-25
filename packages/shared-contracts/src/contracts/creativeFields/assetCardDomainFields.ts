import { z } from 'zod';
import {
  characterDesignSchoolIdSchema,
  characterSoulCraftSchema,
  onionRevealLayerSchema,
} from '../character-design-schools';
import {
  boxScriptBudgetSchema,
  creativePhilosophyArchetypeSchema,
  creativePhilosophySchema,
  dramaticBoneSchema,
  dramaticBudgetSchema,
  fourBeatJourneySchema,
  sceneCraftBlueprintSchema,
} from '../screenwritingBlueprint';

export const assetCardTypeSchema = z.enum([
  'character',
  'location',
  'prop',
  'organization',
  'rule',
  'visual_motif',
  'lore',
  'golden_finger',
]);

export const assetCardStatusSchema = z.enum(['draft', 'active', 'deprecated', 'locked']);

// ── 分类词表（先验非门禁，开放 string）── mirror narrative-enums / craft-type-vocab。
// value = 推荐值；gloss = 中文注解。注入 asset-loader prompt / UI 补全 chips（非下拉单选）。
// 用户/LLM 可写词表外值（零 migration 自建新类）。确定性数据，零 LLM、零主观阈值。
// 逐卡字段清单详 design §4.1-§4.8。
export const POWER_SYSTEM_TYPE_VOCAB = [
  { value: '修炼', gloss: '境界突破式力量进阶（修真/玄幻常见）' },
  { value: '系统', gloss: '系统面板/任务/数值驱动（网游式金手指常见载体）' },
  { value: '网游', gloss: '游戏世界或游戏化现实（HP/等级/技能树）' },
  { value: '超能', gloss: '异能/超能力体系（觉醒型/变异型）' },
  { value: '无', gloss: '无显式力量体系（现实/纯文学/低魔）' },
] as const;

export const LOCATION_TYPE_VOCAB = [
  { value: '城市', gloss: '大型聚落' },
  { value: '村庄', gloss: '小型聚落' },
  { value: '要塞', gloss: '军事据点' },
  { value: '遗迹', gloss: '古代/前代遗留' },
  { value: '自然地貌', gloss: '山川/森林/荒野等天然环境' },
  { value: '建筑内部', gloss: '单栋建筑的内部空间' },
  { value: '秘境', gloss: '异空间/隐藏领域' },
] as const;

export const PROP_TYPE_VOCAB = [
  { value: '武器', gloss: '攻击/战斗器具' },
  { value: '防具', gloss: '防护装备' },
  { value: '消耗品', gloss: '一次性使用物品' },
  { value: '材料', gloss: '原料/资源' },
  { value: '机械', gloss: '机械装置' },
  { value: '文献', gloss: '书籍/卷轴/记录' },
  { value: '货币', gloss: '交易媒介' },
  { value: '遗物', gloss: '古代/神圣遗物' },
] as const;

export const ORGANIZATION_TYPE_VOCAB = [
  { value: '国家', gloss: '政权实体' },
  { value: '宗教', gloss: '信仰组织' },
  { value: '军事', gloss: '军队/骑士团' },
  { value: '商业', gloss: '商会/公司/公会' },
  { value: '学术', gloss: '学派/研究院' },
  { value: '秘密结社', gloss: '地下/隐秘组织' },
  { value: '家族', gloss: '血缘世族' },
  { value: '帮派', gloss: '江湖/黑道帮会' },
] as const;

export const RULE_TYPE_VOCAB = [
  { value: '自然法则', gloss: '世界底层物理/魔法规律' },
  { value: '神定律法', gloss: '神明/创世者设定的规则' },
  { value: '契约规则', gloss: '契约/誓约的约束机制' },
  { value: '诅咒机制', gloss: '诅咒的运作规则' },
  { value: '社会铁律', gloss: '社会运转的刚性规则' },
  { value: '规则怪谈规则', gloss: '规则怪谈型怪异规则（遵守/违反后果）' },
] as const;

export const VISUAL_MOTIF_TYPE_VOCAB = [
  { value: '视觉', gloss: '画面意象' },
  { value: '听觉', gloss: '声音意象' },
  { value: '触觉', gloss: '触感意象' },
  { value: '嗅觉', gloss: '气味意象' },
  { value: '动作', gloss: '反复出现的动作' },
  { value: '场景', gloss: '反复出现的场景类型' },
  { value: '数字', gloss: '反复出现的数字符号' },
] as const;

export const LORE_TYPE_VOCAB = [
  { value: '创世神话', gloss: '世界起源神话' },
  { value: '英雄传说', gloss: '英雄人物传说' },
  { value: '历史叙事', gloss: '历史事件叙述' },
  { value: '民间谣言', gloss: '坊间流传/都市传说' },
  { value: '未解之谜', gloss: '谜题型叙事' },
  { value: '预言', gloss: '预兆/预言类' },
  { value: '禁忌故事', gloss: '被禁止流传的故事' },
] as const;

export const GOLDEN_FINGER_TYPE_VOCAB = [
  { value: '系统型', gloss: '系统面板/任务驱动的外挂' },
  { value: '血脉型', gloss: '血统/血脉觉醒的能力' },
  { value: '器物型', gloss: '依附特定器物的外挂' },
  { value: '知识型', gloss: '前世记忆/超前知识' },
  { value: '规则型', gloss: '操纵/豁免世界规则' },
  { value: '契约型', gloss: '与超凡存在契约' },
  { value: '体质型', gloss: '特殊体质/身体改造' },
] as const;

export const GOLDEN_FINGER_ESSENCE_VOCAB = [
  { value: '信息', gloss: '信息不对称（先知/全知）' },
  { value: '时间', gloss: '时间不对称（回溯/暂停/加速）' },
  { value: '规则', gloss: '规则不对称（豁免/改写/优先）' },
  { value: '资源', gloss: '资源不对称（无限/快速获取）' },
] as const;

// ── 公共 sub-schemas（所有 8 类共享，全 optional）── design §3。
// CR-001a：narrative 仅保留 storyFunction + coreConflict；themeMapping 退场（与 visual_motif
// 顶层三层 themeMapping 同名冲突——per-type 专字段为准，base 公共字段对该类退场）。
// narrative：故事功能 / 核心冲突。
export const narrativeSchema = z.object({
  storyFunction: z.string().optional(), // 故事功能（主角/对手/镜像/催化…）
  coreConflict: z.string().optional(), // 核心冲突
});
// writingCheatSheet：第一印象 / 反复意象 / 专属词汇（动词·形容词·比喻·禁用词）。
// CR-002：nested object 组用 .nullish()（防 LLM 产 null 致 parse 失败；接受 undefined+null）。
export const writingCheatSheetSchema = z.object({
  firstImpression: z.string().optional(), // 第一印象
  recurringImagery: z.array(z.string()).optional(), // 反复意象
  vocabulary: z
    .object({
      verbs: z.array(z.string()).optional(), // 专属动词
      adjectives: z.array(z.string()).optional(), // 专属形容词
      metaphors: z.array(z.string()).optional(), // 专属比喻
      forbidden: z.array(z.string()).optional(), // 禁用词（OOC 风险）
    })
    .nullish(),
});
// secrets：表面 vs 真相（信息差）。
// CR-001b 边界：per-type 专字段（如 lore.truth 层级 object / character 未直接复用）在列为准时，
// 此处 truth 为 string 是「非专字段卡的通用 fallback」——lore 卡读自有更富的 truth 层级 object。
export const secretsSchema = z.object({
  surface: z.string().optional(), // 表面（外人/读者初见）
  truth: z.string().optional(), // 真相（读者知/作者设定；lore 卡用自有 truth 层级 object 为准）
});
// worldAndCanon：本地世界规则 / 同人 canon 锚点。
// CR-001b 边界：per-type 专字段（如 character.fanficCanon）在列为准时，此处 canonAnchors 为
// 「非专字段卡的通用 fallback」——character 卡读自有 fanficCanon 同人锚点为准。
// CR-002：nested object 组用 .nullish()（localRules/canonAnchors 为数组保持 .optional 不动）。
export const worldAndCanonSchema = z.object({
  localRules: z.array(z.string()).optional(), // 本地世界规则（本卡相关的局部规则）
  canonAnchors: z.array(z.string()).optional(), // 同人 canon 锚点（原作引用；character 卡用 fanficCanon 为准）
});

// ── per-type 字段 schemas（discriminated by `type`，全 optional）── 严格对照 design §4。
// 字段分组为 nested optional object，提供 typed 引导同时保持 backward-compat（缺失即未设）。
// 各分类字段（类型/层级…）= 自由值 z.string + 上方词表先验（非 z.enum）。

// §4.1 角色卡 character：弧 → growth_curve（核心欲望 static 在卡，演变在 growth_curve）。
// CR-002：nested object 组用 .nullish()（防 LLM 产 null 致整卡 parse 失败；接受 undefined+null）。
export const masqueradeLayerSchema = z.enum([
  'surface_mundane', // 明面日常身份/保护色
  'mid_alias', // 暗线行动小号/伪装马甲
  'hidden_mastermind', // 幕后底牌真身/最高位格大号
]);
export type MasqueradeLayer = z.infer<typeof masqueradeLayerSchema>;

export const masqueradeStatusSchema = z.enum([
  'tightly_hidden', // 捂紧显圣中（严禁漏底）
  'suspected_tension', // 被怀疑试探拉扯期
  'revealed', // 已掉马曝光
  'feigned_death_retired', // 死遁销号
]);
export type MasqueradeStatus = z.infer<typeof masqueradeStatusSchema>;

export const characterMasqueradeItemSchema = z.object({
  personaId: z.string().min(1),
  codename: z.string().min(1),
  layer: masqueradeLayerSchema.default('mid_alias'),
  publicMask: z.string().optional(),
  isolationAnchors: z.array(z.string()).default([]),
  knownByCharacterIds: z.array(z.string()).default([]),
  status: masqueradeStatusSchema.default('tightly_hidden'),
  unmaskCondition: z.string().optional(),
  plannedRevealEpisodeRef: z.string().optional(),
});
export type CharacterMasqueradeItem = z.infer<typeof characterMasqueradeItemSchema>;

export const characterNpcAutonomySchema = z.object({
  independentAgenda: z.string().optional(),
  localSuperiority: z.string().optional(),
  resourceCeiling: z.string().optional(),
  flipPrerequisites: z.string().optional(),
});
export type CharacterNpcAutonomy = z.infer<typeof characterNpcAutonomySchema>;

/** 戏剧错位人设类型（技能-场景错位 / 身份-三观错位 / 伪装-本性反差）。 */
export const dramaticMisalignmentKindSchema = z.enum([
  'skill_scene_mismatch',
  'identity_value_mismatch',
  'forced_persona_contrast',
]);
export type DramaticMisalignmentKind = z.infer<typeof dramaticMisalignmentKindSchema>;

/** 戏剧错位人设结构化锚点（100% additive optional，供 world-sim-precheck 匹配本章场景并注入潜台词卡）。 */
export const dramaticMisalignmentSchema = z.object({
  kind: dramaticMisalignmentKindSchema,
  innerTraitOrSkill: z.string().min(1),
  outerRoleOrContext: z.string().min(1),
  triggerSceneCues: z.array(z.string().min(1)).min(1).max(6),
  expectedIronyPayoff: z.string().min(1),
});
export type DramaticMisalignment = z.infer<typeof dramaticMisalignmentSchema>;

export const characterTierSchema = z.enum(['S', 'A', 'B', 'C']);
export type CharacterTier = z.infer<typeof characterTierSchema>;

export const CHARACTER_NAMING_TIERS = ['S', 'A', 'B', 'C'] as const;
export type CharacterNamingTier = (typeof CHARACTER_NAMING_TIERS)[number];

export const characterAddressEntrySchema = z.object({
  speakerId: z.string().max(80).optional(),
  speakerLabel: z.string().trim().min(1).max(80),
  address: z.string().trim().min(1).max(80),
  context: z.string().max(160).optional(),
});
export type CharacterAddressEntry = z.infer<typeof characterAddressEntrySchema>;

export const characterNamingProfileSchema = z.object({
  tier: z.enum(CHARACTER_NAMING_TIERS).optional(),
  paradigm: z.string().max(120).optional(),
  cultureLock: z.string().max(120).optional(),
  originLanguageName: z.string().max(160).optional(),
  etymology: z.string().max(800).optional(),
  phoneticNote: z.string().max(300).optional(),
  destinyAnchor: z.string().max(300).optional(),
  closedSetName: z.string().max(120).optional(),
  closedSetSeat: z.string().max(80).optional(),
  deprecatedNames: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  addressMatrix: z.array(characterAddressEntrySchema).max(20).optional(),
  derivedTerms: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
});
export type CharacterNamingProfile = z.infer<typeof characterNamingProfileSchema>;

/** ：角色三大待机微动作（松弛态 / 防御撒谎破绽态 / 战斗决断起手式），100% additive optional。 */
export const characterIdleActionsSchema = z.object({
  relaxed: z.string().optional(),
  tenseOrLying: z.string().optional(),
  combatResolve: z.string().optional(),
});
export type CharacterIdleActions = z.infer<typeof characterIdleActionsSchema>;

export const characterAppearanceSchema = z.object({
  visualSignature: z.string().optional(),
  attireAndDemeanor: z.string().optional(),
  habitualGesture: z.string().optional(),
  ironicProp: z.string().optional(),
  idleActions: characterIdleActionsSchema.optional(),
});
export type CharacterAppearance = z.infer<typeof characterAppearanceSchema>;

export const characterFieldsSchema = z.object({
  characterTier: characterTierSchema.optional(),
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      gender: z.string().optional(),
      orientation: z.string().optional(), // 性取向（百合/BL/言情 按需浮现，自由值）
      age: z.string().optional(),
      race: z.string().optional(),
      occupation: z.string().optional(),
      faction: z.string().optional(), // 势力归属
      functionalRole: z.string().optional(), // 八大功能人物定位（FUNCTIONAL_CHARACTER_ROLE_VOCAB）
    })
    .nullish(),
  personality: z
    .object({
      // 性格 ⭐
      coreTraits: z.array(z.string()).optional(), // 核心词（自由，无数量限制）
      surface: z.string().optional(), // 表层（外人见）
      socialMask: z.string().optional(), // 中层社交假面（对外防线与社交手腕，补齐三层剥洋葱）
      innerTruth: z.string().optional(), // 内在真相（读者知）
      personaApproach: z.string().optional(), // 三大人设抓手（PERSONA_APPROACH_VOCAB）
      strengths: z.array(z.string()).optional(),
      weaknesses: z.array(z.string()).optional(),
      emotionElasticity: z.number().min(0).max(1).optional(),
    })
    .nullish(),
  appearance: characterAppearanceSchema.nullish(),
  desireAndBottomline: z
    .object({
      // 欲望底线 ⭐（OOC 锚点核心）
      coreDesire: z.string().optional(), // 核心欲望（+维度标签）
      coreFear: z.string().optional(), // 核心恐惧
      oocAnchors: z.array(z.string()).optional(), // OOC 锚点·禁止的行为
    })
    .nullish(),
  abilities: z
    .object({
      // 能力（反玛丽苏：能力+代价）
      core: z.array(z.string()).optional(), // 核心能力
      cost: z.string().optional(), // 代价/弱点
    })
    .nullish(),
  voice: z
    .object({
      // 声线行为（OOC 判定基底）
      speechStyle: z.string().optional(), // 说话风格
      behaviorStyle: z.string().optional(), // 行为风格
    })
    .nullish(),
  background: z
    .object({
      // 背景（原始创伤归此 static；演变→growth_curve）
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
  fanficCanon: z
    .object({
      // 同人（选填）
      canonRef: z.string().optional(),
      consistency: z.string().optional(), // 不矛盾依据
      deviation: z.string().optional(), // 偏离说明
    })
    .nullish(),
  masqueradeIdentities: z.array(characterMasqueradeItemSchema).optional(),
  npcAutonomy: characterNpcAutonomySchema.nullish(),
  dramaticMisalignment: dramaticMisalignmentSchema.optional(),
  namingProfile: characterNamingProfileSchema.optional(),
  dramaticBone: dramaticBoneSchema.optional(),
  designSchoolOverride: characterDesignSchoolIdSchema.optional(),
  soulCraft: characterSoulCraftSchema.nullish(),
});

// §4.2 地点卡 location：统一 locations[]；嵌套→located_in（relationship_graph）。
// CR-002：nested object 组用 .nullish()（landmarks 为数组保持 .optional 不动）。
export const locationProgressionTierSchema = z.object({
  levelRange: z.string().optional(),
  ceilingLimit: z.string().optional(),
  coreResources: z.array(z.string()).optional(),
  localPowerRegime: z.string().optional(),
});
export type LocationProgressionTier = z.infer<typeof locationProgressionTierSchema>;

export const locationFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      type: z.string().optional(), // 城市/村庄/要塞/…（LOCATION_TYPE_VOCAB）
      scale: z.string().optional(), // 面积·人口·量级感
      region: z.string().optional(), // 所属区域
    })
    .nullish(),
  environment: z
    .object({
      // 环境 ⭐写作核心
      terrain: z.string().optional(),
      climate: z.string().optional(),
      palette: z.string().optional(), // 色调
      lighting: z.string().optional(),
      sound: z.string().optional(),
      smell: z.string().optional(),
      moodKeywords: z.array(z.string()).optional(), // 氛围关键词（自由，无上限）
    })
    .nullish(),
  ecology: z
    .object({
      // 生态（聚落类才有）
      economy: z.string().optional(),
      society: z.string().optional(),
      culture: z.string().optional(),
    })
    .nullish(),
  history: z
    .object({
      // 历史 static
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
      currentSituation: z.string().optional(), // 当前局势（story-start 快照）
    })
    .nullish(),
  progressionTier: locationProgressionTierSchema.nullish(),
  landmarks: z.array(z.string()).optional(), // 地标（标志地点）
});

// §4.3 物品卡 prop：金手指非物品卡（金手指独立卡）。
