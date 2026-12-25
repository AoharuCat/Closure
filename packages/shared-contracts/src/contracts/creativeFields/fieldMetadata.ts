import { z } from 'zod';
import { preserveTypedLegacyFields } from '../legacy-fields';
import { sourceRefSchema } from '../source-lifecycle';

// ── Creative Field Key ──

export const creativeFieldKeys = [
  'creative_brief',
  'world_setting',
  'outline',
  'episode_outlines',
  'growth_curve',
  'pacing_curve',
  'emotion_curve',
  'asset_cards',
  'relationship_graph',
  'promise_registry',
  'info_release_map',
  'scene_graph',
  // Story 8.2：写手声明的弧节拍（LLM-authored 叙事状态，mirror promise_registry 归属——非 closure_*
  // 派生表）。加 key 四处映射同步（interface-contracts Convention）：fieldSyncBridge / localProjectRepository
  // FIELD_TO_KEY 已同步；agent FIELD_ALIAS + story-sync prompt union 留 agent 消费轮（Step 3/4）。
  'arc_registry',
  // Story 8.6：创作深度偏好（分项目工作方式，四轴 + note，schema 见下方 Creative Preferences 段；absent =
  // 未问 = 标准档，不产假偏好）。加 key 四处映射同步（interface-contracts Convention）：fieldSyncBridge /
  // localProjectRepository FIELD_TO_KEY 已同步；agent FIELD_ALIAS / story-sync prompt union 不消费本字段
  // （偏好非链段创作素材、非正文反哺目标）不加。
  'creative_preferences',
] as const;

export type CreativeFieldKey = (typeof creativeFieldKeys)[number];

export const creativeFieldKeySchema = z.enum(creativeFieldKeys);

// ── Field Metadata ──

export const fieldMetadataSchema = z.object({
  version: z.number().int().nonnegative(),
  source: z.enum(['user', 'agent', 'imported', 'sync']),
  locked: z.boolean().default(false),
  dependsOn: z
    .array(
      z.object({
        field: creativeFieldKeySchema,
        version: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  stale: z.boolean().default(false),
  lastSyncedAt: z.string().datetime().optional(),
  // Diagnostic provenance only; never source qualification or permission.
  diagnosticBasis: z
    .object({
      sourceField: z.enum(['asset_cards', 'relationship_graph', 'scene_graph']),
      sourceVersion: z.number().int().nonnegative(),
      changedCardIds: z.array(z.string().min(1)).max(128),
      changedSceneIds: z.array(z.string().min(1)).max(128).optional(),
      changedLineIds: z.array(z.string().min(1)).max(128).optional(),
      coarse: z.literal(true).optional(),
      documentWitness: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .refine(
      (basis) =>
        basis.coarse ||
        basis.changedCardIds.length +
          (basis.changedSceneIds?.length ?? 0) +
          (basis.changedLineIds?.length ?? 0) >
          0,
    )
    .optional(),
});

// ── Creative Brief ──

// Story 1.4 结构 pattern（6 预铸骨架 + 空白起步）。归设定层（epics.md:358-362
// Story 2.4「情节结构 pattern」是核心设定字段），1.4 提前落 creative_brief。
// pattern 是作者显式选择（NewProjectDialog），非 intake 自由文本推断--选 pattern
// 起步 -> story-planner 按 PATTERN_SEEDS 注入 prompt 产初始主线 / 增量按生长规则加线。
// 6 pattern 骨架数据 + instantiatePattern 纯函数见 pattern-seeds.ts（co-located 纯数据）。
export const structurePatternSchema = z.enum([
  'anchor-single', // 锚点单线
  'lotus-converging', // 总分总莲花
  'main-sub-dual', // 主副双线
  'progressive-jigsaw', // 递进阶梯拼图
  'parallel-weak', // 并列弱主线
  'triple-interactive', // 三线交互
  // 四套网文五族多线编织模板（100% 增量向后兼容）
  'webnovel-prerequisite-ladder', // 前提阶梯递进
  'webnovel-dual-interleave', // 双线穿插蓄爆
  'webnovel-mystery-foreshadow-web', // 悬疑伏笔融合网
  'webnovel-ensemble-faction-weave', // 宗门群像多工具线
  'blank', // 空白起步（seed 不强制）
]);

export type StructurePattern = z.infer<typeof structurePatternSchema>;

/**
 * 承诺条目（creative_brief.commitments 元素，9.4 CR-16 具名导出）。
 * type = 承诺类别（自由值：HE/BE/CP/爽点底线/题材核心承诺…）；content = 承诺内容。
 */
export const commitmentEntrySchema = z.object({
  type: z.string().min(1),
  content: z.string().min(1),
});
export type CommitmentEntry = z.infer<typeof commitmentEntrySchema>;

/** 叙事人称（总览页立项盘 / 创作 Brief 叙事视角锚点）。 */
export const narrativePersonSchema = z.enum([
  'first_person', // 第一人称（“我”）
  'third_person', // 第三人称（“他/她”）
  'second_person', // 第二人称（“你”）
]);
export type NarrativePerson = z.infer<typeof narrativePersonSchema>;

/** 叙事视角模式（单主限知 / 双主 / 多视角群像 / 全知，兼容单维简写枚举）。 */
export const povModeSchema = z.enum([
  'single_limited', // 单主限知视角
  'dual_pov', // 双主视角轮换
  'multi_pov', // 多视角/群像轮换
  'omniscient', // 全知俯瞰视角
  'first_person', // 第一人称限知（兼容单维枚举）
  'third_person_limited', // 第三人称单主限知（兼容单维枚举）
  'third_person_multi', // 第三人称多视角轮换（兼容单维枚举）
]);
export type PovMode = z.infer<typeof povModeSchema>;

/** 主角聚焦类型（男主 / 女主 / 双主 / 群像）。 */
export const protagonistFocusSchema = z.enum([
  'male_lead', // 男主视角
  'female_lead', // 女主视角
  'dual_lead', // 双主并重
  'ensemble', // 多线群像
]);
export type ProtagonistFocus = z.infer<typeof protagonistFocusSchema>;

/** 创作 Brief 叙事视角配置（100% optional 向后兼容）。 */
export const narrativePerspectiveSchema = z.object({
  person: narrativePersonSchema.optional(),
  pov_mode: povModeSchema.optional(),
  protagonist_focus: protagonistFocusSchema.optional(),
  viewpoint_notes: z.string().max(500).optional(),
  focal_character_note: z.string().max(500).optional(),
});
export type NarrativePerspective = z.infer<typeof narrativePerspectiveSchema>;

/** 全书结构节奏松紧度（商业紧绷 / 有机张弛 / 文学留白）。 */
export const structureStrictnessSchema = z.enum([
  'commercial_tight',
  'balanced_organic',
  'literary_freeform',
]);
export type StructureStrictness = z.infer<typeof structureStrictnessSchema>;

/**
 * 节奏分布区间标尺（）：
 * 用分布区间 `{ min, p25, p75, max, variance_note? }` 废除单一均值死线，
 * 鼓励长短交错与呼吸变奏，严禁把标尺当军训打卡表。
 * 保持纯 Zod 对象（零 .transform/.pipe），100% 兼容 Draft-7 JSON Schema。
 */
export const plotRulerBandSchema = z.object({
  min: z.number(),
  p25: z.number(),
  p75: z.number(),
  max: z.number(),
  variance_note: z.string().optional(),
});
export type PlotRulerBand = z.infer<typeof plotRulerBandSchema>;

/**
 * 全书自适应节奏标尺档案（）：
 * 既支持 V3 标准分布区间字段，又通过 z.looseObject 100% 兼容既有自由扩展记录（零迁移、不剥离未知键）。
 */
export const plotRulerProfileSchema = z.looseObject({
  compressionToReboundRatioBand: plotRulerBandSchema.optional(),
  unitChapterSpanBand: plotRulerBandSchema.optional(),
  hookDensityPer10EpisodesBand: plotRulerBandSchema.optional(),
  sellingPointMaxStarvationChapters: z.number().int().positive().optional(),
  foreshadowDensityPer10kBand: plotRulerBandSchema.optional(),
  sourceDeconTitle: z.string().optional(),
  presetKey: z.string().optional(),
  generatedAt: z.string().optional(),
  // 可选辅助元信息（供 Decon 桥、Overview 预设选择、EmotionVerify/Planners 消费）
  source: z.enum(['genre_preset', 'decon_derived', 'author_custom']).optional(),
  sourceRef: z.string().optional(),
  label: z.string().optional(),
  genreTags: z.array(z.string().min(1)).optional(),
  preferredInfoGapModes: z.array(z.string()).optional(),
  coreRhythmFormula: z.string().optional(),
  maxConsecutiveSuppressionChapters: z.number().int().positive().optional(),
  maxConsecutiveClimaxChapters: z.number().int().positive().optional(),
  minCompressionDip: z.number().max(0).optional(),
  goldenOpeningMaxNamedChars: z.number().int().positive().optional(),
});
export type PlotRulerProfile = z.infer<typeof plotRulerProfileSchema>;

/** 内置 25 套网文流派节奏标尺预设键名（11 基础题材域 + 12 全龄热门细分流派 + 2 R18 专属流派）。 */
export const GENRE_PLOT_RULER_PRESET_KEYS = [
  // 基础题材域（6 原有 + 5 新增 = 11）
  'xianxia',
  'urban',
  'history',
  'mystery',
  'scifi',
  'romance',
  'fantasy',
  'wuxia',
  'game',
  'sports',
  'military',
  // 全龄热门细分流派（12）
  'system-panel-life-sim',
  'rule-horror-time-loop',
  'infinite-stream-god-squad',
  'clan-cultivation-kingdom-building',
  'behind-scenes-masquerade-fourth-crisis',
  'apocalypse-hoarding-cyber-evo',
  'crematorium-broken-mirror',
  'transmigration-mind-reading-melon',
  'ancient-household-intrigue-marriage',
  'quick-transmigration-villain-redemption',
  'acg-fanfic-canon-redemption',
  'light-novel-shuraba-misunderstanding-comedy',
  // R18 专属流派标尺（2，adultOnly: true）
  'r18-high-tension-taboo-romance',
  'r18-special-setting-abo-succubus',
] as const;

export type GenrePlotRulerPresetKey = (typeof GENRE_PLOT_RULER_PRESET_KEYS)[number];

export const DOMAIN_PLOT_RULER_KEYS: ReadonlySet<GenrePlotRulerPresetKey> = new Set([
  'xianxia',
  'urban',
  'history',
  'mystery',
  'scifi',
  'romance',
  'fantasy',
  'wuxia',
  'game',
  'sports',
  'military',
]);

export interface GenrePlotRulerPreset extends PlotRulerProfile {
  presetKey: GenrePlotRulerPresetKey;
  source: 'genre_preset';
  sourceRef: string;
  label: string;
  genreTags: string[];
  adultOnly?: boolean;
  compressionToReboundRatioBand: PlotRulerBand;
  unitChapterSpanBand: PlotRulerBand;
  hookDensityPer10EpisodesBand: PlotRulerBand;
  sellingPointMaxStarvationChapters: number;
  foreshadowDensityPer10kBand: PlotRulerBand;
}

// `StripDefault` 不设约束：zod 4 的 ZodRawShape 值类型是核心接口 $ZodType（非
// ZodType 类），映射类型里 `StripDefault<S[K]>` 若约束到类即 TS2344；条件类型
// 本身对任意 F 都良构（非 ZodDefault → 原样透传）。
type StripDefault<F> = F extends z.ZodDefault<infer I> ? I : F;
export const stripFieldDefault = <F extends z.ZodType>(field: F): StripDefault<F> =>
  (field instanceof z.ZodDefault ? field.removeDefault() : field) as StripDefault<F>;
type PatchShape<S extends z.ZodRawShape> = { [K in keyof S]: z.ZodOptional<StripDefault<S[K]>> };
export const patchShapeOf = <S extends z.ZodRawShape>(shape: S): PatchShape<S> =>
  // shape 值运行时实为 ZodType 类实例（仅静态类型是 $ZodType），收窄到类后 strip/
  // optional；Object.fromEntries 丢键级泛型，经 unknown 还原 PatchShape 映射形。
  Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [
      key,
      stripFieldDefault(field as z.ZodType).optional(),
    ]),
  ) as unknown as PatchShape<S>;
