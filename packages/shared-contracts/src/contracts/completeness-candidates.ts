import { z } from 'zod';
import {
  resolvePromiseFulfillment,
  type PromiseBeat,
  type PromiseEntry,
  type PromiseRegistry,
  type PromiseStatus,
} from './creativeFields/promiseRegistry';
import type { EmotionCurve, GrowthCurve } from './creativeFields/curvesAndInfoRelease';
import type { SceneGraph, SceneLine } from './creativeFields/sceneGraph';
import type { StructureStrictness } from './creativeFields/fieldMetadata';
import { readGrowthCurves } from './arc-coverage';
import type { ReusableAgentNodeContract } from './agent-contract';
import type { EmotionVerifyResult } from './emotion-verify';

// ── Story 4.4：创作完整性候选汇编（L1 纯代码，design §1-§5 / ADR-3 / .trellis/spec/core/creative-vs-mechanical.md）──
//
// cross-arc 完整性维的 L1 纯代码层（completeness-verify-node 的 L1）。从累积 creative field / scene-graph
// 汇编 5 类「该有的东西」候选 + 机械事实（枚举 / resolvePromiseFulfillment 派生 / 覆盖率统计 / flag 透传），
// 喂 L2 LLM 做语义挣得裁判。
//
// 🔑 范式判据（ADR-3 / creative-vs-mechanical.md §4.4 段）：本模块全是「不理解意义」的查询/汇编/计数/派生：
// - 枚举有 growth_curve 的角色 / 枚举所有 line / 枚举 Promise
// - resolvePromiseFulfillment 派生 Promise 兑现态（纯函数，5.3 已用）
// - linked_episode_ids 覆盖率统计（已写章节涉及该角色弧/Promise 的场数）
// - 5.3 emotion-verify flag 透传（数学指纹直传，不裁判）
//
// 假信心门红线（feedback-l1-entity-extraction-false-confidence-gate / AGENT-001）：纯代码**永不**做：
// - 角色弧「进度评分」/ 主题「挣得度」伪量化（词库命中→极性加权→pass/fail 是假信心）
// - 「该挣得的有没有挣得」语义判断（归 L2 LLM）
// - 「线是否真推进 / 暗藏线该不该浮出」语义判断（归 L2 LLM）
//
// L1 只产「候选清单 + 机械事实」，L2（completeness-verify-node 的 LLM）做语义挣得裁判。
//
// 与 5.x / 6.5 正交（design §11）：
// - 5.3 emotion-verify 数学指纹 + 5.4 场级落地 = 机械化层；4.4 = cross-arc 语义挣得层。
// - 6.5 per-chapter 节拍落地；4.4 cross-arc 兑现。
// - 4.2 Reader-Audit 5 维全 per-chapter scope；4.4 只 cross-arc。
//
// expected_downstream_consumers:
// - Story 4.4 R2：completeness-verify-node L1 step（compute → JSON.stringify → L2 prompt {{candidates}} var）。
// - 8.2 百万字增强：替换 fetch 实现为分弧/折叠快照 reader（design §9，L1 入参稳定，L2 prompt + artifact shape 不变）。

// ════════════════════════════════════════════════════════════════════════════
// 5 类候选 type（L1 候选形态，机械事实载体）
// ════════════════════════════════════════════════════════════════════════════

/**
 * 角色弧候选（design §4 角色弧 under-developed 数据源）。
 *
 * L1 机械事实（非语义裁判）：character_id + 设计意图字段（wound_or_lack/desire/need）+ turning_points 进度
 * （设计数 + 已发生数 + linked_episode_ids 覆盖已写章节）+ regressions + end_state。L2 据此判「设计意图是否
 * 正文真体现 / turning_points 是否真转折 / end_state 是否挣得非跳跃 / 按设计节奏判（转折点设计在 N 章后的
 * 角色，单章不推进不报 under-developed）」。
 */
export interface ArcCandidate {
  character_id: string;
  start_state: string;
  wound_or_lack?: string;
  desire?: string;
  need?: string;
  /** 设计的转折点数（turning_points.length）。 */
  turningPointCount: number;
  /** 转折点 linked_episode_ids ∩ writtenEpisodeIds 的并集大小（已涉及已写章节的转折点数）。 */
  turningPointsTouchedWritten: number;
  /** 转折点 linked_episode_ids flat 后并集（供 L2 知道哪些 episode 已触及）。 */
  turningPointEpisodeIds: string[];
  /** 回归次数（regressions.length，角色弧倒退节点）。 */
  regressionCount: number;
  end_state?: string;
  /** 整条弧 linked_episode_ids ∩ writtenEpisodeIds（弧整体已涉及的已写章节）。 */
  linkedEpisodeIds: string[];
}

/**
 * 线候选（design §4 线推进 missing 数据源）。
 *
 * L1 机械事实：id + name + topology_role + outcomeType 标注状态 + themeRef/worldEventRef 锚定状态 + 已写章节
 * 涉及该线的场数。L2 据此判「线是否真推进（非原地踏步）/ 暗藏线该浮出未浮出 / 平行线该交汇未交汇 / 弃线」。
 */
export interface LineCandidate {
  id: string;
  name: string;
  topology_role: string;
  /** mice_type（线叙事单元，design §4，optional）。 */
  mice_type?: string;
  /** outcomeType 标注状态：'none' = 未设 / 其他 = 已设具体值（scene-graph-analytics 无此字段时 undefined）。 */
  outcomeTypeAnnotated: boolean;
  /** 已锚定主题（themeRef 非空）。 */
  hasThemeRef: boolean;
  /** 已锚定世界事件（worldEventRef 非空）。 */
  hasWorldEventRef: boolean;
  /** 已写章节涉及该线的场数（lineTags 含此 line.id 的场 ∩ 本章 episode 数；全项目范围按 writtenEpisodeIds 过滤）。 */
  sceneCountInWrittenEpisodes: number;
  /** 收束锚点（convergence_target，optional）。 */
  convergence_target?: string;
  /** visibility status（CR-003：L2 据「暗藏线该浮出未浮出」判线推进 missing）。line.visibility.status 缺/异形默认 'open'。 */
  visibilityStatus: 'open' | 'hidden-until';
  /** visibility target（仅 hidden-until 时有值，揭示锚点 ref；line.visibility.target 缺省时 undefined）。 */
  visibilityTarget?: string;
  /** Wave 8 V3：网文五族剧情线家族（由 line_family 或 line_function 确定性推导，optional 兼容旧图）。 */
  lineFamily?: 'continuous' | 'prerequisite' | 'delayed' | 'foreshadowing' | 'pacing_side';
  /** Wave 8 V3：网文 22 子型功能标注（optional）。 */
  lineFunction?: string;
  /** Wave 8 V3：前提线供能目标列表（optional）。 */
  suppliesPrerequisiteFor?: string[];
  /** Wave 8 V3：编织模式（interleaved / progressive / fused，optional）。 */
  weavingMode?: string;
  /** Wave 8 V3：建议活跃步频章数（optional）。 */
  cadenceChapters?: number;
}

/**
 * 情绪弧候选（design §4 情绪弧挣得 missing 数据源，与 5.3 正交）。
 *
 * L1 机械事实：透传 5.3 emotion-verify flag（数学指纹已算，非语义）+ 跨弧 emotion_curve 目标 payoff 点。
 * L2 据此判「payoff 是否真释放（非廉价）/ 角色情绪转变是否铺垫到位 / 整条弧顶点是否挣来」。
 *
 * 与 5.4 Emotion.unlanded 正交：5.4 per-scene 场级落地；4.4 cross-arc 弧挣得。
 */
export interface EmotionArcCandidate {
  /** 5.3 emotion-verify 产的三类 flag（透传，非语义裁判）。 */
  emotionVerifyFlags: string[];
  /** 目标情绪弧 point 数（emotion_curve.points.length）。 */
  targetPointCount: number;
  /** 目标弧 payoff 点（sceneMood 含「释放/爆发/高潮/达成」类语义词或末点；纯代码扫语义词汇是软提示非裁判）。 */
  targetPayoffPointCount: number;
  /** 5.3 verify degraded 标记（透传，L2 知道目标弧偏离指纹是否可信）。 */
  emotionVerifyDegraded: boolean;
}

/**
 * Promise 兑现候选（design §4 Promise 兑现 missing-payoff 数据源）。
 *
 * L1 机械事实：id + title + summary + resolvePromiseFulfillment 派生兑现态 + deadline + plant 了 N 章后仍
 * missing-payoff / 兑现 deadline（linked_episode_ids）已过未兑现。L2 据此判「该 Promise 是否该兑现未兑现
 * （vs 故意留长线）/ 兑现是否真挣得非廉价」。
 */
export interface PromiseCandidate {
  id: string;
  title: string;
  summary?: string;
  /** resolvePromiseFulfillment 派生态（'open' | 'fulfilled' | 'abandoned'，纯代码派生）。 */
  derivedStatus: PromiseStatus;
  /** autoFulfill 标志。 */
  autoFulfill: boolean;
  /** deadlineEpisodeId（optional，过期判定用）。 */
  deadlineEpisodeId?: string;
  /** plant 的 episode ids（beats.kind='plant' 的 episodeId 集合，供 L2 知道埋了多久）。 */
  plantEpisodeIds: string[];
  /** payoff beat 数（beats.kind='payoff' count）。 */
  payoffBeatCount: number;
  /** advance/setback beat 数。 */
  echoedBeatCount: number;
  /** deadline 已过仍未兑现（纯代码 index 比对，mirror 5.3 isDeadlinePassed 哲学，非语义）。 */
  deadlinePassed: boolean;
}

/**
 * 主题候选（design §4 主题挣得 missing 数据源）。
 *
 * L1 机械事实：声明主题（meta.theme / creative_brief.theme）+ visual_motif themeMapping（表/中/深）
 * + themeRef 锚定的线 + 主题对应角色弧。L2 据此判「主题是否正文被挣得（通过事件/角色弧/情绪体现）非口号重复；
 * 深层主题是否触及」。
 */
export interface ThemeCandidate {
  /** 项目级声明主题（meta.theme / creative_brief.theme 合并去重）。 */
  declaredThemes: string[];
  /** visual_motif themeMapping（表/中/深，asset_cards type='visual_motif' 收集）。 */
  themeMappings: Array<{
    cardId: string;
    cardName: string;
    surface?: string;
    middle?: string;
    deep?: string;
  }>;
  /** themeRef 锚定的线（line.themeRef 非空 + 对应 line id/name）。 */
  linesAnchoringTheme: Array<{
    lineId: string;
    lineName: string;
    themeRef: string;
  }>;
  /** Wave 8 V3：核心卖点原文（透传 L2 语义核查，不做关键词硬裁定）。 */
  coreSellingPoint?: string;
  /** Wave 8 V3：读者代入爽感（透传 L2）。 */
  readerDesireSubstitute?: string;
  /** Wave 8 V3：主打情节模式列表（透传 L2 与断粮结构比对）。 */
  primaryPlotModes?: string[];
  /** Wave 8 V3：卖点上下文线索词（仅作 L2 参考线索，禁止纯代码关键词否决门禁）。 */
  sellingPointKeywords?: string[];
}

// ════════════════════════════════════════════════════════════════════════════
// Wave 8 V3 纯代码四大结构信号 + 黄金前三章具名人物审计（严格遵守 ADR-3）
// ════════════════════════════════════════════════════════════════════════════

/** 高权重期待兑现触发防贤者时间 / 提前泄气核查的 importance 下限（>= 0.75）。 */
export const HIGH_IMPORTANCE_PROMISE_THRESHOLD = 0.75;
/** 黄金前三章具名登场人物默认预算上限（<= 5 人，防记忆过载弃书）。 */
export const DEFAULT_GOLDEN_OPENING_MAX_NAMED_CHARS = 5;
/** 反套路同质化默认连续触发单元数（>= 3 个连续 StoryUnit）。 */
export const DEFAULT_ANTI_FORMULAIC_MIN_UNITS = 3;
/** 反套路同质化温和提示文案（结构提示，绝不阻断创作）。 */
export const ANTI_FORMULAIC_MONOTONY_LABEL = '🎭 节奏过于工整（谨防流水线审美疲劳）';
/** 按松紧度三档的默认核心卖点连续断粮阈值（literary_freeform 自动静默豁免）。 */
export const DEFAULT_STARVATION_CHAPTERS_BY_STRICTNESS: Readonly<
  Record<'commercial_tight' | 'balanced_organic', number>
> = {
  commercial_tight: 3,
  balanced_organic: 5,
};

/** 自足结构兼容 StoryUnit 读形（同时兼容 Wave 7 与 Wave 8 V3 扩展键，免强耦合未编译类型）。 */
export interface StoryUnitForCompleteness {
  id: string;
  title?: string;
  phase_ref?: string;
  estimated_episodes?: number;
  plot_mode?: string;
  line_role?: string;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
  anti_deflation_renewal?: {
    continuous_line_ref?: string;
    next_desire_seed?: string;
    renewal_type?: string;
  } | null;
  six_steps?: {
    harvest_hook?: string;
    climax_twist?: string;
  } | null;
  functional_cast?: ReadonlyArray<
    | string
    | {
        characterId?: string;
        name?: string;
        functionalRole?: string;
        purpose?: string;
      }
  >;
}

/** 自足结构兼容 EpisodeOutline 读形（同时兼容 Wave 7 与 Wave 8 V3 扩展键）。 */
export interface EpisodeOutlineForCompleteness {
  id: string;
  index: number;
  title?: string;
  phase_ref?: string;
  unit_ref?: string;
  unit_phase?: 'setup' | 'escalate' | 'climax' | 'harvest' | string;
  plot_mode?: string;
  hook?: string;
  foreshadowing?: readonly string[];
  expectation_anchor_refs?: readonly string[];
  selling_point_beat?: boolean;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
  climax_stakes_card?: {
    payoff_settlement?: {
      next_hook?: string;
    } | null;
  } | null;
  character_progressions?: ReadonlyArray<{
    characterId: string;
    from?: string;
    to?: string;
  }>;
}

/** 防贤者时间 / 提前泄气候选信号码。 */
export const antiDeflationSignalCodeSchema = z.enum([
  'post_climax_void_risk',
  'premature_desire_deflation',
]);
export type AntiDeflationSignalCode = z.infer<typeof antiDeflationSignalCodeSchema>;

/** 防贤者时间 / 提前泄气结构候选（L1 纯存在性与拓扑检查，递交 L2 / Director）。 */
export const antiDeflationCandidateSchema = z.object({
  code: antiDeflationSignalCodeSchema,
  scope: z.enum(['episode', 'story_unit', 'chapter_payoff']),
  targetId: z.string().min(1),
  targetLabel: z.string().optional(),
  fulfilledHighImportancePromiseIds: z.array(z.string()),
  missingRenewalSignals: z.object({
    hasNextDesireSeed: z.boolean(),
    hasOpenContinuationLine: z.boolean(),
    hasNewHighSuspenseAnchor: z.boolean(),
    hasEpisodeHookOrForeshadowing: z.boolean(),
  }),
  summary: z.string(),
});
export type AntiDeflationCandidate = z.infer<typeof antiDeflationCandidateSchema>;

/** 防贤者时间 / 提前泄气检测输入。 */
export interface AntiDeflationAuditInput {
  structureStrictness?: StructureStrictness | null;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string | null;
  currentEpisodeId?: string;
  episodes?: readonly EpisodeOutlineForCompleteness[];
  storyUnits?: readonly StoryUnitForCompleteness[];
  sceneGraph?: SceneGraph;
  promiseRegistry?: PromiseRegistry;
  indexByEpisodeId?: ReadonlyMap<string, number>;
  /** 触发高权重期待兑现检查的 importance 下限（默认 0.75）。 */
  highImportanceThreshold?: number;
}

/** 连续 N 章核心卖点断粮结构候选（严格纯结构计数，严禁关键词门禁）。 */
export const sellingPointStarvationCandidateSchema = z.object({
  code: z.literal('selling_point_starvation'),
  consecutiveStarvationChapters: z.number().int().nonnegative(),
  thresholdChapters: z.number().int().positive(),
  starvedEpisodeIds: z.array(z.string()),
  windowStats: z.object({
    sellingPointBeatCount: z.number().int().nonnegative(),
    primaryPlotModeHitCount: z.number().int().nonnegative(),
    coreExpectationOrMainlineBeatCount: z.number().int().nonnegative(),
    freeformSkippedCount: z.number().int().nonnegative(),
  }),
  coreSellingPoint: z.string().optional(),
  readerDesireSubstitute: z.string().optional(),
  primaryPlotModes: z.array(z.string()),
  /** 仅作 L2 语义核查的可选上下文线索透传，严禁纯代码关键词否决门禁！ */
  sellingPointKeywords: z.array(z.string()).optional(),
  summary: z.string(),
});
export type SellingPointStarvationCandidate = z.infer<typeof sellingPointStarvationCandidateSchema>;

/** 核心卖点断粮扫描输入。 */
export interface SellingPointStarvationInput {
  episodes?: readonly EpisodeOutlineForCompleteness[];
  storyUnits?: readonly StoryUnitForCompleteness[];
  sceneGraph?: SceneGraph;
  promiseRegistry?: PromiseRegistry;
  currentEpisodeId?: string;
  writtenEpisodeIds?: readonly string[];
  coreSellingPoint?: string;
  readerDesireSubstitute?: string;
  primaryPlotModes?: readonly string[];
  /** 仅透传给 L2 语义核查作上下文线索，纯代码严禁做关键词匹配/否决门禁。 */
  sellingPointKeywords?: readonly string[];
  structureStrictness?: StructureStrictness | null;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string | null;
  /** 显式断粮阈值（优先于 plotRuler 与松紧度默认）。 */
  maxStarvationChapters?: number;
  /** 自足结构兼容 PlotRuler（优先读取 sellingPointMaxStarvationChapters）。 */
  plotRuler?: {
    sellingPointMaxStarvationChapters?: number;
    emotionThresholds?: {
      sellingPointStarvationChapters?: number;
    } | null;
  } | null;
}

/** 反套路同质化模式分类。 */
export const monotonyPatternKindSchema = z.enum([
  'rigid_cadence_clone',
  'repeated_plot_mode',
  'repeated_hard_cliffhanger',
]);
export type MonotonyPatternKind = z.infer<typeof monotonyPatternKindSchema>;

/** 单元遥测输入（可由外部账本补充压爽波峰高度/位置，亦可仅凭 StoryUnit + Episode 自动推导）。 */
export interface StoryUnitTelemetryForMonotony {
  unitId: string;
  title?: string;
  chapterCount?: number;
  phaseDistribution?: {
    setup: number;
    escalate: number;
    climax: number;
    harvest: number;
  };
  /** 本单元压爽波峰高度（0..1，可选）。 */
  reboundPeakHeight?: number;
  /** 本单元压爽波峰相对位置（0..1，可选；缺省时由 climax 集在单元内相对位置自动推导）。 */
  reboundPeakPosition?: number;
  plotMode?: string;
  /** 本单元末章是否强断章（可选；缺省时仅看结构位：末章非 harvest 且带 hook）。 */
  endsWithHardCliffhanger?: boolean;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string | null;
}

/** 反套路同质化检测输入。 */
export interface AntiFormulaicMonotonyInput {
  storyUnits?: readonly StoryUnitForCompleteness[];
  episodes?: readonly EpisodeOutlineForCompleteness[];
  unitTelemetry?: readonly StoryUnitTelemetryForMonotony[];
  /** 连续触发单元数下限（默认 3）。 */
  minConsecutiveUnits?: number;
  /** 章数“几乎相同”容差（默认 max - min <= 1）。 */
  chapterSpanTolerance?: number;
  /** 四拍比例“完全复制”容差（默认单拍比例极差 <= 0.05）。 */
  phaseRatioTolerance?: number;
  /** 压爽波峰高度/位置“几乎一致”容差（默认 <= 0.1）。 */
  peakTolerance?: number;
  /** 全局刻意破格理由（非空时整体豁免）。 */
  intentionalVarianceReason?: string | null;
}

/** 反套路同质化温和结构提示（`🎭 节奏过于工整（谨防流水线审美疲劳）`）。 */
export const antiFormulaicMonotonyCandidateSchema = z.object({
  code: z.literal('anti_formulaic_monotony'),
  severity: z.literal('info'),
  pattern: monotonyPatternKindSchema,
  unitIds: z.array(z.string().min(1)),
  label: z.string(),
  message: z.string(),
  metrics: z.object({
    consecutiveUnits: z.number().int().positive(),
    chapterCounts: z.array(z.number().int().positive()).optional(),
    repeatedPlotMode: z.string().optional(),
    maxPhaseRatioDelta: z.number().finite().nonnegative().optional(),
    maxPeakHeightDelta: z.number().finite().nonnegative().optional(),
    maxPeakPositionDelta: z.number().finite().nonnegative().optional(),
  }),
  suggestion: z.string(),
});
export type AntiFormulaicMonotonyCandidate = z.infer<typeof antiFormulaicMonotonyCandidateSchema>;

/** 黄金前三章具名人物审计用角色卡最小兼容结构。 */
export interface GoldenOpeningCharacterCardInput {
  id: string;
  type?: string;
  name?: string;
  characterTier?: 'S' | 'A' | 'B' | 'C' | string;
  basics?: {
    functionalRole?: string;
    aliases?: readonly string[];
  } | null;
  isUnnamedExtra?: boolean;
  unnamed?: boolean;
  tags?: readonly string[];
}

/** 黄金前三章具名人物审计输入。 */
export interface GoldenOpeningCastAuditInput {
  episodes?: readonly EpisodeOutlineForCompleteness[];
  sceneGraph?: SceneGraph;
  storyUnits?: readonly StoryUnitForCompleteness[];
  assetCards?: readonly GoldenOpeningCharacterCardInput[];
  explicitCharacterIds?: readonly string[];
  /** 具名人物预算上限（默认 5）。 */
  maxNamedCharacters?: number;
  /** 开篇窗口章数（默认 3，兼容 0-based `index <= 2` 与 1-based `index <= 3`）。 */
  openingChapterCount?: number;
}

export const goldenOpeningNamedCastMemberSchema = z.object({
  characterId: z.string().min(1),
  name: z.string(),
  characterTier: z.string().optional(),
  functionalRole: z.string().optional(),
  sources: z.array(
    z.enum(['character_progression', 'scene_asset_ref', 'story_unit_cast', 'explicit']),
  ),
  episodeIds: z.array(z.string()),
  demoteCandidate: z.boolean(),
  demoteReason: z.string().optional(),
});
export type GoldenOpeningNamedCastMember = z.infer<typeof goldenOpeningNamedCastMemberSchema>;

export const goldenOpeningExcludedExtraSchema = z.object({
  characterId: z.string().min(1),
  name: z.string(),
  reason: z.enum(['tier_c', 'unnamed_flag', 'extra_tag', 'extra_role']),
});
export type GoldenOpeningExcludedExtra = z.infer<typeof goldenOpeningExcludedExtraSchema>;

export const goldenOpeningCastAuditResultSchema = z.object({
  signalCode: z.literal('golden_opening_cast_overload').optional(),
  overloaded: z.boolean(),
  namedCount: z.number().int().nonnegative(),
  maxAllowed: z.number().int().positive(),
  excessCount: z.number().int().nonnegative(),
  openingEpisodeIds: z.array(z.string()),
  namedCharacters: z.array(goldenOpeningNamedCastMemberSchema),
  excludedExtras: z.array(goldenOpeningExcludedExtraSchema),
  demoteCandidates: z.array(goldenOpeningNamedCastMemberSchema),
  summary: z.string(),
});
export type GoldenOpeningCastAuditResult = z.infer<typeof goldenOpeningCastAuditResultSchema>;

/**
 * L1 候选汇编报告（completeness-verify-node 的 L1 产出，喂 L2 prompt {{candidates}} var）。
 *
 * 5 类基础候选 + Wave 8 V3 可选纯代码结构信号 + degraded 标注（任一源缺失 → 该类空候选 + degradationNote 说明）。
 * mirror emotion-verify degraded 哲学（design §10 graceful，R6① 永不崩链）。L2 见 degradationNote → 该类跳过不报。
 */
export interface CompletenessCandidateReport {
  arc: ArcCandidate[];
  line: LineCandidate[];
  emotionArc: EmotionArcCandidate | null;
  promise: PromiseCandidate[];
  theme: ThemeCandidate | null;
  /** Wave 8 V3：防贤者时间 / 提前泄气结构候选（可选，仅传入相关输入时产出）。 */
  antiDeflation?: AntiDeflationCandidate[];
  /** Wave 8 V3：连续 N 章核心卖点断粮候选（可选，仅传入 episodes 时产出；未触发/豁免时 null）。 */
  sellingPointStarvation?: SellingPointStarvationCandidate | null;
  /** Wave 8 V3：反套路同质化温和提示（可选，仅传入 storyUnits / unitTelemetry 时产出）。 */
  antiFormulaicMonotony?: AntiFormulaicMonotonyCandidate[];
  /** Wave 8 V3：黄金前三章具名人物审计（可选，仅传入前 3 章相关数据时产出）。 */
  goldenOpeningCast?: GoldenOpeningCastAuditResult;
  /** 当前章 episodeId（候选派生用；undefined = 无法按章过滤）。 */
  currentEpisodeId?: string;
  /** 已写章节 id 集合（候选覆盖率统计用）。 */
  writtenEpisodeIds: readonly string[];
  /** 降级标注（任一类缺源降级说明，L2 据此跳过该类不报）。 */
  degraded: boolean;
  /** 降级原因说明（逐类列出缺失源）。 */
  degradationNote: string;
}

// ════════════════════════════════════════════════════════════════════════════
// L1 候选汇编纯函数（5 类 + 聚合）
// ════════════════════════════════════════════════════════════════════════════

/**
 * growth_curve raw 三形态归一（单条 / array / Record）→ GrowthCurve[]。
 *
 * **已上提为导出单源**（Story 8.5 design §5.1 防两处归一漂移）：`readGrowthCurves`（arc-coverage.ts），
 * 本文件 import 消费，逻辑等价（宽容解析坏条目跳过不抛 + 优先 safeParse 应用 defaults + 0 有效条目 →
 * undefined source-missing 语义）。4.4 arc 候选 / 8.5 findArcCoverageGaps / leader 注入段共用同一归一。
 */

/**
 * 角色弧候选汇编（design §4 角色弧 under-developed）。
 *
 * 纯代码：枚举有 growth_curve 的角色 + turning_points 进度（linked_episode_ids ∩ writtenEpisodeIds 覆盖率）
 * + start→end 演进轨迹（透传 start_state/end_state 字符串）+ regressions 计数。
 *
 * **不判「挣得」**（语义归 L2）。L1 只产机械事实。
 *
 * @param growthCurves   growth_curve 数组（readGrowthCurves 单源归一产出，arc-coverage.ts）。
 * @param writtenEpisodeIds 已写章节 id 集合（用于覆盖率统计；空 = 单章/首章，所有进度降级 0）。
 */
export function collectArcCandidates(
  growthCurves: GrowthCurve[] | undefined,
  writtenEpisodeIds: readonly string[],
): ArcCandidate[] {
  if (!growthCurves || growthCurves.length === 0) return [];
  const writtenSet = new Set(writtenEpisodeIds);
  return growthCurves.map((curve) => {
    // 防御（CR-001）：caller 可能传 raw 未 parse 数据（绕过 readGrowthCurves / safeParse 失败的结构直传）。
    // ?? [] 只挡 null/undefined 不挡非数组（turning_points="foo" → flatMap 抛）；用 Array.isArray 守卫兜底非数组形态。
    const turningPoints = Array.isArray(curve.turning_points) ? curve.turning_points : [];
    const regressions = Array.isArray(curve.regressions) ? curve.regressions : [];
    const linkedIds = Array.isArray(curve.linked_episode_ids) ? curve.linked_episode_ids : [];
    const turningPointEpisodeIds = Array.from(
      new Set(
        turningPoints.flatMap((tp) => {
          // 元素形态守卫：tp 可能是非 object（坏数据），tp.linked_episode_ids 可能是非数组。
          if (!tp || typeof tp !== 'object') return [];
          const ids = (tp as { linked_episode_ids?: unknown }).linked_episode_ids;
          return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
        }),
      ),
    );
    const turningPointsTouchedWritten = turningPointEpisodeIds.filter((ep) =>
      writtenSet.has(ep),
    ).length;
    const linkedInWritten = linkedIds.filter((ep) => writtenSet.has(ep));
    return {
      character_id: curve.character_id,
      start_state: curve.start_state,
      ...(curve.wound_or_lack ? { wound_or_lack: curve.wound_or_lack } : {}),
      ...(curve.desire ? { desire: curve.desire } : {}),
      ...(curve.need ? { need: curve.need } : {}),
      turningPointCount: turningPoints.length,
      turningPointsTouchedWritten,
      turningPointEpisodeIds,
      regressionCount: regressions.length,
      ...(curve.end_state ? { end_state: curve.end_state } : {}),
      linkedEpisodeIds: linkedInWritten,
    };
  });
}

/**
 * 线候选汇编（design §4 线推进 missing）。
 *
 * 纯代码：枚举所有 line + outcomeType/themeRef/worldEventRef 标注状态（存在性检查）+ 已写章节涉及该线的场数
 * （lineTags 含此 line.id 的场 ∩ 已写章节数）。mirror scene-graph-analytics checkMeshMapping 存在性检查范式
 * （CR-006 边界：只查字段存在性，非引用完整性——引用实体校验归 L2 在拥有外部表时做）。
 *
 * **不判「真推进 / 该浮出」**（语义归 L2）。
 *
 * @param sceneGraph       scene_graph artifact（read 来源；undefined → 空候选）。
 * @param writtenEpisodeIds 已写章节 id 集合。
 */
/** 内部只读辅助：从 SceneLine 确定性推导五族剧情线家族（自足实现，不依赖并行编辑的新导出）。 */
function inferLineFamilyInternal(
  line: unknown,
): 'continuous' | 'prerequisite' | 'delayed' | 'foreshadowing' | 'pacing_side' | undefined {
  if (!line || typeof line !== 'object') return undefined;
  const rec = line as { line_family?: unknown; line_function?: unknown };
  if (
    rec.line_family === 'continuous' ||
    rec.line_family === 'prerequisite' ||
    rec.line_family === 'delayed' ||
    rec.line_family === 'foreshadowing' ||
    rec.line_family === 'pacing_side'
  ) {
    return rec.line_family;
  }
  if (typeof rec.line_function !== 'string') return undefined;
  const fn = rec.line_function.trim();
  if (!fn) return undefined;
  if (fn.startsWith('持续线') || fn.startsWith('continuous')) return 'continuous';
  if (fn.startsWith('前提线') || fn.startsWith('prerequisite')) return 'prerequisite';
  if (fn.startsWith('延时线') || fn.startsWith('delayed')) return 'delayed';
  if (fn.startsWith('伏笔线') || fn.startsWith('foreshadowing')) return 'foreshadowing';
  if (fn.startsWith('支线') || fn.startsWith('节奏支线') || fn.startsWith('pacing_side'))
    return 'pacing_side';
  return undefined;
}

function normalizeStringArray(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

function readTrimmedNonEmpty(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasNonEmptyStringEntry(raw: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(raw)) return false;
  return raw.some((item: unknown) => readTrimmedNonEmpty(item) !== undefined);
}

export function collectLineCandidates(
  sceneGraph: SceneGraph | undefined,
  writtenEpisodeIds: readonly string[],
): LineCandidate[] {
  // 防御（CR-001）：sceneGraph 可能 partial（lines/nodes 字段非数组），用 Array.isArray 守卫（mirror collectArcCandidates）。
  const lines = sceneGraph && Array.isArray(sceneGraph.lines) ? sceneGraph.lines : [];
  const nodes = sceneGraph && Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes : [];
  if (lines.length === 0) return [];
  const writtenSet = new Set(writtenEpisodeIds);
  return lines.map((line: SceneLine) => {
    // lineTags 元素形态守卫：n.lineTags 可能是非数组（CR-001），filter 前先校验。
    const sceneCountInWrittenEpisodes = nodes.filter((n) => {
      if (!n || typeof n !== 'object') return false;
      const tags = (n as { lineTags?: unknown }).lineTags;
      if (!Array.isArray(tags) || !tags.includes(line.id)) return false;
      const epId = (n as { episodeId?: unknown }).episodeId;
      return typeof epId === 'string' && writtenSet.has(epId);
    }).length;
    // visibility 抽取（CR-003）：lineVisibilitySchema discriminated union `{status:'open'}` 或
    // `{status:'hidden-until', target}`（creative-fields.ts:1552）；line.visibility 缺/异形默认 'open'。
    const rawVisibility = (line as { visibility?: unknown }).visibility;
    const visibilityStatus: 'open' | 'hidden-until' =
      rawVisibility &&
      typeof rawVisibility === 'object' &&
      (rawVisibility as { status?: unknown }).status === 'hidden-until'
        ? 'hidden-until'
        : 'open';
    const visibilityTarget =
      visibilityStatus === 'hidden-until'
        ? (rawVisibility as { target?: unknown }).target
        : undefined;
    const lineFamily = inferLineFamilyInternal(line);
    const lineFunction = readTrimmedNonEmpty((line as { line_function?: unknown }).line_function);
    const suppliesPrerequisiteFor = normalizeStringArray(
      (line as { supplies_prerequisite_for?: unknown }).supplies_prerequisite_for,
    );
    const weavingMode = readTrimmedNonEmpty((line as { weaving_mode?: unknown }).weaving_mode);
    const rawCadence = (line as { cadence_chapters?: unknown }).cadence_chapters;
    const cadenceChapters =
      typeof rawCadence === 'number' && Number.isFinite(rawCadence) && rawCadence >= 1
        ? Math.floor(rawCadence)
        : undefined;
    return {
      id: line.id,
      name: line.name,
      topology_role: line.topology_role,
      ...(line.mice_type ? { mice_type: line.mice_type } : {}),
      // outcomeType 是 SceneNode 字段非 Line——线级 outcomeType 标注率统计改 L2 prompt 让 LLM 看场级 outcomeType。
      // 这里 line 级只标「线本身是否声明 mice_type」（线叙事单元）。
      outcomeTypeAnnotated: Boolean(line.mice_type),
      hasThemeRef: Boolean(line.themeRef),
      hasWorldEventRef: Boolean(line.worldEventRef),
      sceneCountInWrittenEpisodes,
      ...(line.convergence_target ? { convergence_target: line.convergence_target } : {}),
      visibilityStatus,
      ...(typeof visibilityTarget === 'string' && visibilityTarget.length > 0
        ? { visibilityTarget }
        : {}),
      ...(lineFamily ? { lineFamily } : {}),
      ...(lineFunction ? { lineFunction } : {}),
      ...(suppliesPrerequisiteFor.length > 0 ? { suppliesPrerequisiteFor } : {}),
      ...(weavingMode ? { weavingMode } : {}),
      ...(cadenceChapters !== undefined ? { cadenceChapters } : {}),
    };
  });
}

// 目标弧 payoff 点 sceneMood 软词汇集（L1 扫语义词汇是软提示非裁判，mirror pacing-breath INTENSE_ROLES 范式）。
// 不做语义裁判——只数「目标 mood 字面值命中」机械计数，L2 综合判 payoff 是否真释放。
// CR-007：纯中文词（sceneMood 是中文，'catharsis' 永不匹配）；补 净化/宣泄 catharsis 中文化同义。
const PAYOFF_MOOD_KEYWORDS = [
  '释放',
  '爆发',
  '高潮',
  '达成',
  '兑现',
  '还债',
  '还愿',
  '净化',
  '宣泄',
];

/**
 * 情绪弧候选汇编（design §4 情绪弧挣得 missing，与 5.3 正交）。
 *
 * 纯代码：透传 5.3 emotion-verify flag（数学指纹直传）+ 跨弧 emotion_curve 目标 payoff 点机械计数。
 *
 * **与 5.3 正交**：5.3 算 setpoint/topology/DTW 数学指纹产 flag（机械层）；4.4 消费 flag + 跨弧 emotion_curve
 * 做语义「挣得」裁判（语义层）。5.3 测不出的「payoff 是否真释放 / 转变是否铺垫」归 4.4 L2。
 *
 * **不判「挣得」**（语义归 L2）。L1 只透传 flag + 数 payoff 点机械命中。
 *
 * @param emotionCurve       emotion_curve artifact（Director 产目标轨）。
 * @param emotionVerifyResult 5.3 emotion_verify_result artifact（flag 透传源）。
 */
export function collectEmotionArcCandidates(
  emotionCurve: EmotionCurve | undefined,
  emotionVerifyResult: EmotionVerifyResult | undefined,
): EmotionArcCandidate | null {
  // 两源都缺 → 该类降级（L2 跳过情绪弧维）。
  if (!emotionCurve && !emotionVerifyResult) return null;

  // 防御（CR-001）：emotionCurve?.points 可能是非数组；元素可能非 object。Array.isArray + 元素形态守卫兜底。
  const rawPoints = emotionCurve && Array.isArray(emotionCurve.points) ? emotionCurve.points : [];
  const targetPointCount = rawPoints.length;
  // 目标 payoff 点机械计数：sceneMood 命中软词汇集（L1 软提示，非裁判）。
  const targetPayoffPointCount = rawPoints.filter((p) => {
    if (!p || typeof p !== 'object') return false;
    const mood = (p as { sceneMood?: unknown }).sceneMood;
    return typeof mood === 'string' && PAYOFF_MOOD_KEYWORDS.some((kw) => mood.includes(kw));
  }).length;

  // emotionVerifyResult.flags 防御（CR-001）：可能非数组，Array.isArray 守卫。
  const flags =
    emotionVerifyResult && Array.isArray(emotionVerifyResult.flags)
      ? emotionVerifyResult.flags
      : [];

  return {
    emotionVerifyFlags: flags,
    targetPointCount,
    targetPayoffPointCount,
    emotionVerifyDegraded: emotionVerifyResult?.degraded ?? false,
  };
}

/**
 * Promise 兑现候选汇编（design §4 Promise 兑现 missing-payoff，cross-arc）。
 *
 * 纯代码：resolvePromiseFulfillment 派生每 Promise 兑现态（纯函数，5.3 已用）+ plant/payoff/echoed beat 计数
 * + deadline 已过判定（episode index 严格小于比对，mirror 5.3 emotion-verify-node.ts:120-134 isDeadlinePassed）。
 *
 * **不判「该兑现未兑现 vs 故意留长线 / 真挣得非廉价」**（语义归 L2）。
 *
 * @param promiseRegistry    promise_registry artifact（assemble 注入）。
 * @param currentEpisodeId   本章 episode id（deadline 判定用；undefined → 仅兑现判定，不判过期）。
 * @param indexByEpisodeId   episode id → index map（caller 从 episode_outlines 派生，mirror 5.3 isDeadlinePassed
 *                           index 排序哲学）。CR-002：deadlinePassed 改纯 index 严格比较（`deadlineIdx < currentIdx`），
 *                           替代旧集合法（`writtenSet.has(deadline) && deadline !== currentEpisodeId`）。旧法在
 *                           「两 episode 共享 index」（平行线 / IF 分支）时产假 deadlinePassed：deadlineIdx === currentIdx
 *                           但 id 不同 → 旧法判 passed（错），新法判 not passed（对，mirror 5.3 严格 `<`）。
 *                           undefined → 无法判 index 前后 → graceful false（不造假「已过」）。
 */
export function collectPromiseCandidates(
  promiseRegistry: PromiseRegistry | undefined,
  currentEpisodeId: string | undefined,
  indexByEpisodeId?: ReadonlyMap<string, number>,
): PromiseCandidate[] {
  if (!promiseRegistry || promiseRegistry.promises.length === 0) return [];
  // Story 8.3 S5（4.4 CR-D4）：入口一次 groupBy(promiseId) 预索引（O(B)），per-promise 查 Map——替代
  // per-promise `beats.filter` 全量扫 + resolvePromiseFulfillment 内全量 some 的 O(P×B)。Map 内 push 保
  // 原数组序：ownBeats 顺序 / plantEpisodeIds 去重插入序 / some() 短路结果均与旧全扫逐字等价（filter/
  // some 对同集同序元素结果一致）；孤儿 beat（promiseId 不在 promises）不查即不入，同旧行为。
  const beatsByPromise = new Map<string, PromiseBeat[]>();
  for (const beat of promiseRegistry.beats) {
    const own = beatsByPromise.get(beat.promiseId);
    if (own !== undefined) own.push(beat);
    else beatsByPromise.set(beat.promiseId, [beat]);
  }
  const currentIdx =
    currentEpisodeId !== undefined ? indexByEpisodeId?.get(currentEpisodeId) : undefined;
  return promiseRegistry.promises.map((promise: PromiseEntry) => {
    const ownBeats = beatsByPromise.get(promise.id) ?? [];
    // 预索引传入：resolvePromiseFulfillment 内部按 promiseId 过滤对纯 own 集恒等，结果逐位一致
    // （同族 O(P×B) 一并消解；签名不变，其他调用方零改动）。
    const derivedStatus = resolvePromiseFulfillment(promise, ownBeats);
    const plantEpisodeIds = Array.from(
      new Set(
        ownBeats
          .filter((b) => b.kind === 'plant')
          .map((b) => b.episodeId)
          .filter((ep): ep is string => typeof ep === 'string' && ep.length > 0),
      ),
    );
    const payoffBeatCount = ownBeats.filter((b) => b.kind === 'payoff').length;
    const echoedBeatCount = ownBeats.filter(
      (b) => b.kind === 'advance' || b.kind === 'setback',
    ).length;
    // deadline 已过判定（CR-002）：纯 index 严格小于比较，mirror 5.3 isDeadlinePassed。
    // - deadlineEpisodeId 缺 → false（无 deadline 概念）。
    // - currentEpisodeId 缺 / indexByEpisodeId 缺 → 无 index 排序 → graceful false。
    // - deadlineIdx >= currentIdx（含相等——本章 deadline 仍可能现 payoff；平行线同 index 不计）→ false。
    // - deadlineIdx < currentIdx（前章 deadline 仍 open）→ true（已过未兑现）。
    // L2 信任此机械事实——caller 必须正确派生 indexByEpisodeId（不可全量 episode_outlines id 集，否则未来
    // deadline 误报 passed → 假 Promise.missing-payoff finding）。
    const deadlineIdx =
      promise.deadlineEpisodeId !== undefined
        ? indexByEpisodeId?.get(promise.deadlineEpisodeId)
        : undefined;
    const deadlinePassed =
      derivedStatus === 'open' &&
      currentIdx !== undefined &&
      deadlineIdx !== undefined &&
      deadlineIdx < currentIdx;
    return {
      id: promise.id,
      title: promise.title,
      ...(promise.summary ? { summary: promise.summary } : {}),
      derivedStatus,
      autoFulfill: promise.autoFulfill,
      ...(promise.deadlineEpisodeId ? { deadlineEpisodeId: promise.deadlineEpisodeId } : {}),
      plantEpisodeIds,
      payoffBeatCount,
      echoedBeatCount,
      deadlinePassed,
    };
  });
}

/**
 * 主题候选汇编（design §4 主题挣得 missing）。
 *
 * 纯代码：声明主题（meta.theme / creative_brief.theme 合并去重）+ visual_motif themeMapping（表/中/深）
 * + themeRef 锚定的线（line.themeRef 非空）。
 *
 * **不判「挣得」**（语义归 L2，假信心门红线：词库命中→极性加权→pass/fail 是假信心）。
 *
 * @param projectTheme  project_theme artifact（caller fetch 注入，含 declaredThemes + themeMappings）。
 * @param sceneGraph    scene_graph artifact（read lines for themeRef anchor）。
 */
export function collectThemeCandidates(
  projectTheme: ProjectThemeInput | undefined,
  sceneGraph: SceneGraph | undefined,
): ThemeCandidate | null {
  // 防御：sceneGraph 可能 partial（lines 缺），用 ?? 兜底（mirror collectArcCandidates 防御哲学）。
  const lines = sceneGraph?.lines ?? [];
  if (!projectTheme && !lines.some((l) => l.themeRef)) return null;
  const declaredThemes = projectTheme?.declaredThemes ?? [];
  const themeMappings = projectTheme?.themeMappings ?? [];
  const linesAnchoringTheme = lines
    .filter((l) => l.themeRef)
    .map((l) => ({ lineId: l.id, lineName: l.name, themeRef: l.themeRef! }));
  const coreSellingPoint = readTrimmedNonEmpty(projectTheme?.coreSellingPoint);
  const readerDesireSubstitute = readTrimmedNonEmpty(projectTheme?.readerDesireSubstitute);
  const primaryPlotModes = normalizeStringArray(projectTheme?.primaryPlotModes);
  const sellingPointKeywords = normalizeStringArray(projectTheme?.sellingPointKeywords);
  if (
    declaredThemes.length === 0 &&
    themeMappings.length === 0 &&
    linesAnchoringTheme.length === 0 &&
    !coreSellingPoint &&
    !readerDesireSubstitute &&
    primaryPlotModes.length === 0
  ) {
    return null;
  }
  return {
    declaredThemes,
    themeMappings,
    linesAnchoringTheme,
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(readerDesireSubstitute ? { readerDesireSubstitute } : {}),
    ...(primaryPlotModes.length > 0 ? { primaryPlotModes } : {}),
    ...(sellingPointKeywords.length > 0 ? { sellingPointKeywords } : {}),
  };
}

/**
 * project_theme artifact shape（caller fetch 注入，mirror world_state_snapshot 模式）。
 *
 * write_chapter / closureChainIpc chain 启动前从 project.yaml 抽：meta.theme + creative_brief.theme 合并去重 +
 * asset_cards (type='visual_motif') 的 themeMapping 收集。纯代码查询/汇编（非语义判断）。
 */
export interface ProjectThemeInput {
  /** 声明主题（meta.theme + creative_brief.theme 合并去重，非空字符串）。 */
  declaredThemes: string[];
  /** visual_motif themeMapping（表/中/深，每张视觉母题卡一个条目）。 */
  themeMappings: Array<{
    cardId: string;
    cardName: string;
    surface?: string;
    middle?: string;
    deep?: string;
  }>;
  /** Wave 8 V3：核心卖点原文（透传 L2）。 */
  coreSellingPoint?: string;
  /** Wave 8 V3：读者代入爽感（透传 L2）。 */
  readerDesireSubstitute?: string;
  /** Wave 8 V3：主打情节模式（用于断粮结构命中与透传 L2）。 */
  primaryPlotModes?: string[];
  /** Wave 8 V3：卖点可选上下文线索词（仅透传 L2，严禁纯代码关键词否决门禁）。 */
  sellingPointKeywords?: string[];
}

// ════════════════════════════════════════════════════════════════════════════
// Wave 8 V3 纯代码四大信号 + 黄金前三章具名人物审计函数（严格 ADR-3）
// ════════════════════════════════════════════════════════════════════════════

const HIGH_SUSPENSE_PROMISE_CATEGORIES = new Set([
  'countdown_crisis',
  'revenge_debt',
  'ranking_milestone',
  'setup_payoff',
  'prophecy',
]);

const CORE_EXPECTATION_PROMISE_CATEGORIES = new Set([
  'power_showcase',
  'ranking_milestone',
  'revenge_debt',
  'countdown_crisis',
  'setup_payoff',
]);

function isScopeFreeformExempt(
  ep?: EpisodeOutlineForCompleteness,
  unit?: StoryUnitForCompleteness,
): boolean {
  if (ep?.freeform_override === true) return true;
  if (readTrimmedNonEmpty(ep?.intentional_variance_reason)) return true;
  if (unit?.freeform_override === true) return true;
  if (readTrimmedNonEmpty(unit?.intentional_variance_reason)) return true;
  return false;
}

function getSceneEpisodeIds(scene: unknown): string[] {
  if (!scene || typeof scene !== 'object') return [];
  const s = scene as {
    episodeId?: unknown;
    presentationSpans?: ReadonlyArray<{ episodeId?: unknown }>;
  };
  const out = new Set<string>();
  if (typeof s.episodeId === 'string' && s.episodeId.trim().length > 0) {
    out.add(s.episodeId.trim());
  }
  if (Array.isArray(s.presentationSpans)) {
    for (const span of s.presentationSpans) {
      if (span && typeof span.episodeId === 'string' && span.episodeId.trim().length > 0) {
        out.add(span.episodeId.trim());
      }
    }
  }
  return Array.from(out);
}

/**
 * 检查是否存在跨单元仍处于 `open` 态的持续线（continuous）或延时线（delayed）。
 * 纯图结构拓扑判定：不判语义，只检 visibility / topology_role / line_family / 跨单元或未收束节点。
 */
function hasOpenCrossUnitContinuationLine(
  sceneGraph: SceneGraph | undefined,
  episodes: readonly EpisodeOutlineForCompleteness[],
  targetEpisode: EpisodeOutlineForCompleteness | undefined,
  targetUnit: StoryUnitForCompleteness | undefined,
  indexByEpisodeId: ReadonlyMap<string, number>,
): boolean {
  if (!sceneGraph || !Array.isArray(sceneGraph.lines) || sceneGraph.lines.length === 0) {
    return false;
  }
  const nodes = Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes : [];
  const episodeById = new Map(episodes.map((ep) => [ep.id, ep]));
  const targetEpIdx = targetEpisode !== undefined ? targetEpisode.index : undefined;
  const targetUnitId = targetUnit?.id ?? targetEpisode?.unit_ref;
  const preferredLineRef = readTrimmedNonEmpty(
    targetUnit?.anti_deflation_renewal?.continuous_line_ref,
  );

  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  for (const line of sceneGraph.lines) {
    if (!line || typeof line !== 'object') continue;
    if (line.topology_role === 'offline' || line.topology_role === 'side') continue;
    const rawVis = (line as { visibility?: { status?: unknown } }).visibility;
    if (rawVis && rawVis.status === 'hidden-until') continue;

    const family = inferLineFamilyInternal(line);
    const isContinuation =
      family === 'continuous' ||
      family === 'delayed' ||
      (preferredLineRef !== undefined && line.id === preferredLineRef);
    if (!isContinuation) continue;

    // 若该线收敛锚点已落在当前或更早章节，且之后再无该线节点，则该线已闭合，不再提供跨单元拉力。
    const lineNodes = nodes.filter(
      (n) => Array.isArray(n.lineTags) && n.lineTags.includes(line.id),
    );
    if (lineNodes.length === 0) {
      // 规划期尚未拆场，只要声明了 open 态持续/延时线即视为有效跨单元承接。
      return true;
    }

    let hasNodeBeyondCurrent = false;
    for (const n of lineNodes) {
      const epIds = getSceneEpisodeIds(n);
      for (const epId of epIds) {
        const ep = episodeById.get(epId);
        const epIdx = indexByEpisodeId.get(epId) ?? ep?.index;
        if (targetEpIdx !== undefined && epIdx !== undefined && epIdx > targetEpIdx) {
          hasNodeBeyondCurrent = true;
          break;
        }
        if (targetUnitId && ep?.unit_ref && ep.unit_ref !== targetUnitId) {
          if (targetEpIdx === undefined || epIdx === undefined || epIdx >= targetEpIdx) {
            hasNodeBeyondCurrent = true;
            break;
          }
        }
      }
      if (hasNodeBeyondCurrent) break;
    }
    if (hasNodeBeyondCurrent) return true;

    // 没有未来场时，看 convergence_target 是否尚未在当前/之前完成。
    if (!line.convergence_target) {
      // 若无显式收敛点且该线全部节点都在同一单元内已走完，看是否被明确设为 continuous/delayed 且无收束点。
      return true;
    }
    const targetNode = nodeById.get(line.convergence_target);
    if (!targetNode) return true;
    const convEpIds = getSceneEpisodeIds(targetNode);
    if (convEpIds.length === 0 || targetEpIdx === undefined) return true;
    const closedAtOrBeforeTarget = convEpIds.every((epId) => {
      const idx = indexByEpisodeId.get(epId) ?? episodeById.get(epId)?.index;
      return idx !== undefined && idx <= targetEpIdx;
    });
    if (!closedAtOrBeforeTarget) return true;
  }

  return false;
}

/**
 * 防贤者时间 / 提前泄气纯代码检测（Wave 8 V3，严格 ADR-3）。
 *
 * 产出两类机械结构信号：
 * 1. `premature_desire_deflation`：当高权重期待（`importance >= 0.75`）兑现时，若既无
 *    `anti_deflation_renewal.next_desire_seed`，也无跨单元 `open` 态持续/延时线或本拍新埋高悬念锚/
 *    剩余未闭合高权重期待，产生候选项；
 * 2. `post_climax_void_risk`：当 `climax`/`harvest`（或单元收官集）同时缺失 `next_desire_seed`、
 *    跨单元 `open` 持续/延时线、新悬念锚与集纲 `hook`/`foreshadowing`/`expectation_anchor_refs`/`harvest_hook` 时，
 *    产生候选项。
 *
 * 豁免规则：`structureStrictness === 'literary_freeform'` 直接静默返回 `[]`；
 * 全局或目标章/单元设 `freeform_override` / `intentional_variance_reason` 自动豁免。
 */
export function collectAntiDeflationCandidates(
  input: AntiDeflationAuditInput,
): AntiDeflationCandidate[] {
  if (input.structureStrictness === 'literary_freeform') return [];
  if (input.freeformOverride === true || readTrimmedNonEmpty(input.intentionalVarianceReason)) {
    return [];
  }

  const threshold =
    typeof input.highImportanceThreshold === 'number' &&
    Number.isFinite(input.highImportanceThreshold)
      ? Math.max(0, Math.min(1, input.highImportanceThreshold))
      : HIGH_IMPORTANCE_PROMISE_THRESHOLD;
  const episodes = Array.isArray(input.episodes) ? input.episodes : [];
  const storyUnits = Array.isArray(input.storyUnits) ? input.storyUnits : [];
  const unitById = new Map(storyUnits.map((u) => [u.id, u]));
  const episodeById = new Map(episodes.map((ep) => [ep.id, ep]));

  const indexByEpisodeId = new Map<string, number>();
  if (input.indexByEpisodeId) {
    for (const [k, v] of input.indexByEpisodeId) indexByEpisodeId.set(k, v);
  }
  for (const ep of episodes) {
    if (!indexByEpisodeId.has(ep.id)) indexByEpisodeId.set(ep.id, ep.index);
  }

  const sceneToEpisodeIds = new Map<string, string[]>();
  if (input.sceneGraph && Array.isArray(input.sceneGraph.nodes)) {
    for (const node of input.sceneGraph.nodes) {
      sceneToEpisodeIds.set(node.id, getSceneEpisodeIds(node));
    }
  }

  const promises =
    input.promiseRegistry && Array.isArray(input.promiseRegistry.promises)
      ? input.promiseRegistry.promises
      : [];
  const beats =
    input.promiseRegistry && Array.isArray(input.promiseRegistry.beats)
      ? input.promiseRegistry.beats
      : [];
  const beatsByPromise = new Map<string, PromiseBeat[]>();
  for (const beat of beats) {
    const list = beatsByPromise.get(beat.promiseId);
    if (list) list.push(beat);
    else beatsByPromise.set(beat.promiseId, [beat]);
  }

  const beatEpisodeIds = (beat: PromiseBeat): string[] => {
    const out = new Set<string>();
    if (typeof beat.episodeId === 'string' && beat.episodeId.trim().length > 0) {
      out.add(beat.episodeId.trim());
    }
    if (typeof beat.sceneRef === 'string') {
      for (const epId of sceneToEpisodeIds.get(beat.sceneRef) ?? []) out.add(epId);
    }
    return Array.from(out);
  };

  const candidates: AntiDeflationCandidate[] = [];
  const targetEpisode = input.currentEpisodeId
    ? episodeById.get(input.currentEpisodeId)
    : undefined;
  const targetUnit = targetEpisode?.unit_ref ? unitById.get(targetEpisode.unit_ref) : undefined;

  const hasNewHighSuspenseAnchorForScope = (
    ep: EpisodeOutlineForCompleteness | undefined,
    unit: StoryUnitForCompleteness | undefined,
    fulfilledIdsSet: ReadonlySet<string>,
  ): boolean => {
    // 1. 集纲显式挂载了期待锚或高潮四重结算 next_hook
    if (hasNonEmptyStringEntry(ep?.expectation_anchor_refs)) {
      return true;
    }
    if (readTrimmedNonEmpty(ep?.climax_stakes_card?.payoff_settlement?.next_hook)) {
      return true;
    }

    const scopeEpisodeIds = new Set<string>();
    if (ep) {
      // 指定目标章时，“本拍新埋”严格限定为本拍（当前章）新埋入的悬念锚，不拿多章前旧伏笔冒充。
      scopeEpisodeIds.add(ep.id);
    } else if (unit) {
      const unitEps = episodes
        .filter((e) => e.unit_ref === unit.id)
        .sort((a, b) => a.index - b.index);
      const closingEps = unitEps.filter(
        (e) => e.unit_phase === 'climax' || e.unit_phase === 'harvest',
      );
      const targetEps = closingEps.length > 0 ? closingEps : unitEps.slice(-1);
      for (const e of targetEps) scopeEpisodeIds.add(e.id);
    }

    for (const p of promises) {
      if (fulfilledIdsSet.has(p.id)) continue;
      const own = beatsByPromise.get(p.id) ?? [];
      const derived = resolvePromiseFulfillment(p, own);
      if (derived !== 'open') continue;

      const importance =
        typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
      // 仍有其他未闭合的高权重期待（>= threshold）维持长程拉力
      if (importance >= threshold) return true;

      // 本拍/本单元新埋入了高悬念锚（importance >= 0.6 或高悬念分类）
      const isHighSuspense =
        importance >= 0.6 ||
        (typeof p.category === 'string' && HIGH_SUSPENSE_PROMISE_CATEGORIES.has(p.category));
      if (!isHighSuspense) continue;

      const plantedInScope = own.some((b) => {
        if (b.kind !== 'plant') return false;
        if (scopeEpisodeIds.size === 0) return true;
        return beatEpisodeIds(b).some((id) => scopeEpisodeIds.has(id));
      });
      if (plantedInScope) return true;
    }

    return false;
  };

  // ── 检测 1：premature_desire_deflation（高权重期待 importance >= 0.75 兑现时防提前泄气）──
  const fulfilledHighPromises: PromiseEntry[] = [];
  for (const p of promises) {
    const importance =
      typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
    if (importance < threshold) continue;
    const own = beatsByPromise.get(p.id) ?? [];
    const derived = resolvePromiseFulfillment(p, own);
    const hasPayoffInCurrent =
      input.currentEpisodeId !== undefined &&
      own.some((b) => b.kind === 'payoff' && beatEpisodeIds(b).includes(input.currentEpisodeId!));
    const resolvedInCurrent =
      input.currentEpisodeId !== undefined && p.resolvedChapter === input.currentEpisodeId;
    const isFulfilledWithoutEpisodeMetadata =
      derived === 'fulfilled' &&
      p.resolvedChapter === undefined &&
      !own.some((b) => b.kind === 'payoff' && beatEpisodeIds(b).length > 0);

    if (input.currentEpisodeId !== undefined) {
      if (hasPayoffInCurrent || resolvedInCurrent || isFulfilledWithoutEpisodeMetadata) {
        fulfilledHighPromises.push(p);
      }
    } else if (derived === 'fulfilled' || own.some((b) => b.kind === 'payoff')) {
      fulfilledHighPromises.push(p);
    }
  }

  if (fulfilledHighPromises.length > 0 && !isScopeFreeformExempt(targetEpisode, targetUnit)) {
    const fulfilledIds = fulfilledHighPromises.map((p) => p.id);
    const fulfilledIdSet = new Set(fulfilledIds);
    const hasNextDesireSeed =
      Boolean(readTrimmedNonEmpty(targetUnit?.anti_deflation_renewal?.next_desire_seed)) ||
      (targetUnit === undefined &&
        storyUnits.some((u) =>
          Boolean(readTrimmedNonEmpty(u.anti_deflation_renewal?.next_desire_seed)),
        ));
    const hasOpenContinuationLine = hasOpenCrossUnitContinuationLine(
      input.sceneGraph,
      episodes,
      targetEpisode,
      targetUnit,
      indexByEpisodeId,
    );
    const hasNewHighSuspenseAnchor = hasNewHighSuspenseAnchorForScope(
      targetEpisode,
      targetUnit,
      fulfilledIdSet,
    );
    const hasEpisodeHookOrForeshadowing = Boolean(
      readTrimmedNonEmpty(targetEpisode?.hook) ||
        hasNonEmptyStringEntry(targetEpisode?.foreshadowing) ||
        hasNonEmptyStringEntry(targetEpisode?.expectation_anchor_refs) ||
        readTrimmedNonEmpty(targetUnit?.six_steps?.harvest_hook),
    );

    if (!hasNextDesireSeed && !hasOpenContinuationLine && !hasNewHighSuspenseAnchor) {
      const targetId = input.currentEpisodeId ?? targetUnit?.id ?? fulfilledIds[0];
      const targetLabel =
        targetEpisode?.title ?? targetUnit?.title ?? fulfilledHighPromises[0].title;
      candidates.push({
        code: 'premature_desire_deflation',
        scope: 'chapter_payoff',
        targetId,
        ...(targetLabel ? { targetLabel } : {}),
        fulfilledHighImportancePromiseIds: fulfilledIds,
        missingRenewalSignals: {
          hasNextDesireSeed,
          hasOpenContinuationLine,
          hasNewHighSuspenseAnchor,
          hasEpisodeHookOrForeshadowing,
        },
        summary: `高权重期待（${fulfilledIds.join('、')}）兑现时既无 anti_deflation_renewal.next_desire_seed，也无跨单元 open 态持续/延时线或新埋高悬念锚，存在提前泄气/贤者时间风险`,
      });
    }
  }

  // ── 检测 2：post_climax_void_risk（规划期 / 单元高潮与收官防贤者时间空档）──
  const epsToInspect: EpisodeOutlineForCompleteness[] =
    targetEpisode !== undefined
      ? targetEpisode.unit_phase === 'climax' || targetEpisode.unit_phase === 'harvest'
        ? [targetEpisode]
        : []
      : episodes.filter((ep) => ep.unit_phase === 'climax' || ep.unit_phase === 'harvest');

  const seenVoidTargets = new Set<string>();
  const fulfilledIdsAll = new Set(fulfilledHighPromises.map((p) => p.id));

  for (const ep of epsToInspect) {
    const unit = ep.unit_ref ? unitById.get(ep.unit_ref) : undefined;
    if (isScopeFreeformExempt(ep, unit)) continue;

    // 同一单元内若有 climax + harvest 连续两集，只看收官态避免重复刷屏；若仅单集则直接检。
    const scopeKey = unit ? `unit:${unit.id}` : `ep:${ep.id}`;
    if (unit) {
      const unitEps = episodes.filter((e) => e.unit_ref === unit.id);
      const hasHarvestInUnit = unitEps.some((e) => e.unit_phase === 'harvest');
      if (hasHarvestInUnit && ep.unit_phase === 'climax' && targetEpisode === undefined) {
        continue;
      }
    }
    if (seenVoidTargets.has(scopeKey)) continue;

    const hasNextDesireSeed = Boolean(
      readTrimmedNonEmpty(unit?.anti_deflation_renewal?.next_desire_seed) ||
        readTrimmedNonEmpty(ep.climax_stakes_card?.payoff_settlement?.next_hook),
    );
    const hasOpenContinuationLine = hasOpenCrossUnitContinuationLine(
      input.sceneGraph,
      episodes,
      ep,
      unit,
      indexByEpisodeId,
    );
    const hasNewHighSuspenseAnchor = hasNewHighSuspenseAnchorForScope(ep, unit, fulfilledIdsAll);
    const hasEpisodeHookOrForeshadowing = Boolean(
      readTrimmedNonEmpty(ep.hook) ||
        hasNonEmptyStringEntry(ep.foreshadowing) ||
        hasNonEmptyStringEntry(ep.expectation_anchor_refs) ||
        readTrimmedNonEmpty(unit?.six_steps?.harvest_hook),
    );

    if (
      !hasNextDesireSeed &&
      !hasOpenContinuationLine &&
      !hasNewHighSuspenseAnchor &&
      !hasEpisodeHookOrForeshadowing
    ) {
      seenVoidTargets.add(scopeKey);
      const targetId = unit ? unit.id : ep.id;
      const targetLabel = unit?.title ?? ep.title;
      candidates.push({
        code: 'post_climax_void_risk',
        scope: unit ? 'story_unit' : 'episode',
        targetId,
        ...(targetLabel ? { targetLabel } : {}),
        fulfilledHighImportancePromiseIds: fulfilledHighPromises.map((p) => p.id),
        missingRenewalSignals: {
          hasNextDesireSeed,
          hasOpenContinuationLine,
          hasNewHighSuspenseAnchor,
          hasEpisodeHookOrForeshadowing,
        },
        summary: `高潮/收官节点「${targetLabel ?? targetId}」缺少 next_desire_seed、跨单元 open 持续/延时线、新悬念锚与章末钩子，存在高潮后贤者时间空档风险`,
      });
    }
  }

  return candidates;
}

/**
 * 连续 N 章核心卖点断粮扫描器（Wave 8 V3，严格 ADR-3 纯结构计数）。
 *
 * 规则：
 * - `structureStrictness === 'literary_freeform'` 或全局 `freeformOverride` / `intentionalVarianceReason` → 自动豁免返回 `null`；
 * - 末尾/当前章本身处于 `freeform_override` / `intentional_variance_reason` → 自动豁免返回 `null`；
 * - 严格按结构锚点计数（`selling_point_beat === true`、`primary_plot_modes` 结构命中、或 core 期待/主线推进节拍），
 *   **严禁**用 `selling_point_keywords` 做纯代码关键词匹配或否决门禁——`selling_point_keywords` 仅透传 L2 语义核查！
 */
export function collectSellingPointStarvationCandidate(
  input: SellingPointStarvationInput,
): SellingPointStarvationCandidate | null {
  if (input.structureStrictness === 'literary_freeform') return null;
  if (input.freeformOverride === true || readTrimmedNonEmpty(input.intentionalVarianceReason)) {
    return null;
  }

  const rawEpisodes = Array.isArray(input.episodes) ? input.episodes : [];
  if (rawEpisodes.length === 0) return null;

  const strictness: 'commercial_tight' | 'balanced_organic' =
    input.structureStrictness === 'commercial_tight' ? 'commercial_tight' : 'balanced_organic';

  const resolveThreshold = (): number => {
    if (
      typeof input.maxStarvationChapters === 'number' &&
      Number.isFinite(input.maxStarvationChapters) &&
      input.maxStarvationChapters >= 1
    ) {
      return Math.floor(input.maxStarvationChapters);
    }
    const rulerDirect = input.plotRuler?.sellingPointMaxStarvationChapters;
    if (typeof rulerDirect === 'number' && Number.isFinite(rulerDirect) && rulerDirect >= 1) {
      return Math.floor(rulerDirect);
    }
    const rulerNested = input.plotRuler?.emotionThresholds?.sellingPointStarvationChapters;
    if (typeof rulerNested === 'number' && Number.isFinite(rulerNested) && rulerNested >= 1) {
      return Math.floor(rulerNested);
    }
    return DEFAULT_STARVATION_CHAPTERS_BY_STRICTNESS[strictness];
  };
  const thresholdChapters = resolveThreshold();

  const sorted = [...rawEpisodes]
    .filter(
      (ep) =>
        ep &&
        typeof ep.id === 'string' &&
        typeof ep.index === 'number' &&
        Number.isFinite(ep.index),
    )
    .sort((a, b) => a.index - b.index);
  if (sorted.length === 0) return null;

  let windowEpisodes = sorted;
  if (input.currentEpisodeId) {
    const currentEp = sorted.find((ep) => ep.id === input.currentEpisodeId);
    if (currentEp) {
      windowEpisodes = sorted.filter((ep) => ep.index <= currentEp.index);
    }
  } else if (Array.isArray(input.writtenEpisodeIds) && input.writtenEpisodeIds.length > 0) {
    const writtenSet = new Set(input.writtenEpisodeIds);
    const filtered = sorted.filter((ep) => writtenSet.has(ep.id));
    if (filtered.length > 0) windowEpisodes = filtered;
  }
  if (windowEpisodes.length === 0) return null;

  const storyUnits = Array.isArray(input.storyUnits) ? input.storyUnits : [];
  const unitById = new Map(storyUnits.map((u) => [u.id, u]));

  // 末尾（当前）章开启 freeform_override / intentional_variance_reason 时直接自动豁免，绝不打扰留白章。
  const latestEp = windowEpisodes[windowEpisodes.length - 1];
  const latestUnit = latestEp.unit_ref ? unitById.get(latestEp.unit_ref) : undefined;
  if (isScopeFreeformExempt(latestEp, latestUnit)) return null;

  const primaryPlotModes = normalizeStringArray(input.primaryPlotModes);
  const primaryModeSet = new Set(primaryPlotModes);
  const sellingPointKeywords = normalizeStringArray(input.sellingPointKeywords);

  // 预索引 promise core 期待节拍命中章节
  const coreExpectationEpisodeIds = new Set<string>();
  const sceneToEpIds = new Map<string, string[]>();
  const coreSceneEpisodeIds = new Set<string>();

  if (input.sceneGraph && Array.isArray(input.sceneGraph.nodes)) {
    const lines = Array.isArray(input.sceneGraph.lines) ? input.sceneGraph.lines : [];
    const mainlineFamilyLineIds = new Set<string>();
    for (const l of lines) {
      const fam = inferLineFamilyInternal(l);
      if (fam === 'continuous' || fam === 'prerequisite') {
        mainlineFamilyLineIds.add(l.id);
      }
    }
    for (const node of input.sceneGraph.nodes) {
      const epIds = getSceneEpisodeIds(node);
      sceneToEpIds.set(node.id, epIds);
      const isCoreAnchor = node.role === 'core-anchor';
      const isFiveFamilyMainlineBeat =
        mainlineFamilyLineIds.size > 0 &&
        Array.isArray(node.lineTags) &&
        node.lineTags.some((t) => mainlineFamilyLineIds.has(t)) &&
        node.pacingRole !== '喘息';
      if (isCoreAnchor || isFiveFamilyMainlineBeat) {
        for (const epId of epIds) coreSceneEpisodeIds.add(epId);
      }
    }
  }

  if (input.promiseRegistry && Array.isArray(input.promiseRegistry.promises)) {
    const corePromiseIds = new Set<string>();
    for (const p of input.promiseRegistry.promises) {
      const importance =
        typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
      const isCore =
        importance >= HIGH_IMPORTANCE_PROMISE_THRESHOLD ||
        (typeof p.category === 'string' && CORE_EXPECTATION_PROMISE_CATEGORIES.has(p.category));
      if (isCore) corePromiseIds.add(p.id);
    }
    if (Array.isArray(input.promiseRegistry.beats)) {
      for (const beat of input.promiseRegistry.beats) {
        if (!corePromiseIds.has(beat.promiseId)) continue;
        if (typeof beat.episodeId === 'string' && beat.episodeId.trim().length > 0) {
          coreExpectationEpisodeIds.add(beat.episodeId.trim());
        }
        if (typeof beat.sceneRef === 'string') {
          for (const epId of sceneToEpIds.get(beat.sceneRef) ?? []) {
            coreExpectationEpisodeIds.add(epId);
          }
        }
      }
    }
  }

  const starvedReversed: string[] = [];
  let freeformSkippedCount = 0;

  for (let i = windowEpisodes.length - 1; i >= 0; i--) {
    const ep = windowEpisodes[i];
    const unit = ep.unit_ref ? unitById.get(ep.unit_ref) : undefined;
    if (isScopeFreeformExempt(ep, unit)) {
      freeformSkippedCount++;
      continue;
    }

    const hasSellingPointBeat = ep.selling_point_beat === true;
    const epOrUnitMode = readTrimmedNonEmpty(ep.plot_mode) ?? readTrimmedNonEmpty(unit?.plot_mode);
    const hasPrimaryPlotModeHit =
      primaryModeSet.size > 0 && epOrUnitMode !== undefined && primaryModeSet.has(epOrUnitMode);
    const hasCoreExpectationOrMainlineBeat =
      hasNonEmptyStringEntry(ep.expectation_anchor_refs) ||
      coreExpectationEpisodeIds.has(ep.id) ||
      coreSceneEpisodeIds.has(ep.id) ||
      ep.unit_phase === 'climax';

    if (hasSellingPointBeat || hasPrimaryPlotModeHit || hasCoreExpectationOrMainlineBeat) {
      break;
    }
    starvedReversed.push(ep.id);
  }

  const consecutiveStarvationChapters = starvedReversed.length;
  if (consecutiveStarvationChapters < thresholdChapters) {
    return null;
  }

  const starvedEpisodeIds = starvedReversed.reverse();
  const coreSellingPoint = readTrimmedNonEmpty(input.coreSellingPoint);
  const readerDesireSubstitute = readTrimmedNonEmpty(input.readerDesireSubstitute);

  return {
    code: 'selling_point_starvation',
    consecutiveStarvationChapters,
    thresholdChapters,
    starvedEpisodeIds,
    windowStats: {
      sellingPointBeatCount: 0,
      primaryPlotModeHitCount: 0,
      coreExpectationOrMainlineBeatCount: 0,
      freeformSkippedCount,
    },
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(readerDesireSubstitute ? { readerDesireSubstitute } : {}),
    primaryPlotModes,
    ...(sellingPointKeywords.length > 0 ? { sellingPointKeywords } : {}),
    summary: `连续 ${consecutiveStarvationChapters} 章（阈值 ${thresholdChapters} 章，涉及 ${starvedEpisodeIds.join(' → ')}）未见 selling_point_beat、主打模式或核心期待/主线推进结构锚点，已递交 L2 核查是否存在核心卖点断粮`,
  };
}

interface NormalizedUnitForMonotony {
  unitId: string;
  title?: string;
  chapterCount?: number;
  phaseRatios?: { setup: number; escalate: number; climax: number; harvest: number };
  reboundPeakHeight?: number;
  reboundPeakPosition?: number;
  plotMode?: string;
  endsWithHardCliffhanger?: boolean;
  exempt: boolean;
}

/**
 * 反套路同质化检测器（Wave 8 V3，纯代码反向抓“流水线死板”，严格 ADR-3）。
 *
 * 当连续 `>= minConsecutiveUnits`（默认 3）个非豁免 `StoryUnit` 出现：
 * 1. `rigid_cadence_clone`：章数几乎相同 + 四拍比例几乎复制 + 压爽波峰高度/位置几乎一致；
 * 2. `repeated_plot_mode`：连续复读同一种 `plot_mode`；
 * 3. `repeated_hard_cliffhanger`：连续多个单元全部强断章收尾；
 * 发射 `anti_formulaic_monotony` 温和结构提示（`🎭 节奏过于工整（谨防流水线审美疲劳）`）。
 * 任何带有 `intentional_variance_reason` 或 `freeform_override` 的单元自动豁免并打断同质化连击。
 */
export function collectAntiFormulaicMonotonyCandidates(
  input: AntiFormulaicMonotonyInput,
): AntiFormulaicMonotonyCandidate[] {
  if (readTrimmedNonEmpty(input.intentionalVarianceReason)) return [];

  const minUnits =
    typeof input.minConsecutiveUnits === 'number' &&
    Number.isFinite(input.minConsecutiveUnits) &&
    input.minConsecutiveUnits >= 2
      ? Math.floor(input.minConsecutiveUnits)
      : DEFAULT_ANTI_FORMULAIC_MIN_UNITS;
  const chapterSpanTolerance =
    typeof input.chapterSpanTolerance === 'number' &&
    Number.isFinite(input.chapterSpanTolerance) &&
    input.chapterSpanTolerance >= 0
      ? input.chapterSpanTolerance
      : 1;
  const phaseRatioTolerance =
    typeof input.phaseRatioTolerance === 'number' &&
    Number.isFinite(input.phaseRatioTolerance) &&
    input.phaseRatioTolerance >= 0
      ? input.phaseRatioTolerance
      : 0.05;
  const peakTolerance =
    typeof input.peakTolerance === 'number' &&
    Number.isFinite(input.peakTolerance) &&
    input.peakTolerance >= 0
      ? input.peakTolerance
      : 0.1;

  const episodes = Array.isArray(input.episodes)
    ? [...input.episodes].sort((a, b) => a.index - b.index)
    : [];
  const episodesByUnit = new Map<string, EpisodeOutlineForCompleteness[]>();
  for (const ep of episodes) {
    if (!ep.unit_ref) continue;
    const list = episodesByUnit.get(ep.unit_ref);
    if (list) list.push(ep);
    else episodesByUnit.set(ep.unit_ref, [ep]);
  }

  const telemetryByUnit = new Map<string, StoryUnitTelemetryForMonotony>();
  const orderedIds: string[] = [];
  const seenIds = new Set<string>();
  const storyUnits = Array.isArray(input.storyUnits) ? input.storyUnits : [];
  const unitById = new Map<string, StoryUnitForCompleteness>();

  for (const u of storyUnits) {
    if (!u || typeof u.id !== 'string' || !u.id.trim()) continue;
    unitById.set(u.id, u);
    if (!seenIds.has(u.id)) {
      seenIds.add(u.id);
      orderedIds.push(u.id);
    }
  }
  for (const t of input.unitTelemetry ?? []) {
    if (!t || typeof t.unitId !== 'string' || !t.unitId.trim()) continue;
    telemetryByUnit.set(t.unitId, t);
    if (!seenIds.has(t.unitId)) {
      seenIds.add(t.unitId);
      orderedIds.push(t.unitId);
    }
  }

  if (orderedIds.length < minUnits) return [];

  const normalizedUnits: NormalizedUnitForMonotony[] = orderedIds.map((unitId) => {
    const unit = unitById.get(unitId);
    const tel = telemetryByUnit.get(unitId);
    const unitEps = episodesByUnit.get(unitId) ?? [];

    const exempt = Boolean(
      unit?.freeform_override === true ||
        readTrimmedNonEmpty(unit?.intentional_variance_reason) ||
        tel?.freeformOverride === true ||
        readTrimmedNonEmpty(tel?.intentionalVarianceReason),
    );

    const chapterCount =
      typeof tel?.chapterCount === 'number' &&
      Number.isFinite(tel.chapterCount) &&
      tel.chapterCount > 0
        ? Math.floor(tel.chapterCount)
        : unitEps.length > 0
          ? unitEps.length
          : typeof unit?.estimated_episodes === 'number' &&
              Number.isFinite(unit.estimated_episodes) &&
              unit.estimated_episodes > 0
            ? Math.floor(unit.estimated_episodes)
            : undefined;

    let phaseRatios: NormalizedUnitForMonotony['phaseRatios'];
    if (tel?.phaseDistribution) {
      const pd = tel.phaseDistribution;
      const sum =
        Math.max(0, pd.setup) +
        Math.max(0, pd.escalate) +
        Math.max(0, pd.climax) +
        Math.max(0, pd.harvest);
      if (sum > 0 && Number.isFinite(sum)) {
        phaseRatios = {
          setup: Math.max(0, pd.setup) / sum,
          escalate: Math.max(0, pd.escalate) / sum,
          climax: Math.max(0, pd.climax) / sum,
          harvest: Math.max(0, pd.harvest) / sum,
        };
      }
    } else if (unitEps.length > 0) {
      let setup = 0;
      let escalate = 0;
      let climax = 0;
      let harvest = 0;
      for (const ep of unitEps) {
        if (ep.unit_phase === 'setup') setup++;
        else if (ep.unit_phase === 'escalate') escalate++;
        else if (ep.unit_phase === 'climax') climax++;
        else if (ep.unit_phase === 'harvest') harvest++;
      }
      const sum = setup + escalate + climax + harvest;
      if (sum > 0) {
        phaseRatios = {
          setup: setup / sum,
          escalate: escalate / sum,
          climax: climax / sum,
          harvest: harvest / sum,
        };
      }
    }

    const reboundPeakHeight =
      typeof tel?.reboundPeakHeight === 'number' && Number.isFinite(tel.reboundPeakHeight)
        ? tel.reboundPeakHeight
        : undefined;

    let reboundPeakPosition =
      typeof tel?.reboundPeakPosition === 'number' && Number.isFinite(tel.reboundPeakPosition)
        ? tel.reboundPeakPosition
        : undefined;
    if (reboundPeakPosition === undefined && unitEps.length > 0) {
      const climaxIdx = unitEps.findIndex((ep) => ep.unit_phase === 'climax');
      if (climaxIdx >= 0) {
        reboundPeakPosition = unitEps.length === 1 ? 1 : climaxIdx / (unitEps.length - 1);
      }
    }

    const plotMode = readTrimmedNonEmpty(tel?.plotMode) ?? readTrimmedNonEmpty(unit?.plot_mode);

    let endsWithHardCliffhanger: boolean | undefined = tel?.endsWithHardCliffhanger;
    if (endsWithHardCliffhanger === undefined && unitEps.length > 0) {
      const lastEp = unitEps[unitEps.length - 1];
      endsWithHardCliffhanger =
        Boolean(readTrimmedNonEmpty(lastEp.hook)) && lastEp.unit_phase !== 'harvest';
    }

    return {
      unitId,
      title: tel?.title ?? unit?.title,
      chapterCount,
      phaseRatios,
      reboundPeakHeight,
      reboundPeakPosition,
      plotMode,
      endsWithHardCliffhanger,
      exempt,
    };
  });

  const candidates: AntiFormulaicMonotonyCandidate[] = [];

  // ── 1. rigid_cadence_clone：章数几乎相同 + 四拍比例完全复制 + 压爽波峰高度/位置几乎一致 ──
  const checkCadenceWindow = (slice: readonly NormalizedUnitForMonotony[]) => {
    if (slice.some((u) => u.exempt || u.chapterCount === undefined || !u.phaseRatios)) {
      return null;
    }
    const counts = slice.map((u) => u.chapterCount as number);
    if (Math.max(...counts) - Math.min(...counts) > chapterSpanTolerance) return null;

    let maxPhaseRatioDelta = 0;
    for (const key of ['setup', 'escalate', 'climax', 'harvest'] as const) {
      const vals = slice.map((u) => u.phaseRatios![key]);
      const delta = Math.max(...vals) - Math.min(...vals);
      if (delta > phaseRatioTolerance + 1e-9) return null;
      if (delta > maxPhaseRatioDelta) maxPhaseRatioDelta = delta;
    }

    const heights = slice
      .map((u) => u.reboundPeakHeight)
      .filter((v): v is number => v !== undefined);
    let maxPeakHeightDelta: number | undefined;
    if (heights.length > 0) {
      if (heights.length !== slice.length) return null;
      maxPeakHeightDelta = Math.max(...heights) - Math.min(...heights);
      if (maxPeakHeightDelta > peakTolerance + 1e-9) return null;
    }

    const positions = slice
      .map((u) => u.reboundPeakPosition)
      .filter((v): v is number => v !== undefined);
    let maxPeakPositionDelta: number | undefined;
    if (positions.length > 0) {
      if (positions.length !== slice.length) return null;
      maxPeakPositionDelta = Math.max(...positions) - Math.min(...positions);
      if (maxPeakPositionDelta > peakTolerance + 1e-9) return null;
    }

    return { counts, maxPhaseRatioDelta, maxPeakHeightDelta, maxPeakPositionDelta };
  };

  let idx = 0;
  while (idx <= normalizedUnits.length - minUnits) {
    const initial = checkCadenceWindow(normalizedUnits.slice(idx, idx + minUnits));
    if (!initial) {
      idx++;
      continue;
    }
    let end = idx + minUnits;
    let best = initial;
    while (end < normalizedUnits.length) {
      const extended = checkCadenceWindow(normalizedUnits.slice(idx, end + 1));
      if (!extended) break;
      best = extended;
      end++;
    }
    const run = normalizedUnits.slice(idx, end);
    const unitIds = run.map((u) => u.unitId);
    candidates.push({
      code: 'anti_formulaic_monotony',
      severity: 'info',
      pattern: 'rigid_cadence_clone',
      unitIds,
      label: ANTI_FORMULAIC_MONOTONY_LABEL,
      message: `${ANTI_FORMULAIC_MONOTONY_LABEL}：连续 ${run.length} 个单元（${unitIds.join(' → ')}）章数（${best.counts.join('/')}）、四拍比例与波峰形态高度雷同`,
      metrics: {
        consecutiveUnits: run.length,
        chapterCounts: best.counts,
        maxPhaseRatioDelta: Number(best.maxPhaseRatioDelta.toFixed(4)),
        ...(best.maxPeakHeightDelta !== undefined
          ? { maxPeakHeightDelta: Number(best.maxPeakHeightDelta.toFixed(4)) }
          : {}),
        ...(best.maxPeakPositionDelta !== undefined
          ? { maxPeakPositionDelta: Number(best.maxPeakPositionDelta.toFixed(4)) }
          : {}),
      },
      suggestion:
        '可考虑主动穿插 1–2 章极短过渡、慢炖日常留白，或尝试「先小爽后陡压 / 错位和解」打破工整拍点',
    });
    idx = end;
  }

  // ── 2. repeated_plot_mode：连续 >= minUnits 单元复读同一种 plot_mode ──
  let modeStart = 0;
  while (modeStart < normalizedUnits.length) {
    const first = normalizedUnits[modeStart];
    if (first.exempt || !first.plotMode) {
      modeStart++;
      continue;
    }
    let modeEnd = modeStart + 1;
    while (
      modeEnd < normalizedUnits.length &&
      !normalizedUnits[modeEnd].exempt &&
      normalizedUnits[modeEnd].plotMode === first.plotMode
    ) {
      modeEnd++;
    }
    const len = modeEnd - modeStart;
    if (len >= minUnits) {
      const unitIds = normalizedUnits.slice(modeStart, modeEnd).map((u) => u.unitId);
      candidates.push({
        code: 'anti_formulaic_monotony',
        severity: 'info',
        pattern: 'repeated_plot_mode',
        unitIds,
        label: ANTI_FORMULAIC_MONOTONY_LABEL,
        message: `${ANTI_FORMULAIC_MONOTONY_LABEL}：连续 ${len} 个单元（${unitIds.join(' → ')}）重复使用同一情节模式「${first.plotMode}」`,
        metrics: {
          consecutiveUnits: len,
          repeatedPlotMode: first.plotMode,
        },
        suggestion: `可在下一单元交替切入副业调剂、悬疑探索或情感关系等不同 plot_mode 制造阅读呼吸反差（若刻意连写同模式，标记 intentional_variance_reason 即可豁免）`,
      });
    }
    modeStart = modeEnd;
  }

  // ── 3. repeated_hard_cliffhanger：连续 >= minUnits 单元全部强断章收尾 ──
  let cliffStart = 0;
  while (cliffStart < normalizedUnits.length) {
    const first = normalizedUnits[cliffStart];
    if (first.exempt || first.endsWithHardCliffhanger !== true) {
      cliffStart++;
      continue;
    }
    let cliffEnd = cliffStart + 1;
    while (
      cliffEnd < normalizedUnits.length &&
      !normalizedUnits[cliffEnd].exempt &&
      normalizedUnits[cliffEnd].endsWithHardCliffhanger === true
    ) {
      cliffEnd++;
    }
    const len = cliffEnd - cliffStart;
    if (len >= minUnits) {
      const unitIds = normalizedUnits.slice(cliffStart, cliffEnd).map((u) => u.unitId);
      candidates.push({
        code: 'anti_formulaic_monotony',
        severity: 'info',
        pattern: 'repeated_hard_cliffhanger',
        unitIds,
        label: ANTI_FORMULAIC_MONOTONY_LABEL,
        message: `${ANTI_FORMULAIC_MONOTONY_LABEL}：连续 ${len} 个单元（${unitIds.join(' → ')}）均以强断章收尾，容易令读者产生紧绷疲劳`,
        metrics: {
          consecutiveUnits: len,
        },
        suggestion: '建议偶用静景收束、余味留白或人物微妙眼神收尾，形成张弛反差',
      });
    }
    cliffStart = cliffEnd;
  }

  return candidates;
}

const EXTRA_STRUCTURAL_TAGS = new Set([
  'unnamed',
  'extra',
  'crowd',
  'npc-extra',
  'walk-on',
  '无名群演',
  '龙套',
  '群演',
  '路人',
]);

const EXTRA_FUNCTIONAL_ROLES = new Set(['无名群演', '群演', '龙套']);

const CORE_FUNCTIONAL_ROLES = new Set([
  '情绪人物',
  '困境人物',
  '方法人物',
  '冲突人物',
  '伪装人物',
  '全局人物',
]);

function detectUnnamedExtraReason(
  card: GoldenOpeningCharacterCardInput | undefined,
  castFunctionalRole?: string,
): GoldenOpeningExcludedExtra['reason'] | undefined {
  if (card) {
    if (card.characterTier === 'C') return 'tier_c';
    if (card.isUnnamedExtra === true || card.unnamed === true) return 'unnamed_flag';
    if (Array.isArray(card.tags)) {
      for (const t of card.tags) {
        if (typeof t === 'string' && EXTRA_STRUCTURAL_TAGS.has(t.trim().toLowerCase())) {
          return 'extra_tag';
        }
        if (typeof t === 'string' && EXTRA_STRUCTURAL_TAGS.has(t.trim())) {
          return 'extra_tag';
        }
      }
    }
    const cardRole = readTrimmedNonEmpty(card.basics?.functionalRole);
    if (cardRole && EXTRA_FUNCTIONAL_ROLES.has(cardRole)) return 'extra_role';
  }
  const role = readTrimmedNonEmpty(castFunctionalRole);
  if (role && EXTRA_FUNCTIONAL_ROLES.has(role)) return 'extra_role';
  return undefined;
}

/**
 * 黄金前三章具名人物预算审计（Wave 8 V3，纯代码确定性去重统计，结构建议不阻断）。
 *
 * - 统计前 3 章（默认 0-based `episodeIndex <= 2`，若输入全为 1-based 章序亦自动兼容 `index <= 3`）去重具名人物；
 * - 覆盖四类结构来源：`episode.character_progressions`、`scene.assetRefs`/`pov`、`story_units.functional_cast`、`explicitCharacterIds`；
 * - 自动排除非角色卡（location/prop 等）及无名群演（`characterTier === 'C'` / `isUnnamedExtra` / 通用龙套标记）；
 * - 超过预算（默认 5）发射 `golden_opening_cast_overload` 并列出优先可降格为背景众/职称代称的候选名单。
 */
export function auditGoldenOpeningNamedCast(
  input: GoldenOpeningCastAuditInput,
): GoldenOpeningCastAuditResult {
  const maxAllowed =
    typeof input.maxNamedCharacters === 'number' &&
    Number.isFinite(input.maxNamedCharacters) &&
    input.maxNamedCharacters >= 1
      ? Math.floor(input.maxNamedCharacters)
      : DEFAULT_GOLDEN_OPENING_MAX_NAMED_CHARS;
  const openingChapterCount =
    typeof input.openingChapterCount === 'number' &&
    Number.isFinite(input.openingChapterCount) &&
    input.openingChapterCount >= 1
      ? Math.floor(input.openingChapterCount)
      : 3;

  const episodes = Array.isArray(input.episodes) ? input.episodes : [];
  const validEpisodes = episodes.filter(
    (ep) =>
      ep && typeof ep.id === 'string' && typeof ep.index === 'number' && Number.isFinite(ep.index),
  );
  const minEpIndex = validEpisodes.reduce(
    (acc, ep) => Math.min(acc, ep.index),
    Number.POSITIVE_INFINITY,
  );
  const isOneBased = validEpisodes.length > 0 && minEpIndex === 1;
  const isIndexInOpening = (idx: number): boolean =>
    isOneBased ? idx >= 1 && idx <= openingChapterCount : idx >= 0 && idx < openingChapterCount;

  const openingEpisodes = validEpisodes
    .filter((ep) => isIndexInOpening(ep.index))
    .sort((a, b) => a.index - b.index);
  const openingEpisodeIds = openingEpisodes.map((ep) => ep.id);
  const openingEpIdSet = new Set(openingEpisodeIds);
  const openingUnitIds = new Set(
    openingEpisodes
      .map((ep) => readTrimmedNonEmpty(ep.unit_ref))
      .filter((id): id is string => id !== undefined),
  );

  // 构建角色卡查表（严格区分角色卡 vs 地点/道具/势力等非角色资产卡）
  const characterCardById = new Map<string, GoldenOpeningCharacterCardInput>();
  const characterIdByName = new Map<string, string>();
  const nonCharacterCardIds = new Set<string>();
  const hasAssetCardsCatalog = Array.isArray(input.assetCards) && input.assetCards.length > 0;

  for (const card of input.assetCards ?? []) {
    if (!card || typeof card.id !== 'string' || !card.id.trim()) continue;
    const id = card.id.trim();
    if (card.type !== undefined && card.type !== 'character') {
      nonCharacterCardIds.add(id);
      continue;
    }
    characterCardById.set(id, card);
    const name = readTrimmedNonEmpty(card.name);
    if (name && !characterIdByName.has(name)) {
      characterIdByName.set(name, id);
    }
    if (Array.isArray(card.basics?.aliases)) {
      for (const alias of card.basics.aliases) {
        const cleanAlias = readTrimmedNonEmpty(alias);
        if (cleanAlias && !characterIdByName.has(cleanAlias)) {
          characterIdByName.set(cleanAlias, id);
        }
      }
    }
  }

  type SourceKind = GoldenOpeningNamedCastMember['sources'][number];
  interface CastAccumulator {
    characterId: string;
    name: string;
    characterTier?: string;
    functionalRole?: string;
    sources: Set<SourceKind>;
    episodeIds: Set<string>;
  }
  const namedMap = new Map<string, CastAccumulator>();
  const excludedMap = new Map<string, GoldenOpeningExcludedExtra>();

  const recordCharacter = (
    rawRef: string | undefined,
    source: SourceKind,
    episodeId: string | undefined,
    fallbackName?: string,
    castFunctionalRole?: string,
  ) => {
    const cleanRef = readTrimmedNonEmpty(rawRef) ?? readTrimmedNonEmpty(fallbackName);
    if (!cleanRef) return;
    if (nonCharacterCardIds.has(cleanRef)) return;

    const resolvedId = characterCardById.has(cleanRef)
      ? cleanRef
      : (characterIdByName.get(cleanRef) ?? cleanRef);
    const card = characterCardById.get(resolvedId);

    // scene_asset_ref 混合了地点/道具/角色：当提供了 assetCards 目录时，只计已知角色卡
    if (source === 'scene_asset_ref' && hasAssetCardsCatalog && !card) {
      return;
    }

    const displayName =
      readTrimmedNonEmpty(card?.name) ?? readTrimmedNonEmpty(fallbackName) ?? resolvedId;
    const extraReason = detectUnnamedExtraReason(card, castFunctionalRole);
    if (extraReason) {
      if (!excludedMap.has(resolvedId)) {
        excludedMap.set(resolvedId, {
          characterId: resolvedId,
          name: displayName,
          reason: extraReason,
        });
      }
      return;
    }

    const existing = namedMap.get(resolvedId);
    const role =
      readTrimmedNonEmpty(card?.basics?.functionalRole) ?? readTrimmedNonEmpty(castFunctionalRole);
    const tier = readTrimmedNonEmpty(card?.characterTier);
    if (existing) {
      existing.sources.add(source);
      if (episodeId) existing.episodeIds.add(episodeId);
      if (!existing.functionalRole && role) existing.functionalRole = role;
      if (!existing.characterTier && tier) existing.characterTier = tier;
    } else {
      const epSet = new Set<string>();
      if (episodeId) epSet.add(episodeId);
      namedMap.set(resolvedId, {
        characterId: resolvedId,
        name: displayName,
        ...(tier ? { characterTier: tier } : {}),
        ...(role ? { functionalRole: role } : {}),
        sources: new Set<SourceKind>([source]),
        episodeIds: epSet,
      });
    }
  };

  // 来源 1：前 3 章 episode.character_progressions
  for (const ep of openingEpisodes) {
    if (!Array.isArray(ep.character_progressions)) continue;
    for (const prog of ep.character_progressions) {
      recordCharacter(prog?.characterId, 'character_progression', ep.id);
    }
  }

  // 来源 2：前 3 章挂载的 scene.assetRefs 与可选 pov
  if (input.sceneGraph && Array.isArray(input.sceneGraph.nodes)) {
    for (const node of input.sceneGraph.nodes) {
      if (!node || typeof node !== 'object') continue;
      const nodeEpIds = getSceneEpisodeIds(node).filter((id) => openingEpIdSet.has(id));
      const matchedEpId: string | undefined = nodeEpIds[0];
      let inOpening = nodeEpIds.length > 0;
      if (!inOpening && openingEpisodes.length === 0) {
        const chap = node.presentationOrder?.chapter;
        if (
          typeof chap === 'number' &&
          Number.isFinite(chap) &&
          chap >= 0 &&
          chap < openingChapterCount
        ) {
          inOpening = true;
        }
      }
      if (!inOpening) continue;
      if (Array.isArray(node.assetRefs)) {
        for (const ref of node.assetRefs) {
          recordCharacter(ref, 'scene_asset_ref', matchedEpId);
        }
      }
      const rawPov = (node as { pov?: unknown }).pov;
      if (typeof rawPov === 'string') {
        recordCharacter(rawPov, 'scene_asset_ref', matchedEpId);
      }
    }
  }

  // 来源 3：前 3 章涉及 StoryUnit 的 functional_cast
  const storyUnits = Array.isArray(input.storyUnits) ? input.storyUnits : [];
  for (const unit of storyUnits) {
    if (!unit || !Array.isArray(unit.functional_cast)) continue;
    if (openingUnitIds.size > 0 && !openingUnitIds.has(unit.id)) continue;
    const unitOpeningEp = openingEpisodes.find((ep) => ep.unit_ref === unit.id)?.id;
    for (const member of unit.functional_cast) {
      if (typeof member === 'string') {
        recordCharacter(member, 'story_unit_cast', unitOpeningEp);
      } else if (member && typeof member === 'object') {
        recordCharacter(
          member.characterId,
          'story_unit_cast',
          unitOpeningEp,
          member.name,
          member.functionalRole,
        );
      }
    }
  }

  // 来源 4：显式传入的前 3 章角色 ID
  for (const id of input.explicitCharacterIds ?? []) {
    recordCharacter(id, 'explicit', undefined);
  }

  const demotePriority = (m: GoldenOpeningNamedCastMember): number => {
    if (m.characterTier === 'S') return 99;
    if (m.functionalRole === '背景人物') return 1;
    if (m.characterTier === 'B') return 2;
    if (m.characterTier === 'A') return 50;
    if (!m.functionalRole || !CORE_FUNCTIONAL_ROLES.has(m.functionalRole)) return 3;
    return 40;
  };

  const namedCharacters: GoldenOpeningNamedCastMember[] = Array.from(namedMap.values()).map(
    (acc) => {
      const epList = Array.from(acc.episodeIds);
      let demoteCandidate = false;
      let demoteReason: string | undefined;

      if (acc.characterTier !== 'S') {
        if (acc.functionalRole === '背景人物') {
          demoteCandidate = true;
          demoteReason =
            '功能位为「背景人物」，建议降格为无名群演或职称代称（如「灰袍执事」「围观散修」）';
        } else if (acc.characterTier === 'B') {
          demoteCandidate = true;
          demoteReason = 'B 级点状功能人物，可延后至第 4 章后具名或暂以身份称谓代称';
        } else if (
          acc.characterTier !== 'A' &&
          (!acc.functionalRole || !CORE_FUNCTIONAL_ROLES.has(acc.functionalRole)) &&
          epList.length <= 1
        ) {
          demoteCandidate = true;
          demoteReason = '前 3 章仅单章露面且未标核心功能位，可降格为背景众以减轻开篇记忆负担';
        }
      }

      return {
        characterId: acc.characterId,
        name: acc.name,
        ...(acc.characterTier ? { characterTier: acc.characterTier } : {}),
        ...(acc.functionalRole ? { functionalRole: acc.functionalRole } : {}),
        sources: Array.from(acc.sources),
        episodeIds: epList,
        demoteCandidate,
        ...(demoteReason ? { demoteReason } : {}),
      };
    },
  );

  const namedCount = namedCharacters.length;
  const overloaded = namedCount > maxAllowed;
  const excessCount = Math.max(0, namedCount - maxAllowed);

  const demoteCandidates = namedCharacters
    .filter((m) => m.demoteCandidate)
    .sort((a, b) => {
      const pa = demotePriority(a);
      const pb = demotePriority(b);
      if (pa !== pb) return pa - pb;
      return a.episodeIds.length - b.episodeIds.length;
    });

  const excludedExtras = Array.from(excludedMap.values());

  const summary = overloaded
    ? `前 ${openingChapterCount} 章去重具名人物 ${namedCount}/${maxAllowed} 人（超预算 ${excessCount} 人，已自动排除 ${excludedExtras.length} 名 C 级/无名群演）；建议优先降格背景众候选：${
        demoteCandidates.length > 0
          ? demoteCandidates.map((c) => c.name).join('、')
          : '请合并或延后非核心角色具名出场'
      }`
    : `前 ${openingChapterCount} 章去重具名人物 ${namedCount}/${maxAllowed} 人（在预算内，已自动排除 ${excludedExtras.length} 名 C 级/无名群演）`;

  return {
    ...(overloaded ? { signalCode: 'golden_opening_cast_overload' as const } : {}),
    overloaded,
    namedCount,
    maxAllowed,
    excessCount,
    openingEpisodeIds,
    namedCharacters,
    excludedExtras,
    demoteCandidates,
    summary,
  };
}

/**
 * L1 候选汇编聚合（completeness-verify-node 的 L1 step 调用）。
 *
 * 把 5 类基础候选 + Wave 8 V3 可选纯代码结构信号 + degraded 标注聚合为 CompletenessCandidateReport。
 *
 * **按类隔离降级**（CR-001，design §8 意图）：各类 collect* 各自独立 try/catch，单类坏数据只降该类（该类空/null
 *  + degradationNote 记该类），不核爆全降级。mirror emotion-verify-node design §10 graceful 哲学（R6① 永不崩链）。
 *
 * **source-missing vs legitimate-empty**（CR-008）：degraded 只在「源 artifact 缺失」时记（input.<source> === undefined）；
 * 源在但 0 候选（如 promise_registry 在但 promises.length===0 / growth_curve 在但 0 角色弧）= legitimate-empty，
 * 不计 degraded（masking 真损坏），该类候选空数组 L2 自然跳过。
 * Wave 8 V3 扩展输入均为可选，缺省时不改变旧 5 类 degraded 判定（100% 向后兼容）。
 *
 * @param input 各 creative field artifact raw（节点直传 run.artifacts 引用，函数内自行守卫）
 */
export function computeCompletenessCandidates(input: {
  growthCurveRaw?: unknown;
  sceneGraph?: SceneGraph | undefined;
  emotionCurve?: EmotionCurve | undefined;
  emotionVerifyResult?: EmotionVerifyResult | undefined;
  promiseRegistry?: PromiseRegistry | undefined;
  projectTheme?: ProjectThemeInput | undefined;
  currentEpisodeId?: string | undefined;
  writtenEpisodeIds?: readonly string[];
  /** episode id → index map（CR-002：collectPromiseCandidates deadlinePassed 严格 index 比对用）。 */
  indexByEpisodeId?: ReadonlyMap<string, number>;
  /** Wave 8 V3 可选：集纲列表（供防贤者时间、核心卖点断粮、反套路同质化与黄金三章审计消费）。 */
  episodes?: readonly EpisodeOutlineForCompleteness[];
  /** Wave 8 V3 可选：中观小故事单元列表。 */
  storyUnits?: readonly StoryUnitForCompleteness[];
  /** Wave 8 V3 可选：资产卡列表（供黄金三章具名人物审计查表）。 */
  assetCards?: readonly GoldenOpeningCharacterCardInput[];
  /** Wave 8 V3 可选：全书结构松紧度三档。 */
  structureStrictness?: StructureStrictness | null;
  /** Wave 8 V3 可选：全局/当前章自由破格开关。 */
  freeformOverride?: boolean;
  /** Wave 8 V3 可选：作者声明的刻意破格原因。 */
  intentionalVarianceReason?: string | null;
  /** Wave 8 V3 可选：节奏标尺（自足结构兼容）。 */
  plotRuler?: {
    sellingPointMaxStarvationChapters?: number;
    goldenOpeningMaxNamedChars?: number;
    emotionThresholds?: {
      sellingPointStarvationChapters?: number;
    } | null;
  } | null;
  /** Wave 8 V3 可选：单元级外部遥测（波峰高度/位置等，供反套路同质化检测消费）。 */
  unitTelemetry?: readonly StoryUnitTelemetryForMonotony[];
}): CompletenessCandidateReport {
  const writtenEpisodeIds = input.writtenEpisodeIds ?? [];
  const degradationNotes: string[] = [];

  // 角色弧（独立 try/catch，CR-001 按类隔离降级）
  let arc: ArcCandidate[] = [];
  try {
    const growthCurves = readGrowthCurves(input.growthCurveRaw);
    arc = collectArcCandidates(growthCurves, writtenEpisodeIds);
  } catch (err) {
    degradationNotes.push(
      `arc: growth_curve 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
    );
    arc = [];
  }
  // CR-008：source-missing（input.growthCurveRaw undefined/null）才 degraded；present 但 0 候选 = legitimate-empty。
  if (input.growthCurveRaw === undefined || input.growthCurveRaw === null) {
    degradationNotes.push('arc: growth_curve 缺（source-missing，L2 跳过该类）');
  }

  // 线
  let line: LineCandidate[] = [];
  try {
    line = collectLineCandidates(input.sceneGraph, writtenEpisodeIds);
  } catch (err) {
    degradationNotes.push(
      `line: scene_graph 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
    );
    line = [];
  }
  if (!input.sceneGraph) {
    degradationNotes.push('line: scene_graph 缺（source-missing，L2 跳过该类）');
  }

  // 情绪弧（单条候选或 null）
  let emotionArc: EmotionArcCandidate | null = null;
  try {
    emotionArc = collectEmotionArcCandidates(input.emotionCurve, input.emotionVerifyResult);
  } catch (err) {
    degradationNotes.push(
      `emotion-arc: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
    );
    emotionArc = null;
  }
  if (emotionArc === null) {
    degradationNotes.push(
      'emotion-arc: emotion_curve 与 emotion_verify_result 均缺（source-missing）',
    );
  }

  // Promise
  let promise: PromiseCandidate[] = [];
  try {
    promise = collectPromiseCandidates(
      input.promiseRegistry,
      input.currentEpisodeId,
      input.indexByEpisodeId,
    );
  } catch (err) {
    degradationNotes.push(
      `promise: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
    );
    promise = [];
  }
  if (!input.promiseRegistry) {
    degradationNotes.push('promise: promise_registry 缺（source-missing，L2 跳过该类）');
  }

  // 主题（单条候选或 null）
  let theme: ThemeCandidate | null = null;
  try {
    theme = collectThemeCandidates(input.projectTheme, input.sceneGraph);
  } catch (err) {
    degradationNotes.push(`theme: 汇编异常（${err instanceof Error ? err.message : String(err)}）`);
    theme = null;
  }
  if (theme === null) {
    degradationNotes.push('theme: 无声明主题 + 无 themeMapping + 无 themeRef 线（source-missing）');
  }

  // ── Wave 8 V3 可选纯代码结构信号（各自独立 try/catch，缺省输入不触发降级，100% 向后兼容）──
  const hasV3PlotContext =
    input.episodes !== undefined ||
    input.storyUnits !== undefined ||
    input.unitTelemetry !== undefined ||
    input.assetCards !== undefined;

  let antiDeflation: AntiDeflationCandidate[] | undefined;
  if (input.episodes !== undefined || input.storyUnits !== undefined) {
    try {
      antiDeflation = collectAntiDeflationCandidates({
        structureStrictness: input.structureStrictness,
        freeformOverride: input.freeformOverride,
        intentionalVarianceReason: input.intentionalVarianceReason,
        currentEpisodeId: input.currentEpisodeId,
        episodes: input.episodes,
        storyUnits: input.storyUnits,
        sceneGraph: input.sceneGraph,
        promiseRegistry: input.promiseRegistry,
        indexByEpisodeId: input.indexByEpisodeId,
      });
    } catch (err) {
      degradationNotes.push(
        `anti-deflation: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
      );
      antiDeflation = [];
    }
  }

  let sellingPointStarvation: SellingPointStarvationCandidate | null | undefined;
  if (input.episodes !== undefined) {
    try {
      sellingPointStarvation = collectSellingPointStarvationCandidate({
        episodes: input.episodes,
        storyUnits: input.storyUnits,
        sceneGraph: input.sceneGraph,
        promiseRegistry: input.promiseRegistry,
        currentEpisodeId: input.currentEpisodeId,
        writtenEpisodeIds,
        coreSellingPoint: input.projectTheme?.coreSellingPoint,
        readerDesireSubstitute: input.projectTheme?.readerDesireSubstitute,
        primaryPlotModes: input.projectTheme?.primaryPlotModes,
        sellingPointKeywords: input.projectTheme?.sellingPointKeywords,
        structureStrictness: input.structureStrictness,
        freeformOverride: input.freeformOverride,
        intentionalVarianceReason: input.intentionalVarianceReason,
        plotRuler: input.plotRuler,
      });
    } catch (err) {
      degradationNotes.push(
        `selling-point-starvation: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
      );
      sellingPointStarvation = null;
    }
  }

  let antiFormulaicMonotony: AntiFormulaicMonotonyCandidate[] | undefined;
  if (input.storyUnits !== undefined || input.unitTelemetry !== undefined) {
    try {
      antiFormulaicMonotony = collectAntiFormulaicMonotonyCandidates({
        storyUnits: input.storyUnits,
        episodes: input.episodes,
        unitTelemetry: input.unitTelemetry,
        intentionalVarianceReason: input.intentionalVarianceReason,
      });
    } catch (err) {
      degradationNotes.push(
        `anti-formulaic-monotony: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
      );
      antiFormulaicMonotony = [];
    }
  }

  let goldenOpeningCast: GoldenOpeningCastAuditResult | undefined;
  if (hasV3PlotContext && (input.episodes !== undefined || input.assetCards !== undefined)) {
    try {
      goldenOpeningCast = auditGoldenOpeningNamedCast({
        episodes: input.episodes,
        sceneGraph: input.sceneGraph,
        storyUnits: input.storyUnits,
        assetCards: input.assetCards,
        maxNamedCharacters: input.plotRuler?.goldenOpeningMaxNamedChars,
      });
    } catch (err) {
      degradationNotes.push(
        `golden-opening-cast: 汇编异常（${err instanceof Error ? err.message : String(err)}）`,
      );
      goldenOpeningCast = undefined;
    }
  }

  const degraded = degradationNotes.length > 0;
  const degradationNote = degraded ? degradationNotes.join('; ') : '';

  return {
    arc,
    line,
    emotionArc,
    promise,
    theme,
    ...(antiDeflation !== undefined ? { antiDeflation } : {}),
    ...(sellingPointStarvation !== undefined ? { sellingPointStarvation } : {}),
    ...(antiFormulaicMonotony !== undefined ? { antiFormulaicMonotony } : {}),
    ...(goldenOpeningCast !== undefined ? { goldenOpeningCast } : {}),
    ...(input.currentEpisodeId ? { currentEpisodeId: input.currentEpisodeId } : {}),
    writtenEpisodeIds,
    degraded,
    degradationNote,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// artifact shape：completeness_verify_result（L2 产出，mirror review.latest dimensions/findings + emotion_verify_result flag 混合）
// ════════════════════════════════════════════════════════════════════════════

/** 节点产出 artifact key（链段，mirror emotion_verify_result 形态，非 creative field，不进 project.yaml）。 */
export const COMPLETENESS_VERIFY_RESULT_KEY = 'completeness_verify_result';

/**
 * completeness-verify-node 链段 contract（design §2）。
 *
 * nodeId='completeness-verify-node'；requiredArtifactKeys=[]（graceful——mirror emotion-verify-node.ts:62，
 * 累积数据源缺失不阻断链，L1 降级空候选 + L2 跳过该类）。producedArtifactKeys=[COMPLETENESS_VERIFY_RESULT_KEY]。
 * sideEffects=['call_model']（L2 LLM generate）。
 */
export const COMPLETENESS_VERIFY_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'completeness-verify-node',
  displayName: 'Completeness Verify Node',
  inputSchemaName: 'completenessVerifyInput',
  outputSchemaName: 'completenessVerifyResult',
  requiredArtifactKeys: [],
  producedArtifactKeys: [COMPLETENESS_VERIFY_RESULT_KEY],
  sideEffects: ['call_model'],
};

/**
 * 5 类缺漏封闭 enum（机械控制信号，非语义——下游 8.2/dashboard/工作台 UI 消费）。
 *
 * 封闭 enum 是「类别路由信号」（route defense guard / 下游统计分类），非语义裁判（severity/verdict 归 L2 语义）。
 */
export const completenessCategorySchema = z.enum([
  'arc',
  'line',
  'emotion-arc',
  'promise',
  'theme',
]);

/**
 * 缺漏 verdict 封闭 enum（2 档机械控制信号，design §5）。
 *
 * - missing：完全缺失（如线被弃 / Promise 完全没兑现 / 主题完全没触及）
 * - under-developed：发展不足（如角色弧 turning_point 有但转折太弱 / 线推进缓慢）
 *
 * severity 不再单独标（区别于 Reader-Audit block/warn/info）——4.4 是创作辅助语气（R6），findings 全是
 * 「建议补缺」非「报错」，verdict 二档已足够。L2 据语义判 missing vs under-developed。
 */
export const completenessVerdictSchema = z.enum(['missing', 'under-developed']);

/**
 * completeness-verify-node L2 产出 shape（design §5）。
 *
 * findings[]：每条带 grounding（quote 正文原句 + location 段/句）+ 指向具体创作实体（entityId）+ 给 Director
 * 的补缺建议（suggestedFix，创作辅助语气，R6）。category/verdict 封闭 enum = 机械控制信号（下游分类）。
 *
 * degraded（mirror emotion-verify degraded）：L1 候选缺源降级标注，Director 见 degraded 知完整性数据不全。
 */
export const completenessVerifyResultSchema = z.object({
  findings: z
    .array(
      z.object({
        category: completenessCategorySchema,
        verdict: completenessVerdictSchema,
        /** 指向创作实体 id（角色弧 character_id / 线 line.id / Promise promise.id / 主题 string）。 */
        entityId: z.string().min(1),
        /** 人类可读标签（如「主角成长弧」「暗线：密信」）。CR-004：min(1) 防空串过关。 */
        entityLabel: z.string().min(1),
        /** 正文原句片段（grounding 硬要求，必填非空——mirror review.latest quote.min(1)）。 */
        quote: z.string().min(1),
        /** 章/段/句（grounding 硬要求，必填非空——mirror review.latest location.min(1)）。 */
        location: z.string().min(1),
        /** 为什么是缺漏（一句话）。CR-004：min(1) 防 AC4 落地公理 schema 层无保证。 */
        explanation: z.string().min(1),
        /** 给 Director 的补缺建议（创作辅助语气，R6 非报错）。CR-004：min(1) 防空串过关。 */
        suggestedFix: z.string().min(1),
      }),
    )
    .default([]),
  summary: z.string(),
  degraded: z.boolean().default(false),
  degradationNote: z.string().optional(),
});
export type CompletenessVerifyResult = z.infer<typeof completenessVerifyResultSchema>;

/** L1 候选报告内联 schema（用于 /test fixture 与潜在 IPC 校验，mirror emotionVerifyResultSchema export 惯例）。 */
export const completenessCandidateReportSchema = z.object({
  arc: z.array(
    z.object({
      character_id: z.string().min(1),
      start_state: z.string(),
      wound_or_lack: z.string().optional(),
      desire: z.string().optional(),
      need: z.string().optional(),
      turningPointCount: z.number().int().nonnegative(),
      turningPointsTouchedWritten: z.number().int().nonnegative(),
      turningPointEpisodeIds: z.array(z.string()),
      regressionCount: z.number().int().nonnegative(),
      end_state: z.string().optional(),
      linkedEpisodeIds: z.array(z.string()),
    }),
  ),
  line: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      topology_role: z.string(),
      mice_type: z.string().optional(),
      outcomeTypeAnnotated: z.boolean(),
      hasThemeRef: z.boolean(),
      hasWorldEventRef: z.boolean(),
      sceneCountInWrittenEpisodes: z.number().int().nonnegative(),
      convergence_target: z.string().optional(),
      visibilityStatus: z.enum(['open', 'hidden-until']),
      visibilityTarget: z.string().optional(),
      lineFamily: z
        .enum(['continuous', 'prerequisite', 'delayed', 'foreshadowing', 'pacing_side'])
        .optional(),
      lineFunction: z.string().optional(),
      suppliesPrerequisiteFor: z.array(z.string()).optional(),
      weavingMode: z.string().optional(),
      cadenceChapters: z.number().int().positive().optional(),
    }),
  ),
  emotionArc: z
    .object({
      emotionVerifyFlags: z.array(z.string()),
      targetPointCount: z.number().int().nonnegative(),
      targetPayoffPointCount: z.number().int().nonnegative(),
      emotionVerifyDegraded: z.boolean(),
    })
    .nullable(),
  promise: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      summary: z.string().optional(),
      derivedStatus: z.enum(['open', 'fulfilled', 'abandoned']),
      autoFulfill: z.boolean(),
      deadlineEpisodeId: z.string().optional(),
      plantEpisodeIds: z.array(z.string()),
      payoffBeatCount: z.number().int().nonnegative(),
      echoedBeatCount: z.number().int().nonnegative(),
      deadlinePassed: z.boolean(),
    }),
  ),
  theme: z
    .object({
      declaredThemes: z.array(z.string()),
      themeMappings: z.array(
        z.object({
          cardId: z.string(),
          cardName: z.string(),
          surface: z.string().optional(),
          middle: z.string().optional(),
          deep: z.string().optional(),
        }),
      ),
      linesAnchoringTheme: z.array(
        z.object({
          lineId: z.string(),
          lineName: z.string(),
          themeRef: z.string(),
        }),
      ),
      coreSellingPoint: z.string().optional(),
      readerDesireSubstitute: z.string().optional(),
      primaryPlotModes: z.array(z.string()).optional(),
      sellingPointKeywords: z.array(z.string()).optional(),
    })
    .nullable(),
  antiDeflation: z.array(antiDeflationCandidateSchema).optional(),
  sellingPointStarvation: sellingPointStarvationCandidateSchema.nullable().optional(),
  antiFormulaicMonotony: z.array(antiFormulaicMonotonyCandidateSchema).optional(),
  goldenOpeningCast: goldenOpeningCastAuditResultSchema.optional(),
  currentEpisodeId: z.string().optional(),
  writtenEpisodeIds: z.array(z.string()),
  degraded: z.boolean(),
  degradationNote: z.string(),
});
