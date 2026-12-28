import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ALL_CORE_READONLY_TOOL_IDS,
  ALL_DEEP_INQUIRY_TOOL_IDS,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  resolveModelFamily,
  resolveModelInfo,
  type ModelRef,
} from '@closure/shared-contracts';
import { defineTool } from './define';
import {
  RESEARCHER_ALLOWED_TOOLS,
  RESEARCHER_ROLE,
  renderResearchBrief,
} from './dispatch-researcher';
import { COUNCIL_MEMBER_ROLE, COUNCIL_SCENE_TAG, buildCouncilMemberVars } from './dispatch-council';
import type { ChapterConsultationMode, ChapterImportanceAssessment } from './batch-signals';
import { CHAIN_CONSULTATION_TOOL_IDS, classifyTool } from '../runtime/toolPolicy';
import { listModelPools, resolveTaskModel } from '../runtime/taskModelRouting';
import { isAbortError } from '../nodes/llm-node';
import { logger } from '../logger';
import type { ExplicitChildInvokeOptions, ToolContext } from '../types';
import {
  PREWRITE_CONSULTATION_LIMITS,
  combineAbortSignals,
  createStageTimeoutSignal,
  parseCouncilMemberLines,
  raceWithAbort,
  resolveEffectiveMaxRounds,
  synthesizePlotCouncilResolution,
  type CouncilMemberDigest,
} from './chainConsultationGuards';

export {
  CHAIN_CONSULTATION_TOOL_IDS,
  PREWRITE_CONSULTATION_LIMITS,
  synthesizePlotCouncilResolution,
  type CouncilMemberDigest,
};

export const CHAIN_RESEARCHER_ROLE = 'chain-researcher' as const;
export const CHAIN_COUNCIL_MEMBER_ROLE = 'chain-council-member' as const;
export const CHAIN_CONSULTATION_MODES_REL_PATH = 'settings/chapter-consultation-modes.json';
export const CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY = 'chain_consultation_budget';
export const PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY = 'director_prewrite_resolution';

export const DEFAULT_CHAIN_CONSULTATION_LIMITS = {
  maxResearchCalls: 12,
  maxCouncilCalls: 8,
  maxCouncilMembers: 3,
  maxRounds: 60,
} as const;

const FORBIDDEN_CONSULTATION_CHILD_TOOLS = new Set<string>([
  ...CHAIN_CONSULTATION_TOOL_IDS,
  ...ALL_DEEP_INQUIRY_TOOL_IDS,
  'dispatch_researcher',
  'dispatch_story_planner',
  'dispatch_episode_planner',
  'dispatch_council_member',
  'workbench_plan_discussion',
  'dispatch_style_analyzer',
  'spawn_agent',
  'spawn_agent_bg',
  'ask_author',
  'present_result',
  'end_methodology',
  'skill',
  'write_chapter',
  'research_media_candidate',
  'browser_start',
  'browser_action',
  'browser_observe',
  'browser_list',
  'browser_close',
]);

function isForbiddenConsultationChildTool(toolId: string): boolean {
  if (FORBIDDEN_CONSULTATION_CHILD_TOOLS.has(toolId)) return true;
  if (/^(?:dispatch_|deep_inquiry_|deep_reading_)/.test(toolId)) return true;
  return classifyTool(toolId) !== 'read';
}

export function sanitizeConsultationChildTools(toolIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const id of toolIds) {
    if (!id || seen.has(id) || isForbiddenConsultationChildTool(id)) continue;
    seen.add(id);
    clean.push(id);
  }
  return clean;
}

/**
 * 链内静默研究员（chain-researcher）物理收紧工具白名单：
 * 6 大统一只读门面 + 非交互式外部检索工具（wiki/web/document/image/project_meta），
 * 物理剔除 2 个会诊工具、dispatch_*、deep_inquiry_*、提问/交互工具与全部写工具。
 */
export const CHAIN_RESEARCHER_ALLOWED_TOOLS: readonly string[] = sanitizeConsultationChildTools([
  ...UNIFIED_RETRIEVAL_TOOL_IDS,
  ...RESEARCHER_ALLOWED_TOOLS,
]);

/**
 * 链内剧情议会成员（chain-council-member）物理收紧工具白名单：
 * 严格限定 6 大统一只读门面（纯只读），零外部交互、零会诊递归、零派发、零写工具。
 */
export const CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS: readonly string[] = sanitizeConsultationChildTools(
  [...ALL_CORE_READONLY_TOOL_IDS],
);

export interface ChainConsultationBudget {
  researchCalls: number;
  councilCalls: number;
  maxResearchCalls: number;
  maxCouncilCalls: number;
  maxCouncilMembers: number;
  maxRounds: number;
}

export type ChainConsultationChildRole =
  typeof CHAIN_RESEARCHER_ROLE | typeof CHAIN_COUNCIL_MEMBER_ROLE;

export interface ChainConsultationChildRunArgs {
  role: typeof RESEARCHER_ROLE | typeof COUNCIL_MEMBER_ROLE;
  operationRole: ChainConsultationChildRole;
  chainConsultationMember?: boolean;
  vars: Record<string, string>;
  allowedTools: readonly string[];
  maxRounds: number;
  abort: AbortSignal;
  modelOverride?: string;
  sceneTag?: string;
}

export interface ChainConsultationContext {
  projectPath: string;
  leaderSessionId: string;
  episodeId: string;
  chapterId?: string;
  abort: AbortSignal;
  consultDepth: number;
  activeConsultationRole?: ChainConsultationChildRole;
  budget: ChainConsultationBudget;
  syncBudgetArtifact?: () => void;
  runChildAgent: (args: ChainConsultationChildRunArgs) => Promise<{
    content: string;
    modelRef?: ModelRef;
  }>;
}

const chainConsultationAls = new AsyncLocalStorage<ChainConsultationContext>();

export function currentChainConsultationContext(): ChainConsultationContext | undefined {
  return chainConsultationAls.getStore();
}

export function withChainConsultationContext<T>(
  ctx: ChainConsultationContext,
  fn: () => Promise<T>,
): Promise<T> {
  return chainConsultationAls.run(ctx, fn);
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function normalizeLimitInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback;
}

export function createChainConsultationBudget(
  existingArtifact?: unknown,
  overrides?: Partial<
    Pick<
      ChainConsultationBudget,
      'maxResearchCalls' | 'maxCouncilCalls' | 'maxCouncilMembers' | 'maxRounds'
    >
  >,
): ChainConsultationBudget {
  const rec =
    existingArtifact && typeof existingArtifact === 'object' && !Array.isArray(existingArtifact)
      ? (existingArtifact as Record<string, unknown>)
      : undefined;
  return {
    researchCalls: normalizePositiveInt(rec?.researchCalls, 0),
    councilCalls: normalizePositiveInt(rec?.councilCalls, 0),
    maxResearchCalls:
      overrides?.maxResearchCalls ??
      normalizeLimitInt(rec?.maxResearchCalls, DEFAULT_CHAIN_CONSULTATION_LIMITS.maxResearchCalls),
    maxCouncilCalls:
      overrides?.maxCouncilCalls ??
      normalizeLimitInt(rec?.maxCouncilCalls, DEFAULT_CHAIN_CONSULTATION_LIMITS.maxCouncilCalls),
    maxCouncilMembers:
      overrides?.maxCouncilMembers ??
      normalizeLimitInt(
        rec?.maxCouncilMembers,
        DEFAULT_CHAIN_CONSULTATION_LIMITS.maxCouncilMembers,
      ),
    maxRounds:
      overrides?.maxRounds ??
      normalizeLimitInt(rec?.maxRounds, DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds),
  };
}

export function snapshotChainConsultationBudget(
  budget: ChainConsultationBudget,
): ChainConsultationBudget {
  return {
    researchCalls: budget.researchCalls,
    councilCalls: budget.councilCalls,
    maxResearchCalls: budget.maxResearchCalls,
    maxCouncilCalls: budget.maxCouncilCalls,
    maxCouncilMembers: budget.maxCouncilMembers,
    maxRounds: budget.maxRounds,
  };
}

function isConsultationMode(val: unknown): val is ChapterConsultationMode {
  return val === 'auto' || val === 'force_on' || val === 'off';
}

export async function readChapterConsultationMode(
  projectPath: string,
  chapterId?: string,
  episodeId?: string,
): Promise<ChapterConsultationMode> {
  if (!projectPath) return 'auto';
  try {
    const raw = await readFile(path.join(projectPath, CHAIN_CONSULTATION_MODES_REL_PATH), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'auto';
    if (chapterId && isConsultationMode(parsed[chapterId])) return parsed[chapterId];
    if (episodeId && isConsultationMode(parsed[episodeId])) return parsed[episodeId];
    if (isConsultationMode(parsed.default)) return parsed.default;
  } catch {
    // Missing or malformed settings file falls back cleanly to auto.
  }
  return 'auto';
}

function throwIfSignalAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('chain consultation aborted', 'AbortError');
  }
}

const NON_TEXT_MODEL_ID_PATTERN =
  /(?:^|[/:._-])(?:embed(?:ding)?|rerank(?:er)?|flux|dall-e|imagen|midjourney|stable-diffusion|sdxl|whisper|tts|sora|veo|kling)(?:$|[/:._-\d])/i;

function isTextGenerationModel(modelId: string): boolean {
  if (NON_TEXT_MODEL_ID_PATTERN.test(modelId)) return false;
  return resolveModelInfo(modelId).capability === 'text';
}

function collectHeterogeneousModelOverrides(memberCount: number): Array<string | undefined> {
  const candidates: ModelRef[] = [];
  const pools = listModelPools();
  if (pools) {
    for (const refs of Object.values(pools)) {
      for (const ref of refs) {
        if (ref?.keyId && ref?.modelId && isTextGenerationModel(ref.modelId)) {
          candidates.push(ref);
        }
      }
    }
  }
  const slotFallback = resolveTaskModel('review-judge') ?? resolveTaskModel('dispatch');
  if (slotFallback && isTextGenerationModel(slotFallback.modelId)) {
    candidates.push({ keyId: slotFallback.keyId, modelId: slotFallback.modelId });
  }

  if (candidates.length === 0) {
    return new Array<string | undefined>(memberCount).fill(undefined);
  }
  const picked: ModelRef[] = [];
  const seenKeys = new Set<string>();
  const seenFamilies = new Set<string>();
  for (const ref of candidates) {
    const k = `${ref.keyId}::${ref.modelId}`;
    if (seenKeys.has(k)) continue;
    const fam = resolveModelFamily(ref.modelId);
    if (!seenFamilies.has(fam)) {
      seenFamilies.add(fam);
      seenKeys.add(k);
      picked.push(ref);
    }
  }
  for (const ref of candidates) {
    if (picked.length >= memberCount) break;
    const k = `${ref.keyId}::${ref.modelId}`;
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    picked.push(ref);
  }
  if (picked.length === 0) {
    return new Array<string | undefined>(memberCount).fill(undefined);
  }
  if (picked.length === 1) {
    const only = picked[0]!;
    return new Array<string | undefined>(memberCount).fill(`${only.keyId}::${only.modelId}`);
  }
  const result: Array<string | undefined> = [];
  for (let i = 0; i < memberCount; i++) {
    const ref = picked[i % picked.length]!;
    result.push(`${ref.keyId}::${ref.modelId}`);
  }
  return result;
}

export interface ChainDeepResearchInput {
  question: string;
  context?: string;
  knownFacts?: string;
  constraints?: string;
  focus?: 'canon' | 'realia' | 'continuity' | 'psychology' | 'suspense' | 'general';
  maxRounds?: number;
  timeoutMs?: number;
}

export interface ChainDeepResearchOutcome {
  ok: boolean;
  memo?: string;
  modelRef?: ModelRef;
  budgetUsed: number;
  budgetLimit: number;
  budgetExhausted?: boolean;
  nestedConsultationRejected?: boolean;
  code?: string;
  error?: string;
}

export async function executeChainDeepResearch(
  input: ChainDeepResearchInput,
  ctx?: ChainConsultationContext,
  localAbort?: AbortSignal,
): Promise<ChainDeepResearchOutcome> {
  const activeCtx = ctx ?? currentChainConsultationContext();
  if (!activeCtx) {
    return {
      ok: false,
      budgetUsed: 0,
      budgetLimit: DEFAULT_CHAIN_CONSULTATION_LIMITS.maxResearchCalls,
      code: 'consultation_context_unavailable',
      error: '当前未处于写章链会诊上下文内，无法执行静默深度研究。',
    };
  }
  if (activeCtx.consultDepth >= 1 || activeCtx.activeConsultationRole !== undefined) {
    return {
      ok: false,
      nestedConsultationRejected: true,
      budgetUsed: activeCtx.budget.researchCalls,
      budgetLimit: activeCtx.budget.maxResearchCalls,
      code: 'nested_consultation_forbidden',
      error: `禁止会诊套娃（consultDepth=${activeCtx.consultDepth}）：链内子角色不可再次发起深度研究或剧情议会。`,
    };
  }
  const { signal: parentSignal, cleanup: cleanupParent } = combineAbortSignals(
    activeCtx.abort,
    localAbort,
  );
  const stageTimeout = createStageTimeoutSignal(parentSignal, input.timeoutMs);
  const effectiveMaxRounds = resolveEffectiveMaxRounds(activeCtx.budget.maxRounds, input.maxRounds);
  try {
    throwIfSignalAborted(parentSignal);
    if (activeCtx.budget.researchCalls >= activeCtx.budget.maxResearchCalls) {
      return {
        ok: false,
        budgetExhausted: true,
        budgetUsed: activeCtx.budget.researchCalls,
        budgetLimit: activeCtx.budget.maxResearchCalls,
        code: 'research_budget_exhausted',
        error: `本章链内深度研究配额已用尽（${activeCtx.budget.researchCalls}/${activeCtx.budget.maxResearchCalls}），请基于既有只读检索结果继续写作或评审。`,
      };
    }

    activeCtx.budget.researchCalls += 1;
    activeCtx.syncBudgetArtifact?.();

    const silenceConstraint = [
      input.constraints?.trim() ?? '',
      `【链内静默只读研究铁律】最多 ${effectiveMaxRounds} 轮检索；严禁向作者提问或阻塞等人工回答；严禁调用写工具或再次发起会诊；优先使用 6 大统一只读门面（recall_story/read_chapters/inspect_world/inspect_plot/inspect_atlas/search_craft）与必要外部研究工具查清因果后直接输出精炼事实备忘。`,
    ]
      .filter(Boolean)
      .join('\n');

    const briefText = renderResearchBrief({
      researchQuestion: input.question,
      creativeContext:
        input.context ?? `episodeId=${activeCtx.episodeId}（焦点：${input.focus ?? 'general'}）`,
      knownAndHypotheses: input.knownFacts,
      constraints: silenceConstraint,
      expectedOutput: '结构化因果与设定查证备忘（带明确章节/卡片/外部出处，未核实处如实标明缺口）',
    });

    const childCtx: ChainConsultationContext = {
      ...activeCtx,
      abort: stageTimeout.signal,
      consultDepth: activeCtx.consultDepth + 1,
      activeConsultationRole: CHAIN_RESEARCHER_ROLE,
    };

    const result = await withChainConsultationContext(childCtx, () =>
      raceWithAbort(
        activeCtx.runChildAgent({
          role: RESEARCHER_ROLE,
          operationRole: CHAIN_RESEARCHER_ROLE,
          vars: { brief: briefText },
          allowedTools: CHAIN_RESEARCHER_ALLOWED_TOOLS,
          maxRounds: effectiveMaxRounds,
          abort: stageTimeout.signal,
        }),
        stageTimeout.signal,
      ),
    );

    return {
      ok: true,
      memo: result.content,
      ...(result.modelRef ? { modelRef: result.modelRef } : {}),
      budgetUsed: activeCtx.budget.researchCalls,
      budgetLimit: activeCtx.budget.maxResearchCalls,
    };
  } catch (err) {
    activeCtx.budget.researchCalls = Math.max(0, activeCtx.budget.researchCalls - 1);
    activeCtx.syncBudgetArtifact?.();
    if (parentSignal.aborted || (isAbortError(err) && !stageTimeout.didTimeout())) throw err;
    const isTimeout = stageTimeout.didTimeout();
    logger.warn(
      {
        episodeId: activeCtx.episodeId,
        ...(isTimeout ? { timeoutMs: input.timeoutMs } : {}),
        err: err instanceof Error ? err.message : String(err),
      },
      isTimeout
        ? 'chain-consultation: chain-researcher hit stage wall-clock timeout; degrading non-fatal'
        : 'chain-consultation: chain-researcher degraded non-fatal failure',
    );
    return {
      ok: false,
      budgetUsed: activeCtx.budget.researchCalls,
      budgetLimit: activeCtx.budget.maxResearchCalls,
      code: isTimeout ? 'research_timeout' : 'research_execution_failed',
      error: isTimeout
        ? `链内深度研究达到阶段超时上限（${input.timeoutMs}ms），已降级跳过并继续写作。`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  } finally {
    stageTimeout.cleanup();
    cleanupParent();
  }
}

export interface CouncilPerspectiveSpec {
  perspective: string;
  instruction: string;
}

const DEFAULT_COUNCIL_PERSPECTIVES: readonly CouncilPerspectiveSpec[] = [
  {
    perspective: '戏剧张力与节奏掌控',
    instruction:
      '聚焦本章戏剧冲突是否足够锐利、高信息差压迫感是否到位、推进与留白节奏是否张弛有度，直指平庸套路并给出可落笔的增强建议。',
  },
  {
    perspective: '人物心理与潜台词',
    instruction:
      '聚焦涉事角色在各自信息与创伤约束下的真实心理动机、潜台词反差、情绪递进与人设自洽（防 OOC、防降智、防模板化说教）。',
  },
  {
    perspective: '逻辑自洽与时间线线索',
    instruction:
      '聚焦前后伏笔、因果证据链、时间线顺序、空间可达性与角色认知隔离（防吃书、防全知泄密、保悬疑推理公平线索）。',
  },
];

/** Wave 8 P0-09：黄金前三章开篇专项会诊三席视角（取代查不存在前文的 continuity 视角）。 */
export const GOLDEN_OPENING_COUNCIL_PERSPECTIVES: readonly CouncilPerspectiveSpec[] = [
  {
    perspective: '开篇前 1000 字抓力与核心卖点首秀',
    instruction:
      '聚焦开篇前 1000 字能否迅速抛出切身危机/强悬念/高代入情境，核心卖点与预期钩子是否可视化落地（用事件与感官展示而非口号），以及章末留存钩是否够狠。',
  },
  {
    perspective: '防设定百科开场与信息投喂节奏',
    instruction:
      '严查是否存在「设定说明书式开局 / 大段背景科普 / 世界观独白灌水 / 慢热铺垫」，强制把世界规则与金手指代价融进主角动作、冲突与五感交互，做到边打边立世界观。',
  },
  {
    perspective: '具名人物预算控制（≤ 5 人）与主角立钩',
    instruction:
      '严查前 3 章出场具名人物是否超载（严控具名人物 ≤ 5 人，点名可降格为无名群演或职称代称的背景人物以防读者记忆过载），同时核查主角核心欲望、鲜明反差与即时行动动机是否立住。',
  },
];

export interface ChainPlotCouncilInput {
  topic: string;
  draftExcerpt?: string;
  instruction?: string;
  memberCount?: number;
  perspectives?: readonly CouncilPerspectiveSpec[];
  maxRounds?: number;
  timeoutMs?: number;
}

export interface ChainPlotCouncilOutcome {
  ok: boolean;
  resolution?: string;
  opinions?: CouncilMemberDigest[];
  budgetUsed: number;
  budgetLimit: number;
  budgetExhausted?: boolean;
  nestedConsultationRejected?: boolean;
  code?: string;
  error?: string;
}

export async function executeChainPlotCouncil(
  input: ChainPlotCouncilInput,
  ctx?: ChainConsultationContext,
  localAbort?: AbortSignal,
): Promise<ChainPlotCouncilOutcome> {
  const activeCtx = ctx ?? currentChainConsultationContext();
  if (!activeCtx) {
    return {
      ok: false,
      budgetUsed: 0,
      budgetLimit: DEFAULT_CHAIN_CONSULTATION_LIMITS.maxCouncilCalls,
      code: 'consultation_context_unavailable',
      error: '当前未处于写章链会诊上下文内，无法召开剧情议会。',
    };
  }
  if (activeCtx.consultDepth >= 1 || activeCtx.activeConsultationRole !== undefined) {
    return {
      ok: false,
      nestedConsultationRejected: true,
      budgetUsed: activeCtx.budget.councilCalls,
      budgetLimit: activeCtx.budget.maxCouncilCalls,
      code: 'nested_consultation_forbidden',
      error: `禁止会诊套娃（consultDepth=${activeCtx.consultDepth}）：链内子角色不可再次召开剧情议会或深度研究。`,
    };
  }
  const { signal: parentSignal, cleanup: cleanupParent } = combineAbortSignals(
    activeCtx.abort,
    localAbort,
  );
  const stageTimeout = createStageTimeoutSignal(parentSignal, input.timeoutMs);
  const effectiveMaxRounds = resolveEffectiveMaxRounds(activeCtx.budget.maxRounds, input.maxRounds);
  try {
    throwIfSignalAborted(parentSignal);
    if (activeCtx.budget.councilCalls >= activeCtx.budget.maxCouncilCalls) {
      return {
        ok: false,
        budgetExhausted: true,
        budgetUsed: activeCtx.budget.councilCalls,
        budgetLimit: activeCtx.budget.maxCouncilCalls,
        code: 'council_budget_exhausted',
        error: `本章剧情议会配额已用尽（${activeCtx.budget.councilCalls}/${activeCtx.budget.maxCouncilCalls}），请综合现有材料直接落笔/裁决。`,
      };
    }

    activeCtx.budget.councilCalls += 1;
    activeCtx.syncBudgetArtifact?.();

    const activePerspectives =
      input.perspectives && input.perspectives.length > 0
        ? input.perspectives
        : DEFAULT_COUNCIL_PERSPECTIVES;
    const targetMembers = Math.max(
      2,
      Math.min(
        input.memberCount ?? activeCtx.budget.maxCouncilMembers,
        activeCtx.budget.maxCouncilMembers,
        activePerspectives.length,
      ),
    );
    const specs = activePerspectives.slice(0, targetMembers);
    const modelOverrides = collectHeterogeneousModelOverrides(targetMembers);

    const topicWithContext = [
      input.topic.trim(),
      input.draftExcerpt?.trim()
        ? `\n【相关原文/场景切片】\n${input.draftExcerpt.trim().slice(0, 6000)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    const childCtx: ChainConsultationContext = {
      ...activeCtx,
      abort: stageTimeout.signal,
      consultDepth: activeCtx.consultDepth + 1,
      activeConsultationRole: CHAIN_COUNCIL_MEMBER_ROLE,
    };

    const settled = await withChainConsultationContext(childCtx, () =>
      Promise.allSettled(
        specs.map((spec, idx) => {
          const instruction = [
            spec.instruction,
            input.instruction?.trim() ?? '',
            `【链内静默只读纪律】仅可使用 6 个只读检索门面（最多 ${effectiveMaxRounds} 轮），严禁调用写工具、提问或再次派发会诊；直接按「方向/理由/展开」格式给出独立真实判断。`,
          ]
            .filter(Boolean)
            .join('\n');
          return raceWithAbort(
            activeCtx
              .runChildAgent({
                role: COUNCIL_MEMBER_ROLE,
                operationRole: CHAIN_COUNCIL_MEMBER_ROLE,
                chainConsultationMember: true,
                vars: buildCouncilMemberVars(topicWithContext, spec.perspective, instruction),
                allowedTools: CHAIN_COUNCIL_MEMBER_ALLOWED_TOOLS,
                maxRounds: effectiveMaxRounds,
                abort: stageTimeout.signal,
                ...(modelOverrides[idx] ? { modelOverride: modelOverrides[idx] } : {}),
                sceneTag: COUNCIL_SCENE_TAG,
              })
              .then((res) => parseCouncilMemberLines(spec.perspective, res.content, res.modelRef)),
            stageTimeout.signal,
          );
        }),
      ),
    );

    throwIfSignalAborted(parentSignal);
    const isTimeout = stageTimeout.didTimeout();
    const opinions: CouncilMemberDigest[] = [];
    let firstNonAbortError: unknown;
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        if (item.value.raw.trim().length > 0) opinions.push(item.value);
      } else {
        if (isAbortError(item.reason) && !isTimeout) throw item.reason;
        firstNonAbortError ??= item.reason;
      }
    }

    if (opinions.length === 0) {
      activeCtx.budget.councilCalls = Math.max(0, activeCtx.budget.councilCalls - 1);
      activeCtx.syncBudgetArtifact?.();
      if (isTimeout) {
        logger.warn(
          { episodeId: activeCtx.episodeId, timeoutMs: input.timeoutMs },
          'chain-consultation: chain-council-member hit stage wall-clock timeout; degrading non-fatal',
        );
      }
      return {
        ok: false,
        budgetUsed: activeCtx.budget.councilCalls,
        budgetLimit: activeCtx.budget.maxCouncilCalls,
        code: isTimeout ? 'council_timeout' : 'council_no_valid_opinions',
        error: isTimeout
          ? `剧情议会达到阶段超时上限（${input.timeoutMs}ms），已降级跳过并继续写作。`
          : firstNonAbortError instanceof Error
            ? firstNonAbortError.message
            : '议会成员均未返回有效意见。',
      };
    }
    if (isTimeout) {
      logger.warn(
        { episodeId: activeCtx.episodeId, timeoutMs: input.timeoutMs, opinions: opinions.length },
        'chain-consultation: chain-council-member partially timed out; keeping completed opinions',
      );
    }

    return {
      ok: true,
      opinions,
      resolution: synthesizePlotCouncilResolution(input.topic, opinions),
      budgetUsed: activeCtx.budget.councilCalls,
      budgetLimit: activeCtx.budget.maxCouncilCalls,
    };
  } catch (err) {
    activeCtx.budget.councilCalls = Math.max(0, activeCtx.budget.councilCalls - 1);
    activeCtx.syncBudgetArtifact?.();
    if (parentSignal.aborted || (isAbortError(err) && !stageTimeout.didTimeout())) throw err;
    const isTimeout = stageTimeout.didTimeout();
    logger.warn(
      {
        episodeId: activeCtx.episodeId,
        ...(isTimeout ? { timeoutMs: input.timeoutMs } : {}),
        err: err instanceof Error ? err.message : String(err),
      },
      isTimeout
        ? 'chain-consultation: chain-council-member hit stage wall-clock timeout; degrading non-fatal'
        : 'chain-consultation: chain-council-member degraded non-fatal failure',
    );
    return {
      ok: false,
      budgetUsed: activeCtx.budget.councilCalls,
      budgetLimit: activeCtx.budget.maxCouncilCalls,
      code: isTimeout ? 'council_timeout' : 'council_execution_failed',
      error: isTimeout
        ? `剧情议会达到阶段超时上限（${input.timeoutMs}ms），已降级跳过并继续写作。`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  } finally {
    stageTimeout.cleanup();
    cleanupParent();
  }
}

const GOLDEN_OPENING_REASON_RE = /^golden-opening-first-3(?:\(index=(\d+)\))?/;

export function detectGoldenOpeningConsultation(
  assessment: Pick<ChapterImportanceAssessment, 'reasons'>,
  episodeIndex?: number,
): { isGoldenOpening: boolean; episodeIndex?: number } {
  if (typeof episodeIndex === 'number' && episodeIndex >= 0 && episodeIndex <= 2) {
    return { isGoldenOpening: true, episodeIndex };
  }
  for (const reason of assessment.reasons) {
    const match = GOLDEN_OPENING_REASON_RE.exec(reason);
    if (match) {
      const parsedIdx = match[1] !== undefined ? Number(match[1]) : undefined;
      return {
        isGoldenOpening: true,
        ...(parsedIdx !== undefined && Number.isInteger(parsedIdx)
          ? { episodeIndex: parsedIdx }
          : {}),
      };
    }
  }
  return { isGoldenOpening: false };
}

export async function runPreWriteImportanceConsultation(args: {
  assessment: ChapterImportanceAssessment;
  episodeId: string;
  chapterTitle?: string;
  goal?: string;
  sceneSummary?: string;
  episodeIndex?: number;
  coreSellingPoint?: string;
  namedCharacterAuditSummary?: string;
  researchTimeoutMs?: number;
  councilTimeoutMs?: number;
  ctx: ChainConsultationContext;
}): Promise<string | null> {
  if (!args.assessment.autoTriggered) return null;
  const targetLabel = args.chapterTitle
    ? `${args.episodeId}（${args.chapterTitle}）`
    : args.episodeId;
  const triggerReasons = args.assessment.reasons.join('、');
  const goldenOpening = detectGoldenOpeningConsultation(args.assessment, args.episodeIndex);
  const researchCap = {
    maxRounds: PREWRITE_CONSULTATION_LIMITS.researchMaxRounds,
    timeoutMs: args.researchTimeoutMs ?? PREWRITE_CONSULTATION_LIMITS.researchTimeoutMs,
  };
  const councilCap = {
    maxRounds: PREWRITE_CONSULTATION_LIMITS.councilMaxRounds,
    timeoutMs: args.councilTimeoutMs ?? PREWRITE_CONSULTATION_LIMITS.councilTimeoutMs,
  };

  const researchContextLines = [
    args.goal ? `本章目标：${args.goal}` : '',
    args.coreSellingPoint ? `核心卖点：${args.coreSellingPoint}` : '',
    args.namedCharacterAuditSummary
      ? `前 3 章具名人物预算审计：${args.namedCharacterAuditSummary}`
      : '',
    args.sceneSummary ? `场次概览：${args.sceneSummary}` : '',
  ].filter(Boolean);

  const researchResult = goldenOpening.isGoldenOpening
    ? await executeChainDeepResearch(
        {
          question:
            goldenOpening.episodeIndex === 0
              ? `黄金前三章开篇专项查证（第 1 章 ${targetLabel}，命中信号：${triggerReasons}）：本章为全书开篇首章，尚无前文历史可查，严禁浪费轮次检索不存在的前文伏笔！请聚焦核查：① creative_brief 核心卖点与读者代入渴望是否清晰可视觉化；② 开篇锚点（opening_anchor）、主角 S 级人设钩与初始危机/金手指代价；③ 前三章计划出场的具名人物清单与数量（严控 ≤ 5 人预算，标出可降格为无名群演/职称代称的非核心角色）。`
              : `黄金前三章开篇专项查证（${targetLabel}，命中信号：${triggerReasons}）：请聚焦黄金前三章开篇立钩要素，严禁做长篇历史伏笔深挖！重点核查：① 核心卖点首秀与前 1000 字抓力落地依据；② 是否存在设定百科式灌水风险；③ 主角核心欲望与当前即时危机/金手指约束；④ 截至本章的累计具名人物数量是否严控在 ≤ 5 人预算内（仅需轻量对齐已写开篇章的即时衔接）。`,
          context: researchContextLines.join('\n'),
          constraints:
            '仅查 creative_brief、开篇大纲/集纲、主角与开篇出场人物卡及必要开篇设定；第 1 章禁止空查历史章节摘要或历史伏笔库。',
          focus: 'canon',
          ...researchCap,
        },
        args.ctx,
      )
    : await executeChainDeepResearch(
        {
          question: `写前深度查证高难/重要章 ${targetLabel}（触发等级=${args.assessment.level}，命中信号：${triggerReasons}）：请核查本章涉及的既有前文因果、关键人物过往承诺/认知隔离边界、未回收伏笔与核心设定约束。`,
          context: researchContextLines.join('\n'),
          focus: 'continuity',
          ...researchCap,
        },
        args.ctx,
      );

  const councilResult = goldenOpening.isGoldenOpening
    ? await executeChainPlotCouncil(
        {
          topic: `黄金前三章开篇专项会诊 · ${targetLabel}（等级：${args.assessment.level}；命中：${triggerReasons}）`,
          draftExcerpt: [
            args.goal ? `本章目标：${args.goal}` : '',
            args.coreSellingPoint ? `核心卖点：${args.coreSellingPoint}` : '',
            args.namedCharacterAuditSummary
              ? `具名人物预算审计：${args.namedCharacterAuditSummary}`
              : '',
            args.sceneSummary ? `场次规划：\n${args.sceneSummary}` : '',
            researchResult.ok && researchResult.memo
              ? `链内研究员开篇专项查证备忘：\n${researchResult.memo.slice(0, 3000)}`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          instruction:
            '按黄金前三章四维铁律给出可直接落笔的执行决议：① 开篇前 1000 字抓力与即时切身冲突；② 核心卖点首秀可视化（展示而非说教）；③ 防设定百科开场（拒绝大段世界观说明书）；④ 具名人物预算控制（前 3 章严控 ≤ 5 人，超标须明确给出降格为无名群演/职称代称的名单）及章末强留存钩。',
          perspectives: GOLDEN_OPENING_COUNCIL_PERSPECTIVES,
          ...councilCap,
        },
        args.ctx,
      )
    : await executeChainPlotCouncil(
        {
          topic: `高难/重要章 ${targetLabel} 写前联合导演会诊（等级：${args.assessment.level}；命中：${triggerReasons}）`,
          draftExcerpt: [
            args.goal ? `本章目标：${args.goal}` : '',
            args.sceneSummary ? `场次规划：\n${args.sceneSummary}` : '',
            researchResult.ok && researchResult.memo
              ? `链内研究员战前事实备忘：\n${researchResult.memo.slice(0, 3000)}`
              : '',
          ]
            .filter(Boolean)
            .join('\n\n'),
          instruction: '给出本章写作前必须守住的戏剧核心、心理潜台词与逻辑防坑执行要点。',
          ...councilCap,
        },
        args.ctx,
      );

  if (!researchResult.ok && !councilResult.ok) return null;

  const sections: string[] = [
    '【高难章战前导演执行决议】',
    `- 章节重要性评估：${args.assessment.level}（score=${args.assessment.score}；触发源=${triggerReasons}）`,
    ...(goldenOpening.isGoldenOpening
      ? [
          '- 会诊路由：黄金前三章开篇专项会诊（前 1000 字抓力 + 核心卖点首秀 + 防设定百科开场 + 具名人物 ≤ 5 预算控制）',
        ]
      : []),
  ];
  if (researchResult.ok && researchResult.memo) {
    sections.push(
      goldenOpening.isGoldenOpening ? '### 黄金开篇专项查证备忘' : '### 战前深度事实核查备忘',
      researchResult.memo.trim(),
    );
  }
  if (councilResult.ok && councilResult.resolution) {
    sections.push(
      goldenOpening.isGoldenOpening ? '### 黄金开篇专项议会决议' : '### 战前多视角议会决议',
      councilResult.resolution.trim(),
    );
  }
  return sections.join('\n\n');
}

export function buildChildAgentRunnerFromToolContext(
  ctx: ToolContext,
  overrideLeaderSessionId?: string,
): ChainConsultationContext['runChildAgent'] {
  const skillExecutor = ctx.skillExecutor;
  const targetSessionId = overrideLeaderSessionId ?? ctx.sessionId;
  return async (args) => {
    if (!skillExecutor?.runAgentWithExplicitSystem) {
      throw new Error('chain-consultation: skillExecutor.runAgentWithExplicitSystem unavailable');
    }
    const opts: ExplicitChildInvokeOptions = {
      abort: args.abort,
      spawnDepth: (ctx.spawnDepth ?? 0) + 1,
      allowedTools: [...args.allowedTools],
      maxRounds: args.maxRounds,
      ...(args.chainConsultationMember ? { chainConsultationMember: true } : {}),
      ...(args.modelOverride ? { modelOverride: args.modelOverride } : {}),
      ...(args.sceneTag ? { sceneTag: args.sceneTag } : {}),
      ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}),
    };
    const res = await skillExecutor.runAgentWithExplicitSystem(
      targetSessionId,
      args.role,
      args.vars,
      opts,
    );
    return {
      content: res.content,
      ...(res.resolvedModelRef ? { modelRef: res.resolvedModelRef } : {}),
    };
  };
}

const requestDeepResearchSchema = z.object({
  question: z
    .string()
    .min(1)
    .max(2000)
    .describe('需要链内研究员深挖的具体问题（前文伏笔因果、角色动机历史、悬疑细节或外部考据）'),
  context: z.string().max(4000).optional().describe('当前正在写/审的章节情境或卡点背景'),
  knownFacts: z.string().max(4000).optional().describe('已查到的事实或存在冲突的两版假设'),
  constraints: z.string().max(2000).optional().describe('视点隔离、时间边界或考据采信限制'),
  focus: z
    .enum(['canon', 'realia', 'continuity', 'psychology', 'suspense', 'general'])
    .optional()
    .describe('调查重点类型'),
});

const consultPlotCouncilSchema = z.object({
  topic: z
    .string()
    .min(1)
    .max(2000)
    .describe('需要剧情议会三视角联合会诊的高难冲突或拿不准的剧情分支'),
  draftExcerpt: z
    .string()
    .max(8000)
    .optional()
    .describe('相关场次大纲、前文线索或正文片段（供三席共同审视）'),
  instruction: z.string().max(2000).optional().describe('特别希望议会着重推敲的分歧或担忧'),
  memberCount: z
    .number()
    .int()
    .min(2)
    .max(3)
    .optional()
    .describe('参会席位数（2-3 席，默认 3 席）'),
});

function resolveOrSynthesizeConsultationContext(
  toolCtx: ToolContext,
): ChainConsultationContext | undefined {
  const existing = currentChainConsultationContext();
  if (existing) return existing;
  if (!toolCtx.skillExecutor?.runAgentWithExplicitSystem) return undefined;
  return {
    projectPath: toolCtx.projectPath,
    leaderSessionId: toolCtx.sessionId,
    episodeId: 'direct-consultation',
    abort: toolCtx.abort,
    consultDepth: 0,
    budget: createChainConsultationBudget(),
    runChildAgent: buildChildAgentRunnerFromToolContext(toolCtx),
  };
}

export const requestDeepResearchTool = defineTool({
  id: 'request_deep_research',
  description:
    'Run silent read-only deep research during chapter drafting when prior causality, cross-chapter foreshadowing, setting conflicts, or external factual references need verification. Dispatches a read-only researcher (up to 8 rounds, no author interruption) and returns a structured memo. Limited to 3 calls per chapter run with no nested consultations; returns a fallback notice instead of aborting if quota is exhausted.',
  parameters: requestDeepResearchSchema,
  async execute(params, ctx) {
    const activeCtx = resolveOrSynthesizeConsultationContext(ctx);
    const outcome = await executeChainDeepResearch(params, activeCtx, ctx.abort);
    return {
      title: 'request_deep_research',
      output: JSON.stringify(outcome),
      metadata: {
        ok: outcome.ok,
        ...(outcome.budgetExhausted ? { budgetExhausted: true } : {}),
        ...(outcome.nestedConsultationRejected ? { nestedConsultationRejected: true } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        budgetUsed: outcome.budgetUsed,
        budgetLimit: outcome.budgetLimit,
      },
    };
  },
});

export const consultPlotCouncilTool = defineTool({
  id: 'consult_plot_council',
  description:
    'Convene a silent 2-3 seat read-only plot council during chapter drafting (dramatic tension, character psychology/subtext, and timeline logic) for tricky character beats, multi-party confrontations, mystery mechanics, or high-stakes turning points. Limited to 2 calls per chapter run with no nested consultations; returns a fallback notice instead of aborting if quota is exhausted.',
  parameters: consultPlotCouncilSchema,
  async execute(params, ctx) {
    const activeCtx = resolveOrSynthesizeConsultationContext(ctx);
    const outcome = await executeChainPlotCouncil(params, activeCtx, ctx.abort);
    return {
      title: 'consult_plot_council',
      output: JSON.stringify(outcome),
      metadata: {
        ok: outcome.ok,
        ...(outcome.budgetExhausted ? { budgetExhausted: true } : {}),
        ...(outcome.nestedConsultationRejected ? { nestedConsultationRejected: true } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        budgetUsed: outcome.budgetUsed,
        budgetLimit: outcome.budgetLimit,
      },
    };
  },
});

export const chainConsultationTools = [requestDeepResearchTool, consultPlotCouncilTool] as const;
