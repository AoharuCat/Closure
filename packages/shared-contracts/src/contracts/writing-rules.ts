import { z } from 'zod';
import {
  sexContentLevelSchema,
  violenceContentLevelSchema,
  type SexContentLevel,
  type ViolenceContentLevel,
} from './contentRating';
import { proseScaleCalibrationSchema } from './screenwritingBlueprint';
import {
  conditionalFeedbackRulesListSchema,
  ephemeralRevisionNoteSchema,
} from './conditional-feedback';
export const sexualRatingTierSchema = sexContentLevelSchema;
export type SexualRatingTier = SexContentLevel;
export const violenceRatingTierSchema = violenceContentLevelSchema;
export type ViolenceRatingTier = ViolenceContentLevel;

export const ratingCeilingPairSchema = z.object({
  sex: sexContentLevelSchema.default('S2'),
  violence: violenceContentLevelSchema.default('V2'),
});
export type RatingCeilingPair = z.infer<typeof ratingCeilingPairSchema>;

// ── 1. 全书尺度三模式底座（BookDistributionProfile）──

export const BOOK_DISTRIBUTION_PROFILES = [
  'public_serialized', // 大众平台合规连载（默认上限 S2 + 合规福利五法 + 机审红线预检 + 过审急救）
  'dual_track_hybrid', // 主线合规发布 + 12.5 内部番外单章解限（防回流脱敏墙 + 公开导出防误发锁）
  'adult_native_r18', // 纯 R18 整书原生创作（全书默认 S4 + 记忆 100% 贯通 + 自适应 R18 深度场景引擎）
] as const;

export const bookDistributionProfileSchema = z.enum(BOOK_DISTRIBUTION_PROFILES);
export type BookDistributionProfile = z.infer<typeof bookDistributionProfileSchema>;
export const STYLE_STAGE_SLOTS = [
  'opening', // ① 开局切入风格（总纲开篇与前 3 章策划/写手）
  'arcTree', // ② 卷纲推进风格（story-planner / episode-planner）
  'chapterTitle', // ③ 章节起名风格（episode-planner / draft-writer）
  'proseNarrative', // ④ 正文叙事文笔（draft-writer，与 settings/style.md 互补）
  'polishRevision', // ⑤ 精修润色刀法（revision-optimizer）
] as const;

export const styleStageSlotSchema = z.enum(STYLE_STAGE_SLOTS);
export type StyleStageSlot = z.infer<typeof styleStageSlotSchema>;
export const whiteBoxStyleCardSchema = z.object({
  cardId: z.string().min(1),
  slot: styleStageSlotSchema,
  label: z.string().min(1),
  sourceSuiteId: z.string().min(1).optional(),
  isAdultR18Only: z.boolean().default(false),
  actionDirectives: z.array(z.string().min(1)).min(1).max(8),
  antiPatterns: z.array(z.string().min(1)).default([]),
  userCustomized: z.boolean().default(false),
});
export type WhiteBoxStyleCard = z.infer<typeof whiteBoxStyleCardSchema>;

export const fiveStageStyleConfigSchema = z.object({
  opening: whiteBoxStyleCardSchema.optional(),
  arcTree: whiteBoxStyleCardSchema.optional(),
  chapterTitle: whiteBoxStyleCardSchema.optional(),
  proseNarrative: whiteBoxStyleCardSchema.optional(),
  polishRevision: whiteBoxStyleCardSchema.optional(),
});
export type FiveStageStyleConfig = z.infer<typeof fiveStageStyleConfigSchema>;

// ── 3. 三级按卷章节标题策略（ChapterTitlePolicy & VolumeChapterTitleRule）──

export const TITLE_ANTI_CLONE_MODES = [
  'diverse_hooks', // 自由句式错开模式：近 N 章强制错开句式结构防顺拐
  'fixed_pattern_vary_core', // 固定排式·词核轮换模式：锁死本卷排式外壳，轮换核心意象词防复读
] as const;

export const titleAntiCloneModeSchema = z.enum(TITLE_ANTI_CLONE_MODES);
export type TitleAntiCloneMode = z.infer<typeof titleAntiCloneModeSchema>;

export const DEFAULT_BANNED_TITLE_PATTERNS = [
  '暗流涌动',
  '命运的齿轮',
  '暴风雨前',
  '新的开始',
  '新的征程',
  '未知的挑战',
  '宿命的对决',
  '悄然改变',
  '山雨欲来',
  '迷雾重重',
  '余波未平',
  '初露锋芒',
  '一触即发',
  '风暴前夕',
  '觉醒之时',
  // 新一代高频 AI 味与冷僻物账单拼盘黑名单
  '半盏冷茶',
  '失温临界',
  '雾银刻度',
  '违约金',
  '停表',
  '借寿红账',
  '命运交响',
  '停摆的指针',
  '未寄出的信',
  '潮湿的秘密',
] as const;

export const chapterTitleGeneralChecksSchema = z.object({
  enforceLengthRange: z.boolean().default(true),
  minChars: z.number().int().min(1).max(40).default(2),
  maxChars: z.number().int().min(2).max(60).default(24),
  banEmDashAndColonSubtitles: z.boolean().default(true),
  banEmDash: z.boolean().default(true),
  banColon: z.boolean().default(true),
  antiSpoilerLock: z.boolean().default(true),
  requireConcreteAnchor: z.boolean().default(false),
  useBannedTitlePatterns: z.boolean().default(true),
});
export type ChapterTitleGeneralChecks = z.infer<typeof chapterTitleGeneralChecksSchema>;

export const chapterTitleGeneralChecksOverrideSchema = z.object({
  enforceLengthRange: z.boolean().optional(),
  banEmDashAndColonSubtitles: z.boolean().optional(),
  banEmDash: z.boolean().optional(),
  banColon: z.boolean().optional(),
  antiSpoilerLock: z.boolean().optional(),
  requireConcreteAnchor: z.boolean().optional(),
  useBannedTitlePatterns: z.boolean().optional(),
});
export type ChapterTitleGeneralChecksOverride = z.infer<
  typeof chapterTitleGeneralChecksOverrideSchema
>;

export const volumeChapterTitleRuleSchema = z.object({
  phaseId: z.string().min(1).optional(),
  volumeLabelSnapshot: z.string().optional(),
  enabled: z.boolean().default(true),
  presetCardId: z.string().min(1).optional(),
  minChars: z.number().int().min(1).max(40).optional(),
  maxChars: z.number().int().min(2).max(60).optional(),
  customRulePrompt: z.string().max(500).optional(),
  exampleTitles: z.array(z.string().min(1).max(60)).max(5).default([]),
  antiCloneMode: titleAntiCloneModeSchema.default('diverse_hooks'),
  overrideGeneralChecks: chapterTitleGeneralChecksOverrideSchema.optional(),
});
export type VolumeChapterTitleRule = z.infer<typeof volumeChapterTitleRuleSchema>;

export const chapterTitlePolicySchema = z.object({
  enabled: z.boolean().default(true),
  generalChecks: chapterTitleGeneralChecksSchema.default({
    enforceLengthRange: true,
    minChars: 2,
    maxChars: 24,
    banEmDashAndColonSubtitles: true,
    banEmDash: true,
    banColon: true,
    antiSpoilerLock: true,
    requireConcreteAnchor: false,
    useBannedTitlePatterns: true,
  }),
  recentTitlesAntiCloneWindow: z.number().int().min(0).max(10).default(5),
  candidateCount: z.number().int().min(1).max(5).default(3),
  bannedTitlePatterns: z.array(z.string().min(1)).default([...DEFAULT_BANNED_TITLE_PATTERNS]),
  defaultRule: volumeChapterTitleRuleSchema.optional(),
  volumeOverrides: z.record(z.string(), volumeChapterTitleRuleSchema).default({}),
});
export type ChapterTitlePolicy = z.infer<typeof chapterTitlePolicySchema>;

export type TitleAutoExemption =
  | 'banEmDash'
  | 'banColon'
  | 'banEmDashAndColonSubtitles'
  | 'requireConcreteAnchor'
  | 'lengthRangeWidened';

export interface ResolvedVolumeChapterTitleRule {
  enabled: boolean;
  source: 'volume_override' | 'book_default' | 'general_baseline';
  matchedPhaseId?: string;
  presetCardId?: string;
  customRulePrompt?: string;
  exampleTitles: string[];
  antiCloneMode: TitleAntiCloneMode;
  recentTitlesAntiCloneWindow: number;
  candidateCount: number;
  enforceLengthRange: boolean;
  minChars: number;
  maxChars: number;
  banEmDashAndColonSubtitles: boolean;
  banEmDash: boolean;
  banColon: boolean;
  requireConcreteAnchor: boolean;
  antiSpoilerLock: boolean;
  useBannedTitlePatterns: boolean;
  bannedTitlePatterns: string[];
  autoExemptions: TitleAutoExemption[];
}

const EM_DASH_PATTERN = /——|--|—/;
const COLON_PATTERN = /[：:]/;
const FOREIGN_TITLE_PATTERN = /[A-Za-z]{2,}/;
const METAPHOR_RULE_PATTERN = /隐喻|抽象|意象|命题|英文|外语|双语/i;

function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * 解析当前分卷（`phaseId`）最终生效的章节标题规则：
 * 1. 按「分卷专属规律 -> 全书默认规律 -> 通用底线」三级继承；
 * 2. 当自定义描述或示范样题（如 `沉沦——The Revolution`、`序幕：灰烬`）显式含破折号 `——` 或冒号 `：/:` 时，
 *    自动豁免对应通用标点禁令（除非 `overrideGeneralChecks` 显式硬锁为 `true`）；
 * 3. 当样题含外文命题或隐喻排式时，自动豁免具象物锚点限制并自适应放宽字数上限。
 */
export function resolveEffectiveVolumeTitleRule(
  policyInput: z.input<typeof chapterTitlePolicySchema> | null | undefined,
  phaseId?: string | null,
): ResolvedVolumeChapterTitleRule {
  const policy = chapterTitlePolicySchema.parse(policyInput ?? {});
  const general = policy.generalChecks;

  const trimmedPhaseId = typeof phaseId === 'string' ? phaseId.trim() : '';
  let activeRule: VolumeChapterTitleRule | undefined;
  let source: ResolvedVolumeChapterTitleRule['source'] = 'general_baseline';
  let matchedPhaseId: string | undefined;

  if (trimmedPhaseId) {
    const direct = policy.volumeOverrides[trimmedPhaseId];
    if (direct && direct.enabled !== false) {
      activeRule = direct;
      source = 'volume_override';
      matchedPhaseId = trimmedPhaseId;
    } else {
      for (const [key, candidate] of Object.entries(policy.volumeOverrides)) {
        if (candidate.enabled !== false && candidate.phaseId === trimmedPhaseId) {
          activeRule = candidate;
          source = 'volume_override';
          matchedPhaseId = candidate.phaseId ?? key;
          break;
        }
      }
    }
  }

  if (!activeRule && policy.defaultRule && policy.defaultRule.enabled !== false) {
    activeRule = policy.defaultRule;
    source = 'book_default';
  }

  const exampleTitles = activeRule?.exampleTitles ?? [];
  const customPrompt = activeRule?.customRulePrompt?.trim() || undefined;
  const combinedSamples = [customPrompt ?? '', ...exampleTitles];

  const detectsEmDash =
    combinedSamples.some((sample) => EM_DASH_PATTERN.test(sample)) ||
    Boolean(customPrompt && /破折号/.test(customPrompt));
  const detectsColon =
    exampleTitles.some((sample) => COLON_PATTERN.test(sample)) ||
    Boolean(customPrompt && (/冒号/.test(customPrompt) || /副标题.*[：:]/.test(customPrompt)));
  const detectsForeignOrMetaphor =
    exampleTitles.some((sample) => FOREIGN_TITLE_PATTERN.test(sample)) ||
    Boolean(
      customPrompt &&
        (FOREIGN_TITLE_PATTERN.test(customPrompt) || METAPHOR_RULE_PATTERN.test(customPrompt)),
    );

  const overrides = activeRule?.overrideGeneralChecks;
  const autoExemptions: TitleAutoExemption[] = [];

  const explicitCombinedPunct = overrides?.banEmDashAndColonSubtitles;

  let banEmDash =
    overrides?.banEmDash ??
    explicitCombinedPunct ??
    (general.banEmDash && general.banEmDashAndColonSubtitles);
  if (
    overrides?.banEmDash === undefined &&
    explicitCombinedPunct === undefined &&
    detectsEmDash &&
    banEmDash
  ) {
    banEmDash = false;
    autoExemptions.push('banEmDash');
  }

  let banColon =
    overrides?.banColon ??
    explicitCombinedPunct ??
    (general.banColon && general.banEmDashAndColonSubtitles);
  if (
    overrides?.banColon === undefined &&
    explicitCombinedPunct === undefined &&
    detectsColon &&
    banColon
  ) {
    banColon = false;
    autoExemptions.push('banColon');
  }

  let banEmDashAndColonSubtitles: boolean;
  if (explicitCombinedPunct !== undefined) {
    banEmDashAndColonSubtitles = explicitCombinedPunct;
  } else if (detectsEmDash || detectsColon) {
    banEmDashAndColonSubtitles = false;
    if (general.banEmDashAndColonSubtitles) {
      autoExemptions.push('banEmDashAndColonSubtitles');
    }
  } else {
    banEmDashAndColonSubtitles = general.banEmDashAndColonSubtitles && banEmDash && banColon;
  }

  let requireConcreteAnchor = overrides?.requireConcreteAnchor ?? general.requireConcreteAnchor;
  if (
    overrides?.requireConcreteAnchor === undefined &&
    detectsForeignOrMetaphor &&
    requireConcreteAnchor
  ) {
    requireConcreteAnchor = false;
    autoExemptions.push('requireConcreteAnchor');
  }

  const exampleLengths = exampleTitles.map(codePointLength);
  const minExampleLen = exampleLengths.length > 0 ? Math.min(...exampleLengths) : undefined;
  const maxExampleLen = exampleLengths.length > 0 ? Math.max(...exampleLengths) : undefined;

  let minChars = activeRule?.minChars ?? general.minChars;
  if (
    activeRule?.minChars === undefined &&
    minExampleLen !== undefined &&
    minExampleLen < minChars
  ) {
    minChars = Math.max(1, minExampleLen);
  }

  let maxChars = activeRule?.maxChars ?? general.maxChars;
  if (activeRule?.maxChars === undefined) {
    const needsWiderCeiling =
      detectsEmDash ||
      detectsColon ||
      detectsForeignOrMetaphor ||
      (maxExampleLen !== undefined && maxExampleLen > maxChars);
    if (needsWiderCeiling) {
      const targetMax = Math.min(60, Math.max(maxChars, (maxExampleLen ?? maxChars) + 8, 28));
      if (targetMax > maxChars) {
        maxChars = targetMax;
        autoExemptions.push('lengthRangeWidened');
      }
    }
  }
  if (maxChars < minChars) {
    maxChars = Math.min(60, Math.max(minChars + 1, 2));
  }

  return {
    enabled: policy.enabled,
    source,
    ...(matchedPhaseId !== undefined ? { matchedPhaseId } : {}),
    ...(activeRule?.presetCardId !== undefined ? { presetCardId: activeRule.presetCardId } : {}),
    ...(customPrompt !== undefined ? { customRulePrompt: customPrompt } : {}),
    exampleTitles: [...exampleTitles],
    antiCloneMode: activeRule?.antiCloneMode ?? 'diverse_hooks',
    recentTitlesAntiCloneWindow: policy.recentTitlesAntiCloneWindow,
    candidateCount: policy.candidateCount,
    enforceLengthRange: overrides?.enforceLengthRange ?? general.enforceLengthRange,
    minChars,
    maxChars,
    banEmDashAndColonSubtitles,
    banEmDash,
    banColon,
    requireConcreteAnchor,
    antiSpoilerLock: overrides?.antiSpoilerLock ?? general.antiSpoilerLock,
    useBannedTitlePatterns: overrides?.useBannedTitlePatterns ?? general.useBannedTitlePatterns,
    bannedTitlePatterns: [...policy.bannedTitlePatterns],
    autoExemptions,
  };
}

// ── 4. D1–D8 镜头与叙事纪律（CameraDisciplineConfig）──

export const povDisciplineModeSchema = z.enum([
  'first_person_limited',
  'third_person_single',
  'third_person_flexible_foil',
  'third_person_rotating',
  'omniscient_observer',
  'second_person_immersive',
]);
export type PovDisciplineMode = z.infer<typeof povDisciplineModeSchema>;

export const cameraDistanceTierSchema = z.enum([
  'wide_dispatch',
  'medium_natural',
  'close_somatic',
]);
export type CameraDistanceTier = z.infer<typeof cameraDistanceTierSchema>;

export const mindIntrospectionModeSchema = z.enum([
  'strict_behavior_blackbox',
  'anchor_introspection_only',
  'tactical_foil_glimpse',
  'marked_inner_monologue',
]);
export type MindIntrospectionMode = z.infer<typeof mindIntrospectionModeSchema>;

export const pacingEventSpeedSchema = z.enum(['slow_linger', 'steady_advance', 'rapid_dense']);
export type PacingEventSpeed = z.infer<typeof pacingEventSpeedSchema>;

export const pacingExpansionModeSchema = z.enum([
  'lean_whitespace',
  'standard_unfold',
  'rich_elaboration',
]);
export type PacingExpansionMode = z.infer<typeof pacingExpansionModeSchema>;

export const chapterEndingDisciplineSchema = z.enum([
  'concrete_image_freeze',
  'cliffhanger_cut',
  'natural_cadence',
]);
export type ChapterEndingDiscipline = z.infer<typeof chapterEndingDisciplineSchema>;

export const dialogueRatioTierSchema = z.enum([
  'sparse',
  'balanced',
  'dialogue_driven',
  'pure_dialogue_stage',
]);
export type DialogueRatioTier = z.infer<typeof dialogueRatioTierSchema>;

export const registerPurityModeSchema = z.enum([
  'modern_clean',
  'ancient_vernacular',
  'light_acg',
  'unconstrained',
]);
export type RegisterPurityMode = z.infer<typeof registerPurityModeSchema>;

export const baseStylePackIdSchema = z.enum([
  'cold_sketch',
  'web_momentum',
  'cinematic_tension',
  'light_ensemble',
  'classical_vernacular',
]);
export type BaseStylePackId = z.infer<typeof baseStylePackIdSchema>;

export const contextualIntimacyPackSchema = z.enum([
  'platform_safe_edge',
  'natural_plain',
  'sensory_literary',
  'raw_direct',
]);
export type ContextualIntimacyPack = z.infer<typeof contextualIntimacyPackSchema>;

export const DEFAULT_ENABLED_SLOP_FAMILIES = [
  'pie_chart_expression',
  'industrial_cologne',
  'somatic_cliche',
  'cheap_voice_eyes',
  'predator_territory',
  'pseudo_medical_finance',
] as const;

export const cameraDisciplineConfigSchema = z.object({
  // D1 视角视距
  pov: z
    .object({
      mode: povDisciplineModeSchema.default('third_person_single'),
      cameraDistance: cameraDistanceTierSchema.default('medium_natural'),
      hardLockForAutoRevise: z.boolean().default(true),
    })
    .default({
      mode: 'third_person_single',
      cameraDistance: 'medium_natural',
      hardLockForAutoRevise: true,
    }),
  // D2 心理黑箱与认知边界
  mind: z
    .object({
      introspectionMode: mindIntrospectionModeSchema.default('anchor_introspection_only'),
      epistemicBoundaryLock: z.boolean().default(true),
      relationshipMilestoneLock: z.boolean().default(true),
    })
    .default({
      introspectionMode: 'anchor_introspection_only',
      epistemicBoundaryLock: true,
      relationshipMilestoneLock: true,
    }),
  // D3 事件推进 × 展开 × 定格收尾
  pacing: z
    .object({
      eventSpeed: pacingEventSpeedSchema.default('steady_advance'),
      expansion: pacingExpansionModeSchema.default('standard_unfold'),
      endingDiscipline: chapterEndingDisciplineSchema.default('concrete_image_freeze'),
    })
    .default({
      eventSpeed: 'steady_advance',
      expansion: 'standard_unfold',
      endingDiscipline: 'concrete_image_freeze',
    }),
  // D4 对白密度与遮名辨人
  dialogue: z
    .object({
      dialogueRatioTier: dialogueRatioTierSchema.default('balanced'),
      distinctVoiceTest: z.boolean().default(true),
      banNarrativeEmDash: z.boolean().default(false),
      restraintModalParticles: z.boolean().default(true),
    })
    .default({
      dialogueRatioTier: 'balanced',
      distinctVoiceTest: true,
      banNarrativeEmDash: false,
      restraintModalParticles: true,
    }),
  // D5 日常落地与刚体运动学
  grounding: z
    .object({
      mundaneAdaptability: z.boolean().default(true),
      banProfileStatReciting: z.boolean().default(true),
      somaticMicroActionChain: z.boolean().default(true),
      rigidBodyKinematicsLock: z.boolean().default(true),
    })
    .default({
      mundaneAdaptability: true,
      banProfileStatReciting: true,
      somaticMicroActionChain: true,
      rigidBodyKinematicsLock: true,
    }),
  // D6 修辞去油与语体纯度
  rhetoric: z
    .object({
      structuralRewriteOverSynonym: z.boolean().default(true),
      banReportAndFinanceMetaphor: z.boolean().default(true),
      modifierAusterity: z.boolean().default(true),
      inSceneMetaphorQuota: z.number().int().min(0).max(10).default(2),
      registerPurityMode: registerPurityModeSchema.default('modern_clean'),
      enabledSlopFamilies: z.array(z.string().min(1)).default([...DEFAULT_ENABLED_SLOP_FAMILIES]),
      projectCustomLexicon: z.array(z.string().min(1)).default([]),
      crossChapterRepetitionWindow: z.number().int().min(0).max(10).default(3),
    })
    .default({
      structuralRewriteOverSynonym: true,
      banReportAndFinanceMetaphor: true,
      modifierAusterity: true,
      inSceneMetaphorQuota: 2,
      registerPurityMode: 'modern_clean',
      enabledSlopFamilies: [...DEFAULT_ENABLED_SLOP_FAMILIES],
      projectCustomLexicon: [],
      crossChapterRepetitionWindow: 3,
    }),
  // D7 量化基底包 × 局部语境子包
  contextualSubPacks: z
    .object({
      baseStylePack: baseStylePackIdSchema.default('web_momentum'),
      combatChoreography: z.boolean().default(true),
      suspenseSensory: z.boolean().default(false),
      mundaneFireworks: z.boolean().default(true),
      intimacyWelfare: contextualIntimacyPackSchema.default('platform_safe_edge'),
    })
    .default({
      baseStylePack: 'web_momentum',
      combatChoreography: true,
      suspenseSensory: false,
      mundaneFireworks: true,
      intimacyWelfare: 'platform_safe_edge',
    }),
  // D8 行前自检与跨章防顺拐
  preflight: z
    .object({
      pairedPhase1SelfCheck: z.boolean().default(true),
      crossChapterCadenceAntiClone: z.boolean().default(true),
      forbidPrematureFullDraftInThink: z.boolean().default(true),
    })
    .default({
      pairedPhase1SelfCheck: true,
      crossChapterCadenceAntiClone: true,
      forbidPrematureFullDraftInThink: true,
    }),
});
export type CameraDisciplineConfig = z.infer<typeof cameraDisciplineConfigSchema>;

export interface GenreAdaptiveCameraDefaults {
  povMode: PovDisciplineMode;
  introspectionMode: MindIntrospectionMode;
  endingDiscipline: ChapterEndingDiscipline;
}

const STRICT_BLACKBOX_MYSTERY_TAG_KEYWORDS = [
  '刑侦',
  '本格推理',
  '硬核推理',
  '冷硬悬疑',
  '规则怪谈',
  '密室逃脱',
  '克苏鲁',
] as const;

const CLIFFHANGER_HIGH_TENSION_TAG_KEYWORDS = [
  '爽文',
  '无限',
  '怪谈',
  '悬疑',
  '末世',
  '天灾',
  '求生',
  '系统',
  '面板',
  '打脸',
  '人前显圣',
  '智斗',
  '权谋',
  '修仙',
  '玄幻',
  '高武',
  '赛博',
  '副本',
  '轮回',
] as const;

const CALM_CADENCE_TAG_KEYWORDS = ['治愈', '日常', '慢热', '纯文学', '散文', '温馨'] as const;

const CONCRETE_FREEZE_TAG_KEYWORDS = ['正剧', '古言', '年代', '种田', '破镜重圆'] as const;

/**
 * 按题材标签与立项叙事视角锚点推荐默认镜头/心理/章末收尾三件套（Wave 7 M10）：
 * - 显式第一/第二/全知/群像人称优先；
 * - 硬核刑侦/规则怪谈默认严守单锚点或行为黑箱 + 悬念陡断收尾；
 * - 主流商业网文（爽文/玄幻/都市/系统/轻小说等）默认启用 `third_person_flexible_foil`
 *   （主锚点 + 关键拍点受控反应切镜）+ `tactical_foil_glimpse`（守认知边界的对手误判闪现）+ `cliffhanger_cut`；
 * - 治愈日常/慢热正剧保留 `natural_cadence` 或 `concrete_image_freeze` 避免章末强行一惊一乍。
 */
export function resolveDefaultPovAndEndingForTags(
  genreTags?: readonly string[] | null,
  narrativePerspective?: { person?: string | null; pov_mode?: string | null } | null,
): GenreAdaptiveCameraDefaults {
  const normalizedTags = (genreTags ?? [])
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 0);

  const hasAny = (keywords: readonly string[]): boolean =>
    normalizedTags.some((tag) => keywords.some((kw) => tag.includes(kw)));

  const isFirstPersonTag = normalizedTags.some((t) => t.includes('第一人称'));
  const isSecondPersonTag = normalizedTags.some((t) => t.includes('第二人称'));
  const isStrictMystery = hasAny(STRICT_BLACKBOX_MYSTERY_TAG_KEYWORDS);
  const isHighTension = hasAny(CLIFFHANGER_HIGH_TENSION_TAG_KEYWORDS);
  const isCalmCadence = hasAny(CALM_CADENCE_TAG_KEYWORDS);
  const isConcreteFreeze = hasAny(CONCRETE_FREEZE_TAG_KEYWORDS);
  const isPureLiterary = normalizedTags.some((t) => t.includes('纯文学') || t.includes('严肃文学'));

  let endingDiscipline: ChapterEndingDiscipline = 'cliffhanger_cut';
  if (!isHighTension && !isStrictMystery) {
    if (isCalmCadence && !isConcreteFreeze) {
      endingDiscipline = 'natural_cadence';
    } else if (isConcreteFreeze || isPureLiterary) {
      endingDiscipline = 'concrete_image_freeze';
    }
  }

  const person = narrativePerspective?.person?.trim();
  const povModeAnchor = narrativePerspective?.pov_mode?.trim();

  if (person === 'first_person' || povModeAnchor === 'first_person' || isFirstPersonTag) {
    return {
      povMode: 'first_person_limited',
      introspectionMode: 'anchor_introspection_only',
      endingDiscipline,
    };
  }
  if (person === 'second_person' || isSecondPersonTag) {
    return {
      povMode: 'second_person_immersive',
      introspectionMode: 'anchor_introspection_only',
      endingDiscipline,
    };
  }
  if (povModeAnchor === 'omniscient') {
    return {
      povMode: 'omniscient_observer',
      introspectionMode: 'tactical_foil_glimpse',
      endingDiscipline,
    };
  }
  if (
    povModeAnchor === 'multi_pov' ||
    povModeAnchor === 'third_person_multi' ||
    povModeAnchor === 'dual_pov'
  ) {
    return {
      povMode: 'third_person_rotating',
      introspectionMode: 'anchor_introspection_only',
      endingDiscipline,
    };
  }

  if (isStrictMystery) {
    return {
      povMode: 'third_person_single',
      introspectionMode: 'strict_behavior_blackbox',
      endingDiscipline: 'cliffhanger_cut',
    };
  }

  if (isPureLiterary) {
    return {
      povMode: 'third_person_single',
      introspectionMode: 'anchor_introspection_only',
      endingDiscipline,
    };
  }

  return {
    povMode: 'third_person_flexible_foil',
    introspectionMode: 'tactical_foil_glimpse',
    endingDiscipline,
  };
}

// ── 5. 平台合规福利五法（PlatformCompliantWelfareConfig）──

export const platformCompliantWelfareMethodsSchema = z.object({
  safeZoneDisplacement: z.boolean().default(true), // 1. 安全锚点感官错位（肩颈/锁骨以上及手腕指尖）
  objectiveCorrelativeImagery: z.boolean().default(true), // 2. 器物与风物同构映射（骤雨/烛火/茶纹）
  draperyTensionFraming: z.boolean().default(true), // 3. 衣饰半遮与阻力留白
  composureCrack: z.boolean().default(true), // 4. 人设破防与言行失序微表情
  curtainFallMorningAfter: z.boolean().default(true), // 5. 蒙太奇跳切与事后余韵
});
export type PlatformCompliantWelfareMethods = z.infer<typeof platformCompliantWelfareMethodsSchema>;

export const platformCompliantWelfareConfigSchema = z.object({
  enabled: z.boolean().default(true),
  sandwichRelayS0ToS2: z.boolean().default(true),
  methods: platformCompliantWelfareMethodsSchema.default({
    safeZoneDisplacement: true,
    objectiveCorrelativeImagery: true,
    draperyTensionFraming: true,
    composureCrack: true,
    curtainFallMorningAfter: true,
  }),
  autoAuditRedlinePrecheck: z.boolean().default(true),
});
export type PlatformCompliantWelfareConfig = z.infer<typeof platformCompliantWelfareConfigSchema>;

// ── 6. 自适应 R18 深度场景引擎（AdultIntimacyEngineConfig）──

export const EFFECTIVE_AROUSAL_GATES = [
  'strict_narrative', // 正剧/悬疑/慢热向：严格日常防误发情门禁，仅情境与关系成立时升温
  'flexible_romance', // 甜宠/后宫/恋爱日常向：弹性门禁，私下允许自然撩拨升温
  'unrestricted_erotica', // 魅魔/ABO/催眠/纯肉向：关闭防发情锁，顺应特殊体质或纯肉高频节奏
] as const;

export const effectiveArousalGateSchema = z.enum(EFFECTIVE_AROUSAL_GATES);
export type EffectiveArousalGate = z.infer<typeof effectiveArousalGateSchema>;

export const AROUSAL_GATE_POLICIES = ['auto', ...EFFECTIVE_AROUSAL_GATES] as const;

export const arousalGatePolicySchema = z.enum(AROUSAL_GATE_POLICIES);
export type ArousalGatePolicy = z.infer<typeof arousalGatePolicySchema>;

export const ADULT_DICTION_TIERS = [
  'direct_candid', // 直白坦诚档（禁廉价羞耻雅称 + 禁冰冷医院解剖报菜名）
  'literary_implicit', // 含蓄文学档（重体温、气息、光影与触觉质感）
] as const;

export const adultDictionTierSchema = z.enum(ADULT_DICTION_TIERS);
export type AdultDictionTier = z.infer<typeof adultDictionTierSchema>;

export const ADULT_INTIMACY_TONES = [
  'gentle_mutual', // 温柔交融档
  'power_tension_yielding', // 强弱博弈·心理五台阶退让档
  'lush_sensory_gaze', // 浓艳感官·男女差异化词库档
  'unbridled_passion', // 直球热烈·高频宣泄档
] as const;

export const adultIntimacyToneSchema = z.enum(ADULT_INTIMACY_TONES);
export type AdultIntimacyTone = z.infer<typeof adultIntimacyToneSchema>;

export const adultPhysicalKinematicsCheckSchema = z.object({
  enabled: z.boolean().default(true),
  heightAndBuildDiff: z.boolean().default(true), // ① 双方身高体型差
  weightBearingSupport: z.boolean().default(true), // ② 当前体位朝向与承重支点
  fourHandsOccupationLock: z.boolean().default(true), // ③ 四只手各自占用追踪（防第三只手）
  clothingStateContinuity: z.boolean().default(true), // ④ 衣物穿脱连续状态防吃书
});
export type AdultPhysicalKinematicsCheck = z.infer<typeof adultPhysicalKinematicsCheckSchema>;

export const adultIntimacyEngineConfigSchema = z.object({
  arousalGatePolicy: arousalGatePolicySchema.default('auto'),
  dictionTier: adultDictionTierSchema.default('direct_candid'),
  banCringeEuphemismsAndClinicalList: z.boolean().default(true),
  intimacyTone: adultIntimacyToneSchema.default('gentle_mutual'),
  earsideAsmr: z.boolean().default(false),
  multiBeatNoFastForward: z.boolean().default(true),
  whiteBoxPreferencePrompt: z.string().max(800).default(''),
  physicalKinematicsCheck: adultPhysicalKinematicsCheckSchema.default({
    enabled: true,
    heightAndBuildDiff: true,
    weightBearingSupport: true,
    fourHandsOccupationLock: true,
    clothingStateContinuity: true,
  }),
});
export type AdultIntimacyEngineConfig = z.infer<typeof adultIntimacyEngineConfigSchema>;

const UNRESTRICTED_EROTICA_TAG_KEYWORDS = [
  '魅魔',
  'succubus',
  'abo',
  '信息素',
  '发情期',
  '催眠',
  '常识改写',
  '纯肉',
  'pwp',
  '高h',
  '肉文',
  '敏感体质',
  '淫纹',
  '双修',
  '合欢',
  '异种',
  '调教',
  '臣服',
  '支配臣服',
  '主奴',
  'bdsm',
  'd/s',
  's&m',
  '训诫',
  'gb女攻',
] as const;

const UNRESTRICTED_EROTICA_EXACT_TAGS = new Set(['sm', 'dom/sub', 'ds']);

const FLEXIBLE_ROMANCE_TAG_KEYWORDS = [
  '甜宠',
  '后宫',
  '多女主',
  '恋爱日常',
  '日常恋爱',
  '先婚后爱',
  '恋爱修罗场',
  '党争修罗场',
  '修罗场',
  '轻松搞笑',
  '治愈',
  '同居',
  '青梅竹马',
] as const;

const STRICT_NARRATIVE_TAG_KEYWORDS = [
  '正剧',
  '悬疑',
  '慢热',
  '权谋',
  '刑侦',
  '智斗',
  '宿敌',
  '追妻火葬场',
  '破镜重圆',
  '黑深残',
  '规则怪谈',
  '禁忌背德',
  '强取豪夺',
] as const;

/**
 * 解析 R18 场景有效「日常防误发情门禁」：
 * - 若显式指定非 `'auto'` 门禁，尊重作者显式选择；
 * - 若为 `'auto'` 或未指定，按小说 `genreTags` 自适应映射：
 *   1. 魅魔 / ABO / 催眠 / 纯肉 / 双修 / 敏感体质等 -> `'unrestricted_erotica'`
 *   2. 甜宠 / 后宫 / 恋爱日常 / 修罗场等（且不含正剧/悬疑/慢热主导标签） -> `'flexible_romance'`
 *   3. 正剧 / 悬疑 / 慢热 / 权谋等及未知默认 -> `'strict_narrative'`
 */
export function resolveEffectiveArousalGate(
  policy:
    | ArousalGatePolicy
    | AdultIntimacyEngineConfig
    | { arousalGatePolicy?: ArousalGatePolicy | null }
    | null
    | undefined,
  genreTags?: readonly string[] | null,
): EffectiveArousalGate {
  const rawMode: ArousalGatePolicy =
    typeof policy === 'string' ? policy : (policy?.arousalGatePolicy ?? 'auto');

  if (
    rawMode === 'strict_narrative' ||
    rawMode === 'flexible_romance' ||
    rawMode === 'unrestricted_erotica'
  ) {
    return rawMode;
  }

  const normalizedTags = (genreTags ?? [])
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 0);

  if (normalizedTags.length === 0) {
    return 'strict_narrative';
  }

  const hasKeyword = (keywords: readonly string[]) =>
    normalizedTags.some((tag) => keywords.some((kw) => tag.includes(kw)));

  if (
    normalizedTags.some((tag) => UNRESTRICTED_EROTICA_EXACT_TAGS.has(tag)) ||
    hasKeyword(UNRESTRICTED_EROTICA_TAG_KEYWORDS)
  ) {
    return 'unrestricted_erotica';
  }

  const hitsStrict = hasKeyword(STRICT_NARRATIVE_TAG_KEYWORDS);
  const hitsFlexible = hasKeyword(FLEXIBLE_ROMANCE_TAG_KEYWORDS);

  if (hitsFlexible && !hitsStrict) {
    return 'flexible_romance';
  }

  return 'strict_narrative';
}

// ── 7. 章节级双轨属性、单章临时覆写、过审急救（AuditRescue）与预设模板契约 ──

export const CHAPTER_KINDS = [
  'mainline', // 正篇主线章（参与正篇连续自动计号）
  'interlude_bonus', // 间章/内部福利过渡章（如 12.5，不挤占主线第 13 章章号）
  'side_story', // 番外/IF 特典（如 番外一）
] as const;

export const chapterKindSchema = z.enum(CHAPTER_KINDS);
export type ChapterKind = z.infer<typeof chapterKindSchema>;

export const DISTRIBUTION_MODES = [
  'public_platform', // 对外公开发布章（受平台合规上限约束 + 开启平台机审红线预检）
  'internal_unlocked', // 内部观赏解限章（如 12.5 粉丝群番外或纯 R18 章，突破公开上限至 S3/S4）
] as const;

export const distributionModeSchema = z.enum(DISTRIBUTION_MODES);
export type DistributionMode = z.infer<typeof distributionModeSchema>;

export const CANON_MEMORY_POLICIES = [
  'facts_only_sanitized', // 12.5 内部章默认：仅同步脱敏关系事实，严禁露骨原文流入后续公开章
  'isolated_if_branch', // 平行 IF 番外：完全隔离，不入主线记忆
  'full_canon_merge', // 正篇及纯 R18 整书默认：前文尾段与状态记忆 100% 原生贯通
] as const;

export const canonMemoryPolicySchema = z.enum(CANON_MEMORY_POLICIES);
export type CanonMemoryPolicy = z.infer<typeof canonMemoryPolicySchema>;

export const chapterDistributionPolicySchema = z.object({
  chapterKind: chapterKindSchema.default('mainline'),
  displayNumber: z.string().max(24).optional(),
  distributionMode: distributionModeSchema.default('public_platform'),
  unlockedRatingCeiling: ratingCeilingPairSchema.optional(),
  canonMemoryPolicy: canonMemoryPolicySchema.default('full_canon_merge'),
  sourceMainlineChapterId: z.string().min(1).optional(),
});
export type ChapterDistributionPolicy = z.infer<typeof chapterDistributionPolicySchema>;

export function createDefaultChapterDistributionPolicy(
  chapterKind: ChapterKind = 'mainline',
  bookProfile: BookDistributionProfile = 'public_serialized',
): ChapterDistributionPolicy {
  if (bookProfile === 'adult_native_r18') {
    return {
      chapterKind,
      distributionMode: 'internal_unlocked',
      unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
      canonMemoryPolicy: 'full_canon_merge',
    };
  }
  if (chapterKind === 'interlude_bonus') {
    return {
      chapterKind: 'interlude_bonus',
      distributionMode:
        bookProfile === 'dual_track_hybrid' ? 'internal_unlocked' : 'public_platform',
      ...(bookProfile === 'dual_track_hybrid'
        ? { unlockedRatingCeiling: { sex: 'S4', violence: 'V2' } }
        : {}),
      canonMemoryPolicy: 'facts_only_sanitized',
    };
  }
  if (chapterKind === 'side_story') {
    return {
      chapterKind: 'side_story',
      distributionMode:
        bookProfile === 'dual_track_hybrid' ? 'internal_unlocked' : 'public_platform',
      ...(bookProfile === 'dual_track_hybrid'
        ? { unlockedRatingCeiling: { sex: 'S4', violence: 'V2' } }
        : {}),
      canonMemoryPolicy: 'isolated_if_branch',
    };
  }
  return {
    chapterKind: 'mainline',
    distributionMode: 'public_platform',
    canonMemoryPolicy: 'full_canon_merge',
  };
}

export const chapterRuleOverridesSchema = z.object({
  distributionPolicy: chapterDistributionPolicySchema.optional(),
  ratingCeilingOverride: ratingCeilingPairSchema.partial().optional(),
  povMode: povDisciplineModeSchema.optional(),
  introspectionMode: mindIntrospectionModeSchema.optional(),
  cameraDistance: cameraDistanceTierSchema.optional(),
  eventSpeed: pacingEventSpeedSchema.optional(),
  expansion: pacingExpansionModeSchema.optional(),
  endingDiscipline: chapterEndingDisciplineSchema.optional(),
  dialogueRatioTier: dialogueRatioTierSchema.optional(),
  intimacyPackMode: contextualIntimacyPackSchema.optional(),
  adultIntimacyOverride: adultIntimacyEngineConfigSchema.partial().optional(),
  titleRuleOverride: volumeChapterTitleRuleSchema.partial().optional(),
  customChapterNotes: z.string().max(500).optional(),
  pinnedCardIds: z.array(z.string().min(1)).optional(),
  pinnedPromiseIds: z.array(z.string().min(1)).optional(),
  autoRewrite: z.boolean().optional(),
});
export type ChapterRuleOverrides = z.infer<typeof chapterRuleOverridesSchema>;

// ── Audit-Rescue（平台审核打回 · 保福利最小化意象转译修订契约）──

export const AUDIT_RESCUE_STRATEGIES = [
  'imagery_metaphor', // 主打默认：直白描写 -> 环境物象/光影/器物受力意象比喻
  'safe_zone_displacement', // 安全错位：颈部以下平台机审敏感接触 -> 手腕/指节/耳廓/肩颈衣料微动作
  'curtain_montage', // 严审急救：半句留白 + 镜头空镜跳切 + 事后余韵
  'violence_sensitive_soft', // 涉暴/敏感词雅化：架空或含蓄替换
] as const;

export const auditRescueStrategySchema = z.enum(AUDIT_RESCUE_STRATEGIES);
export type AuditRescueStrategy = z.infer<typeof auditRescueStrategySchema>;

export const auditRescueStrictnessSchema = z.enum(['standard_platform', 'strict_jjwxc_like']);
export type AuditRescueStrictness = z.infer<typeof auditRescueStrictnessSchema>;

export const auditRescueManualRangeSchema = z
  .object({
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
  })
  .superRefine((range, ctx) => {
    if (range.endOffset <= range.startOffset) {
      ctx.addIssue({ code: 'custom', message: 'endOffset must be greater than startOffset' });
    }
  });
export type AuditRescueManualRange = z.infer<typeof auditRescueManualRangeSchema>;

export const auditRescueRequestSchema = z.object({
  projectPath: z.string().min(1),
  chapterId: z.string().min(1),
  manuscriptText: z.string().optional(),
  applyToChapter: z.boolean().optional(),
  saveSnapshot: z.boolean().optional(),
  platformRejectionReason: z.string().optional(),
  platformHitKeywords: z.array(z.string().min(1)).default([]),
  manualRanges: z.array(auditRescueManualRangeSchema).default([]),
  preferredStrategy: auditRescueStrategySchema.default('imagery_metaphor'),
  strictnessLevel: auditRescueStrictnessSchema.default('standard_platform'),
  preserveWordCount: z.boolean().default(true),
});
export type AuditRescueRequest = z.infer<typeof auditRescueRequestSchema>;

export const auditRescueAnchorSpanSchema = z
  .object({
    spanId: z.string().min(1),
    startOffset: z.number().int().nonnegative(),
    endOffset: z.number().int().positive(),
    originalText: z.string().min(1),
    riskLevel: z.enum(['high_redline', 'medium_review_risk']).default('high_redline'),
    matchedTerms: z.array(z.string()).default([]),
    reason: z.string().optional(),
  })
  .superRefine((span, ctx) => {
    if (span.endOffset <= span.startOffset) {
      ctx.addIssue({
        code: 'custom',
        message: 'Anchor span endOffset must be greater than startOffset',
      });
    }
  });
export type AuditRescueAnchorSpan = z.infer<typeof auditRescueAnchorSpanSchema>;

export const auditRescueCandidateSchema = z.object({
  candidateId: z.string().min(1),
  spanId: z.string().min(1),
  strategy: auditRescueStrategySchema,
  replacementText: z.string().min(1),
  lengthRatio: z.number().positive(),
  redlineHitsAfter: z.number().int().nonnegative().default(0),
  rationale: z.string().optional(),
});
export type AuditRescueCandidate = z.infer<typeof auditRescueCandidateSchema>;

export const auditRescueResultSchema = z.object({
  chapterId: z.string().min(1),
  anchors: z.array(auditRescueAnchorSpanSchema),
  candidates: z.array(auditRescueCandidateSchema),
  preAuditUncutSnapshotSaved: z.boolean().default(false),
  snapshotRef: z.string().min(1).optional(),
});
export type AuditRescueResult = z.infer<typeof auditRescueResultSchema>;

// ── 8. 项目级写作规则主契约（WritingRulesConfig）与跨书预设（WritingPreset）──

export const writingRulesConfigSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  styleConfirmed: z.boolean().optional(),
  bookDistributionProfile: bookDistributionProfileSchema.default('public_serialized'),
  publicPlatformCeiling: ratingCeilingPairSchema.default({ sex: 'S2', violence: 'V2' }),
  fiveStageStyle: fiveStageStyleConfigSchema.default({}),
  chapterTitlePolicy: chapterTitlePolicySchema.default(() => chapterTitlePolicySchema.parse({})),
  cameraDiscipline: cameraDisciplineConfigSchema.default(() =>
    cameraDisciplineConfigSchema.parse({}),
  ),
  platformCompliantWelfare: platformCompliantWelfareConfigSchema.default(() =>
    platformCompliantWelfareConfigSchema.parse({}),
  ),
  adultIntimacy: adultIntimacyEngineConfigSchema.default(() =>
    adultIntimacyEngineConfigSchema.parse({}),
  ),
  proseScaleCalibration: proseScaleCalibrationSchema.optional(),
  conditionalFeedbackRules: conditionalFeedbackRulesListSchema.default([]),
  ephemeralRevisionNote: ephemeralRevisionNoteSchema.optional(),
  /** Defaults to true when omitted; false switches prose polish to advisory-only. */
  autoRewrite: z.boolean().optional(),
  updatedAt: z.string().optional(),
});
export type WritingRulesConfig = z.infer<typeof writingRulesConfigSchema>;

export function createDefaultWritingRulesConfig(
  overrides?: Partial<z.input<typeof writingRulesConfigSchema>>,
): WritingRulesConfig {
  return writingRulesConfigSchema.parse({
    styleConfirmed: false,
    fiveStageStyle: {},
    ...overrides,
  });
}
export const DEFAULT_WRITING_RULES_CONFIG: Readonly<WritingRulesConfig> = Object.freeze(
  createDefaultWritingRulesConfig(),
);

export const writingPresetSchema = z.object({
  presetId: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(400).optional(),
  builtIn: z.boolean().default(false),
  isAdultR18Only: z.boolean().default(false),
  tags: z.array(z.string().min(1)).default([]),
  fiveStageStyle: fiveStageStyleConfigSchema.optional(),
  chapterTitlePolicy: chapterTitlePolicySchema.optional(),
  cameraDiscipline: cameraDisciplineConfigSchema.optional(),
  platformCompliantWelfare: platformCompliantWelfareConfigSchema.optional(),
  adultIntimacy: adultIntimacyEngineConfigSchema.optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type WritingPreset = z.infer<typeof writingPresetSchema>;
