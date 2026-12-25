import { z } from 'zod';
import {
  structureStrictnessSchema,
  type StructureStrictness,
} from './creativeFields/fieldMetadata';
import {
  vadTripleSchema,
  type EmotionCurve,
  type EmotionPoint,
  type VadTriple,
} from './creativeFields/curvesAndInfoRelease';
import type { WorldPatch } from './world-state';

// ── Story 5.3：verify-loop DTW/setpoint 数学纯函数层（design §1-§12 / ADR-3 / AGENT-005）──
//
// 5.3 = chapter-chain 内事后 verify-loop 纯代码节点（emotion-verify-node，R2 落 agent 包）。本文件落 shared-contracts：
// schema（emotion_verify_result 链段 artifact）+ 一组纯函数（setpoint 衰减 / topology / DTW / payoff 联动 / refId dedupe）。
// 跨包 DRY（agent emotion-verify-node 消费 + 未来 ledger/dashboard 统计 + R2 集成测共用同形态）。
//
// 🔑 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md §5.3 段）：全确定性数学 = 纯代码（无 LLM/无 db/无副作用）：
// - setpoint 指数衰减（AGENT-005：emotion(t)=setpoint+(peak-setpoint)·e^{-t/τ}，τ=角色卡 emotionElasticity 映射）。
// - topology 方向比对（sceneMood 弧 rise/fall/flat/peak，写作思维原理 line 305-306 读者对持续刺激麻木）。
// - DTW VAD 形状距离（不等长对齐，章级偏离指纹）。
// - payoff 联动 setpoint 调整（兑现上调/未兑现压低，AGENT-005 2.4）。
// **不裁判语义**：偏离后「重规划成什么」归 Director（7.3/8.1）；turning point 识别 / VAD 缺失语义距离归 LLM（5.4 Reader-Audit）。
// **正交于 6.x「对比归语义」**（world-state.ts:5-10 指「目标是否落地正文」归 Reader-Audit；5.3 DTW 是 VAD 形状统计指纹不裁判落地）。
// **不 rollup 选代表情绪**（5.2 硬约束，brief-compiler-node.ts:553-555）：per-scene points 透传 DTW/衰减，不机械选章级代表情绪。
//
// 两层正交（design §2，用户定写作视角重审）：
// - 角色层 setpoint 衰减（characters 弧 → 性格基线回归，brainstorming #1/#22/#10）。
// - 读者层 topology 节奏（sceneMood 弧 → rise/fall/peak 避麻木，写作思维原理 line 305-306）。
// 两层各验各的，共鸣因果链（角色情绪→读者共鸣，line 128）。
//
// expected_downstream_consumers:
// - Story 5.3 R2：agent emotion-verify-node（消费 emotion_curve artifact + emotional patches + payoff + asset_cards）→ runEmotionVerify → emotion_verify_result artifact。
// - Story 7.3/8.1：Director 重规划段读 emotion_verify_result.flags（偏离 flag 反哺下一轮 Director，:48 placeholder，5.3 产 flag 不实写重规划）。
// - Story 5.4：Reader-Audit 情绪维可选预筛信号（场景情绪落地检查的辅信号）。
// - Epic 3/10：ledger 统计指纹 → dashboard 可视化（滞后做）。

// ── 常量（确定性，单测覆盖边界）──

/** τ 上限（非冻结角色的最长衰减时间常数）。design §4：冷漠 τ 小/敏感 τ 大/创伤冻结。 */
export const TAU_MAX = 10;
/** τ 下限（elasticity=1 极弹性时的快衰减；clamp 免 τ=0 致 e^{-t/τ} 数学未定义——冻结特例由 computeSetpoint 单独判）。 */
export const TAU_MIN = 0.1;
/** 缺 emotionElasticity 时的默认 τ（design §4：缺失用全局默认，题材 playbook 后续 D8 接）。 */
export const DEFAULT_TAU = 2;
/** payoff 联动 setpoint 步长（每兑现/未兑现/catharsis 的 VAD 位移，AGENT-005 2.4 固定步长）。 */
export const PAYOFF_STEP = 0.1;
/** plateau 容差（实际 arousal 超期望衰减值多少视为「未回落」，纯代码机械阈值）。 */
export const PLATEAU_TOLERANCE = 0.15;
/** plateau 严重度触发阈值（sustained 高原占比 ≥ 此值 → flag，design §2.1 持续无回落的高原）。 */
export const PLATEAU_SEVERITY_THRESHOLD = 0.3;
/** DTW 距离超此值 → flag（章级偏离指纹，design §2.1 辅；归一化距离 0..2ish）。 */
export const DEFAULT_DTW_THRESHOLD = 0.5;
/** 读者 topology 持续上行场数触发阈值（连续正效价 rise/peak ≥ 此值 → 持续高潮致麻木 flag，line 305-306）。 */
export const DEFAULT_CONSECUTIVE_RISE_THRESHOLD = 3;
/** 读者 topology 持续 flat 场数触发阈值（连续双轴 flat ≥ 此值 → 情绪停滞 flag，line 305-306）。 */
export const DEFAULT_CONSECUTIVE_FLAT_THRESHOLD = 3;
/** topology 方向 delta 阈值（|arousal / payoff delta| < 此值视为 flat，纯代码机械阈值）。 */
export const FLAT_DELTA_THRESHOLD = 0.05;
/** 高爽感兑现判定阈值（`v >= 0.55 && payoffValenceDom >= 0.55` 视为显著正向爽点释放）。 */
export const HIGH_PAYOFF_THRESHOLD = 0.55;
/** 蓄力下潜深度门槛（高爽点兑现前需至少经历一次 `<= -0.15` 的有效压抑/蓄力下潜，防浅水打水漂伪爽点）。 */
export const REQUIRED_COMPRESSION_DIP_THRESHOLD = -0.15;
/** 深压抑效价阈值（`v <= -0.4` 视为高压危机/受挫压抑区间）。 */
export const DEEP_SUPPRESSION_VALENCE_THRESHOLD = -0.4;
/** 深压抑爽感轴阈值（`(v + d) / 2 <= -0.35` 视为掌控感与效价双低谷）。 */
export const DEEP_SUPPRESSION_PAYOFF_THRESHOLD = -0.35;
/** 连续深压抑无微光回暖场数上限（连续 ≥ 4 场深压抑且无回升微光 → `over_suppression_no_hope`）。 */
export const DEFAULT_MAX_CONSECUTIVE_SUPPRESSION = 4;
/** 分段挤压蓄水池每步衰减因子（防止早期一次委屈在数十场/章后仍无限保鲜，Wave 8 P0-06）。 */
export const RESERVOIR_DECAY_FACTOR = 0.92;
/** 压爽比理想下界（`compressionDepth / max(0.05, reboundPeak) < 0.35` → 未蓄势浅水伪高潮）。 */
export const DEFAULT_MIN_COMPRESSION_TO_REBOUND_RATIO = 0.35;
/** 压爽比理想上界（`compressionDepth / max(0.05, reboundPeak) > 1.8` → 蓄压过深但释放泄气）。 */
export const DEFAULT_MAX_COMPRESSION_TO_REBOUND_RATIO = 1.8;
/** 弱正向释放门槛（深蓄压后若仅达此弱正值即回落，用于识别 `under_released_payoff` 泄气收尾）。 */
export const WEAK_RELEASE_PAYOFF_THRESHOLD = 0.15;
/** 触发弱释放泄气核查的最小前期蓄压深度（防止轻微波动误判泄气）。 */
export const DEEP_COMPRESSION_RESERVOIR_THRESHOLD = 0.5;
/** 商业紧绷档（commercial_tight）默认最小有效下压深度。 */
export const COMMERCIAL_TIGHT_MIN_COMPRESSION_DEPTH = 0.2;
/** 商业紧绷档（commercial_tight）默认压爽比下界。 */
export const COMMERCIAL_TIGHT_MIN_COMPRESSION_TO_REBOUND_RATIO = 0.45;
/** 商业紧绷档（commercial_tight）默认压爽比上界。 */
export const COMMERCIAL_TIGHT_MAX_COMPRESSION_TO_REBOUND_RATIO = 1.5;
/** 商业紧绷档（commercial_tight）默认连续深压抑无微光上限。 */
export const COMMERCIAL_TIGHT_MAX_CONSECUTIVE_SUPPRESSION = 3;
/** 高权重期待兑现触发防贤者时间/提前泄气核查的 importance 门槛（Wave 8 V3）。 */
export const HIGH_IMPORTANCE_PAYOFF_THRESHOLD = 0.75;
/** 刻意破格/留白豁免透传标记前缀（UI 徽章与 Director/Reviewer 反向约束单源）。 */
export const INTENTIONAL_VARIANCE_BADGE_PREFIX = '🕊️ 刻意破格/留白';

/**
 * 自足分布区间标尺结构（与 PlotRulerBand `{ min, p25, p75, max, variance_note? }` 结构兼容，
 * 避免强耦合尚未编译的新 creative-fields 导出名）。
 */
export interface EmotionDistributionBand {
  min: number;
  p25?: number;
  p75?: number;
  max: number;
  variance_note?: string;
}

/**
 * 自足 PlotRuler 情绪校验输入结构（同时兼容 V3 分布区间形态与深研报告 emotionThresholds 形态）。
 */
export interface EmotionPlotRulerInput {
  /** V3 分布区间压爽比标尺（废除单一均值死线）。 */
  compressionToReboundRatioBand?: EmotionDistributionBand | null;
  /** 可选最小有效下压深度（支持负效价如 -0.20 或正深度如 0.20，内部统一取绝对值）。 */
  minCompressionDip?: number;
  minCompressionDepth?: number;
  /** 可选顶层连续压抑上限（直接兼容 PlotRulerProfile 顶层键）。 */
  maxConsecutiveSuppressionChapters?: number;
  /** 可选顶层连续高潮上限（直接兼容 PlotRulerProfile 顶层键）。 */
  maxConsecutiveClimaxChapters?: number;
  /** 兼容深研报告 emotionThresholds 嵌套结构。 */
  emotionThresholds?: {
    minCompressionDip?: number;
    minCompressionToReboundRatio?: number;
    maxCompressionToReboundRatio?: number;
    maxConsecutiveSuppressionChapters?: number;
    maxConsecutiveClimaxChapters?: number;
    flatSpanThreshold?: number;
  } | null;
  /** 可选标尺来源标签（仅作诊断溯源，不作裁判门禁）。 */
  presetKey?: string;
  sourceDeconTitle?: string;
}

/** 自由破格/刻意变奏豁免来源。 */
export const freeformExemptSourceSchema = z.enum([
  'freeform_override',
  'literary_freeform',
  'intentional_variance_reason',
]);
export type FreeformExemptSource = z.infer<typeof freeformExemptSourceSchema>;

/** 实际生效的分布区间压爽比记录（透传给 UI 与下游诊断）。 */
export const appliedRatioBandSchema = z.object({
  min: z.number().finite().nonnegative(),
  p25: z.number().finite().nonnegative().optional(),
  p75: z.number().finite().nonnegative().optional(),
  max: z.number().finite().nonnegative(),
  effectiveMin: z.number().finite().nonnegative(),
  effectiveMax: z.number().finite().nonnegative(),
  varianceNote: z.string().optional(),
});
export type AppliedRatioBand = z.infer<typeof appliedRatioBandSchema>;

/** 写后防贤者时间 / 提前泄气核查上下文（纯结构计数输入，可选，缺省 100% 兼容既有调用）。 */
export interface DesireRenewalContext {
  /** 本章兑现的高权重期待 ID（若缺省，可由 payoffEvents 中 fulfilled && importance >= 0.75 自动提取）。 */
  fulfilledHighImportancePromiseIds?: readonly string[];
  /** 本章兑现后账本中仍处于 open 态的高权重期待数量。 */
  remainingOpenHighImportanceCount?: number;
  /** 所属单元或本章是否已填写防贤者时间续命种子（anti_deflation_renewal.next_desire_seed / next_hook）。 */
  hasNextDesireSeed?: boolean;
  /** 是否存在跨单元 open 态持续线 / 延时线承接。 */
  hasOpenContinuationLine?: boolean;
  /** 本章/本拍新埋入的高悬念期待锚数量（如 countdown_crisis / revenge_debt / expectation_anchor_refs）。 */
  newHighSuspenseAnchorCount?: number;
}

/** 写后防贤者时间 / 提前泄气判定摘要。 */
export const prematureDesireDeflationMetricSchema = z.object({
  triggered: z.boolean(),
  suppressedByFreeform: z.boolean().optional(),
  fulfilledHighImportanceIds: z.array(z.string()),
  reason: z.string(),
});
export type PrematureDesireDeflationMetric = z.infer<typeof prematureDesireDeflationMetricSchema>;

// ── 输入 shape ──

/**
 * 角色卡（emotion-verify 消费的最小子集）。
 *
 * 结构上兼容 character asset card（assetCardSchema type='character'）——只读 id + personality.emotionElasticity。
 * 调用方传完整角色卡即可（structural typing）。避免 emotion-verify.ts 依赖完整 assetCardSchema（layering）。
 */
export interface CharacterCardForEmotion {
  id: string;
  personality?: {
    emotionElasticity?: number;
  } | null;
}

/**
 * payoff 事件（caller 从 promiseRegistry 算后传入，emotion-verify 不耦合 promise 内部）。
 *
 * caller（R2 emotion-verify-node）用 resolvePromiseFulfillment（creative-fields.ts:371）判每 Promise 兑现态：
 * - fulfilled（有有效 payoff beat）→ { fulfilled: true }。
 * - open + deadlineEpisodeId 已过（预期 payoff 未现）→ { fulfilled: false }。
 *
 * 范式判据：promise 兑现态派生（resolvePromiseFulfillment 纯函数）= 纯代码；setpoint 调整步长 = 纯代码。
 */
export interface PayoffEvent {
  fulfilled: boolean;
  /** 可选：关联 Promise 权重（0..1，Wave 8 V3 写后防贤者时间校验消费）。 */
  importance?: number;
  /** 可选：关联 Promise ID（供诊断透传）。 */
  promiseId?: string;
}

// ── 输出 sub-result shape ──

/** 读者层 topology 方向（rise 上升 / fall 下降 / flat 持平 / peak 局部峰，design §2.2）。 */
export const TOPOLOGY_DIRECTIONS = ['rise', 'fall', 'flat', 'peak'] as const;
export type TopologyDirection = (typeof TOPOLOGY_DIRECTIONS)[number];

/** 角色层 setpoint 衰减验证结果（单角色，design §2.1）。 */
export interface CharacterArcMetric {
  characterId: string;
  /** 检测到 plateau（peak 后无回落高原，违反享乐适应）→ 角色层 flag。 */
  plateauDetected: boolean;
  /** 峰值数量（arousal 新高次数，统计指纹）。 */
  peakCount: number;
  /** 序列长度（VAD present 的点数；0 = VAD 全缺，degraded）。 */
  pointCount: number;
  /** VAD 缺失（无法数值验证 setpoint 衰减）→ degraded=true。 */
  degraded: boolean;
  /** plateau 严重度（sustained 高原占比 0..1，统计指纹进 ledger）。 */
  plateauSeverity: number;
}

/** 分段挤压蓄水池状态机快照（支持跨章 carry-in / carry-out 衔接，Wave 8 P0-06）。 */
export const compressionReservoirSchema = z.object({
  /** 当前动态情绪基准线（默认 0.0）。 */
  setpoint: z.number().finite().default(0),
  /** 本轮高潮前累积的最大有效下压深度（>= 0，每步按 0.92 衰减，爽点释放后重置）。 */
  reservoirDepth: z.number().finite().nonnegative().default(0),
  /** 本轮累计处于下压态的节拍/场数（爽点释放后重置）。 */
  compressionSpan: z.number().int().nonnegative().default(0),
  /** 下压期间是否存在正向微光/暗牌回暖信号。 */
  hopeSparkPresent: z.boolean().default(false),
  /** 可选跨章辅助：连续深压抑章数（上游跨章滑窗维护）。 */
  consecutiveSuppressionChapters: z.number().int().nonnegative().optional(),
  /** 可选跨章辅助：连续高潮章数（上游跨章滑窗维护）。 */
  consecutiveClimaxChapters: z.number().int().nonnegative().optional(),
  /** 可选跨章辅助：最近一次蓄压/释放所属 StoryUnit ID。 */
  lastUnitId: z.string().min(1).optional(),
});
export type CompressionReservoir = z.infer<typeof compressionReservoirSchema>;

/** 跨章入口允许部分传入，缺省字段按安全默认归一化。 */
export type CompressionReservoirCarryIn = Partial<CompressionReservoir>;

/** 压爽势能比区间档位（纯代码确定性数学分类）。 */
export const compressionReboundBandSchema = z.enum([
  'under_compressed',
  'balanced',
  'over_compressed_under_released',
]);
export type CompressionReboundBand = z.infer<typeof compressionReboundBandSchema>;

/** 单次有效释放的挤压深度 × 反弹峰值量化指标（Wave 8 P0-06）。 */
export const compressionReboundMetricsSchema = z.object({
  /** 触发本次结算的场次下标（0-based）。 */
  sceneIndex: z.number().int().nonnegative().optional(),
  /** 本轮高潮前的最大有效下压深度（>= 0）。 */
  compressionDepth: z.number().finite().nonnegative(),
  /** 本轮高潮高于基准线的反弹峰值（>= 0）。 */
  reboundPeak: z.number().finite().nonnegative(),
  /** 势能比 = compressionDepth / max(0.05, reboundPeak)。 */
  compressionToReboundRatio: z.number().finite().nonnegative(),
  /** 理想区间判定：[minRatio, maxRatio]（默认 [0.35, 1.8]）。 */
  band: compressionReboundBandSchema,
});
export type CompressionReboundMetrics = z.infer<typeof compressionReboundMetricsSchema>;

/** 读者层双轴 topology 节奏验证结果（design §2.2 + Wave 7 M10 + Wave 8 P0-06 分段蓄水池）。 */
export interface ReaderTopologyMetric {
  /** 方向序列（per-scene，基于 arousal 轴的 rise/fall/flat/peak）。 */
  directions: TopologyDirection[];
  /** 连续上行场数（arousal 轴 rise|peak 连续计数最大值，含危机蓄力与高潮 build-up）。 */
  maxConsecutiveRise: number;
  /** 连续 flat 场数（arousal 轴 flat 连续计数最大值）。 */
  maxConsecutiveFlat: number;
  /** VAD 缺失（无 sceneVad → 无法数值判方向，退 flat + degraded=true）。 */
  degraded: boolean;
  /** 读者爽感效价掌控复合轴 `payoffValenceDom = (v + d) / 2` 序列（缺失点为 null）。 */
  payoffValenceDomSeries?: (number | null)[];
  /** 排除负效价危机蓄力（`v < 0`）后的正效价高潮连续拉升场数（仅此指标超阈值才判高潮审美疲劳）。 */
  maxConsecutiveClimaxRise?: number;
  /** 双轴同时停滞（`|Δa| <= 0.05 && |Δpayoff| <= 0.05`）的最大连续场数。 */
  maxConsecutiveDualFlat?: number;
  /** 无微光回暖的连续深压抑场数最大值。 */
  maxConsecutiveSuppression?: number;
  /** 是否检出「无蓄力浅水打水漂伪高潮」（未经历有效下潜或压爽比过低却直冲高爽点）。 */
  unearnedPayoffDetected?: boolean;
  /** 是否检出「蓄压过深、释放泄气」（高蓄压后释放过弱导致压爽比超上限）。 */
  underReleasedPayoffDetected?: boolean;
  /** 是否检出「过度深压抑无微光希望」。 */
  overSuppressionDetected?: boolean;
  /** 是否检出标准的「深压抑蓄力 → 高爽感反弹」黄金曲线。 */
  compressionReboundDetected?: boolean;
  /** 本序列中历次有效释放结算的压爽比指标列表。 */
  reboundEvents?: CompressionReboundMetrics[];
  /** 序列末尾的分段蓄水池状态快照（供上游跨章传递至下一章 reservoirCarryIn）。 */
  reservoirState?: CompressionReservoir;
  /** 生效的结构松紧度（Wave 8 V3：commercial_tight / balanced_organic / literary_freeform）。 */
  structureStrictness?: StructureStrictness;
  /** 是否命中自由破格 / 留白 / 文学模式豁免（抑制蓄势与软泄气报警，保留实测数据）。 */
  freeformOverrideApplied?: boolean;
  /** 触发豁免的来源渠道。 */
  freeformExemptSource?: FreeformExemptSource;
  /** 作者声明的刻意破格/留白原因（原样透传给下游 Director / Reviewer）。 */
  intentionalVarianceReason?: string;
  /** 面向 UI 与下游提示词的统一「刻意破格/留白」标记文案。 */
  intentionalVarianceLabel?: string;
  /** 本轮实际生效的分布区间压爽比标尺。 */
  appliedRatioBand?: AppliedRatioBand;
}

/** payoff 联动后的 per-character setpoint（AGENT-005 2.4，design §2.1，反哺下一轮 Director）。 */
export interface AdjustedSetpoint {
  characterId: string;
  setpoint: VadTriple;
  /** 是否相对原 setpoint 有变（payoff/catharsis 触发调整）。 */
  adjusted: boolean;
  /** 兑现 payoff 数。 */
  fulfilledCount: number;
  /** 未兑现 payoff 数。 */
  unfulfilledCount: number;
  /** 本章是否命中 catharsis_point（curve 级）。 */
  catharsisHit: boolean;
  /** 调整理由（供 ledger / Director 参考）。 */
  reason: string;
}

// ── emotionVerifyResultSchema（链段 artifact，mirror routeDecisionSchema 形态，非 creative field）──
//
// emotion_verify_result 是链段 artifact（mirror route_decision），流转 RunSnapshot 但**不进 project.yaml**（非 creative
// field）。flag + 统计指纹供 Director 重规划入口（7.3/8.1）+ ledger 可视化（Epic 3/10）+ 5.4 Reader-Audit 可选预筛。
// adjustedSetpoints 反哺下一轮 Director（作者「边写边调整后续情绪线」思维，写作思维原理 line 358-390）。

/** 两层偏离与细粒度读者拓扑诊断 flag（design §6 + Wave 7 M10 双轴诊断 + Wave 8 P0-06/V3 蓄水池与防泄气）。 */
export const emotionVerifyFlagSchema = z.enum([
  'character_setpoint_violation',
  'reader_topology_violation',
  'dtw_distance_high',
  'unearned_payoff_shallow_dip',
  'under_released_payoff',
  'over_suppression_no_hope',
  'consecutive_climax_fatigue',
  'reader_stagnation_flat',
  'premature_desire_deflation',
]);
export type EmotionVerifyFlag = z.infer<typeof emotionVerifyFlagSchema>;

export const characterArcMetricSchema = z.object({
  characterId: z.string().min(1),
  plateauDetected: z.boolean(),
  peakCount: z.number().nonnegative(),
  pointCount: z.number().nonnegative(),
  degraded: z.boolean(),
  plateauSeverity: z.number().min(0).max(1),
});

export const readerTopologyMetricSchema = z.object({
  directions: z.array(z.enum(TOPOLOGY_DIRECTIONS)).default([]),
  maxConsecutiveRise: z.number().nonnegative(),
  maxConsecutiveFlat: z.number().nonnegative(),
  degraded: z.boolean(),
  payoffValenceDomSeries: z.array(z.number().finite().nullable()).optional(),
  maxConsecutiveClimaxRise: z.number().nonnegative().optional(),
  maxConsecutiveDualFlat: z.number().nonnegative().optional(),
  maxConsecutiveSuppression: z.number().nonnegative().optional(),
  unearnedPayoffDetected: z.boolean().optional(),
  underReleasedPayoffDetected: z.boolean().optional(),
  overSuppressionDetected: z.boolean().optional(),
  compressionReboundDetected: z.boolean().optional(),
  reboundEvents: z.array(compressionReboundMetricsSchema).optional(),
  reservoirState: compressionReservoirSchema.optional(),
  structureStrictness: structureStrictnessSchema.optional(),
  freeformOverrideApplied: z.boolean().optional(),
  freeformExemptSource: freeformExemptSourceSchema.optional(),
  intentionalVarianceReason: z.string().optional(),
  intentionalVarianceLabel: z.string().optional(),
  appliedRatioBand: appliedRatioBandSchema.optional(),
});

export const adjustedSetpointSchema = z.object({
  characterId: z.string().min(1),
  setpoint: vadTripleSchema,
  adjusted: z.boolean(),
  fulfilledCount: z.number().nonnegative(),
  unfulfilledCount: z.number().nonnegative(),
  catharsisHit: z.boolean(),
  reason: z.string(),
});

/**
 * emotion_verify_result artifact shape（Story 5.3 链段产物）。
 *
 * - flags：两层偏离 flag（角色/读者/DTW）。消费：Director 重规划入口（7.3/8.1）+ 5.4 可选预筛。
 * - characterArcs：per-character 角色层 setpoint 衰减验证（plateau 检测）。
 * - readerTopology：读者层 topology 节奏验证（持续上行/flat 检测）。
 * - chapterDtwDistance：章级 DTW 偏离指纹（辅，VAD 形状距离；actual patches 缺 → undefined）。
 * - adjustedSetpoints：payoff 联动后的 per-character setpoint（反哺下一轮 Director）。
 * - degraded：VAD 缺失 / 无 emotion_curve → 降级标注（不阻断链，mirror promise-emergence graceful）。
 * - degradationNote：降级原因（供 ledger / 调试）。
 */
export const emotionVerifyResultSchema = z.object({
  flags: z.array(emotionVerifyFlagSchema).default([]),
  characterArcs: z.array(characterArcMetricSchema).default([]),
  readerTopology: readerTopologyMetricSchema,
  chapterDtwDistance: z.number().finite().optional(),
  adjustedSetpoints: z.array(adjustedSetpointSchema).default([]),
  degraded: z.boolean(),
  degradationNote: z.string().optional(),
  /** Wave 8 V3：生效的结构松紧度。 */
  structureStrictness: structureStrictnessSchema.optional(),
  /** Wave 8 V3：是否命中自由破格/留白/文学模式豁免。 */
  freeformOverrideApplied: z.boolean().optional(),
  /** Wave 8 V3：豁免触发来源。 */
  freeformExemptSource: freeformExemptSourceSchema.optional(),
  /** Wave 8 V3：作者备注的刻意破格原因（透传下游）。 */
  intentionalVarianceReason: z.string().optional(),
  /** Wave 8 V3：面向 UI 与 Director/Reviewer 的刻意破格/留白标记文案。 */
  intentionalVarianceLabel: z.string().optional(),
  /** Wave 8 V3：因自由破格/文学模式被静默抑制的读者层商业节奏报警（仅作透明留痕，不进 flags）。 */
  suppressedFlags: z.array(emotionVerifyFlagSchema).optional(),
  /** Wave 8 V3：实际生效的分布区间压爽比标尺。 */
  appliedRatioBand: appliedRatioBandSchema.optional(),
  /** Wave 8 V3：高权重期待兑现防提前泄气核查摘要（仅传入 desireRenewalContext 时产出）。 */
  prematureDesireDeflation: prematureDesireDeflationMetricSchema.optional(),
});
export type EmotionVerifyResult = z.infer<typeof emotionVerifyResultSchema>;

// ── 内部 helper ──

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** VAD 三维欧氏距离（DTW cost cell，纯函数）。 */
function vadDistance(a: VadTriple, b: VadTriple): number {
  const dv = a.v - b.v;
  const da = a.a - b.a;
  const dd = a.d - b.d;
  return Math.sqrt(dv * dv + da * da + dd * dd);
}

/** 从 unknown 守性 parse VadTriple（{v,a,d 均为有限 number}，否则 null）。 */
function parseVadTriple(vad: unknown): VadTriple | null {
  if (!vad || typeof vad !== 'object') return null;
  const v = vad as Record<string, unknown>;
  if (typeof v.v !== 'number' || typeof v.a !== 'number' || typeof v.d !== 'number') return null;
  // Number.isFinite 拒 NaN + Infinity（CR-005：vadTripleSchema 的 .min/.max NaN 比较返 false 可漏 NaN，此处兜底）。
  if (!Number.isFinite(v.v) || !Number.isFinite(v.a) || !Number.isFinite(v.d)) return null;
  return { v: v.v, a: v.a, d: v.d };
}

/**
 * 从 6.6 emotional patch value 守性抽 VAD（best-effort，design §3 双轨粒度差）。
 *
 * 6.6 emotional patch value 是自由 JSON（worldPatchSchema.value: z.unknown()），5.2 约定可带可选 vad 投影。
 * 常见形态：单值 `/mood="恐惧"`（无 VAD）/ `{objective:"恐惧", reader_perceived:"镇定", vad:{v,a,d}}`（分层 + VAD）/
 * `{vad:{v,a,d}}`（直挂 VAD）。本 helper 从常见形态 best-effort 抽 VAD；抽不到返 null（DTW 降级跳过）。
 *
 * 范式判据：抽 VAD = 纯代码结构查找（无语义）；「这个 mood 该映射什么 VAD」归提取器 LLM（5.2 已产）。
 */
function extractVadFromPatchValue(value: unknown): VadTriple | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  // 直挂 vad。
  const direct = parseVadTriple(obj.vad);
  if (direct) return direct;
  // 分层 {objective, reader_perceived}（认知/情绪轴分层约定，6.6）：objective.vad 优先（角色真实情绪）。
  if (obj.objective && typeof obj.objective === 'object') {
    const v = parseVadTriple((obj.objective as Record<string, unknown>).vad);
    if (v) return v;
  }
  if (obj.reader_perceived && typeof obj.reader_perceived === 'object') {
    const v = parseVadTriple((obj.reader_perceived as Record<string, unknown>).vad);
    if (v) return v;
  }
  return null;
}

// ── 纯函数（design §2，AGENT-005）──

/**
 * 从角色卡 personality.emotionElasticity 映射 τ + 初始 setpoint（性格基线 VAD，design §4）。
 *
 * τ 映射：
 * - elasticity=0（冻结/创伤）→ τ=0 **冻结特例**（CR-006：忠实 brainstorming #10 创伤情绪不减衰）。
 *   decayExpected 的 τ<=0 frozen guard 生效（返 peak 不衰减），情绪锁在 peak。design §4 原注「τ=TAU_MAX 近冻结」
 *   改为真冻结——TAU_MAX=10 仍非零衰减（伪冻结），且 TAU_MIN=0.1 clamp 致 frozen guard 不可达（死码）。
 * - 否则 `τ = TAU_MAX · (1 - elasticity)` clamp [TAU_MIN, TAU_MAX]：
 *   - elasticity=1（极弹性/来得快走得快）→ τ=TAU_MIN（极快衰减回基线）。
 *   - 中间（持久深沉）→ 中等 τ。
 *   clamp [TAU_MIN, TAU_MAX] 免无界（极弹性仍走快衰减）。
 *
 * 初始 setpoint = 性格基线 VAD。asset_cards 角色卡 schema 无基线 VAD 字段（设计：基线随 payoff 动态调整，
 * 首章默认中性 {0,0,0}）。setpoint 经 adjustSetpoint（payoff 联动）逐章演化，反哺下一轮 Director。
 *
 * @param characterCard  角色卡（读 id + personality.emotionElasticity）。
 * @param defaultTau     elasticity 缺失时的默认 τ（缺省 DEFAULT_TAU）。
 * @returns              { characterId, setpoint(初始中性), tau, elasticityMissing }。
 */
export function computeSetpoint(
  characterCard: CharacterCardForEmotion,
  defaultTau: number = DEFAULT_TAU,
): { characterId: string; setpoint: VadTriple; tau: number; elasticityMissing: boolean } {
  const raw = characterCard.personality?.emotionElasticity;
  let tau: number;
  let elasticityMissing = false;
  if (typeof raw !== 'number' || Number.isNaN(raw)) {
    tau = defaultTau;
    elasticityMissing = true;
  } else if (raw === 0) {
    // CR-006：冻结特例——elasticity=0 = 创伤冻结（brainstorming #10），τ=0 致 decayExpected frozen guard 生效。
    tau = 0;
  } else {
    // τ = TAU_MAX · (1 - elasticity)：elasticity 高 → τ 小（快衰减）/ 低 → τ 大（慢衰减）。
    // clamp [TAU_MIN, TAU_MAX]：TAU_MIN 免 τ=0 数学未定义（冻结由上面 raw===0 特例单独处理），TAU_MAX 免无界。
    tau = clamp(TAU_MAX * (1 - raw), TAU_MIN, TAU_MAX);
  }
  return {
    characterId: characterCard.id,
    setpoint: { v: 0, a: 0, d: 0 },
    tau,
    elasticityMissing,
  };
}

/**
 * AGENT-005 衰减公式：`emotion(t) = setpoint + (peak - setpoint) · e^{-t/τ}`（per VAD 轴，纯函数）。
 *
 * 高潮（peak）后情绪向性格基线 setpoint 指数衰减回归——高潮是峰非高原（brainstorming #1/#22/#10）。
 * - τ 大 = 慢衰减（持久深沉）/ τ 小 = 快衰减（极弹性）。
 * - τ <= 0 = 冻结 guard（design §2.1「τ=0 冻结」：创伤角色情绪不衰减，锁死在 peak，返 peak 不变）。
 * - t <= 0 = 尚未衰减（返 peak）。
 *
 * @param peak     t=0 时的峰值情绪（场内高潮 VAD）。
 * @param setpoint 性格基线 VAD（t→∞ 的回归目标）。
 * @param tau      衰减时间常数（computeSetpoint 产）。
 * @param t        距 peak 的时间（场数差 / storyTime 差）。
 * @returns        t 时刻的期望情绪 VAD。
 */
export function decayExpected(
  peak: VadTriple,
  setpoint: VadTriple,
  tau: number,
  t: number,
): VadTriple {
  // τ<=0 冻结 guard：创伤角色情绪锁死在 peak，不衰减（design §2.1）。
  if (tau <= 0) return { v: peak.v, a: peak.a, d: peak.d };
  // t<=0 → 返 peak（尚未衰减）。
  if (t <= 0) return { v: peak.v, a: peak.a, d: peak.d };
  const decay = Math.exp(-t / tau);
  return {
    v: setpoint.v + (peak.v - setpoint.v) * decay,
    a: setpoint.a + (peak.a - setpoint.a) * decay,
    d: setpoint.d + (peak.d - setpoint.d) * decay,
  };
}

/**
 * per-character VAD 序列衰减验证（角色层 setpoint 衰减，design §2.1）。纯函数。
 *
 * arousal（唤醒度）为情绪强度轴（VAD 中 arousal = 激活度，高潮 = 高 arousal）。算法：
 * - 跟踪 running peak（arousal 新高且高于 setpoint+容差 → 新峰，更新 peakArousal/peakIdx）。
 * - peak 后每点算期望衰减 `decayExpected(peak, setpoint, tau, dt)`，实际 arousal 超期望+容差 → plateauStep。
 * - plateauSeverity = plateauSteps / (pointCount-1)，≥ PLATEAU_SEVERITY_THRESHOLD → plateauDetected（flag）。
 *
 * **plateau = peak 后无回落高原**（违反享乐适应：高潮是峰非高原，brainstorming #1）。正常起伏（peak 后衰减）不 flag。
 *
 * @param vadSeries   per-character VAD 序列（按场序，从 emotion_curve.points[].characters[].vad 抽）。
 * @param setpoint    性格基线 VAD（computeSetpoint 产）。
 * @param tau         衰减时间常数（computeSetpoint 产）。
 * @param characterId 角色 id（透传结果，供聚合）。
 */
export function verifyCharacterArc(
  vadSeries: readonly VadTriple[],
  setpoint: VadTriple,
  tau: number,
  characterId: string,
): CharacterArcMetric {
  const pointCount = vadSeries.length;
  if (pointCount === 0) {
    return {
      characterId,
      plateauDetected: false,
      peakCount: 0,
      pointCount: 0,
      degraded: true,
      plateauSeverity: 0,
    };
  }
  let peakCount = 0;
  let plateauSteps = 0;
  let peakArousal = Number.NEGATIVE_INFINITY;
  let peakIdx = -1;
  for (let i = 0; i < vadSeries.length; i++) {
    const a = vadSeries[i].a;
    // CR-002: arousal 回落到 baseline 附近（setpoint+容差以下）→ reset peak cycle（开新周期）。
    // 防振荡弧（合理平静↔愤怒交替，如 [0.8,0.3,0.8,0.3]）误报 plateau：每次回落基线重置 running peak，
    // 下个新高重建 peak；持续高原（peak 后维持高位不回落）不受影响（arousal 不满足 reset 条件，仍累计 plateauSteps）。
    if (a < setpoint.a + PLATEAU_TOLERANCE) {
      peakIdx = -1;
      peakArousal = Number.NEGATIVE_INFINITY;
      continue;
    }
    // 新峰：arousal 高于 setpoint+容差 且高于当前 running peak（含首峰建立）。
    if (a > setpoint.a + PLATEAU_TOLERANCE && a > peakArousal) {
      peakCount++;
      peakArousal = a;
      peakIdx = i;
      continue;
    }
    // peak 后衰减期：实际 arousal 与期望衰减比对。
    if (peakIdx >= 0 && i > peakIdx) {
      const dt = i - peakIdx;
      const peak = vadSeries[peakIdx];
      const expected = decayExpected(peak, setpoint, tau, dt);
      if (a > expected.a + PLATEAU_TOLERANCE) {
        plateauSteps++; // 实际高于期望 → 未回落（plateau）
      }
    }
  }
  const plateauSeverity = pointCount > 1 ? plateauSteps / (pointCount - 1) : 0;
  const plateauDetected = plateauSteps > 0 && plateauSeverity >= PLATEAU_SEVERITY_THRESHOLD;
  return { characterId, plateauDetected, peakCount, pointCount, degraded: false, plateauSeverity };
}

/** verifyReaderTopology 可选参数（支持跨章蓄水池衔接、分布区间标尺与自由破格豁免，Wave 8 P0-06 + V3）。 */
export interface VerifyReaderTopologyOptions {
  /** 上游跨章滑窗传入的蓄水池初态（缺省则从零起步，100% 兼容旧单章调用）。 */
  reservoirCarryIn?: CompressionReservoirCarryIn | null;
  /** 蓄水池每步衰减因子（默认 RESERVOIR_DECAY_FACTOR = 0.92）。 */
  reservoirDecayFactor?: number;
  /** 最小有效下压深度门槛（默认按 structureStrictness / plotRuler 推导，未设时 0.15）。 */
  minCompressionDepth?: number;
  /** 压爽比下界（显式指定时优先于 plotRuler 区间）。 */
  minCompressionToReboundRatio?: number;
  /** 压爽比上界（显式指定时优先于 plotRuler 区间）。 */
  maxCompressionToReboundRatio?: number;
  /** Wave 8 V3：自适应节奏标尺档案（自足结构兼容类型，优先读取 compressionToReboundRatioBand）。 */
  plotRuler?: EmotionPlotRulerInput | null;
  /** Wave 8 V3：直接传入压爽比分布区间 `{ min, p25, p75, max, variance_note? }`（简写入口，优先于 plotRuler.compressionToReboundRatioBand）。 */
  plotRulerBand?: EmotionDistributionBand | null;
  /** Wave 8 V3：全书结构松紧度三档（commercial_tight | balanced_organic | literary_freeform）。 */
  structureStrictness?: StructureStrictness | null;
  /** Wave 8 V3：单章/单元「🕊️ 自由破格/留白」豁免开关（true 时抑制蓄势与软泄气报警并透传标记）。 */
  freeformOverride?: boolean;
  /** Wave 8 V3：作者声明的「刻意为之 · 标记破格」原因（非空时同步抑制商业模板报警并透传下游）。 */
  intentionalVarianceReason?: string | null;
  /** 正效价高潮连续拉升阈值（用于跨章 isClimaxChapter 判定，默认 3）。 */
  consecutiveRiseThreshold?: number;
  /** 无微光连续深压抑场数上限（默认按 structureStrictness / plotRuler 推导）。 */
  maxConsecutiveSuppressionThreshold?: number;
}

/** resolveEmotionVerifyThresholds 归一化产出（纯代码确定性阈值解析结果）。 */
export interface ResolvedEmotionVerifyThresholds {
  /** 归一化后的结构松紧度（缺省回落 balanced_organic）。 */
  structureStrictness: StructureStrictness;
  /** 调用方是否显式指定了 structureStrictness（用于避免旧无参调用多出新键）。 */
  strictnessExplicit: boolean;
  /** 是否触发自由破格 / 留白 / 文学模式豁免。 */
  freeformExempt: boolean;
  /** 触发豁免的来源渠道（未豁免时 undefined）。 */
  freeformExemptSource?: FreeformExemptSource;
  /** 裁剪后的作者刻意破格原因（未填时 undefined）。 */
  intentionalVarianceReason?: string;
  /** 面向 UI 与 Director/Reviewer 的刻意破格/留白标记文案（仅豁免时产出）。 */
  intentionalVarianceLabel?: string;
  decayFactor: number;
  minCompressionDepth: number;
  minRatio: number;
  maxRatio: number;
  consecutiveRiseThreshold: number;
  consecutiveFlatThreshold: number;
  maxConsecutiveSuppressionThreshold: number;
  appliedRatioBand?: AppliedRatioBand;
}

function normalizeStructureStrictness(raw: unknown): {
  value: StructureStrictness;
  explicit: boolean;
} {
  if (raw === 'commercial_tight' || raw === 'balanced_organic' || raw === 'literary_freeform') {
    return { value: raw, explicit: true };
  }
  return { value: 'balanced_organic', explicit: false };
}

function finiteNonNegative(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function finitePositiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : undefined;
}

function normalizeDistributionBand(
  raw: EmotionDistributionBand | null | undefined,
): { min: number; p25?: number; p75?: number; max: number; varianceNote?: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rawMin = finiteNonNegative(raw.min);
  const rawMax = finiteNonNegative(raw.max);
  if (rawMin === undefined || rawMax === undefined) return undefined;
  const min = Math.min(rawMin, rawMax);
  const max = Math.max(rawMin, rawMax);
  const rawP25 = finiteNonNegative(raw.p25);
  const rawP75 = finiteNonNegative(raw.p75);
  let p25 = rawP25 !== undefined ? clamp(rawP25, min, max) : undefined;
  let p75 = rawP75 !== undefined ? clamp(rawP75, min, max) : undefined;
  if (p25 !== undefined && p75 !== undefined && p25 > p75) {
    const tmp = p25;
    p25 = p75;
    p75 = tmp;
  }
  const varianceNote =
    typeof raw.variance_note === 'string' && raw.variance_note.trim().length > 0
      ? raw.variance_note.trim()
      : undefined;
  return {
    min,
    ...(p25 !== undefined ? { p25 } : {}),
    ...(p75 !== undefined ? { p75 } : {}),
    max,
    ...(varianceNote !== undefined ? { varianceNote } : {}),
  };
}

/**
 * 确定性解析情绪校验自适应阈值与自由破格豁免状态（Wave 8 V3，ADR-3 纯代码）。
 *
 * 优先级（高 → 低）：
 * 1. 显式数值覆盖（minCompressionToReboundRatio / maxCompressionToReboundRatio / minCompressionDepth 等）
 * 2. 分布区间标尺（plotRulerBand ?? plotRuler.compressionToReboundRatioBand）：
 *    - `commercial_tight` 自动收窄至核心内区间 `[p25 ?? min, p75 ?? max]`
 *    - `balanced_organic` / `literary_freeform` 采用宽容波动区间 `[min, max]`（鼓励长短变奏）
 * 3. `plotRuler.emotionThresholds` 平面阈值
 * 4. `structureStrictness` 档位默认（`balanced_organic` 与旧版全局默认 100% 一致）
 */
export function resolveEmotionVerifyThresholds(
  options?: VerifyReaderTopologyOptions & { consecutiveFlatThreshold?: number },
): ResolvedEmotionVerifyThresholds {
  const { value: structureStrictness, explicit: strictnessExplicit } = normalizeStructureStrictness(
    options?.structureStrictness,
  );
  const trimmedReason =
    typeof options?.intentionalVarianceReason === 'string' &&
    options.intentionalVarianceReason.trim().length > 0
      ? options.intentionalVarianceReason.trim()
      : undefined;

  let freeformExemptSource: FreeformExemptSource | undefined;
  if (options?.freeformOverride === true) {
    freeformExemptSource = 'freeform_override';
  } else if (structureStrictness === 'literary_freeform') {
    freeformExemptSource = 'literary_freeform';
  } else if (trimmedReason !== undefined) {
    freeformExemptSource = 'intentional_variance_reason';
  }
  const freeformExempt = freeformExemptSource !== undefined;

  let intentionalVarianceLabel: string | undefined;
  if (freeformExempt) {
    if (trimmedReason) {
      intentionalVarianceLabel = `${INTENTIONAL_VARIANCE_BADGE_PREFIX}：${trimmedReason}`;
    } else if (freeformExemptSource === 'literary_freeform') {
      intentionalVarianceLabel = `${INTENTIONAL_VARIANCE_BADGE_PREFIX}（文学探索/慢热模式）`;
    } else {
      intentionalVarianceLabel = INTENTIONAL_VARIANCE_BADGE_PREFIX;
    }
  }

  const decayFactor = clamp(
    typeof options?.reservoirDecayFactor === 'number' &&
      Number.isFinite(options.reservoirDecayFactor)
      ? options.reservoirDecayFactor
      : RESERVOIR_DECAY_FACTOR,
    0,
    1,
  );

  const ruler = options?.plotRuler ?? undefined;
  const rulerThresholds = ruler?.emotionThresholds ?? undefined;
  const normalizedBand = normalizeDistributionBand(
    options?.plotRulerBand ?? ruler?.compressionToReboundRatioBand,
  );

  const defaultMinRatio =
    structureStrictness === 'commercial_tight'
      ? COMMERCIAL_TIGHT_MIN_COMPRESSION_TO_REBOUND_RATIO
      : DEFAULT_MIN_COMPRESSION_TO_REBOUND_RATIO;
  const defaultMaxRatio =
    structureStrictness === 'commercial_tight'
      ? COMMERCIAL_TIGHT_MAX_COMPRESSION_TO_REBOUND_RATIO
      : DEFAULT_MAX_COMPRESSION_TO_REBOUND_RATIO;

  const bandMin = normalizedBand
    ? structureStrictness === 'commercial_tight'
      ? (normalizedBand.p25 ?? normalizedBand.min)
      : normalizedBand.min
    : undefined;
  const bandMax = normalizedBand
    ? structureStrictness === 'commercial_tight'
      ? (normalizedBand.p75 ?? normalizedBand.max)
      : normalizedBand.max
    : undefined;

  const explicitMinRatio = finiteNonNegative(options?.minCompressionToReboundRatio);
  const explicitMaxRatio = finiteNonNegative(options?.maxCompressionToReboundRatio);
  const rulerFlatMinRatio = finiteNonNegative(rulerThresholds?.minCompressionToReboundRatio);
  const rulerFlatMaxRatio = finiteNonNegative(rulerThresholds?.maxCompressionToReboundRatio);

  const minRatio = explicitMinRatio ?? bandMin ?? rulerFlatMinRatio ?? defaultMinRatio;
  const maxRatio = Math.max(
    minRatio,
    explicitMaxRatio ?? bandMax ?? rulerFlatMaxRatio ?? defaultMaxRatio,
  );

  const appliedRatioBand: AppliedRatioBand | undefined = normalizedBand
    ? {
        min: normalizedBand.min,
        ...(normalizedBand.p25 !== undefined ? { p25: normalizedBand.p25 } : {}),
        ...(normalizedBand.p75 !== undefined ? { p75: normalizedBand.p75 } : {}),
        max: normalizedBand.max,
        effectiveMin: minRatio,
        effectiveMax: maxRatio,
        ...(normalizedBand.varianceNote !== undefined
          ? { varianceNote: normalizedBand.varianceNote }
          : {}),
      }
    : undefined;

  const explicitMinDepth = finiteNonNegative(options?.minCompressionDepth);
  const rulerMinDepth =
    finiteNonNegative(ruler?.minCompressionDepth) ??
    (typeof ruler?.minCompressionDip === 'number' && Number.isFinite(ruler.minCompressionDip)
      ? Math.abs(ruler.minCompressionDip)
      : undefined) ??
    (typeof rulerThresholds?.minCompressionDip === 'number' &&
    Number.isFinite(rulerThresholds.minCompressionDip)
      ? Math.abs(rulerThresholds.minCompressionDip)
      : undefined);
  const defaultMinDepth =
    structureStrictness === 'commercial_tight'
      ? COMMERCIAL_TIGHT_MIN_COMPRESSION_DEPTH
      : Math.abs(REQUIRED_COMPRESSION_DIP_THRESHOLD);
  const minCompressionDepth = explicitMinDepth ?? rulerMinDepth ?? defaultMinDepth;

  const consecutiveRiseThreshold =
    finitePositiveInt(options?.consecutiveRiseThreshold) ??
    finitePositiveInt(ruler?.maxConsecutiveClimaxChapters) ??
    finitePositiveInt(rulerThresholds?.maxConsecutiveClimaxChapters) ??
    DEFAULT_CONSECUTIVE_RISE_THRESHOLD;

  const consecutiveFlatThreshold =
    finitePositiveInt(options?.consecutiveFlatThreshold) ??
    finitePositiveInt(rulerThresholds?.flatSpanThreshold) ??
    DEFAULT_CONSECUTIVE_FLAT_THRESHOLD;

  const defaultMaxSuppression =
    structureStrictness === 'commercial_tight'
      ? COMMERCIAL_TIGHT_MAX_CONSECUTIVE_SUPPRESSION
      : DEFAULT_MAX_CONSECUTIVE_SUPPRESSION;
  const maxConsecutiveSuppressionThreshold =
    finitePositiveInt(options?.maxConsecutiveSuppressionThreshold) ??
    finitePositiveInt(ruler?.maxConsecutiveSuppressionChapters) ??
    finitePositiveInt(rulerThresholds?.maxConsecutiveSuppressionChapters) ??
    defaultMaxSuppression;

  return {
    structureStrictness,
    strictnessExplicit,
    freeformExempt,
    ...(freeformExemptSource !== undefined ? { freeformExemptSource } : {}),
    ...(trimmedReason !== undefined ? { intentionalVarianceReason: trimmedReason } : {}),
    ...(intentionalVarianceLabel !== undefined ? { intentionalVarianceLabel } : {}),
    decayFactor,
    minCompressionDepth,
    minRatio,
    maxRatio,
    consecutiveRiseThreshold,
    consecutiveFlatThreshold,
    maxConsecutiveSuppressionThreshold,
    ...(appliedRatioBand !== undefined ? { appliedRatioBand } : {}),
  };
}

/**
 * 归一化构造分段挤压蓄水池初态（纯函数，防御 NaN / Infinity / 负深度）。
 */
export function createCompressionReservoir(
  carryIn?: CompressionReservoirCarryIn | null,
): CompressionReservoir {
  const setpoint =
    carryIn && typeof carryIn.setpoint === 'number' && Number.isFinite(carryIn.setpoint)
      ? clamp(carryIn.setpoint, -1, 1)
      : 0;
  const reservoirDepth =
    carryIn && typeof carryIn.reservoirDepth === 'number' && Number.isFinite(carryIn.reservoirDepth)
      ? Math.max(0, carryIn.reservoirDepth)
      : 0;
  const compressionSpan =
    carryIn &&
    typeof carryIn.compressionSpan === 'number' &&
    Number.isFinite(carryIn.compressionSpan)
      ? Math.max(0, Math.floor(carryIn.compressionSpan))
      : 0;
  const hopeSparkPresent = Boolean(carryIn?.hopeSparkPresent);

  const state: CompressionReservoir = {
    setpoint,
    reservoirDepth,
    compressionSpan,
    hopeSparkPresent,
  };
  if (
    carryIn &&
    typeof carryIn.consecutiveSuppressionChapters === 'number' &&
    Number.isFinite(carryIn.consecutiveSuppressionChapters)
  ) {
    state.consecutiveSuppressionChapters = Math.max(
      0,
      Math.floor(carryIn.consecutiveSuppressionChapters),
    );
  }
  if (
    carryIn &&
    typeof carryIn.consecutiveClimaxChapters === 'number' &&
    Number.isFinite(carryIn.consecutiveClimaxChapters)
  ) {
    state.consecutiveClimaxChapters = Math.max(0, Math.floor(carryIn.consecutiveClimaxChapters));
  }
  if (carryIn && typeof carryIn.lastUnitId === 'string' && carryIn.lastUnitId.trim().length > 0) {
    state.lastUnitId = carryIn.lastUnitId.trim();
  }
  return state;
}

function resetCompressionReservoir(reservoir: CompressionReservoir): void {
  reservoir.reservoirDepth = 0;
  reservoir.compressionSpan = 0;
  reservoir.hopeSparkPresent = false;
  reservoir.consecutiveSuppressionChapters = 0;
}

/**
 * 读者层 topology 节奏验证（sceneMood 弧 rise/fall/flat/peak，design §2.2 + Wave 8 P0-06 分段蓄水池）。纯函数。
 *
 * 写作正当性：写作思维原理 line 305-306「情绪无法长时间保存，需持续阶段性动态操控」——**读者**对持续刺激麻木。
 * 作者画情绪线（line 358-390）必须有起落（rise/fall/peak 交替），持续上行无回落 = 持续高潮致麻木 → flag。
 *
 * 分段蓄水池状态机（CompressionReservoir）：
 * - 每次下压按 `decayFactor`（默认 0.92）/步衰减累积 `reservoirDepth`，避免早期一次委屈永久保鲜；
 * - 识别有效爽点释放后计算压爽比 `compressionDepth / max(0.05, reboundPeak)` 并立即重置蓄水池，
 *   防止开头受过一次委屈后续 100 章爽点失明；
 * - 支持可选 `options.reservoirCarryIn` 承接上游跨章蓄压（缺省时 100% 兼容旧单章无参调用）。
 *
 * VAD 缺失（sceneVad null）→ 该点方向 flat + degraded=true（无数值判方向，退 flat；语义距离归 5.4 LLM）。
 *
 * @param sceneVadSeries per-scene 读者氛围 VAD 序列（从 emotion_curve.points[].sceneVad 抽，可能含 null）。
 * @param options        可选跨章蓄水池初态与压爽比阈值配置。
 */
export function verifyReaderTopology(
  sceneVadSeries: readonly (VadTriple | null | undefined)[],
  options?: VerifyReaderTopologyOptions,
): ReaderTopologyMetric {
  const carryIn = options?.reservoirCarryIn;
  const hasCarryIn = carryIn !== undefined && carryIn !== null;
  const reservoir = createCompressionReservoir(carryIn);
  const resolved = resolveEmotionVerifyThresholds(options);

  const freeformMeta: Pick<
    ReaderTopologyMetric,
    | 'structureStrictness'
    | 'freeformOverrideApplied'
    | 'freeformExemptSource'
    | 'intentionalVarianceReason'
    | 'intentionalVarianceLabel'
    | 'appliedRatioBand'
  > = {
    ...(resolved.strictnessExplicit ? { structureStrictness: resolved.structureStrictness } : {}),
    ...(resolved.freeformExempt ? { freeformOverrideApplied: true } : {}),
    ...(resolved.freeformExemptSource
      ? { freeformExemptSource: resolved.freeformExemptSource }
      : {}),
    ...(resolved.intentionalVarianceReason
      ? { intentionalVarianceReason: resolved.intentionalVarianceReason }
      : {}),
    ...(resolved.intentionalVarianceLabel
      ? { intentionalVarianceLabel: resolved.intentionalVarianceLabel }
      : {}),
    ...(resolved.appliedRatioBand ? { appliedRatioBand: resolved.appliedRatioBand } : {}),
  };

  const n = sceneVadSeries.length;
  if (n === 0) {
    return {
      directions: [],
      maxConsecutiveRise: 0,
      maxConsecutiveFlat: 0,
      degraded: true,
      payoffValenceDomSeries: [],
      maxConsecutiveClimaxRise: 0,
      maxConsecutiveDualFlat: 0,
      maxConsecutiveSuppression: 0,
      unearnedPayoffDetected: false,
      underReleasedPayoffDetected: false,
      overSuppressionDetected: false,
      compressionReboundDetected: false,
      reboundEvents: [],
      reservoirState: reservoir,
      ...freeformMeta,
    };
  }
  const { decayFactor, minCompressionDepth, minRatio, maxRatio } = resolved;

  const arousals: (number | null)[] = sceneVadSeries.map((pt) =>
    pt && typeof pt.a === 'number' && Number.isFinite(pt.a) ? pt.a : null,
  );
  const valences: (number | null)[] = sceneVadSeries.map((pt) =>
    pt && typeof pt.v === 'number' && Number.isFinite(pt.v) ? pt.v : null,
  );
  const payoffValenceDomSeries: (number | null)[] = sceneVadSeries.map((pt) =>
    pt &&
    typeof pt.v === 'number' &&
    typeof pt.d === 'number' &&
    Number.isFinite(pt.v) &&
    Number.isFinite(pt.d)
      ? (pt.v + pt.d) / 2
      : null,
  );
  const degraded =
    arousals.some((a) => a === null) || payoffValenceDomSeries.some((p) => p === null);
  const directions: TopologyDirection[] = [];
  for (let i = 0; i < n; i++) {
    const cur = arousals[i];
    if (i === 0 || cur === null || arousals[i - 1] === null) {
      directions.push('flat');
      continue;
    }
    const prev = arousals[i - 1] as number;
    const delta = cur - prev;
    const next = i + 1 < n ? arousals[i + 1] : null;
    const isPeak =
      delta > FLAT_DELTA_THRESHOLD && (next === null || next < cur - FLAT_DELTA_THRESHOLD);
    if (isPeak) {
      directions.push('peak');
    } else if (delta > FLAT_DELTA_THRESHOLD) {
      directions.push('rise');
    } else if (delta < -FLAT_DELTA_THRESHOLD) {
      directions.push('fall');
    } else {
      directions.push('flat');
    }
  }

  let maxConsecutiveRise = 0;
  let maxConsecutiveFlat = 0;
  let maxConsecutiveClimaxRise = 0;
  let maxConsecutiveDualFlat = 0;
  let maxConsecutiveSuppression = 0;
  let curRise = 0;
  let curFlat = 0;
  let curClimaxRise = 0;
  let curDualFlat = 0;
  let curSuppression = 0;

  let unearnedPayoffDetected = false;
  let underReleasedPayoffDetected = false;
  let compressionReboundDetected = false;
  const reboundEvents: CompressionReboundMetrics[] = [];

  // 跨章连续压抑 / 连续高潮计数状态转换跟踪（Wave 8 m-3：兼容 carry-in 透传并在单章/分段转换中正确递增与重置）。
  const priorSuppressionChapters = reservoir.consecutiveSuppressionChapters ?? 0;
  const priorClimaxChapters = reservoir.consecutiveClimaxChapters ?? 0;
  let hasValidScenePoint = false;
  let didHighPayoffRelease = false;
  let didUnderReleasedReset = false;
  let chapterMaxCompression = 0;
  let hadPostReleaseCompression = false;

  for (let i = 0; i < n; i++) {
    const d = directions[i];
    const curA = arousals[i];
    const curV = valences[i];
    const curPayoff = payoffValenceDomSeries[i];
    const prevPayoff = i > 0 ? payoffValenceDomSeries[i - 1] : null;
    const nextPayoff = i + 1 < n ? payoffValenceDomSeries[i + 1] : null;
    const nextA = i + 1 < n ? arousals[i + 1] : null;
    const deltaPayoff = curPayoff !== null && prevPayoff !== null ? curPayoff - prevPayoff : 0;

    if (d === 'rise' || d === 'peak') {
      curRise++;
      curFlat = 0;
      if (curRise > maxConsecutiveRise) maxConsecutiveRise = curRise;
      // 负效价危机升级（v < 0）属蓄力压抑拉满，绝不计入「连续高潮审美疲劳」！
      if (curV !== null && curV < 0) {
        curClimaxRise = 0;
      } else {
        curClimaxRise++;
        if (curClimaxRise > maxConsecutiveClimaxRise) {
          maxConsecutiveClimaxRise = curClimaxRise;
        }
      }
    } else if (d === 'flat') {
      curFlat++;
      curRise = 0;
      curClimaxRise = 0;
      if (curFlat > maxConsecutiveFlat) maxConsecutiveFlat = curFlat;
    } else {
      curRise = 0;
      curFlat = 0;
      curClimaxRise = 0;
    }

    if (d === 'flat' && (i === 0 || Math.abs(deltaPayoff) <= FLAT_DELTA_THRESHOLD)) {
      curDualFlat++;
      if (curDualFlat > maxConsecutiveDualFlat) maxConsecutiveDualFlat = curDualFlat;
    } else {
      curDualFlat = 0;
    }

    if (
      curV !== null &&
      curPayoff !== null &&
      curV <= DEEP_SUPPRESSION_VALENCE_THRESHOLD &&
      curPayoff <= DEEP_SUPPRESSION_PAYOFF_THRESHOLD
    ) {
      if (prevPayoff !== null && curPayoff - prevPayoff > 0.15) {
        curSuppression = 1;
      } else {
        curSuppression++;
      }
      if (curSuppression > maxConsecutiveSuppression) {
        maxConsecutiveSuppression = curSuppression;
      }
    } else {
      curSuppression = 0;
    }

    // ── 分段蓄水池状态机（Wave 8 P0-06）──
    if (curV === null || curPayoff === null) {
      const decayed = reservoir.reservoirDepth * decayFactor;
      reservoir.reservoirDepth = decayed < 1e-6 ? 0 : decayed;
      continue;
    }
    hasValidScenePoint = true;

    const isHighPayoff = curV >= HIGH_PAYOFF_THRESHOLD && curPayoff >= HIGH_PAYOFF_THRESHOLD;
    // 同一轮高潮仍在继续爬坡（下一场爽感显著更高且唤醒度未跌落）→ 等波峰处再统一结算并重置蓄水池，
    // 防止两场连贯的「反击起势→终极打脸」被误拆成前场重置、后场未蓄势。
    const isClimbingToHigherCrest =
      nextPayoff !== null &&
      nextPayoff > curPayoff + FLAT_DELTA_THRESHOLD &&
      (curA === null || nextA === null || nextA >= curA - FLAT_DELTA_THRESHOLD);

    if (isHighPayoff) {
      if (!isClimbingToHigherCrest) {
        const hasPriorContext = i > 0 || hasCarryIn;
        if (hasPriorContext) {
          const compressionDepth = reservoir.reservoirDepth;
          const reboundPeak = Math.max(0, curPayoff - reservoir.setpoint);
          const compressionToReboundRatio = compressionDepth / Math.max(0.05, reboundPeak);
          let band: CompressionReboundBand;
          if (compressionDepth < minCompressionDepth || compressionToReboundRatio < minRatio) {
            band = 'under_compressed';
            unearnedPayoffDetected = true;
          } else if (compressionToReboundRatio > maxRatio) {
            band = 'over_compressed_under_released';
            underReleasedPayoffDetected = true;
          } else {
            band = 'balanced';
            compressionReboundDetected = true;
          }
          reboundEvents.push({
            sceneIndex: i,
            compressionDepth,
            reboundPeak,
            compressionToReboundRatio,
            band,
          });
        }
        // 有效高潮释放结算后立即重置蓄水池，开启下一轮蓄压周期。
        resetCompressionReservoir(reservoir);
        didHighPayoffRelease = true;
        hadPostReleaseCompression = false;
      }
      continue;
    }

    // 深蓄压后的弱正向释放峰（仅在后续明确回落且压爽比超上限时判定为释放泄气，避免误杀章末蓄势微光）。
    const isWeakPositive =
      curV >= WEAK_RELEASE_PAYOFF_THRESHOLD && curPayoff >= WEAK_RELEASE_PAYOFF_THRESHOLD;
    const followedByCooldown =
      nextPayoff !== null &&
      (nextPayoff < curPayoff - FLAT_DELTA_THRESHOLD ||
        (curA !== null && nextA !== null && nextA < curA - FLAT_DELTA_THRESHOLD));
    if (
      isWeakPositive &&
      !isClimbingToHigherCrest &&
      followedByCooldown &&
      reservoir.reservoirDepth >= DEEP_COMPRESSION_RESERVOIR_THRESHOLD
    ) {
      const compressionDepth = reservoir.reservoirDepth;
      const reboundPeak = Math.max(0, curPayoff - reservoir.setpoint);
      const compressionToReboundRatio = compressionDepth / Math.max(0.05, reboundPeak);
      if (compressionToReboundRatio > maxRatio) {
        underReleasedPayoffDetected = true;
        reboundEvents.push({
          sceneIndex: i,
          compressionDepth,
          reboundPeak,
          compressionToReboundRatio,
          band: 'over_compressed_under_released',
        });
        resetCompressionReservoir(reservoir);
        didUnderReleasedReset = true;
        hadPostReleaseCompression = false;
        continue;
      }
    }

    // 非释放步：先按 0.92 衰减既有蓄水深度，再叠加本步新增下压深度。
    const decayedDepth = reservoir.reservoirDepth * decayFactor;
    const pointCompression = Math.max(0, reservoir.setpoint - curPayoff, reservoir.setpoint - curV);
    if (pointCompression > 0) {
      reservoir.reservoirDepth = Math.max(decayedDepth, pointCompression);
      reservoir.compressionSpan += 1;
      if (pointCompression > chapterMaxCompression) {
        chapterMaxCompression = pointCompression;
      }
      if (
        pointCompression >= minCompressionDepth &&
        (didHighPayoffRelease || didUnderReleasedReset)
      ) {
        hadPostReleaseCompression = true;
      }
      if (prevPayoff !== null && curPayoff - prevPayoff > 0.15) {
        reservoir.hopeSparkPresent = true;
      }
    } else {
      reservoir.reservoirDepth = decayedDepth < 1e-6 ? 0 : decayedDepth;
      if (reservoir.reservoirDepth > 0 && prevPayoff !== null && curPayoff - prevPayoff > 0.15) {
        reservoir.hopeSparkPresent = true;
      }
    }
  }

  if (hasValidScenePoint) {
    const hadEffectiveCompression =
      chapterMaxCompression >= minCompressionDepth || maxConsecutiveSuppression > 0;
    const isClimaxChapter =
      didHighPayoffRelease || maxConsecutiveClimaxRise >= resolved.consecutiveRiseThreshold;

    if (isClimaxChapter) {
      reservoir.consecutiveSuppressionChapters = hadPostReleaseCompression ? 1 : 0;
      reservoir.consecutiveClimaxChapters = priorClimaxChapters + 1;
    } else if (didUnderReleasedReset) {
      reservoir.consecutiveSuppressionChapters = hadPostReleaseCompression ? 1 : 0;
      reservoir.consecutiveClimaxChapters = 0;
    } else if (hadEffectiveCompression) {
      reservoir.consecutiveSuppressionChapters = priorSuppressionChapters + 1;
      reservoir.consecutiveClimaxChapters = 0;
    } else {
      reservoir.consecutiveSuppressionChapters = 0;
      reservoir.consecutiveClimaxChapters = 0;
    }
  }

  const rawOverSuppression =
    maxConsecutiveSuppression >= resolved.maxConsecutiveSuppressionThreshold;
  // 开启 freeform_override / literary_freeform / intentional_variance_reason 时，
  // 抑制蓄势不足 / 软泄气 / 商业深压抑报警布尔值，但完整保留 reboundEvents 与 reservoirState 实测数学记录！
  const effectiveUnearned = resolved.freeformExempt ? false : unearnedPayoffDetected;
  const effectiveUnderReleased = resolved.freeformExempt ? false : underReleasedPayoffDetected;
  const overSuppressionDetected = resolved.freeformExempt ? false : rawOverSuppression;

  return {
    directions,
    maxConsecutiveRise,
    maxConsecutiveFlat,
    degraded,
    payoffValenceDomSeries,
    maxConsecutiveClimaxRise,
    maxConsecutiveDualFlat,
    maxConsecutiveSuppression,
    unearnedPayoffDetected: effectiveUnearned,
    underReleasedPayoffDetected: effectiveUnderReleased,
    overSuppressionDetected,
    compressionReboundDetected,
    reboundEvents,
    reservoirState: reservoir,
    ...freeformMeta,
  };
}

/**
 * DTW（Dynamic Time Warping）不等长 VAD 序列对齐距离（章级偏离指纹，辅，design §2.1）。纯函数。
 *
 * 经典 DTW（O(n·m)）+ VAD 三维欧氏距离 cost。对齐目标轨 per-scene VAD 序列 vs 实际轨 per-chapter VAD 序列
 * （章切面 vs 多场点，不等长，design §3 双轨粒度差）。归一化（/max(n,m)）使距离与序列长度解耦，可比跨弧。
 *
 * 🔑 **统计指纹非语义裁判**（正交于 6.x「对比归语义」）：DTW 量 VAD 形状距离，不判「目标是否落地正文」
 * （归 Reader-Audit 5.4）。DTW 进 ledger 作可追踪统计指纹（07-23 design:258）。
 *
 * @param targetSeries 目标轨 VAD 序列（Director per-scene 产，per-character）。
 * @param actualSeries 实际轨 VAD 序列（6.6 emotional patches per-chapter，per-character）。
 * @returns            归一化 DTW 距离（≥0）；任一空 → 0（graceful，无可比）。
 */
export function dtwDistance(
  targetSeries: readonly VadTriple[],
  actualSeries: readonly VadTriple[],
): number {
  const n = targetSeries.length;
  const m = actualSeries.length;
  if (n === 0 || m === 0) return 0;
  // dp[i][j] = align target[0..i-1] with actual[0..j-1] 的最小累计 cost。
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY),
  );
  dp[0][0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = vadDistance(targetSeries[i - 1], actualSeries[j - 1]);
      dp[i][j] = cost + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  // 归一化：/max(n,m) 解耦序列长度（跨弧可比）。
  return dp[n][m] / Math.max(n, m);
}

/**
 * payoff 联动 setpoint 动态调整（AGENT-005 2.4，design §2.1）。纯函数。
 *
 * 兑现 payoff → setpoint 上调（角色成长基线上移，写作思维原理 line 477 高潮提供超越日常的满足感）；
 * 未兑现 → 压低（创伤，line 67 失去目标与情绪付出）；catharsis_point 命中 → 上调（层层递进的释放点）。
 *
 * 调整幅度固定步长 PAYOFF_STEP（每兑现/catharsis 上调 / 每未兑现压低），valence+dominance 同向（成长=掌控感上移）、
 * arousal 轻微同向（0.5 系数，情绪基态微调），clamp VAD -1..1（vadTripleSchema 范围守）。
 *
 * 🔑 **纯代码机械调整**——不判「这个 payoff 该上调 setpoint 多少」（归 LLM Director 重规划，design §6），
 * 只做确定性步长叠加。范式判据：payoff 计数（resolvePromiseFulfillment 派生）+ 步长数学 = 纯代码（ADR-3）。
 *
 * @param characterId      角色 id（透传，供聚合）。
 * @param currentSetpoint  当前 setpoint VAD（computeSetpoint 产的初始中性 或 上轮 adjusted）。
 * @param payoffEvents     payoff 事件（caller 从 promiseRegistry 算：{fulfilled}）。
 * @param catharsisPoints  catharsis_points（from emotion_curve.catharsis_points，curve 级 string；>0 = 命中）。
 */
export function adjustSetpoint(
  characterId: string,
  currentSetpoint: VadTriple,
  payoffEvents: readonly PayoffEvent[],
  catharsisPoints: readonly string[],
): AdjustedSetpoint {
  const fulfilledCount = payoffEvents.filter((e) => e.fulfilled).length;
  const unfulfilledCount = payoffEvents.filter((e) => !e.fulfilled).length;
  const catharsisHit = catharsisPoints.length > 0;
  const upShift = fulfilledCount + (catharsisHit ? 1 : 0);
  const netShift = upShift - unfulfilledCount;
  if (netShift === 0) {
    return {
      characterId,
      setpoint: { v: currentSetpoint.v, a: currentSetpoint.a, d: currentSetpoint.d },
      adjusted: false,
      fulfilledCount,
      unfulfilledCount,
      catharsisHit,
      reason: '无 payoff/catharsis 净信号，setpoint 不变',
    };
  }
  const delta = PAYOFF_STEP * netShift;
  const setpoint: VadTriple = {
    v: clamp(currentSetpoint.v + delta, -1, 1),
    a: clamp(currentSetpoint.a + delta * 0.5, -1, 1),
    d: clamp(currentSetpoint.d + delta, -1, 1),
  };
  const reason =
    netShift > 0
      ? `setpoint 上调（成长基线上移）：兑现 ${fulfilledCount} + catharsis ${catharsisHit ? 1 : 0}`
      : `setpoint 压低（创伤）：未兑现 ${unfulfilledCount}`;
  return {
    characterId,
    setpoint,
    adjusted: true,
    fulfilledCount,
    unfulfilledCount,
    catharsisHit,
    reason,
  };
}

/**
 * emotion_curve.points[] refId 去重（D-5.1-3，5.1 deferred owner=5.3）。纯函数。
 *
 * emotionPointSchema 无 refId 唯一约束，重复 refId 双计致 DTW/衰减序列重复点歧义。取**最新**（最后出现 =
 * Director 最新意图，design §7），保留**首次出现序**（场序稳定，避重排）。
 *
 * @param points emotion_curve.points[]（可能含重复 refId）。
 * @returns       deduped points（每 refId 保留最后出现内容，序 = 首次出现序）。
 */
export function dedupePointsByRefId(points: readonly EmotionPoint[]): EmotionPoint[] {
  const lastIdxByRefId = new Map<string, number>();
  points.forEach((p, i) => {
    lastIdxByRefId.set(p.refId, i);
  });
  const seen = new Set<string>();
  const result: EmotionPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    const refId = points[i].refId;
    if (seen.has(refId)) continue;
    seen.add(refId);
    const lastIdx = lastIdxByRefId.get(refId);
    if (lastIdx === undefined) continue;
    result.push(points[lastIdx]);
  }
  return result;
}

// ── 序列抽取 helper（runEmotionVerify 内部用）──

/**
 * 从 emotion_curve 抽 per-character VAD 序列（按 point 序，每角色 vad 序列）。
 *
 * 每点 characters[].vad 是该角色在该场的情绪起点（vadEnd 是场内转变终点，另算不混入 inter-scene 弧）。
 * 角色在多点出现 → 序列按 point 序；某点缺该角色 → 跳过（不补 null，序列只含 present 场）。
 */
function buildCharacterVadSeriesFromCurve(curve: EmotionCurve): Map<string, VadTriple[]> {
  const series = new Map<string, VadTriple[]>();
  for (const point of curve.points) {
    // CR-003: point.characters 缺/坏（非数组，未经 schema parse 的运行时数据）→ graceful 跳过，不抛。
    if (!Array.isArray(point.characters)) continue;
    for (const c of point.characters) {
      // CR-005: parseVadTriple 守 NaN/非 finite/缺字段 → skip（mirror extractVadFromPatchValue 守卫）。
      const vad = parseVadTriple(c.vad);
      if (!vad) continue; // VAD 缺失/坏跳过（降级，5.1 范式：VAD 可选投影）
      const list = series.get(c.characterId);
      if (list) list.push(vad);
      else series.set(c.characterId, [vad]);
    }
  }
  return series;
}

/**
 * 从 6.6 emotional patches 抽 per-character VAD 序列（按 storyTime 序，每角色 vad 序列）。
 *
 * emotional patches（axis='emotional'）per-subject per-chapter storyTime。subjectId=角色 id。value 经
 * extractVadFromPatchValue best-effort 抽 VAD；抽不到跳过（VAD 缺失，DTW 降级）。
 */
function buildCharacterVadSeriesFromPatches(
  patches: readonly WorldPatch[],
): Map<string, VadTriple[]> {
  const emotional = patches
    .filter((p) => p.axis === 'emotional')
    .slice()
    .sort((a, b) => a.storyTime - b.storyTime);
  const series = new Map<string, VadTriple[]>();
  for (const p of emotional) {
    const vad = extractVadFromPatchValue(p.value);
    if (!vad || !p.subjectId) continue;
    const list = series.get(p.subjectId);
    if (list) list.push(vad);
    else series.set(p.subjectId, [vad]);
  }
  return series;
}

/** 从 emotion_curve 抽 sceneVad 序列（per-point，sceneVad 缺 → null）。 */
function buildSceneVadSeries(curve: EmotionCurve): (VadTriple | null)[] {
  return curve.points.map((p) => p.sceneVad ?? null);
}

// ── aggregator：runEmotionVerify（design §1-§3，emotion-verify-node 调）──

/** runEmotionVerify 可选项（阈值 + 默认 τ + 跨章蓄水池 + 标尺区间 + 自由破格豁免，纯代码机械参数）。 */
export interface RunEmotionVerifyOptions {
  /** DTW 距离超阈值 → flag（章级偏离指纹）。default DEFAULT_DTW_THRESHOLD。 */
  dtwThreshold?: number;
  /** 正效价高潮持续上行场数阈值（≥ → consecutive_climax_fatigue + reader_topology_violation）。default DEFAULT_CONSECUTIVE_RISE_THRESHOLD。 */
  consecutiveRiseThreshold?: number;
  /** 双轴持续 flat 场数阈值（≥ → reader_stagnation_flat + reader_topology_violation）。default DEFAULT_CONSECUTIVE_FLAT_THRESHOLD。 */
  consecutiveFlatThreshold?: number;
  /** 无微光回暖的连续深压抑场数上限（≥ → over_suppression_no_hope）。default DEFAULT_MAX_CONSECUTIVE_SUPPRESSION。 */
  maxConsecutiveSuppressionThreshold?: number;
  /** elasticity 缺失时的默认 τ。default DEFAULT_TAU。 */
  defaultTau?: number;
  /** 上游跨章滑窗传入的蓄水池初态（亦可在 input.reservoirCarryIn 传入，input 优先）。 */
  reservoirCarryIn?: CompressionReservoirCarryIn | null;
  /** 蓄水池每步衰减因子（默认 RESERVOIR_DECAY_FACTOR = 0.92）。 */
  reservoirDecayFactor?: number;
  /** 最小有效下压深度门槛（显式覆盖 plotRuler 与档位默认）。 */
  minCompressionDepth?: number;
  /** 压爽比下界（显式覆盖 plotRuler 分布区间）。 */
  minCompressionToReboundRatio?: number;
  /** 压爽比上界（显式覆盖 plotRuler 分布区间）。 */
  maxCompressionToReboundRatio?: number;
  /** Wave 8 V3：自适应节奏标尺档案（支持分布区间 compressionToReboundRatioBand）。 */
  plotRuler?: EmotionPlotRulerInput | null;
  /** Wave 8 V3：压爽比分布区间简写入口 `{ min, p25, p75, max, variance_note? }`。 */
  plotRulerBand?: EmotionDistributionBand | null;
  /** Wave 8 V3：全书结构松紧度三档（commercial_tight | balanced_organic | literary_freeform）。 */
  structureStrictness?: StructureStrictness | null;
  /** Wave 8 V3：单章/单元自由破格/留白开关（亦可在 input.freeformOverride 传入，input 优先）。 */
  freeformOverride?: boolean;
  /** Wave 8 V3：作者刻意破格原因（亦可在 input.intentionalVarianceReason 传入，input 优先）。 */
  intentionalVarianceReason?: string | null;
}

/** runEmotionVerify 输入（emotion-verify-node 从 artifact + asset_cards 组装）。 */
export interface RunEmotionVerifyInput {
  /** 目标轨 emotion_curve（Director 前向产，5.2）。undefined/null/空 → degraded result。 */
  emotionCurve?: EmotionCurve | null;
  /** 实际轨 emotional patches（6.6 写后抽取，供 DTW 章级指纹辅）。undefined → 跳过 DTW。 */
  emotionalPatches?: readonly WorldPatch[] | null;
  /** payoff 事件（caller 从 promiseRegistry 经 resolvePromiseFulfillment 算后传入，供 setpoint 联动）。 */
  payoffEvents?: readonly PayoffEvent[] | null;
  /** 角色卡（personality.emotionElasticity → τ；缺失用 defaultTau）。 */
  characterCards?: readonly CharacterCardForEmotion[] | null;
  /** 上游跨章滑窗蓄水池初态（可选；缺省时 100% 兼容旧单章无跨章上下文调用）。 */
  reservoirCarryIn?: CompressionReservoirCarryIn | null;
  /** Wave 8 V3：自适应节奏标尺（可选，优先于 options.plotRuler）。 */
  plotRuler?: EmotionPlotRulerInput | null;
  /** Wave 8 V3：压爽比分布区间简写（可选，优先于 options.plotRulerBand）。 */
  plotRulerBand?: EmotionDistributionBand | null;
  /** Wave 8 V3：全书结构松紧度三档（可选，优先于 options.structureStrictness）。 */
  structureStrictness?: StructureStrictness | null;
  /** Wave 8 V3：本章或所属单元的自由破格/留白开关（可选，优先于 options.freeformOverride）。 */
  freeformOverride?: boolean;
  /** Wave 8 V3：作者声明的刻意破格原因（可选，优先于 options.intentionalVarianceReason）。 */
  intentionalVarianceReason?: string | null;
  /** Wave 8 V3：高权重期待兑现后的续命/防贤者时间结构上下文（可选；缺省不触发 premature_desire_deflation）。 */
  desireRenewalContext?: DesireRenewalContext | null;
}

/**
 * 组合上述纯函数，产 EmotionVerifyResult（emotion-verify-node 调，design §1-§3）。纯函数 + graceful。
 *
 * 流程：
 * 1. emotion_curve 缺/空 → degraded result（flags=[], characterArcs=[], readerTopology 空, adjustedSetpoints=[]）。
 * 2. dedupePointsByRefId（D-5.1-3 守门，design §7）。
 * 3. 角色层：per-character VAD 序列 + computeSetpoint（角色卡 → τ/setpoint）→ verifyCharacterArc → characterArcs。
 * 4. 读者层：sceneVad 序列 → verifyReaderTopology（对接分布区间标尺 + 自由破格豁免）→ readerTopology。
 * 5. DTW（辅，actual patches present）：per-character target vs actual VAD 序列 DTW，跨角色均 → chapterDtwDistance。
 * 6. setpoint 联动：per-character adjustSetpoint（payoff + catharsis from curve.catharsis_points）→ adjustedSetpoints。
 * 7. flags 聚合：任角色 plateau → character_setpoint_violation / topology 违规 → reader_topology_violation /
 *    DTW > 阈值 → dtw_distance_high / 写后防泄气 → premature_desire_deflation；
 *    若命中 freeformOverride / literary_freeform / intentionalVarianceReason，则抑制商业节奏与蓄势/软泄气报警，
 *    将原应触发项移入 suppressedFlags 并透传「🕊️ 刻意破格/留白」标记。
 *
 * graceful：emotion_curve 空 / VAD 全缺 / elasticity 缺 / patches 缺 → 降级（degraded=true + note），不崩、不阻断。
 *
 * 🔑 范式判据：全确定性数学（衰减/topology/DTW/payoff 步长），无 LLM/无 db/无副作用。不裁判语义（归 Director/Reader-Audit）。
 *
 * @param input    emotion_curve + emotional patches + payoff + 角色卡。
 * @param options  阈值 + 默认 τ + 标尺区间 + 自由破格选项（纯代码机械参数）。
 * @returns        EmotionVerifyResult（emotion_verify_result artifact shape）。
 */
export function runEmotionVerify(
  input: RunEmotionVerifyInput,
  options?: RunEmotionVerifyOptions,
): EmotionVerifyResult {
  const dtwThreshold = options?.dtwThreshold ?? DEFAULT_DTW_THRESHOLD;
  const defaultTau = options?.defaultTau ?? DEFAULT_TAU;

  const mergedTopologyOptions: VerifyReaderTopologyOptions & { consecutiveFlatThreshold?: number } =
    {
      reservoirCarryIn:
        input.reservoirCarryIn !== undefined ? input.reservoirCarryIn : options?.reservoirCarryIn,
      reservoirDecayFactor: options?.reservoirDecayFactor,
      minCompressionDepth: options?.minCompressionDepth,
      minCompressionToReboundRatio: options?.minCompressionToReboundRatio,
      maxCompressionToReboundRatio: options?.maxCompressionToReboundRatio,
      plotRuler: input.plotRuler !== undefined ? input.plotRuler : options?.plotRuler,
      plotRulerBand:
        input.plotRulerBand !== undefined ? input.plotRulerBand : options?.plotRulerBand,
      structureStrictness:
        input.structureStrictness !== undefined
          ? input.structureStrictness
          : options?.structureStrictness,
      freeformOverride:
        input.freeformOverride !== undefined ? input.freeformOverride : options?.freeformOverride,
      intentionalVarianceReason:
        input.intentionalVarianceReason !== undefined
          ? input.intentionalVarianceReason
          : options?.intentionalVarianceReason,
      consecutiveRiseThreshold: options?.consecutiveRiseThreshold,
      consecutiveFlatThreshold: options?.consecutiveFlatThreshold,
      maxConsecutiveSuppressionThreshold: options?.maxConsecutiveSuppressionThreshold,
    };
  const resolved = resolveEmotionVerifyThresholds(mergedTopologyOptions);
  const {
    consecutiveRiseThreshold,
    consecutiveFlatThreshold,
    maxConsecutiveSuppressionThreshold: maxSuppressionThreshold,
  } = resolved;

  const curve = input.emotionCurve;
  if (!curve || curve.points.length === 0) {
    const emptyResult: EmotionVerifyResult = {
      flags: [],
      characterArcs: [],
      readerTopology: {
        directions: [],
        maxConsecutiveRise: 0,
        maxConsecutiveFlat: 0,
        degraded: true,
        ...(resolved.strictnessExplicit
          ? { structureStrictness: resolved.structureStrictness }
          : {}),
        ...(resolved.freeformExempt ? { freeformOverrideApplied: true } : {}),
        ...(resolved.freeformExemptSource
          ? { freeformExemptSource: resolved.freeformExemptSource }
          : {}),
        ...(resolved.intentionalVarianceReason
          ? { intentionalVarianceReason: resolved.intentionalVarianceReason }
          : {}),
        ...(resolved.intentionalVarianceLabel
          ? { intentionalVarianceLabel: resolved.intentionalVarianceLabel }
          : {}),
        ...(resolved.appliedRatioBand ? { appliedRatioBand: resolved.appliedRatioBand } : {}),
      },
      adjustedSetpoints: [],
      degraded: true,
      degradationNote: 'emotion_curve 缺失或 points 为空',
      ...(resolved.strictnessExplicit ? { structureStrictness: resolved.structureStrictness } : {}),
      ...(resolved.freeformExempt ? { freeformOverrideApplied: true } : {}),
      ...(resolved.freeformExemptSource
        ? { freeformExemptSource: resolved.freeformExemptSource }
        : {}),
      ...(resolved.intentionalVarianceReason
        ? { intentionalVarianceReason: resolved.intentionalVarianceReason }
        : {}),
      ...(resolved.intentionalVarianceLabel
        ? { intentionalVarianceLabel: resolved.intentionalVarianceLabel }
        : {}),
      ...(resolved.appliedRatioBand ? { appliedRatioBand: resolved.appliedRatioBand } : {}),
    };
    return emptyResult;
  }

  // D-5.1-3 守门：refId dedupe（取最新 Director 意图，保场序稳定）。
  const dedupedPoints = dedupePointsByRefId(curve.points);
  const dedupedCurve: EmotionCurve = { ...curve, points: dedupedPoints };

  // 角色卡 → tau/setpoint 表（缺失角色用 defaultTau）。
  const cardMap = new Map<string, CharacterCardForEmotion>();
  for (const card of input.characterCards ?? []) cardMap.set(card.id, card);

  // ── 角色层 setpoint 衰减验证 ──
  const charSeries = buildCharacterVadSeriesFromCurve(dedupedCurve);
  const characterArcs: CharacterArcMetric[] = [];
  const setpointByChar = new Map<string, { setpoint: VadTriple; tau: number }>();
  for (const [characterId, series] of charSeries) {
    const card = cardMap.get(characterId);
    const { setpoint, tau } = computeSetpoint(card ?? { id: characterId }, defaultTau);
    setpointByChar.set(characterId, { setpoint, tau });
    characterArcs.push(verifyCharacterArc(series, setpoint, tau, characterId));
  }

  // ── 读者层 topology 节奏验证（Wave 8 P0-06 分段蓄水池 + V3 标尺区间 + 自由破格豁免）──
  const sceneVadSeries = buildSceneVadSeries(dedupedCurve);
  const readerTopology = verifyReaderTopology(sceneVadSeries, mergedTopologyOptions);

  // ── DTW 章级偏离指纹（辅，actual patches present 时）──
  let chapterDtwDistance: number | undefined;
  let dtwFlag = false;
  if (input.emotionalPatches && input.emotionalPatches.length > 0) {
    const actualSeries = buildCharacterVadSeriesFromPatches(input.emotionalPatches);
    if (actualSeries.size > 0 && charSeries.size > 0) {
      let sum = 0;
      let count = 0;
      for (const [characterId, target] of charSeries) {
        const actual = actualSeries.get(characterId);
        if (!actual || actual.length === 0) continue;
        sum += dtwDistance(target, actual);
        count++;
      }
      if (count > 0) {
        chapterDtwDistance = sum / count;
        dtwFlag = chapterDtwDistance > dtwThreshold;
      }
    }
  }

  // ── payoff 联动 setpoint 调整 ──
  const catharsisPoints = curve.catharsis_points ?? [];
  const payoffEvents = input.payoffEvents ?? [];
  const adjustedSetpoints: AdjustedSetpoint[] = [];
  for (const [characterId, { setpoint }] of setpointByChar) {
    adjustedSetpoints.push(adjustSetpoint(characterId, setpoint, payoffEvents, catharsisPoints));
  }

  // ── flags 聚合（双轴诊断 + 自由破格/文学模式静默抑制与透传留痕）──
  const flags: EmotionVerifyFlag[] = [];
  const suppressedFlags: EmotionVerifyFlag[] = [];
  const emitReaderFlag = (flag: EmotionVerifyFlag) => {
    if (resolved.freeformExempt) {
      if (!suppressedFlags.includes(flag)) suppressedFlags.push(flag);
    } else if (!flags.includes(flag)) {
      flags.push(flag);
    }
  };

  if (characterArcs.some((m) => m.plateauDetected)) flags.push('character_setpoint_violation');

  // CR-001 + Wave 7 M10 + Wave 8 V3: readerTopology.degraded 时抑制假告警；非降级时按双轴指标精准分发。
  if (!readerTopology.degraded) {
    const climaxRise = readerTopology.maxConsecutiveClimaxRise ?? readerTopology.maxConsecutiveRise;
    const dualFlat = readerTopology.maxConsecutiveDualFlat ?? readerTopology.maxConsecutiveFlat;
    const isClimaxFatigue = climaxRise >= consecutiveRiseThreshold;
    const isStagnationFlat = dualFlat >= consecutiveFlatThreshold;
    if (isClimaxFatigue || isStagnationFlat) {
      emitReaderFlag('reader_topology_violation');
    }
    if (isClimaxFatigue) {
      emitReaderFlag('consecutive_climax_fatigue');
    }
    if (isStagnationFlat) {
      emitReaderFlag('reader_stagnation_flat');
    }

    const rawUnearned =
      readerTopology.unearnedPayoffDetected ||
      Boolean(readerTopology.reboundEvents?.some((ev) => ev.band === 'under_compressed'));
    const rawUnderReleased =
      readerTopology.underReleasedPayoffDetected ||
      Boolean(
        readerTopology.reboundEvents?.some((ev) => ev.band === 'over_compressed_under_released'),
      );

    if (rawUnearned) {
      emitReaderFlag('unearned_payoff_shallow_dip');
    }
    if (rawUnderReleased) {
      emitReaderFlag('under_released_payoff');
    }
    if ((readerTopology.maxConsecutiveSuppression ?? 0) >= maxSuppressionThreshold) {
      emitReaderFlag('over_suppression_no_hope');
    }
  }

  // ── Wave 8 V3：写后防贤者时间 / 提前泄气核查（仅传入 desireRenewalContext 时执行）──
  let prematureDesireDeflation: PrematureDesireDeflationMetric | undefined;
  if (input.desireRenewalContext) {
    const ctx = input.desireRenewalContext;
    const fulfilledHighIds = Array.from(
      new Set(
        ctx.fulfilledHighImportancePromiseIds !== undefined
          ? ctx.fulfilledHighImportancePromiseIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : payoffEvents
              .map((ev, idx) =>
                ev.fulfilled &&
                typeof ev.importance === 'number' &&
                Number.isFinite(ev.importance) &&
                ev.importance >= HIGH_IMPORTANCE_PAYOFF_THRESHOLD
                  ? ev.promiseId && ev.promiseId.trim().length > 0
                    ? ev.promiseId.trim()
                    : `payoff#${idx + 1}`
                  : null,
              )
              .filter((id): id is string => id !== null),
      ),
    );
    if (fulfilledHighIds.length > 0) {
      const hasRenewal =
        Boolean(ctx.hasNextDesireSeed) ||
        Boolean(ctx.hasOpenContinuationLine) ||
        (typeof ctx.remainingOpenHighImportanceCount === 'number' &&
          ctx.remainingOpenHighImportanceCount > 0) ||
        (typeof ctx.newHighSuspenseAnchorCount === 'number' && ctx.newHighSuspenseAnchorCount > 0);
      if (!hasRenewal) {
        emitReaderFlag('premature_desire_deflation');
        prematureDesireDeflation = {
          triggered: !resolved.freeformExempt,
          ...(resolved.freeformExempt ? { suppressedByFreeform: true } : {}),
          fulfilledHighImportanceIds: fulfilledHighIds,
          reason: resolved.freeformExempt
            ? `高权重期待（${fulfilledHighIds.join('、')}）兑现后无新续命锚，但已按「${resolved.intentionalVarianceLabel}」静默豁免`
            : `高权重期待（${fulfilledHighIds.join('、')}）兑现后既无 next_desire_seed，也无跨单元 open 持续/延时线或新悬念锚（防贤者时间）`,
        };
      } else {
        prematureDesireDeflation = {
          triggered: false,
          fulfilledHighImportanceIds: fulfilledHighIds,
          reason: '高权重期待兑现时已具备续命种子、未闭合持续/延时线或新悬念锚承接',
        };
      }
    }
  }

  if (dtwFlag) flags.push('dtw_distance_high');

  // 降级标注：VAD 全缺（角色/读者都 degraded）/ patches 缺（DTW 跳过，非降级仅无辅指纹）。
  const allCharDegraded = characterArcs.length === 0 || characterArcs.every((m) => m.degraded);
  // CR-004: OR 逻辑——任一层降级则整体 degraded=true（消费者检查 degraded 知「部分不可信」+ note 说明哪层）。
  const degraded = allCharDegraded || readerTopology.degraded;
  const degradationNotes: string[] = [];
  if (characterArcs.length === 0)
    degradationNotes.push('无 per-character VAD（emotion_curve 无 characters[].vad）');
  else if (allCharDegraded)
    degradationNotes.push('所有角色 VAD 缺失（仅 topology 方向可用或全缺）');
  if (readerTopology.degraded) degradationNotes.push('部分 sceneVad 缺失（topology 退 flat）');

  const result: EmotionVerifyResult = {
    flags,
    characterArcs,
    readerTopology,
    adjustedSetpoints,
    degraded,
  };
  if (chapterDtwDistance !== undefined) result.chapterDtwDistance = chapterDtwDistance;
  if (degradationNotes.length > 0) result.degradationNote = degradationNotes.join('；');
  if (resolved.strictnessExplicit) result.structureStrictness = resolved.structureStrictness;
  if (resolved.freeformExempt) result.freeformOverrideApplied = true;
  if (resolved.freeformExemptSource) result.freeformExemptSource = resolved.freeformExemptSource;
  if (resolved.intentionalVarianceReason)
    result.intentionalVarianceReason = resolved.intentionalVarianceReason;
  if (resolved.intentionalVarianceLabel)
    result.intentionalVarianceLabel = resolved.intentionalVarianceLabel;
  if (suppressedFlags.length > 0) result.suppressedFlags = suppressedFlags;
  if (resolved.appliedRatioBand) result.appliedRatioBand = resolved.appliedRatioBand;
  if (prematureDesireDeflation) result.prematureDesireDeflation = prematureDesireDeflation;
  return result;
}
