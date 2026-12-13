import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  buildSelectionAnchor,
  formatWorldSimulationSheetForRevision,
  REVIEW_ATTRIBUTION_VALUES,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type EscalateFinding,
  type GenerateFallbackEntry,
  type ReusableAgentNodeContract,
  type RevisionIntent,
  type RevisionScope,
  type SelectionAnchor,
  type ThinkingControl,
  type WorldSimulationSheet,
} from '@closure/shared-contracts';
import { parseRevisionIntent } from '@closure/shared-contracts/agent-tools';
import { isAbortError, type GenerateFn, type LlmNodeDeps } from './llm-node';
import { readRevisionIntent, resolveWriterChapterRulesFromRun } from './chapter-nodes';
import { artifactAsRecord, resolveEpisodeId, scalarOf } from './nodeArtifactHelpers';
import { loadAgentPrompt } from '../prompt/agentPrompt';
import { renderTemplate } from '../prompt/template';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { registry } from '../tool/registry';
import { sanitizeOutputForNativeReadContext } from '../tool/unified-retrieval';
import { executeChainToolCall } from '../gateway';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { logger } from '../logger';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import type { GenerationDelta } from '../provider/ipc-provider';
import type {
  SessionMessage,
  ToolCallResult,
  ToolContext,
  ToolDefinition,
  ToolResult,
} from '../types';
import {
  clearConsumedEphemeralRevisionNoteSync,
  compileConditionalFeedbackFromRun,
  compileRevisionPolishRules,
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
  resolveWholeChapterReshapeDirective,
} from '../writing-rules';
import { compileSovereignAntiAiWorkshopBlock } from '../runtime/storyContextCompiler';
import { readTavernSovereigntyFromArtifacts } from '../runtime/tavernSovereignty';
import {
  applyQualityRevisionPatches,
  extractUniqueDialogueQuotes,
  freezeQualityRevisionPlan,
  type QualityRevisionApplyResult,
  type QualityRevisionPlan,
} from './protectedQuotesRevision';
import {
  annotateParagraphsForSurgicalRewrite,
  applySurgicalParagraphRewrites,
  buildSurgicalRewriteRequest,
  type SurgicalRewriteApplyResult,
} from './paragraphSurgicalRewrite';
import type { QualityReviewArtifact } from './anchorQualityReview';
import { extractJson } from './extract-json';
import { resolveRunAllowAdult } from './epistemicWorldPatchFallback';

export const REVISION_OPTIMIZER_ALLOWED_TOOLS: readonly string[] = [...UNIFIED_RETRIEVAL_TOOL_IDS];
const MAX_OPTIMIZER_PARSE_ATTEMPTS = 2;
export const MAX_IN_CHAIN_READONLY_TOOL_ROUNDS = 6;

export interface InChainReadonlyLoopRequest {
  nodeId: string;
  childRole: string;
  systemPrompt: string;
  messages: readonly SessionMessage[];
  tools: readonly ToolDefinition[];
  abortSignal: AbortSignal;
  modelRef?: { keyId: string; modelId: string };
  thinking?: ThinkingControl;
  fallbacks?: GenerateFallbackEntry[];
  onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
  maxRounds?: number;
}

export type InChainReadonlyLoopRunner = (
  req: InChainReadonlyLoopRequest,
) => Promise<{ content: string }>;

const inChainReadonlyLoopStorage = new AsyncLocalStorage<InChainReadonlyLoopRunner>();

export function runWithInChainReadonlyLoopRunner<T>(
  runner: InChainReadonlyLoopRunner,
  fn: () => Promise<T>,
): Promise<T> {
  return inChainReadonlyLoopStorage.run(runner, fn);
}

export function currentInChainReadonlyLoopRunner(): InChainReadonlyLoopRunner | undefined {
  return inChainReadonlyLoopStorage.getStore();
}

export async function runBoundedInChainReadonlyToolLoop(params: {
  nodeId: string;
  childRole: string;
  projectPath: string;
  artifacts: Record<string, unknown>;
  allowedToolIds: readonly string[];
  messages: SessionMessage[];
  system: string;
  generate: GenerateFn;
  abortSignal: AbortSignal;
  genOpts: Parameters<GenerateFn>[4];
  maxToolRounds?: number;
}): Promise<{ content: string }> {
  const {
    nodeId,
    childRole,
    projectPath,
    artifacts,
    allowedToolIds,
    messages,
    system,
    generate,
    abortSignal,
    genOpts,
    maxToolRounds = MAX_IN_CHAIN_READONLY_TOOL_ROUNDS,
  } = params;

  const throwIfAborted = (): void => {
    if (!abortSignal?.aborted) return;
    const err = new Error(`${nodeId}: readonly tool loop aborted`);
    err.name = 'AbortError';
    throw err;
  };
  throwIfAborted();

  const readonlyTools: ToolDefinition[] = allowedToolIds
    .map((id) => registry.getPublic(id))
    .filter((t): t is ToolDefinition => Boolean(t));
  const allowedSet = new Set(allowedToolIds);
  const chapterOp = currentNativeChapterOperation();
  const hasActiveNativeChapterOp = Boolean(chapterOp);
  const nativeLoopRunner = currentInChainReadonlyLoopRunner();

  // Production PiDurable Chapter Chain: execute multi-turn child loop via NativeChapterOperation.child(childRole)
  // when the root chapter operation ref is already bound (`chapterOp.operation !== undefined`).
  if (chapterOp?.operation !== undefined && nativeLoopRunner && readonlyTools.length > 0) {
    return nativeLoopRunner({
      nodeId,
      childRole,
      systemPrompt: system,
      messages,
      tools: readonlyTools,
      abortSignal,
      modelRef: genOpts?.modelRef,
      thinking: genOpts?.thinking,
      fallbacks: genOpts?.fallbacks,
      maxRounds: maxToolRounds,
      ...(genOpts?.onDelta
        ? {
            onDelta: (d) => genOpts.onDelta!({ type: d.channel, delta: d.delta }),
          }
        : {}),
    });
  }

  const maxRounds = Math.max(0, Math.floor(maxToolRounds));
  for (let toolRounds = 0; toolRounds <= maxRounds; toolRounds += 1) {
    throwIfAborted();
    // When NativeChapterOperation is active without a bound root or child loop runner (e.g. root admission call or minimal one-shot stub),
    // pass tools=[] so operation.generate never rejects with one-shot-tools.
    const isFinalNoToolRound = toolRounds >= maxRounds;
    const toolsThisRound = !hasActiveNativeChapterOp && !isFinalNoToolRound ? readonlyTools : [];
    const result = await generate(messages, system, toolsThisRound, abortSignal, genOpts);
    if (!result.toolCalls || result.toolCalls.length === 0) {
      return { content: result.content };
    }
    if (isFinalNoToolRound) {
      throw new Error(
        `${nodeId}: readonly tool loop reached maxToolRounds (${maxRounds}) and model still emitted toolCalls in final no-tool round`,
      );
    }
    messages.push({
      id: randomUUID(),
      role: 'assistant',
      content: result.content,
      toolCalls: result.toolCalls,
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      createdAt: Date.now(),
    });

    const activeOp = currentNativeChapterOperation();
    let opScope:
      | ReturnType<NonNullable<ReturnType<typeof currentNativeChapterOperation>>['readToolContext']>
      | undefined;
    if (activeOp?.projectPath === projectPath) {
      try {
        opScope = activeOp.readToolContext();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          msg !== 'read-context-chain-cancellation-unavailable' &&
          msg !== 'read-context-chain-unavailable' &&
          msg !== 'read-context-chain-original-unavailable'
        ) {
          throw err;
        }
      }
    }
    const artifactReadCtx = artifacts['read_context'] as ToolContext['readContext'] | undefined;
    const effectiveReadContext = opScope?.readContext ?? activeOp?.readContext ?? artifactReadCtx;
    const effectiveTurnRef =
      opScope?.nativeTurnReference ??
      (artifacts['native_turn_reference'] as ToolContext['nativeTurnReference'] | undefined);

    const toolResults: ToolCallResult[] = [];
    for (const call of result.toolCalls) {
      throwIfAborted();
      const tool = allowedSet.has(call.name) ? registry.getPublic(call.name) : undefined;
      if (!tool) {
        toolResults.push({
          toolCallId: call.id,
          toolName: call.name,
          output: `工具 "${call.name}" 不在 ${nodeId} 只读白名单或未注册，已拒绝执行。`,
          metadata: { ok: false, reason: 'tool-not-allowed' },
        });
        continue;
      }
      let parsedArgs: unknown = {};
      try {
        parsedArgs = call.arguments ? JSON.parse(call.arguments) : {};
      } catch {
        toolResults.push({
          toolCallId: call.id,
          toolName: call.name,
          output: `参数 JSON 解析失败: ${call.arguments}`,
          metadata: { ok: false, reason: 'invalid-tool-arguments' },
        });
        continue;
      }
      const callCtx: ToolContext = {
        sessionId: opScope?.sessionId ?? '',
        projectPath,
        ...(effectiveReadContext ? { readContext: effectiveReadContext } : {}),
        ...(effectiveTurnRef ? { nativeTurnReference: effectiveTurnRef } : {}),
        abort: opScope ? AbortSignal.any([opScope.abort, abortSignal]) : abortSignal,
      };
      try {
        const res: ToolResult = await executeChainToolCall({
          tool,
          toolId: call.name,
          params: parsedArgs,
          ctx: callCtx,
        });
        const cleanOutput = sanitizeOutputForNativeReadContext(res.output, effectiveReadContext);
        toolResults.push({
          toolCallId: call.id,
          toolName: call.name,
          output: cleanOutput,
          ...(res.metadata ? { metadata: res.metadata } : {}),
        });
      } catch (err) {
        if (isAbortError(err) || abortSignal?.aborted) throw err;
        toolResults.push({
          toolCallId: call.id,
          toolName: call.name,
          output: err instanceof Error ? err.message : String(err),
          metadata: { ok: false, reason: 'tool-execution-failed' },
        });
      }
    }
    messages.push({
      id: randomUUID(),
      role: 'tool',
      content: '',
      toolResults,
      createdAt: Date.now(),
    });
    if (toolRounds + 1 >= maxRounds) {
      messages.push({
        id: randomUUID(),
        role: 'user',
        content: '只读查证回合已达上限，请停止调用工具并直接输出最终符合契约的纯 JSON 对象。',
        createdAt: Date.now(),
      });
    }
  }
  throw new Error(`${nodeId}: readonly tool loop exhausted maxToolRounds (${maxRounds})`);
}

/** revision_intent artifact key（与 redo 注入路径同 key——chainRunner 视角同源）。 */
export const REVISION_INTENT_KEY = 'revision_intent';
/** optimizer_failed 信号 artifact key（W1a route 消费：编译失败 → 升级 escalate）。 */
export const OPTIMIZER_FAILED_KEY = 'optimizer_failed';

/** Signal artifact when revision-optimizer fails; never silently clears prior revision_intent. */
export interface OptimizerFailedSignal {
  optimizer_failed: true;
  nodeId: string;
  message: string;
}

/** artifact 是否 optimizer_failed 信号（W1a/W1d 判据 + 测试用机械判定）。 */
export function isOptimizerFailedSignal(artifact: unknown): artifact is OptimizerFailedSignal {
  return (
    Boolean(artifact) &&
    typeof artifact === 'object' &&
    (artifact as { optimizer_failed?: unknown }).optimizer_failed === true
  );
}

const REVISION_OPTIMIZER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'revision-optimizer-node',
  displayName: 'Revision Optimizer Node',
  inputSchemaName: 'revisionOptimizerInput',
  outputSchemaName: 'revisionIntentSchema',
  requiredArtifactKeys: [],
  // may-produce（mirror revision_guard 声明惯例，非「每次都写」）：编译成功 → 'revision_intent'；
  // no-op 直通 → 'revision_intent'（透传/标记）；编译失败 → 'optimizer_failed'。
  producedArtifactKeys: [REVISION_INTENT_KEY, OPTIMIZER_FAILED_KEY],
  sideEffects: ['call_model'],
};

// ── helpers（mirror chapter-nodes / world-extractor 本地小件惯例）──

/**
 * revision_intent 是否外部预置（no-op 判据 2）：合法 RevisionIntent shape 且 rationale.source ≠
 * 'audit-finding'。本节点自产恒 'audit-finding'（parseOutput 机械盖戳），故 source 判别 = 「自己上圈
 * 产物」vs「终稿/裁决 redo 注入」（W0-6 落点建议原文）。
 */
function isExternallyPlacedIntent(raw: unknown): boolean {
  const intent = readRevisionIntent(raw);
  return intent !== undefined && intent.rationale.source !== 'audit-finding';
}

/** auditFindings 控量上限（mirror chainRunner extractEscalateFindings cap 8——防编译 prompt 爆）。 */
const MAX_AUDIT_FINDINGS = 8;
/** 单轮自动修订最多批处理的不重叠定位点数（P2-2）。 */
const MAX_BATCH_REVISION_POINTS = 3;

const QUOTE_PUNCT_SRC = '，。：；？！（）【】《》、·—－–―“”‘’「」『』';
const QUOTE_PUNCT_DST = ',.:;?!()[]<>,.----""\'\'""""';
const QUOTE_PUNCT_ALIAS: Record<string, string> = Object.fromEntries(
  Array.from(QUOTE_PUNCT_SRC).map((ch, idx) => [ch, QUOTE_PUNCT_DST[idx]!]),
);

function normalizeQuoteWithMap(text: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  let lastWasDash = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    const code = ch.charCodeAt(0);
    let mapped = ch;
    if (code >= 0xff01 && code <= 0xff5e) {
      mapped = String.fromCharCode(code - 0xfee0);
    } else if (QUOTE_PUNCT_ALIAS[ch] !== undefined) {
      mapped = QUOTE_PUNCT_ALIAS[ch]!;
    }
    if (mapped === '-') {
      if (lastWasDash) continue;
      lastWasDash = true;
    } else {
      lastWasDash = false;
    }
    norm += mapped;
    map.push(i);
  }
  return { norm, map };
}

interface LocatedRevisionBatch {
  anchor: SelectionAnchor;
  passage: string;
  findings: EscalateFinding[];
}

function locateSingleFindingSpan(
  draftText: string,
  draftNormalized: { norm: string; map: number[] },
  quote: string,
): { from: number; to: number } | undefined {
  if (quote.trim().length < 2) return undefined;
  let rawFrom = draftText.indexOf(quote);
  let rawEnd = rawFrom >= 0 ? rawFrom + quote.length : -1;
  if (rawFrom < 0) {
    const qNorm = normalizeQuoteWithMap(quote).norm;
    if (qNorm.length < 2) return undefined;
    const normIdx = draftNormalized.norm.indexOf(qNorm);
    if (normIdx < 0) return undefined;
    rawFrom = draftNormalized.map[normIdx]!;
    rawEnd = draftNormalized.map[normIdx + qNorm.length - 1]! + 1;
  }
  const from = draftText.lastIndexOf('\n', rawFrom) + 1;
  const nlAfter = draftText.indexOf('\n', Math.max(rawFrom, rawEnd - 1));
  const to = nlAfter === -1 ? draftText.length : nlAfter;
  if (draftText.slice(from, to).trim().length === 0) return undefined;
  return { from, to };
}

/** draft.initial.text 读取（CR-20 空稿守卫 + CR-4 机械定位共用）。 */
function draftTextOf(run: RunSnapshot): string {
  return scalarOf(artifactAsRecord(run, 'draft.initial')?.text);
}

/** Mechanically locate contiguous audit finding spans in draft.initial.text. */
function locateAuditFindingPassage(run: RunSnapshot): LocatedRevisionBatch | undefined {
  const draftText = draftTextOf(run);
  if (!draftText) return undefined;
  const draftNormalized = normalizeQuoteWithMap(draftText);
  const locatedItems: Array<{ span: { from: number; to: number }; finding: EscalateFinding }> = [];
  for (const finding of projectAuditFindings(run.artifacts['review.latest'])) {
    const span = locateSingleFindingSpan(draftText, draftNormalized, finding.quote);
    if (!span) continue;
    const overlaps = locatedItems.some(
      (existing) => !(span.to <= existing.span.from || span.from >= existing.span.to),
    );
    if (overlaps) continue;
    locatedItems.push({ span, finding });
  }
  if (locatedItems.length === 0) return undefined;

  // Prefer the first blocking finding as primary anchor; merge only contiguous adjacent spans
  // (whitespace/newline gap only) and never bridge unrelated intervening prose paragraphs.
  const primary =
    locatedItems.find((item) => item.finding.severity === 'block') ?? locatedItems[0]!;
  let clusterFrom = primary.span.from;
  let clusterTo = primary.span.to;
  const selectedFindings: EscalateFinding[] = [primary.finding];
  const used = new Set([primary]);

  let expanded = true;
  while (expanded && selectedFindings.length < MAX_BATCH_REVISION_POINTS) {
    expanded = false;
    for (const candidate of locatedItems) {
      if (used.has(candidate)) continue;
      const isAdjacentAfter =
        candidate.span.from >= clusterTo &&
        draftText.slice(clusterTo, candidate.span.from).trim().length === 0;
      const isAdjacentBefore =
        candidate.span.to <= clusterFrom &&
        draftText.slice(candidate.span.to, clusterFrom).trim().length === 0;
      if (!isAdjacentAfter && !isAdjacentBefore) continue;
      clusterFrom = Math.min(clusterFrom, candidate.span.from);
      clusterTo = Math.max(clusterTo, candidate.span.to);
      selectedFindings.push(candidate.finding);
      used.add(candidate);
      expanded = true;
      break;
    }
  }

  const passage = draftText.slice(clusterFrom, clusterTo);
  if (passage.trim().length === 0) return undefined;
  return {
    anchor: buildSelectionAnchor(draftText, passage, clusterFrom, clusterTo),
    passage,
    findings: selectedFindings,
  };
}

/** Project actionable block/warn findings from review.latest (capped at MAX_AUDIT_FINDINGS). */
function projectAuditFindings(reviewArt: unknown): EscalateFinding[] {
  if (!reviewArt || typeof reviewArt !== 'object') return [];
  const review = reviewArt as { dimensions?: unknown };
  if (!Array.isArray(review.dimensions)) return [];
  const findings: EscalateFinding[] = [];
  for (const dim of review.dimensions) {
    if (!dim || typeof dim !== 'object') continue;
    const d = dim as { findings?: unknown };
    if (!Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      if (!f || typeof f !== 'object') continue;
      const finding = f as Record<string, unknown>;
      const severity = finding.severity;
      if (severity !== 'block' && severity !== 'warn') continue; // drop info 噪声
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      const location = typeof finding.location === 'string' ? finding.location : '';
      const explanation = typeof finding.explanation === 'string' ? finding.explanation : '';
      if (!quote || !location || !explanation) continue; // grounding 硬要求（mirror CR-Edge-6）
      if (findings.length >= MAX_AUDIT_FINDINGS) return findings;
      const attribution = REVIEW_ATTRIBUTION_VALUES.find((v) => v === finding.attribution);
      findings.push({
        severity,
        quote,
        location,
        explanation,
        ...(typeof finding.subClass === 'string' ? { subClass: finding.subClass } : {}),
        ...(attribution !== undefined ? { attribution } : {}),
      });
    }
  }
  return findings;
}

// 节点工厂

function resolveRevisionScopeFromRun(run: RunSnapshot): RevisionScope {
  const fromIntent = readRevisionIntent(run.artifacts['revision_intent'])?.revisionScope;
  const fromArtifact = run.artifacts['revision_scope'];
  const fromBriefInput = artifactAsRecord(run, 'chapter_brief_input')?.revisionScope;
  return fromIntent === 'whole_chapter_reshape' ||
    fromArtifact === 'whole_chapter_reshape' ||
    fromBriefInput === 'whole_chapter_reshape'
    ? 'whole_chapter_reshape'
    : 'surgical';
}

/** In-chain revision-optimizer node factory. */
export function createRevisionOptimizerNode(deps: LlmNodeDeps): AgentNode {
  const { generate, modelRef, thinking, signal, fallbacks, taskType, onDelta } = deps;

  const shouldSkip = (run: RunSnapshot): boolean =>
    !run.artifacts['review.latest'] ||
    isExternallyPlacedIntent(run.artifacts['revision_intent']) ||
    draftTextOf(run).trim().length === 0;

  const skipResult = (run: RunSnapshot): NodeResult => {
    const existing = readRevisionIntent(run.artifacts['revision_intent']);
    if (existing) {
      // 外部预置（终稿/裁决 redo 注入）原样透传——同值回写（identity），不编译不稀释（M2）。
      return { stateKey: REVISION_INTENT_KEY, artifact: existing };
    }
    return {
      stateKey: REVISION_INTENT_KEY,
      artifact: {
        optimizerNoOp: true,
        nodeId: 'revision-optimizer-node',
        reason: run.artifacts['review.latest'] ? 'empty-draft-initial' : 'no-review-latest',
      },
    };
  };

  const buildPrompt = (
    run: RunSnapshot,
  ): { vars: Record<string, string>; ephemeralApplied: boolean; chapterId?: string } => {
    const revisionScope = resolveRevisionScopeFromRun(run);
    const isWholeChapterReshape = revisionScope === 'whole_chapter_reshape';
    const located = isWholeChapterReshape ? undefined : locateAuditFindingPassage(run);
    const isWholeChapterFallback = !isWholeChapterReshape && located === undefined;
    const baseInstruction = isWholeChapterReshape
      ? '按受护栏整章重塑档位（whole_chapter_reshape）重排本章场景节奏、结构与叙事张力（允许适度放宽局部字数/段落改写比例，但严格保持已确立事实、时间线、P0 认知边界与分级双轨守恒）'
      : isWholeChapterFallback
        ? '据 Reader-Audit 审核发现修订本章明确缺陷（引文未命中原文，已降级为整章安全修订范围；保持未受缺陷影响情节与设定不变）'
        : located!.findings.length > 1
          ? `据 Reader-Audit 审核发现批处理修订本章 ${located!.findings.length} 处不重叠缺陷（auto_revise route decision；保持选区内未命中缺陷的中间段落原文不变）`
          : '据 Reader-Audit 审核发现修订本章明确缺陷（auto_revise route decision）';
    const rulesConfig = loadProjectWritingRulesSync(run.projectPath, run.artifacts);
    const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
    const chapterOverrides = extractChapterRuleOverrides(run.artifacts, {
      projectPath: run.projectPath,
      episodeId,
    });
    const allowAdult = resolveRunAllowAdult(run, episodeId);
    const polishBlock = compileRevisionPolishRules(rulesConfig, { chapterOverrides });
    const conditionalFeedback = compileConditionalFeedbackFromRun({
      artifacts: run.artifacts,
      applyTo: 'revise',
      projectPath: run.projectPath,
      rulesConfig,
      chapterOverrides,
      allowAdult,
      episodeId,
      includeEphemeralNote: true,
    });
    const reshapeDirective = resolveWholeChapterReshapeDirective(revisionScope);
    const fullChapterRules = resolveWriterChapterRulesFromRun(run);
    const briefWorldSim =
      typeof run.artifacts['chapter_brief'] === 'object' && run.artifacts['chapter_brief'] !== null
        ? (
            run.artifacts['chapter_brief'] as {
              worldSimulationSheet?: Partial<WorldSimulationSheet>;
            }
          ).worldSimulationSheet
        : undefined;
    const worldSim =
      (run.artifacts['world_simulation_sheet'] as Partial<WorldSimulationSheet> | undefined) ??
      briefWorldSim;
    const formattedWorldSim = formatWorldSimulationSheetForRevision(worldSim, { allowAdult });
    const worldSimBlock =
      formattedWorldSim.length > 0 ? `【写前世界与局势推演简报】\n${formattedWorldSim}` : '';
    const draftText = draftTextOf(run);
    const protectedQuotes = draftText ? extractUniqueDialogueQuotes(draftText) : [];
    const annotated = draftText ? annotateParagraphsForSurgicalRewrite(draftText) : null;
    const antiAiBlock = compileSovereignAntiAiWorkshopBlock({
      enabled: true,
      dimensions: ['faithful', 'rhythm', 'detail', 'voice'],
      tavernSovereignty: readTavernSovereigntyFromArtifacts(run.artifacts),
    });
    const anchorReport = run.artifacts['anchor_quality_review_artifact'] as
      | QualityReviewArtifact
      | undefined;
    let promptSpanHint = '';
    if (draftText && anchorReport && anchorReport.issues.length > 0) {
      try {
        const previewPlan = freezeQualityRevisionPlan({
          chapterId: resolveEpisodeId(run.artifacts['chapter_brief_input']) ?? 'chapter',
          report: anchorReport,
          originalText: draftText,
          selectedIssueIds: anchorReport.issues.slice(0, 5).map((i) => i.id),
          protectedQuotes,
        });
        promptSpanHint = `【锚点范围补丁允许修改区间】\n${previewPlan.allowedSpans.map((s) => `${s.id}: ${s.text.slice(0, 60)}`).join('\n')}`;
      } catch {
        promptSpanHint = '';
      }
    }
    const protectedHint =
      protectedQuotes.length > 0
        ? `【受保护对白原句（严禁改写或删除）】\n${protectedQuotes.slice(0, 12).join('\n')}`
        : '';
    const combinedRulesBlock = [
      fullChapterRules?.stablePrefixRulesBlock ?? '',
      fullChapterRules?.phase1SelfCheckBlock ?? '',
      fullChapterRules ? fullChapterRules.buildPhase2DynamicSupplement() : '',
      polishBlock,
      conditionalFeedback.promptBlock,
      reshapeDirective,
      antiAiBlock,
      promptSpanHint,
      protectedHint,
      worldSimBlock,
    ]
      .filter((part) => part.trim().length > 0)
      .join('\n\n');
    const targetFindings =
      located?.findings ?? projectAuditFindings(run.artifacts['review.latest']);
    return {
      vars: {
        selectedPassage: located ? located.passage : (annotated?.annotatedText ?? draftText),
        userInstruction: combinedRulesBlock
          ? `${baseInstruction}\n\n${combinedRulesBlock}`
          : baseInstruction,
        chapterContext: formatCompactPromptKv({
          ...(typeof run.artifacts['chapter_brief'] === 'object' &&
          run.artifacts['chapter_brief'] !== null
            ? (run.artifacts['chapter_brief'] as Record<string, unknown>)
            : {}),
          ...(worldSimBlock ? { worldSimulationSheet: formattedWorldSim } : {}),
        }),
        auditFindings: formatCompactPromptKv(targetFindings),
      },
      ephemeralApplied: conditionalFeedback.ephemeralApplied,
      chapterId: conditionalFeedback.context.chapterId ?? undefined,
    };
  };

  const parseOutput = (content: string, run: RunSnapshot): NodeResult => {
    const intent = parseRevisionIntent(content);
    if (!intent)
      throw new Error('parseRevisionIntent 返 null（无合法 RevisionIntent JSON 或 shape 不符）');
    const { scope: _llmScope, ...rest } = intent;
    void _llmScope;
    const located = locateAuditFindingPassage(run);
    const draftText = draftTextOf(run);
    if (draftText) {
      const chapterId = resolveEpisodeId(run.artifacts['chapter_brief_input']) ?? 'chapter';
      const protectedQuotes = extractUniqueDialogueQuotes(draftText);
      const sixDim = run.artifacts['lint_six_dim_slop'] as
        | { flaggedParagraphIds?: string[] }
        | undefined;
      const anchorReport = run.artifacts['anchor_quality_review_artifact'] as
        | QualityReviewArtifact
        | undefined;
      const flaggedIds =
        Array.isArray(sixDim?.flaggedParagraphIds) && sixDim.flaggedParagraphIds.length > 0
          ? sixDim.flaggedParagraphIds
          : anchorReport?.issues?.length
            ? [...new Set(anchorReport.issues.slice(0, 6).map((i) => `P${i.paragraph}`))]
            : [];
      let surgicalPlan: ReturnType<typeof buildSurgicalRewriteRequest>['plan'] | null = null;
      if (flaggedIds.length > 0) {
        try {
          const paraMap = new Map(
            annotateParagraphsForSurgicalRewrite(draftText).paragraphs.map((p) => [
              p.paragraphId,
              p.text,
            ]),
          );
          surgicalPlan = buildSurgicalRewriteRequest({
            chapterId,
            chapterText: draftText,
            targets: flaggedIds.slice(0, 6).map((pid) => {
              const pText = paraMap.get(pid.trim().toUpperCase()) ?? '';
              const localQuotes = protectedQuotes.filter((q) => pText.includes(q));
              return {
                paragraphId: pid,
                instruction: rest.change.summary,
                ...(localQuotes.length > 0 ? { protectedQuotes: localQuotes } : {}),
              };
            }),
          }).plan;
        } catch {
          surgicalPlan = null;
        }
      }
      let frozenQuotesPlan: QualityRevisionPlan | null = null;
      if (anchorReport && anchorReport.issues.length > 0) {
        try {
          frozenQuotesPlan = freezeQualityRevisionPlan({
            chapterId,
            report: anchorReport,
            originalText: draftText,
            selectedIssueIds: anchorReport.issues.slice(0, 5).map((i) => i.id),
            protectedQuotes,
          });
        } catch {
          frozenQuotesPlan = null;
        }
      }
      const asRec = (v: unknown): Record<string, unknown> | undefined =>
        v !== null && typeof v === 'object' && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : undefined;
      const parseRawJson = (raw: unknown): Record<string, unknown> | undefined => {
        if (typeof raw !== 'string') return asRec(raw);
        try {
          return asRec(JSON.parse(extractJson(raw)));
        } catch {
          return undefined;
        }
      };
      const parsedRaw = parseRawJson(content) ?? parseRawJson(run.artifacts['revision_patch_raw']);
      let patchResult:
        | (QualityRevisionApplyResult & { mode: 'protected-quotes' })
        | (SurgicalRewriteApplyResult & { mode: 'surgical-paragraph' })
        | null = null;
      if (frozenQuotesPlan && Array.isArray(parsedRaw?.edits) && parsedRaw.edits.length > 0) {
        const applied = applyQualityRevisionPatches({
          plan: frozenQuotesPlan,
          originalText: draftText,
          raw: JSON.stringify({ edits: parsedRaw.edits }),
        });
        patchResult = { ...applied, mode: 'protected-quotes' };
      } else if (
        surgicalPlan &&
        Array.isArray(parsedRaw?.rewrites) &&
        parsedRaw.rewrites.length > 0
      ) {
        const applied = applySurgicalParagraphRewrites({
          plan: surgicalPlan,
          originalText: draftText,
          raw: JSON.stringify({ rewrites: parsedRaw.rewrites }),
        });
        patchResult = { ...applied, mode: 'surgical-paragraph' };
      }
      if (patchResult?.ok && patchResult.outputText !== draftText) {
        const baseDraft = asRec(run.artifacts['draft.initial']) ?? {};
        run.artifacts['draft.revised'] = { ...baseDraft, text: patchResult.outputText };
      } else {
        delete run.artifacts['draft.revised'];
      }
      run.artifacts['revision_protected_quotes_plan'] = {
        protectedQuotes,
        surgicalTargetIds: surgicalPlan?.targetIds ?? [],
        frozenQuotesPlan,
        appliedPatchResult: patchResult,
      };
    }
    const revisionScope = resolveRevisionScopeFromRun(run);
    const effectiveScope =
      rest.revisionScope === 'whole_chapter_reshape' || revisionScope === 'whole_chapter_reshape'
        ? ('whole_chapter_reshape' as const)
        : undefined;
    const resolvedScopeAnchor =
      effectiveScope === 'whole_chapter_reshape' && draftText
        ? buildSelectionAnchor(draftText, draftText, 0, draftText.length)
        : located?.anchor;
    const artifact: RevisionIntent = {
      ...rest,
      rationale: { ...rest.rationale, source: 'audit-finding' },
      ...(effectiveScope ? { revisionScope: effectiveScope } : {}),
      ...(resolvedScopeAnchor ? { scope: { anchor: resolvedScopeAnchor } } : {}),
    };
    return { stateKey: REVISION_INTENT_KEY, artifact };
  };

  return {
    contract: REVISION_OPTIMIZER_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      if (shouldSkip(input.run)) {
        return skipResult(input.run);
      }
      delete input.run.artifacts['draft.revised'];
      delete input.run.artifacts['revision_protected_quotes_plan'];

      const { vars, ephemeralApplied, chapterId } = buildPrompt(input.run);
      const { system, userTemplate } = await loadAgentPrompt('revision-optimizer-agent');
      const userPrompt = renderTemplate(userTemplate, vars);
      const messages: SessionMessage[] = [
        {
          id: randomUUID(),
          role: 'user',
          content: userPrompt,
          createdAt: Date.now(),
        },
      ];
      const abortSignal = signal ?? new AbortController().signal;

      let lastErr: unknown = null;
      for (let attempt = 1; attempt <= MAX_OPTIMIZER_PARSE_ATTEMPTS; attempt += 1) {
        try {
          const invocationKey = `node:revision-optimizer-node:revision-optimizer-agent:revision:${input.run.revisionCount ?? 0}`;
          const attemptMessageId = randomUUID();
          const genOpts = {
            modelRef,
            thinking,
            taskType,
            invocation: { key: invocationKey, attempt },
            ...(fallbacks?.length ? { fallbacks } : {}),
            ...(onDelta
              ? {
                  onDelta: (d: GenerationDelta) => {
                    if (d.type === 'tool') return;
                    onDelta({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
                  },
                }
              : {}),
          };

          const loopOut = await runBoundedInChainReadonlyToolLoop({
            nodeId: 'revision-optimizer-node',
            childRole: 'review-judge',
            projectPath: input.run.projectPath,
            artifacts: input.run.artifacts,
            allowedToolIds: REVISION_OPTIMIZER_ALLOWED_TOOLS,
            messages: [...messages],
            system,
            generate,
            abortSignal,
            genOpts,
          });
          const parsedResult = parseOutput(loopOut.content, input.run);
          if (ephemeralApplied) {
            clearConsumedEphemeralRevisionNoteSync({
              projectPath: input.run.projectPath,
              artifacts: input.run.artifacts,
              chapterId,
            });
          }
          return parsedResult;
        } catch (err) {
          if (isAbortError(err)) throw err;
          lastErr = err;
          logger.warn(
            {
              nodeId: 'revision-optimizer-node',
              role: 'revision-optimizer-agent',
              attempt,
              err: err instanceof Error ? err.message : String(err),
            },
            'revision-optimizer-node.run: attempt failed',
          );
          if (attempt < MAX_OPTIMIZER_PARSE_ATTEMPTS) {
            const errMsg = err instanceof Error ? err.message : String(err);
            messages.push({
              id: randomUUID(),
              role: 'user',
              content: `你上次的输出无法解析为有效 JSON（错误：${errMsg}）。请只输出符合契约的纯 JSON 对象，不要包含任何解释文字、markdown 代码围栏或多余内容。`,
              createdAt: Date.now(),
            });
          }
        }
      }

      const message =
        lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown error');
      const wrappedMsg = `LLM node "revision-optimizer-node" failed after ${MAX_OPTIMIZER_PARSE_ATTEMPTS} attempts: ${message}`;
      logger.warn(
        { nodeId: 'revision-optimizer-node', message: wrappedMsg },
        'revision-optimizer: LLM failed after retries → optimizer_failed signal (route escalates, never silent)',
      );
      const signalArtifact: OptimizerFailedSignal = {
        optimizer_failed: true,
        nodeId: 'revision-optimizer-node',
        message: wrappedMsg,
      };
      return { stateKey: OPTIMIZER_FAILED_KEY, artifact: signalArtifact };
    },
  };
}
