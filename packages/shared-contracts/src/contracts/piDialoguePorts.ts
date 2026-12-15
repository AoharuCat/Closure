import type { Json } from './toolGateway';
import type {
  WorkbenchSourceUpdateStartInput,
  WorkbenchSourceUpdatePrepareInput,
  WorkbenchSourceUpdateReadInput,
  WorkbenchSourceUpdateActionInput,
  WorkbenchSourceUpdateFindInput,
  WorkbenchSourceUpdateView,
  WorkbenchSourceUpdateFindResult,
} from './workbench-source-update';
import type { CliModelAttribution, CliProtocol } from './cliBridge';
import type { ModelRetryStatusEvent } from './modelRetry';
import type { AgentRunPhaseEvent } from './runPhase';
// Native dialogue/child/card injected port DTOs (shell -> agent in-process seam).
// Shell owns pi-durable Harness/Storage/DB/credentials; agent consumes NativeDialoguePorts.
import type {
  GenerateFallbackEntry,
  GenerationFinishReason,
  GenerationPart,
  ModelFallbackSwitchEvent,
  ThinkingControl,
} from './generation';
import type { ModelRef } from '../ipc';
import type { TaskModelSlot } from './model';
import type { PiNativeOwnerScope } from './piDurablePorts';
import { z } from 'zod';
import { generationPartSchema, modelRefSchema } from './model-ref';

export const PI_NATIVE_IMAGE_REFERENCE_MIME = 'application/x.closure-native-image-reference+json';
export const piNativeImageReferenceSchema = z
  .object({
    type: z.literal('image-reference'),
    path: z.string().min(1).max(4096),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    expectedBytes: z
      .number()
      .int()
      .positive()
      .max(20 * 1024 * 1024)
      .optional(),
  })
  .strict();
export type PiNativeImageReferencePart = z.infer<typeof piNativeImageReferenceSchema>;
export const piNativeToolImageOriginSchema = z
  .object({
    originalRequestId: z.string().min(1),
    toolOccurrence: z
      .object({
        kind: z.literal('live-tool'),
        sourceMessageId: z.string().regex(/^pi@[1-9][0-9]*$/),
        callId: z.string().min(1),
        callIndex: z.number().int().nonnegative(),
        toolName: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export const piNativeImageReferenceEnvelopeSchema = z
  .object({
    version: z.literal(1),
    reference: piNativeImageReferenceSchema,
    projectPath: z.string().min(1).max(4096),
    parentBusinessId: z.string().min(1).max(4096),
    toolOrigin: piNativeToolImageOriginSchema.optional(),
  })
  .strict();
export const piNativeUserContentSchema = z.union([
  z.string(),
  z
    .array(
      z.union([
        piNativeImageReferenceSchema,
        generationPartSchema.refine(
          (part) => part.type !== 'image' || part.image.mimeType !== PI_NATIVE_IMAGE_REFERENCE_MIME,
        ),
      ]),
    )
    .min(1),
]);
export type PiNativeUserContent = string | readonly (GenerationPart | PiNativeImageReferencePart)[];

// ── 工具面（agent → shell 装配；执行回调反向注入）──

/** native 工具声明：parametersJson 是 toolInputJsonSchema（zod4 原生 draft-7）产物（$schema 已剥）。 */
export interface PiNativeToolSpec {
  readonly id: string;
  readonly description: string;
  /** JSON Schema（typebox TSchema 结构兼容：plain object 即合法）。 */
  readonly parametersJson: Record<string, unknown>;
  /** MR-1 manifest 修订（leaf 凭据绑定）；缺省用宿主 catalog 当前修订。 */
  readonly manifestRevision?: string;
}

/** native 工具执行回调（agent 侧实现：经 executeModelToolCall 全 MR-1 闸链）。 */
export interface PiNativeToolCall {
  readonly abort?: AbortSignal;
  readonly nativeOccurrence?: PiNativeOccurrenceContext;
  /** native ToolCall id（assistant toolCalls 投影同 id——tool 结果配对键）。 */
  readonly callId: string;
  /** 本轮 assistant 业务消息 id（occurrence 源）。 */
  readonly sourceMessageId: string;
  /** 批内调用序号（occurrence call index）。 */
  readonly callIndex: number;
  readonly toolName: string;
  readonly args: unknown;
}

/** A locator for a still-running native tool; native records supply authority. */
export interface PiNativeLiveToolOccurrence {
  readonly kind: 'live-tool';
  readonly sourceMessageId: string;
  readonly callId: string;
  readonly callIndex: number;
  readonly toolName: string;
}

/** First-party pixels, captured for this exact tool occurrence; references are data, not authority. */
export interface PiNativeToolImageSet {
  readonly sessionId: string;
  readonly originalRequestId: string;
  readonly toolOccurrence: PiNativeLiveToolOccurrence;
  readonly references: readonly PiNativeImageReferencePart[];
}

export interface PiNativeToolExecutionResult {
  /** 模型可见输出文本。 */
  readonly output: string;
  readonly modelImages?: PiNativeToolImageSet;
  readonly isError?: boolean;
  /** 业务 metadata（effectEvidence/terminal 等透传投影）。 */
  readonly metadata?: Record<string, unknown>;
  /** 可信 terminal：完整工具批配对后由域屏障结束本 run（native control.terminate 同批）。 */
  readonly terminal?: boolean;
  /** ask_author 置位：作者等待屏障（后续轮 hold 至作者回应）。 */
  readonly authorWaiting?: boolean;
}

export type PiNativeToolExecute = (call: PiNativeToolCall) => Promise<PiNativeToolExecutionResult>;

// ── 轮次事件（shell native raw/events → agent 业务投影；native 是唯一原文）──

export type PiNativeThinkingLevel = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'max';
export type PiNativeThinkingOverride = {
  readonly level: 'auto' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'max' | 'custom';
  readonly custom?: string | number;
};
export type PiNativeTurnTiming = {
  readonly ttftMs?: number;
  readonly durationMs?: number;
  readonly streamDurationMs?: number;
};
export interface PiNativeToolCallProjection {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/** Requested route selected by the main native host. It does not attest remote weights or successful admission. */
export const chainModelSelectedSchema = z
  .object({
    runId: z.string().min(1),
    nodeId: z.string().min(1),
    role: z.string().min(1),
    phase: z.string().min(1).optional(),
    modelRef: modelRefSchema,
    source: z.literal('native-frozen-selection'),
  })
  .strict();
export type ChainModelSelected = z.infer<typeof chainModelSelectedSchema>;
export const chainModelFallbackSchema = chainModelSelectedSchema
  .omit({ modelRef: true, source: true })
  .extend({
    from: modelRefSchema,
    to: modelRefSchema,
    reason: z.string(),
    attempt: z.number().int().nonnegative(),
  })
  .strict();
export type ChainModelFallback = z.infer<typeof chainModelFallbackSchema>;

/** Durable display projection, separate from native execution authority. */
export const chainModelHistorySchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    status: z.string().min(1),
    /** Actual producer observation time. Running updates are not terminal timestamps. */
    updatedAt: z.number().int().nonnegative().optional(),
    modelSelections: z.array(chainModelSelectedSchema),
    modelFallbacks: z.array(chainModelFallbackSchema),
    /** Optional checkpoint progress fields hydrated on cold restart (backwards-compatible with legacy meta.json). */
    completedNodes: z.array(z.string().min(1)).optional(),
    completedNodeCount: z.number().int().nonnegative().optional(),
    totalNodeCount: z.number().int().positive().optional(),
    failedNodeId: z.string().min(1).optional(),
    resumable: z.boolean().optional(),
    partialDraftSaved: z.boolean().optional(),
  })
  .strict();
export type ChainModelHistory = z.infer<typeof chainModelHistorySchema>;

export type PiNativeTurnEvent =
  | { readonly kind: 'model_selected'; readonly modelRef: ModelRef }
  /** 新 assistant 原文开始（messageId = 宿主分配的投影 id，跨 delta/end 稳定）。 */
  | { readonly kind: 'assistant_start'; readonly messageId: string; readonly modelRef?: ModelRef }
  | {
      readonly kind: 'delta';
      readonly messageId: string;
      readonly field: 'text' | 'reasoning';
      readonly text: string;
    }
  /** assistant 原文定稿（native entry 已提交；payload 为业务投影所需全集）。 */
  | {
      readonly kind: 'assistant';
      readonly messageId: string;
      readonly nativeEntryId: string;
      readonly text: string;
      readonly reasoning?: string;
      readonly reasoningSignature?: string;
      readonly toolCalls: readonly PiNativeToolCallProjection[];
      readonly modelRef?: ModelRef;
      readonly stopReason?: string;
      readonly modelIdentity?: CliModelAttribution;
      /** usage 终值（native pi.usage 投影；late facts 由宿主记账，不推业务状态）。 */
      readonly usage?: PiNativeUsage;
      readonly timing?: PiNativeTurnTiming;
    }
  /** 工具批结果（native tool-result entry 已提交；对应 assistant 投影已先行）。 */
  | {
      readonly kind: 'tool';
      readonly messageId: string;
      readonly nativeEntryId: string;
      readonly callId: string;
      readonly toolName: string;
      readonly output: string;
      readonly isError: boolean;
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly kind: 'model_fallback';
      readonly from: ModelRef;
      readonly to: ModelRef;
      readonly reason: string;
      readonly attempt: number;
    }
  | { readonly kind: 'model_retry'; readonly retry: ModelRetryStatusEvent }
  | { readonly kind: 'run_phase'; readonly phase: AgentRunPhaseEvent }
  | { readonly kind: 'usage'; readonly usage: PiNativeUsage }
  | {
      readonly kind: 'context_usage';
      readonly usedTokens: number;
      readonly windowTokens: number | null;
      readonly redlinePercent: number;
      readonly provenance?: 'native-prepared-estimate';
      readonly compactionEnabled?: boolean;
    }
  | { readonly kind: 'compaction'; readonly compactedCount: number };

export interface PiNativeUsage {
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  readonly thinkingTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

// ── 历史 seed（legacy 会话首迁移：一次性导入 native 原文，之后 native 唯一权威）──

export type PiNativeHistoryMessage =
  | { readonly role: 'user'; readonly content: PiNativeUserContent }
  | {
      readonly role: 'assistant';
      readonly content: string;
      readonly toolCalls?: readonly PiNativeToolCallProjection[];
      readonly reasoning?: string;
      readonly reasoningSignature?: string;
    }
  | {
      readonly role: 'tool';
      readonly callId: string;
      readonly name: string;
      readonly output: string;
    };

// ── dialogue 轮次 ──

/** Data locators for a new human answer; this reference never revives the old native tool grant. */
export interface PiNativeRecoveredAuthorQuestion {
  readonly readContext?: {
    readonly question: import('./read-context-question').ReadContextQuestionRef;
    readonly answer: { readonly kind: 'candidate'; readonly index: number; readonly text: string };
  };
  readonly sourceAssistantEntryId: string;
  readonly toolCallId: string;
  readonly originalToolTaskId: string;
  readonly resultEntryId: string;
}
export function recoveredAuthorQuestionRequestId(
  reference: PiNativeRecoveredAuthorQuestion,
): string {
  const valid = (value: string) =>
    typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
  if (
    !valid(reference.sourceAssistantEntryId) ||
    !valid(reference.originalToolTaskId) ||
    !valid(reference.resultEntryId) ||
    typeof reference.toolCallId !== 'string' ||
    !reference.toolCallId ||
    reference.toolCallId.length > 1024
  )
    throw new Error('native-author-question-recovery-reference-invalid');
  return `author-question-recovery:${reference.sourceAssistantEntryId}:${reference.originalToolTaskId}:${reference.resultEntryId}:${encodeURIComponent(reference.toolCallId)}`;
}

export interface PiNativeTurnInput {
  /** Rebuild the original tool pipeline around a fresh solver's native locator. */
  readonly prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
  /** Genuine ordinary author input metadata, qualified by the native host before placement. */
  readonly childRoundTarget?: import('./workbench-discussion').WorkbenchChildRoundTarget;
  readonly childRoundActionId?: string;
  /** Main validates committed interrupted question facts; only a NEW author input may carry this. */
  readonly recoveredAuthorQuestion?: PiNativeRecoveredAuthorQuestion;
  /** Host resolves and qualifies the registered CLI adapter; caller cannot supply an executor. */
  readonly externalMode?: 'text-only' | 'closure-tools';
  /** Opaque synchronous main author capture, transported before preparation awaits. */
  readonly operationCapture?: PiNativeOperationCapture;
  readonly sessionId: string;
  readonly projectPath: string;
  /** Normalized text/media; image references remain explicit and are qualified by the native host. */
  readonly userContent: PiNativeUserContent;
  /** D-PORT-02 全载荷去重键（业务稳定：`turn:${sessionId}:${userMessageId}`）。 */
  readonly requestId: string;
  /** Distinct follow-up payload in the exact original native turn's budget/grant domain; never redeclare runPlan. */
  readonly followUpOfRequestId?: string;
  /** 本轮 system instructions（configure instructions；undefined = 不变更）。 */
  readonly systemPrompt?: string;
  readonly tools: readonly PiNativeToolSpec[];
  /** Original finite candidate manifest for this turn; definitions and order are immutable. */
  readonly toolCandidates?: readonly PiNativeToolSpec[];
  /** In-process current policy/skill projection; exact ordered subset of toolCandidates. */
  readonly resolveTools?: () => readonly PiNativeToolSpec[] | Promise<readonly PiNativeToolSpec[]>;
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: PiNativeThinkingLevel;
  readonly thinkingOverride?: PiNativeThinkingOverride;
  readonly permissionMode: string;
  /** 权威行限定（role/model 由 modelRef 隐含；此处是业务声明面）。 */
  readonly role?: string;
  readonly media?: readonly string[];
  /**
   * MR-3 D2-I01：本轮输入时点的源修订（source-edit/输入修订族，key → revision）。
   * 权威行按此签发；在途轮次内任一 key 的宿主侧修订推进 = 下一物理请求 stale
   * （revision-mismatch，零新 I/O）。D2 生产调用方暂无 live 修订生产者——字段是
   * 宿主消费合同 + fixture 证明面，不是已消费的产品 AC。
   */
  readonly sourceRevisions?: Record<string, string>;
  /** legacy 会话一次性 seed（native conversation 已存在时忽略并按原样继续）。 */
  readonly history?: readonly PiNativeHistoryMessage[];
  /** 模型 fallback 链（dialogue 既有 assignment 链；缺省无链 = gateway 快径）。 */
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  /**
   * MR-3 D3：宿主侧 stop markers（writer/verifier 循环适配车道）。工具轮边界处
   * assistant 正文命中任一非空 marker → 域门决策 `end`（先回填本轮工具结果再收束
   * ——与 legacy makeAgentLoop「hitMarker + toolCalls 先执行工具再 stopped」同义）。
   * 缺省无 markers = 现行对话语义（工具轮耗尽/模型自然停止）不变。
   */
  readonly stopMarkers?: readonly string[];
  /**
   * MR-3 D3-B01：本轮提交内的宿主侧轮数上限（防派发保险丝，与 legacy
   * makeAgentLoop maxRounds / runLoop maxSteps 同源语义）。计 committed
   * assistant responses：到第 N+1 轮的下一物理模型 admission 前由
   * modelAdmissionGuard 拒绝（`turn-round-budget-exceeded:maxRounds=<N>`，
   * 零 provider I/O、零未知费用）；同轮内的 fallback 物理 attempts 与
   * deferred poll 不重复计数。缺省 undefined = 本提交不设宿主轮上限
   * （card 车道现状），不引入隐式默认。
   */
  readonly maxRounds?: number;
  /** Explicit former-loop policy; committed native rounds are the unit. */
  readonly toolErrorPolicy?: 'three-consecutive-all-error-rounds';
  /**
   * D5 run-budget（§5e.4）：ordinary originating parent 的 run-plan 引用（仅
   * planId；cap 由宿主侧 trusted store——生产装配的
   * `<project>/.orison/run-budget-plans.json`——解析加载，renderer/caller 数值/
   * 路径/approved 不是权威）。缺省无声明 = 既有 standalone 接纳语义不变。
   */
  readonly runPlan?: { readonly planId: string };
  readonly abort: AbortSignal;
  readonly onEvent: (event: PiNativeTurnEvent) => void;
}

export type PiNativeTurnResult =
  | {
      readonly status: 'completed';
      readonly answerEntryId: string;
      readonly enhancedGoal?: PiNativeEnhancedGoalRef;
    }
  | { readonly status: 'aborted' }
  | { readonly status: 'error'; readonly error: string; readonly submissionQueued?: boolean };

// ── child（per-dispatch conversation；同项目 Harness/Storage）──

/** Main reopens this locator; it carries no authority or supplied result. */
export interface PiNativeCompletedArcAuditLocator {
  readonly operation: PiNativeOperationRef;
  readonly conversationId: string;
  readonly requestId: string;
  readonly answerEntryId: string;
}
export interface PiNativeArcAuditRequest {
  readonly auditKind: 'closure' | 'stagnation';
  readonly arcRef: string;
  readonly arcKind: 'volume' | 'line' | 'growth' | 'unit';
  readonly span: { readonly fromEpisodeIndex: number; readonly toEpisodeIndex: number };
}
export interface PiNativeChildInput {
  readonly prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
  readonly atlasSyncReview?: import('./atlas-sync-review').PiNativeAtlasSyncReviewRequest;
  readonly arcAudit?: PiNativeArcAuditRequest;
  readonly discussionClaim?: import('./workbench-discussion').PiNativeDiscussionClaim;
  /** Host resolves the exact completed predecessor's native answer cutoff; no caller history seed. */
  readonly contextContinuation?: { readonly sessionId: string; readonly requestId: string };
  readonly externalMode?: 'text-only' | 'closure-tools';
  /** Distinct configured role; exact root/native parent and original finite domain. */
  readonly operation?: {
    readonly enhancedAttempt?: PiNativeEnhancedAttempt;
    readonly ref: PiNativeOperationRef;
    readonly role: string;
    readonly source: string;
    readonly invocationKey: string;
    readonly attempt: number;
    readonly localRoot?: true;
    readonly sourceRevisions?: Readonly<Record<string, string>>;
    readonly onOperationBound?: (operation: PiNativeOperationRef) => void | Promise<void>;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
    readonly validateSource?: () => void | Promise<void>;
  };
  readonly origin?: {
    readonly sessionId: string;
    readonly originalRequestId: string;
    readonly requireNativeParent: true;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly projectPath: string;
  readonly role: string;
  readonly systemPrompt: string;
  readonly taskPrompt: string;
  /** D-PORT-02 全载荷去重键（业务稳定：`child:${childSessionId}:${dispatchId}`）。 */
  readonly requestId: string;
  readonly tools: readonly PiNativeToolSpec[];
  /** Same finite admission and in-process refresh contract as PiNativeTurnInput. */
  readonly toolCandidates?: readonly PiNativeToolSpec[];
  readonly resolveTools?: () => readonly PiNativeToolSpec[] | Promise<readonly PiNativeToolSpec[]>;
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: PiNativeThinkingLevel;
  readonly thinkingOverride?: PiNativeThinkingOverride;
  /** 父当前权限快照（祖先交集已在 agent 侧收窄；权威行按此签发）。 */
  readonly permissionMode: string;
  readonly media?: readonly string[];
  /** MR-3 D2-I01：同 TurnInput.sourceRevisions（child 车道消费合同）。 */
  readonly sourceRevisions?: Record<string, string>;
  /** 模型 fallback 链（child 既有链；缺省无链）。 */
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  /** MR-3 D3：同 TurnInput.stopMarkers（child 循环适配车道；缺省无 markers 不变）。 */
  readonly stopMarkers?: readonly string[];
  /** MR-3 D3-B01：同 TurnInput.maxRounds（child 车道消费者上限；缺省不设上限不变）。 */
  readonly maxRounds?: number;
  readonly toolErrorPolicy?: 'three-consecutive-all-error-rounds';
  readonly abort: AbortSignal;
  readonly onEvent?: (event: PiNativeTurnEvent) => void;
}

export type PiNativeChildResult =
  | {
      readonly status: 'completed';
      readonly content: string;
      readonly nativeConversationId: string;
      readonly enhancedGoal?: PiNativeEnhancedGoalRef;
      readonly atlasSyncReviewLocator?: import('./atlas-sync-review').PiNativeCompletedAtlasSyncReviewLocator;
      readonly arcAuditLocator?: PiNativeCompletedArcAuditLocator;
      readonly operation?: PiNativeOperationRef;
      readonly stopReason?: string;
      readonly committedRounds?: number;
    }
  | { readonly status: 'aborted' }
  | { readonly status: 'error'; readonly error: string };

// ── card/run binding（ownerless 持久会话 + coordinator-owned task per run）──

export interface PiNativeCardRunInput {
  readonly cardId: string;
  readonly projectPath: string;
  /** 稳定业务 command id（同 command 重放 = D-PORT-02 幂等/冲突判定）。 */
  readonly commandId: string;
  readonly content: string;
  /** 本次输入修订（serial follow-up 单调 +1；completed 后新 revision 非崩溃恢复）。 */
  readonly inputRevision: number;
  readonly systemPrompt?: string;
  readonly tools: readonly PiNativeToolSpec[];
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: PiNativeThinkingLevel;
  readonly thinkingOverride?: PiNativeThinkingOverride;
  readonly permissionMode: string;
  readonly media?: readonly string[];
  /** MR-3 D2-I01：同 TurnInput.sourceRevisions（card 车道消费合同）。 */
  readonly sourceRevisions?: Record<string, string>;
  /** 预算 lineage 标识（费用归同线；sealed 后追问不重置累计）。 */
  readonly budgetLineage: string;
  /** 模型 fallback 链（研究车道既有链；缺省无链）。 */
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  readonly abort: AbortSignal;
  readonly onEvent?: (event: PiNativeTurnEvent) => void;
}

export interface PiNativeCardRunRecord {
  readonly runId: string;
  readonly cardId: string;
  readonly commandId: string;
  readonly conversationId: string;
  readonly inputRevision: number;
  readonly attempt: number;
  /** 每 run/follow-up 单调 +1（新 command 推进；stale owner 的取消/回执不取得新 epoch）。 */
  readonly ownerEpoch: number;
  readonly budgetLineage: string;
  readonly status: 'running' | 'completed' | 'aborted' | 'failed';
  /**
   * MR-3 D2-I03：本 run 绑定的真实 native coordinator task id（每次接纳的新 run/
   * follow-up 各一枚；conversation 保持 ownerless）。null = 任务创建前的接纳行。
   */
  readonly nativeTaskId?: string;
  /**
   * MR-3 D2-I03：本 lineage 在既有 attempts 台账上的累计模型用量（conversation 的
   * settled attempts usage 汇总；follow-up 复用同 conversation = 累计不重置）。
   */
  readonly cumulativeUsage?: PiNativeUsage;
  /** sealed 结果（completed 后不可变；新追问走新 revision）。 */
  readonly sealedResult?: Record<string, unknown>;
}

export type PiNativeCardRunResult =
  | { readonly status: 'completed'; readonly run: PiNativeCardRunRecord; readonly content: string }
  | { readonly status: 'aborted'; readonly run: PiNativeCardRunRecord }
  | { readonly status: 'error'; readonly run: PiNativeCardRunRecord; readonly error: string };

/**
 * 显式研究取消：按 cardId + 当前 ownerEpoch 取消该卡全部 run 的 conversation
 * （ownerless scope 需逐会话显式 abort）；epoch 不匹配 = stale owner，仅记
 * observation 拒取消。主对话 Esc 不进此缝。
 */
export interface PiNativeCardCancelInput {
  readonly cardId: string;
  readonly projectPath: string;
  readonly ownerEpoch: number;
}

export type PiNativeCardCancelResult =
  | { readonly status: 'cancelled'; readonly cancelledConversations: readonly string[] }
  | { readonly status: 'stale-owner'; readonly currentOwnerEpoch: number };

// ── 外部桥回写（bridge 保留自有单执行器；native 只记历史/凭据事实）──

export interface PiNativeBridgeTurnInput {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly userContent?: PiNativeUserContent;
  readonly toolCalls?: readonly PiNativeToolCallProjection[];
  readonly reasoning?: string;
  readonly reasoningSignature?: string;
  readonly modelRef?: ModelRef;
  readonly usage?: PiNativeUsage;
  readonly isError?: boolean;
  readonly stopReason?: 'stop' | 'toolUse' | 'length' | 'aborted' | 'error';
  readonly metadata?: Record<string, unknown>;
  readonly providerReference?: import('./cliBridge').CliProviderReference;
  readonly media?: readonly Record<string, unknown>[];
  readonly requestId?: string;
}

// ── MR-3 D5：单发 helper 一次性 native 执行（T→N 消费面 cutover）──
//
// 语义（research/d5-normal-consumer-migration/interface-contract.md §3/§4，
// 2026-10-06 root original-scope correction 后冻结）：
// - 纯文本单次生成（无工具、单轮）——tools 恒 []、maxRounds 恒 1，零工具暴露。
//   流式增量（onDelta）与 repair/多消息载荷（history）在共享 native 接纳/历史/恢复
//   上承载，不留 legacy 旁路。
// - conversation kind 'oneshot'，key `oneshot:${source}:${invocationKey}`，lane 'background'。
// - D-PORT-02（修正语义）：requestId 由 host 从「source + invocationKey + attempt」确定性
//   派生（跨进程稳定、与载荷无关）——同 id 同全规范载荷 = durable replay（零物理调用，
//   内容自 native entry 回读）；同 id 异载荷（content/system/model/thinking/fallbacks/
//   maxOutputTokens/origin/history 任一漂移）= typed conflict。两次刻意同 prompt 调用不得
//   塌缩：调用方供给不同 invocationKey（新主体/修订）或递增 attempt。刻意 repair/升级 =
//   同 conversation 内显式新子调用（同累计 parent 预算谱系），attempt 递增。
// - native 失败 = typed error 上抛消费方既有错误面；不回落 legacy 重发（无双派发/影子付费）。

/** Assignment-scoped generation controls, frozen with the canonical native request. */
export interface PiNativeGenerationControls {
  /** Response transport; json is a non-stream envelope, not JSON assistant content. */
  readonly responseMode?: 'json' | 'stream';
  /** Explicit assistant-content constraint, independent of response transport. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly thinking?: ThinkingControl;
  readonly temperature?: number;
  readonly cacheControl?: boolean;
}

/** Trusted main caller contract; never inferred from transport, prompt or model options. */
export const piNativeJsonCompletionAllowanceSchema = z
  .object({
    version: z.literal(1),
    source: z.enum(['decon-p1b-facts', 'reader-audit-json-repair']),
  })
  .strict();
export type PiNativeJsonCompletionAllowance = z.infer<typeof piNativeJsonCompletionAllowanceSchema>;

/** Main-captured P5 Markdown auto allocation; no extra response, budget or effect. */
export const piNativeMarkdownOutputAllocationSchema = z
  .object({
    version: z.literal(1),
    source: z.literal('decon-p5-book-reading'),
  })
  .strict();
export type PiNativeMarkdownOutputAllocation = Readonly<
  z.infer<typeof piNativeMarkdownOutputAllocationSchema>
>;

export interface PiNativeOneShotInput {
  readonly projectPath: string;
  /** 消费面标签（证据矩阵键，如 'material-summary' / 'lint-classify' / 'manual-compaction'）。 */
  readonly source: string;
  /**
   * 稳定逻辑调用身份（调用方供给的主体/步骤锚，可内嵌调用方自己的显式修订标记——
   * 如文档 content-rev；禁止从全载荷派生）。同逻辑调用重发 = 同 key（重放/冲突语义
   * 生效）；刻意新调用 = 新 key 或 attempt 递增。
   */
  readonly invocationKey: string;
  /**
   * 显式刻意再调用计数（≥1）。repair / escalate / retry-nudge 递增；递增后的
   * attempt = 同 conversation 内新子调用（同累计预算谱系）。缺省 1。
   */
  readonly attempt: number;
  readonly systemPrompt?: string;
  readonly userContent: PiNativeUserContent;
  /**
   * repair / 多消息载荷的有序在先轮次（role user|assistant、string content）。
   * 进入接纳规范载荷（canonical payload）；最后一条 user 是本轮输入。
   */
  readonly history?: readonly PiNativeHistoryMessage[];
  readonly modelRef?: ModelRef;
  readonly thinkingLevel?: PiNativeThinkingLevel;
  readonly thinkingOverride?: PiNativeThinkingOverride;
  /** 模型 fallback 链（消费面既有 assignment 链；缺省无链 = gateway 快径）。 */
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  /**
   * 调用方输出 token 上限（root 修正 A5）：进入 assignment 规范载荷（漂移 = conflict），
   * 并经 gateway per-assignment output cap 上 provider wire——不被 catalog 65_536 静默顶替。
   */
  readonly maxOutputTokens?: number;
  readonly generation?: PiNativeGenerationControls;
  /** Main-qualified caller-specific finite JSON completion allowance (2 visible CLI responses). */
  readonly jsonCompletionAllowance?: PiNativeJsonCompletionAllowance;
  /** Qualified book-reading purpose; shares the existing CLI output cap only. */
  readonly markdownOutputAllocation?: PiNativeMarkdownOutputAllocation;
  /** 共享 native 接纳上的流式增量通道（projection text delta 直通）。 */
  readonly onDelta?: (text: string) => void;
  readonly onGenerationDelta?: (delta: {
    readonly type: 'text' | 'reasoning';
    readonly delta: string;
  }) => void;
  readonly onFallback?: (event: ModelFallbackSwitchEvent) => void;
  readonly onModelSelected?: (modelRef: ModelRef) => void;
  /** 来源事实（originating session/lane），记入 native 接纳规范载荷。 */
  readonly origin?: {
    readonly sessionId?: string;
    readonly lane?: string;
    readonly requireNativeParent?: true;
    /** Exact native request locator; the host verifies its original binding and held domain. */
    readonly originalRequestId?: string;
    /** Explicit live mode. An ended/missing occurrence cannot fall back to completed or standalone work. */
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  };
  /**
   * D5 run-budget：ordinary originating-run plan 引用（仅 planId；cap 由宿主侧
   * runBudgetPlans store 解析加载——renderer/caller 数值/路径/approved 不是权威）。
   * 声明后本 one-shot 所在 parent 域按 plan ceiling 预留；未配置 store ⇒ typed
   * 拒绝（fail-closed，无 legacy paid 重发）。缺省 = 既有 standalone 接纳不变。
   */
  readonly runPlan?: { readonly planId: string };
  readonly priorityHint?: 'P1' | 'P2';
  readonly abort?: AbortSignal;
}

export interface PiNativeOneShotResult {
  /** Exact local first-real-work scope for configured operation members. */
  readonly operation?: PiNativeOperationRef;
  readonly content: string;
  readonly reasoning?: string;
  readonly reasoningSignature?: string;
  readonly usage?: PiNativeUsage;
  /** 实际解析使用的 ref（证据锚）。 */
  readonly modelRef: ModelRef;
  /** native entry 证据锚（native history/integrity 溯源）。 */
  readonly nativeEntryId: string;
  /**
   * D-PORT-02 同 id 同载荷重放指示（true = 零物理调用复用）。由 durable 证据派生
   * （本提交零 projection 事件 + 已提交 answer entry 存在），跨进程成立——非进程内
   * 状态。usage/finishReason 在重放窗自提交 entry 回读；真正不可得的事实保持缺席
   *（unknown，不虚构）。
   */
  readonly replayed: boolean;
  /**
   * provider 停因投影（native stopReason 'length' → 'length'）。带 maxOutputTokens 的
   * 调用方上限经 gateway 上 wire，'length' 即其真实触发信号；无上限调用方仍为
   * provider/目录上界语义。
   */
  readonly finishReason?: GenerationFinishReason;
}

/** Exact native locator. Its strings select records; existing authority supplies grants. */
export interface PiNativeOperationRef {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly originalRequestId: string;
}
/** Original derivative write evidence, not a chapter source mutation or semantic proof. */
export interface NativeMentionByteAssemblyReceipt {
  readonly kind: 'native-mention-byte-assembly';
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: 'record_episode_mentions';
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly generation: string;
  readonly recipe: 'mention.coarse-accepted-bytes.v1';
  readonly basisSha256: string;
  readonly rowsSha256: string;
  readonly signalsSha256: string;
}
/** Exact persisted control-state locator. It supplies no execution authority. */
export interface PiNativeChapterCheckpointRef {
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly runId: string;
  readonly revision: number;
  readonly snapshotHash: string;
}
export interface PiNativeChapterCheckpoint {
  readonly ref: PiNativeChapterCheckpointRef;
  readonly operation: PiNativeOperationRef;
  /** Main validates the complete JSON RunSnapshot; agent owns its domain type. */
  readonly snapshot: unknown;
}
/** Host-issued, process-local single-consumption token; never serialized. */
export interface PiNativeChapterCheckpointClaim {
  readonly kind: 'native-chapter-checkpoint-claim';
  /** Same captured absolute CLI deadline, never a fresh timeout. Main/agent only. */
  readonly abort: AbortSignal;
}
/** Internal HTTP tuning, applied only after the host resolves the selected protocol. */
export interface PiNativeApiDefaults {
  readonly maxOutputTokens?: number;
  readonly generation?: Omit<PiNativeGenerationControls, 'thinking'>;
}
export interface PiNativeOperationRoleConfig {
  readonly slot: TaskModelSlot | 'vision-read' | 'configured-default';
  readonly maxOutputTokens?: number;
  readonly generation?: Omit<PiNativeGenerationControls, 'thinking'>;
  readonly apiDefaults?: PiNativeApiDefaults;
  readonly toolCandidates?: readonly PiNativeToolSpec[];
  readonly permissionMode?: string;
  readonly maxRounds?: number;
}
export interface PiNativeAuthorOperationInput {
  readonly projectPath: string;
  readonly permissionMode: string;
  readonly tools: readonly PiNativeToolSpec[];
  readonly roleToolCandidates: Readonly<Record<string, readonly PiNativeToolSpec[]>>;
}
export interface PiNativeOccurrenceContext {
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly assertCurrent: () => Promise<void>;
  /** First accepted append operand, persisted in the existing producer marker. */
  readonly authorProfileAuto?: PiNativeAuthorProfileAutoOperand;
}
export interface PiNativeAuthorProfileAutoOperand {
  readonly version: 1;
  readonly note: string;
  readonly atMs: number;
  readonly target: import('./researchAuthorApplication').AuthorProfileTargetWitness;
}
export interface PiNativeChainOperationToolInput {
  readonly operation: PiNativeOperationRef;
  readonly role: 'chain-mutation';
  readonly invocationKey: string;
  readonly toolId: string;
  readonly params: unknown;
  readonly validateSource?: () => void | Promise<void>;
}
export type PiNativeOperationToolInput =
  | PiNativeChainOperationToolInput
  | {
      readonly operation: PiNativeOperationRef;
      readonly role: 'author-profile-auto';
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
      readonly params: unknown;
    };
/** Actual same-descriptor file facts. These are not SourceRef revisions or authority. */
export interface PiNativeConsumedFileState {
  readonly sha256: string | null;
  readonly fingerprint: null | {
    readonly dev: string;
    readonly ino: string;
    readonly size: string;
    readonly mtimeNs: string;
    readonly ctimeNs: string;
  };
}
export type { PiNativeGlobalMaterialBinding } from './nativeGlobalMaterialOwner';
export {
  nativeGlobalMaterialBindingSchema,
  nativeGlobalMaterialScopeSchema,
} from './nativeGlobalMaterialOwner';
/** Scoped material request locator. Persistence is established only by its committed native receipt. */
export type PiNativeGlobalMaterialOperationLocator = {
  readonly kind: 'global-materials';
  readonly scope: Extract<PiNativeOwnerScope, { kind: 'global-materials' }>;
  readonly requestId: string;
};
/** Publication intent lives in the existing committed native original, not another ledger.
 * The before image permits replacement of exactly the witnessed old projection;
 * the complete after image permits recovery without rerunning a parser/provider. */
export interface PiNativeGlobalMaterialPublication {
  readonly version: 1;
  readonly before: {
    readonly registryRowJson: string | null;
    readonly derived: { readonly text: string | null; readonly source: PiNativeConsumedFileState };
  };
  readonly after: {
    readonly derivedText: string;
    readonly material: import('./material').Material;
  };
}
/** Parser-only original evidence. The null budget is structural, not a model plan. */
export interface PiNativeGlobalMaterialParserOriginal {
  readonly kind: 'native-global-material-parser-original';
  readonly version: 1;
  readonly locator: PiNativeGlobalMaterialOperationLocator;
  readonly sourcePath: string;
  readonly registeredMaterialRevision: string;
  readonly derivedContentProof?: string;
  readonly rawSourceWitness: string;
  readonly publication?: PiNativeGlobalMaterialPublication;
  readonly budget: null;
}
/** Main-created opaque intake capture; renderer-supplied JSON can never mint authority. */
export interface PiNativeGlobalMaterialCapture {
  readonly kind: 'native-global-material-capture';
}
export interface PiNativeSettingSource {
  readonly settingId: string;
  readonly relativePath: string;
  readonly source: PiNativeConsumedFileState;
}
export interface PiNativeChapterSourceBasis {
  readonly version: 1;
  readonly project: Readonly<Record<string, unknown>>;
  readonly style:
    | { readonly state: 'absent' }
    | { readonly state: 'present'; readonly sha256: string };
  readonly world:
    | { readonly state: 'absent' }
    | { readonly state: 'present'; readonly projectId: string; readonly valueSha256: string };
  readonly priorChapters: readonly {
    readonly chapterId: string;
    readonly relativePath: string;
    readonly sha256: string;
    readonly version?: number;
    readonly fileSource?: PiNativeConsumedFileState;
  }[];
  readonly document?: PiNativeConsumedFileState;
  readonly settings?: readonly PiNativeSettingSource[];
  readonly profile?: {
    readonly target: import('./researchAuthorApplication').AuthorProfileTargetWitness;
    readonly source: PiNativeConsumedFileState;
  };
}
export interface PiNativeChapterSourceValidator {
  readonly sourceRevisions: Readonly<Record<string, string>>;
  readonly validateSource: () => Promise<void>;
  readonly bindOperation: (operation: PiNativeOperationRef) => void;
}
/** Qualified producer writer face; consumers must use source-mutation evidence for every member. */
export const PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS = Object.freeze([
  'write_world_events',
  'amend_world_state',
  'chapter_write',
  'story_sync_apply',
  'promise_ledger_update',
  'arc_ledger_update',
  'info_release_map_update',
  'emotion_curve_update',
  'accept_chapter_candidate',
  'rewrite_passage',
  'outline_update',
  'scene_graph_update',
  'genre_contract_update',
  'asset_cards_update',
  'creative_brief_update',
  'creative_preferences_update',
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  'overview_update',
  'story_decisions_update',
  'setting_md_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'relationship_graph_undo',
  'relationship_graph_layout',
] as const);

export interface GatewayBlockedClaimDto {
  resourceId: string;
  toolId: string;
  holderInvocationId: string;
  updatedAt: string;
  detail: string;
  effects: string[];
}

export interface GatewayClaimsDesktopApi {
  listGatewayClaims(): Promise<GatewayBlockedClaimDto[]>;
  releaseGatewayClaim(input: {
    resourceId: string;
    reason?: string;
  }): Promise<{ ok: boolean; releasedCount: number; error?: string }>;
}
export interface PiNativeChapterSourceMutationReceipt {
  readonly kind: 'native-chapter-source-mutation';
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly mutation: {
    readonly version: 1;
    readonly targets: readonly (
      | {
          readonly kind: 'creative-field';
          readonly field: string;
          readonly before: {
            readonly fieldVersion: number;
            readonly valueSha256: string;
            readonly locked: boolean;
            readonly present: boolean;
          };
          readonly after: {
            readonly fieldVersion: number;
            readonly valueSha256: string;
            readonly locked: boolean;
            readonly present: boolean;
          };
        }
      | {
          readonly kind: 'world-project';
          readonly projectId: string;
          readonly before: { readonly valueSha256: string };
          readonly after: { readonly valueSha256: string };
        }
      | {
          readonly kind: 'chapter-source';
          readonly chapterId: string;
          readonly relativePath: string;
          readonly before: {
            readonly fileSha256: string | null;
            readonly chaptersSha256: string;
            readonly decisionsSha256: string;
            readonly fileSource?: PiNativeConsumedFileState;
          };
          readonly after: {
            readonly fileSha256: string | null;
            readonly chaptersSha256: string;
            readonly decisionsSha256: string;
            readonly fileSource?: PiNativeConsumedFileState;
          };
        }
      | {
          readonly kind: 'project-document';
          readonly before: PiNativeConsumedFileState;
          readonly after: PiNativeConsumedFileState;
        }
      | {
          readonly kind: 'project-meta';
          readonly before: { readonly overviewSha256: string; readonly immutable: string };
          readonly after: { readonly overviewSha256: string; readonly immutable: string };
        }
      | {
          readonly kind: 'story-decisions';
          readonly before: { readonly decisionsSha256: string };
          readonly after: { readonly decisionsSha256: string };
        }
      | {
          readonly kind: 'setting-file';
          readonly settingId: string;
          readonly relativePath: string;
          readonly before: PiNativeConsumedFileState;
          readonly after: PiNativeConsumedFileState;
        }
      | {
          readonly kind: 'author-profile';
          readonly targetSha256: string;
          readonly before: PiNativeConsumedFileState;
          readonly after: PiNativeConsumedFileState;
        }
    )[];
  };
}
export interface PiNativeChapterSourceReadReceipt {
  readonly kind: 'native-chapter-source-read';
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly occurrenceKey: string;
  readonly toolId: 'chapter_read' | 'read_chapters';
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly read: {
    readonly version: 1 | 2;
    readonly source?: PiNativeConsumedFileState;
    readonly chapterId: string;
    readonly relativePath: string;
    readonly sha256: string;
    readonly chapterVersion?: number;
    readonly range?: { readonly startLine: number; readonly endLine: number };
  };
  readonly delivered: { readonly sha256: string; readonly bytes: number };
}
export type PiNativeChapterSourceReceipt =
  | PiNativeChapterSourceMutationReceipt
  | PiNativeChapterSourceReadReceipt;
/** Opaque, main-created synchronous intake capture; objects fabricated by callers refuse. */
export interface PiNativeOperationCapture {
  readonly kind: 'native-operation-capture';
}
export interface PiNativeOperationRootInput
  extends Omit<
    PiNativeOneShotInput,
    'modelRef' | 'thinkingLevel' | 'fallbacks' | 'generation' | 'origin' | 'runPlan'
  > {
  readonly apiDefaultMaxOutputTokens?: number;
  readonly onOperationBound?: (operation: PiNativeOperationRef) => void | Promise<void>;
  readonly capture: PiNativeOperationCapture;
  readonly role: string;
  readonly rootCallKey: string;
  readonly sourceRevisions?: Record<string, string>;
  readonly validateSource?: () => void | Promise<void>;
}
/** Main-created opaque author retry intent; a JSON object cannot mint this capability. */
export interface PiNativeModelRetryCapture {
  readonly kind: 'native-model-retry-capture';
}

export interface PiNativeOperationOneShotInput
  extends Omit<
    PiNativeOneShotInput,
    'projectPath' | 'modelRef' | 'thinkingLevel' | 'fallbacks' | 'generation' | 'origin' | 'runPlan'
  > {
  readonly enhancedAttempt?: PiNativeEnhancedAttempt;
  /** Explicit normal author retry of a qualified pure model step; never replays an effect. */
  readonly modelRetryCapture?: PiNativeModelRetryCapture;
  readonly apiDefaultMaxOutputTokens?: number;
  readonly onOperationBound?: (operation: PiNativeOperationRef) => void | Promise<void>;
  readonly operation: PiNativeOperationRef;
  readonly role: string;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly sourceRevisions?: Readonly<Record<string, string>>;
  readonly validateSource?: () => void | Promise<void>;
}
export interface PiNativePreparationWitness {
  readonly kind: 'model-preparation';
  readonly projectPath: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly phase: 'generation';
  readonly ordinal: number;
  readonly attemptId: string;
}
export interface PiNativePreparationOneShotInput
  extends Omit<
    PiNativeOneShotInput,
    'modelRef' | 'thinkingLevel' | 'fallbacks' | 'generation' | 'origin' | 'runPlan' | 'history'
  > {
  readonly witness: PiNativePreparationWitness;
}
export interface PiNativeOperationUsageAttempt {
  readonly budgetUnits?: import('./piDurablePorts').PiBudgetUsageSummary;
  readonly attemptId: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly phase: string;
  readonly ordinal?: number;
  /** Immutable admitted assignment. It is not rewritten by a fallback. */
  readonly modelRef: ModelRef;
  readonly providerId: string;
  /** Main-recorded actual target; a provider claim is not a cash price or new grant. */
  readonly physicalTarget?: {
    readonly protocol:
      | CliProtocol
      | 'openai-compatible'
      | 'anthropic-compatible'
      | 'google-generative-ai'
      | 'google-vertex'
      | 'google-studio';
    readonly modelRef: ModelRef;
    readonly fallbackIndex: number;
  };
  readonly status: string;
  readonly usage?: PiNativeUsage;
  readonly tokens?: number;
  readonly observedTokens?: number;
  readonly budgetMode?: 'cli-observed';
  readonly reservedTokens: number;
  readonly heldTokens: number;
  readonly violation?: Readonly<Record<string, unknown>>;
}
export interface PiNativeOperationUsage {
  /** Native physical-attempt billing, separate from logical calls and token projections. */
  readonly budgetUnits?: import('./piDurablePorts').PiBudgetUsageSummary;
  readonly operations: readonly PiNativeOperationRef[];
  readonly complete: true;
  /** Known native tokens, including reported partial CLI counters. Unknown remainder stays held. */
  readonly totalTokens: number;
  /** Distinct native attempt rows, including admitted/unknown intents; status is retained. */
  readonly calls: number;
  readonly estimated: boolean;
  readonly heldTokens: number;
  readonly hasUnknown: boolean;
  readonly hasViolation: boolean;
  readonly byCallKey: readonly {
    readonly budgetUnits?: import('./piDurablePorts').PiBudgetUsageSummary;
    readonly callKey: string;
    readonly totalTokens: number;
    readonly calls: number;
    readonly heldTokens: number;
    readonly hasUnknown: boolean;
    readonly hasViolation: boolean;
    readonly attempts: readonly PiNativeOperationUsageAttempt[];
  }[];
}

/** Detached native entries. Consumers project these bytes; they never write them back as history. */
export interface PiNativeSessionHistoryEntry {
  readonly entryId: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface PiNativeSessionHistoryInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly limit?: number;
  /** Opaque host cursor, scoped to the mapped native conversation. */
  readonly cursor?: string;
  readonly sourceRevisions?: Record<string, string>;
  readonly abort?: AbortSignal;
}

export type PiNativeSessionHistoryResult =
  | {
      readonly status: 'ok';
      readonly sessionId: string;
      readonly conversationId: string;
      /** Oldest to newest within this page; nextCursor selects the preceding page. */
      readonly entries: readonly PiNativeSessionHistoryEntry[];
      readonly nextCursor?: string;
    }
  | { readonly status: 'error'; readonly error: string }
  | { readonly status: 'aborted' };

export interface PiNativeSessionForkInput {
  readonly projectPath: string;
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  /** Exact native identity returned by readNativeSessionHistory, never a business message ID. */
  readonly entryId: string;
  readonly sourceRevisions?: Record<string, string>;
  readonly abort?: AbortSignal;
}

export type PiNativeSessionForkResult =
  | {
      readonly status: 'ok';
      readonly sessionId: string;
      readonly conversationId: string;
      readonly sourceConversationId: string;
      readonly entryId: string;
    }
  | { readonly status: 'error'; readonly error: string }
  | { readonly status: 'aborted' };

// ── 注入端口（shell 装配；agent runtime 消费）──

/** Main-only explicit maintenance: opaque capture fixes the model/controls and a fresh native budget. */
export interface PiNativeSessionCompactionInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly capture: PiNativeOperationCapture;
  readonly instructions?: string;
  readonly sourceRevisions?: Record<string, string>;
  readonly validateSource: () => void;
  readonly abort: AbortSignal;
}
export type PiNativeSessionCompactionResult =
  | {
      readonly status: 'completed';
      readonly changed: boolean;
      readonly entryId?: string;
      readonly compactedCount: number;
    }
  | { readonly status: 'error'; readonly error: string }
  | { readonly status: 'aborted' };

export interface PiNativeDiscussionPlanInput {
  readonly operation: PiNativeOperationRef;
  readonly toolOccurrence: PiNativeLiveToolOccurrence;
  readonly params: import('./workbench-discussion').WorkbenchDiscussionRequest;
  /** Trusted workflow resolves defaults/pools exactly once before author sees the plan. */
  readonly resolvedModels: readonly ModelRef[];
  readonly tools: readonly PiNativeToolSpec[];
}
/** In-process readonly decision on an already-bound native operation. Neither a
 * renderer/model grant nor permission to choose a new account or budget. */
export interface PiNativeEnhancedDecisionInput {
  readonly operation: PiNativeOperationRef;
  readonly request: import('./decision').DecisionRequest;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly forceDirect?: boolean;
  readonly abort: AbortSignal;
  readonly validateSource?: () => void | Promise<void>;
}
/** Main-minted choice from the original role's frozen enhancement pool. */
export interface PiNativeEnhancedAttempt {
  readonly kind: 'native-enhanced-attempt';
}
export interface PiNativeEnhancedGoalRef {
  readonly operation: PiNativeOperationRef;
  readonly goalKey: string;
}
export interface PiNativeEnhancedGoalView {
  readonly ref: PiNativeEnhancedGoalRef;
  readonly family: PiNativeEnhancedGoalRunInput['family'];
  readonly running: boolean;
  readonly reasonCode?:
    | 'budget-paused'
    | 'classification-pending'
    | 'enhancement-not-effective'
    | 'goal-incomplete'
    | 'publication-uncertain'
    | 'evaluator-fault'
    | 'host-fault'
    | 'no-progress'
    | 'yield'
    | 'cancelled';
  readonly budget?: {
    readonly caps: import('./piDurablePorts').PiBudgetUnits;
    readonly known: import('./piDurablePorts').PiBudgetUnits;
    readonly held: import('./piDurablePorts').PiBudgetUnits;
    readonly hasUnknown: boolean;
    readonly hasViolation: boolean;
  };
  readonly completed: boolean;
  readonly stage: import('./enhancedGeneration').EnhancedGenerationStage;
  readonly processingReason?: string;
  readonly candidate?: { readonly id: string; readonly revision: number; readonly sha256: string };
  readonly revision: number;
  readonly publication: 'pending' | 'dispatching' | 'confirmed' | 'unknown';
  readonly canContinue: boolean;
  /** The goal is complete; its original durable workflow has a qualified,
   * receipt-bound paused continuation. Continue never reruns the goal here. */
  readonly originalWorkflowPending?: boolean;
}
export interface PiNativeEnhancedGoalControl {
  readonly authorAction: PiNativeEnhancedAuthorAction;
  readonly ref: PiNativeEnhancedGoalRef;
  readonly actionId: string;
  readonly expectedRevision: number;
  /** Explicit author addition to existing combined caps, never a legacy opt-in. */
  readonly additionalBudget?: import('./piDurablePorts').PiBudgetUnits;
}
/** Main-minted at the existing genuine author IPC boundary, never JSON/model data. */
export interface PiNativeEnhancedAuthorAction {
  readonly kind: 'native-enhanced-author-action';
}
export interface PiNativeEnhancedContentRatingProjection {
  readonly observationId: string;
  readonly targetKind: 'source' | 'candidate';
  readonly status: import('./contentRating').ContentRatingObservation['status'];
  readonly levels?: import('./contentRating').ContentRatingLevels;
  readonly complete: boolean;
  readonly cache: 'hit' | 'miss' | 'shared-inflight';
  readonly source?: import('./source-lifecycle').SourceRef;
  readonly coverage?: import('./contentRating').ContentRatingCoverage;
  readonly rubricVersion?: string;
  readonly observedAt?: string;
}
export interface PiNativeEnhancedGoalRunInput {
  readonly ref: PiNativeEnhancedGoalRef;
  readonly family:
    | 'write'
    | 'revise'
    | 'world-extraction'
    | 'setting-summary'
    | 'chat'
    | 'research';
  readonly role: string;
  readonly fields: readonly {
    readonly name: string;
    readonly type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  }[];
  /** Actual consumed, source-qualified bytes. Current task descriptions and
   * failed candidates are private requirements, never material projections. */
  readonly materials: readonly {
    readonly source: import('./source-lifecycle').SourceRef;
    readonly text: string;
  }[];
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly forceDirect?: boolean;
  readonly abort: AbortSignal;
  readonly validateSource: () => void | Promise<void>;
}
export interface PiNativeEnhancedGoalConsumer {
  /** No generation or tool execution during preparation. Native admission still
   * qualifies this actual child before each model/tool call. */
  prepareSolverTools?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly operation: PiNativeOperationRef;
    readonly modelRef: ModelRef;
    readonly toolCandidates: readonly PiNativeToolSpec[];
    readonly abort: AbortSignal;
    /** The original host raw-read path, qualified against this actual child
     * and live tool occurrence. Returns complete text, never a summary. */
    readonly readProjectReference: (input: {
      readonly operation: PiNativeOperationRef;
      readonly path: string;
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
    }) => Promise<string>;
  }): Promise<{
    readonly executeTool: PiNativeToolExecute;
    /** Preparation projection from the actual parent's coarse policy. The
     * native child's admitted pre-I/O hook refreshes its own live policy. */
    readonly initialTools: readonly PiNativeToolSpec[];
    readonly resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
    /** Release the private agent carrier after its native child has settled. */
    readonly dispose?: () => void;
  }>;
  /** Qualify a further revision against this confirmed native publication.
   * Read-only preparation; never replays the already-confirmed write. */
  preparePublishedRevision?(input: {
    readonly data: Readonly<Record<string, Json>>;
    readonly candidateSha256: string;
    readonly receipt: Json;
  }): Promise<boolean>;
  /** Explicit Continue only: resume the original durable workflow after the goal
   * completed. Normal hot execution returns to its already-running caller. */
  continueAfterCompleted?(): Promise<void>;
  /** The initial normal output and every retry are candidates until release. */
  normal(input: {
    readonly strategy: 'normal' | 'tagged';
    readonly attempt?: PiNativeEnhancedAttempt;
  }): Promise<
    | {
        readonly kind: 'candidate';
        readonly data: Readonly<Record<string, Json>>;
        readonly operation?: PiNativeOperationRef;
      }
    | { readonly kind: 'failed'; readonly safetyRefusal?: boolean }
  >;
  /** Same original native tool bridge; workspace tools are added by the host. */
  readonly executeTool: PiNativeToolExecute;
  /** Recompute the original role's visible subset using its live permission,
   * ancestor and skill policy. Required when its frozen manifest is nonempty. */
  readonly resolveTools?: NonNullable<PiNativeTurnInput['resolveTools']>;
  /** Original authorized whole-source reader; not summary/top-K or an arbitrary path. */
  readMaterial?(source: import('./source-lifecycle').SourceRef): Promise<{
    readonly source: import('./source-lifecycle').SourceRef;
    readonly text: string;
    readonly complete: boolean;
  }>;
  /** Uses the existing CAS/permission/effect path. No second write executor. */
  publish(input: {
    readonly data: Readonly<Record<string, Json>>;
    readonly candidateSha256: string;
  }): Promise<Json>;
  /** Re-read actual persisted/delivered state and receipts for this candidate. */
  validatePublished(input: {
    readonly data: Readonly<Record<string, Json>>;
    readonly receipt: Json;
  }): Promise<boolean>;
  /** Read original effect evidence after a crash; unknown effects must not replay. */
  reconcilePublication?(input: {
    readonly data: Readonly<Record<string, Json>>;
    readonly candidateSha256: string;
  }): Promise<
    { readonly status: 'confirmed'; readonly receipt: Json } | { readonly status: 'unknown' }
  >;
}
/** Rebuilds the original consumer from its persisted locator after restart. */
export interface PiNativeEnhancedGoalRestorer {
  readonly family: PiNativeEnhancedGoalRunInput['family'];
  restore(
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
  ): Promise<{
    readonly validateSource: () => void | Promise<void>;
    readonly consumer: PiNativeEnhancedGoalConsumer;
  }>;
}
export interface PiNativeEnhancedGoalRunResult {
  readonly view: PiNativeEnhancedGoalView;
  /** Released only when the real publication/effect validation completed. */
  readonly data?: Readonly<Record<string, Json>>;
  readonly receipt?: Json;
}
export type {
  PiNativeManualChapterAuthorRef,
  PiNativeManualChapterInput,
  PiNativeManualChapterView,
  PiNativeManualChapterContentQuestion,
  PiNativeManualChapterContentAnswer,
} from './manual-chapter';
export interface NativeDialoguePorts {
  /** Rebuilds the original chat consumer and frozen model without generating or
   * executing tools. The lazy bridge is invoked only by subsequent native work. */
  restoreNativeEnhancedDialogue?(
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    tools: {
      readonly executeTool: PiNativeToolExecute;
      readonly resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      readonly prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
    },
  ): Promise<{
    readonly validateSource: () => void | Promise<void>;
    readonly consumer: PiNativeEnhancedGoalConsumer;
    readonly modelRef: ModelRef;
    /** Host-qualified actual source assistant text, including private candidates.
     * Only the original tool guard consumes it; it is never public history. */
    readonly readSourceAssistant: (sourceMessageId: string) => Promise<string | undefined>;
  }>;
  resolveNativeEnhancedGoals?(
    input:
      | { readonly projectPath: string; readonly sessionId: string; readonly activityId?: never }
      | { readonly projectPath: string; readonly activityId: string; readonly sessionId?: never },
  ): Promise<
    | { readonly status: 'available'; readonly goals: readonly PiNativeEnhancedGoalView[] }
    | {
        readonly status: 'unavailable';
        readonly reason: 'mapping-unavailable' | 'not-armed' | 'checkpoint-unavailable';
      }
  >;
  prepareNativeEnhancedChapter?(input: {
    readonly operation: PiNativeOperationRef;
    readonly goalKey: string;
    readonly family: 'write' | 'revise';
    readonly chapterId: string;
    readonly runId: string;
    readonly preChainDirectCheck?: { readonly promptText?: string; readonly episodeId?: string };
  }): Promise<
    | {
        readonly ref: PiNativeEnhancedGoalRef;
        readonly materials: PiNativeEnhancedGoalRunInput['materials'];
        readonly directTrigger?: boolean;
        readonly directModelRef?: ModelRef;
        readonly directAttempt?: PiNativeEnhancedAttempt;
      }
    | undefined
  >;
  readNativeEnhancedChapterMaterial?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly source: import('./source-lifecycle').SourceRef;
  }): Promise<{
    readonly source: import('./source-lifecycle').SourceRef;
    readonly text: string;
    readonly complete: boolean;
  }>;
  qualifyNativeEnhancedChapterCandidate?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly candidateSha256: string;
  }): Promise<{
    readonly data: Readonly<Record<string, Json>>;
    readonly previousPublication?: { readonly candidateSha256: string; readonly receipt: Json };
  }>;
  readNativeEnhancedChapterPublication?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly candidateSha256: string;
    readonly receipt?: Json;
  }): Promise<
    { readonly status: 'confirmed'; readonly receipt: Json } | { readonly status: 'unknown' }
  >;
  /** Main/agent boot registration, not an IPC or a renderer/model grant. */
  registerNativeEnhancedGoalRestorer?(restorer: PiNativeEnhancedGoalRestorer): void;
  runNativeEnhancedGoal?(
    input: PiNativeEnhancedGoalRunInput,
    consumer: PiNativeEnhancedGoalConsumer,
  ): Promise<PiNativeEnhancedGoalRunResult>;
  /** One complete SearchBoost report at its original live dispatch occurrence.
   * Undefined means unarmed and never invokes normal. Leaves keep their original
   * roles and accounting; no additional report-generation model is introduced. */
  runNativeEnhancedResearchReport?(
    input: {
      readonly operation: PiNativeOperationRef;
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
      readonly abort: AbortSignal;
    },
    runner: {
      readonly normal: (input: {
        readonly strategy: 'normal' | 'tagged';
        readonly attempts: Readonly<
          Record<
            'search-boost-searcher-agent' | 'search-boost-summarizer-agent',
            PiNativeEnhancedAttempt
          >
        >;
      }) => Promise<
        | {
            readonly kind: 'candidate';
            readonly data: { readonly content: string };
            readonly operation?: PiNativeOperationRef;
          }
        | { readonly kind: 'failed' }
      >;
      readonly executeTool: PiNativeToolExecute;
      readonly resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      readonly prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
    },
  ): Promise<
    | { readonly content: string; readonly ref: PiNativeEnhancedGoalRef; readonly receipt: Json }
    | undefined
  >;
  /** Rebuilds the original aggregate runner without generating or dispatching tools. */
  restoreNativeEnhancedResearchReport?(
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    prepareRunner: (original: {
      readonly operation: PiNativeOperationRef;
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
      readonly params: Readonly<Record<string, Json>>;
      readonly modelRef: ModelRef;
    }) => Promise<
      Parameters<NonNullable<NativeDialoguePorts['runNativeEnhancedResearchReport']>>[1]
    >,
  ): Promise<{
    readonly validateSource: () => Promise<void>;
    readonly consumer: PiNativeEnhancedGoalConsumer;
  }>;
  runNativeEnhancedDecision?(
    input: PiNativeEnhancedDecisionInput,
  ): Promise<import('./decision').DecisionResult>;
  /** Readonly UI projection; candidates and private evaluator bodies are excluded. */
  readNativeEnhancedGoal?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
  }): Promise<PiNativeEnhancedGoalView | undefined>;
  listNativeEnhancedGoals?(input: {
    readonly operation: PiNativeOperationRef;
  }): Promise<readonly PiNativeEnhancedGoalView[]>;
  readNativeEnhancedContentRatings?(input: {
    readonly ref: PiNativeEnhancedGoalRef;
  }): Promise<readonly PiNativeEnhancedContentRatingProjection[]>;
  /** Genuine author control only. Continue keeps the same operation/holds/effects. */
  continueNativeEnhancedGoal?(
    input: PiNativeEnhancedGoalControl,
  ): Promise<PiNativeEnhancedGoalView>;
  cancelNativeEnhancedGoal?(input: PiNativeEnhancedGoalControl): Promise<PiNativeEnhancedGoalView>;
  proposeNativeAtlasSync(input: {
    operation: PiNativeOperationRef;
    toolOccurrence: PiNativeLiveToolOccurrence;
    params: import('./atlas-sync-review').AtlasSyncProposeParams;
    signal: AbortSignal;
  }): Promise<{
    selection: import('./atlas-sync-review').AtlasSyncProposalSelection;
    result: Json;
  }>;
  prepareNativeAtlasSyncReviewChild(input: {
    operation: PiNativeOperationRef;
    toolOccurrence: PiNativeLiveToolOccurrence;
    selection: import('./atlas-sync-review').AtlasSyncProposalSelection;
    childSessionId: string;
    childRequestId: string;
    signal: AbortSignal;
  }): Promise<{
    operation: NonNullable<PiNativeChildInput['operation']>;
    request: import('./atlas-sync-review').PiNativeAtlasSyncReviewRequest;
    promptVars: Record<string, string>;
  }>;
  completeNativeAtlasSyncReview(input: {
    operation: PiNativeOperationRef;
    toolOccurrence: PiNativeLiveToolOccurrence;
    selection: import('./atlas-sync-review').AtlasSyncProposalSelection;
    child: import('./atlas-sync-review').PiNativeCompletedAtlasSyncReviewLocator;
    signal: AbortSignal;
  }): Promise<Json>;
  readNativeAtlasSyncReview(input: {
    proposal: import('./atlas-sync-review').PiNativeAtlasSyncProposalLocator;
    child: import('./atlas-sync-review').PiNativeCompletedAtlasSyncReviewLocator;
    signal: AbortSignal;
  }): Promise<import('./atlas-sync-review').AtlasSyncReviewResult>;
  applyNativeAtlasSync(input: {
    operation: PiNativeOperationRef;
    toolOccurrence: PiNativeLiveToolOccurrence;
    selection: import('./atlas-sync-review').AtlasSyncProposalSelection;
    review: PiNativeLiveToolOccurrence;
    signal: AbortSignal;
  }): Promise<Json>;
  /** Read the original confirmed occurrence only; never replay or infer from current rows. */
  readNativeMentionByteAssembly?(input: {
    readonly operation: PiNativeOperationRef;
    readonly occurrenceKey: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
  }): Promise<NativeMentionByteAssemblyReceipt | undefined>;
  /** Genuine main manual author action only; never a model tool or serialized grant. */
  prepareNativeManualChapter?(input: {
    readonly request: import('./manual-chapter').PiNativeManualChapterInput;
    readonly capture: PiNativeOperationCapture;
  }): Promise<import('./manual-chapter').PiNativeManualChapterView>;
  readNativeManualChapter?(
    input:
      | { readonly author: import('./manual-chapter').PiNativeManualChapterAuthorRef }
      | { readonly operation: PiNativeOperationRef },
  ): Promise<import('./manual-chapter').PiNativeManualChapterView>;
  publishNativeManualChapterQuestion?(
    input: import('./manual-chapter').PiNativeManualChapterContentQuestion,
  ): Promise<void>;
  answerNativeManualChapterQuestion?(
    input: import('./manual-chapter').PiNativeManualChapterContentAnswer,
  ): Promise<boolean>;
  finishNativeManualChapter?(input: {
    readonly author: import('./manual-chapter').PiNativeManualChapterAuthorRef;
    readonly result: Json;
  }): Promise<void>;
  readNativeManualChapterLanding?(input: {
    readonly author: import('./manual-chapter').PiNativeManualChapterAuthorRef;
    readonly params: Readonly<Record<string, unknown>>;
  }): Promise<PiNativeChapterSourceMutationReceipt | undefined>;
  /** Main author action only; model tools/skills must never expose these ports. */
  prepareNativeSourceUpdate?(
    input: WorkbenchSourceUpdatePrepareInput,
  ): Promise<WorkbenchSourceUpdateView>;
  /** Qualified readonly facts, including cold storage without host construction. */
  readNativeSourceUpdate?(
    input: WorkbenchSourceUpdateReadInput,
  ): Promise<WorkbenchSourceUpdateView>;
  findNativeSourceUpdates?(
    input: WorkbenchSourceUpdateFindInput,
  ): Promise<WorkbenchSourceUpdateFindResult>;
  startNativeSourceUpdate?(
    input: WorkbenchSourceUpdateStartInput,
  ): Promise<WorkbenchSourceUpdateView>;
  cancelNativeSourceUpdate?(
    input: WorkbenchSourceUpdateActionInput,
  ): Promise<WorkbenchSourceUpdateView>;
  reconcileNativeSourceUpdate?(
    input: WorkbenchSourceUpdateActionInput,
  ): Promise<WorkbenchSourceUpdateView>;
  readNativeWorkbenchChildRoundAction?(input: {
    projectPath: string;
    sessionId: string;
    actionId: string;
  }): Promise<import('./workbench-discussion').WorkbenchChildRoundActionReceipt>;
  readNativeWorkbenchChildRoundTarget?(input: {
    projectPath: string;
    parentSessionId: string;
    sessionId: string;
    operation?: PiNativeOperationRef;
  }): Promise<import('./workbench-discussion').WorkbenchChildRoundTarget>;
  createNativeDiscussionPlan?(
    input: PiNativeDiscussionPlanInput,
  ): Promise<import('./workbench-discussion').WorkbenchDiscussionPlan>;
  readNativeDiscussionPlan?(input: {
    projectPath: string;
    sessionId: string;
    id: string;
  }): Promise<import('./workbench-discussion').WorkbenchDiscussionPlan>;
  /** Genuine author handler only, never a model/skill tool. Commit before resolving waiter. */
  answerNativeDiscussionPlan?(
    input: import('./workbench-discussion').WorkbenchDiscussionAnswer,
  ): Promise<import('./workbench-discussion').WorkbenchDiscussionPlan>;
  claimNativeDiscussionMember?(input: {
    operation: PiNativeOperationRef;
    toolOccurrence: PiNativeLiveToolOccurrence;
    params: { plan: import('./workbench-discussion').WorkbenchDiscussionPlanRef; memberId: string };
    childSessionId: string;
    childRequestId: string;
  }): Promise<import('./workbench-discussion').PiNativeDiscussionClaim>;

  migrateNativeWorkbenchHistory?(input: {
    projectPath: string;
    sessionId: string;
  }): Promise<import('./workbench').WorkbenchHistoryMigration>;
  /** Author-only bounded selected child read; never admission, recovery or a control grant. */
  readNativeWorkbenchTaskView?(
    input: import('./workbench-task-view').WorkbenchTaskViewInput,
  ): Promise<import('./workbench-task-view').WorkbenchTaskViewResult>;
  readNativeWorkbenchTarget?(input: {
    projectPath: string;
    sessionId: string;
  }): Promise<import('./workbench').WorkbenchMessageTarget | undefined>;
  /** Internal coarse child/tool face; native target/tool scope is checked separately at each effect. */
  readNativeWorkbenchPolicy?(input: {
    projectPath: string;
    sessionId: string;
  }): Promise<import('./workbench').WorkbenchState>;
  readNativeWorkbench?(input: {
    projectPath: string;
    sessionId: string;
  }): Promise<import('./workbench').WorkbenchAuthority | undefined>;
  requestNativeWorkbenchExecution?(input: {
    projectPath: string;
    sessionId: string;
    id: string;
    text: string;
    scope: import('./workbench').WorkbenchScope;
    expectedRevision: number;
  }): Promise<import('./workbench').WorkbenchAuthority>;
  /** Main author-input handler only. Never registered as a model/skill tool. */
  answerNativeWorkbenchExecution?(input: {
    projectPath: string;
    sessionId: string;
    id: string;
    questionId: string;
    text: string;
    allow: boolean;
    scope?: import('./workbench').WorkbenchScope;
    expectedRevision: number;
    readContext?: import('./read-context').ReadContextSelection;
  }): Promise<import('./workbench').WorkbenchAuthority>;
  /**
   * Typed request-local read context resolver (2026-10-22). Consumption-time binding: re-reads the
   * frozen workbench grant (or manual author packet) + current presentation-order witness inside the
   * native host; never minted from query params/editor state. Legacy grants without readContext stay
   * unavailable ('legacy-missing-evidence'), never reconstructed.
   */
  publishNativeReadContextQuestion?(
    input: import('./read-context-question').NativeReadContextQuestionInput,
  ): Promise<import('./read-context-question').NativeReadContextQuestion>;
  /** Main-only live writer capture; the owner and read scope are resolved from
   * the real write_chapter invocation. The context hash is only a CAS operand. */
  captureNativeResearchManifest?(
    input: import('./native-research-manifest').PiNativeResearchManifestCaptureInput,
  ): Promise<import('./native-research-manifest').PiNativeResearchManifestCapture>;
  /** Locators only. Reopens retained native evidence without resuming A. */
  readNativeResearchManifest?(
    locator: import('./native-research-manifest').PiNativeResearchManifestLocator,
  ): Promise<import('./native-research-manifest').PiNativeResearchManifestProjection>;
  observeNativeChapterWorldSource?(input: {
    operation: PiNativeOperationRef;
    toolOccurrence?: PiNativeLiveToolOccurrence;
    author?: import('./manual-chapter').PiNativeManualChapterAuthorRef;
  }): Promise<PiNativeChapterSourceBasis['world']>;
  answerNativeReadContextQuestion?(
    input: import('./read-context-question').NativeReadContextQuestionAnswer,
  ): Promise<void>;
  readNativeReadContext?(
    input: {
      projectPath: string;
      sessionId: string;
      episodeId?: string;
      expectedContextSha256?: string;
    } & (
      | {
          source: 'ordinary';
          originalRequestId: string;
          toolOccurrence?: PiNativeLiveToolOccurrence;
        }
      | { source: 'manual'; author: import('./manual-chapter').PiNativeManualChapterAuthorRef }
    ),
  ): Promise<
    | { status: 'qualified'; context: import('./read-context').NativeReadContext }
    | { status: 'unavailable'; reason: import('./read-context').ReadContextUnavailableReason }
  >;
  revokeNativeWorkbenchExecution?(input: {
    projectPath: string;
    sessionId: string;
    expectedRevision: number;
  }): Promise<import('./workbench').WorkbenchAuthority>;
  /** Main-only legacy producer archive. No model/renderer capability and no formal effect. */
  archiveNativeWorkbenchLegacyReview?(input: {
    projectPath: string;
    originSessionId: string;
    runId: string;
    chapterId: string;
    content: Json;
  }): Promise<import('./workbench').WorkbenchDraftRef>;
  writeNativeWorkbenchDraft?(input: {
    projectPath: string;
    sessionId: string;
    expectedVersion: number;
    draft: Omit<
      import('./workbench').WorkbenchDraft,
      'workId' | 'sessionId' | 'version' | 'updatedAtMs' | 'sourceQualifications'
    >;
  }): Promise<import('./workbench').WorkbenchDraft>;
  /** Raw historical snapshot only, no resume/claim/source eligibility. */
  readNativeWorkbenchCheckpointHistory?(input: {
    projectPath: string;
    sessionId: string;
    ref: PiNativeChapterCheckpointRef;
  }): Promise<string>;
  readNativeWorkbenchDiscussion?(input: {
    projectPath: string;
    sessionId: string;
    ref: import('./workbench').WorkbenchDiscussionRef;
  }): Promise<string>;
  readNativeWorkbenchDraft?(input: {
    projectPath: string;
    sessionId: string;
    ref: import('./workbench').WorkbenchDraftRef;
  }): Promise<import('./workbench').WorkbenchDraft | undefined>;
  /** Genuine author UI only. Includes excluded drafts; never registered as a model/skill tool. */
  browseNativeWorkbenchDrafts?(input: {
    projectPath: string;
    sessionId: string;
    query: string;
    offset?: number;
    limit?: number;
  }): Promise<import('./workbench').WorkbenchDraftDiscovery>;
  discoverNativeWorkbenchDrafts?(input: {
    projectPath: string;
    sessionId: string;
    query: string;
    offset?: number;
    limit?: number;
  }): Promise<{
    drafts: Omit<import('./workbench').WorkbenchDraft, 'body'>[];
    nextOffset?: number;
  }>;
  sendNativeWorkbenchMessage?(
    input: import('./workbench').WorkbenchMessageInput,
  ): Promise<import('./workbench').WorkbenchMessageReceipt>;
  /** Author inspector recovery only; immutable intake cursor, never a new input queue. */
  listNativeWorkbenchMessages?(input: {
    projectPath: string;
    sessionId: string;
    beforeEntryId?: string;
    limit?: number;
  }): Promise<import('./workbench').WorkbenchMessagePage>;
  readNativeWorkbenchMessage?(
    input: import('./workbench').WorkbenchMessageInput,
  ): Promise<import('./workbench').WorkbenchMessageReceipt>;
  cancelNativeWorkbenchMessage?(
    input: import('./workbench').WorkbenchCancelMessageInput,
  ): Promise<import('./workbench').WorkbenchCancelMessageResult>;
  controlNativeWorkbenchTask?(
    input: import('./workbench').WorkbenchControlInput,
  ): Promise<import('./workbench').WorkbenchControlReceipt>;
  prepareNativeWorkbenchEffect?(input: {
    projectPath: string;
    sessionId: string;
    originalRequestId: string;
    effect: import('./workbench').WorkbenchEffect;
  }): Promise<void>;
  assertNativeWorkbenchEffect?(input: {
    projectPath: string;
    sessionId: string;
    originalRequestId: string;
    effect: import('./workbench').WorkbenchEffect;
  }): Promise<void>;

  runNativeSessionCompaction?(
    input: PiNativeSessionCompactionInput,
  ): Promise<PiNativeSessionCompactionResult>;
  /** Qualified external carrier availability, distinct from the HTTP/native model probe. */
  supportsExternalModel?(ref: ModelRef | undefined): Promise<boolean>;
  resolveExternalTurnMode?(
    ref: ModelRef | undefined,
    hasTools: boolean,
  ): Promise<'text-only' | 'closure-tools' | undefined>;
  /** Read-only original live-tool qualification; a renderer locator never grants effects. */
  qualifyNativeAuthorProfileTool?(input: {
    readonly projectPath: string;
    readonly sessionId: string;
    readonly originalRequestId: string;
    readonly toolOccurrence: PiNativeLiveToolOccurrence;
    readonly params: Record<string, unknown>;
  }): Promise<{
    readonly projectPath: string;
    readonly conversationId: string;
    readonly toolTaskId: number;
  }>;
  /** Main-only synchronous enabled-role/model/manifest capture before the first await. */
  captureNativeAuthorOperation?(
    input: PiNativeAuthorOperationInput,
  ): PiNativeOperationCapture | undefined;
  createNativeChapterSourceValidator?(
    input: { readonly projectPath: string } & (
      | { readonly basis: PiNativeChapterSourceBasis; readonly operation?: never }
      | { readonly operation: PiNativeOperationRef; readonly basis?: never }
    ),
  ): Promise<PiNativeChapterSourceValidator>;
  runNativeOperationTool?<T>(
    input: PiNativeOperationToolInput,
    execute: (context: PiNativeOccurrenceContext) => Promise<T>,
  ): Promise<T>;
  readNativeOperationSourceReceipts?(input: {
    readonly operation: PiNativeOperationRef;
    readonly expectedSourceRevisions?: Readonly<Record<string, string>>;
  }): Promise<readonly PiNativeChapterSourceReceipt[]>;
  readNativeOperationSourceRevisions?(input: {
    readonly operation: PiNativeOperationRef;
  }): Promise<Readonly<Record<string, string>>>;
  /** Detached frozen role candidates; execution still validates exact manifest and current visibility. */
  readNativeOperationRoleToolCandidates?(input: {
    readonly operation: PiNativeOperationRef;
    readonly role: string;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  }): Promise<readonly PiNativeToolSpec[]>;
  /** Read the actual original's frozen role, without resolving current settings. */
  readNativeOperationRoleModel?(input: {
    readonly operation: PiNativeOperationRef;
    readonly role: string;
  }): Promise<ModelRef>;
  /** Private original assistant evidence for the existing tool guard, never a history projection. */
  readNativeOperationAssistantText?(input: {
    readonly operation: PiNativeOperationRef;
    readonly sourceMessageId: string;
  }): Promise<string | undefined>;
  readNativeOperationUsage?(input: {
    readonly operation: PiNativeOperationRef;
  }): Promise<PiNativeOperationUsage>;
  readNativeOperationFamilyUsage?(input: {
    readonly projectPath: string;
    readonly source: 'decon';
    readonly invocationKeyPrefix: string;
  }): Promise<PiNativeOperationUsage>;
  runNativeOperationRoot?(
    input: PiNativeOperationRootInput,
  ): Promise<PiNativeOneShotResult & { readonly operation: PiNativeOperationRef }>;
  runNativeOperationOneShot?(input: PiNativeOperationOneShotInput): Promise<PiNativeOneShotResult>;
  readNativeOperation?(input: {
    readonly projectPath: string;
    readonly source: string;
    readonly invocationKey: string;
    readonly attempt: number;
    readonly forCancellation?: true;
  }): Promise<PiNativeOperationRef | undefined>;
  persistNativeChapterCheckpoint?(input: {
    readonly projectPath: string;
    readonly parentSessionId: string;
    readonly operation: PiNativeOperationRef;
    readonly snapshot: unknown;
    readonly previous?: PiNativeChapterCheckpointRef;
    readonly claim?: PiNativeChapterCheckpointClaim;
  }): Promise<PiNativeChapterCheckpointRef>;
  readNativeChapterCheckpoint?(input: {
    readonly projectPath: string;
    readonly parentSessionId: string;
    readonly expectedRunId?: string;
    readonly forCancellation?: true;
    /** Exact current live author tool locator; main must independently qualify it. */
    readonly author?: {
      readonly originalRequestId: string;
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
      readonly params: unknown;
    };
  }): Promise<PiNativeChapterCheckpoint | undefined>;
  consumeNativeChapterCheckpoint?(input: {
    readonly checkpoint: PiNativeChapterCheckpointRef;
    readonly author?: {
      readonly originalRequestId: string;
      readonly toolOccurrence: PiNativeLiveToolOccurrence;
      readonly params: unknown;
    };
  }): Promise<PiNativeChapterCheckpointClaim>;
  cancelNativeOperation?(input: {
    readonly operation: PiNativeOperationRef;
    readonly reason?: string;
  }): Promise<{ readonly cancelledConversations: readonly string[] }>;
  runNativePreparationOneShot?(
    input: PiNativePreparationOneShotInput,
  ): Promise<PiNativeOneShotResult>;
  /** Narrow configured vision child of the existing exact completed/live original proof. */
  runNativeVisionOneShot?(input: PiNativeOneShotInput): Promise<PiNativeOneShotResult>;
  /** Current native history/branch capabilities. Missing injection must be explicitly refused. */
  readNativeSessionHistory?(
    input: PiNativeSessionHistoryInput,
  ): Promise<PiNativeSessionHistoryResult>;
  forkNativeSession?(input: PiNativeSessionForkInput): Promise<PiNativeSessionForkResult>;
  /** dialogue 轮次（sendMessage/streamMessage HTTP 车道）。 */
  runNativeTurn(
    input: PiNativeTurnInput,
    executeTool: PiNativeToolExecute,
  ): Promise<PiNativeTurnResult>;
  /** logical child 单次派发（独立 native conversation）。 */
  runNativeChild(
    input: PiNativeChildInput,
    executeTool: PiNativeToolExecute,
  ): Promise<PiNativeChildResult>;
  /** card run / follow-up（ownerless 持久会话 + typed run 记录）。 */
  runNativeCard(
    input: PiNativeCardRunInput,
    executeTool: PiNativeToolExecute,
  ): Promise<PiNativeCardRunResult>;
  /** card run 终封（结果/审查/hash 不可变落账）。 */
  sealCardRun(
    projectPath: string,
    runId: string,
    sealed: Record<string, unknown>,
  ): Promise<boolean>;
  /** 显式取消（ownerEpoch 门）。 */
  cancelCardRuns(input: PiNativeCardCancelInput): Promise<PiNativeCardCancelResult>;
  /** 外部桥 turn 历史/凭据回写（passive write；不触发 generation）。 */
  recordExternalTurn(input: PiNativeBridgeTurnInput): Promise<{ readonly nativeEntryId: string }>;
  /** Probes whether ref resolves to a non-CLI native model (CLI uses external bridge). */
  supportsNativeModel(ref: ModelRef | undefined): Promise<boolean>;
  /** In-memory query for whether native runtime is active for this project. */
  isProjectNativeActive(projectPath: string): Promise<boolean>;
  /** Single-shot native helper execution. */
  runNativeOneShot(input: PiNativeOneShotInput): Promise<PiNativeOneShotResult>;
  /** Cancels all native conversations originating from sessionId. */
  cancelNativeRun(input: {
    readonly projectPath: string;
    readonly sessionId: string;
    readonly reason?: string;
  }): Promise<{ readonly cancelledConversations: readonly string[] }>;
  /** World-state backfill gap planner port injected by shell. */
  planWorldBackfill?: import('./agent-resumability').PlanWorldBackfillPort;
  /** Stage 2: Daily chat CardOwner parallel board dispatch via shell sisterNetwork. */
  dispatchDeepCardBoard?: (
    input: import('./deepInquiry').CardBoardDispatchInput,
  ) => Promise<import('./deepInquiry').CardBoardRunView>;
  /** Stage 2: R40 read-only sidecar consultation on a completed card via shell sisterNetwork. */
  consultCompletedCard?: (
    input: import('./deepInquiry').DeepInquiryConsultInput,
  ) => Promise<import('./deepInquiry').DeepInquiryConsultResult>;
}

export type {
  WorkbenchAuthority,
  WorkbenchScope,
  WorkbenchEffect,
  WorkbenchAuthorityResult,
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
  WorkbenchControlInput,
  WorkbenchControlReceipt,
  WorkbenchDraft,
  WorkbenchDraftRef,
  WorkbenchDiscussionRef,
} from './workbench';
export {
  workbenchScopeSchema,
  workbenchAuthoritySchema,
  qualifyWorkbenchEffect,
  workbenchDraftStatusSchema,
} from './workbench';
