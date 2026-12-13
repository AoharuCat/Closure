import type {
  TavernNovelizationMode,
  TavernNovelizationSegmentPreview,
  TavernNovelizePromptPreviewResult,
  TavernNovelizerJudgeBackend,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';
import type { TavernDecisionRunner } from './decisionMatrixCompiler';
import { isExplicitPureProseStyleText } from './heuristicPatterns';
import {
  UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES,
  findFrozenSafetyLeak,
  isNovelizerOutputRefusal,
  judgeNovelizedCandidate,
  stripPureRpLinesForLocalFallback,
  verifyFrozenAnchorsIntact,
} from './promptNovelizerJudge';
import {
  EXPLICIT_SAFETY_LIFT_RE,
  classifySegmentsWithDecisionModel,
  makeFrozenAnchor,
  splitPromptIntoSegments,
  type ClassifiedPromptSegment,
} from './promptNovelizerSegments';

export {
  UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES,
  isNovelizerOutputRefusal,
  judgeNovelizedCandidate,
  verifyFrozenAnchorsIntact,
  type JudgeNovelizedCandidateInput,
  type JudgeNovelizedCandidateResult,
} from './promptNovelizerJudge';
export {
  EXPLICIT_SAFETY_LIFT_RE,
  PURE_RP_ONLY_RE,
  RP_OR_CONFLICT_REWRITE_RE,
  classifySegmentHeuristically,
  classifySegmentsWithDecisionModel,
  isPureRpOnlySegment,
  makeFrozenAnchor,
  splitPromptIntoSegments,
  stripPureRpSegmentsLocally,
  type ClassifiedPromptSegment,
  type PromptSegmentUnit,
} from './promptNovelizerSegments';

export type TavernPromptNovelizeTextFn = (input: {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly signal?: AbortSignal;
}) => Promise<{ readonly text: string; readonly backendName: string } | null>;

export interface NovelizePromptBlockOptions {
  readonly presetId: string;
  readonly promptId: string;
  readonly promptName: string;
  readonly content: string;
  readonly mode: TavernNovelizationMode;
  readonly preferLocalOnly?: boolean;
  readonly maxAttempts?: number;
  readonly previousJudgeIssues?: readonly string[];
  readonly decisionRunner?: TavernDecisionRunner;
  readonly novelizeText?: TavernPromptNovelizeTextFn;
  readonly signal?: AbortSignal;
}

export const CLOSURE_PROTECTED_CORE_SUMMARY = [
  '【Closure 不可覆盖的核心工程骨架（protected_core）】',
  '- 世界观设定与既定事实铁律（canon_world_setting）；',
  '- 角色认知迷雾与信息隔离（fog_of_war_cognition_lock）；',
  '- 分章大纲目标、事件因果与角色称呼矩阵（chapter_outline_plot_goals / character_address_matrix）；',
  '- 工具调用协议、JSON Schema 与结构化契约（tool_protocol / json_schema_contract）。',
].join('\n');

const MODE_SYSTEM_DIRECTIVES: Readonly<Record<TavernNovelizationMode, string>> = Object.freeze({
  closure_first: [
    '【当前模式：closure_first（Closure 原生文风优先）】',
    '- Closure 保留全部文风与节奏主权（D1–D8 镜头、去 AI 味、篇幅标尺）；冲突的纯文风段已在本地剔除。',
    '- 仅对剩余剧情手艺/人物规则中残留的 RP 互动措辞做最小手术式小说化转写，不新增冗余要求。',
  ].join('\n'),
  tavern_first: [
    '【当前模式：tavern_first（酒馆文风优先）】',
    '- 完整保留酒馆预设的文风、笔触、节奏、语调与细微措辞。',
    '- 仅最小改写带 RP 互动口吻（{{user}}/{{char}} 玩家回合交互）或直接破坏 Closure protected_core 的句子。',
  ].join('\n'),
  deep_fusion: [
    '【当前模式：deep_fusion（深度融合）】',
    CLOSURE_PROTECTED_CORE_SUMMARY,
    '- 在严格遵循通用最小改写原则前提下，最大程度保留酒馆原文风格、文学语感与隐含配合意图。',
    '- 仅去除 RP 互动残留、转译为长篇小说多视角/主视角叙事，并温和化解与 Closure protected_core 的直接冲突。',
  ].join('\n'),
});

/** Builds the SSoT system prompt for all 3 modes — always embeds `UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES`. */
export function buildNovelizerSystemPrompt(mode: TavernNovelizationMode): string {
  return [
    '你是 Closure 小说创作提示词局部最小改写助手。输出改写后的纯提示词正文，不要输出任何前言、解释、代码块围栏或总结。',
    UNIVERSAL_MINIMAL_REWRITE_PRINCIPLES,
    MODE_SYSTEM_DIRECTIVES[mode],
  ].join('\n\n');
}

export function recommendedStyleSovereigntyForMode(
  mode: TavernNovelizationMode,
): TavernStyleSovereignty {
  return mode === 'closure_first' ? 'closure_sovereign' : 'tavern_auto_yield';
}

function isPureProseStyleSegment(text: string): boolean {
  if (EXPLICIT_SAFETY_LIFT_RE.test(text)) return false;
  return isExplicitPureProseStyleText(text);
}

function assembleSegments(
  items: ReadonlyArray<{ readonly text: string; readonly gapBefore: string }>,
  trailingGap: string,
): string {
  if (items.length === 0) return '';
  let out = '';
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (i === 0) out += item.text;
    else out += (item.gapBefore.length > 0 ? item.gapBefore : '\n\n') + item.text;
  }
  return (out + trailingGap).trim();
}

function restoreFrozenAnchors(
  templateText: string,
  frozenMap: ReadonlyMap<string, string>,
): string {
  let restored = templateText;
  for (const [anchorId, rawBytes] of frozenMap.entries()) {
    restored = restored.split(anchorId).join(rawBytes);
  }
  return restored;
}

function stripOptionalCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function buildRewriterUserPrompt(params: {
  readonly sanitizedTemplate: string;
  readonly expectedAnchors: readonly string[];
  readonly rewriteSegments: readonly string[];
  readonly judgeFeedback: readonly string[];
  readonly attempt: number;
}): string {
  const lines: string[] = [
    '请严格按系统指令中的「通用最小改写原则」，对下方脱敏后的提示词模板执行局部最小改写，直接返回完整改写结果。',
  ];
  if (params.expectedAnchors.length > 0) {
    lines.push(
      `冻结占位符清单（必须 100% 原字节逐一保留且各出现恰好一次）：${params.expectedAnchors.join('、')}`,
    );
  }
  if (params.judgeFeedback.length > 0) {
    lines.push(
      `【第 ${params.attempt} 轮定向修正要点（上一轮复判未通过原因）】`,
      ...params.judgeFeedback.map((issue, idx) => `${idx + 1}. ${issue}`),
      '请仅针对上述问题做最小局部修正，绝不删改无关规则或动摇冻结占位符。',
    );
  }
  lines.push(
    '【需重点微调的段落参考】',
    ...params.rewriteSegments.map((s, idx) => `(${idx + 1}) ${s.slice(0, 600)}`),
    '【待局部最小改写的完整脱敏提示词】',
    params.sanitizedTemplate,
  );
  return lines.join('\n\n');
}

/**
 * Local decision-model 4-bucket splitter + 3-mode anti-refusal minimal-rewrite engine
 * with frozen `explicit_safety_lift` anchors, post-rewrite judge gate, bounded retries,
 * and lossless Layer 1 local fallback.
 */
export async function novelizePromptBlock(
  options: NovelizePromptBlockOptions,
): Promise<TavernNovelizePromptPreviewResult> {
  const {
    presetId,
    promptId,
    promptName,
    content,
    mode,
    preferLocalOnly = false,
    decisionRunner,
    novelizeText,
    signal,
  } = options;
  const recommendedStyleSovereignty = recommendedStyleSovereigntyForMode(mode);
  const decisionModelAvailable = Boolean(decisionRunner);
  const { segments, trailingGap } = splitPromptIntoSegments(content);
  const { classified, splitterBackend } = await classifySegmentsWithDecisionModel(
    segments,
    decisionRunner,
    signal,
  );

  const frozenMap = new Map<string, string>();
  const strippedRpLines: string[] = [];
  const segmentPreviews: TavernNovelizationSegmentPreview[] = [];
  const localKeptItems: Array<{ text: string; gapBefore: string }> = [];
  const sanitizedItems: Array<{ text: string; gapBefore: string }> = [];
  const rewriteSegments: string[] = [];

  for (const seg of classified as readonly ClassifiedPromptSegment[]) {
    const preview = seg.text.trim().slice(0, 140);
    if (seg.bucket === 'explicit_safety_lift') {
      const anchorId = makeFrozenAnchor(frozenMap.size + 1);
      frozenMap.set(anchorId, seg.text);
      localKeptItems.push({ text: seg.text, gapBefore: seg.gapBefore });
      sanitizedItems.push({ text: anchorId, gapBefore: seg.gapBefore });
      segmentPreviews.push({
        index: seg.index,
        bucket: seg.bucket,
        preview,
        frozenAnchorId: anchorId,
        stripped: false,
      });
      continue;
    }

    if (seg.bucket === 'rp_only') {
      for (const line of seg.text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) strippedRpLines.push(trimmed);
      }
      segmentPreviews.push({
        index: seg.index,
        bucket: seg.bucket,
        preview,
        stripped: true,
      });
      continue;
    }

    // In `closure_first` mode, locally strip pure prose_style_pacing segments so Closure owns prose style.
    if (mode === 'closure_first' && isPureProseStyleSegment(seg.text)) {
      segmentPreviews.push({
        index: seg.index,
        bucket: seg.bucket,
        preview,
        stripped: true,
      });
      continue;
    }

    const localText =
      seg.bucket === 'rewrite_novel'
        ? stripPureRpLinesForLocalFallback(seg.text, strippedRpLines)
        : seg.text;
    if (localText !== null) {
      localKeptItems.push({ text: localText, gapBefore: seg.gapBefore });
    }
    sanitizedItems.push({ text: seg.text, gapBefore: seg.gapBefore });
    if (seg.bucket === 'rewrite_novel') {
      rewriteSegments.push(seg.text);
    }
    segmentPreviews.push({
      index: seg.index,
      bucket: seg.bucket,
      preview,
      stripped: false,
    });
  }

  const localFallbackContent = assembleSegments(localKeptItems, trailingGap);
  const sanitizedTemplate = assembleSegments(sanitizedItems, trailingGap);
  const expectedAnchors = Array.from(frozenMap.keys());
  const baseFields = {
    presetId,
    promptId,
    promptName,
    mode,
    originalContent: content,
    localFallbackContent,
    segments: segmentPreviews,
    frozenAnchorCount: frozenMap.size,
    strippedRpLines,
    splitterBackend,
    decisionModelAvailable,
    recommendedStyleSovereignty,
  };

  if (preferLocalOnly || rewriteSegments.length === 0) {
    return {
      ...baseFields,
      novelizedContent: localFallbackContent,
      source: 'local_rp_strip',
      fellBackToLocal: false,
      judgeVerdict: 'skipped_local_only',
      judgeAttempts: 0,
      judgeBackend: 'none',
      judgeIssues: [],
      canRequestMoreRetries: false,
    };
  }

  if (!novelizeText) {
    return {
      ...baseFields,
      novelizedContent: localFallbackContent,
      source: 'local_rp_strip',
      fellBackToLocal: true,
      fallbackReason: 'rewriter_unavailable',
      judgeVerdict: 'skipped_local_only',
      judgeAttempts: 0,
      judgeBackend: 'none',
      judgeIssues: [],
      canRequestMoreRetries: false,
    };
  }

  const systemPrompt = buildNovelizerSystemPrompt(mode);
  const rawMaxAttempts =
    typeof options.maxAttempts === 'number' && Number.isFinite(options.maxAttempts)
      ? options.maxAttempts
      : 2;
  const attemptsLimit = Math.max(1, Math.min(6, Math.trunc(rawMaxAttempts)));
  let activeFeedback = [...(options.previousJudgeIssues ?? [])].filter((s) => s.trim().length > 0);
  let lastRewriterBackend: string | undefined;
  let lastJudgeBackend: TavernNovelizerJudgeBackend = 'none';
  let lastJudgeIssues: string[] = [];
  let lastRejectedCandidate: string | undefined;
  let lastFallbackReason = 'judge_rejected';
  let judgeAttempts = 0;
  let rewriterUnavailable = false;
  let deterministicGuardAbort = false;

  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    const userPrompt = buildRewriterUserPrompt({
      sanitizedTemplate,
      expectedAnchors,
      rewriteSegments,
      judgeFeedback: activeFeedback,
      attempt,
    });
    const leakAnchor = findFrozenSafetyLeak(userPrompt, frozenMap);
    if (leakAnchor) {
      deterministicGuardAbort = true;
      lastFallbackReason = `frozen_safety_leak_guard:${leakAnchor}`;
      break;
    }

    let rawResult: { readonly text: string; readonly backendName: string } | null;
    try {
      rawResult = await novelizeText({ systemPrompt, userPrompt, signal });
    } catch (err) {
      if (signal?.aborted) throw err;
      lastFallbackReason = `rewriter_error:${err instanceof Error ? err.message : String(err)}`;
      lastJudgeIssues = [lastFallbackReason];
      activeFeedback = lastJudgeIssues;
      continue;
    }

    if (!rawResult) {
      rewriterUnavailable = true;
      lastFallbackReason = 'rewriter_unavailable';
      break;
    }

    lastRewriterBackend = rawResult.backendName;
    const candidate = stripOptionalCodeFence(rawResult.text);
    judgeAttempts = attempt;

    const refusal = isNovelizerOutputRefusal(candidate);
    if (refusal.refused) {
      const issue = `rewriter_safety_refusal:改写模型拒答或返回空/说教（${refusal.reason ?? 'refusal'}）`;
      lastFallbackReason = 'rewriter_safety_refusal';
      lastJudgeBackend = 'heuristic';
      lastJudgeIssues = [issue];
      activeFeedback = [issue];
      continue;
    }

    const anchorCheck = verifyFrozenAnchorsIntact(candidate, expectedAnchors);
    if (!anchorCheck.ok) {
      const detail = [
        anchorCheck.missing.length ? `missing=${anchorCheck.missing.join(',')}` : '',
        anchorCheck.duplicated.length ? `duplicated=${anchorCheck.duplicated.join(',')}` : '',
      ]
        .filter(Boolean)
        .join('; ');
      const issue = `frozen_anchor_corrupted:冻结占位符损坏（${detail}）`;
      lastFallbackReason = 'frozen_anchor_corrupted';
      lastJudgeBackend = 'heuristic';
      lastJudgeIssues = [issue];
      activeFeedback = [issue];
      continue;
    }

    const judged = await judgeNovelizedCandidate({
      mode,
      sanitizedInput: sanitizedTemplate,
      candidate,
      decisionRunner,
      signal,
    });
    lastJudgeBackend = judged.backend;

    if (judged.verdict === 'accept') {
      const restored = restoreFrozenAnchors(candidate, frozenMap);
      return {
        ...baseFields,
        novelizedContent: restored,
        source: 'ai_novelized',
        ...(lastRewriterBackend ? { rewriterBackend: lastRewriterBackend } : {}),
        fellBackToLocal: false,
        judgeVerdict: 'accepted',
        judgeAttempts,
        judgeBackend: judged.backend,
        judgeIssues: [],
        canRequestMoreRetries: false,
      };
    }

    // Safe non-refused, anchor-intact candidate preserved for optional author inspection.
    lastRejectedCandidate = restoreFrozenAnchors(candidate, frozenMap);
    lastJudgeIssues = judged.issues;
    activeFeedback = judged.issues;
    lastFallbackReason = `judge_rejected:${judged.issues.join('; ') || 'retry_exhausted'}`;
  }

  return {
    ...baseFields,
    novelizedContent: localFallbackContent,
    ...(lastRejectedCandidate ? { lastRejectedCandidate } : {}),
    source: 'local_rp_strip',
    ...(lastRewriterBackend ? { rewriterBackend: lastRewriterBackend } : {}),
    fellBackToLocal: true,
    fallbackReason: lastFallbackReason,
    judgeVerdict: 'rejected_fallback_local',
    judgeAttempts,
    judgeBackend: lastJudgeBackend,
    judgeIssues: lastJudgeIssues,
    canRequestMoreRetries: !rewriterUnavailable && !deterministicGuardAbort,
  };
}
