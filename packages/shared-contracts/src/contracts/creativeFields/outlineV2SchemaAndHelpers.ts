import { z } from 'zod';
import { isPlainRecord } from '../../utils/pureHelpers';
import {
  boxScriptBudgetSchema,
  creativePhilosophyArchetypeSchema,
  dramaticBudgetSchema,
} from '../screenwritingBlueprint';
import {
  mapChangePrecursorsSchema,
  phaseSpatialAnchorSchema,
  spatialTransitionSchema,
  storyUnitAntiBlockLockSchema,
  storyUnitAntiDeflationRenewalSchema,
  storyUnitFunctionalCastMemberSchema,
  storyUnitSixStepsSchema,
  storyUnitSpatialTrajectorySchema,
  type StoryUnitSixSteps,
} from './creativeBriefAndWorld';

export const storyUnitSchema = z.object({
  id: z.string().min(1),
  phase_ref: z.string().min(1).optional(),
  title: z.string().min(1),
  estimated_episodes: z.number().int().positive().optional(),
  plot_mode: z.string().optional(),
  line_role: z.string().optional(),
  six_steps: storyUnitSixStepsSchema.nullish(),
  functional_cast: z.array(storyUnitFunctionalCastMemberSchema).optional(),
  // 中观单元因果供能边、防卡文因果锁、防贤者时间续命钩与自由破格豁免（100% additive optional）
  supplies_prerequisite_for: z.array(z.string().min(1)).optional(),
  anti_block_lock: storyUnitAntiBlockLockSchema.optional(),
  anti_deflation_renewal: storyUnitAntiDeflationRenewalSchema.optional(),
  // 中观单元空间路线轨迹与远地前提线挂载（100% additive optional）
  spatial_trajectory: storyUnitSpatialTrajectorySchema.optional(),
  // L3 盒剧本戏剧预算（100% additive optional）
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
  // 换图战力上限、换图三前兆、工具势力、副业调剂与自由破格豁免（100% additive optional）
  map_power_ceiling: z.string().optional(),
  map_change_precursors: mapChangePrecursorsSchema.optional(),
  tool_faction_refs: z.array(z.string().min(1)).optional(),
  side_profession_relief: z.string().optional(),
  // 分卷空间主锚与结构化换图三前兆（100% additive optional）
  spatial_anchor: phaseSpatialAnchorSchema.optional(),
  // L3 盒剧本戏剧预算（100% additive optional）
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

// ── Outline V2 总大纲 & 首尾四格镜像对照（）──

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
  // 顶层可选小故事单元列表（兼容单卷/骨架模式下未拆多分卷时直接挂载中观故事单元）。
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
 * 高潮四重爽点结算卡（）：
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
  // 集纲→中观小故事单元锚、单元四相位（起/承/转/合）与四因冲突链。
  unit_ref: z.string().min(1).optional(),
  unit_phase: episodeUnitPhaseSchema.optional(),
  conflict_chain: episodeConflictChainSchema.nullish(),
  // 集纲→期待锚引用列表（optional，保持默认缺省形状 100% 向后兼容）。
  expectation_anchor_refs: z.array(z.string()).optional(),
  // 高潮反推筹码与四重结算卡（精选 1–2 项）、卖点节拍标志与自由破格豁免（100% additive optional）。
  climax_stakes_card: episodeClimaxStakesCardSchema.optional(),
  selling_point_beat: z.boolean().optional(),
  // 集级空间转场模式与自由破格豁免（100% additive optional）。
  spatialTransition: spatialTransitionSchema.optional(),
  // L3 集级戏剧预算、局部创作观透镜与显式场次引用（100% additive optional）。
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

// ── StoryUnit & Episode 单元坐标单源归一化（，100% 向后兼容）──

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
 * 归一化小故事单元六步微弧（单源只读兼容函数，）。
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
 * 单源汇总大纲中的全部中观小故事单元（）。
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
  // 历史规则注入误写别名映射（）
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
