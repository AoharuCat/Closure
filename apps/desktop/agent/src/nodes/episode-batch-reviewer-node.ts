import { randomUUID } from 'node:crypto';
import {
  EPISODE_BATCH_DIMENSION_LABELS_ZH,
  EPISODE_BATCH_REVIEW_DIMENSIONS,
  collectAllStoryUnits,
  collectAntiDeflationCandidates,
  collectAntiFormulaicMonotonyCandidates,
  collectSellingPointStarvationCandidate,
  episodeBatchDimensionStatusSchema,
  episodeBatchFindingSeveritySchema,
  episodeBatchReviewDimensionSchema,
  episodeBatchReviewReportSchema,
  episodeBatchVerdictSchema,
  formatNarrativeEnumGuide,
  normalizeUnitPhase,
  parseEpisodeBatchReviewReport,
  resolveEffectiveVolumeTitleRule,
  resolveEpisodeUnitRef,
  resolveGenrePlotRulerPreset,
  summarizeEpisodeBatchBadges,
  type AntiDeflationCandidate,
  type AntiFormulaicMonotonyCandidate,
  type AssetCard,
  type BoxScriptBudget,
  type ChapterTitlePolicy,
  type CreativePhilosophy,
  type EndingAnchor,
  type EpisodeBatchDimensionStatus,
  type EpisodeBatchFindingSeverity,
  type EpisodeBatchRangePreset,
  type EpisodeBatchReviewDimension,
  type EpisodeBatchReviewFinding,
  type EpisodeBatchReviewReport,
  type EpisodeBatchSuggestedPatch,
  type EpisodeBatchVerdict,
  type EpisodeOutline,
  type OpeningAnchor,
  type OpeningMode,
  type OutlineStoryUnitContainer,
  type PlotRulerProfile,
  type PromiseRegistry,
  type ResolvedVolumeChapterTitleRule,
  type ReusableAgentNodeContract,
  type SceneGraph,
  type SellingPointStarvationCandidate,
  type StructureStrictness,
  type WorldGuardrails,
} from '@closure/shared-contracts';
import { resolveOpeningGenreCrisisBranch } from '../context/preWriteCraftInjection';
import { evaluateOutlineMapTransitionGates } from '../tool/outline-quality-gates';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import type { LlmNodeDeps } from './llm-node';
import { extractJson } from './extract-json';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { logger } from '../logger';
import type { GenerationDelta } from '../provider/ipc-provider';
import type { SessionMessage } from '../types';

// ── 连排细纲动笔前单轮批量体检节点（Step 2 六维 + Step 3 五项防写崩联合诊断）──
//
// 核心契约保证（Slice S2-P3 / ADR-3）：
// 1. 单次调用上限：每次体检严格只发起 1 次 LLM `generate` 调用（`singlePassGuaranteed: true`，
//    绝不循环重试烧 Token，更不逐章串行审阅）；
// 2. 11 维全覆盖：单轮同时覆盖常规六维（节奏爽点、跨章因果与首尾四格锚、伏笔挖填、战力铁律与封禁期、
//    章末钩子多样性、本卷标题尺规预检）与防写崩五项（防死局机械降神、配角反转三条件、马甲防硬掉泄密、
//    换地图不断层、防强行闭嘴误会与人设 OOC）；
// 3. 局部无损补丁：所有修改建议收敛为按 `episodeId` 定向字段级 `suggestedPatches`，严禁推平整卷；
// 4. 零说教与特殊张力玩法零误拦：对纯 R18、SM、D/s、训诫调教、禁忌背德等设定保持纯结构与自洽性视角。

export const EPISODE_BATCH_REVIEW_KEY = 'episode_batch_review';
export const EPISODE_BATCH_REVIEW_INPUT_KEY = 'episode_batch_review_input';
export const EPISODE_BATCH_REVIEW_ROLE = 'episode-batch-reviewer-agent';

export const EPISODE_BATCH_REVIEWER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'episode-batch-reviewer-node',
  displayName: 'Episode Batch Reviewer Node',
  inputSchemaName: 'episodeBatchReviewRequestSchema',
  outputSchemaName: 'episodeBatchReviewReportSchema',
  requiredArtifactKeys: ['episode_outlines'],
  producedArtifactKeys: [EPISODE_BATCH_REVIEW_KEY],
  sideEffects: ['call_model'],
};

export interface OutlinePhaseSnapshot {
  id: string;
  title: string;
  goal?: string;
  antagonist?: string;
  climax?: string;
  hook?: string;
  estimated_chapters?: number;
  plot_mode?: string;
  story_units?: readonly Record<string, unknown>[];
  map_power_ceiling?: string;
  map_location_refs?: readonly string[];
  map_transition_trigger?: string;
  spatial_anchor?: Record<string, unknown>;
  map_change_precursors?: {
    next_map_hint?: string;
    current_map_exhausted?: string;
    protagonist_ready?: string;
  };
  boxScriptBudget?: BoxScriptBudget | null;
  tool_faction_refs?: readonly string[];
  side_profession_relief?: string;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
}

export interface CreativeBriefReviewSnapshot {
  genre?: string;
  genre_tags?: readonly string[];
  core_selling_point?: string;
  reader_desire_substitute?: string;
  primary_plot_modes?: readonly string[];
  selling_point_keywords?: readonly string[];
  structure_strictness?: StructureStrictness;
  plot_ruler_profile?: PlotRulerProfile | null;
  creative_philosophy?: CreativePhilosophy | null;
  target_word_count?: number;
}

export interface OutlineOverviewSnapshot {
  story_type?: string;
  main_goal?: string;
  central_conflict?: string;
  ending_direction?: string;
  opening_anchor?: OpeningAnchor | null;
  ending_anchor?: EndingAnchor | null;
  phases?: readonly OutlinePhaseSnapshot[];
  story_units?: readonly Record<string, unknown>[];
  constraints?: readonly string[];
}

export interface HookLandingPrecheckHint {
  code: 'Hook.unlanded';
  kind: 'missing_hook' | 'dangling_prior_hook';
  episodeId: string;
  sourceHookEpisodeId?: string;
  finding: EpisodeBatchReviewFinding;
}

export interface HookLandingPrecheckContext {
  hints: HookLandingPrecheckHint[];
}

export type PlotStructureV3PrecheckKind =
  | 'unit_beat_proportion'
  | 'anti_formulaic_monotony'
  | 'anti_block_lock_gap'
  | 'climax_settlement_overpacked'
  | 'post_climax_renewal_gap'
  | 'selling_point_starvation'
  | 'opening_dual_mode_pacing'
  | 'map_transition_capacity'
  | 'map_transition_causal_bridge'
  | 'cast_capacity_overflow';

export interface PlotStructureV3PrecheckHint {
  code: PlotStructureV3PrecheckKind;
  episodeId: string;
  unitId?: string;
  finding: EpisodeBatchReviewFinding;
}

export interface UnitBeatSummary {
  unitId: string;
  title: string;
  episodeIds: string[];
  counts: { setup: number; escalate: number; climax: number; harvest: number; untagged: number };
  freeformExempt: boolean;
  intentionalVarianceReason?: string;
  antiBlockLock?: {
    conflict_category?: string;
    obstacle_category?: string;
    solution_source?: string;
    solution_asset_refs?: readonly string[];
    sixStepObstacle?: string;
    sixStepSolution?: string;
    closed: boolean;
  };
  antiDeflationRenewal?: {
    continuous_line_ref?: string;
    next_desire_seed?: string;
    renewal_type?: string;
  };
}

export interface PlotStructureV3PrecheckContext {
  structureStrictness: StructureStrictness;
  plotRuler?: PlotRulerProfile;
  unitSummaries: UnitBeatSummary[];
  monotonyCandidates: AntiFormulaicMonotonyCandidate[];
  antiDeflationCandidates: AntiDeflationCandidate[];
  sellingPointStarvation: SellingPointStarvationCandidate | null;
  hints: PlotStructureV3PrecheckHint[];
}

export interface WorldSettingSnapshot {
  premise?: string;
  era?: string;
  world_constitution?: readonly string[];
  world_guardrails?: WorldGuardrails | null;
}

export interface EpisodeBatchReviewInput {
  episodes: readonly EpisodeOutline[];
  rangePreset?: EpisodeBatchRangePreset;
  phaseId?: string;
  episodeIds?: readonly string[];
  triggerSource?: 'workbench_auto' | 'outline_panel_manual' | 'agent_tool';
  outline?: OutlineOverviewSnapshot | null;
  creativeBrief?: CreativeBriefReviewSnapshot | null;
  sceneGraph?: SceneGraph | null;
  worldSetting?: WorldSettingSnapshot | null;
  assetCards?: readonly AssetCard[] | readonly Record<string, unknown>[];
  promiseRegistry?: unknown;
  growthCurve?: unknown;
  chapterTitlePolicy?: Partial<ChapterTitlePolicy> | null;
  worldStateSnapshot?: unknown;
  atlasOverview?: unknown;
  pacingCurve?: unknown;
  emotionCurve?: unknown;
}

export interface SelectEpisodesForBatchReviewOptions {
  episodes: readonly EpisodeOutline[];
  rangePreset?: EpisodeBatchRangePreset;
  phaseId?: string;
  episodeIds?: readonly string[];
}

export interface TitlePrecheckHint {
  episodeId: string;
  index: number;
  title: string;
  charLength: number;
  issues: string[];
}

export interface TitlePolicyPrecheckContext {
  enabled: boolean;
  resolvedRule: ResolvedVolumeChapterTitleRule;
  hints: TitlePrecheckHint[];
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/**
 * 按预设档位（`first_5` / `first_10` / `first_15` / `current_phase_all` / `custom_range`）
 * 或显式 `episodeIds` 选取待体检的连续集纲切片（按 `index` 升序稳定排序）。
 */
export function selectEpisodesForBatchReview(
  options: SelectEpisodesForBatchReviewOptions,
): EpisodeOutline[] {
  const sorted = [...options.episodes].sort((a, b) => a.index - b.index);
  if (sorted.length === 0) return [];

  const explicitIds = (options.episodeIds ?? []).map((id) => id.trim()).filter(Boolean);
  if (explicitIds.length > 0) {
    const idSet = new Set(explicitIds);
    return sorted.filter((ep) => idSet.has(ep.id));
  }

  const trimmedPhaseId = options.phaseId?.trim();
  let pool = sorted;
  if (trimmedPhaseId) {
    const phaseMatched = sorted.filter((ep) => ep.phase_ref === trimmedPhaseId);
    if (phaseMatched.length === 0) {
      return [];
    }
    pool = phaseMatched;
  } else if (options.rangePreset === 'current_phase_all') {
    const firstPhaseRef = sorted.find((ep) => Boolean(ep.phase_ref))?.phase_ref;
    if (firstPhaseRef) {
      pool = sorted.filter((ep) => ep.phase_ref === firstPhaseRef);
    }
  }

  const preset = options.rangePreset ?? 'first_10';
  switch (preset) {
    case 'first_5':
      return pool.slice(0, 5);
    case 'first_10':
      return pool.slice(0, 10);
    case 'first_15':
      return pool.slice(0, 15);
    case 'current_phase_all':
    case 'custom_range':
    default:
      return pool;
  }
}

/**
 * 纯代码确定性预扫本批集纲标题的字数、标点与禁用套话（严格服从 `resolveEffectiveVolumeTitleRule`
 * 的分卷覆盖与示范样题自动豁免，如 `沉沦——The Revolution` 自动豁免破折号/外文锚点禁令）。
 */
export function buildTitlePolicyPrecheckContext(
  episodes: readonly EpisodeOutline[],
  chapterTitlePolicy?: Partial<ChapterTitlePolicy> | null,
  phaseId?: string,
): TitlePolicyPrecheckContext {
  const effectivePhaseId =
    phaseId?.trim() || episodes.find((ep) => Boolean(ep.phase_ref))?.phase_ref;
  const resolvedRule = resolveEffectiveVolumeTitleRule(
    chapterTitlePolicy ?? undefined,
    effectivePhaseId,
  );

  if (!resolvedRule.enabled) {
    return {
      enabled: false,
      resolvedRule,
      hints: [],
    };
  }

  const hints: TitlePrecheckHint[] = [];
  for (const ep of episodes) {
    const rawTitle = (ep.title ?? '').trim();
    const charLength = codePointLength(rawTitle);
    const issues: string[] = [];

    if (resolvedRule.enforceLengthRange) {
      if (charLength < resolvedRule.minChars || charLength > resolvedRule.maxChars) {
        issues.push(
          `字数为 ${charLength} 字，超出本卷设定区间 [${resolvedRule.minChars}, ${resolvedRule.maxChars}]`,
        );
      }
    }

    if (resolvedRule.banEmDash && /——|--|—/.test(rawTitle)) {
      issues.push('含破折号副标题（本卷规则启用了破折号禁令）');
    }

    if (resolvedRule.banColon && /[：:]/.test(rawTitle)) {
      issues.push('含冒号副标题（本卷规则启用了冒号禁令）');
    }

    if (resolvedRule.useBannedTitlePatterns && resolvedRule.bannedTitlePatterns.length > 0) {
      const hitPattern = resolvedRule.bannedTitlePatterns.find((pattern) =>
        rawTitle.includes(pattern),
      );
      if (hitPattern) {
        issues.push(`命中空泛套话词「${hitPattern}」`);
      }
    }

    if (issues.length > 0) {
      hints.push({
        episodeId: ep.id,
        index: ep.index,
        title: rawTitle,
        charLength,
        issues,
      });
    }
  }

  return {
    enabled: true,
    resolvedRule,
    hints,
  };
}

const EMPTY_HOOK_PLACEHOLDER_RE = /^(无|暂无|待补|待定|none|null|-+)$/i;
const IMMEDIATE_CLIFFHANGER_RE =
  /生死|绝境|暗杀|破门|刀锋|咽喉|引爆|倒计时|暴露|掉马|围剿|毒发|重伤|截杀|现身|枪口|剑尖|悬崖|追杀/;
const ROUTINE_SKIP_UNLANDED_RE = /闲逛|日常闲聊|清晨集市|数月后|三年后|风平浪静|毫无波澜|悠闲度日/;

function extractAnchorTokens(text: string): string[] {
  const tokens = new Set<string>();
  const matches = text.match(/[\u4e00-\u9fff]{2,6}|[A-Za-z0-9_]{3,}/g) ?? [];
  const stopWords = new Set([
    '主角',
    '悬念钩子',
    '背后',
    '传出',
    '发现',
    '突然',
    '此刻',
    '随后',
    '章节',
  ]);
  for (const m of matches) {
    if (!stopWords.has(m)) tokens.add(m);
  }
  return [...tokens];
}

/**
 * Wave 7 M10：纯代码确定性扫描连排集纲的章末钩子断档与跨章悬念未落地（`Hook.unlanded`）：
 * 1. `missing_hook`：非本批末章却缺失章末钩子（空串或无/待定占位），导致跨章追读牵引断裂；
 * 2. `dangling_prior_hook`：前章抛出即时生死/掉马/破门类强悬念钩子，但紧邻下一章既未声明 `dependsOn` 承接，
 *    又完全缺失实质事件或直接跳入无关日常/大跨度时间跳跃，导致钩子悬空未落地。
 */
export function buildHookLandingPrecheckContext(
  episodes: readonly EpisodeOutline[],
): HookLandingPrecheckContext {
  const hints: HookLandingPrecheckHint[] = [];
  if (episodes.length <= 1) {
    return { hints };
  }

  for (let i = 0; i < episodes.length - 1; i += 1) {
    const cur = episodes[i]!;
    const next = episodes[i + 1]!;
    const rawHook = (cur.hook ?? '').trim();

    if (!rawHook || EMPTY_HOOK_PLACEHOLDER_RE.test(rawHook)) {
      hints.push({
        code: 'Hook.unlanded',
        kind: 'missing_hook',
        episodeId: cur.id,
        finding: {
          findingId: `Hook.unlanded-${cur.id}`,
          dimension: 'cliffhanger_hook_diversity',
          severity: 'warn',
          episodeIds: [cur.id],
          title: `[Hook.unlanded] 集纲 ${cur.id} 缺少章末追读钩子`,
          detail: `集纲「${cur.title}」（${cur.id}）并非本批收官章，但 hook 为空或占位词，读者读完本章缺乏翻开下一章（${next.id}）的紧迫悬念。`,
          suggestedPatches: [
            {
              episodeId: cur.id,
              field: 'hook',
              rationale: '补入章末未决危机、异常线索或认知反转定格钩子，衔接下一章开场',
            },
          ],
        },
      });
      continue;
    }

    const nextDepends = Array.isArray(next.dependsOn) ? next.dependsOn : [];
    const explicitlyLinked = nextDepends.includes(cur.id);
    if (explicitlyLinked) continue;

    const nextSummary = (next.summary ?? '').trim();
    const nextCore = (next.core_event ?? '').trim();
    const nextPurpose = (next.purpose ?? '').trim();
    const nextCombined = `${next.title ?? ''} ${nextSummary} ${nextCore} ${nextPurpose}`;

    const nextCompletelyHollow = !nextSummary && !nextCore && !nextPurpose;
    const isImmediateCliffhanger = IMMEDIATE_CLIFFHANGER_RE.test(rawHook);
    const anchorTokens = extractAnchorTokens(rawHook);
    const hasSharedToken = anchorTokens.some((tok) => nextCombined.includes(tok));
    const jumpsToUnrelatedRoutine =
      isImmediateCliffhanger && !hasSharedToken && ROUTINE_SKIP_UNLANDED_RE.test(nextCombined);

    if (nextCompletelyHollow || jumpsToUnrelatedRoutine) {
      hints.push({
        code: 'Hook.unlanded',
        kind: 'dangling_prior_hook',
        episodeId: next.id,
        sourceHookEpisodeId: cur.id,
        finding: {
          findingId: `Hook.unlanded-${cur.id}-to-${next.id}`,
          dimension: 'causal_hook_continuity',
          severity: 'warn',
          episodeIds: [cur.id, next.id],
          title: `[Hook.unlanded] 前章钩子在 ${next.id} 悬空未承接`,
          detail: `前章 ${cur.id} 章末抛出钩子「${rawHook}」，但紧邻的 ${next.id} 未建立因果承接（dependsOn 未挂接且梗概脱离前章危机），易造成跨章断档跳戏。`,
          groundingQuote: rawHook,
          suggestedPatches: [
            {
              episodeId: next.id,
              field: 'summary',
              rationale: `在 ${next.id} 开场正面承接或化解 ${cur.id} 章末钩子「${rawHook}」，再转入后续推进`,
            },
          ],
        },
      });
    }
  }

  return { hints };
}

function readTrimmedStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Wave 8 V3：纯代码确定性四大审纲维预检（ADR-3 严守：仅图结构/计数/滑窗数学，零伪信心关键词门禁；
 * 全量复用 `@closure/shared-contracts` 单源函数，并保持 11 维 Zod 报告契约 100% 兼容）：
 * ① `setup / escalate / climax / harvest` 单元节拍比例（尊重错落变奏与 `freeform_override`，叠加反套路同质化提示）；
 * ② `anti_block_lock` 阻碍↔解法合理闭环；
 * ③ 高潮章精选 1–2 维结算与预埋新期望（防贤者时间，`literary_freeform` / `freeform_override` 豁免）；
 * ④ 连续多章核心卖点断粮提示（`literary_freeform` / `freeform_override` / 未配卖点时豁免）。
 */
export function buildPlotStructureV3PrecheckContext(
  input: Pick<
    EpisodeBatchReviewInput,
    'outline' | 'creativeBrief' | 'sceneGraph' | 'promiseRegistry'
  >,
  selectedEpisodes: readonly EpisodeOutline[],
): PlotStructureV3PrecheckContext {
  const cb = input.creativeBrief ?? undefined;
  const rawStrictness = cb?.structure_strictness;
  const structureStrictness: StructureStrictness =
    rawStrictness === 'commercial_tight' ||
    rawStrictness === 'balanced_organic' ||
    rawStrictness === 'literary_freeform'
      ? rawStrictness
      : 'balanced_organic';

  let plotRuler: PlotRulerProfile | undefined = cb?.plot_ruler_profile ?? undefined;
  if (!plotRuler && cb) {
    const lookupKeys = [
      ...(Array.isArray(cb.genre_tags) ? cb.genre_tags : []),
      ...(readTrimmedStr(cb.genre) ? [cb.genre!.trim()] : []),
    ];
    if (lookupKeys.length > 0) {
      plotRuler = resolveGenrePlotRulerPreset(lookupKeys);
    }
  }

  const storyUnits = input.outline
    ? collectAllStoryUnits(input.outline as OutlineStoryUnitContainer)
    : [];
  const unitById = new Map(storyUnits.map((u) => [u.id, u]));
  const phaseById = new Map((input.outline?.phases ?? []).map((p) => [p.id, p]));

  const isEpisodeExempt = (ep: EpisodeOutline): boolean => {
    if (ep.freeform_override === true || readTrimmedStr(ep.intentional_variance_reason)) {
      return true;
    }
    const unitId = resolveEpisodeUnitRef(ep);
    const unit = unitId ? unitById.get(unitId) : undefined;
    if (
      unit &&
      (unit.freeform_override === true || readTrimmedStr(unit.intentional_variance_reason))
    ) {
      return true;
    }
    const phase = ep.phase_ref ? phaseById.get(ep.phase_ref) : undefined;
    if (
      phase &&
      (phase.freeform_override === true || readTrimmedStr(phase.intentional_variance_reason))
    ) {
      return true;
    }
    return false;
  };

  const hints: PlotStructureV3PrecheckHint[] = [];
  const advisorySeverity: EpisodeBatchFindingSeverity =
    structureStrictness === 'commercial_tight' ? 'warn' : 'info';

  // ── 维 ① & ②：按 StoryUnit 聚合节拍比例与防卡文锁闭环 ──
  const episodesByUnit = new Map<string, EpisodeOutline[]>();
  for (const ep of selectedEpisodes) {
    const unitId = resolveEpisodeUnitRef(ep);
    if (!unitId) continue;
    const list = episodesByUnit.get(unitId);
    if (list) list.push(ep);
    else episodesByUnit.set(unitId, [ep]);
  }

  const unitSummaries: UnitBeatSummary[] = [];
  for (const [unitId, unitEps] of episodesByUnit.entries()) {
    const unit = unitById.get(unitId);
    const firstPhase = unitEps[0]?.phase_ref ? phaseById.get(unitEps[0].phase_ref) : undefined;
    const counts = { setup: 0, escalate: 0, climax: 0, harvest: 0, untagged: 0 };
    for (const ep of unitEps) {
      const normalizedPhase = normalizeUnitPhase(ep.unit_phase);
      if (normalizedPhase) counts[normalizedPhase] += 1;
      else counts.untagged += 1;
    }

    const freeformExempt = Boolean(
      unit?.freeform_override === true ||
        readTrimmedStr(unit?.intentional_variance_reason) ||
        firstPhase?.freeform_override === true ||
        readTrimmedStr(firstPhase?.intentional_variance_reason) ||
        unitEps.every((ep) => isEpisodeExempt(ep)),
    );
    const intentionalVarianceReason =
      readTrimmedStr(unit?.intentional_variance_reason) ??
      readTrimmedStr(firstPhase?.intentional_variance_reason);

    const lock = unit?.anti_block_lock;
    const sixObstacle = readTrimmedStr(unit?.six_steps?.obstacle);
    const sixSolution = readTrimmedStr(unit?.six_steps?.solution);
    const hasObstacleDeclared = Boolean(readTrimmedStr(lock?.obstacle_category) || sixObstacle);
    const hasSolutionDeclared = Boolean(
      readTrimmedStr(lock?.solution_source) ||
        (Array.isArray(lock?.solution_asset_refs) && lock.solution_asset_refs.length > 0) ||
        sixSolution,
    );
    const antiBlockClosed = !hasObstacleDeclared || hasSolutionDeclared;

    unitSummaries.push({
      unitId,
      title: unit?.title ?? unitId,
      episodeIds: unitEps.map((e) => e.id),
      counts,
      freeformExempt,
      ...(intentionalVarianceReason ? { intentionalVarianceReason } : {}),
      ...(lock || sixObstacle || sixSolution
        ? {
            antiBlockLock: {
              ...(readTrimmedStr(lock?.conflict_category)
                ? { conflict_category: lock!.conflict_category }
                : {}),
              ...(readTrimmedStr(lock?.obstacle_category)
                ? { obstacle_category: lock!.obstacle_category }
                : {}),
              ...(readTrimmedStr(lock?.solution_source)
                ? { solution_source: lock!.solution_source }
                : {}),
              ...(Array.isArray(lock?.solution_asset_refs) && lock.solution_asset_refs.length > 0
                ? { solution_asset_refs: lock.solution_asset_refs }
                : {}),
              ...(sixObstacle ? { sixStepObstacle: sixObstacle } : {}),
              ...(sixSolution ? { sixStepSolution: sixSolution } : {}),
              closed: antiBlockClosed,
            },
          }
        : {}),
      ...(unit?.anti_deflation_renewal
        ? { antiDeflationRenewal: unit.anti_deflation_renewal }
        : {}),
    });

    // ① 单元节拍比例检查（尊重错落变奏与 freeform_override，literary_freeform 豁免）
    const taggedCount = counts.setup + counts.escalate + counts.climax + counts.harvest;
    if (!freeformExempt && structureStrictness !== 'literary_freeform' && taggedCount >= 4) {
      const setupRatio = counts.setup / taggedCount;
      const climaxRatio = counts.climax / taggedCount;
      if (setupRatio >= 0.75 && counts.climax === 0) {
        const anchorEp = unitEps[unitEps.length - 1]!;
        hints.push({
          code: 'unit_beat_proportion',
          episodeId: anchorEp.id,
          unitId,
          finding: {
            findingId: `V3.unit-beat-setup-heavy-${unitId}`,
            dimension: 'pacing_and_payoff_cadence',
            severity: advisorySeverity,
            episodeIds: unitEps.map((e) => e.id),
            title: `单元「${unit?.title ?? unitId}」起手铺垫占比偏高（${counts.setup}/${taggedCount} 章为 setup）`,
            detail: `单元「${unit?.title ?? unitId}」在本批已标拍的 ${taggedCount} 章中有 ${counts.setup} 章停留在 setup 铺垫且尚未进入高潮转折，建议确认是否需要提前切入 escalate 升级或 climax 释放（若属刻意慢炖留白，标记 freeform_override 即可豁免）。`,
            suggestedPatches: [
              {
                episodeId: anchorEp.id,
                field: 'unit_phase',
                rationale:
                  '将中后段章节切入 escalate 或 climax 以拉起单元推进张力，或标为 freeform_override 保留慢炖留白',
              },
            ],
          },
        });
      } else if (climaxRatio >= 0.6 && counts.setup === 0 && counts.harvest === 0) {
        const anchorEp = unitEps[unitEps.length - 1]!;
        hints.push({
          code: 'unit_beat_proportion',
          episodeId: anchorEp.id,
          unitId,
          finding: {
            findingId: `V3.unit-beat-climax-dense-${unitId}`,
            dimension: 'pacing_and_payoff_cadence',
            severity: advisorySeverity,
            episodeIds: unitEps.map((e) => e.id),
            title: `单元「${unit?.title ?? unitId}」连续高潮过密（${counts.climax}/${taggedCount} 章为 climax）`,
            detail: `单元「${unit?.title ?? unitId}」连续多章堆叠 climax 且缺乏 setup/harvest 蓄压与呼吸留白，易造成审美疲劳，建议穿插蓄势或收获过渡拍。`,
            suggestedPatches: [
              {
                episodeId: anchorEp.id,
                field: 'unit_phase',
                rationale: '补充 harvest 收束或短喘息节拍，让高潮张弛有度',
              },
            ],
          },
        });
      }
    }

    // ② anti_block_lock 阻碍↔解法合理闭环检查（免只设绝境不留破局凭依）
    const unitHasClimaxInBatch = unitEps.some(
      (ep) => normalizeUnitPhase(ep.unit_phase) === 'climax',
    );
    const explicitLockIncomplete = Boolean(
      readTrimmedStr(lock?.obstacle_category) && !hasSolutionDeclared,
    );
    if (!freeformExempt && !antiBlockClosed && (explicitLockIncomplete || unitHasClimaxInBatch)) {
      const climaxEp =
        unitEps.find((ep) => normalizeUnitPhase(ep.unit_phase) === 'climax') ??
        unitEps[unitEps.length - 1]!;
      hints.push({
        code: 'anti_block_lock_gap',
        episodeId: climaxEp.id,
        unitId,
        finding: {
          findingId: `V3.anti-block-lock-${unitId}`,
          dimension: 'anti_deus_ex_machina',
          severity: 'warn',
          episodeIds: [climaxEp.id],
          title: `单元「${unit?.title ?? unitId}」已设困境阻碍，但防卡文锁缺少破局解法/凭依`,
          detail: `该单元已声明阻碍（${readTrimmedStr(lock?.obstacle_category) ?? sixObstacle}），但 anti_block_lock.solution_source、solution_asset_refs 与 six_steps.solution 均未填写；动笔到高潮时极易卡文或被迫机械降神，建议先补明能力/信息解法与对应底牌凭依。`,
          groundingQuote: readTrimmedStr(lock?.obstacle_category) ?? sixObstacle,
          suggestedPatches: [
            {
              episodeId: climaxEp.id,
              field: 'core_event',
              rationale: '在单元防卡文锁或高潮章核心事件中明确破局所依凭的前置能力、道具或信息差',
            },
          ],
        },
      });
    }
  }

  // 反套路同质化温和提示（复用 @closure/shared-contracts 单源）
  const monotonyCandidates = collectAntiFormulaicMonotonyCandidates({
    storyUnits,
    episodes: selectedEpisodes,
  });
  for (const cand of monotonyCandidates) {
    const matchedEps = selectedEpisodes.filter((ep) => {
      const uId = resolveEpisodeUnitRef(ep);
      return uId !== undefined && cand.unitIds.includes(uId);
    });
    const anchorEp =
      matchedEps[matchedEps.length - 1] ?? selectedEpisodes[selectedEpisodes.length - 1];
    if (!anchorEp) continue;
    hints.push({
      code: 'anti_formulaic_monotony',
      episodeId: anchorEp.id,
      unitId: cand.unitIds[cand.unitIds.length - 1],
      finding: {
        findingId: `V3.monotony-${cand.pattern}-${cand.unitIds.join('-')}`,
        dimension: 'pacing_and_payoff_cadence',
        severity: 'info',
        episodeIds: matchedEps.length > 0 ? matchedEps.map((e) => e.id) : [anchorEp.id],
        title: cand.label,
        detail: `${cand.message}。${cand.suggestion}`,
        suggestedPatches: [
          {
            episodeId: anchorEp.id,
            field: 'pacing_beats',
            rationale: cand.suggestion,
          },
        ],
      },
    });
  }

  // ── 维 ③：高潮章精选 1–2 维结算与预埋新期望（防贤者时间，literary_freeform / freeform_override 豁免）──
  const promiseRegistryTyped =
    input.promiseRegistry && typeof input.promiseRegistry === 'object'
      ? (input.promiseRegistry as PromiseRegistry)
      : undefined;

  if (structureStrictness !== 'literary_freeform') {
    for (const ep of selectedEpisodes) {
      if (isEpisodeExempt(ep)) continue;
      const settlement = ep.climax_stakes_card?.payoff_settlement;
      if (!settlement) continue;
      const filledKeys = (
        ['direct_gain', 'psychological_release', 'layered_reactions', 'next_hook'] as const
      ).filter((k) => Boolean(readTrimmedStr(settlement[k])));
      if (filledKeys.length >= 4) {
        hints.push({
          code: 'climax_settlement_overpacked',
          episodeId: ep.id,
          unitId: resolveEpisodeUnitRef(ep),
          finding: {
            findingId: `V3.climax-settlement-overpacked-${ep.id}`,
            dimension: 'pacing_and_payoff_cadence',
            severity: 'info',
            episodeIds: [ep.id],
            title: `高潮章 ${ep.id} 四重结算满格堆叠，建议精选 1–2 维写透并留白`,
            detail: `集纲「${ep.title}」在 climax_stakes_card.payoff_settlement 中同时填满 4 项结算；为防套路化打卡（尤其是反复写路人围观震惊），建议只保留最贴合本场味型的 1–2 项重点写透，其余刻意留白。`,
            suggestedPatches: [
              {
                episodeId: ep.id,
                field: 'climax_stakes_card',
                rationale: '按本场风格精选 1–2 项核心结算写透，其余留空制造呼吸反差',
              },
            ],
          },
        });
      }
    }
  }

  const hasClimaxOrHarvestPhase = selectedEpisodes.some((ep) => {
    const ph = normalizeUnitPhase(ep.unit_phase);
    return ph === 'climax' || ph === 'harvest';
  });
  const antiDeflationCandidates =
    structureStrictness !== 'literary_freeform' && (hasClimaxOrHarvestPhase || promiseRegistryTyped)
      ? collectAntiDeflationCandidates({
          structureStrictness,
          episodes: selectedEpisodes,
          storyUnits,
          sceneGraph: input.sceneGraph ?? undefined,
          promiseRegistry: promiseRegistryTyped,
        })
      : [];

  for (const cand of antiDeflationCandidates) {
    const matchedEp =
      selectedEpisodes.find((ep) => ep.id === cand.targetId) ??
      selectedEpisodes.filter((ep) => resolveEpisodeUnitRef(ep) === cand.targetId).slice(-1)[0];
    if (!matchedEp || isEpisodeExempt(matchedEp)) continue;
    hints.push({
      code: 'post_climax_renewal_gap',
      episodeId: matchedEp.id,
      unitId: resolveEpisodeUnitRef(matchedEp),
      finding: {
        findingId: `V3.${cand.code}-${cand.targetId}`,
        dimension: 'cliffhanger_hook_diversity',
        severity: advisorySeverity,
        episodeIds: [matchedEp.id],
        title: `高潮/收官节点「${cand.targetLabel ?? matchedEp.title}」缺少续命新期望（防贤者时间）`,
        detail: `${cand.summary}。建议在同章预埋新欲望种子（anti_deflation_renewal.next_desire_seed / payoff_settlement.next_hook）或衔接跨单元持续线；若属刻意留白收束，标记 freeform_override 即可豁免。`,
        suggestedPatches: [
          {
            episodeId: matchedEp.id,
            field: 'hook',
            rationale: '高潮结算同章挂起新危机、悬念锚或下阶段欲望目标，避免兑现后阅读动力断崖',
          },
        ],
      },
    });
  }

  // ── 维 ④：连续多章核心卖点断粮提示（缺商业定盘或 literary_freeform 时自动跳过不误报）──
  const hasCommercialSignalConfig = Boolean(
    readTrimmedStr(cb?.core_selling_point) ||
      (Array.isArray(cb?.primary_plot_modes) && cb.primary_plot_modes.length > 0) ||
      typeof plotRuler?.sellingPointMaxStarvationChapters === 'number' ||
      selectedEpisodes.some((ep) => ep.selling_point_beat !== undefined),
  );

  const latestSelectedEp = selectedEpisodes[selectedEpisodes.length - 1];
  const latestExempt = latestSelectedEp ? isEpisodeExempt(latestSelectedEp) : false;

  const sellingPointStarvation =
    structureStrictness !== 'literary_freeform' && hasCommercialSignalConfig && !latestExempt
      ? collectSellingPointStarvationCandidate({
          structureStrictness,
          episodes: selectedEpisodes,
          storyUnits,
          sceneGraph: input.sceneGraph ?? undefined,
          promiseRegistry: promiseRegistryTyped,
          plotRuler,
          coreSellingPoint: cb?.core_selling_point,
          readerDesireSubstitute: cb?.reader_desire_substitute,
          primaryPlotModes: cb?.primary_plot_modes,
          sellingPointKeywords: cb?.selling_point_keywords,
        })
      : null;

  if (sellingPointStarvation && sellingPointStarvation.starvedEpisodeIds.length > 0) {
    const tailEpId =
      sellingPointStarvation.starvedEpisodeIds[
        sellingPointStarvation.starvedEpisodeIds.length - 1
      ]!;
    hints.push({
      code: 'selling_point_starvation',
      episodeId: tailEpId,
      unitId: resolveEpisodeUnitRef(selectedEpisodes.find((e) => e.id === tailEpId)),
      finding: {
        findingId: `V3.selling-point-starvation-${tailEpId}`,
        dimension: 'pacing_and_payoff_cadence',
        severity: advisorySeverity,
        episodeIds: sellingPointStarvation.starvedEpisodeIds,
        title: `连续 ${sellingPointStarvation.consecutiveStarvationChapters} 章未见核心卖点兑现节拍（疑似卖点断粮）`,
        detail: `${sellingPointStarvation.summary}（若此段为刻意慢炖留白或人物沉淀，给对应章节标 freeform_override 即可静音本提示）。`,
        ...(sellingPointStarvation.coreSellingPoint
          ? { groundingQuote: `核心卖点：${sellingPointStarvation.coreSellingPoint}` }
          : {}),
        suggestedPatches: [
          {
            episodeId: tailEpId,
            field: 'core_event',
            rationale:
              '穿插一次贴合本书核心卖点的推进/兑现节拍，或显式标记 freeform_override 保留留白过渡',
          },
        ],
      },
    });
  }

  const openingMode: OpeningMode = cb?.creative_philosophy?.openingMode ?? 'commercial_general';
  const openingExempt =
    structureStrictness === 'literary_freeform' || openingMode === 'literary_freeform';
  const openingEps = selectedEpisodes.filter(
    (ep) => ep.index >= 0 && ep.index <= 2 && !isEpisodeExempt(ep),
  );
  if (!openingExempt && openingEps.length > 0) {
    const genreBranch = resolveOpeningGenreCrisisBranch(cb?.genre_tags, cb?.genre);
    const ch1 = openingEps.find((ep) => ep.index === 0);
    const ch2 = openingEps.find((ep) => ep.index === 1);
    const ch1Missing = !readTrimmedStr(ch1?.hook) || !readTrimmedStr(ch1?.core_event);
    if (openingMode === 'newbie_contract' && ch1 && ch1Missing) {
      hints.push({
        code: 'opening_dual_mode_pacing',
        episodeId: ch1.id,
        finding: {
          findingId: `W19B.opening-newbie-ch1-${ch1.id}`,
          dimension: 'pacing_and_payoff_cadence',
          severity: 'warn',
          episodeIds: [ch1.id],
          title: `新人签约模式首章 ${ch1.id} 缺少即时抓手或章末钩子`,
          detail:
            genreBranch === 'daily_character_hook'
              ? '都市/日常/言情免硬塞外部生死危机，但首章仍须立住鲜明人设反差或关系/行业抓手与章末钩子。'
              : genreBranch === 'composite_dual_beat'
                ? '复合题材采用双拍结构：首章表层以生活烟火与核心关系磁极立活人感，暗线轻触世界异常/大局前兆并留自然钩子，严禁硬塞生死打脸压扁情感主轴。'
                : '玄幻/历史/科幻等危机驱动题材在新人签约模式下，第1章须抛紧迫即时小危机并留强钩子。',
          suggestedPatches: [
            {
              episodeId: ch1.id,
              field: 'core_event',
              rationale: '补明首章即时抓手/核心冲突与章末钩子',
            },
          ],
        },
      });
    }
    if (
      genreBranch === 'urgent_small_crisis' &&
      ch1 &&
      ch2 &&
      (!Array.isArray(ch2.payoffs) || ch2.payoffs.length === 0) &&
      !readTrimmedStr(ch2.core_event)
    ) {
      hints.push({
        code: 'opening_dual_mode_pacing',
        episodeId: ch2.id,
        finding: {
          findingId: `W19B.opening-crisis-payoff-${ch2.id}`,
          dimension: 'pacing_and_payoff_cadence',
          severity: advisorySeverity,
          episodeIds: [ch1.id, ch2.id],
          title: `开篇第2章 ${ch2.id} 缺少第1章小危机的化解/小回报承接`,
          detail:
            '危机驱动类开篇宜走「Ch1小危机切入 → Ch2化解并兑首回报 → Ch3随动作带出世界观与主线」，避免连续铺垫失重。',
          suggestedPatches: [
            {
              episodeId: ch2.id,
              field: 'payoffs',
              rationale: '补明第2章对第1章即时危机的化解结果或首批小回报',
            },
          ],
        },
      });
    }
  }

  if (
    input.outline &&
    Array.isArray(input.outline.phases) &&
    input.outline.phases.length > 0 &&
    selectedEpisodes.length > 0
  ) {
    const anchorEp = selectedEpisodes[selectedEpisodes.length - 1]!;
    const mapGateIssues = evaluateOutlineMapTransitionGates(
      input.outline as unknown as Record<string, unknown>,
      {
        targetWordCount: cb?.target_word_count,
        structureStrictness,
      },
    );
    for (const issue of mapGateIssues) {
      const isBridge = issue.code === 'map_transition_missing_causal_bridge';
      hints.push({
        code: isBridge ? 'map_transition_causal_bridge' : 'map_transition_capacity',
        episodeId: anchorEp.id,
        finding: {
          findingId: `W19B.${issue.code}-${issue.targets[0]?.id ?? anchorEp.id}`,
          dimension: isBridge ? 'map_transition_continuity' : 'pacing_and_payoff_cadence',
          severity: 'warn',
          episodeIds: [anchorEp.id],
          title: issue.message,
          detail: `${issue.message}。${issue.suggestion}`,
          suggestedPatches: [
            { episodeId: anchorEp.id, field: 'summary', rationale: issue.suggestion },
          ],
        },
      });
    }
    for (const phase of input.outline.phases) {
      const maxCast = phase.boxScriptBudget?.castCapacityMax;
      if (typeof maxCast !== 'number' || maxCast <= 0 || phase.freeform_override === true) continue;
      const phaseEps = selectedEpisodes.filter((ep) => ep.phase_ref === phase.id);
      if (phaseEps.length === 0) continue;
      const distinctChars = new Set<string>();
      for (const ep of phaseEps) {
        for (const prog of ep.character_progressions ?? [])
          if (readTrimmedStr(prog.characterId)) distinctChars.add(prog.characterId.trim());
      }
      if (distinctChars.size > maxCast) {
        const targetEp = phaseEps[phaseEps.length - 1]!;
        hints.push({
          code: 'cast_capacity_overflow',
          episodeId: targetEp.id,
          finding: {
            findingId: `W19B.cast-capacity-${phase.id}`,
            dimension: 'map_transition_continuity',
            severity: 'warn',
            episodeIds: phaseEps.map((e) => e.id),
            title: `分卷「${phase.title}」活跃角色数（${distinctChars.size}）超出人物容量上限（castCapacityMax=${maxCast}）`,
            detail: `当前本批集纲在「${phase.title}」中调度了 ${distinctChars.size} 名有成长进展的角色，超出 boxScriptBudget.castCapacityMax=${maxCast}，易分散焦点。`,
            suggestedPatches: [
              {
                episodeId: targetEp.id,
                field: 'character_progressions',
                rationale: `合并功能重叠配角，将本卷核心活跃人物控在 ≤${maxCast} 人内`,
              },
            ],
          },
        });
      }
    }
  }

  return {
    structureStrictness,
    ...(plotRuler ? { plotRuler } : {}),
    unitSummaries,
    monotonyCandidates,
    antiDeflationCandidates,
    sellingPointStarvation,
    hints,
  };
}

// ── LLM 输出容错归一（中文标签/连字符别名/集号索引映射）──

const DIMENSION_ALIAS_MAP: Readonly<Record<string, EpisodeBatchReviewDimension>> = (() => {
  const map: Record<string, EpisodeBatchReviewDimension> = {};
  for (const dim of EPISODE_BATCH_REVIEW_DIMENSIONS) {
    map[dim] = dim;
    map[dim.toLowerCase()] = dim;
    map[dim.replace(/_/g, '-')] = dim;
    const labelZh = EPISODE_BATCH_DIMENSION_LABELS_ZH[dim];
    if (labelZh) {
      map[labelZh] = dim;
    }
  }
  map['节奏'] =
    map['爽点节奏'] =
    map['单元节拍'] =
    map['单元节拍比例'] =
    map['unit_beat_proportion'] =
    map['卖点断粮'] =
    map['核心卖点断粮'] =
    map['selling_point_starvation'] =
    map['反套路同质化'] =
    map['anti_formulaic_monotony'] =
      'pacing_and_payoff_cadence';
  map['跨章因果'] = map['动机承接'] = map['首尾四格'] = 'causal_hook_continuity';
  map['伏笔'] = map['伏笔平衡'] = 'foreshadow_plant_payoff_balance';
  map['战力'] = map['世界铁律'] = 'power_and_world_law_consistency';
  map['钩子'] =
    map['章末钩子'] =
    map['防贤者时间'] =
    map['高潮结算'] =
    map['anti_deflation_renewal'] =
    map['post_climax_void_risk'] =
      'cliffhanger_hook_diversity';
  map['标题'] = map['章节标题'] = 'chapter_title_policy_precheck';
  map['机械降神'] =
    map['防机械降神'] =
    map['防卡文锁'] =
    map['阻碍解法闭环'] =
    map['anti_block_lock'] =
      'anti_deus_ex_machina';
  map['配角反转'] = map['背叛洗白'] = 'reversal_three_conditions';
  map['马甲'] = map['掉马'] = 'masquerade_premature_unmask';
  map['换地图'] = map['地图断层'] = 'map_transition_continuity';
  map['强行误会'] = map['长嘴不解释'] = 'artificial_misunderstanding_guard';
  return map;
})();

function normalizeDimension(raw: unknown): EpisodeBatchReviewDimension | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const direct = episodeBatchReviewDimensionSchema.safeParse(trimmed);
  if (direct.success) return direct.data;
  return DIMENSION_ALIAS_MAP[trimmed] ?? DIMENSION_ALIAS_MAP[trimmed.toLowerCase()];
}

function normalizeSeverity(raw: unknown): EpisodeBatchFindingSeverity {
  if (typeof raw !== 'string') return 'warn';
  const key = raw.trim().toLowerCase();
  const direct = episodeBatchFindingSeveritySchema.safeParse(key);
  if (direct.success) return direct.data;
  if (
    key === 'hard' ||
    key === 'error' ||
    key === 'critical' ||
    key === 'high' ||
    key === '严重' ||
    key === '阻断'
  ) {
    return 'block';
  }
  if (key === 'low' || key === 'hint' || key === 'note' || key === '提示' || key === '建议') {
    return 'info';
  }
  return 'warn';
}

function normalizeDimensionStatus(raw: unknown): 'pass' | 'warn' | 'block' {
  if (typeof raw !== 'string') return 'pass';
  const key = raw.trim().toLowerCase();
  if (
    key === 'block' ||
    key === 'hard' ||
    key === 'error' ||
    key === 'high_risk' ||
    key === '阻断'
  ) {
    return 'block';
  }
  if (
    key === 'warn' ||
    key === 'warning' ||
    key === 'needs_attention' ||
    key === 'soft' ||
    key === '注意'
  ) {
    return 'warn';
  }
  return 'pass';
}

function normalizeVerdict(
  raw: unknown,
  findings: readonly EpisodeBatchReviewFinding[],
): EpisodeBatchVerdict {
  const hasBlock = findings.some((f) => f.severity === 'block');
  const hasWarn = findings.some((f) => f.severity === 'warn');

  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    const direct = episodeBatchVerdictSchema.safeParse(key);
    if (direct.success) {
      if (hasBlock && direct.data === 'pass') return 'high_risk';
      if (hasWarn && direct.data === 'pass') return 'needs_attention';
      return direct.data;
    }
    if (key === 'block' || key === 'critical' || key === 'fail' || key === '高风险') {
      return 'high_risk';
    }
    if (key === 'warn' || key === 'revise' || key === 'attention' || key === '需关注') {
      return hasBlock ? 'high_risk' : 'needs_attention';
    }
    if (key === 'ok' || key === 'clean' || key === '通过') {
      if (hasBlock) return 'high_risk';
      if (hasWarn) return 'needs_attention';
      return 'pass';
    }
  }

  if (hasBlock) return 'high_risk';
  if (hasWarn) return 'needs_attention';
  return 'pass';
}

function resolveEpisodeIdAlias(
  rawId: unknown,
  reviewedEpisodes: readonly EpisodeOutline[],
): string | undefined {
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return undefined;
  const token = String(rawId).trim();
  if (!token) return undefined;

  const exact = reviewedEpisodes.find((ep) => ep.id === token);
  if (exact) return exact.id;

  const lower = token.toLowerCase();
  const caseInsensitive = reviewedEpisodes.find((ep) => ep.id.toLowerCase() === lower);
  if (caseInsensitive) return caseInsensitive.id;

  const numMatch = token.match(/(\d+)/);
  if (numMatch) {
    const num = Number(numMatch[1]);
    const byIndex = reviewedEpisodes.find((ep) => ep.index === num);
    if (byIndex) return byIndex.id;
    // 1-based 位置回退（当集纲 index 为 0-based 时兼容“第1章”）
    if (num >= 1 && num <= reviewedEpisodes.length) {
      const zeroBased = reviewedEpisodes.find((ep) => ep.index === num - 1);
      if (zeroBased) return zeroBased.id;
    }
  }

  return undefined;
}

function ensureCompleteDimensionStatuses(
  explicitStatuses: readonly EpisodeBatchDimensionStatus[],
  findings: readonly EpisodeBatchReviewFinding[],
): EpisodeBatchDimensionStatus[] {
  const byDim = new Map<EpisodeBatchReviewDimension, EpisodeBatchDimensionStatus>();
  for (const item of explicitStatuses) {
    byDim.set(item.dimension, item);
  }

  return EPISODE_BATCH_REVIEW_DIMENSIONS.map((dimension) => {
    const related = findings.filter((f) => f.dimension === dimension);
    const derivedFromFindings: 'pass' | 'warn' | 'block' = related.some(
      (f) => f.severity === 'block',
    )
      ? 'block'
      : related.some((f) => f.severity === 'warn')
        ? 'warn'
        : 'pass';

    const existing = byDim.get(dimension);
    if (existing) {
      const mergedStatus =
        derivedFromFindings === 'block' || existing.status === 'block'
          ? 'block'
          : derivedFromFindings === 'warn' || existing.status === 'warn'
            ? 'warn'
            : 'pass';
      return episodeBatchDimensionStatusSchema.parse({
        dimension,
        status: mergedStatus,
        ...(existing.note ? { note: existing.note } : {}),
      });
    }

    return episodeBatchDimensionStatusSchema.parse({
      dimension,
      status: derivedFromFindings,
      note: related.length > 0 ? related[0].title : '未发现明显结构异常',
    });
  });
}

/**
 * 将单次 LLM 返回文本容错归一为严格通过 `episodeBatchReviewReportSchema` 的报告对象；
 * 无法解析出合法结构时返回 `null`（交由上层构造单轮降级回执，不触发二次 LLM 重试）。
 */
export function normalizeEpisodeBatchReviewOutput(
  rawContent: string,
  reviewedEpisodes: readonly EpisodeOutline[],
  phaseId?: string,
): EpisodeBatchReviewReport | null {
  const reviewedIds = reviewedEpisodes.map((ep) => ep.id);
  if (reviewedIds.length === 0) return null;

  // 快速通道：若已严格满足 shared-contracts schema，仅对齐 reviewedEpisodeIds 与全量 11 维状态表
  const directReport = parseEpisodeBatchReviewReport(rawContent);
  if (directReport) {
    const validIdSet = new Set(reviewedIds);
    const normalizedFindings: EpisodeBatchReviewFinding[] = directReport.findings.flatMap(
      (f, idx) => {
        const resolvedEpIds = f.episodeIds
          .map((id) => (validIdSet.has(id) ? id : resolveEpisodeIdAlias(id, reviewedEpisodes)))
          .filter((id): id is string => Boolean(id));
        if (resolvedEpIds.length === 0) return [];
        const safeEpisodeIds = Array.from(new Set(resolvedEpIds));
        const safePatches: EpisodeBatchSuggestedPatch[] = f.suggestedPatches.flatMap((p) => {
          const epId = validIdSet.has(p.episodeId)
            ? p.episodeId
            : resolveEpisodeIdAlias(p.episodeId, reviewedEpisodes);
          if (!epId) return [];
          const rationale = p.rationale.trim();
          if (!rationale) return [];
          return [
            {
              episodeId: epId,
              field: p.field.trim() || 'summary',
              rationale,
              ...(p.suggestedValue !== undefined ? { suggestedValue: p.suggestedValue } : {}),
            },
          ];
        });

        return [
          {
            ...f,
            findingId: f.findingId.trim() || `finding-${idx + 1}`,
            episodeIds: safeEpisodeIds,
            suggestedPatches: safePatches,
          },
        ];
      },
    );

    const completeStatuses = ensureCompleteDimensionStatuses(
      directReport.dimensionStatuses,
      normalizedFindings,
    );
    const verdict = normalizeVerdict(directReport.verdict, normalizedFindings);

    return episodeBatchReviewReportSchema.parse({
      verdict,
      ...((phaseId ?? directReport.phaseId) ? { phaseId: phaseId ?? directReport.phaseId } : {}),
      reviewedEpisodeIds: reviewedIds,
      summary: directReport.summary,
      dimensionStatuses: completeStatuses,
      findings: normalizedFindings,
      singlePassGuaranteed: true,
      reviewedAt: directReport.reviewedAt ?? new Date().toISOString(),
    });
  }

  // 容错通道：处理中文别名、缺省 reviewedEpisodeIds 或部分畸形字段
  let rawObj: Record<string, unknown>;
  try {
    const extracted = extractJson(rawContent);
    const parsed = JSON.parse(extracted);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    rawObj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawFindings = Array.isArray(rawObj.findings) ? rawObj.findings : [];
  const findings: EpisodeBatchReviewFinding[] = [];

  for (let i = 0; i < rawFindings.length; i += 1) {
    const item = rawFindings[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const dimension = normalizeDimension(rec.dimension);
    if (!dimension) continue;

    const severity = normalizeSeverity(rec.severity);
    const title =
      typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : `${EPISODE_BATCH_DIMENSION_LABELS_ZH[dimension]}需留意`;
    const detail =
      typeof rec.detail === 'string' && rec.detail.trim()
        ? rec.detail.trim()
        : typeof rec.note === 'string' && rec.note.trim()
          ? rec.note.trim()
          : title;

    const rawEpList = Array.isArray(rec.episodeIds)
      ? rec.episodeIds
      : rec.episodeId !== undefined
        ? [rec.episodeId]
        : [];
    const resolvedEpIds = rawEpList
      .map((id) => resolveEpisodeIdAlias(id, reviewedEpisodes))
      .filter((id): id is string => Boolean(id));
    if (resolvedEpIds.length === 0) continue;
    const episodeIds = Array.from(new Set(resolvedEpIds));

    const rawPatches = Array.isArray(rec.suggestedPatches) ? rec.suggestedPatches : [];
    const suggestedPatches: EpisodeBatchSuggestedPatch[] = [];
    for (const rawPatch of rawPatches) {
      if (!rawPatch || typeof rawPatch !== 'object') continue;
      const p = rawPatch as Record<string, unknown>;
      const targetEpId = resolveEpisodeIdAlias(p.episodeId, reviewedEpisodes);
      if (!targetEpId) continue;
      const field = typeof p.field === 'string' && p.field.trim() ? p.field.trim() : 'summary';
      const rationale =
        typeof p.rationale === 'string' && p.rationale.trim() ? p.rationale.trim() : detail;
      const suggestedValue =
        typeof p.suggestedValue === 'string' && p.suggestedValue.trim()
          ? p.suggestedValue
          : undefined;
      suggestedPatches.push({
        episodeId: targetEpId,
        field,
        rationale,
        ...(suggestedValue !== undefined ? { suggestedValue } : {}),
      });
    }

    findings.push({
      findingId:
        typeof rec.findingId === 'string' && rec.findingId.trim()
          ? rec.findingId.trim()
          : `finding-${findings.length + 1}`,
      dimension,
      severity,
      episodeIds,
      title,
      detail,
      ...(typeof rec.groundingQuote === 'string' && rec.groundingQuote.trim()
        ? { groundingQuote: rec.groundingQuote.trim() }
        : typeof rec.grounding === 'string' && rec.grounding.trim()
          ? { groundingQuote: rec.grounding.trim() }
          : {}),
      suggestedPatches,
    });
  }

  const rawStatuses = Array.isArray(rawObj.dimensionStatuses) ? rawObj.dimensionStatuses : [];
  const parsedStatuses: EpisodeBatchDimensionStatus[] = [];
  for (const item of rawStatuses) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const dimension = normalizeDimension(rec.dimension);
    if (!dimension) continue;
    parsedStatuses.push({
      dimension,
      status: normalizeDimensionStatus(rec.status),
      ...(typeof rec.note === 'string' && rec.note.trim() ? { note: rec.note.trim() } : {}),
    });
  }

  const dimensionStatuses = ensureCompleteDimensionStatuses(parsedStatuses, findings);
  const verdict = normalizeVerdict(rawObj.verdict, findings);
  const summary =
    typeof rawObj.summary === 'string' && rawObj.summary.trim()
      ? rawObj.summary.trim()
      : findings.length === 0
        ? `已完成本批 ${reviewedIds.length} 章集纲联合体检，节奏推进与设定衔接整体稳健，可放心动笔。`
        : `已完成本批 ${reviewedIds.length} 章集纲联合体检，发现 ${findings.length} 处建议动笔前顺手微调的结构提示。`;

  const validated = episodeBatchReviewReportSchema.safeParse({
    verdict,
    ...(phaseId ? { phaseId } : {}),
    reviewedEpisodeIds: reviewedIds,
    summary,
    dimensionStatuses,
    findings,
    singlePassGuaranteed: true,
    reviewedAt: new Date().toISOString(),
  });

  return validated.success ? validated.data : null;
}

// ── 提示词上下文裁剪组装（精简聚焦 11 维所需证据，避免无关字段撑大上下文）──

function extractRelevantCardContext(
  assetCards: readonly AssetCard[] | readonly Record<string, unknown>[] | undefined,
): {
  characters: Array<Record<string, unknown>>;
  suppressionRules: Array<Record<string, unknown>>;
} {
  const characters: Array<Record<string, unknown>> = [];
  const suppressionRules: Array<Record<string, unknown>> = [];

  if (!Array.isArray(assetCards)) {
    return { characters, suppressionRules };
  }

  for (const rawCard of assetCards) {
    if (!rawCard || typeof rawCard !== 'object') continue;
    const card = rawCard as Record<string, unknown>;
    const cardType = card.type;

    if (cardType === 'character') {
      const masquerades = Array.isArray(card.masqueradeIdentities) ? card.masqueradeIdentities : [];
      const desire = card.desireAndBottomline;
      const personality = card.personality;
      const npcAutonomy = card.npcAutonomy;
      characters.push({
        id: card.id,
        name: card.name,
        tier: card.tier,
        ...(typeof card.summary === 'string' && card.summary ? { summary: card.summary } : {}),
        ...(desire ? { desireAndBottomline: desire } : {}),
        ...(personality ? { personality } : {}),
        ...(npcAutonomy ? { npcAutonomy } : {}),
        ...(masquerades.length > 0 ? { masqueradeIdentities: masquerades } : {}),
      });
    } else if (cardType === 'rule' || cardType === 'prop' || cardType === 'golden_finger') {
      const suppressionArcs = Array.isArray(card.suppressionArcs) ? card.suppressionArcs : [];
      const balance = card.balance;
      const mechanics = card.mechanics;
      if (suppressionArcs.length > 0 || balance || mechanics) {
        suppressionRules.push({
          id: card.id,
          type: cardType,
          name: card.name,
          ...(typeof card.summary === 'string' && card.summary ? { summary: card.summary } : {}),
          ...(balance ? { balance } : {}),
          ...(mechanics ? { mechanics } : {}),
          ...(suppressionArcs.length > 0 ? { suppressionArcs } : {}),
        });
      }
    }
  }

  return { characters, suppressionRules };
}

export function buildEpisodeBatchReviewPromptVars(
  input: EpisodeBatchReviewInput,
  selectedEpisodes: readonly EpisodeOutline[],
): {
  vars: Record<string, string>;
  titleContext: TitlePolicyPrecheckContext;
  plotStructureV3Context: PlotStructureV3PrecheckContext;
  effectivePhaseId?: string;
} {
  const effectivePhaseId =
    input.phaseId?.trim() || selectedEpisodes.find((ep) => Boolean(ep.phase_ref))?.phase_ref;
  const preset = input.rangePreset ?? 'first_10';
  const trigger = input.triggerSource ?? 'agent_tool';

  const titleContext = buildTitlePolicyPrecheckContext(
    selectedEpisodes,
    input.chapterTitlePolicy,
    effectivePhaseId,
  );
  const { characters, suppressionRules } = extractRelevantCardContext(input.assetCards);
  const hookLandingPrecheck = buildHookLandingPrecheckContext(selectedEpisodes);
  const plotStructureV3Context = buildPlotStructureV3PrecheckContext(input, selectedEpisodes);

  const rangeSummary = formatCompactPromptKv({
    rangePreset: preset,
    triggerSource: trigger,
    phaseId: effectivePhaseId ?? null,
    episodeCount: selectedEpisodes.length,
    episodeIds: selectedEpisodes.map((ep) => ep.id),
    structureStrictness: plotStructureV3Context.structureStrictness,
  });
  const reviewedEpisodes = formatCompactPromptKv(selectedEpisodes);
  const hookHintsCompact = hookLandingPrecheck.hints.map((h) => ({
    code: h.code,
    kind: h.kind,
    episodeId: h.episodeId,
    sourceHookEpisodeId: h.sourceHookEpisodeId ?? null,
    title: h.finding.title,
  }));
  const outlineAnchors = input.outline
    ? formatCompactPromptKv({
        story_type: input.outline.story_type ?? null,
        main_goal: input.outline.main_goal ?? null,
        central_conflict: input.outline.central_conflict ?? null,
        ending_direction: input.outline.ending_direction ?? null,
        opening_anchor: input.outline.opening_anchor ?? null,
        ending_anchor: input.outline.ending_anchor ?? null,
        phases: input.outline.phases ?? [],
        story_units: input.outline.story_units ?? [],
        constraints: input.outline.constraints ?? [],
        ...(hookHintsCompact.length > 0 ? { hookLandingPrecheck: hookHintsCompact } : {}),
      })
    : hookHintsCompact.length > 0
      ? formatCompactPromptKv({ outline: null, hookLandingPrecheck: hookHintsCompact })
      : 'null（当前项目尚未填写总大纲或首尾四格锚点）';

  const worldGuardrailsAndRules = formatCompactPromptKv({
    world_constitution: input.worldSetting?.world_constitution ?? [],
    world_guardrails: input.worldSetting?.world_guardrails ?? null,
    suppressionRulesAndMechanics: suppressionRules,
  });
  const characterMasqueradeAndArcs = formatCompactPromptKv({
    characters,
    growth_curve: input.growthCurve ?? null,
  });
  const promiseLedgerSnapshot =
    input.promiseRegistry !== undefined && input.promiseRegistry !== null
      ? formatCompactPromptKv(input.promiseRegistry)
      : '[]（当前无登记伏笔台账，仅按各集自身 foreshadowing/payoffs 核对）';
  const worldStateAndAtlasContext = formatCompactPromptKv({
    world_state_snapshot: input.worldStateSnapshot ?? null,
    atlas: input.atlasOverview ?? null,
  });
  const pacingAndEmotionCurves = formatCompactPromptKv({
    pacing_curve: input.pacingCurve ?? null,
    emotion_curve: input.emotionCurve ?? null,
  });
  const titlePolicySnapshot = formatCompactPromptKv({
    enabled: titleContext.enabled,
    source: titleContext.resolvedRule.source,
    matchedPhaseId: titleContext.resolvedRule.matchedPhaseId ?? null,
    antiCloneMode: titleContext.resolvedRule.antiCloneMode,
    enforceLengthRange: titleContext.resolvedRule.enforceLengthRange,
    minChars: titleContext.resolvedRule.minChars,
    maxChars: titleContext.resolvedRule.maxChars,
    banEmDash: titleContext.resolvedRule.banEmDash,
    banColon: titleContext.resolvedRule.banColon,
    requireConcreteAnchor: titleContext.resolvedRule.requireConcreteAnchor,
    antiSpoilerLock: titleContext.resolvedRule.antiSpoilerLock,
    customRulePrompt: titleContext.resolvedRule.customRulePrompt ?? null,
    exampleTitles: titleContext.resolvedRule.exampleTitles,
    autoExemptions: titleContext.resolvedRule.autoExemptions,
    precheckHints: titleContext.hints,
  });

  const plotStructureV3Snapshot = formatCompactPromptKv({
    structureStrictness: plotStructureV3Context.structureStrictness,
    creativePhilosophy: input.creativeBrief?.creative_philosophy ?? null,
    phaseBoxScriptBudgets: (input.outline?.phases ?? [])
      .filter((p) => Boolean(p.boxScriptBudget))
      .map((p) => ({ phaseId: p.id, title: p.title, boxScriptBudget: p.boxScriptBudget })),
    creativeBriefCommercial: input.creativeBrief
      ? {
          core_selling_point: input.creativeBrief.core_selling_point ?? null,
          reader_desire_substitute: input.creativeBrief.reader_desire_substitute ?? null,
          primary_plot_modes: input.creativeBrief.primary_plot_modes ?? [],
          selling_point_keywords: input.creativeBrief.selling_point_keywords ?? [],
        }
      : null,
    plotRuler: plotStructureV3Context.plotRuler ?? null,
    unitSummaries: plotStructureV3Context.unitSummaries,
    monotonyCandidates: plotStructureV3Context.monotonyCandidates,
    antiDeflationCandidates: plotStructureV3Context.antiDeflationCandidates,
    sellingPointStarvation: plotStructureV3Context.sellingPointStarvation,
    precheckHints: plotStructureV3Context.hints.map((h) => ({
      code: h.code,
      episodeId: h.episodeId,
      unitId: h.unitId ?? null,
      dimension: h.finding.dimension,
      severity: h.finding.severity,
      title: h.finding.title,
    })),
  });

  const vars = {
    rangeSummary,
    reviewedEpisodes,
    outlineAnchors,
    worldGuardrailsAndRules,
    characterMasqueradeAndArcs,
    promiseLedgerSnapshot,
    worldStateAndAtlasContext,
    pacingAndEmotionCurves,
    titlePolicySnapshot,
    plotStructureV3Context: plotStructureV3Snapshot,
    narrativeEnumGuide: formatNarrativeEnumGuide(),
  };
  return { vars, titleContext, plotStructureV3Context, effectivePhaseId };
}

function buildFallbackReport(
  selectedEpisodes: readonly EpisodeOutline[],
  phaseId: string | undefined,
  reason: string,
): EpisodeBatchReviewReport {
  const reviewedEpisodeIds = selectedEpisodes.map((ep) => ep.id);
  return episodeBatchReviewReportSchema.parse({
    verdict: 'needs_attention',
    ...(phaseId ? { phaseId } : {}),
    reviewedEpisodeIds,
    summary: `本轮连排细纲批量体检未解析到完整模型报告（原因：${reason}）。已严格保持单次调用不自动重跑烧额度，请稍后手动重试。`,
    dimensionStatuses: EPISODE_BATCH_REVIEW_DIMENSIONS.map((dimension) => ({
      dimension,
      status: 'warn' as const,
      note: '本次模型回执异常，暂未完成该维判定',
    })),
    findings: [
      {
        findingId: 'episode-batch-review-failed',
        dimension: EPISODE_BATCH_REVIEW_DIMENSIONS[0],
        severity: 'warn',
        episodeIds: [reviewedEpisodeIds[0]!],
        title: '连排细纲批量体检模型调用或解析失败',
        detail: `本次模型回执异常（原因：${reason}），各维判定未通过核实，请手动重试体检。`,
        suggestedPatches: [],
      },
    ],
    singlePassGuaranteed: true,
    reviewedAt: new Date().toISOString(),
  });
}

/**
 * 执行单轮连排细纲批量体检（供工作台工具 `review_episode_batch`、大纲页一键体检 IPC 与节点工厂直接共用）。
 * - 严格保证至多 1 次 `deps.generate` 调用（`singlePassGuaranteed: true`），绝不重试第二次。
 */
export async function runEpisodeBatchReview(
  input: EpisodeBatchReviewInput,
  deps: LlmNodeDeps,
): Promise<EpisodeBatchReviewReport> {
  const selectedEpisodes = selectEpisodesForBatchReview({
    episodes: input.episodes,
    rangePreset: input.rangePreset,
    phaseId: input.phaseId,
    episodeIds: input.episodeIds,
  });

  if (selectedEpisodes.length === 0) {
    throw new Error('episode-batch-review: 待体检的集纲列表为空，请先生成或选择至少 1 章集纲。');
  }

  const abortSignal = deps.signal ?? new AbortController().signal;
  if (abortSignal.aborted) {
    throw abortSignal.reason instanceof Error
      ? abortSignal.reason
      : new DOMException('Aborted', 'AbortError');
  }

  const { vars, plotStructureV3Context, effectivePhaseId } = buildEpisodeBatchReviewPromptVars(
    input,
    selectedEpisodes,
  );
  const { system, userTemplate } = await loadAgentPrompt(EPISODE_BATCH_REVIEW_ROLE);
  const userPrompt = renderTemplate(userTemplate, vars);

  const messages: SessionMessage[] = [
    {
      id: randomUUID(),
      role: 'user',
      content: userPrompt,
      createdAt: Date.now(),
    },
  ];

  const attemptMessageId = randomUUID();
  try {
    // 铁律：单次 LLM 调用（attempt=1），绝不因畸形 JSON 或网络波动进入二次循环
    const result = await deps.generate(messages, system, [], abortSignal, {
      modelRef: deps.modelRef,
      thinking: deps.thinking,
      taskType: deps.taskType ?? 'review-judge',
      invocation: {
        key: `node:episode-batch-reviewer-node:${EPISODE_BATCH_REVIEW_ROLE}:single-pass`,
        attempt: 1,
      },
      ...(deps.fallbacks?.length ? { fallbacks: deps.fallbacks } : {}),
      ...(deps.onDelta
        ? {
            onDelta: (d: GenerationDelta) => {
              if (d.type === 'tool') return;
              deps.onDelta!({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
            },
          }
        : {}),
    });

    const normalized = normalizeEpisodeBatchReviewOutput(
      result.content,
      selectedEpisodes,
      effectivePhaseId,
    );
    if (normalized) {
      const hookHints = buildHookLandingPrecheckContext(selectedEpisodes).hints;
      const v3Hints = plotStructureV3Context.hints;
      if (hookHints.length === 0 && v3Hints.length === 0) {
        return normalized;
      }
      const mergedFindings = [...normalized.findings];
      for (const hint of hookHints) {
        const alreadyCovered = mergedFindings.some(
          (f) =>
            f.findingId === hint.finding.findingId ||
            (f.dimension === hint.finding.dimension && f.episodeIds.includes(hint.episodeId)),
        );
        if (!alreadyCovered) {
          mergedFindings.push(hint.finding);
        }
      }
      for (const hint of v3Hints) {
        const alreadyCoveredByLlm = normalized.findings.some(
          (f) =>
            f.findingId === hint.finding.findingId ||
            (f.dimension === hint.finding.dimension && f.episodeIds.includes(hint.episodeId)),
        );
        const alreadyPresent = mergedFindings.some((f) => f.findingId === hint.finding.findingId);
        if (!alreadyCoveredByLlm && !alreadyPresent) {
          mergedFindings.push(hint.finding);
        }
      }
      if (mergedFindings.length === normalized.findings.length) {
        return normalized;
      }
      const updatedStatuses = ensureCompleteDimensionStatuses(
        normalized.dimensionStatuses,
        mergedFindings,
      );
      const updatedVerdict = normalizeVerdict(normalized.verdict, mergedFindings);
      return episodeBatchReviewReportSchema.parse({
        ...normalized,
        verdict: updatedVerdict,
        dimensionStatuses: updatedStatuses,
        findings: mergedFindings,
      });
    }

    logger.warn(
      { role: EPISODE_BATCH_REVIEW_ROLE, episodeCount: selectedEpisodes.length },
      'runEpisodeBatchReview: single-pass LLM output could not be normalized → returning safe fallback report',
    );
    return buildFallbackReport(selectedEpisodes, effectivePhaseId, '返回格式非有效体检 JSON');
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { role: EPISODE_BATCH_REVIEW_ROLE, err: errMsg },
      'runEpisodeBatchReview: single-pass LLM call failed → returning safe fallback report without retry',
    );
    return buildFallbackReport(selectedEpisodes, effectivePhaseId, errMsg);
  }
}

function extractInputFromRunSnapshot(run: RunSnapshot): EpisodeBatchReviewInput {
  const artifacts = run.artifacts ?? {};
  const explicitInput = artifacts[EPISODE_BATCH_REVIEW_INPUT_KEY] as
    | Partial<EpisodeBatchReviewInput>
    | undefined;

  const rawEpisodes = explicitInput?.episodes ?? artifacts.episode_outlines;
  const episodes = Array.isArray(rawEpisodes)
    ? (rawEpisodes as EpisodeOutline[])
    : rawEpisodes &&
        typeof rawEpisodes === 'object' &&
        Array.isArray((rawEpisodes as { episodes?: unknown }).episodes)
      ? (rawEpisodes as { episodes: EpisodeOutline[] }).episodes
      : [];

  const outlineRaw =
    explicitInput?.outline ??
    (artifacts.outline_v2 as OutlineOverviewSnapshot | undefined) ??
    (artifacts.outline as OutlineOverviewSnapshot | undefined) ??
    null;

  const worldRaw =
    explicitInput?.worldSetting ??
    (artifacts.world_setting as WorldSettingSnapshot | undefined) ??
    null;

  const assetCardsRaw =
    explicitInput?.assetCards ??
    (Array.isArray(artifacts.asset_cards) ? (artifacts.asset_cards as AssetCard[]) : undefined);

  const chapterTitlePolicyRaw =
    explicitInput?.chapterTitlePolicy ??
    (artifacts.chapter_title_policy as Partial<ChapterTitlePolicy> | undefined) ??
    ((artifacts.writing_rules as Record<string, unknown> | undefined)?.chapterTitlePolicy as
      | Partial<ChapterTitlePolicy>
      | undefined) ??
    null;

  const creativeBriefRaw =
    explicitInput?.creativeBrief ??
    (artifacts.creative_brief as CreativeBriefReviewSnapshot | undefined) ??
    null;

  const sceneGraphRaw =
    explicitInput?.sceneGraph ?? (artifacts.scene_graph as SceneGraph | undefined) ?? null;

  return {
    episodes,
    rangePreset: explicitInput?.rangePreset,
    phaseId: explicitInput?.phaseId,
    episodeIds: explicitInput?.episodeIds,
    triggerSource: explicitInput?.triggerSource,
    outline: outlineRaw,
    creativeBrief: creativeBriefRaw,
    sceneGraph: sceneGraphRaw,
    worldSetting: worldRaw,
    assetCards: assetCardsRaw,
    promiseRegistry: explicitInput?.promiseRegistry ?? artifacts.promise_registry,
    growthCurve: explicitInput?.growthCurve ?? artifacts.growth_curve,
    chapterTitlePolicy: chapterTitlePolicyRaw,
    worldStateSnapshot: explicitInput?.worldStateSnapshot ?? artifacts.world_state_snapshot,
    atlasOverview: explicitInput?.atlasOverview ?? artifacts.atlas_overview ?? artifacts.atlas,
    pacingCurve: explicitInput?.pacingCurve ?? artifacts.pacing_curve,
    emotionCurve: explicitInput?.emotionCurve ?? artifacts.emotion_curve,
  };
}

/**
 * 构造标准 `AgentNode` 包装器（读取 `run.artifacts` 中的 `episode_outlines` 及可选设定快照，
 * 产出 `stateKey: 'episode_batch_review'`，附带 `badges` 供 UI 直接映射红/黄角标）。
 */
export function createEpisodeBatchReviewerNode(deps: LlmNodeDeps): AgentNode {
  return {
    contract: EPISODE_BATCH_REVIEWER_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const reviewInput = extractInputFromRunSnapshot(input.run);
      const report = await runEpisodeBatchReview(reviewInput, deps);
      return {
        stateKey: EPISODE_BATCH_REVIEW_KEY,
        artifact: {
          ...report,
          badges: summarizeEpisodeBatchBadges(report),
        },
      };
    },
  };
}
