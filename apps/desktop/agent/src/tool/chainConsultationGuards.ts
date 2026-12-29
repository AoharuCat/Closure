import { ALL_DEEP_INQUIRY_TOOL_IDS, type ModelRef } from '@closure/shared-contracts';
import { CHAIN_CONSULTATION_TOOL_IDS, classifyTool } from '../runtime/toolPolicy';
import type { ChapterImportanceAssessment } from './batch-signals';
import {
  PREWRITE_DIRECTOR_RESOLUTION_SCOPE_ARTIFACT_KEY,
  canonicalPrewriteProjectKey,
} from './prewriteScopeHelper';

export interface CouncilPerspectiveSpec {
  perspective: string;
  instruction: string;
}

export const DEFAULT_COUNCIL_PERSPECTIVES: readonly CouncilPerspectiveSpec[] = [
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

/** 黄金前三章开篇专项会诊三席视角（取代查不存在前文的 continuity 视角）。 */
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

/** Hard safety ceilings for in-chain consultation subagents (never exceeded even by callers or persisted budgets). */
export const CHAIN_CONSULTATION_HARD_CAPS = {
  researchMaxRounds: 8,
  councilMaxRounds: 2,
  maxTimeoutMs: 300_000,
} as const;

/** Mandatory default wall-clock timeouts when callers omit `timeoutMs`. */
export const CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS = {
  research: 180_000,
  council: 180_000,
} as const;

export type PrewriteConsultationPhaseLabel =
  'prewrite-consultation' | 'prewrite-director' | 'prewrite-research' | 'prewrite-council';

/** Independent wall-clock budgets per pre-write consultation stage (research and council each start a fresh timer). */
export const PREWRITE_CONSULTATION_LIMITS = {
  researchMaxRounds: 5,
  researchSoftWarnRound: 4,
  councilMaxRounds: 1,
  researchTimeoutMs: 180_000,
  councilTimeoutMs: 180_000,
} as const;

/** Tighter wall-clock and round budgets for post-write audit consultation (only on disputed block / explicit request). */
export const POSTWRITE_CONSULTATION_LIMITS = {
  researchMaxRounds: 6,
  councilMaxRounds: 2,
  researchTimeoutMs: 150_000,
  councilTimeoutMs: 150_000,
} as const;

function resolveEffectiveMaxRounds(
  budgetMaxRounds: number,
  requestedMaxRounds?: number,
  hardCap?: number,
): number {
  const safeBudget =
    typeof budgetMaxRounds === 'number' && Number.isInteger(budgetMaxRounds) && budgetMaxRounds >= 1
      ? budgetMaxRounds
      : CHAIN_CONSULTATION_HARD_CAPS.researchMaxRounds;
  let effective = safeBudget;
  if (
    typeof requestedMaxRounds === 'number' &&
    Number.isInteger(requestedMaxRounds) &&
    requestedMaxRounds >= 1
  ) {
    effective = Math.min(effective, requestedMaxRounds);
  }
  if (typeof hardCap === 'number' && Number.isInteger(hardCap) && hardCap >= 1) {
    effective = Math.min(effective, hardCap);
  }
  return Math.max(1, effective);
}

function resolveEffectiveStageTimeoutMs(
  requestedTimeoutMs: number | undefined,
  defaultTimeoutMs: number,
  maxTimeoutMs: number = CHAIN_CONSULTATION_HARD_CAPS.maxTimeoutMs,
): number {
  if (
    typeof requestedTimeoutMs === 'number' &&
    Number.isFinite(requestedTimeoutMs) &&
    requestedTimeoutMs > 0
  ) {
    return Math.max(1, Math.min(Math.floor(requestedTimeoutMs), maxTimeoutMs));
  }
  return Math.max(1, Math.min(Math.floor(defaultTimeoutMs), maxTimeoutMs));
}

export function buildCouncilMemberDisciplineNote(
  effectiveMaxRounds: number,
  zeroToolFastPath = false,
  hasResearchMemo = true,
): string {
  if (zeroToolFastPath) {
    return hasResearchMemo
      ? `【链内静默只读纪律】战前研究备忘与本章规划已完备，本轮启用零工具直出优先（0 工具 ${effectiveMaxRounds} 轮直出），禁止拉取额外查证工具、写工具、提问或再次派发会诊；请直接基于上方材料按「方向/理由/展开」格式给出独立真实判断。`
      : `【链内静默只读纪律】本轮已装配章节目标、大纲/场次规划与背景摘要，启用零工具直出优先（0 工具 ${effectiveMaxRounds} 轮直出），严禁拉取额外查证工具、写工具、提问或再次派发会诊；请直接基于上方已装配材料按「方向/理由/展开」格式给出独立真实判断（确有未核实处如实标注）。`;
  }
  return `【链内静默只读纪律】优先直接基于议题中已提供的研究备忘与本章规划/草案切片直出判断（零工具直出优先）；仅在确有关键事实缺口时最多补 1 轮并行查证（总计最多 ${effectiveMaxRounds} 轮，严禁多轮串行拉工具），严禁调用写工具、提问或再次派发会诊；直接按「方向/理由/展开」格式给出独立真实判断。`;
}

const PREWRITE_RESOLUTION_CACHE = new Map<string, string>();
const PREWRITE_RESOLUTION_CACHE_MAX = 16;

function prewriteCacheKey(args: {
  sessionId: string;
  projectPath: string;
  episodeId: string;
  sourceRevision: string;
  scopeFingerprint: string;
}): string {
  return `${args.sessionId}\0${canonicalPrewriteProjectKey(args.projectPath)}\0${args.episodeId}\0${args.sourceRevision}\0${args.scopeFingerprint}`;
}

export function setCachedPrewriteDirectorResolution(args: {
  sessionId: string;
  projectPath: string;
  episodeId: string;
  sourceRevision: string;
  scopeFingerprint: string;
  resolution: string;
}): void {
  const clean = args.resolution.trim();
  if (!clean || !args.scopeFingerprint.trim()) return;
  const key = prewriteCacheKey(args);
  if (PREWRITE_RESOLUTION_CACHE.has(key)) PREWRITE_RESOLUTION_CACHE.delete(key);
  PREWRITE_RESOLUTION_CACHE.set(key, clean);
  if (PREWRITE_RESOLUTION_CACHE.size > PREWRITE_RESOLUTION_CACHE_MAX) {
    const oldest = PREWRITE_RESOLUTION_CACHE.keys().next().value;
    if (oldest !== undefined) PREWRITE_RESOLUTION_CACHE.delete(oldest);
  }
}

export function attachPrewriteDirectorResolution(
  containers: readonly Record<string, unknown>[],
  resolution: string,
  artifactKey: string,
  scopeFingerprint?: string,
): void {
  for (const container of containers) {
    container[artifactKey] = resolution;
    if (scopeFingerprint) {
      container[PREWRITE_DIRECTOR_RESOLUTION_SCOPE_ARTIFACT_KEY] = scopeFingerprint;
    }
    for (const key of ['chapter_brief_input', 'chapter_brief'] as const) {
      const rec = container[key];
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) {
        (rec as Record<string, unknown>).directorPrewriteResolution = resolution;
      }
    }
  }
}

export function tryReuseCachedPrewriteDirectorResolution(args: {
  sessionId: string;
  projectPath: string;
  episodeId: string;
  sourceRevision: string;
  scopeFingerprint: string;
  targets: readonly Record<string, unknown>[];
  artifactKey: string;
}): boolean {
  if (!args.scopeFingerprint.trim()) return false;
  const cached = PREWRITE_RESOLUTION_CACHE.get(prewriteCacheKey(args));
  if (!cached) return false;
  attachPrewriteDirectorResolution(args.targets, cached, args.artifactKey, args.scopeFingerprint);
  return true;
}

export function throwIfSignalAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('chain consultation aborted', 'AbortError');
  }
}

export function resolveConsultationStageBudget(
  kind: 'research' | 'council',
  budgetMaxRounds: number,
  requestedMaxRounds?: number,
  requestedTimeoutMs?: number,
): { effectiveMaxRounds: number; effectiveTimeoutMs: number } {
  const hardCap =
    kind === 'research'
      ? CHAIN_CONSULTATION_HARD_CAPS.researchMaxRounds
      : CHAIN_CONSULTATION_HARD_CAPS.councilMaxRounds;
  const defaultTimeout =
    kind === 'research'
      ? CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research
      : CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.council;
  return {
    effectiveMaxRounds: resolveEffectiveMaxRounds(budgetMaxRounds, requestedMaxRounds, hardCap),
    effectiveTimeoutMs: resolveEffectiveStageTimeoutMs(requestedTimeoutMs, defaultTimeout),
  };
}

export function combineAbortSignals(
  a: AbortSignal,
  b?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!b || a === b) return { signal: a, cleanup: () => {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([a, b]), cleanup: () => {} };
  }
  const controller = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(src.reason);
  };
  if (a.aborted) {
    forward(a);
    return { signal: controller.signal, cleanup: () => {} };
  }
  if (b.aborted) {
    forward(b);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const onA = () => forward(a);
  const onB = () => forward(b);
  a.addEventListener('abort', onA, { once: true });
  b.addEventListener('abort', onB, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      a.removeEventListener('abort', onA);
      b.removeEventListener('abort', onB);
    },
  };
}

export function createStageTimeoutSignal(
  parentSignal: AbortSignal,
  timeoutMs?: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: parentSignal, didTimeout: () => false, cleanup: () => {} };
  }
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    if (!parentSignal.aborted) {
      timedOut = true;
      timeoutController.abort(new DOMException('pre-write consultation timed out', 'TimeoutError'));
    }
  }, Math.floor(timeoutMs));
  const combined = combineAbortSignals(parentSignal, timeoutController.signal);
  return {
    signal: combined.signal,
    didTimeout: () => timedOut && !parentSignal.aborted,
    cleanup: () => {
      clearTimeout(timer);
      combined.cleanup();
    },
  };
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException('chain consultation aborted', 'AbortError'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('chain consultation aborted', 'AbortError'),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface CouncilMemberDigest {
  perspective: string;
  direction?: string;
  reasoning?: string;
  elaboration?: string;
  raw: string;
  modelRef?: ModelRef;
}

export function parseCouncilMemberLines(
  perspective: string,
  raw: string,
  modelRef?: ModelRef,
): CouncilMemberDigest {
  const dirMatch = raw.match(/(?:^|\n)\s*方向[：:]\s*(.+)/);
  const reasonMatch = raw.match(
    /(?:^|\n)\s*理由[：:]\s*([^\n]+(?:\n(?!\s*(?:方向|展开)[：:])[^\n]+)*)/,
  );
  const elabMatch = raw.match(
    /(?:^|\n)\s*展开[：:]\s*([^\n]+(?:\n(?!\s*(?:方向|理由)[：:])[^\n]+)*)/,
  );
  return {
    perspective,
    ...(dirMatch?.[1]?.trim() ? { direction: dirMatch[1].trim() } : {}),
    ...(reasonMatch?.[1]?.trim() ? { reasoning: reasonMatch[1].trim() } : {}),
    ...(elabMatch?.[1]?.trim() ? { elaboration: elabMatch[1].trim() } : {}),
    raw: raw.trim(),
    ...(modelRef ? { modelRef } : {}),
  };
}

export function synthesizePlotCouncilResolution(
  topic: string,
  opinions: readonly CouncilMemberDigest[],
): string {
  const lines: string[] = [
    '《议会会诊决议》',
    `- 会诊议题：${topic.trim()}`,
    `- 参会席位：共 ${opinions.length} 席只读多视角联合会诊`,
    '',
  ];
  for (let i = 0; i < opinions.length; i++) {
    const op = opinions[i]!;
    const modelNote = op.modelRef ? `（${op.modelRef.modelId}）` : '';
    lines.push(`### 席位 ${i + 1} · ${op.perspective}${modelNote}`);
    if (op.direction) lines.push(`- 方向：${op.direction}`);
    if (op.reasoning) lines.push(`- 理由：${op.reasoning}`);
    if (op.elaboration) lines.push(`- 执行细节：${op.elaboration}`);
    if (!op.direction && !op.reasoning) {
      lines.push(`- 意见摘要：${op.raw.slice(0, 600)}`);
    }
    lines.push('');
  }
  const actionPoints = opinions
    .map((o, i) => `(${i + 1}) [${o.perspective}] ${o.direction ?? o.raw.slice(0, 140)}`)
    .join('；');
  lines.push(`- 综合执行收束：写作与终审须同时兼顾以上三视角关键锚点——${actionPoints}`);
  return lines.join('\n');
}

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

export function buildPrewriteFallbackSummary(
  episodeSummary: string | undefined,
  settingsContext: unknown,
): string | undefined {
  const parts = [
    episodeSummary?.trim() ? `本集梗概：${episodeSummary.trim()}` : '',
    typeof settingsContext === 'string' && settingsContext.trim()
      ? `设定摘要：${settingsContext.trim().slice(0, 1400)}`
      : '',
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function sanitizeConsultationChildTools(toolIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const id of toolIds) {
    if (
      !id ||
      seen.has(id) ||
      FORBIDDEN_CONSULTATION_CHILD_TOOLS.has(id) ||
      /^(?:dispatch_|deep_inquiry_|deep_reading_)/.test(id) ||
      classifyTool(id) !== 'read'
    ) {
      continue;
    }
    seen.add(id);
    clean.push(id);
  }
  return clean;
}
