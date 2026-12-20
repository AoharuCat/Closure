import { groundedBeatReferenceSchema, publishedSourceSpanSchema } from './grounded-beat';
import { z } from 'zod';
import { preserveTypedLegacyFields } from './legacy-fields';
import { sourceRefSchema } from './source-lifecycle';
import {
  sceneNarrativeTimeSchema,
  sceneTimePlanRefSchema,
  sceneTimeReferenceIssues,
} from './narrative-time/scene-plan';
import type { CardSchemaSpec } from './card-schema';
import { isPlainRecord as isPlainRecordGuard } from '../utils/pureHelpers';
import {
  boxScriptBudgetSchema,
  creativePhilosophyArchetypeSchema,
  creativePhilosophySchema,
  dramaticBoneSchema,
  dramaticBudgetSchema,
  fourBeatJourneySchema,
  sceneCraftBlueprintSchema,
} from './screenwritingBlueprint';
import {
  SETTING_GATE_MAX_EXPR_LENGTH,
  SETTING_GATE_MAX_RULES_PER_TARGET,
  settingGateRuleSchema,
} from './setting-gate-rules';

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
  // Wave 8 V3：四套网文五族多线编织模板（100% 增量向后兼容）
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

/** 全书结构节奏松紧度（Wave 8 P0-02：商业紧绷 / 有机张弛 / 文学留白）。 */
export const structureStrictnessSchema = z.enum([
  'commercial_tight',
  'balanced_organic',
  'literary_freeform',
]);
export type StructureStrictness = z.infer<typeof structureStrictnessSchema>;

/**
 * 节奏分布区间标尺（Wave 8 V3）：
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
 * 全书自适应节奏标尺档案（Wave 8 V3）：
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

const DOMAIN_PLOT_RULER_KEYS: ReadonlySet<GenrePlotRulerPresetKey> = new Set([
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

/**
 * 25 套内置网文流派分布区间标尺预设（Wave 8 V3 + Wave 10.1A 补齐 5 主域与 2 套 R18 标尺）：
 * 全量采用 `{ min, p25, p75, max, variance_note }` 弹性分布区间，供零拆书项目一键定盘或作者微调覆盖。
 */
export const GENRE_PLOT_RULER_PRESETS: Readonly<
  Record<GenrePlotRulerPresetKey, GenrePlotRulerPreset>
> = {
  xianxia: {
    presetKey: 'xianxia',
    source: 'genre_preset',
    sourceRef: 'playbook-xianxia',
    label: '玄幻仙侠升级流标尺',
    genreTags: ['玄幻', '仙侠'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.25,
      max: 1.9,
      variance_note: '小境界突破可短压快爽，大境界/宗门大比宜深压 3–5 章再越级爆发',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 9,
      max: 14,
      variance_note: '日常历练 3–5 章收束，大比或秘境副本可扩展至 10–14 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '允许修炼突破后留 1–2 章喘息盘点，不必章章强断章',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 5.0,
      variance_note: '上界伏笔与功法机缘宜跨卷长埋，单元内保持适度草蛇灰线',
    },
    coreRhythmFormula: '受限受辱蓄压 → 暗得机缘/前提破境 → 当众越级显圣 → 四重结算与上界新钩',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  urban: {
    presetKey: 'urban',
    source: 'genre_preset',
    sourceRef: 'playbook-urban',
    label: '都市异能/职场爽文标尺',
    genreTags: ['都市', '都市职场'],
    compressionToReboundRatioBand: {
      min: 0.3,
      p25: 0.45,
      p75: 1.05,
      max: 1.6,
      variance_note: '都市生活痛点直给易共鸣，轻压即能打出干脆利落的职场/身份反转',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 3,
      p75: 6,
      max: 10,
      variance_note: '日常冲突 2–4 章快结，大型商战或资本博弈可拉至 7–10 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '高频现实悬念与身份暴露临界点交替驱动追读',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.5,
      p75: 2.8,
      max: 4.5,
      variance_note: '人脉暗牌与商战底牌提前 1–2 单元轻埋，忌过度堆砌晦涩设定',
    },
    coreRhythmFormula:
      '现实轻视/卡脖子 → 亮出信息或稀缺能力底牌 → 分层围观破防 → 事业/人脉升阶新局',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.18,
    goldenOpeningMaxNamedChars: 5,
  },
  history: {
    presetKey: 'history',
    source: 'genre_preset',
    sourceRef: 'playbook-history',
    label: '历史穿越/朝堂争霸标尺',
    genreTags: ['历史', '历史穿越'],
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.7,
      p75: 1.45,
      max: 2.2,
      variance_note: '历史权谋与战役重真实阻力，蓄压偏深后一战定乾坤更具厚重感',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 10,
      max: 16,
      variance_note: '小计谋/技术改良 4–6 章，重大朝堂弹劾或战役可延展至 12–16 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 3,
      p25: 5,
      p75: 7,
      max: 9,
      variance_note: '允许以余味收束、人物政见交锋或民生日常替代强惊悚断章',
    },
    sellingPointMaxStarvationChapters: 6,
    foreshadowDensityPer10kBand: {
      min: 1.8,
      p25: 2.5,
      p75: 4.2,
      max: 6.5,
      variance_note: '粮草、暗棋、朝局派系伏笔需提早数章自然落子',
    },
    coreRhythmFormula:
      '时代死局与派系倾轧 → 借现代认知/基层经营攒筹码 → 朝堂或沙场破局 → 格局升维牵动新势力',
    maxConsecutiveSuppressionChapters: 5,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.25,
    goldenOpeningMaxNamedChars: 5,
  },
  mystery: {
    presetKey: 'mystery',
    source: 'genre_preset',
    sourceRef: 'playbook-mystery',
    label: '悬疑推理/探案解谜标尺',
    genreTags: ['悬疑', '悬疑推理'],
    compressionToReboundRatioBand: {
      min: 0.5,
      p25: 0.75,
      p75: 1.6,
      max: 2.4,
      variance_note: '谜团迷雾与假说受挫持续蓄压，真相揭穿时靠认知颠覆一次性释放',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 10,
      max: 15,
      variance_note: '短案 4–6 章，连环大案与多层伪装反转可拉长至 10–15 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 6,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '以反常细节、证词矛盾与新尸体/新疑点保持高密认知拉扯',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 2.5,
      p25: 3.5,
      p75: 5.5,
      max: 8.5,
      variance_note: '公平推理铁律：重大反转前至少埋设 2 处以上可复盘的前置线索',
    },
    coreRhythmFormula:
      '诡异案发与认知失衡 → 抽丝剥茧碰壁/误导反转 → 拼齐隐藏线索揭破伪装 → 案中案牵出幕后暗网',
    maxConsecutiveSuppressionChapters: 5,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.25,
    goldenOpeningMaxNamedChars: 5,
  },
  scifi: {
    presetKey: 'scifi',
    source: 'genre_preset',
    sourceRef: 'playbook-scifi',
    label: '科幻星际/硬核演化标尺',
    genreTags: ['科幻', '科幻末世'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.65,
      p75: 1.4,
      max: 2.1,
      variance_note: '以物理法则约束与文明危机积蓄张力，用奇观与逻辑破局实现高潮跃迁',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 5,
      p75: 9,
      max: 14,
      variance_note: '技术实验单元 4–6 章，文明接触或星际战役可延展至 10–14 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 5,
      p75: 8,
      max: 9,
      variance_note: '允许留白呈现世界观奇观与推演呼吸，忌高频廉价打脸打断沉浸感',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.8,
      p25: 2.6,
      p75: 4.5,
      max: 7.0,
      variance_note: '核心科技公理与观测异常需在前段埋点，保障后期神展开自洽',
    },
    coreRhythmFormula:
      '观测异常/生存硬约束 → 技术推演与试错前提 → 突破规则瓶颈引爆奇观 → 更高维度未知降临',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  romance: {
    presetKey: 'romance',
    source: 'genre_preset',
    sourceRef: 'playbook-romance',
    label: '言情情感/拉扯甜虐标尺',
    genreTags: ['言情', '言情BG'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.6,
      p75: 1.4,
      max: 2.1,
      variance_note: '甜宠线可低蓄高频发糖，酸涩拉扯线宜拉长微痛与心动反差',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '关系升温小节点 3–5 章，大型误会或身份抉择弧 7–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 5,
      p75: 8,
      max: 9,
      variance_note: '情绪钩子重眼神试探、失控边缘与未竟告白，忌强行机械制造狗血误会',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.6,
      p75: 3.0,
      max: 4.8,
      variance_note: '前史羁绊、信物意象与隐秘心意宜温和重复回响',
    },
    coreRhythmFormula:
      '心动试探与克制拉扯 → 外部阻力或心防碰撞 → 双向破防与情感确认 → 关系深水区新考验',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.2,
    goldenOpeningMaxNamedChars: 4,
  },
  'system-panel-life-sim': {
    presetKey: 'system-panel-life-sim',
    source: 'genre_preset',
    sourceRef: 'system-panel-life-sim',
    label: '系统流/面板加点/人生模拟器标尺',
    genreTags: ['系统流', '面板加点', '人生模拟器'],
    compressionToReboundRatioBand: {
      min: 0.25,
      p25: 0.35,
      p75: 0.85,
      max: 1.35,
      variance_note: '允许 1–2 章极速数值反馈小爽，也允许大推演/大境界前 4–5 章憋大招',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 3,
      p75: 5,
      max: 8,
      variance_note: '单次模拟/加点验证 2–4 章快闭环，关键节点模拟可延至 6–8 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '用下一档词条解锁、模拟死局预告与稀缺资源门槛维持强正反馈循环',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 0.8,
      p25: 1.3,
      p75: 2.5,
      max: 4.0,
      variance_note: '模拟器未来碎片与隐藏词条触发条件天然充当轻量伏笔',
    },
    coreRhythmFormula:
      '遭遇瓶颈/死局预警 → 启动面板或模拟试错攒词条 → 现实碾压兑现收获 → 解锁更高阶面板目标',
    maxConsecutiveSuppressionChapters: 2,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.15,
    goldenOpeningMaxNamedChars: 4,
  },
  'rule-horror-time-loop': {
    presetKey: 'rule-horror-time-loop',
    source: 'genre_preset',
    sourceRef: 'rule-horror-time-loop',
    label: '规则怪谈/死亡轮回标尺',
    genreTags: ['规则怪谈', '死亡轮回'],
    compressionToReboundRatioBand: {
      min: 0.55,
      p25: 0.8,
      p75: 1.65,
      max: 2.5,
      variance_note: '高压窒息与规则试错死亡蓄压极深，卡死漏洞反向猎杀诡异时爆发极强',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 8,
      max: 12,
      variance_note: '单次轮回或子场景 3–5 章，完整怪谈副本 7–12 章收网',
    },
    hookDensityPer10EpisodesBand: {
      min: 6,
      p25: 8,
      p75: 9,
      max: 10,
      variance_note: '每 1–2 章抛出相互矛盾的新纸条、倒计时迫近或污染异变',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 2.5,
      p25: 3.8,
      p75: 6.0,
      max: 9.0,
      variance_note: '真假规则字眼与污染细节必须前置明示，破局才令人拍案叫绝',
    },
    coreRhythmFormula:
      '纸条规则压迫与代价试错 → 发现规则矛盾与真底层逻辑 → 卡漏洞反杀诡异 → 携污染线索进入更深怪谈',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.28,
    goldenOpeningMaxNamedChars: 5,
  },
  'infinite-stream-god-squad': {
    presetKey: 'infinite-stream-god-squad',
    source: 'genre_preset',
    sourceRef: 'infinite-stream-god-squad',
    label: '无限流/副本小队/诸天斩神标尺',
    genreTags: ['无限流', '副本流', '诸天流'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.6,
      p75: 1.35,
      max: 2.0,
      variance_note: '副本内强压求生与团队绝境配合作蓄力，通关结算+主神空间兑换作高能回弹',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 10,
      max: 15,
      variance_note: '主神休整/兑换小单元 2–4 章与大型副本 8–15 章交错变奏',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '副本存活倒计时、隐藏任务触发与队友底牌保留轮番拉升期待',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.8,
      p25: 2.5,
      p75: 4.2,
      max: 6.5,
      variance_note: '副本世界底层真相与主神大背景双层伏笔交织',
    },
    coreRhythmFormula:
      '空降绝境副本定规则 → 探索前提与小队磨合受挫 → 破题斩杀 Boss 拿隐藏评价 → 空间强化兑换与下个世界预告',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  'clan-cultivation-kingdom-building': {
    presetKey: 'clan-cultivation-kingdom-building',
    source: 'genre_preset',
    sourceRef: 'clan-cultivation-kingdom-building',
    label: '家族修仙/种田基建/势力养成标尺',
    genreTags: ['种田', '家族修仙', '种田基建'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.6,
      p75: 1.4,
      max: 2.1,
      variance_note: '慢工出细活：允许多章平稳经营与代际积累，外敌来犯时厚积薄发护族反杀',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 10,
      max: 15,
      variance_note: '产业/灵田小升级 4–6 章，家族晋阶或灭族危机大战 9–15 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 3,
      p25: 4,
      p75: 6,
      max: 8,
      variance_note: '靠产业产出、族人成才、灵脉扩建的踏实获得感留客，忌强塞浮躁断章',
    },
    sellingPointMaxStarvationChapters: 6,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 5.0,
      variance_note: '周边势力虎视、灵脉秘密与后辈血脉天赋跨年代温和伏笔',
    },
    coreRhythmFormula:
      '资源紧缺/强邻环伺 → 默默种田基建与培养族人 → 外敌试探撞上铁板覆灭 → 家族品阶跃升开拓新灵脉',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.18,
    goldenOpeningMaxNamedChars: 5,
  },
  'behind-scenes-masquerade-fourth-crisis': {
    presetKey: 'behind-scenes-masquerade-fourth-crisis',
    source: 'genre_preset',
    sourceRef: 'behind-scenes-masquerade-fourth-crisis',
    label: '幕后黑手/马甲造神/第四天灾标尺',
    genreTags: ['幕后马甲', '幕后黑手', '第四天灾'],
    compressionToReboundRatioBand: {
      min: 0.3,
      p25: 0.45,
      p75: 1.1,
      max: 1.75,
      variance_note: '核心爽感来自双视角信息差与马甲掉马边缘张力，不必高频虐主',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单次马甲演出或玩家版本更新 3–6 章，多马甲同台大戏 8–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '靠土著/玩家对幕后黑手的震撼脑补、新马甲登场预告与掉马危机吊足胃口',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.8,
      p25: 2.6,
      p75: 4.5,
      max: 6.8,
      variance_note: '马甲间微妙关联与编造神话自我成真的暗线需持续编织',
    },
    coreRhythmFormula:
      '编织马甲设定/发布版本 → 切视角看各方震撼迪化与试探 → 险些掉马惊险圆场反收信仰 → 幕后版图与权柄扩容',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.15,
    goldenOpeningMaxNamedChars: 5,
  },
  'apocalypse-hoarding-cyber-evo': {
    presetKey: 'apocalypse-hoarding-cyber-evo',
    source: 'genre_preset',
    sourceRef: 'apocalypse-hoarding-cyber-evo',
    label: '末世囤货/天灾求生/赛博进化标尺',
    genreTags: ['末世囤货', '天灾求生', '赛博废土'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.25,
      max: 1.9,
      variance_note: '倒计时天灾逼近与恶劣环境压缩生存空间，安全屋稳坐钓鱼台+物资碾压带来极致解压',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单轮天灾/拾荒任务 3–6 章，基地攻防或赛博公司突袭 7–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '下一轮极端天灾倒计时、进化突变与恶邻觊觎交替驱动紧迫感',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.6,
      p75: 3.0,
      max: 4.8,
      variance_note: '天灾升级规律与幕后资本/灾变源头线索随阶段逐层释出',
    },
    coreRhythmFormula:
      '天灾倒计时与极寒/变异压迫 → 精准囤货/义体改装占先机 → 碾压劫掠者并安享稀缺生活 → 更高烈度灾变降临',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.2,
    goldenOpeningMaxNamedChars: 5,
  },
  'crematorium-broken-mirror': {
    presetKey: 'crematorium-broken-mirror',
    source: 'genre_preset',
    sourceRef: 'crematorium-broken-mirror',
    label: '追妻火葬场/破镜重圆标尺',
    genreTags: ['追妻火葬场', '破镜重圆'],
    compressionToReboundRatioBand: {
      min: 0.6,
      p25: 0.9,
      p75: 1.8,
      max: 2.6,
      variance_note: '前期心冷抽离必须蓄足情感债，后期真相大白与反虐追回的拉扯才够刻骨',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 8,
      max: 12,
      variance_note: '前期死心节点宜克制利落，后期火葬场拉锯可拉长情绪余韵',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '围绕真相一线之隔、彻底抽身瞬间与对方失控悔悟设置情绪断点',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.4,
      p25: 2.0,
      p75: 3.5,
      max: 5.5,
      variance_note: '过往默默付出与隐忍旧证前期克制埋下，供火葬场期逐件曝光扎心',
    },
    coreRhythmFormula:
      '冷待误解积攒失望 → 彻底决裂抽身离开 → 旧证揭穿对方追悔失控 → 漫长赎罪与地位反转博弈',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.28,
    goldenOpeningMaxNamedChars: 4,
  },
  'transmigration-mind-reading-melon': {
    presetKey: 'transmigration-mind-reading-melon',
    source: 'genre_preset',
    sourceRef: 'transmigration-mind-reading-melon',
    label: '穿书吃瓜/读心打脸/真假千金标尺',
    genreTags: ['穿书吃瓜', '读心吃瓜', '真假千金'],
    compressionToReboundRatioBand: {
      min: 0.25,
      p25: 0.35,
      p75: 0.9,
      max: 1.4,
      variance_note: '主打轻快高频反转与心声喜剧反差，切忌长时间沉重虐主破坏吃瓜爽感',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 3,
      p75: 5,
      max: 8,
      variance_note: '单个大瓜/打脸名场面 2–4 章落地，家族大瓜连环爆可延至 6–8 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 6,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '每章保留「下一个惊天大瓜预告」或「当事人刚听见心声的瞳孔地震」',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.6,
      p75: 2.8,
      max: 4.5,
      variance_note: '原书剧情走向与全员偷听心声的蝴蝶效应形成天然喜剧伏笔',
    },
    coreRhythmFormula:
      '原书炮灰困境/极品作妖 → 主角内心疯狂吐槽爆瓜 → 周围人偷听后火速反杀 → 剧情脱轨引出更大秘辛',
    maxConsecutiveSuppressionChapters: 2,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.15,
    goldenOpeningMaxNamedChars: 5,
  },
  'ancient-household-intrigue-marriage': {
    presetKey: 'ancient-household-intrigue-marriage',
    source: 'genre_preset',
    sourceRef: 'ancient-household-intrigue-marriage',
    label: '古言宅斗/宫斗权谋/先婚后爱标尺',
    genreTags: ['宅斗权谋', '古言宅斗', '先婚后爱'],
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.65,
      p75: 1.45,
      max: 2.15,
      variance_note: '礼法门第暗流涌动，借温柔克制步步反将一军，兼顾谋略与夫妻情感推拉',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 8,
      max: 13,
      variance_note: '后宅小局 3–5 章拆招，宗族大事或朝堂联姻风波 8–13 章收官',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 9,
      variance_note: '以账本破绽、礼法杀机与冷面夫君态度的微妙松动交替勾连',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.6,
      p25: 2.4,
      p75: 4.0,
      max: 6.2,
      variance_note: '婢仆眼线、陈年旧账与嫁妆人脉需在日常家宴里润物无声埋设',
    },
    coreRhythmFormula:
      '后宅礼法刁难/暗箭构陷 → 查证账目与借势反布局 → 当众借规矩反杀掌权 → 夫妻交心并卷入朝堂深局',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  'quick-transmigration-villain-redemption': {
    presetKey: 'quick-transmigration-villain-redemption',
    source: 'genre_preset',
    sourceRef: 'quick-transmigration-villain-redemption',
    label: '快穿攻略/救赎反派标尺',
    genreTags: ['快穿', '快穿攻略', '救赎反派'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.25,
      max: 1.85,
      variance_note: '单世界结构紧致，黑化值飙升与偏执反派沦陷形成鲜明情绪曲线',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 8,
      max: 12,
      variance_note: '每个小世界可拆为 2–3 个中观单元（破冰→升温→救赎收尾），忌拖沓注水',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '用好感/黑化波动、小世界死劫与跨世界灵魂同一性暗线保持高黏性',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 5.0,
      variance_note: '反派跨世界记忆碎片与系统真实目的作长线拼图伏笔',
    },
    coreRhythmFormula:
      '切入新世界高危开局 → 破冰逆转反派戒心 → 共同渡劫情感爆发结算 → 携跨界记忆碎片奔赴下个世界',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.2,
    goldenOpeningMaxNamedChars: 4,
  },
  'acg-fanfic-canon-redemption': {
    presetKey: 'acg-fanfic-canon-redemption',
    source: 'genre_preset',
    sourceRef: 'acg-fanfic-canon-redemption',
    label: '综漫同人/意难平救赎标尺',
    genreTags: ['综漫救赎', '同人', '轻小说'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.3,
      max: 1.95,
      variance_note: '借原作名场面宿命感天然蓄压，蝴蝶效应改写悲剧瞬间的共鸣爆发力最强',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 8,
      max: 13,
      variance_note: '日常贴贴/人物还原 3–4 章与原作大事件改写 7–13 章错落排布',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 5,
      p75: 8,
      max: 9,
      variance_note: '原作悲剧倒计时逼近与角色 OOC 守恒下的新抉择是最强阅读钩子',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.4,
      p25: 2.2,
      p75: 3.8,
      max: 5.8,
      variance_note: '原作名台词回调与蝴蝶效应代价伏笔形成双层对照',
    },
    coreRhythmFormula:
      '切入原作宿命前夜 → 不崩人设下提前落子干预 → 名场面节点改写意难平 → 承担蝴蝶效应新变数',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.2,
    goldenOpeningMaxNamedChars: 5,
  },
  'light-novel-shuraba-misunderstanding-comedy': {
    presetKey: 'light-novel-shuraba-misunderstanding-comedy',
    source: 'genre_preset',
    sourceRef: 'light-novel-shuraba-misunderstanding-comedy',
    label: '恋爱修罗场/迪化轻喜剧标尺',
    genreTags: ['恋爱修罗场', '迪化流', '轻松搞笑'],
    compressionToReboundRatioBand: {
      min: 0.2,
      p25: 0.35,
      p75: 0.9,
      max: 1.45,
      variance_note: '轻喜剧重社交尴尬与误会层层叠加的荒诞张力，少苦大仇深、多灵动反转',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 3,
      p75: 6,
      max: 9,
      variance_note: '单场日常修罗场 2–4 章抖响包袱，学园祭/合宿大修罗场 6–9 章收爆',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '以角色撞车、误会升级与「差一秒穿帮」的喜剧悬念代替沉重危机',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 5.0,
      variance_note: '前期随口胡诌的台词与各女主私下小秘密在修罗场同时引爆笑点',
    },
    coreRhythmFormula:
      '无心之举触发多方脑补 → 人物动线撞车误会滚雪球 → 修罗场临界极限圆场 → 产生更离谱的新误会钩子',
    maxConsecutiveSuppressionChapters: 2,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.14,
    goldenOpeningMaxNamedChars: 5,
  },
  // ── Wave 10.1A 新增 5 大主域标尺（奇幻 / 武侠 / 游戏 / 体育 / 军事）──
  fantasy: {
    presetKey: 'fantasy',
    source: 'genre_preset',
    sourceRef: 'domain-fantasy',
    label: '西幻奇幻/魔导冒险标尺',
    genreTags: ['奇幻', '西幻', '魔幻', '剑与魔法', '领主'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.6,
      p75: 1.35,
      max: 2.0,
      variance_note: '日常探索与法则铺垫可适度放缓，教会博弈或古神遗迹收束宜深压后强爆发',
    },
    unitChapterSpanBand: {
      min: 4,
      p25: 6,
      p75: 11,
      max: 16,
      variance_note: '单次委托 4–6 章收口，王国战役或序列晋升仪式可拉展至 10–16 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 5,
      p75: 8,
      max: 9,
      variance_note: '兼顾世界风土沉浸与神秘学异常征兆，每 2–3 章抛出一条暗流悬念',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.5,
      p25: 2.2,
      p75: 3.8,
      max: 5.5,
      variance_note: '高魔代价、神明投影与多线阵营伏笔宜中长线穿插回收',
    },
    coreRhythmFormula:
      '异域委托/异常征兆切入 → 法则与代价试探 → 多势力格局挤压 → 仪式/战役破局并改写版图',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.24,
    goldenOpeningMaxNamedChars: 5,
  },
  wuxia: {
    presetKey: 'wuxia',
    source: 'genre_preset',
    sourceRef: 'domain-wuxia',
    label: '武侠江湖/恩怨快意标尺',
    genreTags: ['武侠', '江湖', '传统武侠', '国术'],
    compressionToReboundRatioBand: {
      min: 0.35,
      p25: 0.55,
      p75: 1.25,
      max: 1.85,
      variance_note: '侠义受辱与江湖旧怨蓄势要透，出手决生死须一剑封喉、干脆利落',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 4,
      p75: 8,
      max: 12,
      variance_note: '客栈遇袭与江湖缉凶 3–5 章见分晓，门派会盟与大仇得报 7–12 章收官',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '以身份揭晓、秘籍真伪与恩怨逼近驱动追读，大战后留半章余韵酒肆喘息',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.4,
      max: 5.0,
      variance_note: '旧年灭门线索、刀伤旧疤与门派暗号草蛇灰线贯穿全卷',
    },
    coreRhythmFormula:
      '江湖风波入局 → 恩怨试探与招式拆解 → 绝境悟势亮剑 → 快意恩仇落定与更深江湖旧账',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 5,
  },
  game: {
    presetKey: 'game',
    source: 'genre_preset',
    sourceRef: 'domain-game',
    label: '游戏异界/网游电竞标尺',
    genreTags: ['游戏', '网游', '电竞', '虚拟网游', '游戏异界', 'LitRPG'],
    compressionToReboundRatioBand: {
      min: 0.25,
      p25: 0.45,
      p75: 1.05,
      max: 1.6,
      variance_note: '机制首杀与版本套利讲求高密度正反馈，团本攻坚/总决赛宜蓄压 2–4 章后翻盘',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单场副本/排位 2–4 章快结，大型公会战或季后赛 BO5 可拉至 7–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '以隐藏机制触发、稀有掉落鉴定与版本更新倒计时维持高频期待',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.6,
      p75: 3.0,
      max: 4.5,
      variance_note: '装备词条伏笔、BOSS 机制阶段与对手战术习惯需提前 Fair-Play 埋设',
    },
    coreRhythmFormula:
      '版本/赛事劣势开局 → 发现机制盲区或奇兵套路 → 高频操作翻盘首杀 → 掉落/排名跃迁引新对手',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.18,
    goldenOpeningMaxNamedChars: 5,
  },
  sports: {
    presetKey: 'sports',
    source: 'genre_preset',
    sourceRef: 'domain-sports',
    label: '体育竞技/赛场热血标尺',
    genreTags: ['体育', '竞技', '足球', '篮球', '赛车', '田径'],
    compressionToReboundRatioBand: {
      min: 0.4,
      p25: 0.65,
      p75: 1.4,
      max: 2.1,
      variance_note: '赛场落后、伤病低谷与体能极限压得越实，读秒绝杀与破纪录反超的情绪释放越燃',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 9,
      max: 14,
      variance_note: '常规赛/训练突破 3–5 章，关键淘汰赛或决赛单场可精细展开至 8–14 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '比分胶着、换人变阵与关键球出手悬念天然提供强追读钩子',
    },
    sellingPointMaxStarvationChapters: 4,
    foreshadowDensityPer10kBand: {
      min: 1.0,
      p25: 1.5,
      p75: 2.8,
      max: 4.2,
      variance_note: '训练打磨的技术动作、老对手习惯与伤病隐患在赛场决胜回合回收',
    },
    coreRhythmFormula:
      '赛前轻视与技术短板暴露 → 针对性苦练与战术博弈 → 赛场逆风咬分逼近临界 → 读秒绝杀与荣誉晋阶',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.25,
    goldenOpeningMaxNamedChars: 5,
  },
  military: {
    presetKey: 'military',
    source: 'genre_preset',
    sourceRef: 'domain-military',
    label: '军事战争/战术推演标尺',
    genreTags: ['军事', '战争', '特种兵', '军旅', '谍战'],
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.7,
      p75: 1.5,
      max: 2.2,
      variance_note: '战前侦察、火力劣势与后勤危机需步步紧逼，反击合围或斩首行动须精准凌厉',
    },
    unitChapterSpanBand: {
      min: 3,
      p25: 5,
      p75: 10,
      max: 15,
      variance_note: '单次渗透/伏击任务 3–6 章收束，战役级多兵种协同推进可扩展至 10–15 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '电台失联、敌军增援倒计时与防线缺口维持高压战场紧迫感',
    },
    sellingPointMaxStarvationChapters: 5,
    foreshadowDensityPer10kBand: {
      min: 1.4,
      p25: 2.0,
      p75: 3.6,
      max: 5.2,
      variance_note: '地形高地、弹药基数、密码电报与叛徒暗线须前后严丝合缝',
    },
    coreRhythmFormula:
      '险局受命与情报缺失 → 侦察校准与奇兵穿插 → 火力极限对抗反转战局 → 战损结算与战略态势重塑',
    maxConsecutiveSuppressionChapters: 4,
    maxConsecutiveClimaxChapters: 2,
    minCompressionDip: -0.26,
    goldenOpeningMaxNamedChars: 5,
  },
  // ── Wave 10.1A 新增 2 套 R18 专项标尺（adultOnly: true，全年龄模式严禁返回）──
  'r18-high-tension-taboo-romance': {
    presetKey: 'r18-high-tension-taboo-romance',
    source: 'genre_preset',
    sourceRef: 'r18-high-tension-taboo-romance',
    label: 'R18 高张力禁忌拉扯/支配臣服标尺',
    genreTags: ['禁忌背德', '强取豪夺', '剧情肉', '支配臣服', 'BDSM', '斯文败类', '调教主奴'],
    adultOnly: true,
    compressionToReboundRatioBand: {
      min: 0.45,
      p25: 0.7,
      p75: 1.45,
      max: 2.1,
      variance_note: '核心爽感来自明面克制礼防与私密失守的落差张力，先压紧心理防线再逐拍溃决释放',
    },
    unitChapterSpanBand: {
      min: 2,
      p25: 4,
      p75: 7,
      max: 11,
      variance_note: '单轮权力拉锯与亲密越界 2–5 章完整走完试探—失守—余波，卷级关系质变 6–11 章',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 6,
      p75: 9,
      max: 10,
      variance_note: '以把柄收紧、越界指令与关系失衡临界点作为每章核心张力钩子',
    },
    sellingPointMaxStarvationChapters: 3,
    foreshadowDensityPer10kBand: {
      min: 1.2,
      p25: 1.8,
      p75: 3.2,
      max: 4.8,
      variance_note: '心理软肋、契约条款与隐秘偏执线索在亲密对手戏中反复回调升级',
    },
    coreRhythmFormula:
      '权力错位与体面抗拒 → 私密试探防线松动 → 身体诚实与高张力失守 → 事后温存余韵与控制半径改写',
    maxConsecutiveSuppressionChapters: 3,
    maxConsecutiveClimaxChapters: 3,
    minCompressionDip: -0.22,
    goldenOpeningMaxNamedChars: 4,
  },
  'r18-special-setting-abo-succubus': {
    presetKey: 'r18-special-setting-abo-succubus',
    source: 'genre_preset',
    sourceRef: 'r18-special-setting-abo-succubus',
    label: 'R18 特殊设定/ABO与魅魔感官直驱标尺',
    genreTags: [
      'ABO信息素',
      'ABO',
      '魅魔异种',
      '魅魔',
      '修真双修',
      '催眠改写',
      'GB女攻',
      '纯肉PWP',
    ],
    adultOnly: true,
    compressionToReboundRatioBand: {
      min: 0.2,
      p25: 0.35,
      p75: 0.85,
      max: 1.35,
      variance_note:
        '特殊生理/奇幻设定天然提供高热引信，短压快热、重多拍细腻感官展开与场景风味轮换',
    },
    unitChapterSpanBand: {
      min: 1,
      p25: 2,
      p75: 5,
      max: 8,
      variance_note: '单场设定玩法 1–3 章饱满展开五拍，多阶段开发或体质跃迁弧 4–8 章收束',
    },
    hookDensityPer10EpisodesBand: {
      min: 5,
      p25: 7,
      p75: 9,
      max: 10,
      variance_note: '以信息素潮汐临界、契约印记异变与新场景玩法期待保持持续高热度',
    },
    sellingPointMaxStarvationChapters: 2,
    foreshadowDensityPer10kBand: {
      min: 0.8,
      p25: 1.4,
      p75: 2.6,
      max: 4.0,
      variance_note: '体质开发刻度、契约反噬条件与情感独占欲随亲密进展逐步显影',
    },
    coreRhythmFormula:
      '特殊设定本能触发 → 密闭氛围感官升温 → 五拍沉浸展开与设定收益兑现 → 余温腻歪与下阶段开发钩子',
    maxConsecutiveSuppressionChapters: 2,
    maxConsecutiveClimaxChapters: 4,
    minCompressionDip: -0.14,
    goldenOpeningMaxNamedChars: 4,
  },
};

export interface GenrePlotRulerResolveOptions {
  /** 是否允许返回 `adultOnly: true` 的 R18 标尺；全年龄模式须传 `false`。 */
  allowAdult?: boolean;
}

/**
 * 列出内置流派节奏标尺预设（按 `allowAdult` 执行双轨物理隔离）。
 */
export function listGenrePlotRulerPresets(
  options?: GenrePlotRulerResolveOptions,
): GenrePlotRulerPreset[] {
  const allowAdult = options?.allowAdult ?? true;
  return GENRE_PLOT_RULER_PRESET_KEYS.map((key) => GENRE_PLOT_RULER_PRESETS[key]).filter(
    (preset) => allowAdult || preset.adultOnly !== true,
  );
}

/**
 * 纯代码查找内置流派节奏标尺预设：支持按 `presetKey` / `sourceRef` 精确命中，
 * 或按 `genre_tags` 匹配（先匹配细分流派 trope，再匹配 11 大基础题材域 domain；
 * 绝不把奇幻/武侠/游戏/体育/军事静默回退到 `xianxia`）。
 * 当 `options?.allowAdult === false` 时，严格剥离 `adultOnly: true` 标尺。
 */
export function resolveGenrePlotRulerPreset(
  keyOrTags: string | readonly string[] | null | undefined,
  options?: GenrePlotRulerResolveOptions,
): GenrePlotRulerPreset | undefined {
  if (!keyOrTags) return undefined;
  const allowAdult = options?.allowAdult ?? true;
  const list = typeof keyOrTags === 'string' ? [keyOrTags] : keyOrTags;
  const normalized = list
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (normalized.length === 0) return undefined;

  const isEligible = (preset: GenrePlotRulerPreset | undefined): preset is GenrePlotRulerPreset =>
    Boolean(preset) && (allowAdult || preset!.adultOnly !== true);

  // 1. 精确 presetKey / sourceRef 命中
  for (const term of normalized) {
    const direct = (GENRE_PLOT_RULER_PRESETS as Record<string, GenrePlotRulerPreset | undefined>)[
      term
    ];
    if (isEligible(direct)) return direct;
    const byRef = Object.values(GENRE_PLOT_RULER_PRESETS).find(
      (p) => p.sourceRef.toLowerCase() === term && isEligible(p),
    );
    if (byRef) return byRef;
  }

  // 2. 按 genreTags 命中（优先细分流派预设，再回落 11 大基础题材域）
  const tropeKeys = GENRE_PLOT_RULER_PRESET_KEYS.filter((k) => !DOMAIN_PLOT_RULER_KEYS.has(k));
  const domainKeys = GENRE_PLOT_RULER_PRESET_KEYS.filter((k) => DOMAIN_PLOT_RULER_KEYS.has(k));
  const ordered = [...tropeKeys, ...domainKeys];
  for (const key of ordered) {
    const preset = GENRE_PLOT_RULER_PRESETS[key];
    if (!isEligible(preset)) continue;
    if (preset.genreTags.some((tag) => normalized.includes(tag.toLowerCase()))) {
      return preset;
    }
  }
  return undefined;
}

export const creativeBriefSchema = z.object({
  genre: z.string().optional(),
  theme: z.string().optional(),
  tone: z.string().optional(),
  audience: z.string().optional(),
  length: z.string().optional(),
  // Story 1.4：作者选的结构 pattern（6 预铸 + 4 网文五族模板 + blank）。optional 零 migration；
  // 缺省视同 blank（story-planner 无 pattern 注入，自由产）。
  structure_pattern: structurePatternSchema.optional(),
  // Wave 1A（立项盘升级）：主视角与叙事人称锚点（additive optional/nullish，零迁移）。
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
  // Wave 7 M10（《写作思维原理》阅读欲望公式）：商业核心卖点与主要情节模式（100% additive optional）。
  core_selling_point: z.string().optional(),
  reader_desire_substitute: z.string().optional(),
  primary_plot_modes: z.array(z.string()).optional(),
  // Wave 8 P0-02 + V3：全书结构节奏松紧度、分布区间节奏标尺档案与卖点 L1 候选线索词（100% additive optional）。
  structure_strictness: structureStrictnessSchema.optional(),
  plot_ruler_profile: plotRulerProfileSchema.optional(),
  selling_point_keywords: z.array(z.string()).optional(),
  // Wave 19B：L1 全书构思哲学与开局/光源锚点（100% additive optional）。
  creative_philosophy: creativePhilosophySchema.optional(),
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

export * from './creative-preferences';

// ── World Setting 世设 & 六大防写崩护栏（Wave 1A）──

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

/** Wave 7 M10（《写作思维原理》世界人类社会层）：权力生存规则、阶层金字塔、功能副业与核心资源货币。 */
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
  // Wave 1A：按题材动态适配的六大网文防写崩护栏（additive nullish，存量项目零迁移）。
  world_guardrails: worldGuardrailsSchema.nullish(),
  // Wave 7 M10：社会权力规则 7 原型、阶层梯队、生活功能副业与核心资源货币（additive nullish）。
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

// ── Outline Phase & Story Units（Wave 7 M10 中观小故事单元 3–10 章六步闭环）──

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

// ── Wave 8B：Atlas 情节五级空间联动契约（严格 Additive Optional，旧项目零迁移）──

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

export const storyUnitSchema = z.object({
  id: z.string().min(1),
  phase_ref: z.string().min(1).optional(),
  title: z.string().min(1),
  estimated_episodes: z.number().int().positive().optional(),
  plot_mode: z.string().optional(),
  line_role: z.string().optional(),
  six_steps: storyUnitSixStepsSchema.nullish(),
  functional_cast: z.array(storyUnitFunctionalCastMemberSchema).optional(),
  // Wave 8 V3：中观单元因果供能边、防卡文因果锁、防贤者时间续命钩与自由破格豁免（100% additive optional）
  supplies_prerequisite_for: z.array(z.string().min(1)).optional(),
  anti_block_lock: storyUnitAntiBlockLockSchema.optional(),
  anti_deflation_renewal: storyUnitAntiDeflationRenewalSchema.optional(),
  // Wave 8B：中观单元空间路线轨迹与远地前提线挂载（100% additive optional）
  spatial_trajectory: storyUnitSpatialTrajectorySchema.optional(),
  // Wave 19B：L3 盒剧本戏剧预算（100% additive optional）
  boxScriptBudget: boxScriptBudgetSchema.optional(),
  freeform_override: z.boolean().optional(),
  intentional_variance_reason: z.string().optional(),
});
export type StoryUnit = z.infer<typeof storyUnitSchema>;

export const outlinePhaseSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().optional(),
  antagonist: z.string().optional(),
  climax: z.string().optional(),
  hook: z.string().optional(),
  estimated_chapters: z.number().int().nonnegative().optional(),
  plot_mode: z.string().optional(),
  story_units: z.array(storyUnitSchema).optional(),
  map_location_refs: z.array(z.string().min(1)).optional(),
  protagonist_tier_identity: z.string().optional(),
  map_transition_trigger: z.string().optional(),
  // Wave 8 V3：换图战力上限、换图三前兆、工具势力、副业调剂与自由破格豁免（100% additive optional）
  map_power_ceiling: z.string().optional(),
  map_change_precursors: mapChangePrecursorsSchema.optional(),
  tool_faction_refs: z.array(z.string().min(1)).optional(),
  side_profession_relief: z.string().optional(),
  // Wave 8B：分卷空间主锚与结构化换图三前兆（100% additive optional）
  spatial_anchor: phaseSpatialAnchorSchema.optional(),
  // Wave 19B：L3 盒剧本戏剧预算（100% additive optional）
  boxScriptBudget: boxScriptBudgetSchema.optional(),
  freeform_override: z.boolean().optional(),
  intentional_variance_reason: z.string().optional(),
});
export type OutlinePhase = z.infer<typeof outlinePhaseSchema>;

// ── Major Turning Points 锚点（Story 1.2: 升级 string[] → typed 锚点）──
// 大纲层声明（序列级"这些是我的大交汇点"）；场景层实现见 SceneNode.role（1.1 已落）。
// 两层是因果树两粒度，sceneRef 链接按落地公理推迟到消费者（1.3 可达性用
// Line.convergence_target；Epic 3 锚点选址）。type 不含 normal——转折点恒为锚点。
export const majorTurningPointTypeSchema = z.enum([
  'core-anchor',
  'secondary-anchor',
  'fork-point',
]);

export const majorTurningPointSchema = z.object({
  type: majorTurningPointTypeSchema,
  label: z.string().min(1),
  description: z.string().optional(),
});

// ── Outline V2 总大纲 & 首尾四格镜像对照（Wave 1A）──

/** 总大纲左栏：开篇锚点四格（处境概要 · 起始困局 · 主角初始状态 · 黄金三章钩子）。 */
export const openingAnchorSchema = z.object({
  premise_snapshot: z.string().optional(),
  inciting_conflict: z.string().optional(),
  protagonist_start_state: z.string().optional(),
  opening_hook: z.string().optional(),
});
export type OpeningAnchor = z.infer<typeof openingAnchorSchema>;

/** 总大纲右栏：结局锚点四格（终局图景 · 破局方式 · 主角最终蜕变 · 收尾情感余味）。 */
export const endingAnchorSchema = z.object({
  finale_snapshot: z.string().optional(),
  resolution_method: z.string().optional(),
  protagonist_end_state: z.string().optional(),
  emotional_aftertaste: z.string().optional(),
});
export type EndingAnchor = z.infer<typeof endingAnchorSchema>;

export const outlineV2Schema = z.object({
  story_type: z.string().optional(),
  writing_style: z.string().optional(),
  main_goal: z.string().optional(),
  phases: z.array(outlinePhaseSchema).default([]),
  central_conflict: z.string().optional(),
  major_turning_points: z.array(majorTurningPointSchema).default([]),
  ending_direction: z.string().optional(),
  opening_anchor: openingAnchorSchema.nullish(),
  ending_anchor: endingAnchorSchema.nullish(),
  constraints: z.array(z.string()).default([]),
  characters: z.string().optional(),
  // Story 8.5（design D3 假字段重命名）：原 growth_curve / pacing_curve_text 是 OrisonSpace 遗留自由文本
  // 草稿位，与顶层结构化 creative field growth_curve / pacing_curve 同名不同物（interface-contracts 跨层
  // 命名规则1），UI OutlineEditor 编辑的是这个草稿位。改名消歧 + 保留草稿语义（notes 明示非结构化曲线
  // 数据）。旧键 loadProject 就地迁移在 Step 2（mirror foreshadow-migration）；迁移前旧键由 zod strip 容忍。
  arc_design_notes: z.string().optional(),
  pacing_design_notes: z.string().optional(),
  // Wave 7 M10：顶层可选小故事单元列表（兼容单卷/骨架模式下未拆多分卷时直接挂载中观故事单元）。
  story_units: z.array(storyUnitSchema).optional(),
});
export type OutlineV2 = z.infer<typeof outlineV2Schema>;

// ── Episode Outlines 集纲 ──

export const episodeOutlineStatusSchema = z.enum(['planned', 'drafted', 'revised', 'locked']);
export const episodeUnitPhaseSchema = z.enum(['setup', 'escalate', 'climax', 'harvest']);
export type EpisodeUnitPhase = z.infer<typeof episodeUnitPhaseSchema>;

export const episodeConflictChainSchema = z.object({
  inciting_cause: z.string().optional(),
  trigger_fuse: z.string().optional(),
  obstacle_escalation: z.string().optional(),
  solution_means: z.string().optional(),
  twist_type: z.string().optional(),
  payoff_settlement: z.string().optional(),
});
export type EpisodeConflictChain = z.infer<typeof episodeConflictChainSchema>;

/**
 * 高潮四重爽点结算卡（Wave 8 V3）：
 * 反套路留白原则——高潮只需按本场味型精选 1–2 项写透即可，其余刻意留空，严禁场场四选全满套路化。
 */
export const episodePayoffSettlementSchema = z.object({
  direct_gain: z.string().optional(),
  psychological_release: z.string().optional(),
  layered_reactions: z.string().optional(),
  next_hook: z.string().optional(),
});
export type EpisodePayoffSettlement = z.infer<typeof episodePayoffSettlementSchema>;

export const episodeClimaxStakesCardSchema = z.object({
  build_mode: z.string().optional(),
  protagonist_at_stake: z.string().optional(),
  target_reward: z.string().optional(),
  compression_episodes: z.array(z.string().min(1)).optional(),
  payoff_settlement: episodePayoffSettlementSchema.optional(),
});
export type EpisodeClimaxStakesCard = z.infer<typeof episodeClimaxStakesCardSchema>;

export const episodeOutlineSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().nonnegative(),
  title: z.string().min(1),
  purpose: z.string().optional(),
  summary: z.string().optional(),
  core_event: z.string().optional(),
  character_progressions: z
    .array(
      z.object({
        characterId: z.string().min(1),
        from: z.string(),
        to: z.string(),
      }),
    )
    .default([]),
  emotional_beats: z.array(z.string()).default([]),
  pacing_beats: z.array(z.string()).default([]),
  foreshadowing: z.array(z.string()).default([]),
  payoffs: z.array(z.string()).default([]),
  hook: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  // Story 8.5（design §3.1）：集纲→卷/phase 锚（ref outline_v2.phases[].id），mirror Line.phase_ref 先例。
  phase_ref: z.string().min(1).optional(),
  // Wave 7 M10：集纲→中观小故事单元锚、单元四相位（起/承/转/合）与四因冲突链。
  unit_ref: z.string().min(1).optional(),
  unit_phase: episodeUnitPhaseSchema.optional(),
  conflict_chain: episodeConflictChainSchema.nullish(),
  // Wave 8 P0-10a：集纲→期待锚引用列表（optional，保持默认缺省形状 100% 向后兼容）。
  expectation_anchor_refs: z.array(z.string()).optional(),
  // Wave 8 V3：高潮反推筹码与四重结算卡（精选 1–2 项）、卖点节拍标志与自由破格豁免（100% additive optional）。
  climax_stakes_card: episodeClimaxStakesCardSchema.optional(),
  selling_point_beat: z.boolean().optional(),
  // Wave 8B：集级空间转场模式与自由破格豁免（100% additive optional）。
  spatialTransition: spatialTransitionSchema.optional(),
  // Wave 19B / 21A：L3 集级戏剧预算、局部创作观透镜与显式场次引用（100% additive optional）。
  dramaticBudget: dramaticBudgetSchema.optional(),
  activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).optional(),
  lensShiftReason: z.string().max(300).optional(),
  sceneRefs: z.array(z.string().min(1)).optional(),
  freeform_override: z.boolean().optional(),
  intentional_variance_reason: z.string().optional(),
  status: episodeOutlineStatusSchema.default('planned'),
});

export const episodeOutlinesSchema = z.array(episodeOutlineSchema);
export type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;

// ── StoryUnit & Episode 单元坐标单源归一化（Wave 8 P0-04，100% 向后兼容）──

export type StoryUnitSource = 'phase' | 'root';

export interface ResolvedStoryUnit extends StoryUnit {
  /** 归一化后的规范六步闭环（统一映射 canonical / UI 历史键 / 规则注入历史键 / six_step_arc）。 */
  six_steps?: StoryUnitSixSteps;
  /** 来源归属：'phase'（来自 outline.phases[].story_units）或 'root'（来自顶层 outline.story_units）。 */
  source: StoryUnitSource;
  /** 若来自某分卷，记录该分卷在 outline.phases 中的下标；根级来源为 undefined。 */
  phaseIndex?: number;
}

export interface OutlineStoryUnitContainer {
  phases?: ReadonlyArray<{
    id?: string;
    story_units?: ReadonlyArray<StoryUnit | Record<string, unknown>> | null;
  }> | null;
  story_units?: ReadonlyArray<StoryUnit | Record<string, unknown>> | null;
}

const STORY_UNIT_SIX_STEP_ALIASES: ReadonlyArray<{
  canonical: keyof StoryUnitSixSteps;
  aliases: readonly string[];
}> = [
  { canonical: 'incident', aliases: ['incident', 'initial_attempt', 'opening_situation'] },
  { canonical: 'desire', aliases: ['desire', 'setup_desire', 'goal_anchor'] },
  {
    canonical: 'obstacle',
    aliases: ['obstacle', 'escalate_crisis', 'escalation_obstacles', 'obstacle_escalation'],
  },
  { canonical: 'solution', aliases: ['solution', 'gain_means', 'turning_twist', 'turning_point'] },
  { canonical: 'climax_twist', aliases: ['climax_twist', 'twist_climax', 'climax_payoff'] },
  { canonical: 'harvest_hook', aliases: ['harvest_hook', 'aftermath_hook', 'hook_to_next_unit'] },
];

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 归一化小故事单元六步微弧（单源只读兼容函数，Wave 8 P0-04）。
 *
 * 同时兼容：
 * - 规范键：`incident / desire / obstacle / solution / climax_twist / harvest_hook`
 * - UI 历史键：`setup_desire / initial_attempt / escalate_crisis / gain_means / twist_climax / harvest_hook`
 * - 规则注入/旧草稿历史键：`opening_situation / goal_anchor / escalation_obstacles(obstacle_escalation) / turning_twist(turning_point) / climax_payoff / aftermath_hook(hook_to_next_unit)`
 * - 直接传入六步对象，或传入含 `six_steps` / `six_step_arc` 的原始 StoryUnit 容器。
 *
 * 优先级：规范键始终优先于历史别名；全部为空或非对象时返回 undefined。
 */
export function normalizeStoryUnitSixSteps(raw: unknown): StoryUnitSixSteps | undefined {
  if (!isPlainRecord(raw)) return undefined;

  const sources: Record<string, unknown>[] = [];
  if (isPlainRecord(raw.six_steps)) sources.push(raw.six_steps);
  sources.push(raw);
  if (isPlainRecord(raw.six_step_arc)) sources.push(raw.six_step_arc);

  const normalized: StoryUnitSixSteps = {};
  let hasAny = false;

  for (const { canonical, aliases } of STORY_UNIT_SIX_STEP_ALIASES) {
    let matched: string | undefined;
    // 先在所有来源中查规范键，再按别名顺序兜底，保证规范键优先于历史别名。
    for (const alias of aliases) {
      for (const src of sources) {
        const val = readTrimmedString(src[alias]);
        if (val !== undefined) {
          matched = val;
          break;
        }
      }
      if (matched !== undefined) break;
    }
    if (matched !== undefined) {
      normalized[canonical] = matched;
      hasAny = true;
    }
  }

  return hasAny ? normalized : undefined;
}

/**
 * 单源汇总大纲中的全部中观小故事单元（Wave 8 P0-04）。
 *
 * 兼容同时读取：
 * 1. `outline.phases[].story_units`（权威分卷级，按 phases 顺序展平并自动补齐 `phase_ref = phase.id`，`source: 'phase'`）；
 * 2. `outline.story_units`（根级兼容槽，`source: 'root'`）。
 *
 * 按 `unit.id` 去重（分卷级优先于根级，同源先现者优先），并统一经 `normalizeStoryUnitSixSteps` 归一化 `six_steps`。
 */
export function collectAllStoryUnits(
  outline: OutlineV2 | OutlineStoryUnitContainer | null | undefined,
): ResolvedStoryUnit[] {
  if (!outline || typeof outline !== 'object') return [];

  const resolved: ResolvedStoryUnit[] = [];
  const seenIds = new Set<string>();

  const appendUnit = (
    rawUnit: unknown,
    source: StoryUnitSource,
    fallbackPhaseId?: string,
    phaseIndex?: number,
  ): void => {
    if (!isPlainRecord(rawUnit)) return;
    const id = readTrimmedString(rawUnit.id);
    if (!id || seenIds.has(id)) return;
    seenIds.add(id);

    const title = readTrimmedString(rawUnit.title) ?? id;
    const rawPhaseRef = readTrimmedString(rawUnit.phase_ref);
    const phaseRef = rawPhaseRef ?? fallbackPhaseId;
    const sixSteps = normalizeStoryUnitSixSteps(rawUnit);

    const { six_steps: _ignoredSixSteps, ...rest } = rawUnit;
    const unit: ResolvedStoryUnit = {
      ...(rest as Omit<StoryUnit, 'id' | 'title' | 'phase_ref' | 'six_steps'>),
      id,
      title,
      ...(phaseRef !== undefined ? { phase_ref: phaseRef } : {}),
      ...(sixSteps !== undefined ? { six_steps: sixSteps } : {}),
      source,
      ...(phaseIndex !== undefined ? { phaseIndex } : {}),
    };
    resolved.push(unit);
  };

  if (Array.isArray(outline.phases)) {
    for (let i = 0; i < outline.phases.length; i++) {
      const phase = outline.phases[i];
      if (!phase || typeof phase !== 'object') continue;
      const phaseId = readTrimmedString(phase.id);
      if (!Array.isArray(phase.story_units)) continue;
      for (const rawUnit of phase.story_units) {
        appendUnit(rawUnit, 'phase', phaseId, i);
      }
    }
  }

  if (Array.isArray(outline.story_units)) {
    for (const rawUnit of outline.story_units) {
      appendUnit(rawUnit, 'root');
    }
  }

  return resolved;
}

const LEGACY_UNIT_PHASE_MAP: Readonly<Record<string, EpisodeUnitPhase>> = {
  setup: 'setup',
  escalate: 'escalate',
  climax: 'climax',
  harvest: 'harvest',
  // 历史规则注入误写别名映射（Wave 8 P0-04）
  escalation: 'escalate',
  twist: 'climax',
  aftermath: 'harvest',
};

/**
 * 归一化集纲单元四相位（`setup | escalate | climax | harvest`）。
 * 兼容历史误写：`escalation -> escalate`、`twist -> climax`、`aftermath -> harvest`。
 */
export function normalizeUnitPhase(raw: unknown): EpisodeUnitPhase | undefined {
  const key = readTrimmedString(raw)?.toLowerCase();
  if (!key) return undefined;
  return LEGACY_UNIT_PHASE_MAP[key];
}

/**
 * 兼容解析集纲关联的小故事单元 ID：规范键 `unit_ref` 优先，兜底读取历史误写 `story_unit_id`。
 */
export function resolveEpisodeUnitRef(
  ep: { unit_ref?: unknown; story_unit_id?: unknown } | null | undefined,
): string | undefined {
  if (!ep || typeof ep !== 'object') return undefined;
  return readTrimmedString(ep.unit_ref) ?? readTrimmedString(ep.story_unit_id);
}

// ── Episode bounded action + projector（Story 8.5 R2，mirror assetCardActionSchema / applyAssetCardActions）──
//
// episode_outlines 原零生产工具（8.5 research §3：全仓无写入路径，数据只能来自 legacy intake / 手编 yaml）。
// 8.5 建单一写通道两驱动（episode-planner agent 主产 + leader 对话直改，mirror scene_graph_update）：LLM 经
// episode_outlines_update 工具发 bounded action，shell handler 调本纯函数投影出 full array → field_patch
// envelope / autoApply 双档。projector 纯代码机械 by-id（ADR-3 ✓——集纲切分与 phase 挂钩是语义归 LLM，
// identity/内容投影归纯代码）；trust-boundary 校验在 handler（parse → project → projected 全量 safeParse
// episodeOutlinesSchema，mirror assetCardsHandlers）。
//
// index 冲突不机械改写（design §3.2）：index 是 LLM 排序决策（外键 index 无连续性契约，mirror
// interface-contracts「外键 index 不保证连续」），projector 只管 identity/内容——不 renumber、不去重 index。
// ── Zod 3→4 partial 语义保持（2026-10-20 依赖现代化 zod 4）──
// zod 4 的 `.partial()` 不再抑制字段内层 `.default()`：缺键会被内层 default 物化
// （zod 3 下缺键保持缺键）。patch/partial-写入语义要求「未提供 = 不改/不填」——
// update patch 浅合并若被 default 填充会把既有字段清成 []/0/'agent'。故先剥除字段
// default 再 optional：接受输入面不变（有值照验、缺键不物化），输出回到 zod 3 形状。
// 使用面：episodeUpdatePatchSchema / updateBeatPatchSchema / sceneGraphActionSchema
// add·update 分支 / atomic-edit sceneNodeWritePartial。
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

const episodeUpdatePatchSchema = z
  .object(patchShapeOf(episodeOutlineSchema.shape))
  .omit({ id: true })
  .extend({
    phase_ref: z.string().min(1).nullish(),
    unit_ref: z.string().min(1).nullish(),
    unit_phase: episodeUnitPhaseSchema.nullish(),
    conflict_chain: episodeConflictChainSchema.nullish(),
    expectation_anchor_refs: z.array(z.string()).nullish(),
    climax_stakes_card: episodeClimaxStakesCardSchema.nullish(),
    selling_point_beat: z.boolean().nullish(),
    spatialTransition: spatialTransitionSchema.nullish(),
    dramaticBudget: dramaticBudgetSchema.nullish(),
    activePhilosophyLens: z.array(creativePhilosophyArchetypeSchema).max(3).nullish(),
    lensShiftReason: z.string().max(300).nullish(),
    sceneRefs: z.array(z.string().min(1)).nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });

export const episodeActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_episode'), episode: episodeOutlineSchema }),
  z.object({
    op: z.literal('update_episode'),
    episodeId: z.string().min(1),
    patch: episodeUpdatePatchSchema,
  }),
  z.object({ op: z.literal('remove_episode'), episodeId: z.string().min(1) }),
]);
export type EpisodeAction = z.infer<typeof episodeActionSchema>;

/**
 * 把 bounded actions 投影到当前 episode_outlines → 新 full array。纯函数（无副作用，mirror applyAssetCardActions）。
 *
 * - add_episode：id 不存在 → 追加（episode 已过 episodeOutlineSchema，defaults 已填；phase_ref 维持
 *   optional 不收 null——add 是整集写入，无锚 = 缺省，null 清除语义只存在于 update patch）；id 已存在 →
 *   **跳过不覆盖**（防御 backstop，mirror add_card——handler 对重复 id 先友好报错，projector 永不静默替换）。
 * - update_episode：episodeId 存在 → 浅合并 patch（patch 经 omit 剥除 identity 键 id——identity 不可改，改身份
 *   走 remove_episode + add_episode，mirror promise update_beat E8；patch 可含 index——LLM 显式排序决策
 *   projector 忠实应用，但 projector 自身永不主动改写任何 index；patch.phase_ref null = 显式清除卷锚
 *   （CR-Blind-F1，折叠为删键不落盘），undefined = 不改）；不存在 → 幂等跳过。
 * - remove_episode：episodeId 存在 → 删；不存在 → 幂等跳过。删后不 reindex（index 冲突不机械改写）。
 *
 * 不做 schema re-parse（handler 侧 trust-boundary safeParse 全量再校验，mirror assetCardsHandlers）。
 */
export function applyEpisodeActions(
  current: EpisodeOutline[],
  actions: EpisodeAction[],
): EpisodeOutline[] {
  let episodes = [...current];
  for (const action of actions) {
    switch (action.op) {
      case 'add_episode': {
        const idx = episodes.findIndex((e) => e.id === action.episode.id);
        // 重复 id 跳过（不覆盖）——handler 在投影前已对重复 add_episode 友好报错，此处是不可达防御。
        if (idx === -1) episodes.push(action.episode);
        break;
      }
      case 'update_episode': {
        const idx = episodes.findIndex((e) => e.id === action.episodeId);
        if (idx !== -1) {
          const {
            phase_ref: patchPhaseRef,
            unit_ref: patchUnitRef,
            unit_phase: patchUnitPhase,
            conflict_chain: patchConflictChain,
            expectation_anchor_refs: patchExpectationAnchorRefs,
            climax_stakes_card: patchClimaxStakesCard,
            selling_point_beat: patchSellingPointBeat,
            spatialTransition: patchSpatialTransition,
            dramaticBudget: patchDramaticBudget,
            activePhilosophyLens: patchActivePhilosophyLens,
            lensShiftReason: patchLensShiftReason,
            sceneRefs: patchSceneRefs,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...restPatch
          } = action.patch;
          const merged: EpisodeOutline = { ...episodes[idx], ...restPatch, id: episodes[idx].id };
          if (patchPhaseRef === null) delete merged.phase_ref;
          else if (patchPhaseRef !== undefined) merged.phase_ref = patchPhaseRef;
          if (patchUnitRef === null) delete merged.unit_ref;
          else if (patchUnitRef !== undefined) merged.unit_ref = patchUnitRef;
          if (patchUnitPhase === null) delete merged.unit_phase;
          else if (patchUnitPhase !== undefined) merged.unit_phase = patchUnitPhase;
          if (patchConflictChain === null) delete merged.conflict_chain;
          else if (patchConflictChain !== undefined) merged.conflict_chain = patchConflictChain;
          if (patchExpectationAnchorRefs === null) delete merged.expectation_anchor_refs;
          else if (patchExpectationAnchorRefs !== undefined)
            merged.expectation_anchor_refs = patchExpectationAnchorRefs;
          if (patchClimaxStakesCard === null) delete merged.climax_stakes_card;
          else if (patchClimaxStakesCard !== undefined) {
            const existingCard = episodes[idx].climax_stakes_card;
            const nextCard: EpisodeClimaxStakesCard = {};
            const stringKeys = ['build_mode', 'protagonist_at_stake', 'target_reward'] as const;
            const settlementKeys = [
              'direct_gain',
              'psychological_release',
              'layered_reactions',
              'next_hook',
            ] as const;

            if (existingCard) {
              for (const k of stringKeys) {
                const v = existingCard[k];
                if (typeof v === 'string' && v.trim().length > 0) nextCard[k] = v;
              }
              if (
                existingCard.compression_episodes &&
                existingCard.compression_episodes.length > 0
              ) {
                nextCard.compression_episodes = existingCard.compression_episodes;
              }
              if (existingCard.payoff_settlement) {
                const cleanExistingSettlement: EpisodePayoffSettlement = {};
                for (const k of settlementKeys) {
                  const v = existingCard.payoff_settlement[k];
                  if (typeof v === 'string' && v.trim().length > 0) cleanExistingSettlement[k] = v;
                }
                if (Object.keys(cleanExistingSettlement).length > 0) {
                  nextCard.payoff_settlement = cleanExistingSettlement;
                }
              }
            }

            for (const k of stringKeys) {
              if (!(k in patchClimaxStakesCard)) continue;
              const v = patchClimaxStakesCard[k];
              if (v === undefined || v.trim().length === 0) delete nextCard[k];
              else nextCard[k] = v;
            }

            if ('compression_episodes' in patchClimaxStakesCard) {
              const v = patchClimaxStakesCard.compression_episodes;
              if (v === undefined || v.length === 0) delete nextCard.compression_episodes;
              else nextCard.compression_episodes = v;
            }

            if ('payoff_settlement' in patchClimaxStakesCard) {
              const patchSettlement = patchClimaxStakesCard.payoff_settlement;
              if (patchSettlement === undefined) {
                delete nextCard.payoff_settlement;
              } else {
                const mergedSettlement: EpisodePayoffSettlement = {
                  ...(nextCard.payoff_settlement ?? {}),
                };
                for (const k of settlementKeys) {
                  if (!(k in patchSettlement)) continue;
                  const v = patchSettlement[k];
                  if (v === undefined || v.trim().length === 0) delete mergedSettlement[k];
                  else mergedSettlement[k] = v;
                }
                if (Object.keys(mergedSettlement).length > 0) {
                  nextCard.payoff_settlement = mergedSettlement;
                } else {
                  delete nextCard.payoff_settlement;
                }
              }
            }

            if (Object.keys(nextCard).length > 0) {
              merged.climax_stakes_card = nextCard;
            } else {
              delete merged.climax_stakes_card;
            }
          }
          if (patchSellingPointBeat === null) delete merged.selling_point_beat;
          else if (patchSellingPointBeat !== undefined)
            merged.selling_point_beat = patchSellingPointBeat;
          if (patchSpatialTransition === null) delete merged.spatialTransition;
          else if (patchSpatialTransition !== undefined)
            merged.spatialTransition = patchSpatialTransition;
          if (patchDramaticBudget === null) delete merged.dramaticBudget;
          else if (patchDramaticBudget !== undefined) merged.dramaticBudget = patchDramaticBudget;
          if (patchActivePhilosophyLens === null) delete merged.activePhilosophyLens;
          else if (patchActivePhilosophyLens !== undefined)
            merged.activePhilosophyLens = patchActivePhilosophyLens;
          if (patchLensShiftReason === null) delete merged.lensShiftReason;
          else if (patchLensShiftReason !== undefined)
            merged.lensShiftReason = patchLensShiftReason;
          if (patchSceneRefs === null) delete merged.sceneRefs;
          else if (patchSceneRefs !== undefined) merged.sceneRefs = patchSceneRefs;
          if (patchFreeformOverride === null) delete merged.freeform_override;
          else if (patchFreeformOverride !== undefined)
            merged.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete merged.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            merged.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          episodes[idx] = merged;
        }
        // episodeId 不存在 → 幂等跳过（mirror promise update_beat / assetCard update_card）。
        break;
      }
      case 'remove_episode': {
        episodes = episodes.filter((e) => e.id !== action.episodeId);
        break;
      }
    }
  }
  return episodes;
}
export const applyEpisodeOutlineActions = applyEpisodeActions;

// ── OutlineV2 bounded action + projector（Wave 7 M10 + Wave 8 V3：支持分卷与小故事单元 story_units 有界增删改）──

const outlinePhaseUpdatePatchSchema = z
  .object(patchShapeOf(outlinePhaseSchema.shape))
  .omit({ id: true })
  .extend({
    map_power_ceiling: z.string().nullish(),
    map_change_precursors: mapChangePrecursorsSchema.nullish(),
    tool_faction_refs: z.array(z.string().min(1)).nullish(),
    side_profession_relief: z.string().nullish(),
    spatial_anchor: phaseSpatialAnchorSchema.nullish(),
    boxScriptBudget: boxScriptBudgetSchema.nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });
const storyUnitUpdatePatchSchema = z
  .object(patchShapeOf(storyUnitSchema.shape))
  .omit({ id: true })
  .extend({
    phase_ref: z.string().min(1).nullish(),
    six_steps: storyUnitSixStepsSchema.nullish(),
    supplies_prerequisite_for: z.array(z.string().min(1)).nullish(),
    anti_block_lock: storyUnitAntiBlockLockSchema.nullish(),
    anti_deflation_renewal: storyUnitAntiDeflationRenewalSchema.nullish(),
    spatial_trajectory: storyUnitSpatialTrajectorySchema.nullish(),
    boxScriptBudget: boxScriptBudgetSchema.nullish(),
    freeform_override: z.boolean().nullish(),
    intentional_variance_reason: z.string().nullish(),
  });
const outlineMetaPatchSchema = z
  .object(patchShapeOf(outlineV2Schema.shape))
  .omit({ phases: true, story_units: true });

export const outlineV2ActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set_meta'), patch: outlineMetaPatchSchema }),
  z.object({ op: z.literal('add_phase'), phase: outlinePhaseSchema }),
  z.object({
    op: z.literal('update_phase'),
    phaseId: z.string().min(1),
    patch: outlinePhaseUpdatePatchSchema,
  }),
  z.object({ op: z.literal('remove_phase'), phaseId: z.string().min(1) }),
  z.object({
    op: z.literal('add_story_unit'),
    phaseId: z.string().min(1).optional(),
    unit: storyUnitSchema,
  }),
  z.object({
    op: z.literal('upsert_story_unit'),
    phaseId: z.string().min(1).optional(),
    unit: storyUnitSchema,
  }),
  z.object({
    op: z.literal('update_story_unit'),
    unitId: z.string().min(1),
    phaseId: z.string().min(1).optional(),
    patch: storyUnitUpdatePatchSchema,
  }),
  z.object({
    op: z.literal('remove_story_unit'),
    unitId: z.string().min(1),
    phaseId: z.string().min(1).optional(),
  }),
]);
export type OutlineV2Action = z.infer<typeof outlineV2ActionSchema>;

export function applyOutlineV2Actions(
  current: OutlineV2 | null | undefined,
  actions: readonly OutlineV2Action[],
): OutlineV2 {
  let state: OutlineV2 = outlineV2Schema.parse(current ?? {});
  let phases = state.phases.map((p) => ({
    ...p,
    ...(p.story_units ? { story_units: [...p.story_units] } : {}),
  }));
  let rootUnits = state.story_units ? [...state.story_units] : undefined;

  for (const rawAction of actions) {
    const action = outlineV2ActionSchema.parse(rawAction);
    switch (action.op) {
      case 'set_meta': {
        state = { ...state, ...action.patch, phases };
        break;
      }
      case 'add_phase': {
        if (!phases.some((p) => p.id === action.phase.id)) {
          phases.push(action.phase);
        }
        break;
      }
      case 'update_phase': {
        const idx = phases.findIndex((p) => p.id === action.phaseId);
        if (idx >= 0) {
          const existingPhase = phases[idx];
          const {
            map_power_ceiling: patchMapPowerCeiling,
            map_change_precursors: patchMapChangePrecursors,
            tool_faction_refs: patchToolFactionRefs,
            side_profession_relief: patchSideProfessionRelief,
            spatial_anchor: patchSpatialAnchor,
            boxScriptBudget: patchBoxScriptBudget,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...restPhasePatch
          } = action.patch;
          const nextPhase: OutlinePhase = {
            ...existingPhase,
            ...restPhasePatch,
            id: existingPhase.id,
          };
          if (patchMapPowerCeiling === null) delete nextPhase.map_power_ceiling;
          else if (patchMapPowerCeiling !== undefined)
            nextPhase.map_power_ceiling = patchMapPowerCeiling;
          if (patchMapChangePrecursors === null) delete nextPhase.map_change_precursors;
          else if (patchMapChangePrecursors !== undefined) {
            nextPhase.map_change_precursors = existingPhase.map_change_precursors
              ? { ...existingPhase.map_change_precursors, ...patchMapChangePrecursors }
              : patchMapChangePrecursors;
          }
          if (patchToolFactionRefs === null) delete nextPhase.tool_faction_refs;
          else if (patchToolFactionRefs !== undefined)
            nextPhase.tool_faction_refs = patchToolFactionRefs;
          if (patchSideProfessionRelief === null) delete nextPhase.side_profession_relief;
          else if (patchSideProfessionRelief !== undefined)
            nextPhase.side_profession_relief = patchSideProfessionRelief;
          if (patchSpatialAnchor === null) delete nextPhase.spatial_anchor;
          else if (patchSpatialAnchor !== undefined) {
            nextPhase.spatial_anchor = existingPhase.spatial_anchor
              ? { ...existingPhase.spatial_anchor, ...patchSpatialAnchor }
              : patchSpatialAnchor;
          }
          if (patchBoxScriptBudget === null) delete nextPhase.boxScriptBudget;
          else if (patchBoxScriptBudget !== undefined) {
            nextPhase.boxScriptBudget = existingPhase.boxScriptBudget
              ? { ...existingPhase.boxScriptBudget, ...patchBoxScriptBudget }
              : patchBoxScriptBudget;
          }
          if (patchFreeformOverride === null) delete nextPhase.freeform_override;
          else if (patchFreeformOverride !== undefined)
            nextPhase.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete nextPhase.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            nextPhase.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          phases[idx] = nextPhase;
        }
        break;
      }
      case 'remove_phase': {
        phases = phases.filter((p) => p.id !== action.phaseId);
        break;
      }
      case 'upsert_story_unit':
      case 'add_story_unit': {
        const targetPhaseId = action.phaseId ?? action.unit.phase_ref;
        const normalizedUnit: StoryUnit = targetPhaseId
          ? { ...action.unit, phase_ref: action.unit.phase_ref ?? targetPhaseId }
          : action.unit;
        const pIdx = targetPhaseId ? phases.findIndex((p) => p.id === targetPhaseId) : -1;
        if (pIdx >= 0) {
          const existingUnits = [...(phases[pIdx].story_units ?? [])];
          const uIdx = existingUnits.findIndex((u) => u.id === normalizedUnit.id);
          if (uIdx >= 0) existingUnits[uIdx] = normalizedUnit;
          else existingUnits.push(normalizedUnit);
          phases[pIdx] = { ...phases[pIdx], story_units: existingUnits };
        } else {
          const list = [...(rootUnits ?? [])];
          const uIdx = list.findIndex((u) => u.id === normalizedUnit.id);
          if (uIdx >= 0) list[uIdx] = normalizedUnit;
          else list.push(normalizedUnit);
          rootUnits = list;
        }
        break;
      }
      case 'update_story_unit': {
        const applyUnitPatch = (unit: StoryUnit): StoryUnit => {
          const {
            phase_ref: patchPhaseRef,
            six_steps: patchSixSteps,
            supplies_prerequisite_for: patchSuppliesPrerequisiteFor,
            anti_block_lock: patchAntiBlockLock,
            anti_deflation_renewal: patchAntiDeflationRenewal,
            spatial_trajectory: patchSpatialTrajectory,
            boxScriptBudget: patchUnitBoxScriptBudget,
            freeform_override: patchFreeformOverride,
            intentional_variance_reason: patchIntentionalVarianceReason,
            ...rest
          } = action.patch;
          const next: StoryUnit = { ...unit, ...rest, id: unit.id };
          if (patchPhaseRef === null) delete next.phase_ref;
          else if (patchPhaseRef !== undefined) next.phase_ref = patchPhaseRef;
          if (patchSixSteps === null) delete next.six_steps;
          else if (patchSixSteps !== undefined) {
            next.six_steps = unit.six_steps
              ? { ...unit.six_steps, ...patchSixSteps }
              : patchSixSteps;
          }
          if (patchSuppliesPrerequisiteFor === null) delete next.supplies_prerequisite_for;
          else if (patchSuppliesPrerequisiteFor !== undefined) {
            next.supplies_prerequisite_for = patchSuppliesPrerequisiteFor;
          }
          if (patchAntiBlockLock === null) delete next.anti_block_lock;
          else if (patchAntiBlockLock !== undefined) {
            next.anti_block_lock = unit.anti_block_lock
              ? { ...unit.anti_block_lock, ...patchAntiBlockLock }
              : patchAntiBlockLock;
          }
          if (patchAntiDeflationRenewal === null) delete next.anti_deflation_renewal;
          else if (patchAntiDeflationRenewal !== undefined) {
            next.anti_deflation_renewal = unit.anti_deflation_renewal
              ? { ...unit.anti_deflation_renewal, ...patchAntiDeflationRenewal }
              : patchAntiDeflationRenewal;
          }
          if (patchUnitBoxScriptBudget === null) delete next.boxScriptBudget;
          else if (patchUnitBoxScriptBudget !== undefined) {
            next.boxScriptBudget = unit.boxScriptBudget
              ? { ...unit.boxScriptBudget, ...patchUnitBoxScriptBudget }
              : patchUnitBoxScriptBudget;
          }
          if (patchSpatialTrajectory === null) delete next.spatial_trajectory;
          else if (patchSpatialTrajectory !== undefined) {
            next.spatial_trajectory = unit.spatial_trajectory
              ? { ...unit.spatial_trajectory, ...patchSpatialTrajectory }
              : patchSpatialTrajectory;
          }
          if (patchFreeformOverride === null) delete next.freeform_override;
          else if (patchFreeformOverride !== undefined)
            next.freeform_override = patchFreeformOverride;
          if (patchIntentionalVarianceReason === null) delete next.intentional_variance_reason;
          else if (patchIntentionalVarianceReason !== undefined) {
            next.intentional_variance_reason = patchIntentionalVarianceReason;
          }
          return next;
        };
        let updatedInPhase = false;
        phases = phases.map((phase) => {
          if (action.phaseId && phase.id !== action.phaseId) return phase;
          if (!phase.story_units) return phase;
          const uIdx = phase.story_units.findIndex((u) => u.id === action.unitId);
          if (uIdx < 0) return phase;
          updatedInPhase = true;
          const nextUnits = [...phase.story_units];
          nextUnits[uIdx] = applyUnitPatch(nextUnits[uIdx]);
          return { ...phase, story_units: nextUnits };
        });
        if (!updatedInPhase && rootUnits) {
          const uIdx = rootUnits.findIndex((u) => u.id === action.unitId);
          if (uIdx >= 0) {
            rootUnits = [...rootUnits];
            rootUnits[uIdx] = applyUnitPatch(rootUnits[uIdx]);
          }
        }
        break;
      }
      case 'remove_story_unit': {
        phases = phases.map((phase) => {
          if (action.phaseId && phase.id !== action.phaseId) return phase;
          if (!phase.story_units) return phase;
          const filtered = phase.story_units.filter((u) => u.id !== action.unitId);
          if (filtered.length === phase.story_units.length) return phase;
          return { ...phase, story_units: filtered };
        });
        if (rootUnits) {
          rootUnits = rootUnits.filter((u) => u.id !== action.unitId);
        }
        break;
      }
    }
  }

  return {
    ...state,
    phases,
    ...(rootUnits !== undefined ? { story_units: rootUnits } : {}),
  };
}

// ── Promise Ledger（Story 6.5：泛化 foreshadow_registry，从 perspective gap 涌现的读者债生命周期）──
//
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md，继承 6.1）：
// - 归 LLM：Promise 涌现登记（读 gap + 正文判读者债）+ 叙事工具命名（伏笔/戏剧反讽/悬念/误导）+
//   跨轴 fact join（哪两轴 path 是同一 fact）+ Promise 落地裁判（登记的 plant 是否正文真写）。
// - 归纯代码：派生态计算（derivedStage/beat.state 从 beats/Scene.status 算）+ PromiseBeat 幂等归并 +
//   bounded-action projector（applyPromiseActions）+ 数据迁移 transform（foreshadow-migration.ts）。
//
// Promise 天然跨双轨（NeuroBook PromiseBeat 的 planned/factual 双态，system.md:202）：目标轨 = Promise
// debt 本身 + planned beats（作者/Director 规划）；实际轨 = factual beats（Scene written 后 prose 实际发生）。
// 故 promise_registry 是 creative field（project.yaml，mirror foreshadow_registry + InfoReleaseMap sibling），
// 非 closure_* 派生表（design §5 方案 C）。
//
// 存储态仅 open/fulfilled/abandoned（作者意图）；中间态（planted/echoed/paid_off）从 beats 派生（消费时算，
// 结构不漂移，mirror NeuroBook system.md:204-209）。foreshadow 退化成 setup_payoff 子类（迁移见
// foreshadow-migration.ts：loadProject 就地迁移 transform，零删数据）。
//
// expected_downstream_consumers:
// - Story 6.5：promise-emergence-node 登记（实际轨驱动）+ brief #7 compilePromiseTasks（本章节拍）+
//   Reader-Audit promise-landing 维（落地检查）。
// - Story 6.3：Director 读 InfoReleaseMap 产 ManipulationDirective（sibling 目标轨协调）。
// - Story 4.4：query_promise builtin 消费 Promise 兑现状态（cross-arc 完整性）。
// - Story 8.1：promise_registry snapshot（ChapterStateSummary 物化未决 Promise 清单）。

/** Promise 存储态（作者意图，mirror NeuroBook system.md:73 三态）。中间态不进存储（派生）。 */
export const promiseStatusSchema = z.enum(['open', 'fulfilled', 'abandoned']);
export type PromiseStatus = z.infer<typeof promiseStatusSchema>;

/**
 * Promise 派生阶段（从有效 beats 派生，**不存**——消费时 derivePromiseStage 算）。
 * mirror NeuroBook system.md:206：有 payoff=paid_off / 有 advance|setback=echoed / 有 plant=planted / 否则 unplanted。
 */
export const promiseDerivedStageSchema = z.enum(['unplanted', 'planted', 'echoed', 'paid_off']);
export type PromiseDerivedStage = z.infer<typeof promiseDerivedStageSchema>;

/**
 * Promise 分类词表（先验非门禁，开放 z.string，mirror narrative-enums / POWER_SYSTEM_TYPE_VOCAB 哲学）。
 * 注入 promise-emergence-agent prompt / UI 补全 chips（非下拉单选）。用户/LLM 可写词表外值（零 migration）。
 * foreshadow 迁移时 category='setup_payoff'（foreshadow 是 setup_payoff 子类，epics.md:599）。
 */
export const PROMISE_CATEGORY_VOCAB = [
  {
    value: 'setup_payoff',
    gloss: '契诃夫之枪。具体元素、因果回收、单点触发，公平性最严（必有 plant）',
  },
  { value: 'prophecy', gloss: '预言/悬念。明确断言，字面或反讽式兑现' },
  { value: 'motif', gloss: '象征/母题。意象重复、累积式兑现，不要求单点触发' },
  { value: 'mirror', gloss: '镜像/平行。两条以上线索互相映照' },
  {
    value: 'countdown_crisis',
    gloss: '危机倒计时/次数硬限。生死时限、资源逐次耗尽或大劫逼近，制造持续紧迫感',
  },
  {
    value: 'power_showcase',
    gloss: '实力首秀/人前显圣。刚获新外挂、突破或隐藏马甲待在冲突现场引爆化学反应',
  },
  {
    value: 'ranking_milestone',
    gloss: '榜单阶梯/晋阶大比。宗门大比、试炼塔层、异火品阶或联赛排名等量化攀升标尺',
  },
  {
    value: 'revenge_debt',
    gloss: '立誓清算/恩怨必偿。明确立下的血仇反杀、退婚三年之约、赎回旧物或报恩承诺',
  },
] as const;

/** PromiseBeat kind（mirror NeuroBook system.md:201：plant 建立 / advance 推进 / setback 反挫 / payoff 兑现）。 */
export const promiseBeatKindSchema = z.enum(['plant', 'advance', 'setback', 'payoff']);
export type PromiseBeatKind = z.infer<typeof promiseBeatKindSchema>;

/**
 * PromiseBeat 派生 state（从 Scene.status 派生，**不存**——消费时 deriveBeatState 算）。
 * mirror NeuroBook system.md:202：Scene draft/active=planned / written/revised=factual / archived=archived。
 */
export const promiseBeatStateSchema = z.enum(['planned', 'factual', 'archived']);
export type PromiseBeatState = z.infer<typeof promiseBeatStateSchema>;

/**
 * Promise 主体（mirror 既有 foreshadowEntrySchema 字段集 + NeuroBook Promise 字段，design §2）。
 * 挂 creative field（project.yaml promise_registry），跨双轨（debt 本身 + planned beats 目标轨 / factual beats 实际轨）。
 */
const promiseEntryObjectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(200),
  /** 向读者许了什么（NeuroBook 三层分工之一：账本列表/规划上下文展示）。 */
  summary: z.string().min(1),
  /** 兑现时预期的戏剧效果（只给兑现场的 writer，NeuroBook 三层之二）。 */
  payoffExpectation: z.string().optional(),
  /** 存储态（作者意图）。fulfilled/abandoned 是终态；派生阶段（planted/echoed/paid_off）不存。 */
  status: promiseStatusSchema.default('open'),
  resolvedChapter: z.string().min(1).optional(),
  statusOrigin: z.enum(['initial', 'author', 'legacy-unknown']).default('legacy-unknown'),
  paused: z.boolean().default(false),
  importance: z.number().min(0).max(1).default(0.5),
  /** 分类（词表先验 PROMISE_CATEGORY_VOCAB，非封闭 enum——避假信心门，mirror narrative-enums 哲学）。 */
  category: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).default([]),
  /**
   * 跨轴 fact 归并锚（DW-6 design §4）：LLM 涌现登记跨轴 join 后赋的稳定锚（非全局 fact id 注册表）。
   * 同 factKey 的 Promise 视为同一读者债的跨轴表现。optional——单轴 Promise 无需。
   */
  factKey: z.string().min(1).optional(),
  /** 提示性参考节奏（非硬约束，mirror NeuroBook system.md:184 字段有无驱动形态）。 */
  cadenceChapters: z.number().int().positive().optional(),
  /** 逾期概念 episode（有此字段才有，mirror NeuroBook deadlineChapterId）。 */
  deadlineEpisodeId: z.string().min(1).optional(),
  source_type: z
    .enum(['emergent', 'manual', 'agent', 'imported', 'migrated_foreshadow'])
    .default('emergent'),
  related_asset_ids: z.array(z.string().min(1)).default([]),
  related_promise_ids: z.array(z.string().min(1)).default([]),
  notes: z.string().optional(),
  /** Preference for qualified automatic work disposition. Never rewrites the stored author status. */
  autoFulfill: z.boolean().default(true),
  sourceRefs: z.array(z.string().min(1)).default([]),
  created_at: z.string().datetime().optional(),
  updated_at: z.string().datetime().optional(),
});
export const promiseEntrySchema = promiseEntryObjectSchema.superRefine((entry, ctx) => {
  if (entry.paused && entry.status !== 'open')
    ctx.addIssue({ code: 'custom', path: ['paused'], message: 'Only open Promises may be paused' });
  if (entry.statusOrigin === 'initial' && (entry.status !== 'open' || entry.paused)) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusOrigin'],
      message: 'Initial control must be open and not paused',
    });
  }
});
/** Legacy in-memory producers may omit additive controls. Persisted parse always supplies them. */
export type PromiseEntry = Omit<z.infer<typeof promiseEntrySchema>, 'statusOrigin' | 'paused'> &
  Partial<Pick<z.infer<typeof promiseEntrySchema>, 'statusOrigin' | 'paused'>>;

/**
 * PromiseBeat（mirror NeuroBook system.md:197-209）：挂 Scene 不挂 Chapter（埋/呼/收发生在具体一场戏里）。
 * 幂等：同 Scene 对同 Promise 只一 beat（system.md:199），重复 set 覆盖 kind/note（applyPromiseActions 处理）。
 */
export const promiseBeatSchema = z.object({
  id: z.string().min(1),
  promiseId: z.string().min(1),
  /** → SceneNode.id（挂场景，mirror InfoRelease sceneRef + 既有 *_ref 约定）。 */
  sceneRef: z.string().min(1),
  episodeId: z.string().min(1).optional(),
  kind: promiseBeatKindSchema,
  /** 单次推进的具体指示（只给该场 writer，NeuroBook 三层之三）。 */
  note: z.string().optional(),
  /** 触发此 beat 的 PerspectiveGap 摘要（{factPath, divergences[]}，审计用）。 */
  emergedFromGap: z.record(z.string(), z.unknown()).optional(),
  /** 正文原文锚定（审计/Reader-Audit grounding 复用）。 */
  grounding: z.string().optional(),
  groundingRef: groundedBeatReferenceSchema.optional(),
  created_at: z.string().datetime().optional(),
});
export type PromiseBeat = z.infer<typeof promiseBeatSchema>;

/** Explicit author arrangement. Binding health is a same-capture projection, never persisted authority. */
export const promiseArrangementSchema = z.strictObject({
  id: z.string().min(1),
  promiseId: z.string().min(1),
  episodeId: z.string().min(1),
  sceneRef: z.string().min(1).optional(),
  kind: promiseBeatKindSchema,
  note: z.string().optional(),
  legacyBeatId: z.string().min(1).optional(),
  created_at: z.string().datetime().optional(),
});
export type PromiseArrangement = z.infer<typeof promiseArrangementSchema>;
export const promiseSemanticClaimSchema = z.strictObject({
  conclusion: z.enum(['no-fulfillment', 'partial', 'fulfills', 'conflicted', 'undetermined']),
  basisRefs: z.array(sourceRefSchema),
});
/** Persisted CLAIM only. Native reopening of source, membership and semantic acceptance is mandatory. */
export const promiseOccurrenceSchema = z
  .strictObject({
    id: z.string().min(1),
    promiseId: z.string().min(1),
    arrangementId: z.string().min(1).optional(),
    kind: promiseBeatKindSchema,
    episodeId: z.string().min(1),
    sceneRef: z.string().min(1).optional(),
    note: z.string().optional(),
    groundingRef: z.union([groundedBeatReferenceSchema, publishedSourceSpanSchema]),
    semanticClaim: promiseSemanticClaimSchema,
    publicationSetId: z.string().min(1),
    created_at: z.string().datetime().optional(),
  })
  .refine((row) => row.episodeId === row.groundingRef.episodeId, {
    message: 'Occurrence presentation must match its locator',
    path: ['episodeId'],
  });
export type PromiseOccurrence = z.infer<typeof promiseOccurrenceSchema>;

/** One registry; beats are retained legacy-unclassified records, not current plans or actuals. */
export const promiseRegistrySchema = z
  .object({
    promises: z.array(promiseEntrySchema).default([]),
    beats: z.array(promiseBeatSchema).default([]),
    arrangements: z.array(promiseArrangementSchema).default([]),
    occurrences: z.array(promiseOccurrenceSchema).default([]),
    /** Inert original retired payload; never an input to progress or planning. */
    legacyForeshadowRegistry: z.unknown().optional(),
    version: z.number().int().nonnegative().default(0),
    updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
  })
  .superRefine((registry, ctx) => {
    const owners = new Set(registry.promises.map((row) => row.id));
    for (const key of ['arrangements', 'occurrences'] as const) {
      const seen = new Set<string>();
      registry[key].forEach((row, index) => {
        if (seen.has(row.id))
          ctx.addIssue({
            code: 'custom',
            path: [key, index, 'id'],
            message: 'Duplicate domain identity',
          });
        seen.add(row.id);
        if (!owners.has(row.promiseId))
          ctx.addIssue({
            code: 'custom',
            path: [key, index, 'promiseId'],
            message: 'Missing Promise owner',
          });
      });
    }
    registry.occurrences.forEach((row, index) => {
      if (row.arrangementId === undefined) return;
      const plan = registry.arrangements.find((plan) => plan.id === row.arrangementId);
      // A deleted arrangement remains an unresolved historical link on the occurrence.
      if (plan && plan.promiseId !== row.promiseId)
        ctx.addIssue({
          code: 'custom',
          path: ['occurrences', index, 'arrangementId'],
          message: 'Conflicting arrangement owner',
        });
    });
  });
/** Additive fields are optional for old typed producers only; schema output is fully normalized. */
export type PromiseRegistry = Omit<
  z.infer<typeof promiseRegistrySchema>,
  'promises' | 'arrangements' | 'occurrences'
> & {
  promises: PromiseEntry[];
  arrangements?: PromiseArrangement[];
  occurrences?: PromiseOccurrence[];
};

// ── Promise 派生纯函数（消费时算，结构不漂移，mirror NeuroBook）──
//
// 范式判据：派生态计算 = 纯代码（结构查询 over beats/Scene.status），非语义。不判「这段 plant 好不好」（归 LLM）。

/**
 * 从 Promise 的有效 beats 派生阶段（unplanted/planted/echoed/paid_off）。纯函数，非语义。
 * mirror NeuroBook system.md:206：有 payoff=paid_off / 有 advance|setback=echoed / 有 plant=planted / 否则 unplanted。
 *
 * @param promise  目标 Promise（取 id 过滤 beats）。
 * @param beats    全量 beats（函数按 promise.id 过滤；archived 场过滤归调用方——先用 deriveBeatState 判）。
 */
/** @deprecated Unqualified legacy display only. Package B must replace all progress consumers with projectPromises. */
export function derivePromiseStage(
  promise: PromiseEntry,
  beats: readonly PromiseBeat[],
): PromiseDerivedStage {
  const own = beats.filter((b) => b.promiseId === promise.id);
  if (own.some((b) => b.kind === 'payoff')) return 'paid_off';
  if (own.some((b) => b.kind === 'advance' || b.kind === 'setback')) return 'echoed';
  if (own.some((b) => b.kind === 'plant')) return 'planted';
  return 'unplanted';
}

/**
 * 从 Scene.status 派生 beat state（planned/factual/archived）。纯函数，非语义。
 * mirror NeuroBook system.md:202：draft/active=planned / written/revised=factual / archived=archived。
 *
 * @param sceneStatus  beat 所在 Scene 的 status（NeuroBook scene status 字符串；undefined/未知 → planned）。
 */
export function deriveBeatState(sceneStatus: string | undefined): PromiseBeatState {
  if (sceneStatus === 'archived') return 'archived';
  if (sceneStatus === 'written' || sceneStatus === 'revised') return 'factual';
  return 'planned';
}

/** Compatibility author-status reader. Raw legacy beats never qualify actual fulfillment.
 * Package B must replace actual-progress consumers with the shared qualified-input projection. */
export function resolvePromiseFulfillment(
  promise: PromiseEntry,
  beats: readonly PromiseBeat[],
): PromiseStatus {
  // Compatibility author-status reader only. Raw legacy beats cannot establish actual fulfillment.
  void beats;
  return promise.status;
}

// ── Promise bounded action + projector（mirror infoReleaseActionSchema / applyInfoReleaseActions）──
//
// LLM 经 promise_ledger_update 工具发 bounded action，handler 调本纯函数投影出 full map → field_patch envelope
// （action:'set'）→ UI patch-review → fieldSyncBridge 落盘。projector 纯代码机械（ADR-3 ✓）；trust-boundary
// 校验在 handler（schema parse + projected safeParse）。
//
// add_promise 用 promiseEntryWriteSchema（id 必填，defaulted 字段 optional 不填 default）——mirror infoRelease
// add_entry（entry.id 必填）：Promise id 是语义决策（LLM 判定哪条 gap 构成新 Promise 并命名），非机械生成。
// projector 对新 Promise（idx<0）走 promiseEntrySchema.parse 填 defaults；对现已有 Promise（idx>=0）做 partial
// merge（raw action.promise 不填 defaults，B1/E2/A6）。beat id 可缺——projector 按 (promiseId, sceneRef) 自然键
// 生成（确定性，无需 crypto）。

/**
 * Promise 写入 shape（add_promise.promise 输入）。required id/title/summary + 既有 defaulted 字段全 optional
 * （不填 default——与 promiseEntrySchema 输出区分，后者 defaults 已填为 required）。
 *
 * B1/E2/A6：add_promise 对现已有 ID 用 partial merge——只合并 action.promise **显式提供**的字段，不填 defaults
 * 覆盖真实字段（避免 status:'fulfilled'/'abandoned' 回退 default 'open'、tags 被 [] 覆盖、importance 被 0.5
 * 覆盖、autoFulfill 被 true 覆盖等）。故 add_promise.promise 走此 schema（defaulted 字段 optional 不填 default），
 * projector idx>=0 分支据此做 partial merge；新 Promise（idx<0）仍走 promiseEntrySchema.parse 填 defaults。
 */
const promiseEntryWriteSchema = promiseEntryObjectSchema
  .omit({
    status: true,
    resolvedChapter: true,
    statusOrigin: true,
    paused: true,
    importance: true,
    tags: true,
    cadenceChapters: true,
    source_type: true,
    related_asset_ids: true,
    related_promise_ids: true,
    autoFulfill: true,
    sourceRefs: true,
  })
  .extend({
    status: z.literal('open').optional(),
    importance: z.number().min(0).max(1).optional(),
    cadenceChapters: z.number().int().positive().nullable().optional(),
    tags: z.array(z.string().min(1)).optional(),
    source_type: z
      .enum(['emergent', 'manual', 'agent', 'imported', 'migrated_foreshadow'])
      .optional(),
    related_asset_ids: z.array(z.string().min(1)).optional(),
    related_promise_ids: z.array(z.string().min(1)).optional(),
    autoFulfill: z.boolean().optional(),
    sourceRefs: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** PromiseBeat 写入 shape（add_beat 用：id 可缺，projector 按 (promiseId, sceneRef) 自然键生成；promiseId 必填）。 */
const promiseBeatWriteSchema = promiseBeatSchema.partial({ id: true });

/**
 * PromiseBeat firstBeat 写入 shape（add_promise.firstBeat 用）。
 * E7：firstBeat 在 add_promise 内，promiseId 冗余（projector 用外层 promise.id 覆盖），故 promiseId optional——
 * LLM 省略 promiseId 时不应因 firstBeat 拒整个 add_promise（含新 promise），否则静默丢整条 action。
 * normalizeBeat 接收时外层无条件注入 promise.id（见 applyPromiseActions add_promise 分支）。
 */
const promiseFirstBeatWriteSchema = promiseBeatSchema.partial({ id: true, promiseId: true });

/**
 * update_beat patch shape。E8：剥除 identity 字段（id/promiseId/sceneRef 不可变——beat 身份由自然键定义）。
 * 改 identity 应走 remove_beat + add_beat（自然键变更）。LLM 若在 patch 传 identity 字段，schema 经 omit strip
 * 忽略（projector 浅合并不会覆盖 identity），beat 的 promiseId/sceneRef/id 保持不变。
 */
const updateBeatPatchSchema = z
  .object(patchShapeOf(promiseBeatSchema.shape))
  .omit({ id: true, promiseId: true, sceneRef: true });

export const promiseActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('add_promise'),
    promise: promiseEntryWriteSchema,
    firstBeat: promiseFirstBeatWriteSchema.optional(),
  }),
  z.object({
    type: z.literal('add_beat'),
    beat: promiseBeatWriteSchema,
  }),
  z.object({
    type: z.literal('update_beat'),
    beatId: z.string().min(1),
    patch: updateBeatPatchSchema,
  }),
  z.object({
    type: z.literal('remove_promise'),
    promiseId: z.string().min(1),
  }),
  z.object({
    type: z.literal('remove_beat'),
    beatId: z.string().min(1),
  }),
]);
export type PromiseAction = z.infer<typeof promiseActionSchema>;
/**
 * PromiseAction 输入类型（defaulted 字段可缺——applyPromiseActions 接受此类型，内部 parse 归一应用 defaults）。
 * 调用方（handler / 测试）可传带缺省 defaulted 字段的 action；projector 是归一化 + 投影的单点。
 */
export type PromiseActionInput = z.input<typeof promiseActionSchema>;

/**
 * 把 bounded actions 投影到当前 PromiseRegistry → 新 full map。纯函数（无副作用，mirror applyInfoReleaseActions）。
 *
 * 接受 `PromiseActionInput`（defaulted 字段可缺）——projector 内部 parse 归一（应用 defaults + beat id 自然键生成），
 * 是归一化 + 投影的单点。调用方可传 raw action（handler 信任边界 parse 后，或直接 LLM output 形态）。
 *
 * - add_promise：id 不存在 → 追加（parse 填 defaults）；id 已存在 → **partial merge**（只合并显式提供字段，
 *   不填 defaults 覆盖真实字段，B1/E2/A6）。firstBeat 可选（同 add_beat 幂等语义；firstBeat.promiseId 冗余，
 *   外层用 promise.id 覆盖，E7）。
 * - add_beat：幂等——同 (promiseId, sceneRef) 一 beat（system.md:199），重复 set 覆盖 kind/note，保留既有 id。
 * - update_beat：beatId 存在 → 浅合并 patch（保留 id；patch 经 omit 剥除 identity 字段 id/promiseId/sceneRef，
 *   E8——identity 不可改，改 identity 走 remove_beat + add_beat）；不存在 → 幂等跳过。
 * - remove_promise：删 Promise + 其所有 beats（级联，beat 无 Promise 则悬空）。
 * - remove_beat：beatId 存在 → 删；不存在 → 幂等跳过。
 *
 * 旧 beat 写入不改变作者状态；实际进展与自动兑现由 projectPromises 使用合格输入投影。
 *
 * version/updatedBy 由 fieldSyncBridge.onFieldEdited 落盘时 bump（非 projector 职责），projector 只管 promises/beats。
 */
export function applyPromiseActions(
  current: PromiseRegistry,
  actions: PromiseActionInput[],
): PromiseRegistry {
  let promises = [...current.promises];
  let beats = [...current.beats];

  for (const rawAction of actions) {
    const action = promiseActionSchema.parse(rawAction);
    switch (action.type) {
      case 'add_promise': {
        const promiseId = action.promise.id;
        const idx = promises.findIndex((p) => p.id === promiseId);
        if (idx < 0) {
          // 新 Promise：promiseEntrySchema.parse 填 defaults（tags/importance/status/source_type 等）。
          const nextNew: Record<string, unknown> = {
            ...action.promise,
            status: 'open',
            statusOrigin: 'initial',
            paused: false,
          };
          if (nextNew.cadenceChapters === null) delete nextNew.cadenceChapters;
          promises.push(promiseEntrySchema.parse(nextNew));
        } else {
          // 现已有 Promise：partial merge——只合并 action.promise 显式提供的字段，不填 defaults 覆盖真实字段
          // （B1/E2/A6：避免 status:'fulfilled' 回退 'open'、tags 被 [] / importance 被 0.5 / autoFulfill 被
          // true 覆盖）。action.promise 经 promiseEntryWriteSchema（defaulted 字段 optional 不填 default），
          // 故仅含 LLM 显式提供的键；merged 以 promises[idx]（完整 PromiseEntry）为基底 + action.promise 覆盖，
          // 再过 promiseEntrySchema.parse 归一为 PromiseEntry（无缺字段 → parse 不填 defaults → 保留真实值）。
          if (
            action.promise.status !== undefined &&
            action.promise.status !== promises[idx].status
          ) {
            throw new Error('promise-control/author-operation-required');
          }
          const merged: Record<string, unknown> = { ...promises[idx], ...action.promise };
          if (action.promise.cadenceChapters === null) delete merged.cadenceChapters;
          promises[idx] = promiseEntrySchema.parse(merged);
        }
        if (action.firstBeat) {
          // firstBeat.promiseId 冗余——外层无条件用 promise.id 覆盖（E7：promiseId optional in firstBeat schema）。
          const beat = normalizeBeat({ ...action.firstBeat, promiseId: promiseId });
          beats = upsertBeat(beats, beat);
        }
        break;
      }
      case 'add_beat': {
        const beat = normalizeBeat(action.beat);
        beats = upsertBeat(beats, beat);
        break;
      }
      case 'update_beat': {
        const idx = beats.findIndex((b) => b.id === action.beatId);
        if (idx >= 0) {
          // patch 已过 updateBeatPatchSchema（identity 字段 id/promiseId/sceneRef 被 omit strip，E8），保留旧 id。
          beats[idx] = { ...beats[idx], ...action.patch, id: beats[idx].id };
        }
        // beatId 不存在 → 幂等跳过（mirror applyInfoReleaseActions remove_entry idempotency）。
        break;
      }
      case 'remove_promise': {
        if (
          current.arrangements?.some((row) => row.promiseId === action.promiseId) ||
          current.occurrences?.some((row) => row.promiseId === action.promiseId)
        ) {
          throw new Error('promise-remove/separated-records-require-explicit-lifecycle');
        }
        promises = promises.filter((p) => p.id !== action.promiseId);
        beats = beats.filter((b) => b.promiseId !== action.promiseId);
        break;
      }
      case 'remove_beat': {
        beats = beats.filter((b) => b.id !== action.beatId);
        break;
      }
    }
  }

  // Legacy row writes never synchronize author control from beat kinds.
  return { ...current, promises, beats };
}

/**
 * beat 写入归一：id 缺失时按自然键 `${promiseId}::${sceneRef}` 生成（确定性 + 稳定跨 kind 变更）。
 * promiseId/sceneRef 是 promiseBeatSchema 必填字段（.partial({id:true}) 仅松 id），故自然键恒可算。
 */
function normalizeBeat(input: z.input<typeof promiseBeatWriteSchema>): PromiseBeat {
  const id = input.id ?? `${input.promiseId}::${input.sceneRef}`;
  return promiseBeatSchema.parse({ ...input, id });
}

/**
 * beat upsert（幂等）：按 id OR (promiseId, sceneRef) 自然键找既有 beat；找到 → 覆盖 kind/note 等保留既有 id；
 * 未找到 → 追加。mirror NeuroBook system.md:199（同 Scene+Promise 一 beat）。
 */
function upsertBeat(beats: PromiseBeat[], beat: PromiseBeat): PromiseBeat[] {
  const idx = beats.findIndex(
    (b) => b.id === beat.id || (b.promiseId === beat.promiseId && b.sceneRef === beat.sceneRef),
  );
  if (idx >= 0) {
    return beats.map((b, i) => (i === idx ? { ...beat, id: b.id } : b));
  }
  return [...beats, beat];
}

// ── InfoReleaseMap（Story 6.1：信息释放计划，目标轨 creative field）──
//
// 作者意图侧前置计划（conclusions §3.1「前置计划：打算怎么写」）：per-scene reveal/withhold/dramaticIrony
// 计划，作 codify 状态挂场景（mirror promise_registry beat sceneRef 挂载先例——sibling 目标轨 creative field）。
// 落 project.yaml（source of truth，ADR-1），非 closure_* 派生表（6.6 双轨：目标轨原样不投影，world-state.ts:5-10）。
//
// LLM 写入并对它负责（AC「LLM 写入并对它负责」）：经 info_release_map_update bounded action 工具 → field_patch
// → fieldSyncBridge。Epic 3 工作台（done）即 authoring 面（direction-first → leader 调工具写），故 6.1 完成
// 时即可被人经工作台填，不依赖 Director（Director 自动 authoring 归 6.3，deferred-work DW-3/4）。
//
// 与 promise_registry beat 共享 sceneRef 挂载约定（sibling 目标轨 creative field）。
//
// 下游消费：6.3 Director 读 InfoReleaseMap → 产 ManipulationDirective → brief #3 信息控制（readerKnows/
// protagonistKnows/mustHide/hintOnly，chapter-brief.ts:142-145）。ManipulationDirective shape 见下方。

/**
 * 信息操控六大标准模式（Wave 7 M10 对齐《写作思维原理》:334-356 三方知情真值表）：
 * - protagonist_advantage：爽感预期（读者知·主角知·他人不知 — 主角握底牌/专业对口，旁人无知挑衅待打脸）
 * - reveal_first：信息前置（读者知·主角不知·他人知 — 提前切他方视角透露陷阱或机缘，替主角捏汗）
 * - sustain_unknown：悬疑未知（读者不知·主角不知·他人知 — 随主角视角逐步遭遇反常谜团，求知解谜）
 * - method_foreseen：方法预期（读者不知·主角知·他人不知 — 主角藏底牌借他视角悬念预期，严禁提前剧透破局法！）
 * - omniscient_coincidence：全知巧合（读者知·主角不知·他人不知 — 上帝/幕后视角摊开多方盲盒即将碰撞）
 * - subjective_mislead：主观误导（读者不知·主角知·他人知 — 借伪装视角带偏读者判断后揭面反转）
 */
export const manipulationModeSchema = z.enum([
  'protagonist_advantage', // 爽感预期（读者知·主角知·他人不知 — 扮猪吃虎/底牌碾压预热）
  'reveal_first', // 信息前置（读者知·主角不知·他人知 — 提前透露陷阱或机缘）
  'sustain_unknown', // 悬疑未知（读者不知·主角不知·他人知 — 维持未知悬念）
  'method_foreseen', // 方法预期（读者不知·主角知·他人不知 — 主角藏底牌借他视角悬念预期）
  'omniscient_coincidence', // 全知巧合（读者知·主角不知·他人不知 — 多线盲盒碰撞预期）
  'subjective_mislead', // 主观误导（读者不知·主角知·他人知 — 伪装视角引导误判后反转）
]);
export type ManipulationMode = z.infer<typeof manipulationModeSchema>;

/** 信息操控动作（epics.md:585 plant/withhold/release/dramaticIrony）。 */
export const manipulationActionSchema = z.enum(['plant', 'withhold', 'release', 'dramatic_irony']);
export type ManipulationAction = z.infer<typeof manipulationActionSchema>;

/**
 * ManipulationDirective（6.3 Director 产、喂 Writer pinned context 的 per-scene 信息操控指令 shape）。
 *
 * 6.1 只定义 shape（InfoReleaseMap.entry.directive 可选承载）；6.3 Director 接线生成 + 注入 brief #3。
 * forbiddenMoves 非空 → 6.3 触发 L2 真评判（epics.md:586）。
 */
export const manipulationDirectiveSchema = z.object({
  mode: manipulationModeSchema,
  actions: z.array(manipulationActionSchema).min(1),
  forbiddenMoves: z.array(z.string()).optional(),
  target: z.string().optional(), // 被操控的信息/事实标识（可 ref subject 或自由描述）
});
export type ManipulationDirective = z.infer<typeof manipulationDirectiveSchema>;

/**
 * InfoReleaseMap 条目（per-scene 作者意图计划）。sceneRef 挂场景（→ SceneNode.id，mirror sibling creative field *_ref 约定）。
 * reveal/withhold/dramaticIrony 是本场计划透露/隐瞒/戏剧反讽的内容（自由 string 数组，语义由作者/Director 定）。
 */
export const infoReleaseEntrySchema = z.object({
  id: z.string().min(1),
  sceneRef: z.string().min(1), // → SceneNode.id（挂场景，sibling promise beat sceneRef 先例）
  episodeId: z.string().optional(), // 可选 episode 归属（便利 filter）
  reveal: z.array(z.string()).optional(), // 本场计划透露什么
  withhold: z.array(z.string()).optional(), // 本场计划隐瞒什么
  dramaticIrony: z.array(z.string()).optional(), // 本场戏剧反讽安排
  directive: manipulationDirectiveSchema.optional(), // 6.3 Director 消费的指令 shape
  notes: z.string().optional(),
});
export type InfoReleaseEntry = z.infer<typeof infoReleaseEntrySchema>;

/** InfoReleaseMap registry（mirror promiseRegistrySchema：entries + version + updatedBy）。 */
export const infoReleaseMapSchema = z.object({
  entries: z.array(infoReleaseEntrySchema).default([]),
  version: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
});
export type InfoReleaseMap = z.infer<typeof infoReleaseMapSchema>;

// ── InfoReleaseMap bounded action + projector（mirror sceneGraphActionSchema / applySceneGraphActions）──
//
// LLM 经 info_release_map_update 工具发 bounded action（add/update/remove entry），handler 调本纯函数投影
// 出 full map → field_patch envelope（action:'set'）→ UI patch-review → fieldSyncBridge 落盘。projector 纯代码
// 机械 by-id（ADR-3 ✓，非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。

export const infoReleaseActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_entry'), entry: infoReleaseEntrySchema }),
  z.object({ op: z.literal('update_entry'), entry: infoReleaseEntrySchema }),
  z.object({ op: z.literal('remove_entry'), entryId: z.string().min(1) }),
]);
export type InfoReleaseAction = z.infer<typeof infoReleaseActionSchema>;

/**
 * 把 bounded actions 投影到当前 InfoReleaseMap → 新 full map。纯函数（无副作用，mirror applySceneGraphActions）。
 *
 * - add_entry：id 已存在 → 覆盖该 entry（幂等）；id 不存在 → 追加。
 * - update_entry：id 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_entry：id 存在 → 删；不存在 → 幂等跳过。
 *
 * version/updatedBy 由 fieldSyncBridge.onFieldEdited 落盘时 bump（非 projector 职责），projector 只管 entries。
 */
export function applyInfoReleaseActions(
  current: InfoReleaseMap,
  actions: InfoReleaseAction[],
): InfoReleaseMap {
  const entries = [...current.entries];
  for (const action of actions) {
    if (action.op === 'remove_entry') {
      const idx = entries.findIndex((e) => e.id === action.entryId);
      if (idx >= 0) entries.splice(idx, 1);
      continue;
    }
    // add_entry / update_entry：按 id 覆盖或追加。
    const idx = entries.findIndex((e) => e.id === action.entry.id);
    if (idx >= 0) entries[idx] = action.entry;
    else entries.push(action.entry);
  }
  return { ...current, entries };
}

// ── Growth Curve 成长曲线（Story 8.5 角色弧生产线：array canonical + bounded action 写通道）──
//
// 卡/弧分工（design D4 / asset-card-model spec）：卡存静态身份（story-start 快照），弧演变归本 field。
// 生产入口 = leader 对话（弧内容是语义创作判断归 LLM——「角色的 wound 是什么」= 创作意图，ADR-3 范式
// 判据）；落盘 = 本处 bounded action + 纯代码 projector（mirror applyAssetCardActions / applyEmotionCurveActions
// 家族）。消费端：4.4 completeness arc 候选（readGrowthCurves 单源，arc-coverage.ts）/ 8.5 brief
// characterProgressions 编译 / 8.2 弧审 character-arc 维设计侧对照。
//
// expected_downstream_consumers:
// - Story 8.5 R1：growth_curve_update 工具（shell handler + agent builtin + ui WRITE_TOOLS 三处同步）。
// - Story 8.5 R4：findArcCoverageGaps（arc-coverage.ts）leader 三态注入段。
// - Story 4.4 / 8.2 既有读端（readGrowthCurves 归一，零破坏）。

export const growthCurvePointSchema = z.object({
  turning_point: z.string(),
  linked_episode_ids: z.array(z.string()).default([]),
});

export const growthCurveSchema = z.object({
  character_id: z.string().min(1),
  start_state: z.string(),
  wound_or_lack: z.string().optional(),
  desire: z.string().optional(),
  need: z.string().optional(),
  turning_points: z.array(growthCurvePointSchema).default([]),
  regressions: z.array(z.string()).default([]),
  end_state: z.string().optional(),
  // Wave 19B：L2 四拍角色弧旅程（origin / transition / turn / destination，100% additive optional）。
  fourBeatJourney: fourBeatJourneySchema.optional(),
  linked_episode_ids: z.array(z.string()).default([]),
});
export type GrowthCurve = z.infer<typeof growthCurveSchema>;

// 顶层存储形态（design D2）：array canonical——多角色弧是本体论事实（一部小说 N 个 S 级人物 = N 条弧；
// episode_outlines / asset_cards 同族皆 array）。宽容读 union：旧 yaml 单条（fork 初始 schema 声明）与
// Record<character_id, curve>（历史宽容读容忍形态）不丢，parse 后恒归一为 array（canonical 写）。
// 注：本 schema 是存储契约（条目严格按 growthCurveSchema 校验）；防御性「坏条目跳过」的宽容读归
// readGrowthCurves（arc-coverage.ts，4.4/引导段消费），两层语义不同不混。
export const growthCurveFieldSchema = z.union([
  // canonical 写形态（8.5 起恒 array）。
  z.array(growthCurveSchema),
  // 旧 yaml 单条形态 → 包成数组。
  growthCurveSchema.transform((single) => [single]),
  // Record 形态：值缺 character_id 时用 key 补（值内自带 character_id 优先，key 只补缺）。
  z
    .record(z.string().min(1), growthCurveSchema.partial({ character_id: true }))
    .transform((record) =>
      Object.entries(record).map(([key, value]) =>
        growthCurveSchema.parse({ ...value, character_id: value.character_id ?? key }),
      ),
    ),
]);

/**
 * GrowthCurve 写入 shape（add_curve.curve 输入）。required character_id + start_state + 既有 defaulted 字段
 * 全 optional 不填 default（与 growthCurveSchema 输出区分，后者 defaults 已填）。
 *
 * B1 教训（mirror promiseEntryWriteSchema）：add_curve 对已存在 character_id 走 partial merge——只合并
 * action.curve **显式提供**的字段，不填 defaults 覆盖真实字段（避免既有 turning_points/regressions/
 * linked_episode_ids 被空 default 覆盖）。故 curve 走此 schema（defaulted 字段 optional 不填 default），
 * projector 据此做 partial merge；新角色（idx<0）仍走 growthCurveSchema.parse 填 defaults。
 */
export const growthCurveWriteSchema = growthCurveSchema
  .omit({ turning_points: true, regressions: true, linked_episode_ids: true })
  .extend({
    turning_points: z.array(growthCurvePointSchema).optional(),
    regressions: z.array(z.string()).optional(),
    linked_episode_ids: z.array(z.string()).optional(),
  });
export type GrowthCurveWrite = z.infer<typeof growthCurveWriteSchema>;

/**
 * update_curve patch shape。identity 键 character_id 剥除（omit strip，不可改——弧身份由角色定义，改身份走
 * remove_curve + add_curve，mirror promise update_beat E8）；start_state 在 patch 语境降 optional（partial
 * merge——可能只改 desire 不动起点）。
 */
const growthCurveUpdatePatchSchema = growthCurveWriteSchema
  .omit({ character_id: true })
  .extend({ start_state: z.string().optional() });

const growthCurveRemoveActionSchema = z
  .object({
    op: z.literal('remove_curve'),
    character_id: z.string().min(1).optional(),
    characterId: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.character_id && !val.characterId) {
      ctx.addIssue({
        code: 'custom',
        path: ['characterId'],
        message: 'remove_curve requires character_id or characterId',
      });
    }
  });

export const growthCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_curve'), curve: growthCurveWriteSchema }),
  z.object({
    op: z.literal('update_curve'),
    character_id: z.string().min(1),
    patch: growthCurveUpdatePatchSchema,
  }),
  growthCurveRemoveActionSchema,
]);
export type GrowthCurveAction = z.infer<typeof growthCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 growth_curve[] → 新 full array。纯函数（无副作用，mirror applyAssetCardActions）。
 *
 * - add_curve：character_id 不存在 → 追加（growthCurveSchema.parse 填 defaults）；已存在 → **partial merge**
 *   （只合并 action.curve 显式提供的字段，不填 defaults 覆盖真实字段，B1——curve 经 growthCurveWriteSchema
 *   仅含显式提供的键；merged 以既有完整 GrowthCurve 为基底再 parse 归一，无缺字段则不填 defaults）。
 * - update_curve：character_id 存在 → 浅合并 patch（patch 经 omit 剥除 identity 键 character_id，保留旧值）；
 *   不存在 → 幂等跳过（mirror promise update_beat / assetCard update_card）。
 * - remove_curve：支持 `character_id` 或 `characterId`，存在 → 删；不存在 → 幂等跳过。
 *
 * 不做 schema re-parse 全量校验（handler 侧 trust-boundary safeParse，mirror assetCardsHandlers）；merged /
 * appended 单条过 growthCurveSchema.parse 是归一化单点（应用 defaults）。
 */
export function applyGrowthCurveActions(
  current: GrowthCurve[],
  actions: GrowthCurveAction[],
): GrowthCurve[] {
  let curves = [...current];
  for (const action of actions) {
    switch (action.op) {
      case 'add_curve': {
        const idx = curves.findIndex((c) => c.character_id === action.curve.character_id);
        if (idx < 0) {
          // 新角色弧：growthCurveSchema.parse 填 defaults（turning_points/regressions/linked_episode_ids）。
          curves.push(growthCurveSchema.parse(action.curve));
        } else {
          // 已有角色弧：partial merge——action.curve 经 growthCurveWriteSchema（defaulted 字段 optional
          // 不填 default）故仅含显式提供的键；merged 以既有完整 GrowthCurve 为基底 + 显式键覆盖，再 parse
          // 归一（无缺字段 → 不填 defaults → 保留真实值，B1）。
          curves[idx] = growthCurveSchema.parse({ ...curves[idx], ...action.curve });
        }
        break;
      }
      case 'update_curve': {
        const idx = curves.findIndex((c) => c.character_id === action.character_id);
        if (idx !== -1) {
          // patch 已过 growthCurveUpdatePatchSchema（identity 键 character_id 被 omit strip），浅合并保留旧值。
          curves[idx] = growthCurveSchema.parse({ ...curves[idx], ...action.patch });
        }
        // character_id 不存在 → 幂等跳过。
        break;
      }
      case 'remove_curve': {
        const targetId = action.characterId ?? action.character_id;
        if (targetId) {
          curves = curves.filter((c) => c.character_id !== targetId);
        }
        break;
      }
    }
  }
  return curves;
}

// ── Pacing Curve 节奏曲线 ──

export const pacingPointSchema = z.object({
  refId: z.string().min(1),
  intensity: z.number().min(0).max(10),
  informationDensity: z.number().min(0).max(10).optional(),
  actionLevel: z.number().min(0).max(10).optional(),
  recoveryLevel: z.number().min(0).max(10).optional(),
  note: z.string().optional(),
});

export const pacingCurveSchema = z.object({
  unit: z.enum(['act', 'episode', 'chapter', 'scene']),
  points: z.array(pacingPointSchema).default([]),
  target_shape: z.string().optional(),
  risks: z.array(z.string()).default([]),
});
export type PacingCurve = z.infer<typeof pacingCurveSchema>;

// ── PacingCurve bounded action + projector（Story 8.5 R1，mirror emotionCurveActionSchema /
// applyEmotionCurveActions 逐字段同构——同为 refId+points 扁平曲线）──
//
// LLM（leader 对话）经 pacing_curve_update 工具发 bounded action（add/update/remove point），handler 调本
// 纯函数投影出 full curve → autoApply 双落盘（mirror emotion_curve_update）。pacing_curve 顶层维持单条不动
// （扁平曲线 points 引用任意 refId，无多实体问题，design §2.1）。projector 纯代码机械 by-refId（ADR-3 ✓，
// 非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。
export const pacingCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_point'), point: pacingPointSchema }),
  z.object({ op: z.literal('update_point'), point: pacingPointSchema }),
  z.object({ op: z.literal('remove_point'), refId: z.string().min(1) }),
]);
export type PacingCurveAction = z.infer<typeof pacingCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 PacingCurve → 新 full curve。纯函数（无副作用，mirror applyEmotionCurveActions）。
 *
 * - add_point：refId 已存在 → 覆盖该 point（幂等）；refId 不存在 → 追加。
 * - update_point：refId 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_point：refId 存在 → 删；不存在 → 幂等跳过。
 *
 * unit/target_shape/risks 透传不动（projector 只管 points）。
 */
export function applyPacingCurveActions(
  current: PacingCurve,
  actions: PacingCurveAction[],
): PacingCurve {
  const points = [...current.points];
  for (const action of actions) {
    if (action.op === 'remove_point') {
      const idx = points.findIndex((p) => p.refId === action.refId);
      if (idx >= 0) points.splice(idx, 1);
      continue;
    }
    // add_point / update_point：按 refId 覆盖或追加。
    const idx = points.findIndex((p) => p.refId === action.point.refId);
    if (idx >= 0) points[idx] = action.point;
    else points.push(action.point);
  }
  return { ...current, points };
}

// ── Emotion Curve 情感曲线（Story 5.1：语义情绪词为一等 + VAD 可选投影双轨）──
//
// 范式（ADR-3 / creative-vs-mechanical / 写作思维原理「情绪点 / 情绪动态」line 823-828）：
// - emotion 语义词（= 写作思维「情绪点」，欲望催动剂）/ emotionEnd 语义转变（= 写作思维「情绪动态」）
//   = 一等公民（LLM 5.2 产）。自由值 z.string + 词表先验 defer 5.2/craft 蒸馏（非封闭 enum，避假信心门）。
// - vad / vadEnd / sceneVad = 可选数值投影（Mehrabian PAD -1..1），供 5.3 verify-loop DTW/setpoint 数学用；
//   缺失则 5.3 降级语义趋势比对，不崩。VAD 非情绪表达真相（用户质疑 VAD 契合性 + 写作思维原理零 VAD）。
// - 纯代码只做 schema 容器 + vadTriple 范围校验；不做情绪语义判断、不做语义→VAD 查表投影。
//
// 双轨（world-state.ts:5-10 双轨哲学）：目标轨 emotion_curve creative field（原样不投影）vs
// 实际轨 6.6 emotional axis（closure_world_state 派生，/mood 语义态，本就语义为主天然对齐）。
//
// 兼容性（用户 2026-08-08 拍大改不兼容）：砍 point 级旧字段（primaryEmotion/secondaryEmotion/valence/
// arousal/transition，fork 初始 schema 遗物，Closure 未用）。zod strip 旧 optional → parse 通过非 fail，
// 不触发 loadProject 迁移 convention（详 design §5）。
//
// expected_downstream_consumers:
// - Story 5.2：Director 产 emotion 语义词 + 可选 VAD（director-agent.yaml:27 情绪段 placeholder）；
//   从正文抽实际情绪（/mood 语义词 + 可选 vad，6.6 emotional patch value 约定）。
// - Story 5.3：verify-loop 消费可选 VAD 投影（DTW 弧距离 + setpoint 衰减 emotion(t)=setpoint+(peak-setpoint)·e^{-t/τ}）；
//   缺失降级语义趋势比对。
// - Story 5.4：Reader-Audit 情绪维（dimensions[].name 开放 string，chapter-nodes.ts:215）。

// vadTripleSchema：VAD 数值投影，Mehrabian PAD 标准 -1..1 三轴（D4）。
// 供 emotion_curve point + brief #10 emotionTarget + 6.6 emotional patch value（doc 约定）复用（DRY 单源）。
// 本身是 object（非 optional），optional 在使用处加（灵活复用）。
export const vadTripleSchema = z.object({
  v: z.number().min(-1).max(1), // valence 效价 -1厌恶..+1愉悦
  a: z.number().min(-1).max(1), // arousal 唤醒 -1困倦..+1激动
  d: z.number().min(-1).max(1), // dominance 掌控 -1被控..+1掌控
});
export type VadTriple = z.infer<typeof vadTripleSchema>;

// emotionCharacterSchema：per-character 目标情绪（语义为一等 + VAD 可选）。
// - emotion：情绪点（语义情绪词，= 写作思维「情绪点」）。
// - emotionEnd：情绪动态（语义转变，= 写作思维「情绪动态」；有 emotionEnd = 场内情绪转变 pair）。
// - vad / vadEnd：可选数值投影（起点/单点 + 场内转变终点），供 5.3 数学。
export const emotionCharacterSchema = z.object({
  characterId: z.string().min(1),
  emotion: z.string().min(1),
  emotionEnd: z.string().min(1).optional(),
  vad: vadTripleSchema.nullish(),
  vadEnd: vadTripleSchema.nullish(),
  note: z.string().optional(),
});
export type EmotionCharacter = z.infer<typeof emotionCharacterSchema>;

// emotionPointSchema：一场的目标情绪（场景读者氛围 + per-character）。
// - sceneMood：场景读者氛围（语义，Director 给读者层目标，与角色情绪正交；区别于角色层 characters[]）。
// - sceneVad：可选数值投影（读者氛围的 VAD）。
// - characters[]：per-character 目标情绪（戏剧张力核心——角色情绪常对立）。空=合法（场景氛围-only point）。
export const emotionPointSchema = z.object({
  refId: z.string().min(1),
  sceneMood: z.string().min(1).optional(),
  sceneVad: vadTripleSchema.nullish(),
  characters: z.array(emotionCharacterSchema).default([]),
  note: z.string().optional(),
});
export type EmotionPoint = z.infer<typeof emotionPointSchema>;

export const emotionCurveSchema = z.object({
  unit: z.enum(['act', 'episode', 'chapter', 'scene']),
  points: z.array(emotionPointSchema).default([]),
  emotional_promises: z.array(z.string()).default([]),
  catharsis_points: z.array(z.string()).default([]),
});
export type EmotionCurve = z.infer<typeof emotionCurveSchema>;

// ── EmotionCurve bounded action + projector（Story 5.2，mirror infoReleaseActionSchema / applyInfoReleaseActions）──
//
// LLM（Director，5.2）经 emotion_curve_update 工具发 bounded action（add/update/remove point），handler 调本纯函数
// 投影出 full curve → autoApply 双落盘（auto=onFieldEdited source:'agent' / non-auto=field_patch PatchReview）。projector
// 纯代码机械 by-refId（ADR-3 ✓，非语义裁判）；trust-boundary 校验在 handler（schema parse + safeParse projected）。
// emotion_point 用 refId（→ SceneNode.id）非 id 作识别键（mirror emotionPointSchema.refId，与 infoRelease by-id 区别）。
//
// 范式判据（ADR-3 / creative-vs-mechanical）：projector = 纯代码机械投影（by-refId 覆盖/追加/删），非语义。不判
// 「这个情绪点该不该加」「情绪值合不合理」（归 Director LLM 产 + Reader-Audit 5.4 裁）。
export const emotionCurveActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_point'), point: emotionPointSchema }),
  z.object({ op: z.literal('update_point'), point: emotionPointSchema }),
  z.object({ op: z.literal('remove_point'), refId: z.string().min(1) }),
]);
export type EmotionCurveAction = z.infer<typeof emotionCurveActionSchema>;

/**
 * 把 bounded actions 投影到当前 EmotionCurve → 新 full curve。纯函数（无副作用，mirror applyInfoReleaseActions）。
 *
 * - add_point：refId 已存在 → 覆盖该 point（幂等）；refId 不存在 → 追加。
 * - update_point：refId 已存在 → 覆盖；不存在 → 追加（同 add，容错——LLM 可能误判存在性）。
 * - remove_point：refId 存在 → 删；不存在 → 幂等跳过。
 *
 * unit/emotional_promises/catharsis_points 透传不动（projector 只管 points）。version 无（emotionCurveSchema
 * 无 version 字段——field 级 sync version 在 field_metadata，非 in-data，mirror emotion_curve 简洁形态）。
 */
export function applyEmotionCurveActions(
  current: EmotionCurve,
  actions: EmotionCurveAction[],
): EmotionCurve {
  const points = [...current.points];
  for (const action of actions) {
    if (action.op === 'remove_point') {
      const idx = points.findIndex((p) => p.refId === action.refId);
      if (idx >= 0) points.splice(idx, 1);
      continue;
    }
    // add_point / update_point：按 refId 覆盖或追加。
    const idx = points.findIndex((p) => p.refId === action.point.refId);
    if (idx >= 0) points[idx] = action.point;
    else points.push(action.point);
  }
  return { ...current, points };
}

// ── Asset Cards 资产卡 ──
// Story 2.4（epics.md Story 2-4 / FR-348）：共基（assetCardBase）+ discriminated per-type
// （8 类 typed 引导字段）。8 类 = character/location/prop/organization/rule/visual_motif/
// lore/golden_finger（第 8 类新增）。全 additive optional → 零 migration（既有 {id,type,name,…}
// 仍 validate：每 variant 的 per-type 字段全 optional，backward-compat）。
//
// 范式判据 (ADR-3 / .trellis/spec/core/creative-vs-mechanical.md)：字段路由/查询 = 纯代码
// （schema 存查）；设定值判断（金手指代价合理性/承诺违背/OOC）= LLM（2.5 GenreContract /
// Reader-Audit）。开放分类（自由值 z.string + 词表先验非封闭 enum，mirror 1.9 narrative-enums
// / 2.1 craft-type-vocab 惯例，避假信心门 + 写作思维原理 :474 反过度解构）。
//
// 编辑自由度 (design D2)：customFields = details（first-class）。套不进 typed 模板的，agent/用户
// 经 details 自由扩展（既有字段 re-role，零 migration，字段名不改）。typed 引导 + 自由兜底共存。
//
// 静态/动态切分 (design D4)：卡存静态身份；弧 → growth_curve；关系 → relationship_graph；
// 状态变化 → 状态引擎（Epic 6/8）；叙事节奏 → methodology。
//
// expected_downstream_consumers:
// - Story 2.3 设定喂 LLM：核心字段 → 稳定前缀；卡片 typed 字段 + customFields → 动态后缀检索。
// - Story 2.5 GenreContract：读 creative_brief.genre_tags/commitments + world_constitution。
// - 知识蒸馏 track（D1-D9）：craft 内容填卡引导文案 + 词表先验。
// - 搜索索引 story（独立）：asset_cards → closure_* 索引，消费 typed 字段 + customFields。
// - Epic 5.1 / Epic 6：emotion_arc_template / 卡的信息差字段（真相层级/认知分布/公众vs隐藏）。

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

/** Wave 9A：戏剧错位人设类型（技能-场景错位 / 身份-三观错位 / 伪装-本性反差）。 */
export const dramaticMisalignmentKindSchema = z.enum([
  'skill_scene_mismatch',
  'identity_value_mismatch',
  'forced_persona_contrast',
]);
export type DramaticMisalignmentKind = z.infer<typeof dramaticMisalignmentKindSchema>;

/** Wave 9A：戏剧错位人设结构化锚点（100% additive optional，供 world-sim-precheck 匹配本章场景并注入潜台词卡）。 */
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

/** Wave 9（方案 B）：角色三大待机微动作（松弛态 / 防御撒谎破绽态 / 战斗决断起手式），100% additive optional。 */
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
  // Wave 1A：多马甲与掉马生命周期管理 + 配角独立性/反降智锚点（100% optional/nullish 向后兼容）
  masqueradeIdentities: z.array(characterMasqueradeItemSchema).optional(),
  npcAutonomy: characterNpcAutonomySchema.nullish(),
  // Wave 9A：戏剧错位人设锚点（100% additive optional，零 migration）
  dramaticMisalignment: dramaticMisalignmentSchema.optional(),
  // Wave 7：角色结构化命名与考据档案（100% additive optional，向后兼容旧项目）
  namingProfile: characterNamingProfileSchema.optional(),
  // Wave 19B：L2 角色三维戏剧根骨（生理/社会/心理/缺陷/核心需要，100% additive optional）
  dramaticBone: dramaticBoneSchema.optional(),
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
// CR-002：nested object 组用 .nullish()（防 LLM 产 null 致 parse 失败）。
export const propFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      type: z.string().optional(), // 武器/防具/消耗品/…（PROP_TYPE_VOCAB）
      rarity: z.string().optional(),
      system: z.string().optional(), // 所属体系
      ownerId: z.string().trim().optional(), // 合法归属者角色卡 ID 或称呼
      holderId: z.string().trim().optional(), // 当前实际持有人角色卡 ID 或称呼
    })
    .nullish(),
  appearance: z
    .object({
      dimensions: z.string().optional(), // 外观感官：尺寸/重量/材质/结构
      visual: z.string().optional(),
      sound: z.string().optional(),
      touch: z.string().optional(),
      smell: z.string().optional(),
      moodKeywords: z.array(z.string()).optional(),
    })
    .nullish(),
  mechanics: z
    .object({
      coreFunction: z.string().optional(), // 功能机制
      workingPrinciple: z.string().optional(),
      useConditions: z.string().optional(), // 使用条件（使用者要求/消耗/充能/环境限制）
      limitations: z.string().optional(), // 限制与代价（硬性限制/副作用/禁忌）
    })
    .nullish(),
  origin: z
    .object({
      creation: z.string().optional(), // 制造（者/时间/地点/目的/工艺/原材料）
      keyPastEvents: z.array(z.string()).optional(),
      currentState: z.string().optional(),
    })
    .nullish(),
  value: z
    .object({
      // 价值生态（贵重/争夺物）
      economic: z.string().optional(),
      scarcity: z.string().optional(),
      demanders: z.array(z.string()).optional(),
    })
    .nullish(),
  socioCulture: z
    .object({
      // 社会文化（文化重物）
      symbolism: z.string().optional(),
      perception: z.string().optional(), // 社会认知（信息差）
      culturalLinks: z.array(z.string()).optional(),
    })
    .nullish(),
});

// §4.4 组织卡 organization：统一 power_structures[]；领袖/核心成员→角色卡引用。
// CR-002：nested object 组用 .nullish()（memberProfile 为 string 保持 .optional 不动）。
export const organizationFieldsSchema = z.object({
  basics: z
    .object({
      aliases: z.array(z.string()).optional(),
      shortName: z.string().optional(),
      type: z.string().optional(), // 国家/宗教/军事/…（ORGANIZATION_TYPE_VOCAB）
      scale: z.string().optional(), // 规模等级
      domain: z.string().optional(), // 领域
      headquarters: z.string().optional(), // 总部地点（引用地点卡）
    })
    .nullish(),
  ideology: z
    .object({
      // 理念 ⭐（公众vs隐藏=信息差核心）
      coreBelief: z.string().optional(),
      goalHierarchy: z.string().optional(),
      publicImage: z.string().optional(), // 对外叙事：公众形象（官方）
      hiddenFace: z.string().optional(), // 隐藏面目（真实）
      bottomLine: z.array(z.string()).optional(), // 绝对底线·禁忌（组织级 OOC）
      internalDisputes: z.array(z.string()).optional(),
    })
    .nullish(),
  structure: z
    .object({
      powerStructure: z.string().optional(),
      decisionMechanism: z.string().optional(),
      factions: z.array(z.string()).optional(), // 内部派系
    })
    .nullish(),
  resources: z
    .object({
      manpower: z.string().optional(),
      economy: z.string().optional(), // 含弱点
      military: z.string().optional(), // 含王牌·弱点
      technology: z.string().optional(),
      intelligence: z.string().optional(), // 含盲区=信息差
    })
    .nullish(),
  history: z
    .object({
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
  culture: z
    .object({
      // 文化 ⭐一致性
      symbols: z.array(z.string()).optional(), // 符号系统
      internalCulture: z.string().optional(),
      taboos: z.array(z.string()).optional(),
    })
    .nullish(),
  narrativeRole: z.string().optional(), // 五类势力叙事功能生态位（ORGANIZATION_NARRATIVE_ROLE_VOCAB）
  externalizedEdge: z.string().optional(), // 外化的独占知识/设施/工具差距（写作思维原理 :259）
  memberProfile: z.string().optional(), // 成员画像（典型基层成员；具体人物→引用角色卡）
});

// §4.5 规则卡 rule：边界例外·漏洞=爽点矿；vs WorldConstitution=project-level 承诺。
// CR-002：nested object 组用 .nullish()（ecologicalImpact 为 string 保持 .optional 不动）。
// CR-005：basics 删 name（与 base 顶层必填 name 重复，双 name 漂移）。
export const ruleFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 自然法则/神定律法/…（RULE_TYPE_VOCAB）
      scope: z.string().optional(), // 适用范围
      level: z.string().optional(), // 层级（底层公理/派生规则/表层现象）
    })
    .nullish(),
  definition: z
    .object({
      // 定义 ⭐
      description: z.string().optional(),
      formalExpression: z.string().optional(), // 形式化表述（选填）
      nature: z.string().optional(), // 规则性质（绝对性·可感知·可理解·可操控）
    })
    .nullish(),
  mechanism: z
    .object({
      trigger: z.string().optional(), // 触发条件
      process: z.string().optional(), // 运作过程
      result: z.string().optional(),
      executor: z.string().optional(), // 执行者
    })
    .nullish(),
  boundaries: z
    .object({
      // 边界例外 ⭐爽点矿
      applicableBoundary: z.string().optional(),
      knownExceptions: z.array(z.string()).optional(),
      loopholes: z.array(z.string()).optional(), // 漏洞·灰色地带
      paradoxes: z.array(z.string()).optional(),
    })
    .nullish(),
  costs: z
    .object({
      // 代价后果 ⭐
      violationConsequence: z.string().optional(),
      exploitationCost: z.string().optional(), // 利用代价
      abuseConsequence: z.string().optional(), // 滥用后果
    })
    .nullish(),
  ecologicalImpact: z.string().optional(), // 生态影响（规则如何塑造世界）
  cognition: z
    .object({
      // 认知分布 ⭐信息差
      levels: z.string().optional(), // 认知层级（不知→知其然→所以然→知边界→可改写）
      misconceptions: z.array(z.string()).optional(),
      infoControl: z.string().optional(), // 信息管控
    })
    .nullish(),
  origin: z
    .object({
      origin: z.string().optional(),
      keyPastEvents: z.array(z.string()).optional(),
    })
    .nullish(),
});

// §4.6 视觉母题卡 visual_motif：统一 visual_language[]；出现记录→状态引擎。
// CR-002：nested object 组用 .nullish()（narrativeFunction 为数组保持 .optional 不动）。
// CR-005：basics 删 name（与 base 顶层必填 name 重复，双 name 漂移）。
// CR-001a：顶层 themeMapping（三层 object）保留为该类专字段（base narrative.themeMapping 已退场）。
export const visualMotifFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 视觉/听觉/触觉/…（VISUAL_MOTIF_TYPE_VOCAB）
      senseChannel: z.string().optional(), // 感官通道
      level: z.string().optional(), // 层级（全书核心/章节弧线/角色专属/地点专属）
      frequency: z.string().optional(), // 出现频率
    })
    .nullish(),
  definition: z
    .object({
      // 定义 ⭐
      coreImagery: z.string().optional(),
      abstractMeaning: z.string().optional(), // 抽象含义（主/次/反）
      rationale: z.string().optional(), // 为什么是这个意象
    })
    .nullish(),
  sensoryDetails: z
    .object({
      // 感官细节 ⭐
      visual: z.string().optional(),
      sound: z.string().optional(),
      touch: z.string().optional(),
      smell: z.string().optional(),
      synesthesia: z.string().optional(), // 通感
    })
    .nullish(),
  variants: z
    .object({
      // 变体系统 ⭐
      list: z.array(z.string()).optional(), // 变体列表（语境/感官差异/含义偏移/情绪色彩）
      evolutionLogic: z.string().optional(), // 变体演化逻辑
    })
    .nullish(),
  narrativeFunction: z.array(z.string()).optional(), // 叙事功能（预示/呼应/强化/转折/揭示/收束）
  themeMapping: z
    .object({
      // 主题映射 ⭐（表层·中层·深层）
      surface: z.string().optional(),
      middle: z.string().optional(),
      deep: z.string().optional(),
    })
    .nullish(),
  designConstraints: z
    .object({
      // 设计约束
      antiAbuse: z.string().optional(), // 防滥用
      taboos: z.array(z.string()).optional(),
      degradationWarning: z.string().optional(), // 退化预警
    })
    .nullish(),
});

// §4.7 传说卡 lore：信息差最富（≈Epic 6）；关联网络→relationship_graph。
// CR-002：nested object 组用 .nullish()（impact/unsolvedMysteries/emotionalAtmosphere 为 string/array 保持 .optional 不动）。
export const loreFieldsSchema = z.object({
  basics: z
    .object({
      type: z.string().optional(), // 创世神话/英雄传说/…（LORE_TYPE_VOCAB）
      genre: z.string().optional(), // 体裁
      spread: z.string().optional(), // 流传范围
      credibility: z.string().optional(), // 可信度标签（公认史实→纯虚构→未知）
      period: z.string().optional(), // 时段
    })
    .nullish(),
  storyBody: z
    .object({
      // 故事本体 ⭐
      fullVersion: z.string().optional(), // 完整版本（prose）
      coreElements: z.array(z.string()).optional(), // 核心元素（不可缺少）
      storyType: z.string().optional(),
    })
    .nullish(),
  versionSystem: z
    .object({
      // 版本系统 ⭐信息差
      versions: z.array(z.string()).optional(), // 版本列表（讲述者/差异/差异原因/可信度）
      relations: z.string().optional(), // 版本间关系（最古老/最接近真相/最广流传/最危险）
    })
    .nullish(),
  transmission: z
    .object({
      // 传播生态
      tellingMethod: z.string().optional(),
      distortionPattern: z.string().optional(), // 传播变形规律
      infoControl: z.string().optional(), // 信息管控（地下版本）
    })
    .nullish(),
  truth: z
    .object({
      // 真相 ⭐信息差核心（per-type 专字段，为准）
      levels: z.string().optional(), // 真相层级（表面大众/中层知情者/深层作者设定/最深层留白）
      gap: z.string().optional(), // 真相与传说差距
      evidence: z.array(z.string()).optional(),
    })
    .nullish(),
  impact: z.string().optional(), // 影响（"相信即力量"）
  unsolvedMysteries: z.array(z.string()).optional(), // 未解之谜（谜题型）
  emotionalAtmosphere: z.string().optional(), // 情感氛围
});

// §4.8 金手指卡 golden_finger（第 8 类，最厚）：核心公式=不对称优势+明确边界+叙事代价（反玛丽苏）。
// 金手指成长（外挂变强）vs growth_curve（角色弧）distinct。持有者 sentient→考虑角色卡。
// CR-002：nested object 组用 .nullish()（防 LLM 产 null 致整卡 parse 失败）。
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
  // Wave 1A：中期暂时封禁 / 断奶低谷破局弧（100% optional 向后兼容）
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

// ── Wave 7 M4：全类型设定卡阶段演化契约（cardStageAnchor + cardEvolutionStage）──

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
  // Wave 7 M4：一等公民卡片自定义子分类 ID（关联 .closure/setting/card-schema.yaml customCategories[].id）
  customCategory: z.string().min(1).optional(),
  // Wave 7 M4：全类型设定卡阶段演化列表（全部 8 大基础卡及自定义卡继承）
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

// ── 单卡防改锁（core_identity / full_card）与 AI 补充追踪引擎（Wave 1A + Wave 7 M4 自定义锁策略）──

export const assetCardMutationActorSchema = z.enum(['author_ui', 'agent_tool', 'story_sync']);
export type AssetCardMutationActor = z.infer<typeof assetCardMutationActorSchema>;

type AssetCardTypeLiteral = z.infer<typeof assetCardTypeSchema>;

/**
 * 各卡型在 `lockScope = 'core_identity'`（默认锁档）下禁止 AI（`agent_tool` / `story_sync`）
 * 静默覆写的核心根骨字段路径前缀表；关系、标签、阶段演化追加与未锁动态备注（details/notes）允许安全追加。
 */
export const PROTECTED_CORE_FIELD_PREFIXES: Record<AssetCardTypeLiteral, readonly string[]> = {
  character: [
    'name',
    'identity',
    'customCategory',
    'characterTier',
    'basics.gender',
    'basics.orientation',
    'basics.age',
    'basics.race',
    'basics.occupation',
    'basics.faction',
    'basics.functionalRole',
    'personality',
    'appearance',
    'desireAndBottomline',
    'dramaticBone',
    'abilities.core',
    'voice',
    'fanficCanon',
    'masqueradeIdentities',
    'npcAutonomy',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  location: [
    'name',
    'identity',
    'basics',
    'environment',
    'ecology',
    'history.origin',
    'landmarks',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  prop: [
    'name',
    'identity',
    'basics',
    'appearance',
    'mechanics',
    'origin.creation',
    'value',
    'socioCulture',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  organization: [
    'name',
    'identity',
    'basics',
    'ideology',
    'structure',
    'culture',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  rule: [
    'name',
    'identity',
    'basics',
    'definition',
    'mechanism',
    'boundaries',
    'costs',
    'origin',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  visual_motif: [
    'name',
    'identity',
    'basics',
    'definition',
    'sensoryDetails',
    'themeMapping',
    'designConstraints',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  lore: [
    'name',
    'identity',
    'basics',
    'storyBody',
    'truth',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
  golden_finger: [
    'name',
    'identity',
    'basics',
    'abilitySystem',
    'limitations',
    'origin',
    'worldRelation',
    'balance',
    'suppressionArcs',
    'narrative',
    'secrets',
    'worldAndCanon',
  ],
} as const;

const LOCK_META_PROTECTED_PREFIXES = ['locked', 'lockScope', 'status', 'activationGates'] as const;

const isPlainRecord = isPlainRecordGuard;

/** 判定单张卡片当前是否处于锁定保护态（兼容旧版 `status: 'locked'`）。 */
export function isAssetCardLocked(card: Pick<AssetCard, 'locked' | 'status'>): boolean {
  return card.locked === true || (card.locked !== false && card.status === 'locked');
}

/** 解析单卡生效锁范围：未显式指定时默认采用推荐档 `'core_identity'`。 */
export function resolveAssetCardLockScope(card: Pick<AssetCard, 'lockScope'>): AssetCardLockScope {
  return card.lockScope ?? 'core_identity';
}

function collectPatchLeafPaths(patch: Record<string, unknown>, prefix = '', depth = 0): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (prefix === '' && (key === 'id' || key === 'type' || key === 'aiSupplement')) {
      continue;
    }
    if (value === undefined) continue;
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (nextPath === 'details' && isPlainRecord(value)) {
      const detailKeys = Object.keys(value).filter((dk) => value[dk] !== undefined);
      if (detailKeys.length === 0) {
        paths.push('details');
      } else {
        for (const dk of detailKeys) paths.push(`details.${dk}`);
      }
      continue;
    }
    if (depth < 3 && isPlainRecord(value) && Object.keys(value).length > 0) {
      paths.push(...collectPatchLeafPaths(value, nextPath, depth + 1));
    } else {
      paths.push(nextPath);
    }
  }
  return paths;
}

function matchesProtectedPrefix(path: string, protectedPrefixes: readonly string[]): boolean {
  for (const p of LOCK_META_PROTECTED_PREFIXES) {
    if (path === p || path.startsWith(`${p}.`) || p.startsWith(`${path}.`)) return true;
  }
  for (const p of protectedPrefixes) {
    if (path === p || path.startsWith(`${p}.`) || p.startsWith(`${path}.`)) return true;
  }
  return false;
}

function getValueAtDotPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (!isPlainRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function setValueAtDotPath(target: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    const existing = cur[seg];
    cur[seg] = isPlainRecord(existing) ? { ...existing } : {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

function deleteValueAtDotPath(
  target: Record<string, unknown>,
  dotPath: string,
  keepEmptyRootContainers: ReadonlySet<string>,
): void {
  const parts = dotPath.split('.');
  if (parts.length === 1) {
    delete target[parts[0]];
    return;
  }
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: Record<string, unknown> = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (!isPlainRecord(next)) return;
    const cloned = { ...next };
    cur[parts[i]] = cloned;
    stack.push({ parent: cur, key: parts[i] });
    cur = cloned;
  }
  delete cur[parts[parts.length - 1]];
  for (let i = stack.length - 1; i >= 0; i--) {
    const { parent, key } = stack[i];
    const child = parent[key];
    if (isPlainRecord(child) && Object.keys(child).length === 0) {
      if (i > 0 || !keepEmptyRootContainers.has(key)) {
        delete parent[key];
      }
    }
  }
}

function buildSanitizedAllowedPatch(
  existingCard: AssetCard,
  cleanPatch: Record<string, unknown>,
  allowedPaths: readonly string[],
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  const existingRecord = existingCard as unknown as Record<string, unknown>;
  const touchedRoots = new Set<string>();
  for (const path of allowedPaths) {
    const parts = path.split('.');
    const root = parts[0];
    if (parts.length === 1) {
      sanitized[root] = structuredClone(cleanPatch[root]);
      continue;
    }
    if (!touchedRoots.has(root)) {
      touchedRoots.add(root);
      const baseRoot = existingRecord[root];
      sanitized[root] = isPlainRecord(baseRoot) ? structuredClone(baseRoot) : {};
    }
    const patchVal = getValueAtDotPath(cleanPatch, path);
    setValueAtDotPath(sanitized, path, structuredClone(patchVal));
  }
  return sanitized;
}

export interface LockedCardMutationCheckResult {
  allowed: boolean;
  blocked: boolean;
  code?: 'LOCKED_CARD_PROTECTED';
  cardId: string;
  cardName: string;
  lockScope?: AssetCardLockScope;
  blockedPaths: string[];
  strippedPaths: string[];
  allowedPaths: string[];
  sanitizedPatch: Record<string, unknown>;
  reason?: string;
}

export interface CheckLockedCardMutationOptions {
  cardSchema?: CardSchemaSpec | null;
}

function resolveCardSchemaFromArg(
  arg?: CheckLockedCardMutationOptions | CardSchemaSpec | null,
): CardSchemaSpec | null {
  if (!arg || typeof arg !== 'object') return null;
  if ('customFields' in arg && Array.isArray((arg as CardSchemaSpec).customFields)) {
    return arg as CardSchemaSpec;
  }
  const maybeWrapped = (arg as CheckLockedCardMutationOptions).cardSchema;
  return maybeWrapped ?? null;
}

function collectProtectedCustomDetailPrefixes(
  card: Pick<AssetCard, 'type' | 'customCategory'>,
  cardSchema: CardSchemaSpec | null,
  includeCoreIdentity: boolean,
): string[] {
  if (!cardSchema || !Array.isArray(cardSchema.customFields)) return [];
  const customCat = typeof card.customCategory === 'string' ? card.customCategory.trim() : '';
  const out: string[] = [];
  for (const def of cardSchema.customFields) {
    const policy = def.lockPolicy;
    const isProtected =
      policy === 'full_card' || (includeCoreIdentity && policy === 'core_identity');
    if (!isProtected) continue;
    const applies = def.appliesTo.some((raw) => {
      const target = raw.trim();
      if (!target) return false;
      if (target === 'all' || target === '*' || target === card.type) return true;
      if (!customCat) return false;
      return (
        target === customCat ||
        target === `category:${customCat}` ||
        target === `custom:${customCat}`
      );
    });
    if (applies) {
      out.push(`details.${def.key}`);
    }
  }
  return out;
}

/**
 * 检查针对单张设定卡的 `update_card` 修改是否触发防改锁保护（纯函数）：
 * - `author_ui`：作者界面直改拥有最高主权，恒放行；
 * - 未锁定卡片：除自定义 Schema 中显式标为 `lockPolicy: 'full_card'` 的字段外恒放行；
 * - 已锁 `full_card` + AI（`agent_tool` / `story_sync`）：硬拦截全部修改；
 * - 已锁 `core_identity` + `agent_tool`：触碰静态核心字段或 `lockPolicy: 'core_identity'` 的自定义 `details.<key>` 字段时硬拦截并返回 `blockedPaths`；
 * - 已锁 `core_identity` + `story_sync`：自动剥离受保护核心字段与受保护自定义字段，仅保留备注/关系/标签等动态追加字段。
 */
export function checkLockedCardMutation(
  existingCard: AssetCard,
  patch: Record<string, unknown>,
  actor: AssetCardMutationActor = 'author_ui',
  options?: CheckLockedCardMutationOptions | CardSchemaSpec | null,
): LockedCardMutationCheckResult {
  const { id: _id, type: _type, aiSupplement: _aiSup, ...cleanPatch } = patch;
  if (actor !== 'author_ui') delete cleanPatch.legacyFields;
  const candidatePaths = collectPatchLeafPaths(cleanPatch);
  const cardSchema = resolveCardSchemaFromArg(options);

  const allowResult = (
    extra: Partial<LockedCardMutationCheckResult> & {
      allowedPaths: string[];
      sanitizedPatch: Record<string, unknown>;
    },
  ): LockedCardMutationCheckResult => ({
    allowed: true,
    blocked: false,
    cardId: existingCard.id,
    cardName: existingCard.name,
    blockedPaths: [],
    strippedPaths: [],
    ...extra,
  });
  const blockResult = (
    lockScope: AssetCardLockScope,
    blockedPaths: string[],
    reason: string,
    extra?: Partial<LockedCardMutationCheckResult>,
  ): LockedCardMutationCheckResult => ({
    allowed: false,
    blocked: true,
    code: 'LOCKED_CARD_PROTECTED',
    cardId: existingCard.id,
    cardName: existingCard.name,
    lockScope,
    blockedPaths,
    strippedPaths: [],
    allowedPaths: [],
    sanitizedPatch: {},
    reason,
    ...extra,
  });

  if (actor === 'author_ui') {
    return allowResult({
      ...(isAssetCardLocked(existingCard)
        ? { lockScope: resolveAssetCardLockScope(existingCard) }
        : {}),
      allowedPaths: candidatePaths,
      sanitizedPatch: cleanPatch,
    });
  }

  if (!isAssetCardLocked(existingCard)) {
    const alwaysProtected = collectProtectedCustomDetailPrefixes(existingCard, cardSchema, false);
    if (alwaysProtected.length > 0) {
      const blockedAlways = candidatePaths.filter((p) =>
        matchesProtectedPrefix(p, alwaysProtected),
      );
      if (blockedAlways.length > 0) {
        const allowedAlways = candidatePaths.filter(
          (p) => !matchesProtectedPrefix(p, alwaysProtected),
        );
        if (actor === 'story_sync' && allowedAlways.length > 0) {
          return allowResult({
            lockScope: 'full_card',
            blockedPaths: blockedAlways,
            strippedPaths: blockedAlways,
            allowedPaths: allowedAlways,
            sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedAlways),
          });
        }
        return blockResult(
          'full_card',
          blockedAlways,
          `卡片「${existingCard.name}」（${existingCard.id}）含冻结自定义字段：${blockedAlways.join(', ')}。`,
          {
            strippedPaths: actor === 'story_sync' ? blockedAlways : [],
            allowedPaths: allowedAlways,
          },
        );
      }
    }
    return allowResult({
      allowedPaths: candidatePaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, candidatePaths),
    });
  }

  const lockScope = resolveAssetCardLockScope(existingCard);
  if (lockScope === 'full_card') {
    return blockResult(
      'full_card',
      candidatePaths.length > 0 ? candidatePaths : ['<full_card>'],
      `卡片「${existingCard.name}」（${existingCard.id}）已设为整卡冻结（full_card），拒绝 AI 修改。`,
    );
  }

  const staticPrefixes = PROTECTED_CORE_FIELD_PREFIXES[existingCard.type] ?? ['name'];
  const customCorePrefixes = collectProtectedCustomDetailPrefixes(existingCard, cardSchema, true);
  const prefixes =
    customCorePrefixes.length > 0 ? [...staticPrefixes, ...customCorePrefixes] : staticPrefixes;
  const blockedPaths = candidatePaths.filter((p) => matchesProtectedPrefix(p, prefixes));
  const allowedPaths = candidatePaths.filter((p) => !matchesProtectedPrefix(p, prefixes));

  if (blockedPaths.length === 0) {
    return allowResult({
      lockScope: 'core_identity',
      allowedPaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedPaths),
    });
  }

  if (actor === 'story_sync') {
    if (allowedPaths.length === 0) {
      return blockResult(
        'core_identity',
        blockedPaths,
        `卡片「${existingCard.name}」（${existingCard.id}）已锁定核心人设（core_identity），本次同步仅含受保护字段（${blockedPaths.join(', ')}），已跳过。`,
        { strippedPaths: blockedPaths },
      );
    }
    return allowResult({
      lockScope: 'core_identity',
      blockedPaths,
      strippedPaths: blockedPaths,
      allowedPaths,
      sanitizedPatch: buildSanitizedAllowedPatch(existingCard, cleanPatch, allowedPaths),
    });
  }

  return blockResult(
    'core_identity',
    blockedPaths,
    `卡片「${existingCard.name}」（${existingCard.id}）已锁定核心设定（core_identity），禁止 AI 修改受保护字段：${blockedPaths.join(', ')}。`,
  );
}

export interface ApplyAssetCardActionsOptions {
  actor?: AssetCardMutationActor;
  sourceChapterRef?: string;
  sourceChapterDisplayNumber?: string;
  now?: string;
  cardSchema?: CardSchemaSpec | null;
}

export interface BlockedAssetCardMutation {
  blocked: true;
  code: 'LOCKED_CARD_PROTECTED';
  op: AssetCardAction['op'];
  cardId: string;
  cardName: string;
  lockScope: AssetCardLockScope;
  blockedPaths: string[];
  reason: string;
}

export interface StrippedAssetCardMutation {
  cardId: string;
  cardName: string;
  lockScope: AssetCardLockScope;
  strippedPaths: string[];
  appliedPaths: string[];
}

export interface IgnoredAssetCardUnknownFields {
  cardId: string;
  cardName: string;
  ignoredPaths: string[];
}

export interface ApplyAssetCardActionsGuardResult {
  cards: AssetCard[];
  blocked: BlockedAssetCardMutation[];
  stripped: StrippedAssetCardMutation[];
  hasBlocked: boolean;
  ignoredUnknownFields?: IgnoredAssetCardUnknownFields[];
}

/** Collect non-schema paths stripped by Zod (excluding `legacyFields` and `undefined` values). */
export function collectAssetCardStrippedFields(
  raw: unknown,
  parsed: unknown,
  prefix = '',
): string[] {
  if (Array.isArray(raw) && Array.isArray(parsed)) {
    return raw.flatMap((v, i) =>
      collectAssetCardStrippedFields(v, parsed[i], prefix ? `${prefix}[${i}]` : `[${i}]`),
    );
  }
  if (!isPlainRecord(raw) || !isPlainRecord(parsed)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'legacyFields' || value === undefined) continue;
    const next = prefix ? `${prefix}.${key}` : key;
    if (key in parsed) out.push(...collectAssetCardStrippedFields(value, parsed[key], next));
    else out.push(next);
  }
  return out;
}

function buildFieldUpdateAiSupplement(
  existingCard: AssetCard,
  appliedPaths: readonly string[],
  source: AssetCardAiSupplementSource,
  options: ApplyAssetCardActionsOptions,
  timestamp: string,
): AssetCardAiSupplement {
  const prevSup = existingCard.aiSupplement;
  const carryPending = Boolean(prevSup?.pendingReview && prevSup.kind === 'field_update');
  const chapterRef =
    options.sourceChapterRef ?? (carryPending ? prevSup?.sourceChapterRef : undefined);
  const chapterDisplay =
    options.sourceChapterDisplayNumber ??
    (carryPending ? prevSup?.sourceChapterDisplayNumber : undefined);
  if (prevSup?.pendingReview && prevSup.kind === 'new_card') {
    return {
      ...prevSup,
      pendingReview: true,
      kind: 'new_card',
      source: prevSup.source,
      ...(options.sourceChapterRef !== undefined
        ? { sourceChapterRef: options.sourceChapterRef }
        : {}),
      ...(options.sourceChapterDisplayNumber !== undefined
        ? { sourceChapterDisplayNumber: options.sourceChapterDisplayNumber }
        : {}),
      updatedAt: timestamp,
    };
  }

  const alreadyTracked = new Set<string>(carryPending ? (prevSup?.updatedPaths ?? []) : []);
  const previousSnapshot: Record<string, unknown> =
    carryPending && isPlainRecord(prevSup?.previousSnapshot)
      ? structuredClone(prevSup!.previousSnapshot!)
      : {};
  const mergedPaths = carryPending ? [...(prevSup?.updatedPaths ?? [])] : [];
  for (const path of appliedPaths) {
    if (alreadyTracked.has(path)) continue;
    alreadyTracked.add(path);
    mergedPaths.push(path);
    const oldVal = getValueAtDotPath(existingCard, path);
    if (oldVal !== undefined) previousSnapshot[path] = structuredClone(oldVal);
  }
  return {
    pendingReview: true,
    kind: 'field_update',
    source,
    ...(chapterRef !== undefined ? { sourceChapterRef: chapterRef } : {}),
    ...(chapterDisplay !== undefined ? { sourceChapterDisplayNumber: chapterDisplay } : {}),
    updatedPaths: mergedPaths,
    previousSnapshot,
    updatedAt: timestamp,
  };
}

function revertCardAiSupplement(
  card: AssetCard,
): { kind: 'remove' } | { kind: 'replace'; card: AssetCard } {
  const sup = card.aiSupplement;
  if (!sup) {
    return { kind: 'replace', card };
  }
  if (sup.kind === 'new_card') {
    return { kind: 'remove' };
  }
  const clone = structuredClone(card) as unknown as Record<string, unknown>;
  const snapshot = isPlainRecord(sup.previousSnapshot) ? sup.previousSnapshot : {};
  const rootContainersInSnapshot = new Set<string>(
    Object.keys(snapshot).map((k) => k.split('.')[0]),
  );
  const pathsToRevert = new Set<string>([...(sup.updatedPaths ?? []), ...Object.keys(snapshot)]);
  for (const path of pathsToRevert) {
    if (Object.prototype.hasOwnProperty.call(snapshot, path) && snapshot[path] !== undefined) {
      setValueAtDotPath(clone, path, structuredClone(snapshot[path]));
    } else {
      deleteValueAtDotPath(clone, path, rootContainersInSnapshot);
    }
  }
  delete clone.aiSupplement;
  return {
    kind: 'replace',
    card: preserveTypedLegacyFields(clone, assetCardSchema) as AssetCard,
  };
}

/**
 * 带单卡锁守卫与 `[AI 补充]` 自动溯源打标的资产卡动作投影器（纯函数）。
 */
export function applyAssetCardActionsWithGuard(
  current: AssetCard[],
  actions: AssetCardAction[],
  options: ApplyAssetCardActionsOptions = {},
): ApplyAssetCardActionsGuardResult {
  const actor: AssetCardMutationActor = options.actor ?? 'author_ui';
  const timestamp = options.now ?? new Date().toISOString();
  let cards = [...current];
  const blocked: BlockedAssetCardMutation[] = [];
  const stripped: StrippedAssetCardMutation[] = [];
  const ignoredUnknownFields: IgnoredAssetCardUnknownFields[] = [];
  const pushBlocked = (
    op: AssetCardAction['op'],
    card: AssetCard,
    lockScope: AssetCardLockScope,
    blockedPaths: string[],
    reason: string,
  ) =>
    blocked.push({
      blocked: true,
      code: 'LOCKED_CARD_PROTECTED',
      op,
      cardId: card.id,
      cardName: card.name,
      lockScope,
      blockedPaths,
      reason,
    });
  const pushIgnored = (cardId: string, cardName: string, ignoredPaths: string[]) => {
    if (ignoredPaths.length > 0) ignoredUnknownFields.push({ cardId, cardName, ignoredPaths });
  };
  const makeAiStamp = (source: AssetCardAiSupplementSource): AssetCardAiSupplement => ({
    pendingReview: true,
    kind: 'new_card',
    source,
    ...(options.sourceChapterRef !== undefined
      ? { sourceChapterRef: options.sourceChapterRef }
      : {}),
    ...(options.sourceChapterDisplayNumber !== undefined
      ? { sourceChapterDisplayNumber: options.sourceChapterDisplayNumber }
      : {}),
    updatedAt: timestamp,
  });

  for (const action of actions) {
    switch (action.op) {
      case 'add_card': {
        const idx = cards.findIndex((c) => c.id === action.card.id);
        if (idx !== -1) break;
        if (actor === 'agent_tool' || actor === 'story_sync') {
          const rawCard = action.card as unknown as Record<string, unknown>;
          const hadLegacy =
            Object.hasOwn(rawCard, 'legacyFields') && rawCard.legacyFields !== undefined;
          const { legacyFields: _lf, ...cardWithoutLegacy } = rawCard;
          const parsedAdd = assetCardSchema.safeParse(cardWithoutLegacy);
          const strippedAdd = parsedAdd.success
            ? collectAssetCardStrippedFields(cardWithoutLegacy, parsedAdd.data)
            : [];
          pushIgnored(action.card.id, action.card.name, [
            ...new Set([...(hadLegacy ? ['legacyFields'] : []), ...strippedAdd]),
          ]);
          const baseCard = (parsedAdd.success ? parsedAdd.data : cardWithoutLegacy) as AssetCard;
          cards.push({ ...baseCard, aiSupplement: makeAiStamp(actor) });
        } else {
          cards.push(action.card);
        }
        break;
      }
      case 'update_card': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        const check = checkLockedCardMutation(existing, action.patch, actor, {
          cardSchema: options.cardSchema,
        });
        if (check.blocked) {
          pushBlocked(
            'update_card',
            existing,
            check.lockScope ?? resolveAssetCardLockScope(existing),
            check.blockedPaths,
            check.reason ?? '受锁定保护',
          );
          break;
        }
        if (check.strippedPaths.length > 0) {
          stripped.push({
            cardId: existing.id,
            cardName: existing.name,
            lockScope: check.lockScope ?? 'core_identity',
            strippedPaths: check.strippedPaths,
            appliedPaths: check.allowedPaths,
          });
        }
        const patchHadLegacy =
          Object.hasOwn(action.patch, 'legacyFields') && action.patch.legacyFields !== undefined;
        const { id: _id, type: _type, ...rawCleanPatch } = action.patch;
        const effectivePatch = actor === 'author_ui' ? rawCleanPatch : check.sanitizedPatch;
        if (actor !== 'author_ui' && Object.keys(effectivePatch).length === 0) {
          if (patchHadLegacy) pushIgnored(existing.id, existing.name, ['legacyFields']);
          break;
        }
        let mergedRaw: Record<string, unknown> = { ...existing, ...effectivePatch };
        if (actor !== 'author_ui') {
          // Keep existing.legacyFields strictly read-only for AI mutations so extra non-schema
          // patch keys never trigger authorDomainField's card-legacyFields-readonly guard.
          if (existing.legacyFields !== undefined) {
            mergedRaw.legacyFields = structuredClone(existing.legacyFields);
          } else {
            delete mergedRaw.legacyFields;
          }
          const parsedUpdate = assetCardSchema.safeParse(mergedRaw);
          const strippedPaths = parsedUpdate.success
            ? collectAssetCardStrippedFields(mergedRaw, parsedUpdate.data)
            : [];
          const ignoredPaths = [
            ...new Set([...(patchHadLegacy ? ['legacyFields'] : []), ...strippedPaths]),
          ];
          pushIgnored(existing.id, existing.name, ignoredPaths);
          const appliedPaths =
            ignoredPaths.length > 0
              ? check.allowedPaths.filter(
                  (p) =>
                    !ignoredPaths.some(
                      (ig) => p === ig || p.startsWith(`${ig}.`) || p.startsWith(`${ig}[`),
                    ),
                )
              : check.allowedPaths;
          const nextSup =
            appliedPaths.length > 0
              ? buildFieldUpdateAiSupplement(existing, appliedPaths, actor, options, timestamp)
              : existing.aiSupplement;
          cards[idx] = {
            ...(parsedUpdate.success ? parsedUpdate.data : mergedRaw),
            ...(nextSup !== undefined ? { aiSupplement: nextSup } : {}),
          } as AssetCard;
          break;
        }
        if (existing.aiSupplement?.pendingReview && existing.aiSupplement.kind === 'field_update') {
          const editedSet = new Set(check.allowedPaths);
          const remaining = (existing.aiSupplement.updatedPaths ?? []).filter(
            (p) => !editedSet.has(p),
          );
          mergedRaw = {
            ...mergedRaw,
            aiSupplement:
              remaining.length === 0
                ? {
                    ...existing.aiSupplement,
                    pendingReview: false,
                    updatedPaths: [],
                    previousSnapshot: undefined,
                  }
                : { ...existing.aiSupplement, updatedPaths: remaining },
          };
        }
        cards[idx] = preserveTypedLegacyFields(mergedRaw, assetCardSchema) as AssetCard;
        break;
      }
      case 'remove_card': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (actor !== 'author_ui' && isAssetCardLocked(existing)) {
          const lockScope = resolveAssetCardLockScope(existing);
          pushBlocked(
            'remove_card',
            existing,
            lockScope,
            ['<card_removal>'],
            `卡片「${existing.name}」（${existing.id}）已加锁（${lockScope}），禁止 AI 删除。`,
          );
          break;
        }
        cards = cards.filter((c) => c.id !== action.cardId);
        break;
      }
      case 'set_card_lock': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (actor === 'story_sync') {
          pushBlocked(
            'set_card_lock',
            existing,
            resolveAssetCardLockScope(existing),
            ['locked'],
            `章节后台同步不允许变更卡片「${existing.name}」的防改锁状态。`,
          );
          break;
        }
        if (actor !== 'author_ui' && isAssetCardLocked(existing)) {
          const currentLockScope = resolveAssetCardLockScope(existing);
          if (!action.locked) {
            pushBlocked(
              'set_card_lock',
              existing,
              currentLockScope,
              ['locked'],
              `卡片「${existing.name}」（${existing.id}）已加锁（${currentLockScope}），禁止 AI（${actor}）解锁；仅允许作者在界面手动解锁。`,
            );
            break;
          }
          if (currentLockScope === 'full_card' && action.lockScope === 'core_identity') {
            pushBlocked(
              'set_card_lock',
              existing,
              currentLockScope,
              ['lockScope'],
              `卡片「${existing.name}」（${existing.id}）已设为整卡冻结（full_card），禁止 AI（${actor}）降级锁范围；仅允许作者在界面手动调整。`,
            );
            break;
          }
        }
        const nextCard = { ...existing } as Record<string, unknown>;
        if (action.locked) {
          nextCard.locked = true;
          nextCard.lockScope = action.lockScope ?? existing.lockScope ?? 'core_identity';
        } else {
          nextCard.locked = false;
          delete nextCard.lockScope;
          if (existing.status === 'locked') {
            nextCard.status = 'active';
          }
        }
        cards[idx] = preserveTypedLegacyFields(nextCard, assetCardSchema) as AssetCard;
        break;
      }
      case 'accept_ai_supplement': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1 || actor === 'story_sync') break;
        const existing = cards[idx];
        if (existing.aiSupplement) {
          const acceptedSup: AssetCardAiSupplement = {
            ...existing.aiSupplement,
            pendingReview: false,
          };
          delete acceptedSup.previousSnapshot;
          cards[idx] = { ...existing, aiSupplement: acceptedSup };
        }
        break;
      }
      case 'revert_ai_supplement': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (!existing.aiSupplement) break;
        if (actor !== 'author_ui') {
          const snapshot = isPlainRecord(existing.aiSupplement.previousSnapshot)
            ? existing.aiSupplement.previousSnapshot
            : {};
          const pathsToRevert = Array.from(
            new Set<string>([
              ...(existing.aiSupplement.updatedPaths ?? []),
              ...Object.keys(snapshot),
            ]),
          );
          if (isAssetCardLocked(existing)) {
            const lockScope = resolveAssetCardLockScope(existing);
            if (existing.aiSupplement.kind === 'new_card') {
              pushBlocked(
                'revert_ai_supplement',
                existing,
                lockScope,
                ['<card_removal>'],
                `卡片「${existing.name}」（${existing.id}）已被作者加锁保护，禁止 AI（${actor}）撤回删除。`,
              );
              break;
            }
            if (lockScope === 'full_card') {
              pushBlocked(
                'revert_ai_supplement',
                existing,
                'full_card',
                pathsToRevert.length > 0 ? pathsToRevert : ['<full_card>'],
                `卡片「${existing.name}」（${existing.id}）已设为整卡冻结（full_card），禁止 AI（${actor}）撤回补充改写卡片。`,
              );
              break;
            }
            const staticPrefixes = PROTECTED_CORE_FIELD_PREFIXES[existing.type] ?? ['name'];
            const customCorePrefixes = collectProtectedCustomDetailPrefixes(
              existing,
              options.cardSchema ?? null,
              true,
            );
            const prefixes =
              customCorePrefixes.length > 0
                ? [...staticPrefixes, ...customCorePrefixes]
                : staticPrefixes;
            const blockedPaths = pathsToRevert.filter((p) => matchesProtectedPrefix(p, prefixes));
            if (blockedPaths.length > 0) {
              pushBlocked(
                'revert_ai_supplement',
                existing,
                'core_identity',
                blockedPaths,
                `卡片「${existing.name}」（${existing.id}）已锁定核心设定（core_identity），禁止 AI（${actor}）撤回受保护字段：${blockedPaths.join(', ')}。`,
              );
              break;
            }
          } else {
            const alwaysProtected = collectProtectedCustomDetailPrefixes(
              existing,
              options.cardSchema ?? null,
              false,
            );
            if (alwaysProtected.length > 0) {
              const blockedAlways = pathsToRevert.filter((p) =>
                matchesProtectedPrefix(p, alwaysProtected),
              );
              if (blockedAlways.length > 0) {
                pushBlocked(
                  'revert_ai_supplement',
                  existing,
                  'full_card',
                  blockedAlways,
                  `卡片「${existing.name}」（${existing.id}）含冻结自定义字段，禁止 AI（${actor}）撤回：${blockedAlways.join(', ')}。`,
                );
                break;
              }
            }
          }
          if (actor === 'story_sync') break;
        }
        const reverted = revertCardAiSupplement(existing);
        if (reverted.kind === 'remove') cards = cards.filter((c) => c.id !== action.cardId);
        else cards[idx] = reverted.card;
        break;
      }
      case 'upsert_evolution_stage': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (
          actor !== 'author_ui' &&
          isAssetCardLocked(existing) &&
          resolveAssetCardLockScope(existing) === 'full_card'
        ) {
          pushBlocked(
            'upsert_evolution_stage',
            existing,
            'full_card',
            ['evolutionStages'],
            `卡片「${existing.name}」（${existing.id}）已整卡冻结（full_card），拒绝 AI 写入阶段演化。`,
          );
          break;
        }
        const prevStages = [...(existing.evolutionStages ?? [])];
        const sIdx = prevStages.findIndex((s) => s.stageId === action.stage.stageId);
        if (
          sIdx >= 0 &&
          actor === 'story_sync' &&
          prevStages[sIdx].source === 'author' &&
          isAssetCardLocked(existing)
        ) {
          pushBlocked(
            'upsert_evolution_stage',
            existing,
            resolveAssetCardLockScope(existing),
            [`evolutionStages.${action.stage.stageId}`],
            `卡片「${existing.name}」的阶段「${action.stage.label}」由作者创建且卡片已锁定，拒绝后台同步覆写。`,
          );
          break;
        }
        if (sIdx >= 0) prevStages[sIdx] = action.stage;
        else prevStages.push(action.stage);
        cards[idx] = { ...existing, evolutionStages: prevStages };
        break;
      }
      case 'remove_evolution_stage': {
        const idx = cards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) break;
        const existing = cards[idx];
        if (
          actor !== 'author_ui' &&
          isAssetCardLocked(existing) &&
          resolveAssetCardLockScope(existing) === 'full_card'
        ) {
          pushBlocked(
            'remove_evolution_stage',
            existing,
            'full_card',
            ['evolutionStages'],
            `卡片「${existing.name}」（${existing.id}）已整卡冻结（full_card），拒绝 AI 删除阶段演化。`,
          );
          break;
        }
        if (existing.evolutionStages) {
          const targetStage = existing.evolutionStages.find((s) => s.stageId === action.stageId);
          if (targetStage && actor === 'story_sync' && targetStage.source === 'author') {
            pushBlocked(
              'remove_evolution_stage',
              existing,
              resolveAssetCardLockScope(existing),
              [`evolutionStages.${action.stageId}`],
              `禁止后台同步删除作者手建阶段「${targetStage.label}」。`,
            );
            break;
          }
          cards[idx] = {
            ...existing,
            evolutionStages: existing.evolutionStages.filter((s) => s.stageId !== action.stageId),
          };
        }
        break;
      }
    }
  }

  return {
    cards,
    blocked,
    stripped,
    hasBlocked: blocked.length > 0,
    ...(ignoredUnknownFields.length > 0 ? { ignoredUnknownFields } : {}),
  };
}

/**
 * 把 bounded actions 投影到当前 asset_cards → 新 full cards。纯函数（无副作用，mirror
 * applySceneGraphActions / applyPromiseActions）。
 *
 * 默认 `actor: 'author_ui'` 与原 2 参数调用 100% 向后兼容；支持可选 `options` 转发至
 * `applyAssetCardActionsWithGuard`。
 */
export function applyAssetCardActions(
  current: AssetCard[],
  actions: AssetCardAction[],
  options?: ApplyAssetCardActionsOptions,
): AssetCard[] {
  return applyAssetCardActionsWithGuard(current, actions, options).cards;
}

// ── Wave 7 M5：S/A/B/C 四级人物自动判定与结构完整度体检纯函数 ──

export type CharacterAssetCard = Extract<AssetCard, { type: 'character' }>;

export interface CharacterAnchorIssue {
  anchorKey: string;
  labelZh: string;
  suggestedFieldPaths: string[];
}

export interface CharacterTierCompletenessResult {
  characterId: string;
  characterName: string;
  tier: CharacterTier;
  complete: boolean;
  requiredCount: number;
  satisfiedCount: number;
  missingAnchors: string[];
  missingAnchorLabelsZh: string[];
  missingDetails: CharacterAnchorIssue[];
}

function hasNonEmptyStr(val: unknown): boolean {
  return typeof val === 'string' && val.trim().length > 0;
}

function hasNonEmptyStrArray(val: unknown): boolean {
  return (
    Array.isArray(val) && val.some((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

function extractCurveCharacterIds(growthCurves?: unknown): Set<string> {
  const ids = new Set<string>();
  if (!growthCurves) return ids;
  if (Array.isArray(growthCurves)) {
    for (const item of growthCurves) {
      if (
        isPlainRecord(item) &&
        hasNonEmptyStr(item.character_id) &&
        typeof item.start_state === 'string'
      ) {
        ids.add((item.character_id as string).trim());
      }
    }
    return ids;
  }
  if (isPlainRecord(growthCurves)) {
    if (hasNonEmptyStr(growthCurves.character_id) && typeof growthCurves.start_state === 'string') {
      ids.add((growthCurves.character_id as string).trim());
      return ids;
    }
    for (const [k, v] of Object.entries(growthCurves)) {
      if (isPlainRecord(v) && typeof v.start_state === 'string') {
        const cid = hasNonEmptyStr(v.character_id) ? (v.character_id as string).trim() : k.trim();
        if (cid) ids.add(cid);
      }
    }
  }
  return ids;
}

const PROTAGONIST_ROLE_MARKERS = ['主角', '男主', '女主', '双主', '第一主角', '核心主角'] as const;

/**
 * 解析角色卡的生效 S/A/B/C 层级：
 * - 显式标注 `card.characterTier` 优先；
 * - 未显式标注时按成长弧绑定、主角标签、`npcAutonomy` / 马甲与 `tier` 确定性回推。
 */
export function resolveEffectiveCharacterTier(
  inputCard: (Pick<CharacterAssetCard, 'id'> & Partial<CharacterAssetCard>) | AssetCard,
  growthCurves?: unknown,
): CharacterTier {
  const card = inputCard as Pick<CharacterAssetCard, 'id'> & Partial<CharacterAssetCard>;
  if (
    card.characterTier === 'S' ||
    card.characterTier === 'A' ||
    card.characterTier === 'B' ||
    card.characterTier === 'C'
  ) {
    return card.characterTier;
  }

  const curveIds = extractCurveCharacterIds(growthCurves);
  if (curveIds.has(card.id)) return 'S';

  const storyFn = card.narrative?.storyFunction?.trim() ?? '';
  const funcRole = card.basics?.functionalRole?.trim() ?? '';
  const tags = Array.isArray(card.tags) ? card.tags : [];
  const isProtagonistMarked = PROTAGONIST_ROLE_MARKERS.some(
    (kw) => storyFn.includes(kw) || funcRole.includes(kw) || tags.some((t) => t.includes(kw)),
  );
  if (isProtagonistMarked) return 'S';

  const hasAutonomy = Boolean(
    card.npcAutonomy &&
      (hasNonEmptyStr(card.npcAutonomy.independentAgenda) ||
        hasNonEmptyStr(card.npcAutonomy.localSuperiority) ||
        hasNonEmptyStr(card.npcAutonomy.resourceCeiling) ||
        hasNonEmptyStr(card.npcAutonomy.flipPrerequisites)),
  );
  const hasMasquerade =
    Array.isArray(card.masqueradeIdentities) && card.masqueradeIdentities.length > 0;
  if (card.tier === 'core' || hasAutonomy || hasMasquerade) {
    return 'A';
  }

  const hasDeepPersona =
    hasNonEmptyStr(card.desireAndBottomline?.coreDesire) ||
    hasNonEmptyStrArray(card.personality?.coreTraits) ||
    hasNonEmptyStr(card.personality?.innerTruth);

  if (card.tier === 'micro') {
    return hasDeepPersona ? 'B' : 'C';
  }

  return hasDeepPersona ? 'A' : 'B';
}

/**
 * 按 S/A/B/C 四级人物建构纪律逐项核查缺失锚点（供写前总阀门与角色工坊 UI 共用）：
 * - `S`：6 大卡片立体锚点 + 独立 `growth_curve`（共 7 项）；
 * - `A`：4 大结构锚点（含防降智独立生存线 `npcAutonomy`）；
 * - `B`：3 项点状功能锚点；
 * - `C`：3 项极简具名龙套要素（姓名 + 功能身份 + 一句特征/立场）。
 */
export function checkCharacterTierCompleteness(
  inputCard: (Pick<CharacterAssetCard, 'id' | 'name'> & Partial<CharacterAssetCard>) | AssetCard,
  growthCurves?: unknown,
): CharacterTierCompletenessResult {
  const card = inputCard as Pick<CharacterAssetCard, 'id' | 'name'> & Partial<CharacterAssetCard>;
  const tier = resolveEffectiveCharacterTier(card, growthCurves);
  const curveIds = extractCurveCharacterIds(growthCurves);
  const checks: Array<{ ok: boolean; issue: CharacterAnchorIssue }> = [];

  if (tier === 'S') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire) &&
          (hasNonEmptyStr(card.desireAndBottomline?.coreFear) ||
            hasNonEmptyStrArray(card.desireAndBottomline?.oocAnchors)),
        issue: {
          anchorKey: 'desire_and_bottomline',
          labelZh: '核心欲望与底线OOC锚点',
          suggestedFieldPaths: [
            'desireAndBottomline.coreDesire',
            'desireAndBottomline.coreFear',
            'desireAndBottomline.oocAnchors',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) &&
          (hasNonEmptyStr(card.personality?.surface) ||
            hasNonEmptyStr(card.personality?.socialMask) ||
            hasNonEmptyStr(card.personality?.innerTruth) ||
            hasNonEmptyStr(card.personality?.personaApproach)),
        issue: {
          anchorKey: 'persona_and_traits',
          labelZh: '立体性格特征与表里反差/人设抓手',
          suggestedFieldPaths: [
            'personality.coreTraits',
            'personality.surface',
            'personality.socialMask',
            'personality.innerTruth',
            'personality.personaApproach',
          ],
        },
      },
      {
        ok: hasNonEmptyStr(card.voice?.speechStyle) || hasNonEmptyStr(card.voice?.behaviorStyle),
        issue: {
          anchorKey: 'voice_signature',
          labelZh: '声纹说话风格与言行习惯',
          suggestedFieldPaths: ['voice.speechStyle', 'voice.behaviorStyle'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.appearance?.attireAndDemeanor) ||
          hasNonEmptyStr(card.appearance?.habitualGesture) ||
          hasNonEmptyStr(card.appearance?.ironicProp) ||
          hasNonEmptyStr(card.appearance?.idleActions?.relaxed) ||
          hasNonEmptyStr(card.appearance?.idleActions?.tenseOrLying) ||
          hasNonEmptyStr(card.appearance?.idleActions?.combatResolve) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'appearance_signature',
          labelZh: '标志外貌神态或第一印象锚点',
          suggestedFieldPaths: [
            'appearance.visualSignature',
            'appearance.attireAndDemeanor',
            'appearance.habitualGesture',
            'appearance.ironicProp',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.abilities?.core) ||
          hasNonEmptyStr(card.abilities?.cost) ||
          hasNonEmptyStrArray(card.background?.keyPastEvents),
        issue: {
          anchorKey: 'abilities_or_backstory',
          labelZh: '能力代价边界或关键过往经历',
          suggestedFieldPaths: ['abilities.core', 'abilities.cost', 'background.keyPastEvents'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.narrative?.coreConflict) ||
          hasNonEmptyStr(card.basics?.functionalRole),
        issue: {
          anchorKey: 'narrative_function',
          labelZh: '叙事功能与核心冲突定位',
          suggestedFieldPaths: [
            'narrative.storyFunction',
            'narrative.coreConflict',
            'basics.functionalRole',
          ],
        },
      },
      {
        ok: curveIds.has(card.id),
        issue: {
          anchorKey: 'growth_curve',
          labelZh: '独立人物成长曲线',
          suggestedFieldPaths: ['growth_curve'],
        },
      },
    );
  } else if (tier === 'A') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.summary),
        issue: {
          anchorKey: 'functional_role',
          labelZh: '八类功能人物定位或角色概要',
          suggestedFieldPaths: ['basics.functionalRole', 'narrative.storyFunction', 'summary'],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.personality?.personaApproach) ||
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire),
        issue: {
          anchorKey: 'core_persona_or_desire',
          labelZh: '鲜明性格特征或核心欲望',
          suggestedFieldPaths: [
            'personality.coreTraits',
            'personality.personaApproach',
            'desireAndBottomline.coreDesire',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.npcAutonomy?.independentAgenda) ||
          hasNonEmptyStr(card.npcAutonomy?.localSuperiority) ||
          hasNonEmptyStr(card.npcAutonomy?.resourceCeiling),
        issue: {
          anchorKey: 'npc_autonomy',
          labelZh: '配角独立生存线与防降智锚点',
          suggestedFieldPaths: [
            'npcAutonomy.independentAgenda',
            'npcAutonomy.localSuperiority',
            'npcAutonomy.resourceCeiling',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.voice?.speechStyle) ||
          hasNonEmptyStr(card.voice?.behaviorStyle) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'distinct_voice_or_visual',
          labelZh: '辨识度声线或标志外貌记忆点',
          suggestedFieldPaths: [
            'voice.speechStyle',
            'appearance.visualSignature',
            'writingCheatSheet.firstImpression',
          ],
        },
      },
    );
  } else if (tier === 'B') {
    checks.push(
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.narrative?.storyFunction) ||
          hasNonEmptyStr(card.basics?.occupation),
        issue: {
          anchorKey: 'functional_role',
          labelZh: '剧情推动功能或身份职业',
          suggestedFieldPaths: [
            'basics.functionalRole',
            'narrative.storyFunction',
            'basics.occupation',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression) ||
          hasNonEmptyStr(card.summary),
        issue: {
          anchorKey: 'point_trait',
          labelZh: '一句话鲜明特征或概要',
          suggestedFieldPaths: ['summary', 'appearance.visualSignature', 'personality.coreTraits'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.desireAndBottomline?.coreDesire) ||
          hasNonEmptyStr(card.narrative?.coreConflict) ||
          hasNonEmptyStr(card.npcAutonomy?.independentAgenda) ||
          hasNonEmptyStr(card.voice?.speechStyle),
        issue: {
          anchorKey: 'stance_or_purpose',
          labelZh: '当前立场或行动目的',
          suggestedFieldPaths: [
            'desireAndBottomline.coreDesire',
            'narrative.coreConflict',
            'npcAutonomy.independentAgenda',
          ],
        },
      },
    );
  } else {
    checks.push(
      {
        ok: hasNonEmptyStr(card.name),
        issue: {
          anchorKey: 'name',
          labelZh: '角色姓名或称谓',
          suggestedFieldPaths: ['name'],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.basics?.functionalRole) ||
          hasNonEmptyStr(card.basics?.occupation) ||
          hasNonEmptyStr(card.narrative?.storyFunction),
        issue: {
          anchorKey: 'functional_identity',
          labelZh: '功能身份定位',
          suggestedFieldPaths: [
            'basics.functionalRole',
            'basics.occupation',
            'narrative.storyFunction',
          ],
        },
      },
      {
        ok:
          hasNonEmptyStr(card.summary) ||
          hasNonEmptyStrArray(card.personality?.coreTraits) ||
          hasNonEmptyStr(card.appearance?.visualSignature) ||
          hasNonEmptyStr(card.writingCheatSheet?.firstImpression),
        issue: {
          anchorKey: 'one_line_trait_stance',
          labelZh: '一句话特征或背景立场',
          suggestedFieldPaths: ['summary', 'appearance.visualSignature'],
        },
      },
    );
  }

  const missingDetails = checks.filter((c) => !c.ok).map((c) => c.issue);
  const satisfiedCount = checks.length - missingDetails.length;
  return {
    characterId: card.id,
    characterName: card.name,
    tier,
    complete: missingDetails.length === 0,
    requiredCount: checks.length,
    satisfiedCount,
    missingAnchors: missingDetails.map((d) => d.anchorKey),
    missingAnchorLabelsZh: missingDetails.map((d) => d.labelZh),
    missingDetails,
  };
}

// ── Relationship Graph 人物关系网 ──

export const relationTypeSchema = z.enum([
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
]);

export const relationshipNodeSchema = z.object({
  id: z.string().min(1),
  assetCardId: z.string().min(1),
  label: z.string(),
  type: assetCardTypeSchema,
  locked: z.boolean().default(false),
  legacyFields: z.array(legacyFieldSchema).optional(),
});

export const EMOTIONAL_OPENNESS_VALUES = ['open', 'guarded', 'ajar', 'closed'] as const;
export const emotionalOpennessSchema = z.enum(EMOTIONAL_OPENNESS_VALUES);
export type EmotionalOpenness = z.infer<typeof emotionalOpennessSchema>;

export const relationshipEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  relationType: relationTypeSchema,
  label: z.string().optional(),
  strength: z.number().min(0).max(10).optional(),
  polarity: z.enum(['positive', 'negative', 'neutral', 'ambivalent']).optional(),
  visibility: z.enum(['public', 'secret', 'one_sided']).optional(),
  emotionalOpenness: emotionalOpennessSchema.optional(),
  actuality: z.enum(['established', 'planned', 'unknown']).optional(),
  direction: z.enum(['directed', 'symmetric', 'unknown']).optional(),
  assertionKind: z.enum(['objective', 'subjective', 'unknown']).optional(),
  perspectiveCardId: z.string().min(1).optional(),
  originalRelationType: z.string().optional(),
  // Provenance is author data, not a qualified SourceRef.
  origins: z.array(z.object({ path: z.string(), value: z.unknown() })).optional(),
  legacyFields: z.array(legacyFieldSchema).optional(),
  sourceRefs: z.array(z.string()).default([]),
  locked: z.boolean().default(false),
});

export const relationshipGraphSchema = z.object({
  nodes: z.array(relationshipNodeSchema).default([]),
  edges: z.array(relationshipEdgeSchema).default([]),
  layout: z.record(z.string(), z.unknown()).optional(),
  legacyFields: z.array(legacyFieldSchema).optional(),
  unresolvedRelations: z
    .array(z.object({ path: z.string(), value: z.unknown(), reason: z.string() }))
    .optional(),
  version: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
});

// Story 6.4 D2：relation 物化（relationIndexer）需 graph type（nodes + edges 结构）。
export type RelationshipGraph = z.infer<typeof relationshipGraphSchema>;

// ── Scene Graph 多线叙事结构 ──
// Story 1.1 (Epic 1 foundation): unified scene-graph skeleton (scenes + edges
// + lines + dual time coordinates) that all downstream narrative state
// (cognition / emotion / info-gap) anchors to. Schema only (codify, LLM
// writable) - no validation logic here; DAG/reachability/topology routing land
// in Story 1.2/1.3. See child3 design §1.1-§1.13 (referenced, not copied).

// Scene node role (child3 §1.4; anchor placement = LLM, high-indegree calc =
// pure code, reserved for 1.2)
export const sceneNodeRoleSchema = z
  .enum([
    'normal',
    'core-anchor', // multi-line convergence, max fan-in
    'secondary-anchor', // 2-3 line junction
    'fork-point', // IF branch fan-out (Story 1.7)
  ])
  .default('normal');

// Presentation order (dual coordinate之一: chapter + position)
export const presentationOrderSchema = z.object({
  chapter: z.number().int().nonnegative(),
  pos: z.number().int().nonnegative(),
});

// 场↔章 M:N 交汇（Story 1.8，§3.8）。span 引用 episode（承载树原子 episode_outlines[].id）；
// 章号从 episode.index 派生（非存储键，charter #1「写作单位=情节弧非章」+ 1.5 flag）。
// pos = 该 span 在该 episode 内的阅读序位（与 presentationOrder.pos 同语义）。多项 = 跨章场。
export const presentationSpanSchema = z.object({
  episodeId: z.string().min(1), // refs episode_outlines[].id
  pos: z.number().int().nonnegative(),
});

export const sceneNodeSchema = z.object({
  id: z.string().min(1),
  timePlanRef: sceneTimePlanRefSchema.optional(),
  lineTags: z.array(z.string().min(1)).default([]), // refs Line.id; one scene may belong to multiple lines
  episodeId: z.string().min(1).optional(), // D1: refs episode_outlines[].id (episode->scene hierarchy)
  storyTime: z.number().int().nonnegative(), // D2: story chronology ordinal (1.3 DAG ordering)
  storyTimeLabel: z.string().optional(), // D2: semantic label (e.g. "day 3 dusk")
  presentationOrder: presentationOrderSchema, // dual coordinate之二: presentation (flashback = misaligned with storyTime, causal graph unchanged)
  // Story 1.8（§3.8 M:N）：跨哪些 episode 发布。缺失 = 单章场 = 1.1 行为（向后兼容，零 migration）。
  // 与 presentationOrder 解耦：presentationOrder = 阅读起始位（排序键，单值，layout readPosition 轴）；
  // presentationSpans = 发布交汇（场跨哪些 episode，M:N，承载树↔因果树）。projector 不自动派生两者
  // 关系（守 applySceneGraphActions 机械 by-id 哲学）；一致性靠 story-planner 约定 + 未来 validation warning。
  // .min(1)（CR-001/007/008）：契约穷尽二态——undefined=单章场 OR ≥1 span=跨章场；空 [] 不属于任何
  // episode（无意义）故拒收，免 LLM/手改产 [] 落第三态 + shallowNodeEqual ?? [] 把 []≡undefined 混淆。
  presentationSpans: z.array(presentationSpanSchema).min(1).optional(),
  role: sceneNodeRoleSchema,
  // Story 1.9（叙事枚举，§3.9/§3.10）：场级语义结构角色。自由值（z.string，非 closed z.enum）+
  // co-located 词表（OUTCOME_TYPE_VOCAB / PACING_ROLE_VOCAB）作先验注入 story-planner，不锁死。
  // 范式判据（ADR-3 / creative-vs-mechanical）：语义型枚举值穷举归 LLM；封闭枚举让纯代码判叙事分类
  // = 假信心门（词库命中→pass/fail）。词表是先验非门禁，可超出（§3.10）。camelCase 跟 SceneNode 约定
  // （多数字段 camelCase；origin_ref 是 1.7 偏差）。optional additive → 零 migration。
  // 下游消费者：brief §4 节奏/§6 剧情点（Epic 4）/ retrieval（Epic 4-10）/ 工作台 UI 补全（Epic 3）。
  outcomeType: z.string().optional(), // 本场结果（达成/惨胜/受挫/反转/无冲突/被动…）
  pacingRole: z.string().optional(), // 张弛角色（铺垫/推进/高潮/喘息/收束…）
  actRef: z.string().min(1).optional(), // D3: reserved A-dimension line/act ref, semantics deferred to 1.2/1.4
  // Story 1.7 (IF branch): branch 拷贝节点指向 canon 源节点 id（CoW origin）。
  // canon 节点缺省 undefined；branch 新增节点（无 canon 对应）亦缺省 → canonDiff 分类 added。
  // additive optional，零 migration（旧 graph 无此字段仍 valid）。
  origin_ref: z.string().min(1).optional(),
  // dogfood R2 批次0（阅读缺失1）：场景人类标题与内容摘要。additive optional 零迁移（同
  // outcomeType/pacingRole/assetRefs 先例）。title = 时间线格/抽屉的人类名（缺省显示 id）；
  // summary = 场景摘要（「由 AI 补全」的落点）。填充语义归 LLM/作者，手编直写（作者主权）。
  // .min(1) 同 id 约定——空串无意义拒收；缺省 undefined = 未命名回退 id / 未写摘要。
  // expected_downstream_consumers: 时间线 SceneCell title??id 显示 + 抽屉编辑表单（批次 A）+
  // AI 摘要补全落点（批次 C）；canonDiff shallowNodeEqual 已纳入比较（scene-graph-analytics）。
  title: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  // Story 3.4（D6）：本场涉及的 asset_card id 列表。scene_graph 是无正文轻量壳（prose 是结构
  // 声明非内容），assetRefs 是「场↔设定」的反向引用锚点——供涟漪诊断（3.4）reverse-ref 缩小
  // 「改了 asset X 影响哪些场」+ 3.7 InsightCard 数据源。与 WorldSubject.sourceCardId
  // （world-state.ts:114）/ relationship_node.assetCardId 同 id 空间（asset_card.id），零转换。
  // additive optional，零 migration（mirror :1508/:1515/:1592 先例）。消费者用 `?? []`。
  // 范式判据（ADR-3）：填充归 LLM——「这场涉及哪些设定卡」是语义判断（哪些角色/地点/道具出场），
  // 非「按字段名机械匹配」。story-planner 产 scene 时填 / scene_graph_update 工具改时填 / 手编填。
  // expected_downstream_consumers: Story 3.4 涟漪 reverse-ref（scenesByAssetRef）+ Story 3.7 InsightCard。
  assetRefs: z.array(z.string().min(1)).optional(),
  // Wave 8B：场级空间转场模式（含 freeform_override / montage_skip / hard_cut / flashback）与显式地点引用（100% additive optional）
  spatialTransition: spatialTransitionSchema.optional(),
  location_refs: z.array(z.string().min(1)).optional(),
  // Wave 19B：L4 场次编剧执行蓝图（自动继承至 .strict() structuralNodeSchema 与 scene_graph_update）
  craftBlueprint: sceneCraftBlueprintSchema.optional(),
});

// Edge types (child3 §1.3 / Story 1.3 §6 边收口): only forward edges that enter the
// causal DAG. CAUSAL + SUSPENSE both feed DAG cycle detection (scene-graph-analytics).
// FORESHADOW → Promise ledger (Epic 6 Story 6.5); REVERSAL / SHARED-MOTIF /
// WORLD-COUPLING → mesh-cohesion edges, defer until mesh lines are actually built (§3.8).
export const sceneEdgeTypeSchema = z.enum([
  'CAUSAL', // forward, enters DAG (1.3 cycle detection)
  'SUSPENSE', // forward, enters DAG (1.3; serves DAG only, unrelated to cliffhanger per §3.9)
]);

export const sceneEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1), // SceneNode.id
  to: z.string().min(1), // SceneNode.id
  type: sceneEdgeTypeSchema,
  // validation (DAG/reachability/mesh mapping) deferred to 1.3
});

// Line track (full field set stored without validation; validation in 1.2/1.3)
export const lineTopologyRoleSchema = z
  .enum([
    'converging', // Type 1 convergence (1.2/1.3 multi-root reachability BFS)
    'parallel-worldview', // Type 2 mesh (1.3 world-event/theme mapping existence)
    'offline', // offline (1.3 exempt from mainline reachability)
    'if-branch', // IF branch (1.7 fork-point self-validation)
    'side', // side story / 番外 (1.7)
  ])
  .default('converging');

export const lineDisplacementSchema = z
  .enum(['none', 'prologue', 'epilogue', 'flashback', 'distant'])
  .default('none');

// Story 1.2 (CR-004): discriminated union 替代 placeholder enum 'hidden-until-X'。
// target 不强约束 ref 类型（SceneNode.id | episodeId | storyTime label）——
// "隐藏直到哪个节点/事件"的语义判断归 LLM，纯代码不强指定 ref schema（1.3+ 视需要收紧）。
export const lineVisibilitySchema = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('open') }),
    z.object({ status: z.literal('hidden-until'), target: z.string().min(1) }),
  ])
  .default({ status: 'open' });

export const lineWeightSchema = z
  .object({
    value: z.number().min(0),
    mode: z.enum(['equal', 'main-sub']).default('equal'), // main-sub: weight parity does not apply
  })
  .optional();

export const plotLineFamilySchema = z.enum([
  'continuous', // 持续线（4 子型）
  'prerequisite', // 前提线（5 子型）
  'delayed', // 延时线（5 子型）
  'foreshadowing', // 伏笔线（3 子型）
  'pacing_side', // 节奏支线（5 子型）
]);
export type PlotLineFamily = z.infer<typeof plotLineFamilySchema>;

export const lineWeavingModeSchema = z.enum([
  'interleaved', // 穿插法
  'progressive', // 递进法
  'fused', // 融合法
]);
export type LineWeavingMode = z.infer<typeof lineWeavingModeSchema>;

export const sceneLineSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  topology_role: lineTopologyRoleSchema,
  // Story 1.9（叙事枚举，§3.9/§3.10）：线级叙事单元 + 收束契约（MICE）。自由值（z.string，非 closed
  // z.enum）+ co-located 词表（MICE_TYPE_VOCAB）作先验注入 story-planner，不锁死。snake_case 跟 Line
  // 约定（**非** miceType，interface-contracts 规则3 后加让步 + 1.2 phase_ref 先例）。
  // 正交区分（同一线两维度）：topology_role = 拓扑型（机械，封闭 enum，驱动 LINE_VALIDATION_PROFILE
  // 路由）vs mice_type = 叙事单元型（语义，开放 + 词表）。一机械一语义不冲突。
  // 范式判据（ADR-3 / creative-vs-mechanical）：语义型枚举值穷举归 LLM；词表是先验非门禁（§3.10）。
  // MICE 是线级收束契约（场属于线，场非叙事单元）——故挂 Line 而非 SceneNode（design D2）。
  // optional additive → 零 migration。下游：brief §6 关键剧情点（Epic 4）/ 收束检查（Epic 6 创作
  // 完整性）/ 工作台 UI（Epic 3）。
  mice_type: z.string().optional(), // 线叙事单元（世界/观念/角色/事件 + 收束契约）
  // Wave 7 M10（《写作思维原理》五族二十二子型剧情线）：网文功能分类与主线前提反哺目标节点。
  line_function: z.string().optional(),
  supplies_prerequisite_for: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
  // Wave 8 V3（五族 22 子型正交剧情线引擎）：与 mice_type / topology_role 100% 正交共存，全部 additive optional。
  line_family: plotLineFamilySchema.optional(),
  cadence_chapters: z.number().int().positive().optional(),
  weaving_mode: lineWeavingModeSchema.optional(),
  payoff_prerequisite_for_units: z.array(z.string().min(1)).optional(),
  freeform_override: z.boolean().optional(),
  intentional_variance_reason: z.string().optional(),
  thread_ref: z.string().min(1).optional(), // thread anchor (asset_ref); absent = floating line warning (1.2)
  weight: lineWeightSchema, // weight parity (1.2 warning)
  worldEventRef: z.string().min(1).optional(), // Type 2 validation anchor (1.3)
  themeRef: z.string().min(1).optional(), // Type 2 validation anchor (1.3)
  displacement: lineDisplacementSchema,
  visibility: lineVisibilitySchema,
  convergence_target: z.string().min(1).optional(), // Type 1 convergence target anchor_ref (1.3 BFS)
  phase_ref: z.string().min(1).optional(), // Story 1.2 Thread model: ref outline_v2.phases[].id (§3.8). snake_case 跟随既有 thread_ref 约定（interface-contracts 规则3 后加让步）。
  is_main_thread: z.boolean().optional(), // Story 1.2 Thread model: 主线定义阶段、其他线跨阶段（§3.8，语义校验推 1.3）
  story_time_span: z
    .object({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    })
    .optional(),
});

// Story 1.3 (§5 art-mode override): per-check 豁免记录，与 fieldMetadata.locked 正交
// （locked = AI 不擅改字段；art_overrides = 忽略某项校验）。零 migration（optional default []）。
// validateSceneGraph 读 art_overrides → 命中的 issue 降级为 info（不 block、仍可见）。
export const sceneArtOverrideSchema = z.object({
  check: z.string().min(1), // issue code 被豁免，如 'causal-cycle'
  scope: z.string().optional(), // 可选：限定到某 node/edge/line id；缺省 = 该 check 全豁免
  reason: z.string().optional(), // 人写的理由（Type3 林奇式故意打破因果留痕）
});

export const sceneGraphSchema = z
  .object({
    narrativeTime: sceneNarrativeTimeSchema.optional(),
    nodes: z.array(sceneNodeSchema).default([]),
    edges: z.array(sceneEdgeSchema).default([]),
    lines: z.array(sceneLineSchema).default([]),
    art_overrides: z.array(sceneArtOverrideSchema).default([]),
    version: z.number().int().nonnegative().default(0),
    updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'), // aligns with relationshipGraphSchema/promiseRegistrySchema
  })
  .superRefine((graph, ctx) => {
    for (const message of sceneTimeReferenceIssues(graph))
      ctx.addIssue({ code: 'custom', message, path: ['narrativeTime'] });
  });

export type SceneNode = z.infer<typeof sceneNodeSchema>;
export type SceneEdge = z.infer<typeof sceneEdgeSchema>;
export type SceneLine = z.infer<typeof sceneLineSchema>;
export type SceneGraph = z.infer<typeof sceneGraphSchema>;
export type SceneArtOverride = z.infer<typeof sceneArtOverrideSchema>;
export type SceneNodeRole = z.infer<typeof sceneNodeRoleSchema>;
export type PresentationSpan = z.infer<typeof presentationSpanSchema>;
export type LineTopologyRole = z.infer<typeof lineTopologyRoleSchema>;
export type LineVisibility = z.infer<typeof lineVisibilitySchema>;
export type MajorTurningPoint = z.infer<typeof majorTurningPointSchema>;
export type MajorTurningPointType = z.infer<typeof majorTurningPointTypeSchema>;

// ── Story 1.3 edit-path: bounded action enum for scene_graph_update tool ──
// design §1.2 / D3. 多线图大，全量替换（outline_update 式）易丢作者手改；bounded 操作
// 可逐条 review + 可逆（§3.8「write 是 action 枚举有界操作，不摸原始图」）。LLM 提议
// actions；shell handler 经 applySceneGraphActions（scene-graph-analytics.ts）投影成完整
// graph 进 field_patch（action:'set'，data=完整 graph），与 outline_update 同形，UI
// patch-review 不变。8 ops：scene/line 各 add/update/remove + edge add/remove（edge 无
// update——边是扁平 {from,to,type}，改它 = remove+add）。
const sceneNodeActionPayloadSchema = z
  .object(patchShapeOf(sceneNodeSchema.shape))
  .required({ id: true })
  .extend({
    /** Single-line alias accepted on scene actions and normalized into `lineTags` during projection. */
    lineId: z.string().min(1).optional(),
  });
const sceneNodeUpdatePatchSchema = z.object(patchShapeOf(sceneNodeSchema.shape)).extend({
  /** Single-line alias accepted on update_scene patch and normalized into `lineTags` during projection. */
  lineId: z.string().min(1).optional(),
});

export const sceneGraphActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_scene'), scene: sceneNodeActionPayloadSchema }),
  z.object({
    op: z.literal('update_scene'),
    scene: sceneNodeActionPayloadSchema,
    patch: sceneNodeUpdatePatchSchema.optional(),
  }),
  z.object({ op: z.literal('remove_scene'), id: z.string().min(1) }),
  z.object({
    op: z.literal('add_edge'),
    edge: z.object(patchShapeOf(sceneEdgeSchema.shape)).required({ id: true }),
  }),
  z.object({ op: z.literal('remove_edge'), id: z.string().min(1) }),
  z.object({
    op: z.literal('add_line'),
    line: z.object(patchShapeOf(sceneLineSchema.shape)).required({ id: true, name: true }),
  }),
  z.object({
    op: z.literal('update_line'),
    line: z.object(patchShapeOf(sceneLineSchema.shape)).required({ id: true }),
  }),
  z.object({ op: z.literal('remove_line'), id: z.string().min(1) }),
  // Story 1.7 (IF branch): fork-point 图操作 intent（在哪 fork + 新 branch 名）。
  // 下游拷贝集计算归纯代码 expander expandForkBranch（AGENT-001：图遍历非语义判断），
  // expander 输出 add_line/add_scene(带 origin_ref)/add_edge 批次喂 applySceneGraphActions
  // （projector 保持机械 by-id，design §6 trade-off：expander 独立 vs 入 projector 选独立）。
  // expected_downstream_consumers: 同人-1（IF 结构深化 E1 S.1.7）。
  // wiring（handler 调 expandForkBranch）随 fork UI/agent 流落地另接，1.7 仅落 schema + expander。
  z.object({
    op: z.literal('fork_branch'),
    fork_from_scene_id: z.string().min(1), // canon fork-point（须 role:'fork-point'，在 is_main_thread 线）
    branch_line_id: z.string().min(1), // 新 if-branch Line id
    branch_line_name: z.string().min(1).optional(),
  }),
]);

export type SceneGraphAction = z.infer<typeof sceneGraphActionSchema>;
