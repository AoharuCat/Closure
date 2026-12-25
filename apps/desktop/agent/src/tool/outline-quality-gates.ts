import type { z } from 'zod';
import { defineTool } from './define';
import { executeRemoteTool } from './remote';
import type { ToolDefinition, ToolResult } from '../types';

// ── dogfood R2（task 08-25-dogfood-round2，研究 story-outline-design-vs-impl.md §3.1/§四.4）：
// outline quality gates 三项运行时真验 ──
//
// 背景：CONTRACTS[] story-planner 的 qualityGates 三项（has_central_conflict / has_major_turning_points /
// has_ending_direction，engine/agentContracts.ts）此前只是契约装饰——大纲落盘通道不执行任何 gate，
// 规划器产出薄弱（缺核心冲突/转折点/结局方向）时无兜底、无提示。
//
// 接线位置（为什么在 agent 侧包装层而非 shell handler）：outline_update 的执行 handler 在 shell
// （client/shell/main/ipc/toolHandlers/outlineHandlers.ts），本任务并行约束（A/C 批占 ui，shell 禁改）
// 禁动 shell/ui——故在 agent 注册层把 remoteToolProxy 换成**同 id 委托包装**：execute 先转发注入的
// ExecuteToolFn（转发语义零变——shell 照常产 field_patch envelope），再对**合并后结果大纲**
// （当前现值 ⊕ 载荷，CR-7；error/failure 形结果直返不贴 gates，CR-8）验三项。
// 缺失 → **不阻断**（Warn 级）：议题挂 tool result——output 追加说人话警示段（当轮 LLM（leader /
// story-planner 子 agent）可见，可立即补全重发；tool result 卡在 chat 可见）+ metadata.qualityGateIssues
// 挂在 field_patch envelope 旁（envelope 本体零变——metadata 是 Record<string, unknown>，附加键零迁移，
// UI 现有路由按 type/field/action/data 读、多余键忽略，向后兼容）。
//
// 议题载体形态 mirror shared-contracts SceneGraphIssue（scene-graph-analytics.ts:187：
// code/severity/message/targets/suggestion——scene_graph 的 DAG 校验议题走 patch-review 数据通道的
// 既有形态）。本包内结构镜像（targets.kind 收窄为 'field'、id = outline 字段名），不动 shared-contracts
// 契约（outline patch 无现成 issues 载体；若未来 shell/UI 要消费，可平移 shared 化）。
// severity 恒 'warning'：三项都是「缺失即长篇质量塌陷」而非结构非法——outlineV2Schema 不管空值，
// 真验在此（范式判据：空值检测 = 机械纯代码；「冲突写得够不够好」归 LLM/人审，不在此门）。

/** 与 CONTRACTS[] story-planner qualityGates + Wave 19B-2 换图容量/因果桥对应的 gate id。 */
export type OutlineQualityGateCode =
  | 'has_central_conflict'
  | 'has_major_turning_points'
  | 'has_ending_direction'
  | 'map_transition_capacity_mismatch'
  | 'map_transition_missing_causal_bridge'
  | 'two_chapter_relay_suggested';

/** 参考基准：300 万字 ≈ 50 个推进里程碑（约 6 万字 / 里程碑，约 20 章）。 */
export const MAP_CAPACITY_REFERENCE_CHARS_PER_MILESTONE = 60_000;
const CHARS_PER_ESTIMATED_CHAPTER = 3_000;

export interface OutlineQualityGateOptions {
  readonly targetWordCount?: number;
  readonly structureStrictness?: 'commercial_tight' | 'balanced_organic' | 'literary_freeform';
  readonly dualClimaxDefaultStrategy?:
    | 'undecided'
    | 'split_beats'
    | 'two_chapter_relay'
    | 'intertwined';
  readonly episodeOutlines?: ReadonlyArray<Record<string, unknown>>;
  readonly emotionPoints?: ReadonlyArray<Record<string, unknown>>;
}

export interface TwoChapterRelaySuggestion {
  readonly episodeId: string;
  readonly title: string;
  readonly reason: string;
  readonly splitPlan: readonly [string, string];
  readonly syncTargets: readonly string[];
}

export interface OutlineQualityGateIssue {
  code: OutlineQualityGateCode;
  severity: 'warning';
  /** 叙事语言表述（读者是作者与 LLM，非字段术语——mirror SceneGraphIssue message 风格）。 */
  message: string;
  /** 缺口指向的 outline 字段（供 UI/后续定位高亮，mirror SceneGraphIssue.targets 的形态）。 */
  targets: { kind: 'field'; id: string }[];
  /** 叙事语言修复建议。 */
  suggestion: string;
}

function isNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 对 outline 新值验三项 gate（纯函数）：
 * - has_central_conflict：central_conflict trim 后非空；
 * - has_major_turning_points：major_turning_points 非空数组且至少一项 label trim 后非空
 *   （锚点无 label = 读者/作者无法指认的站点，等同未设）；
 * - has_ending_direction：ending_direction trim 后非空。
 *
 * 逐项独立（缺几项报几项）；非 object 输入（null/数组/字符串）三项全报（防御，不抛）。
 */
function readFinitePositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readPhaseMapSignature(phase: Record<string, unknown>): string | undefined {
  const anchor = phase.spatial_anchor as Record<string, unknown> | undefined;
  const primaryMap = isNonEmptyText(anchor?.primaryMapId)
    ? (anchor!.primaryMapId as string).trim()
    : '';
  const primaryRegion = isNonEmptyText(anchor?.primaryRegionObjectId)
    ? (anchor!.primaryRegionObjectId as string).trim()
    : '';
  const locRefs = Array.isArray(phase.map_location_refs)
    ? phase.map_location_refs
        .filter((x): x is string => isNonEmptyText(x))
        .map((x) => x.trim())
        .sort()
        .join(',')
    : '';
  const powerCeiling = isNonEmptyText(phase.map_power_ceiling)
    ? (phase.map_power_ceiling as string).trim()
    : '';
  const sig = [primaryMap, primaryRegion, locRefs, powerCeiling].filter(Boolean).join('|');
  return sig || undefined;
}

/**
 * 换地图容量标尺（目标体量 ↔ 推进里程碑，约 50 里程碑 / 300 万字基准）+ 换图人物因果桥核验。
 * 纯函数、零阻断（仅 warning），无目标体量/跨图阶段数据时零误报。
 */
export function evaluateOutlineMapTransitionGates(
  doc: Record<string, unknown>,
  options: OutlineQualityGateOptions = {},
): OutlineQualityGateIssue[] {
  if (options.structureStrictness === 'literary_freeform') return [];
  const issues: OutlineQualityGateIssue[] = [];
  const rawPhases = Array.isArray(doc.phases)
    ? doc.phases.filter(
        (p): p is Record<string, unknown> =>
          p !== null && typeof p === 'object' && !Array.isArray(p),
      )
    : [];
  const rawTopUnits = Array.isArray(doc.story_units) ? doc.story_units : [];
  const phaseUnitsCount = rawPhases.reduce(
    (sum, p) => sum + (Array.isArray(p.story_units) ? p.story_units.length : 0),
    0,
  );
  const turningPointsCount = Array.isArray(doc.major_turning_points)
    ? doc.major_turning_points.length
    : 0;

  // 1) Map-Transition capacity ruler (target word count vs progression milestones, ~50 milestones / 3M chars)
  const estimatedChaptersTotal = rawPhases.reduce(
    (sum, p) => sum + (readFinitePositiveNumber(p.estimated_chapters) ?? 0),
    0,
  );
  const targetWordCount =
    readFinitePositiveNumber(options.targetWordCount) ??
    readFinitePositiveNumber(doc.target_word_count) ??
    readFinitePositiveNumber(doc.targetWordCount) ??
    (estimatedChaptersTotal >= 30
      ? estimatedChaptersTotal * CHARS_PER_ESTIMATED_CHAPTER
      : undefined);

  const milestoneCount = Math.max(
    rawPhases.length,
    phaseUnitsCount + rawTopUnits.length,
    turningPointsCount,
  );
  if (targetWordCount !== undefined && milestoneCount > 0 && rawPhases.length > 0) {
    const charsPerMilestone = targetWordCount / milestoneCount;
    const expectedMilestones = Math.max(
      1,
      Math.round(targetWordCount / MAP_CAPACITY_REFERENCE_CHARS_PER_MILESTONE),
    );
    if (charsPerMilestone > MAP_CAPACITY_REFERENCE_CHARS_PER_MILESTONE * 2.2) {
      issues.push({
        code: 'map_transition_capacity_mismatch',
        severity: 'warning',
        message: `大纲体量与推进里程碑比例偏松（目标约 ${Math.round(targetWordCount / 10_000)} 万字，仅 ${milestoneCount} 个推进节点，均跨 ~${Math.round(charsPerMilestone / 10_000)} 万字/节点，易中段注水拖沓）`,
        targets: [{ kind: 'field', id: 'phases' }],
        suggestion: `按约 6 万字/里程碑（300 万字≈50 节点）参考，建议补充至约 ${expectedMilestones} 个阶梯阶段/中观单元或收紧目标字数`,
      });
    } else if (
      targetWordCount >= 120_000 &&
      charsPerMilestone < MAP_CAPACITY_REFERENCE_CHARS_PER_MILESTONE * 0.3
    ) {
      issues.push({
        code: 'map_transition_capacity_mismatch',
        severity: 'warning',
        message: `大纲推进节点过密（目标约 ${Math.round(targetWordCount / 10_000)} 万字却塞入 ${milestoneCount} 个节点，均仅 ~${Math.round(charsPerMilestone / 1_000)} 千字/节点，易赶场换图消耗设定）`,
        targets: [{ kind: 'field', id: 'phases' }],
        suggestion: `建议合并次要过渡阶段至约 ${expectedMilestones} 个核心里程碑，给重场留足蓄压与兑现篇幅`,
      });
    }
  }

  // 2) New-Map <-> Old-Map Character Causal Bridge & Cast Capacity check
  for (let i = 1; i < rawPhases.length; i += 1) {
    const prev = rawPhases[i - 1]!;
    const cur = rawPhases[i]!;
    if (cur.freeform_override === true || isNonEmptyText(cur.intentional_variance_reason)) continue;
    const prevSig = readPhaseMapSignature(prev);
    const curSig = readPhaseMapSignature(cur);
    const isMapTransition = Boolean(
      (prevSig && curSig && prevSig !== curSig) ||
        isNonEmptyText(cur.map_transition_trigger) ||
        isNonEmptyText(
          (prev.map_change_precursors as Record<string, unknown> | undefined)?.next_map_hint,
        ),
    );
    if (!isMapTransition) continue;

    const budget =
      cur.boxScriptBudget && typeof cur.boxScriptBudget === 'object'
        ? (cur.boxScriptBudget as Record<string, unknown>)
        : undefined;
    const hasCausalBridge = isNonEmptyText(budget?.characterCausalBridges);
    const prevAntagonist = isNonEmptyText(prev.antagonist)
      ? (prev.antagonist as string).trim()
      : '';
    const curText = `${String(cur.goal ?? '')} ${String(cur.antagonist ?? '')} ${String(cur.hook ?? '')}`;
    const carriesOverPriorTie = Boolean(prevAntagonist && curText.includes(prevAntagonist));

    if (!hasCausalBridge && !carriesOverPriorTie) {
      const phaseLabel = isNonEmptyText(cur.title)
        ? (cur.title as string).trim()
        : String(cur.id ?? `第${i + 1}卷`);
      issues.push({
        code: 'map_transition_missing_causal_bridge',
        severity: 'warning',
        message: `换地图分卷「${phaseLabel}」未声明新旧地图人物因果桥（boxScriptBudget.characterCausalBridges 为空且未延续前卷关键人物牵连），易割裂如另开新书`,
        targets: [
          {
            kind: 'field',
            id: `phases.${String(cur.id ?? i)}.boxScriptBudget.characterCausalBridges`,
          },
        ],
        suggestion:
          '在 boxScriptBudget.characterCausalBridges 写明旧图同伴/宿敌/未了债务如何随主角进入新图，或标明同场人物容量上限 castCapacityMax',
      });
    }
  }

  return issues;
}

/**
 * 0-LLM 双重要核爆点过载检测：当单集同时承载「重大转折」与「obsessed 执念/强偏爱」时，
 * 产出 `two_chapter_relay` 拆章建议供 `episode-planner` 经既有 `episode_outlines_update` 原子拆章。
 */
export function evaluateTwoChapterRelaySuggestions(
  doc: Record<string, unknown>,
  options: OutlineQualityGateOptions = {},
): TwoChapterRelaySuggestion[] {
  const rawEpisodes =
    options.episodeOutlines ??
    (Array.isArray(doc.episode_outlines)
      ? (doc.episode_outlines as Record<string, unknown>[])
      : Array.isArray(doc.episodes)
        ? (doc.episodes as Record<string, unknown>[])
        : []);
  if (!Array.isArray(rawEpisodes) || rawEpisodes.length === 0) return [];

  const emotionByRef = new Map<string, Record<string, unknown>>();
  for (const pt of options.emotionPoints ?? []) {
    if (pt && typeof pt === 'object' && isNonEmptyText(pt.refId)) {
      emotionByRef.set((pt.refId as string).trim(), pt);
    }
  }

  const out: TwoChapterRelaySuggestion[] = [];
  for (const ep of rawEpisodes) {
    if (!ep || typeof ep !== 'object') continue;
    const epId = isNonEmptyText(ep.id) ? (ep.id as string).trim() : '';
    if (!epId) continue;
    const pt = emotionByRef.get(epId);
    const inChapterMode = ep.dualClimaxInChapterMode ?? pt?.dualClimaxInChapterMode;
    if (inChapterMode === 'split_beats' || inChapterMode === 'intertwined') continue;

    const plotSig = pt?.plotSignificance ?? ep.plotSignificance;
    const isTurningPoint =
      ep.dramaticBudget === 'heavy_dramatize' ||
      ep.unit_phase === 'climax' ||
      plotSig === 'turning_point';
    const pulse = pt?.authorPulse ?? ep.authorPulse;
    const isObsessed = pulse === 'obsessed';
    const overloadedClimax =
      isTurningPoint &&
      (isObsessed ||
        (pulse === 'fond' && options.dualClimaxDefaultStrategy === 'two_chapter_relay'));
    if (!overloadedClimax) continue;

    const title = isNonEmptyText(ep.title) ? (ep.title as string).trim() : epId;
    const payoffsCount = Array.isArray(ep.payoffs) ? ep.payoffs.length : 0;
    const reason = isObsessed
      ? `单集「${title}」同时承载主线转折与执念核爆（payoffs=${payoffsCount}），硬塞一章易出现职业素养压死偏爱或情绪冲垮因果`
      : `单集「${title}」命中本书双重点接力策略（two_chapter_relay），建议拆为相邻两章释放势能`;
    out.push({
      episodeId: epId,
      title,
      reason,
      splitPlan: [
        `${title}·上（逻辑破局回：打穿因果伏笔）`,
        `${title}·下（偏爱神回：放慢倍速写透执念）`,
      ],
      syncTargets: ['scene_graph.nodes[].episodeId', 'emotion_curve.points[].refId'],
    });
  }
  return out;
}

export function validateOutlineQualityGates(
  outline: unknown,
  options: OutlineQualityGateOptions = {},
): OutlineQualityGateIssue[] {
  const doc =
    outline !== null && typeof outline === 'object' && !Array.isArray(outline)
      ? (outline as Record<string, unknown>)
      : {};
  const issues: OutlineQualityGateIssue[] = [];

  if (!isNonEmptyText(doc.central_conflict)) {
    issues.push({
      code: 'has_central_conflict',
      severity: 'warning',
      message: '大纲缺核心冲突——没有贯穿全书的对抗轴，各卷高潮会各打各的，攒不起合力',
      targets: [{ kind: 'field', id: 'central_conflict' }],
      suggestion:
        '补一句贯穿全书的核心冲突：谁在追求什么、谁在阻止、输赢的赌注是什么（一句话即可，不必展开）',
    });
  }

  const turningPoints = doc.major_turning_points;
  const hasLabeledAnchor =
    Array.isArray(turningPoints) &&
    turningPoints.some(
      (p) =>
        p !== null && typeof p === 'object' && isNonEmptyText((p as Record<string, unknown>).label),
    );
  if (!hasLabeledAnchor) {
    issues.push({
      code: 'has_major_turning_points',
      severity: 'warning',
      message: '大纲缺主要转折点——长篇没有命运改变的站点，中段会平铺直叙失去引力',
      targets: [{ kind: 'field', id: 'major_turning_points' }],
      suggestion:
        '至少标一个带简短中文名 label 的锚点（core-anchor 主锚点 = 多线全汇的交汇点，如决战/总揭露；secondary-anchor/fork-point 按需加）',
    });
  }

  if (!isNonEmptyText(doc.ending_direction)) {
    issues.push({
      code: 'has_ending_direction',
      severity: 'warning',
      message: '大纲缺结局方向——长篇没有终点站，中段会失去引力',
      targets: [{ kind: 'field', id: 'ending_direction' }],
      suggestion: '写明结局方向（一句话即可：圆满/悲剧/开放式，落在谁身上、了结什么）',
    });
  }

  issues.push(...evaluateOutlineMapTransitionGates(doc, options));
  for (const relay of evaluateTwoChapterRelaySuggestions(doc, options)) {
    issues.push({
      code: 'two_chapter_relay_suggested',
      severity: 'warning',
      message: `${relay.reason}，建议走 two_chapter_relay 拆为两章`,
      targets: [{ kind: 'field', id: `episode_outlines.${relay.episodeId}` }],
      suggestion: `交 episode-planner 或作者调用 episode_outlines_update 原子拆为「${relay.splitPlan[0]}」+「${relay.splitPlan[1]}」，并同步更新 ${relay.syncTargets.join(' 与 ')}`,
    });
  }
  return issues;
}

/**
 * 把 gate 议题挂进 tool result（Warn 级，不阻断——envelope 照常生产走人审）：
 * - output 追加「大纲质量提示」段（说人话——LLM 当轮可见可补全重发，chat 工具结果卡可见）；
 * - metadata 附加 qualityGateIssues（field_patch envelope 旁的 additive 键，envelope 本体不动）。
 * 全过 → 原样返回（零开销快路径，同一引用）。
 */
export function attachOutlineQualityGates(result: ToolResult, outline: unknown): ToolResult {
  const issues = validateOutlineQualityGates(outline);
  if (issues.length === 0) return result;
  const lines = issues.map((i) => `- ${i.message}。建议：${i.suggestion}`);
  return {
    ...result,
    output: `${result.output}\n\n大纲质量提示（不阻断——草案仍会呈给作者审阅；以下是长篇大纲的常见缺口，建议趁这次产出补全）：\n${lines.join('\n')}`,
    metadata: { ...(result.metadata ?? {}), qualityGateIssues: issues },
  };
}

/**
 * 读取当前 outline_v2 字段现值（CR-7：agent 侧现值读取通道 = `outline_read` remote 工具，
 * shell handler 返回 output = JSON.stringify(outline)，或空大纲时的中文提示文案）。
 * best-effort：空文案 / 非 JSON / 非 object / 调用抛错 → null——读失败不阻断 update 主路径
 *（CR-1 收紧后载荷本应全量，merge 只是防御层）。
 */
async function readCurrentOutlineBestEffort(ctx: {
  projectPath: string;
  sessionId: string;
  abort: AbortSignal;
}): Promise<Record<string, unknown> | null> {
  try {
    const result = await executeRemoteTool('outline_read', {}, ctx);
    if (typeof result.output !== 'string' || result.output.trim() === '') return null;
    const parsed: unknown = JSON.parse(result.output);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * outline_update 注册件（dogfood R2）：mirror remoteToolProxy 的转发（同一 executeRemoteTool
 * 单源——shell handler 行为零变），出结果后挂三项 quality gate（见 attachOutlineQualityGates）。
 * id/description/parameters 与 shell toolExecution 契约同步（CR-1 起 schema 已收紧——核心字段
 * 必填，见 builtin.ts outline_update 注册处注释）。
 *
 * CR-7（校验对象 = 合并后结果大纲）：旧实现对 params.outline（增量载荷）直接验三项——载荷未
 * 提及的字段被当缺失，合法部分重规划也吃「缺核心冲突」假警告（训练用户无视质量门）。修法：
 * 取当前 outline 字段现值（readCurrentOutlineBestEffort）与载荷**浅合并**（载荷逐键覆盖）后
 * 再验。CR-1 收紧后核心字段必填、merge 实际退化为直接用载荷——保留 merge 作防御层（载荷漏键
 * 时回落现值）。读取在 update 执行**之后**：outline_update 只产 field_patch envelope 不落盘
 *（envelope 已由 CR-8 判定确认），盘上仍是合并基线；若未来 handler 改为直写，读到的是新值、
 * merged ≈ 载荷，语义同样成立。
 *
 * CR-8（失败结果不贴 gates）：remote 返回 error/failure 形结果（未 stage patch——seam 兜成
 * 错误 result / handler 拒绝等）时直返原样——qualityGateIssues/warn 文本只挂真 field_patch
 * envelope，防「失败也告警」训练用户无视质量门。
 */
export function outlineUpdateWithQualityGates<TParams>(def: {
  id: string;
  description: string;
  parameters: z.ZodType<TParams>;
}): ToolDefinition<TParams> {
  return defineTool({
    ...def,
    async execute(params, ctx) {
      const result = await executeRemoteTool(def.id, params, ctx);
      if ((result.metadata as { type?: string } | undefined)?.type !== 'field_patch') return result;
      const payloadOutline = (params as { outline?: unknown }).outline;
      const currentOutline = await readCurrentOutlineBestEffort(ctx);
      const merged =
        currentOutline !== null &&
        payloadOutline !== null &&
        typeof payloadOutline === 'object' &&
        !Array.isArray(payloadOutline)
          ? { ...currentOutline, ...payloadOutline }
          : payloadOutline;
      return attachOutlineQualityGates(result, merged);
    },
  });
}
