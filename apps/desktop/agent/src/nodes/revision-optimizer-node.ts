import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  buildSelectionAnchor,
  formatWorldSimulationSheetForRevision,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type GenerateFallbackEntry,
  type ReusableAgentNodeContract,
  type RevisionIntent,
  type RevisionScope,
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
import { isAbstractStyleMutedForRun } from '../writing-rules/styleExemplarCompiler';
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
import {
  consumeChainSteeringDirectivesForNode,
  formatChainSteeringDirectivesBlock,
} from '../runtime/runSteering';
import {
  planAuditRevisionScope,
  projectAuditFindings,
  REVISION_OPTIMIZER_MAX_TOOL_ROUNDS,
  type AuditLocatorPlan,
} from './revisionAuditLocatorHelper';

export { REVISION_OPTIMIZER_MAX_TOOL_ROUNDS };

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
  if (
    chapterOp?.operation !== undefined &&
    nativeLoopRunner &&
    readonlyTools.length > 0 &&
    maxToolRounds > 0
  ) {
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

/** True when revision_intent was placed externally rather than compiled from audit-finding. */
function isExternallyPlacedIntent(raw: unknown): boolean {
  const intent = readRevisionIntent(raw);
  return intent !== undefined && intent.rationale.source !== 'audit-finding';
}

/** draft.initial.text 读取（CR-20 空稿守卫 + CR-4 机械定位共用）。 */
function draftTextOf(run: RunSnapshot): string {
  return scalarOf(artifactAsRecord(run, 'draft.initial')?.text);
}

/** Plan single-span vs whole-draft targeted revision for audit findings. */
function locateAuditRevisionPlan(run: RunSnapshot): AuditLocatorPlan | undefined {
  return planAuditRevisionScope(draftTextOf(run), run.artifacts['review.latest']);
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
  ): {
    vars: Record<string, string>;
    ephemeralApplied: boolean;
    chapterId?: string;
    locatorPlan?: AuditLocatorPlan;
  } => {
    const revisionScope = resolveRevisionScopeFromRun(run);
    const isWholeChapterReshape = revisionScope === 'whole_chapter_reshape';
    const locatorPlan = isWholeChapterReshape ? undefined : locateAuditRevisionPlan(run);
    const located = locatorPlan?.mode === 'single_span' ? locatorPlan : undefined;
    const isWholeChapterFallback =
      !isWholeChapterReshape && locatorPlan?.mode === 'whole_draft_targeted';
    const baseInstruction = isWholeChapterReshape
      ? '按受护栏整章重塑档位（whole_chapter_reshape）重排本章场景节奏、结构与叙事张力（允许适度放宽局部字数/段落改写比例，但严格保持已确立事实、时间线、P0 认知边界与分级双轨守恒）'
      : isWholeChapterFallback
        ? locatorPlan.reason === 'no_located_findings'
          ? '据 Reader-Audit 审核发现修订本章明确缺陷（引文未命中原文，已降级为整章安全修订范围；保持未受缺陷影响情节与设定不变）'
          : '据 Reader-Audit 审核发现执行全稿定向修订（跨多段/含未定位 BLOCK/全章级问题，已切为整稿 [P#] 定向修订模式；一次修复全部列出缺陷，保持受保护对白与未涉缺陷段落不变）'
        : located && located.findings.length > 1
          ? `据 Reader-Audit 审核发现批处理修订本章 ${located.findings.length} 处不重叠缺陷（auto_revise route decision；保持选区内未命中缺陷的中间段落原文不变）`
          : '据 Reader-Audit 审核发现修订本章明确缺陷（auto_revise route decision）';
    const rulesConfig = loadProjectWritingRulesSync(run.projectPath, run.artifacts);
    const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
    const chapterOverrides = extractChapterRuleOverrides(run.artifacts, {
      projectPath: run.projectPath,
      episodeId,
    });
    const allowAdult = resolveRunAllowAdult(run, episodeId);
    const tavernSovereignty = readTavernSovereigntyFromArtifacts(run.artifacts);
    const polishBlock = compileRevisionPolishRules(rulesConfig, {
      chapterOverrides,
      muteAbstractStyleProse: isAbstractStyleMutedForRun(run, allowAdult, tavernSovereignty),
    });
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
    const briefObj = artifactAsRecord(run, 'chapter_brief');
    const worldSim = (run.artifacts['world_simulation_sheet'] ?? briefObj?.worldSimulationSheet) as
      | Partial<WorldSimulationSheet>
      | undefined;
    const formattedWorldSim = formatWorldSimulationSheetForRevision(worldSim, { allowAdult });
    const worldSimBlock = formattedWorldSim
      ? `【写前世界与局势推演简报】\n${formattedWorldSim}`
      : '';
    const draftText = draftTextOf(run);
    const protectedQuotes = draftText ? extractUniqueDialogueQuotes(draftText) : [];
    const annotated = draftText ? annotateParagraphsForSurgicalRewrite(draftText) : null;
    const antiAiBlock = compileSovereignAntiAiWorkshopBlock({
      enabled: true,
      dimensions: ['faithful', 'rhythm', 'detail', 'voice'],
      tavernSovereignty,
    });
    const anchorReport = run.artifacts['anchor_quality_review_artifact'] as
      | QualityReviewArtifact
      | undefined;
    let promptSpanHint = '';
    if (draftText && anchorReport && anchorReport.issues.length > 0) {
      try {
        const previewPlan = freezeQualityRevisionPlan({
          chapterId: episodeId ?? 'chapter',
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
    const steeringBlock = formatChainSteeringDirectivesBlock(
      consumeChainSteeringDirectivesForNode(run.artifacts, 'revision-optimizer-node'),
    );
    const combinedRulesBlock = [
      steeringBlock,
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
      located?.findings ??
      (locatorPlan?.mode === 'whole_draft_targeted'
        ? locatorPlan.findings
        : projectAuditFindings(run.artifacts['review.latest']));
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
      locatorPlan,
    };
  };

  const parseOutput = (
    content: string,
    run: RunSnapshot,
    locatorPlan?: AuditLocatorPlan,
  ): NodeResult => {
    const intent = parseRevisionIntent(content);
    if (!intent)
      throw new Error('parseRevisionIntent 返 null（无合法 RevisionIntent JSON 或 shape 不符）');
    const { scope: _llmScope, ...rest } = intent;
    void _llmScope;
    const plan = locatorPlan ?? locateAuditRevisionPlan(run);
    const located = plan?.mode === 'single_span' ? plan : undefined;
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

      const { vars, ephemeralApplied, chapterId, locatorPlan } = buildPrompt(input.run);
      const maxToolRounds = locatorPlan?.maxToolRounds ?? REVISION_OPTIMIZER_MAX_TOOL_ROUNDS;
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
            maxToolRounds,
          });
          const parsedResult = parseOutput(loopOut.content, input.run, locatorPlan);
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
