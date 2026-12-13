import type {
  PiNativeManualChapterView,
  PiNativeManualChapterContentQuestion,
} from '@closure/shared-contracts';
import type { ChapterAuthorReference, NativeTurnReference, ExplicitChildResult } from '../../types';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import {
  createSession,
  getSession,
  deleteSession,
  truncateSessionFromMessage,
  type TruncateSessionResult,
} from '../../agent/session';
import { listSessions, type PersistedContinuationRecord } from '../../agent/persistence';
import { generate } from '../../provider/ipc-provider';
import { type LeaderPersonaProvider } from '../../prompt/leaderPersona';
import { SkillRegistry } from '../../skill/runtime/registry';
import {
  type WorkflowExecutionContext,
  type WorkflowExecutionResult,
} from '../../skill/runtime/workflowExecutor';
import type { NormalizedSkill } from '../../skill/types';
import { type ArtifactStore } from '../../artifact/store';
import { buildSkillContext, type SkillRuntimeContext } from '../../context/builder';
import { type CompactedConversation } from '../../context/compaction';
import { type SummarizationGenerateFn } from '../../context/summarizer';
import {
  createContinuationSnapshot,
  restoreContinuationSnapshot,
  type ContinuationSnapshot,
} from '../../context/continuation';
import { RunStateStore, type RunCheckpoint, type RunStateSnapshot } from '../runState';
import { type PermissionService } from '../permission';
import {
  type NativeChapterOperation,
  type NativeChapterOperationInput,
  type NativeChapterWriterToolBridge,
} from '../../nodes/native-chapter-operation';
import type { SessionPermissionMode } from '../toolPolicy';
import type {
  AgentBehaviorMode,
  AgentSkillInfo,
  ArcProgressionGap,
  BalancedAskCategory,
  CommitmentEntry,
  CreativePreferences,
  MentionSignal,
  MethodologyRecommendationPayload,
  ModelRef,
  ParticipationGear,
  PiNativeOperationRef,
  PipelineStageFacts,
  ReExtractChapterResult,
  StaleChapterNoticeItem,
} from '@closure/shared-contracts';
import type {
  CardBoardDispatchInput,
  CardBoardRunView,
  DeepInquiryConsultInput,
  DeepInquiryConsultResult,
  NativeDialoguePorts,
  PiNativeChapterCheckpointRef,
  PiNativeChapterCheckpointClaim,
  PiNativeSessionHistoryResult,
  PiNativeToolSpec,
  PlanWorldBackfillPort,
} from '@closure/shared-contracts';
import type { GenerateFallbackEntry, ThinkingControl } from '@closure/shared-contracts';
import { type PiNativeRecoveredAuthorQuestion } from '@closure/shared-contracts';
import type { ToolResult } from '../../types';
import {
  type SubagentRuntime,
  type SubagentDispatchInput,
  type SubagentDispatchOutput,
} from '../subagent';
import { type WorldGenerationPublisher } from '../../nodes/world-state-backfill';
import {
  type CheckpointPolicy,
  type RunSnapshot,
  type RunSnapshotSummary,
} from '../../contracts/run';
import type { SkillRunState } from '../skillRunState';
import {
  type AuthorAnswer,
  type AuthorCandidate,
  type BgNotifyChannel,
  type BgTaskHandle,
  type BgTaskInitiator,
  type ChainStreamEvent,
  type ChildStreamEvent,
  type ConfirmationResolution,
  type PendingConfirmationState,
  type PendingQuestionState,
  type QuestionChannelRef,
  type ResumeBgTaskResult,
  type ResumeTurnInput,
  type RuntimeStreamEvent,
  type SessionMessage,
  type SessionState,
  type SkillExecutorInvokeOptions,
  type ExplicitChildInvokeOptions,
  type ExplicitChildTerminal,
  type ToolDefinition,
} from '../../types';
import { createQuestionChannel } from '../questionChannel';
import {
  type MethodologyJudgeInput,
  type MethodologyRecommendationItem,
} from '../methodologyRecommendation';
import { type AssetCardSummary, type ResearchRecommendationItem } from '../researchRecommendation';

export interface CreateSessionInput {
  id?: string;
  agentName: string;
  projectPath: string;
  mode?: SessionPermissionMode;
  behaviorMode?: AgentBehaviorMode;
  participationGear?: ParticipationGear;
  creationMode?: boolean;
  trackScope?: import('@closure/shared-contracts').SessionTrackScope;
  boundChapterId?: string;
}

/**
 * Anchor describing a selected passage's location for later relocation.
 * Mirrors the UI-side `SelectionAnchor`.
 */
export interface MessageSelectionAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  rangeHint: { from: number; to: number };
}

/**
 * A structured attachment carried on a message (not a file reference).
 * Selection attachments carry the quoted passage plus its source + anchor so the
 * runtime can render a structured reference block for the LLM. Chapter/file
 * attachments are lightweight pointers used as conversational context.
 */
export type MessageAttachment =
  | { type: 'chapter'; id: string; label: string }
  | {
      type: 'file';
      id: string;
      label: string;
      /**
       * 附件语义自证字段（task 09-01 agent-chat-attachments R1.2b/R1.2c，2026-09-01）：
       * mirror shared-contracts `FileAttachment`（contracts/attachment.ts，手动 keep-in-sync）。
       * 仅上传路径 set；既有 file 附件（open files / 结构 pattern / 资产图片）无字段，
       * renderAttachmentsIntoContent 走原分支零变化。additive optional 零迁移。
       */
      preview?: string;
      description?: string;
      /** description 生成时间（epoch ms）。 */
      describedAt?: number;
      /** 挂附件时文件最后改动时间（epoch ms）。 */
      fileMtime?: number;
    }
  | {
      type: 'selection';
      recallEvidence?: import('../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchRecallAttachment;
      id: string;
      label: string;
      text: string;
      sourceType: 'chapter' | 'file';
      chapterId?: string;
      filePath?: string;
      anchor: MessageSelectionAnchor;
    }
  | {
      /**
       * Chat 图片附件（task 09-01 B 波 R2.3 / dogfood #45）：mirror shared-contracts
       * `ImageAttachment`（contracts/attachment.ts，手动 keep-in-sync 既有惯例）。
       * 指针形态（path 项目相对 + b64hash 落盘字节指纹）——createUserMessage 提取进
       * `SessionMessage.images` 指针字段（jsonl 落盘 + messagesToPayload 组 image
       * parts 双消费），content 侧另有指针行保文本连续性；字节活（指针→b64/归一/
       * vision 路由/转述）全在 shell generate 缝——agent 零 FS（ADR-2）。
       */
      type: 'image';
      id: string;
      label: string;
      /** 项目相对路径（`inbox/images/<file>`）。 */
      path: string;
      /** 落盘图片字节的 sha256 指纹。 */
      b64hash: string;
    }
  | {
      /**
       * 跨会话引用附件（Wave 17）：mirror shared-contracts `SessionAttachment`。
       * `resolvedDigest` / `resolvedStatus` 仅由主进程壳层校验同项目归属后注入，绝不信任渲染端自报。
       */
      type: 'session';
      id: string;
      label: string;
      messageCount?: number;
      updatedAt?: number;
      resolvedDigest?: string;
    };

export interface SendMessageInput {
  childRoundActionId?: string;
  childRoundTarget?: import('../../../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchChildRoundTarget;
  sessionId: string;
  content: string;
  abortSignal: AbortSignal;
  attachments?: MessageAttachment[];
  /** Main-qualified recovery locators; the native host proves the immutable source again. */
  recoveredAuthorQuestion?: PiNativeRecoveredAuthorQuestion;
  /**
   * D5 run-budget（§5f.1）：普通 originating-run 的 trusted 计划声明（仅 planId
   * 引用——ceiling 由宿主侧 trusted store 解析；renderer/caller 数值不是权威，
   * 生产装配在 agentIpc 经 resolveOrdinaryRunPlan 单源选择）。additive optional
   * ——缺省 undefined = 既有 standalone/undeclared 语义零变化。声明 + host 侧
   * 不可解析 = turn 侧 typed 拒（fail-closed 零 I/O）。
   */
  runPlan?: { readonly planId: string };
  /**
   * 显式回合恢复指令（additive optional）：
   * - mode='continue'：从 'error' / 'interrupted' / 'aborted' 原地继续，不追加重复用户气泡，保留已落盘 native 工具回执与 aborted_partial 半截衔接；
   * - mode='rerun'：不追加重复用户气泡，重跑目标用户回合。
   */
  resumeTurn?: ResumeTurnInput;
  /**
   * 2A 写后改稿防遗忘（WS-3）：当前项目已修改但尚未完成 E 段同步的章节清单（可选每轮直传覆盖；
   * 缺省时由 WorkflowRuntimeOptions.listStaleChapters 实时读取）。
   */
  staleChapters?: readonly StaleChapterNoticeItem[];
  /** 生图工作台内存态实时草稿摘要（可选每轮直传覆盖；缺省时由 WorkflowRuntimeOptions.getLiveStudioDraftSummary 读取）。 */
  liveStudioDraftSummary?: LiveStudioDraftBriefSummary | null;
}

/** 轻量级生图工作台活跃状态摘要（仅用于 session_state_note 提示与 Level-2 自动展开）。 */
export interface LiveStudioDraftBriefSummary {
  readonly tabCount: number;
  readonly activeTabTitle?: string;
  readonly lockedStylePackName?: string;
}

/** Wave 18B：轻量级活体缺口树实时摘要（仅注入 SHA-256 尾部 session_state_note，零破坏前缀缓存）。 */
export interface LiveInquiryTreeRunBrief {
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly executionMode: string;
  readonly currentMaxDepthReached: number;
  readonly maxDepth: number;
  readonly completedNodes: number;
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly awaitingPrompts: ReadonlyArray<{
    readonly nodeId: string;
    readonly title: string;
    readonly realDepth: number;
    readonly kind: string;
    readonly summary: string;
  }>;
  readonly topOpenGap?: string;
  readonly decidedConstraints: readonly string[];
}

/** Wave 18B+18C：活跃共读 Reading DAG 实时摘要（与活体缺口树并列进 SHA-256 尾部注释，零破前缀缓存）。 */
export interface LiveReadingGraphBriefSummary {
  readonly totalSessions: number;
  readonly totalTurns: number;
  readonly summaryLines: readonly string[];
}

export interface LiveInquiryTreeBriefSummary {
  readonly activeRunCount: number;
  readonly runs: readonly LiveInquiryTreeRunBrief[];
  readonly readingGraph?: LiveReadingGraphBriefSummary;
}

export interface StreamMessageInput extends SendMessageInput {
  sendEvent: (event: RuntimeStreamEvent) => void;
  /**
   * dogfood R2 #93（2026-08-28）：user 消息 kind 盖章（当前唯一生产调用方 =
   * notifyLeaderChainCompleted 的 'chain_completed_event' 系统事件回注）。additive optional
   * ——缺省无 kind（既有 streamMessage 调用点零变化）。jsonl 落盘带 kind 可审计；UI 对
   * user 消息不消费 kind（普通气泡）。
   */
  messageKind?: SessionMessage['kind'];
}

/** 链完成回注 payload（shell resume handler 从 RunChapterChainSummary + 本地量组装）。 */
export interface ChainCompletedEventPayload {
  /** 链 run 标识——幂等键（同 sessionId 同 runId 不重复回注）。 */
  runId: string;
  /** Optional project path used for wakeup disk reload and project-scoped deferral. */
  projectPath?: string;
  /** 章节标题（summary.draftTitle）；缺省字段整行省略（宁缺毋滥）。 */
  chapterTitle?: string;
  /** 章节 id（resume input 直传优先 / chapter_accept.chapterId）。 */
  chapterId?: string;
  /** 字数（summary.draftWordCount）。 */
  wordCount?: number;
  /** 路由判定（summary.routeDecision.decision，如 accept_as_truth / escalate_user）。 */
  routeDecision?: string;
  /** 路由理由（summary.routeDecision.reason）。 */
  routeReason?: string;
  /** 审读结论（summary.reviewVerdict，如 pass）。 */
  reviewVerdict?: string;
  /** true = chapter_accept 已直落 chapters/（#93 P0-2 chapterPersisted）。 */
  chapterPersisted?: boolean;
  /** true = envelope 待作者人审（chapter_accept 在但未落盘——review 档返 UI pendingPatch）。 */
  acceptPendingReview?: boolean;
  /** accept 候选缺省原因（no-draft / no-chapter / no-nowiso；有才传）。 */
  acceptSkipReason?: string;
  /** story-sync 反哺补丁条数（summary.storySync.patches.length；0/缺省不注行）。 */
  storySyncPatchCount?: number;
  /** story-sync 已自动落盘的字段清单（auto 档 storySyncLanded.fields）。 */
  storySyncLandedFields?: string[];
  /**
   * 链流程重排 W2（完成事实扩展——提取统计/终稿标记/终弃标记进完成事实）：
   * arcBeatCount = 本章写时声明的弧节拍数（summary.arcEmergenceBeats.length；提取统计面）。
   */
  arcBeatCount?: number;
  /**
   * W2（R4c / AC2c）：E 段提取失败章标——终稿已定（route accept）但提取段 error 中断。leader 汇报
   * 须如实告知「正文已落盘 + 衍生状态待重提取」（re-extract-chapter 修复通道，W4 落地）。
   */
  derivationStale?: true;
  /** W2（hardEscalate='auto'）：cap 超限但去味门禁已过 → 采信终稿落盘的「环未收敛」标记（上报非阻断）。 */
  loopUnconverged?: true;
  /** 终态附带错误（summary.errors 非空才传——leader 汇报需如实转达）。 */
  errors?: string[];
}

/** bg 完成事件的结构化事实（wake 回注 + 队列聚合渲染共用；digest = registry promptDigest 同源）。 */
export interface BgCompletedEventInfo {
  taskId: string;
  role: string;
  childSessionId: string;
  /** 派发 prompt 首 120 字（registry promptDigest 同源——渲染只做折行规整，无二次截断）。 */
  digest: string;
  /** 仅 failed 携带（如实转达失败原因）。 */
  error?: string;
}

export interface ExecuteSkillRequest {
  input?: string;
  artifactIds?: string[];
  referenceIds?: string[];
}

export interface ExecuteSkillResponse extends WorkflowExecutionResult {
  continuation: ContinuationSnapshot & { continuationId: string };
}

export interface ContinuationSummary {
  continuationId: string;
  sessionId: string;
  createdAt: number;
  summary: string;
  workflowState: {
    activeSkill?: string;
    checkpoints: string[];
    currentNodeId?: string;
    skillRunState?: ContinuationSnapshot['workflowState']['skillRunState'];
  };
}

export interface RestoredContinuationResponse {
  sourceSessionId: string;
  continuationId: string;
  session: SessionState;
  summary: string;
  tail: SessionMessage[];
  workflowState: {
    activeSkill?: string;
    checkpoints: string[];
    currentNodeId?: string;
    skillRunState?: ContinuationSnapshot['workflowState']['skillRunState'];
  };
}

export interface ManualCompactionOptions {
  windowTokens?: number;
  /** Main commits an exact native summary/cutoff; the business transcript stays presentation-only. */
  nativeCompact?: () => Promise<{ changed: boolean; compactedCount: number }>;
  /** Main supplies a fresh maintenance operation; old messages are content only. */
  generate?: SummarizationGenerateFn;
  abort?: AbortSignal;
  validateSource?: () => void;
}

export interface WorkflowRuntime {
  atlasSyncPropose: NonNullable<import('../../types').SkillExecutorRef['atlasSyncPropose']>;
  atlasSyncReview: NonNullable<import('../../types').SkillExecutorRef['atlasSyncReview']>;
  atlasSyncApply: NonNullable<import('../../types').SkillExecutorRef['atlasSyncApply']>;
  createSession(input: CreateSessionInput): SessionState;
  getSession(id: string, projectPath?: string): SessionState | undefined;
  setSessionPermissionMode(id: string, mode: SessionPermissionMode): boolean;
  /** Main author-entry adapter only: refreshes the actual host authority even while a question tool waits. */
  refreshWorkbenchAuthority(
    id: string,
  ): Promise<import('@closure/shared-contracts').WorkbenchAuthority>;
  /** Story 3.1: set leader native turn behavior mode (normal/discuss/plan). Refuses while running (next turn picks up), mirroring setSessionPermissionMode. */
  setSessionBehaviorMode(id: string, behaviorMode: AgentBehaviorMode): boolean;
  /**
   * 9.8 创作模式（design D1/§3）：会话级创作模式标志 setter——开启后 buildMainRunConfig 注入
   * 议会协议段（「开启后协议段生效 + 议会工作流可达」）。Session 级持久化；运行中拒改（协议段
   * 在 turn 开始装配，下一轮生效，mirror setSessionBehaviorMode）。**运行时 boolean 校验**
   * 第二防线（mirror setSessionParticipationGear：IPC 边界与 runtime 双防线）。
   */
  setSessionCreationMode(id: string, creationMode: boolean): boolean;
  /**
   * Story 3.5: set the leader's participation gear (smart/steer/balanced/hands_off) + balanced 档圈类别 /
   * hands_off trustAdjudication（additive optional 只更新显式提供的键）。Session 级持久化；运行中拒改
   * （下一轮生效，mirror setSessionBehaviorMode）。**运行时 enum 校验**（3.1 CR-003 教训：无校验=边界
   * 裸奔——IPC 边界与 runtime 双防线）。chat 指令中途调档走 leader 的 set_participation_gear 工具
   * （mid-run 直接字段更新，「下一场生效」语义）。
   */
  setSessionParticipationGear(
    id: string,
    gear: ParticipationGear,
    options?: { balancedAskCategories?: BalancedAskCategory[]; trustAdjudication?: boolean },
  ): boolean;
  listSessions(projectPath?: string): { sessions: ReturnType<typeof listSessions> };
  renameSession(
    id: string,
    title: string,
    projectPath?: string,
  ):
    | { ok: true; sessionId: string; title: string; titleSource: 'manual' }
    | { ok: false; reason: 'invalid-title' | 'not-found' };
  /**
   * U-501（design §2）：删除会话；`cascadeChildren` 开启时先枚举 child 后代闭包
   * （parentId + children[] 双源并集，谓词限定 sessionRole === 'child'——fork 绝不级联，
   * visited 环守卫）并逐个单删（内聚 bg cancel / 提问通道 / 链守卫释放 + loadSession
   * 磁盘兜底），最后删自身。缺省（opts 缺席 / cascadeChildren falsy / projectPath
   * 缺席）零进级联分支 = 单删现行为（re-extract finally 清 stub 的缺省路径不受扰动）。
   * 返回删除面 `{ deleted: [自身, ...后代] }`（自身内存/磁盘均无时如实不含自身）。
   */
  deleteSession(
    id: string,
    projectPath?: string,
    opts?: { cascadeChildren?: boolean },
  ): { deleted: string[] };
  /**
   * U-501 W2（design §3）：child 后代闭包枚举**只读面**——shell delete-session 守卫
   * 「级联将波及的 id 集」的后代枚举单源（与 deleteSession 实际级联面零漂移——同一
   * collectChildDescendantIds 谓词，含 fork 不穿透 + visited 环守卫）。薄封装，不删不改；
   * projectPath 缺席返 []（无磁盘可枚举）。
   */
  listChildDescendants(id: string, projectPath?: string): string[];
  /**
   * 从此截断（dogfood 2026-08-21）：丢弃 messageId 及其后的全部消息（内存+JSONL+索引
   * 一致）。**纯对话尾巴闸门**：被截区间含任何工具痕迹一律拒绝（副作用留在世上而历史
   * 忘了它 = 分叉 bug 源）；运行中拒绝。详 session.ts truncateSessionFromMessage。
   */
  truncateSessionFromMessage(id: string, messageId: string): TruncateSessionResult;
  getRunState(sessionId: string): RunStateSnapshot | undefined;
  abortRun(sessionId: string): boolean;
  resumeRun(sessionId: string): RunCheckpoint | undefined;
  /**
   * Story 4.3 Step 3：清链段 chainSnapshot（resume-chapter-chain action='abort' 入口）。
   * 返是否有既有 chainSnapshot 被清（caller 出文案用）。详 RunStateStore.clearChainSnapshot。
   */
  clearChainSnapshot(sessionId: string): boolean;
  cancelChapterOperation(
    sessionId: string,
    projectPath?: string,
    expectedRunId?: string,
  ): Promise<void>;
  loadChainSnapshotForResume(
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
  ): Promise<RunSnapshot | undefined>;
  claimChapterSnapshotForResume(
    sessionId: string,
    projectPath: string,
    expectedRunId?: string,
  ): Promise<void>;
  releaseChapterSnapshotResume(sessionId: string): void;
  captureChapterRoleToolCandidates(
    permissionMode: SessionPermissionMode,
    purpose?: 'manual-chapter',
  ): Readonly<Record<string, readonly PiNativeToolSpec[]>>;
  runManualChapter(
    view: PiNativeManualChapterView,
    abort: AbortSignal,
    assertAssociation: () => void,
    emitChainEvent?: (event: import('../../types').ChainStreamEvent) => void,
    resumeExisting?: true,
  ): Promise<import('../../types').ToolResult>;
  publishManualChapterQuestion(input: PiNativeManualChapterContentQuestion): Promise<void>;
  /**
   * 2026-10-22 read-context（backend macro Q1/Q12/CR6）：write_chapter 消费点请求局部阅读上下文
   * 解析 seam。native host 唯一构造（grant/answer 重读）；seam 返 undefined = host 未接线
   * （legacy shell/测试 stub），消费方按 unresolved 处理不丢弃 T-bound 产物。签名 mirror
   * types.ts SkillExecutor.resolveNativeReadContext。
   */
  resolveNativeReadContext(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    episodeId: string | undefined,
  ): Promise<import('@closure/shared-contracts').NativeReadContextResolution | undefined>;
  qualifyChapterLanding(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    chapterId: string,
    create: boolean,
  ): Promise<boolean>;
  landChapterCandidate(
    sessionId: string,
    candidate: import('@closure/shared-contracts').ChapterAcceptArtifact,
    original: ChapterAuthorReference,
    abort: AbortSignal,
    createPlan?: NonNullable<
      ReturnType<typeof import('@closure/shared-contracts').planAutoCreateChapter>
    >,
    episodeId?: string,
    enhanced?: {
      ref: import('@closure/shared-contracts').PiNativeEnhancedGoalRef;
      candidateSha256: string;
    },
  ): Promise<import('../../types').ToolResult>;
  prepareChapterOperation(
    sessionId: string,
    artifacts: Record<string, unknown>,
    control: NativeChapterOperationInput,
  ): Promise<void>;
  prepareChapterContinuation(
    sessionId: string,
    params: { episodeId: string; chapterBrief?: unknown },
    original: import('../../types').NativeTurnReference | undefined,
    validateBrief?: (brief: unknown) => void,
  ): Promise<{ runId: string; replan: boolean } | undefined>;
  runChapterAuthorAction<T>(
    sessionId: string,
    params: {
      chapterId: string;
      runId: string;
      candidate: unknown;
      storyDecisions?: unknown;
      createPlan?: unknown;
      episodeId?: string;
    },
    execute: (
      occurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
    ) => Promise<T>,
    actionKey?: string,
  ): Promise<T>;
  applyChapterStorySync(
    sessionId: string,
    payload: NonNullable<RunSnapshotSummary['storySync']>,
    original: ChapterAuthorReference,
    abort: AbortSignal,
  ): Promise<import('../../types').ToolResult>;
  /**
   * Story 4.3 Step 3：读链段 chainSnapshot（resume-chapter-chain 入口读 episodeId 等 for onAccept 闭包）。
   * 读回入口（design §3.3 / RunStateStore.getChainSnapshot）；返 RunSnapshot 引用或 undefined。
   */
  getChainSnapshot(sessionId: string): import('../runState').RunStateSnapshot['chainSnapshot'];
  registerPendingConfirmation(
    sessionId: string,
    toolName: string,
    input: unknown,
  ): PendingConfirmationState;
  getPendingConfirmation(sessionId: string): PendingConfirmationState | undefined;
  resolveConfirmation(sessionId: string, callId: string, approved: boolean): ConfirmationResolution;
  /**
   * 9.3 强制选择（W2 / design §2.2）：ask_author 提问通道——登记一条待答提问（mirror
   * registerPendingConfirmation 键控面；multi-slot questionId 键）。promise 挂起面在通道内；
   * 直调面（测试 / 未来 IPC 入口）不携 run abort 信号。resolveQuestion 是回传出口（W3 IPC
   * `agent:resolve-question` 消费）；listPendingQuestions 供 UI 恢复对账（D10）。
   */
  registerPendingQuestion(
    sessionId: string,
    input: { question: string; candidates?: AuthorCandidate[] },
  ): PendingQuestionState;
  /**
   * 返回值 `fallback?: true`（9.3 CR-1 / D15 运行时半件，2026-09-23 CR 批 A）：标记本答案走的是
   * meta 兜底路径（重启后通道 promise 已亡，run 不在等它）——shell/UI 据此**不翻 running**，改
   * toast 引导用户手动续跑（答案已以用户可见消息落会话历史，下次 run 由 leader 消费）。通道
   * 正常解挂路径不带该标记（返回原样 answer）。
   */
  resolveQuestion(
    sessionId: string,
    questionId: string,
    answer: AuthorAnswer,
    projectPath?: string,
  ): AuthorAnswer & { fallback?: boolean };
  listPendingQuestions(sessionId: string, projectPath?: string): PendingQuestionState[];
  /**
   * F-501（桥车道方法论回路件入面批）：提问通道窄面直曝——shell 桥本地执行缝
   * （executeBridgeToolCall 自建 ToolContext）经 SkillExecutorRef.questionChannel 取本实例
   * 注入 ctx，桥车道 ask_author 与 leader native turn 车道同源同通道（register 挂起 + 事件经
   * onRuntimeEvent 泵；resolve 走既有 resolveQuestion IPC 面）。
   */
  readonly questionChannel: QuestionChannelRef;
  /**
   * F-501：解挂该会话全部仍挂起提问（逐条 aborted + meta 清写 + question_resolved 事件）。
   * 消费点 = shell 桥 turn 生产 finally（孤儿清扫——turn 已终而提问仍 pending 时，答案将
   * 无处回灌，须收口防 UI 卡滞留/静默丢答案）。幂等（无 pending 零操作）；abortRun 的
   * 通道 belt 与本方法同源（questionChannel.abortSession），不新增语义。
   */
  abortPendingQuestions(sessionId: string): void;
  dispatchSubagent(input: SubagentDispatchInput): Promise<SubagentDispatchOutput>;
  runSubagent(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: SkillExecutorInvokeOptions,
  ): Promise<{ content: string }>;
  canRunExplicitChildren?(sessionId: string): Promise<boolean>;
  /**
   * 09-21-subagent-bg-decouple（design §1.2 / R1）：后台子 agent 派发入口——spawn_agent_bg 工具经
   * ctx.skillExecutor.runSubagentBackground 到此。经 BgTaskRegistry.dispatchBg（容量帽 + 登记 + 落盘
   * 镜像）→ SubagentRuntime.dispatchBackground（同一条 child native turn 路径：createChildSession +
   * narrowPermission + runChildAgent；不 await、finally 豁免 evict、子 run 走自身 sessionId 的
   * beginRun 生命周期、独立 AbortController 不透传 leader ctx.abort）。**立即同步返句柄**（不等首
   * LLM 帧——起点可见由 runChildAgent 的 started 事件兜底，经 runtime 事件泵广播）。
   *
   * 🔑 与 runSubagent 的差异（design §5）：child 事件**不接 caller 的 emitChildEvent**（leader turn
   * 的 sendEvent 便车随 turn 结束而亡），改接 `onRuntimeEvent` 运行时级广播泵（载荷带自身 child sid，
   * shell agentIpc 广播 agent:stream-event）。child 消息落盘走 runChildAgent 的 persistChildMessages
   * （bg 路径 onMessage 双写——检视图 fetch 对账 + 重启可追前提，D9/P2）。
   *
   * @param options.spawnDepth 入口 spawnDepth（leader→子 agent depth+1，深度闸照用）。
   * @param options.notify 结果送达通道（缺省 'toast'；消费面在 W2）。
   * @returns BgTaskHandle（taskId / childSessionId / role / status:'running'）。
   * @throws BgCapacityError 同项目在跑后台任务达 MAX_BG_PER_PROJECT（工具层转响亮拒绝文案）。
   */
  runSubagentBackground(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: { spawnDepth?: number; notify?: BgNotifyChannel },
  ): BgTaskHandle;
  /** Resume an interrupted or failed background task from its saved child session checkpoint. */
  resumeBgTask(
    taskId: string,
    options?: {
      projectPath?: string;
      initiatedBy?: BgTaskInitiator;
      additionalPrompt?: string;
      newParentSessionId?: string;
    },
  ): Promise<ResumeBgTaskResult>;
  /**
   * Story 4.5：派发 leader 侧工具子 agent（yaml 契约驱动，design §3.3 / D1-b / implement.md WP3a）。
   *
   * runChildAgent 变体——读 `prompts/<role>.yaml`（ADR-4 单契约源）取 system + user 模板，caller 传
   * vars + allowedTools。经 SubagentRuntime.dispatch（同 runChapterChain / runSubagent 模式：createChildSession
   * + narrowPermission + evict）。子 session 跑 native turn（system = yaml system + baseRuntimeSystemPrompt；
   * tools = allowedTools 过滤）。只返 `{content}`（context isolation）。
   *
   * 消费者：leader `write_chapter` tool（Director / 裁决器 / revision-optimizer 等，经 ctx.skillExecutor）+
   * dogfood `closure:run-chapter-chain` IPC（经 getAgentRuntime）。
   *
   * @param parentSessionId  leader / stub parent 会话（dispatchSubagent 父）。
   * @param role             prompts/<role>.yaml 的 role（如 'director-agent'）。
   * @param vars             user 段 `{{var}}` 渲染变量。
   * @param options.abort    子 agent abort 信号（缺省新建 controller）。
   * @param options.spawnDepth 入口 spawnDepth（leader→子 agent depth+1，兄弟于 leader→chain，不触 depth+2）。
   * @param options.emitChildEvent 子 agent 事件冒泡（可选）。
   * @param options.allowedTools 可见工具白名单（缺省→全工具，慎用）。
   * @param options.modelOverride 9.8 W1：per-spawn 模型覆盖——显式 `${keyId}::${modelId}` ref
   *   或 `pool:<池名>` 引用（随机家族去重抽取 + 窗口/thinking 按 ref 重算跟随）。编排参数
   *   非用户控制面（2026-08-21 决策 6dc39ac3——消灭的是工作台 per-session 选择器）。
   * @param options.sceneTag 9.8 W3：场景计量标签（'model-selected' 事件携带；议会派发件传 'council'）。
   * @returns `{content}` —— 子 agent assistant 内容（caller 按 role 的输出契约 parse）。
   *   9.8 W2：modelOverride 在场时附加 `resolvedModelRef`（实收 ref——议会候选模型署名数据源）。
   */
  planWorkbenchDiscussion: NonNullable<
    import('../../types').SkillExecutorRef['planWorkbenchDiscussion']
  >;
  publishReadContextQuestion: NonNullable<
    import('../../types').SkillExecutorRef['publishReadContextQuestion']
  >;
  observeNativeChapterWorldSource: NonNullable<
    import('../../types').SkillExecutorRef['observeNativeChapterWorldSource']
  >;
  readWorkbenchDiscussion: NonNullable<
    import('../../types').SkillExecutorRef['readWorkbenchDiscussion']
  >;
  runResearchReport: NonNullable<import('../../types').SkillExecutorRef['runResearchReport']>;
  runChapterArcAuditAction: NonNullable<
    import('../../types').SkillExecutorRef['runChapterArcAuditAction']
  >;
  runAgentWithExplicitSystem(
    parentSessionId: string,
    role: string,
    vars: Record<string, string>,
    options?: ExplicitChildInvokeOptions,
  ): Promise<ExplicitChildResult>;
  /**
   * Story 4.0 写章战术链段入口（design §4.7 / implement.md 5.2）。
   *
   * leader 经 SubagentRuntime.dispatch 派发一个 chapter-chain child session，complete 回调内跑 runChain
   * （6 节点链段 + revision 闭环）。**Context isolation**：链段只回 RunSnapshotSummary（summarizeRunSnapshot
   * 抽 status/routeDecision/reviewVerdict/draftTitle/wordCount/errors，不灌内部 trace / 全量 artifacts）。
   *
   * @param parentSessionId leader 会话（dispatchSubagent 父）。
   * @param initialArtifacts 链段注入的上游 artifact（scene_graph / settings_context / chapter_brief_input /
   *   promise_registry；链段不从 intake 重跑，spec line 35/124）。
   * @param options.requirement 本章需求描述（brief-compiler 作 episodeId 兜底）。
   * @param options.abort 链段 abort 信号（abort → runChain 抛 ChainAbortedError → 返 status='aborted' summary）。
   * @param options.onAccept 4.1 Step 4：accept 分支回调（产 chapter_accept artifact，不写盘）。入口层
   *   （write-chapter tool / closureChainIpc）提供，闭包捕获 project 数据做 chapterId 解析。
   * @param options.nowISO 4.1 Step 4：入口注入 ISO 时间戳（onAccept ctx.nowISO；缺省 → workflow 现场生成）。
   * @param options.resume 4.3 Step 1 / CR-2：resume 读回 directive。fromSnapshot=true → 读
   *   runState.getChainSnapshot(parentSessionId) 推导 resumedCompletedNodes + initialArtifacts → runChain 跳过
   *   已完成节点（design §3.3）。缺省 → 从头跑（4.0 行为）。chainSnapshot 缺/损坏 → graceful 降级（从头跑）。
   * @param options.mode 4.3 Step 2：checkpoint 策略（CheckpointPolicy：pauseStages + escalateMode）。
   *   pauseStages 决定链段在哪些 checkpoint scheduled pause（半自动/微操模式交还 leader 人检；design §3.4 / §4）。
   *   缺省/undefined → 全自动 no-pause（onCheckpoint 闘包总返 continue，零回归 = 4.0 行为）。
   *   escalateMode 消费点 = Step 6 route=escalate 分支 mode-gating（本 step 透传不消费）。入口层（write_chapter /
   *   closureChainIpc，Step 3）从 session.permissionMode 经 deriveCheckpointPolicy 推导后传入。
   */
  runChapterChain(
    parentSessionId: string,
    initialArtifacts: Record<string, unknown>,
    options?: {
      requirement?: string;
      abort?: AbortSignal;
      nativeOperation?: NativeChapterOperationInput;
      /** Explicit continuation of a saved body; admits only unfinished E nodes. */
      retryDerived?: true;
      /** Internal candidate capture for the original enhanced chapter consumer. No publication or E work. */
      enhancedCandidateOnly?: true;
      enhancedOriginalRunId?: string;
      onAccept?: (
        snapshot: import('../../contracts/run').RunSnapshot,
        ctx: { nowISO: string },
      ) => import('@closure/shared-contracts').ChapterAcceptResult | undefined;
      nowISO?: string;
      /** 4.3 Step 1 / CR-2：resume 读回 directive（additive optional，缺省 = 从头跑）。 */
      resume?: {
        fromSnapshot?: boolean;
        /**
         * 链流程重排 W2（R3 终稿手改通道）：人手改正文**全文**（resume-chapter-chain action='accept' 携带）。
         * resume 读回处经 applyEditedDraft 单源覆写 draft.initial（text + wordCount 机械重算 + 申报类
         * stale 清理）——E 段续跑对改后正文提取。
         */
        editedDraft?: string;
        /**
         * CR 批（09-13 review findings，跨簇契约——勿改名）：redo 边界节点 id。在时该节点移出
         * resumedCompletedNodes（resume 前缀断在它 → 从它重跑到链尾，语义 2）；redo 清理集（review.latest /
         * revision_intent / optimizer_failed）随 redo 语义生效。缺省维持现行行为（redo.nodeId 驱动，
         * draft-writer 起点语义）。IPC/leader 侧按 pauseKind 填：'brief-compiler-node'（plan pause 裁决
         * revise）或 'draft-writer-agent'（audit pause）。与 options.redo 可共存（移除集并集，幂等）。
         */
        redoFrom?: string;
      };
      /** 4.3 Step 2：checkpoint 策略（additive optional，缺省 = 全自动 no-pause 零回归）。 */
      mode?: CheckpointPolicy;
      /**
       * 4.3 Step 3：redo directive（design §3.4，additive optional）。配合 resume 用——读 chainSnapshot 推
       * resumedCompletedNodes 后移除 redo.nodeId（让其重跑）+ feedback 注入 draft-writer user prompt（经
       * revision_feedback artifact → buildPrompt {{revisionFeedback}}）。graceful：nodeId 不在 completedNodes
       * → warn + 不移除（节点本就会跑 / 无效 no-op），feedback 仍注入（draft-writer 是当前唯一消费者）。
       *
       * Story 7.1 Route 1：加 `revisionIntent?` optional（B trigger 选区精修，revision_intent artifact 注入 →
       * draft-writer 段落级 directive）。feedback 是 C trigger 整章自由文本，revisionIntent 是 B trigger
       * 结构化意图，两者可共存。
       *
       * Story 7.2：加 `guardOverride?: 'force-accept'` optional（art-mode：soft-violation pause 后作者强行放行，
       * revision_guard_override artifact 注入 → revision-guard force-accept splice）。revisionIntent 在时
       * draft-writer + revision-guard 都移除重跑（splice 在 guard 节点）。
       *
       * Story 7.4：加 `loopNodes?: string[]` optional（auto_revise leader 驱动 redo 闭环四节点）。loopNodes 在 →
       * 全部从 resumedCompletedNodes 移除让重跑（auto_revise 闭环：draft-writer+revision-guard+multi-review+route）。
       * 缺省 → 零回归（既有 redo.nodeId 单节点 + revision-guard 特例行为不变，7.1/7.2 backward compat）。
       */
      redo?: {
        nodeId: string;
        feedback?: string;
        revisionIntent?: import('@closure/shared-contracts').RevisionIntent;
        guardOverride?: 'force-accept';
        /** Story 7.4：多节点集移除（auto_revise 闭环四节点重跑）；缺省 → 既有单 nodeId 行为零回归。 */
        loopNodes?: string[];
      };
      /** 链事件通道（chain-delta / chain-node-done，缺省不开零回归）。 */
      emitChainEvent?: (event: ChainStreamEvent) => void;
    } & import('./creativePreferenceGuidance').ChapterChainPostWriteRunOptions,
  ): Promise<RunSnapshotSummary>;
  /**
   * Story 3.4（C-A1 backfill 接线）：旧章 world-state 补提取入口（design §3 / world-state-backfill.ts:146）。
   *
   * diagnose_impacts tool（backfillNeeded=true 时）经 ctx.skillExecutor.runBackfill 触发。runtime 持
   * generateImpl + 能构造 writeWorldEvents writer（mirror createChapterChainNodes chapter-chain.ts:158 装配），
   * 故不需经 child session dispatch——直接在 runtime 方法内组装 BackfillDeps + 调 backfillWorldState。
   *
   * 流程：读 project.yaml（BOM-strip + malformed graceful）→ 按 episode.index 升序遍历 → 对每个已写
   * episode 用 resolveChapterIdForEpisode 解析 chapterId → 读 chapters/{content_file} prose → 组装
   * BackfillInput → backfillWorldState（5 轴 extractor 串行 + merge + writer 落表）。
   *
   * **幂等**：per-slice idempotency（稳定 slice.id 替换不累积）。
   * **graceful**：session 缺 / project.yaml 不可读 / 无旧章 / backfill 失败 → {ok:false, reason}（不崩）。
   *
   * 🔑 **resetWorldStateForBackfill 跨层 TODO**：shell db 函数（worldStateBackfill.ts:47），agent runtime
   * 无直 db 访问（spec agent-tools.md「agent 是纯编排层（全注入）」）。V1 靠 per-slice 幂等（同 slice.id
   * 替换）免重复；orphan slices（已删 episode 残留）清留 TODO（需新 IPC 或 shell db 访问层接线）。
   *
   * @param parentSessionId leader 会话（resolve projectPath）。
   * @param options.abort   backfill abort 信号（缺省新建 controller）。
   * @returns               摘要（context isolation——汇总计数 + ok/reason）。
   */
  runBackfill(
    parentSessionId: string,
    options?: {
      abort?: AbortSignal;
      force?: boolean;
      planWorldBackfill?: PlanWorldBackfillPort;
      publishWorldGeneration?: WorldGenerationPublisher;
    },
  ): Promise<{
    ok: boolean;
    episodesProcessed?: number;
    episodesWritten?: number;
    totalPatches?: number;
    degraded?: boolean;
    reason?: string;
  }>;
  /**
   * 链流程重排 W4（R6 链外重提取）：单章盘上正文 → standalone 跑 E 提取段（E1-E9）→ 幂等写。
   *
   * 覆盖场景（design §5）：accept 落盘后人在编辑器改 md（全档位——此前零机制：chapterChunkWatcher 只
   * 重建检索 chunk，衍生状态无重提取入口）；auto 档直落盘后手改；E 段失败章标（derivationStale）修复。
   *
   * 流程（mirror runBackfill 的直读 project.yaml 模式，非 child session dispatch）：
   * 1. 读 project.yaml（BOM-strip + sub-schema safeParse）→ resolveEpisodeIdForChapter 反向映射。
   * 2. 读章正文（novel.chapters sections[0].content_file，fallback chapters/<id>.md；路径穿越 guard）
   *    → stripChapterFrontmatter → 空 → graceful {ok:false}。
   * 3. assembleChapterChainArtifacts 组 E 段 artifact 基底 + draft.initial={text} 覆写（E 段全部
   *    required keys 齐备：scene_graph/draft.initial；optional 源缺省 graceful 降级）。
   * 4. buildExtractionSegment（chapter-chain 单源工厂）filter 掉 feedback-ledger（三输入含环终态
   *    review/completeness——重提取语境不存在）→ runChain 驱动（无 loop 无 checkpoint——E 段零停点）。
   * 5. 抽统计（worldWrites/Patches/Errors + promiseGaps/Actions + arcBeats + driftWarnings +
   *    emotionDegraded）+ story.sync 投影（patches 供 IPC 层档位分流——L5）。
   *
   * **幂等**（W0-2）：world 稳定 slice.id 替换 / promise·arc 自然键 upsert / summary upsert /
   * mention per-episode 全量替换——重跑同章不累积重复登记。
   * **graceful**：session 缺 / project.yaml 不可读 / 章不存在 / 映射失败 / 正文空 / E 节点 error →
   * {ok:false, reason}（不崩，永不静默）。
   *
   * @param parentSessionId 会话（resolve projectPath；shell IPC 建 stub 会话——mirror run-chapter-chain）。
   * @param options.chapterId 章 id（= chapters/ 文件 stem）。
   * @param options.abort    abort 信号（runChain abort → ChainAbortedError → {ok:false, reason:'已中断'}）。
   * @returns                ReExtractChapterResult（统计 + storySync 供档位分流；errors 透传节点明细）。
   */
  reExtractChapter(
    parentSessionId: string,
    options: { chapterId: string; abort?: AbortSignal },
  ): Promise<import('@closure/shared-contracts').ReExtractChapterResult>;
  loadSkill(sessionId: string, skillName: string): Promise<NormalizedSkill | undefined>;
  loadSkillsForSession(sessionId: string): Promise<string[]>;
  listSkillNames(sessionId: string): Promise<string[]>;
  listSkills(projectPath: string): Promise<AgentSkillInfo[]>;
  /**
   * E9.5 W3（design §4 D5-D6）：per-project 最新成功判定推荐——`agent:get-methodology-recommendation`
   * IPC 拉取源（MethodologyPicker 推荐位）。只读不触发判定（判定挂 leader turn 装配，无
   * leader 会话恒 null）；null = 未判定过 / 判定降级（D6：UI 只暴露成功态）。
   */
  getMethodologyRecommendation(
    projectPath: string,
    read?: MethodologyRecommendationReadOptions,
  ): Promise<MethodologyRecommendationPayload | null>;
  readNativeSessionHistory(
    sessionId: string,
    options?: { cursor?: string; limit?: number },
  ): Promise<PiNativeSessionHistoryResult>;
  forkNativeSession(sessionId: string, nativeEntryId: string): Promise<SessionState>;
  listContinuations(sessionId: string): ContinuationSummary[];
  restoreContinuation(
    sessionId: string,
    continuationId: string,
  ): Promise<RestoredContinuationResponse>;
  executeSkill(
    skillName: string,
    context: WorkflowExecutionContext,
  ): Promise<WorkflowExecutionResult>;
  executeSkillByName(
    sessionId: string,
    skillName: string,
    request?: string | ExecuteSkillRequest,
    options?: SkillExecutorInvokeOptions,
  ): Promise<ExecuteSkillResponse>;
  buildSkillContext(
    sessionId: string,
    skillNameOrArtifactIds?: string | string[],
    artifactIdsOrReferenceIds?: string[],
    referenceIds?: string[],
  ): SkillRuntimeContext;
  compactSession(
    sessionId: string,
    preserveLast?: number,
    skillRunState?: SkillRunState,
  ): CompactedConversation;
  /**
   * S4a（task 08-25 design §3.2/§4.1，PRD 拍板 4-D 触发①）：手动压缩入口——seam 钉死
   * `manualCompactSession(sessionId, opts?): Promise<boolean>`，shell 的 `agent:compact-session`
   * IPC handler 以 `runtime.manualCompactSession?.(sessionId, opts)` 防御式调用（签名勿偏离）。
   *
   * **空闲语义**（无活动 run）：载入该会话内存态消息 + ContextState，跑一次
   * compactWithSummarization（复用会话模型注入——dialogue 档 modelRef，mirror sendMessage
   * 车道；target 50% / 保尾 6 / 三级兜底机制与 native turn 车道同款），整体重写 JSONL + 更新
   * session meta，经 onRuntimeEvent 发 compaction 运行时事件。
   *
   * CR-005（08-25 BMad CR）：`opts.windowTokens`——调用方（shell）按 dialogue 档 assignment
   * 的 registry limits.contextWindow 注入；target = windowTokens × 50%（缺省回落
   * COMPACTION_TARGET_TOKENS），且压缩后投影仍溢出时升级 compactConversationHardCut 确定性
   * 收尾（小窗模型「压缩 true 返回后下次请求照样 400」的实质修复）。不传 = 现行为。
   *
   * 返回 false：会话不在内存 LRU（手动压缩面向当前活跃会话）/ 运行中（与 native turn 并发改
   * messages 竞态——入口与 mutation 前双重检查，CR-015）/ 无可压内容（≤ 保尾区）/ 压缩抛错 /
   * 持久化失败（内存态回滚后返回 false，CR-014——不留「内存压了盘上满」的半提交分叉）。
   */
  manualCompactSession(sessionId: string, opts?: ManualCompactionOptions): Promise<boolean>;
  createContinuationSnapshot(
    sessionId: string,
    workflowState: {
      activeSkill?: string;
      checkpoints: string[];
      currentNodeId?: string;
      skillRunState?: SkillRunState;
    },
  ): ContinuationSnapshot;
  restoreContinuationSnapshot(
    snapshot: ContinuationSnapshot,
  ): ReturnType<typeof restoreContinuationSnapshot>;
  sendMessage(input: SendMessageInput): Promise<{ messages: SessionMessage[] }>;
  streamMessage(input: StreamMessageInput): Promise<void>;
  /**
   * dogfood R2 #93 追加拍板（2026-08-28）：resume 续链完成 → leader 对话总结。
   *
   * 向该会话追加一条 `chain_completed_event` 系统事件消息（role='user'、kind 标记可审计——
   * jsonl 落盘防伪造用户消息），随后以该事件为 user 侧输入**触发一轮 leader LLM 调用**（复用
   * streamMessage 全套 leader 车道；leader 按 prompt 契约向作者汇报收尾并 present_result）。
   * 事件流经 onRuntimeEvent 广播（shell 接线 agent:stream-event——活跃视图实时呈现 / 后台会话
   * 切回 fetch 对账，UI 零改）。
   *
   * 守卫矩阵（均**静默 no-op 返 false，绝不抛**——调用方 fire-and-forget）：
   * - 会话不存在（内存 LRU 无 + 未带 projectPath 落盘回读）/ 已删除 → false；
   * - sessionRole='child'（子代理会话非 leader 对话）→ false；
   * - 同 sessionId 同 runId 已回注过 → false（幂等，标记在尝试前置——至多一次语义）；
   * - leader 正在跑（session.status='running' 或 runState active）→ **丢弃**（设计拍板三选一
   *   取成本最低者：不排队——resume summary 已有 UI toast 通道兜底，报告非硬约束）。
   *
   * 报告轮失败（LLM 抛错等）内部 catch 记 warn 返 false，session 状态照常由 streamMessage
   * 记 error——不向调用方抛（fire-and-forget 语义）。
   *
   * @returns true = 报告轮完整跑完；false = 守卫 no-op / 丢弃 / 报告轮失败。
   */
  notifyLeaderChainCompleted(
    sessionId: string,
    payload: ChainCompletedEventPayload,
  ): Promise<boolean>;
  /** Generalized leader event wakeup entry (chain completion, bg completion, or deep inquiry milestones). */
  notifyLeaderEvent(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      dedupeKey: string;
      projectPath?: string;
      bgInfo?: BgCompletedEventInfo;
      milestone?: import('@closure/shared-contracts').LeaderMilestoneEventPayload;
      notifyMode?: 'wake' | 'digest_queue';
      logMeta?: Record<string, unknown>;
    },
  ): Promise<boolean>;
  dispatchDeepCardBoard(input: CardBoardDispatchInput): Promise<CardBoardRunView | undefined>;
  consultCompletedCard(
    input: DeepInquiryConsultInput,
  ): Promise<DeepInquiryConsultResult | undefined>;
}

/** 祖先会话查找面（结构化最小投影；SessionState 结构兼容）。 */
export type LiveAncestorLookup = (
  sessionId: string,
) => { status?: string; permissionMode?: SessionPermissionMode; parentId?: string } | undefined;

export interface WorkflowRuntimeOptions {
  generate?: typeof generate;
  runState?: RunStateStore;
  permission?: PermissionService;
  subagents?: SubagentRuntime;
  skillRegistry?: SkillRegistry;
  externalSkillRoots?: string[];
  artifactStore?: ArtifactStore;
  /**
   * S4a（task 08-25 design §3.2）：运行时事件出口——无 stream 车道的方法（如
   * manualCompactSession 的 compaction 事件）经此广播；shell 创建 runtime 时接线到
   * `agent:stream-event` 广播（mirror streamMessage 的 sendEvent 形态）。缺省 no-op
   *（库内默认静默，不阻塞调用方）。
   */
  onRuntimeEvent?: (sessionId: string, event: RuntimeStreamEvent) => void;
  /**
   * MR-3 D2：native dialogue 注入端口（shell `openClosureDialogueHost().ports` 装配）。
   *
   * 注入后 sendMessage / streamMessage 的 **HTTP 车道**改由 pi-durable Harness/Session +
   * pi-ai 驱动（本会话唯一执行栈——native entries 为唯一运行原文，legacy JSONL 降为业务
   * 投影）；桥车道（agy CLI）保留外部单执行器，仅经 recordExternalTurn 回写 native 历史
   * 事实。未注入（测试 / 未接线 caller）→ 两车道字节级保持既有 native turn 路径（回归锚）。
   *
   * 工具执行经 executeTool 回调回到 agent 管线（executeModelToolCall 全 MR-1 闸链：
   * 写门/assertToolAllowed/manifest 检疫/tier/selfReview/occurrence receipt）。
   */
  nativeDialogue?: NativeDialoguePorts;
  /**
   * 世界状态补提取缺口计划器端口（可选；缺省读 nativeDialogue.planWorldBackfill，再缺省回退本地幂等进度文件）。
   */
  planWorldBackfill?: PlanWorldBackfillPort;
  /**
   * 世界状态补提取代际发布钩子（可选；透传 backfillWorldState）。
   */
  publishWorldGeneration?: WorldGenerationPublisher;
  /**
   * 工作台主 Agent 人设读取注入缝（可选；仅 buildMainRunConfig 主对话车道消费，
   * 子代理与写章链零接触；缺省回退 setLeaderPersonaProvider 全局闭包或默认可露希尔人设）。
   */
  resolveLeaderPersona?: LeaderPersonaProvider;
  /**
   * 2A 写后改稿防遗忘（WS-3）：读取项目当前未同步的已改章节清单注入缝（可选；由 shell agentIpc 注入，
   * 每轮 appendSessionStateNote 自动读取并在 session_state_note 中提醒 Leader）。
   */
  listStaleChapters?: (
    projectPath: string,
  ) => Promise<readonly StaleChapterNoticeItem[]> | readonly StaleChapterNoticeItem[];
  /**
   * 生图工作台内存态实时草稿与锁定画风包摘要注入缝（可选；由 shell agentIpc 注入，
   * 供 session_state_note 提示 Leader 活跃标签状态并触发 studio_prompt_edit Level-2 自动展开）。
   */
  getLiveStudioDraftSummary?: (
    projectPath: string,
  ) => Promise<LiveStudioDraftBriefSummary | null> | LiveStudioDraftBriefSummary | null;
  /**
   * Wave 18B：纯只读读取当前项目活跃深度创作 Living Gap Tree 摘要（仅进尾部 session_state_note，
   * 00000 沙盒与全龄双轨 Fail-Closed，零前缀缓存破坏）。
   */
  getLiveInquiryTreeSummary?: (
    projectPath: string,
  ) => Promise<LiveInquiryTreeBriefSummary | null> | LiveInquiryTreeBriefSummary | null;
  /**
   * Optional per-runtime override for session auto-title model selection (defaults to
   * module-level `setSessionTitleModelResolver` seam injected by shell `agentIpc`).
   */
  resolveSessionTitleModel?: import('../../agent/sessionAutoTitle').SessionTitleModelResolver;
  /** Optional host wrapper for background leader event wake turns. */
  runLeaderEventTurn?: (input: LeaderEventTurnWrapperInput) => Promise<void>;
  /** Pure read-only project-wide live work-state summary injected into session_state_note tail. */
  getProjectWorkStateSummary?: (
    projectPath: string,
    currentSessionId: string,
  ) => Promise<string | null>;
  /** Reload evicted wakeup target session from disk, or fall back to latest non-empty primary session. */
  resolveOrLoadSessionForWakeup?: (
    targetSessionId: string,
    projectPath: string,
  ) => Promise<string | null>;
}

export interface LeaderEventTurnWrapperInput {
  readonly sessionId: string;
  readonly projectPath: string | undefined;
  readonly kind: 'chain_completed_event' | 'bg_completed_event';
  readonly content: string;
  readonly abortController: AbortController;
  readonly sendEvent: (event: RuntimeStreamEvent) => void;
  readonly executeStream: (overrides?: {
    readonly runPlan?: { readonly planId: string };
    readonly abortSignal?: AbortSignal;
  }) => Promise<void>;
}

export interface MethodologyRecommendationMaintenance {
  generate: typeof generate;
  modelRef: ModelRef;
  signal: AbortSignal;
  validateSource: () => void;
  resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
  finish: () => Promise<void>;
}
export interface MethodologyRecommendationReadOptions {
  sessionId: string;
  begin: (input: MethodologyJudgeInput) => MethodologyRecommendationMaintenance;
}

export interface InterruptedTaskLeaderInfo {
  kind: 'bg-task' | 'chapter-chain';
  taskId: string;
  role: string;
  status: 'interrupted' | 'failed' | 'error' | 'aborted';
  digest: string;
  autoResumeCount: number;
  updatedAt: number;
  parentSessionId?: string;
  fromOtherSession?: boolean;
}

export interface BgPendingResultInfo {
  taskId: string;
  role: string;
  childSessionId: string;
  digest: string;
  completedAt: number;
  parentSessionId?: string;
  status?: 'running' | 'completed';
  fromOtherSession?: boolean;
}

/** Story 8.5（design §5.2）：弧覆盖注入段数据（loadArcCoverageForLeader 产；null/undefined = 暂不可用降级）。 */
export interface ArcCoverageLeaderInfo {
  /** 有弧的角色数（findArcCoverageGaps 去重计数；=== 0 即零曲线信号）。 */
  totalCurves: number;
  /** 已建弧的角色 id 清单（「无缺口」态展示用；可能为空）。 */
  characterIds: readonly string[];
  /** 集纲 progression 悬空缺口 top-5（防 prompt 撑大，mirror setting coverage top-N）。 */
  gapTop: readonly ArcProgressionGap[];
  /** 悬空缺口总数（截断标注用，mirror BMad CR Edge-002 防幻影回归）。 */
  gapTotal: number;
  /** 项目是否有角色卡——「零曲线」只在有角色卡可锚时才构成值得提的缺口（无卡项目弧无从谈起）。 */
  hasCharacterCards: boolean;
  /**
   * growth_curve 坏形态条目数（CR-002：readGrowthCurveSkipCount 单源）。> 0 = 数据坏（如实告知手修
   * project.yaml），**非**「零曲线提议建弧」——「空」与「坏」两态对 leader 可区分。
   */
  skippedCurveCount: number;
}

/** 近期章信号读出行（loader 产物；signals 已滤零信号章与坏形态条目）。 */
export interface MentionSignalsLeaderInfo {
  /** 近期有信号的章（新章在前——章序归 query_mentions signals 视图的 repository 排序）。 */
  episodes: ReadonlyArray<{ episodeId: string; signals: ReadonlyArray<MentionSignal> }>;
  /** 信号总条数（截断标注用，mirror BMad CR Edge-002 防幻影回归）。 */
  total: number;
}

/**
 * 信号段四态（BMad CR-007 细分）：silent = 无 projectPath / 项目未注册——**常态静默无段**（旧行为
 * 把它当降级，无项目会话每 turn 注入「暂不可用」噪音行且混淆「没项目」与「查询失败」两种语义）；
 * info = 取到（段内再分 has/no 两态）；degraded = 有项目而查询失败（真降级行，非静默）。
 */
export type MentionSignalsSegment =
  | { kind: 'info'; info: MentionSignalsLeaderInfo }
  | { kind: 'silent' }
  | { kind: 'degraded' };

/** Story 8.6（design §3.2/D8）：流程雷达数据（loadPipelineStageForLeader 产；null = 暂不可用降级）。 */
export interface PipelineStageLeaderInfo {
  /** 各站里程碑事实（computePipelineStage 单源纯函数产出——纯计数/存在性，范式红线见 pipeline-stage.ts 头注释）。 */
  facts: PipelineStageFacts;
  /** 已问的创作偏好（creative_preferences parsed；undefined = 未问 = 标准档——8.5 弧段回退原时机表）。 */
  preferences: CreativePreferences | undefined;
  /**
   * CR-008（8.6 BMad CR）：creative_preferences 存在但 schema parse fail（不可信不判档）。粒度修正：
   * 不再整雷达 return null 静默弃守——preferences=undefined + 本 flag=true，雷达其他事实照常注入，
   * 段内单行如实告知「数据异常按标准档」（mirror 弧覆盖「坏数据优先如实告知」第四态哲学）。
   */
  preferencesParseFailed: boolean;
  /**
   * 9.4 W2（design §4.1）：题材标签（creative_brief.genre_tags 同源 safeParse 抽取，零新增磁盘读；
   * [] = 合法空 → 题材先验行缺省）。消费：radar 题材先验行 + 题材提议站时机门 + 9.5 动态选方法论的
   * 「类型」输入（词表外自由值合法——类型库是策展先验非门禁，红线见 genre-taxonomy.ts 头注记）。
   */
  genreTags: string[];
  /**
   * 9.4 W2（design §4.3）：核心承诺（creative_brief.commitments 同源抽取；loader 只搬运，承诺语义
   * 判断归 LLM）。消费：题材提议站「定承诺」时机门的空/非空判定。CR-16（9.4 CR 批）：类型从
   * shared-contracts commitmentEntrySchema 推导 import（防内联 {type,content} 与 schema 漂移）。
   */
  commitments: CommitmentEntry[];
  /**
   * 9.4 W2（design §4.1 三态）：creative_brief 存在但 schema parse fail——rawRequirement 仍宽容抽取
   * （雷达里程碑事实的既有面不动）；genre_tags/commitments 不可信不判：题材先验行/两提议站缺省 +
   * 雷达单行如实告知（mirror preferencesParseFailed 形态，规划审核建议项 5）。
   */
  briefParseFailed: boolean;
  /**
   * 9.5 W2（design §2 / 复审 S2）：灵感原文上抛（判定考卷输入 + 指纹源）。正常 parse 与
   * briefParseFailed 宽容两路径都有值（loader 内部已读，此前读而不返）；原文不 trim 进指纹
   * （保「原文变化」指纹面可见）。
   */
  rawRequirement?: string;
  /**
   * 9.6 W4（design D4.1）：设定卡摘要投影（name+summary+tier 防御抽取——loader 内部已读
   * asset_cards，此前只喂计数；mirror 9.5 rawRequirement「读而不返」先例）。消费：真实性
   * 预检考卷（core 优先 cap 20 在 buildResearchJudgeInput 单源）。
   */
  assetCardSummaries?: readonly AssetCardSummary[];
  /**
   * 9.6 W4（design D4.1）：集纲标题层（episode_outlines[].title——schema parsed 已保非空）。
   * 消费：真实性预检考卷（cap 30 在 buildResearchJudgeInput 单源）。
   */
  episodeTitles?: readonly string[];
}

export type SessionMethodologyRecommendation =
  | { kind: 'judged'; items: readonly MethodologyRecommendationItem[] }
  | { kind: 'degraded' };

/**
 * 9.6 W4（design D4.2，mirror SessionMethodologyRecommendation 结构）：真实性预检判定产物——
 * 渲染门只判在场（单源策略：时机门在 appendSessionStateNote 单次求值，防双门漂移）。
 * - `judged`：判定成功（1-3 条查证建议——缓存命中或新鲜判定同形）；kaoguCoverageAgeMs =
 *   覆盖检索 TTL 缓存命中的快照龄（09-25 CR 批 CR-1③——在场时信号行注「考据覆盖快照 · N 分钟前
 *   · 新收藏即时计入」；undefined = 本次新鲜检索/无检索键）；
 * - `degraded`：判定失败（超时/抛错/双解析失败）——信号行**零占位**（与 9.5 降级行不同形：
 *   研究预检无 9.1 提议站基线可回落，失败静默优于噪音行）。桥可能回合整站跳过（undefined，
 *   零判定调用零失败缓存——kaogu 覆盖检索也省）。
 */
export type SessionResearchRecommendation =
  | { kind: 'judged'; items: readonly ResearchRecommendationItem[]; kaoguCoverageAgeMs?: number }
  | { kind: 'degraded' };

export type NativeDialogueTurnArgs = {
  sessionId: string;
  session: SessionState;
  userContent: string;
  /** Current upload references; bytes and source checks remain owned by the native host. */
  userImages?: SessionMessage['images'];
  requestId: string;
  recoveredAuthorQuestion?: PiNativeRecoveredAuthorQuestion;
  followUpOfRequestId?: string;
  requirePresentResult?: boolean;
  completionRepair?: boolean;
  autoContinueDepth?: number;
  /** Business turn boundary; only current pre-context is folded into userContent. */
  turnStartIndex: number;
  systemPrompt: string;
  tools: ToolDefinition[];
  /** Optional explicit tool whitelist from project `.orison/agents/<role>.md`. */
  explicitAgentAllowedTools?: readonly string[];
  /** Original captured role face, independently of caller-visible tools. */
  toolCandidates?: readonly PiNativeToolSpec[];
  modelRef: ModelRef | undefined;
  thinking: ThinkingControl | undefined;
  fallbacks: readonly GenerateFallbackEntry[] | undefined;
  /**
   * MR-3 D2-I01：本轮输入时点的源修订（key → revision）。权威行按此签发；在途轮次
   * 内宿主侧修订推进 = 下一物理请求 stale（零新 I/O）。当前生产调用方尚无 live
   * 修订生产者（源编辑/输入修订族属 D5 迁移与 MR-6 装配）——字段是宿主消费合同
   * 的传递面，fixture 证明宿主侧闭环。
   */
  sourceRevisions?: Record<string, string>;
  abort: AbortSignal;
  sendEvent: ((event: RuntimeStreamEvent) => void) | undefined;
  onLaneMessage: (msg: SessionMessage) => void;
  emitChildEvent?: (event: ChildStreamEvent) => void;
  emitChainEvent?: (event: ChainStreamEvent) => void;
  emitConfirmation?: (pending: PendingConfirmationState) => void;
  /**
   * MR-3 D2 child 车道：'child' = runNativeChild（独立 native conversation，同项目
   * Harness/Storage——messages/model/tools/role/env/controller 分离）；缺省 'session' =
   * runNativeTurn（HTTP 对话轮）。child 车道无 history seed / questionChannel（loop
   * 车道 child 同样不接 ask_author 通道——行为对等）。
   */
  lane?: 'session' | 'child';
  /** child 车道：父会话（祖先权限交集已在 agent 侧收窄后透传）。 */
  parentSessionId?: string;
  /** child 车道：角色（native conversation 绑定角色名）。 */
  role?: string;
  /** 工具执行嵌套深度（dialogue 车道 0；child 车道随派发点 spawnDepth）。 */
  spawnDepth?: number;
  /** dialogue 车道 true（ask_author 通道）；child 车道 false（对等 loop child 装配）。 */
  enableQuestionChannel?: boolean;
  /**
   * MR-3 D3：child 车道 native conversation 键覆盖（缺省 = args.sessionId）。skill
   * 执行器逐次执行需独立 conversation，而 ToolContext 会话身份必须保持父会话
   * （occurrence/session 绑定）——两者分离时传此参（host 按 key 复用/新建映射行）。
   */
  childConversationId?: string;
  /**
   * MR-3 D3：宿主侧 stop markers（writer/verifier 循环适配车道；hitMarker+toolCalls
   * 先回填工具结果再收束的 host 等价）。缺省无 markers = 现行对话/child 语义。
   */
  stopMarkers?: readonly string[];
  /** Historical round estimate; accounting never stops generation. */
  maxRounds?: number;
  onToolErrorStop?: () => void;
  onChildTerminal?: (terminal: ExplicitChildTerminal) => void;
  arcAudit?: import('@closure/shared-contracts').PiNativeArcAuditRequest;
  atlasSyncReview?: import('@closure/shared-contracts').PiNativeAtlasSyncReviewRequest;
  /**
   * D5 run-budget（§5e.4）：dialogue 轮（parentless 侧）的 ordinary run-plan
   * 引用透传——仅 planId（cap 由宿主侧 trusted store
   * `<project>/.orison/run-budget-plans.json` 解析；caller/renderer 数值不是
   * 权威）。缺省 undefined = 既有 standalone 语义不变；声明 + host 侧不可解析 =
   * typed 拒（fail-closed 零 I/O）。child 车道不透传（attached member 由
   * host 解析的父原域治理）。
   */
  runPlan?: { readonly planId: string };
  childRoundActionId?: string;
  childRoundTarget?: import('../../../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchChildRoundTarget;
  operationCapture?: import('@closure/shared-contracts').PiNativeOperationCapture;
  operation?: NonNullable<import('@closure/shared-contracts').PiNativeChildInput['operation']>;
  origin?: import('@closure/shared-contracts').PiNativeChildInput['origin'];
  readContext?: import('@closure/shared-contracts').NativeReadContext;
  contextContinuation?: import('@closure/shared-contracts').PiNativeChildInput['contextContinuation'];
  discussionClaim?: import('@closure/shared-contracts').PiNativeChildInput['discussionClaim'];
  onModelSelected?: (modelRef: ModelRef) => void;
  /**
   * MR-3 D3：链段循环适配车道的工具调用观测（mirror native conversation deps.onToolCall——
   * chain-tool ChainStreamEvent 在 native 车道不静默丢失）。inputSummary = 归一后
   * call.arguments JSON 截断 200（TOOL_ARG_SUMMARY_CAP 同一档）；resultCount = 输出
   * 字符数恒档；status = 输出 `Error:` 前缀机械判（agent-loop executeCallSafely 同源）。
   */
  observeToolExecution?: (d: {
    toolName: string;
    args?: unknown;
    inputSummary: string;
    resultCount: number;
    status: 'ok' | 'error';
  }) => void;
  /** Capture the actual writer dispatch bridge; never a second tool executor. */
  onToolBridge?: (bridge: NativeChapterWriterToolBridge) => void;
  /**
   * Progressive Level-2 full candidate pool for Leader turns. When present,
   * `resolveVisibleTools()` dynamically re-evaluates session `discover_tools`
   * expansions on every step within the same turn (while keeping initial Level-1
   * resident schema budget unchanged).
   */
  progressiveCandidatePool?: readonly ToolDefinition[];
};
export type NativeDialogueToolBridgeArgs = Pick<
  NativeDialogueTurnArgs,
  | 'sessionId'
  | 'session'
  | 'requestId'
  | 'runPlan'
  | 'lane'
  | 'childConversationId'
  | 'parentSessionId'
  | 'arcAudit'
  | 'atlasSyncReview'
  | 'discussionClaim'
  | 'operation'
  | 'origin'
  | 'tools'
  | 'progressiveCandidatePool'
  | 'explicitAgentAllowedTools'
  | 'toolCandidates'
  | 'modelRef'
  | 'completionRepair'
  | 'autoContinueDepth'
  | 'abort'
  | 'spawnDepth'
  | 'emitChildEvent'
  | 'emitChainEvent'
  | 'emitConfirmation'
  | 'enableQuestionChannel'
  | 'observeToolExecution'
  | 'requirePresentResult'
  | 'readContext'
  | 'maxRounds'
> & {
  /** Native conversation ancestry can differ from the agent carrier tree. */
  readonly nativeParentSessionId?: string;
};

export type NativeSolverTools = NonNullable<
  import('@closure/shared-contracts').PiNativeEnhancedGoalConsumer['prepareSolverTools']
>;

export class VerifiedWorkbenchAuthorityAbsentError extends Error {
  constructor() {
    super('workbench-session-not-found');
  }
}

export type SolverToolScope = {
  readonly operation: import('@closure/shared-contracts').PiNativeOperationRef;
  readonly modelRef: ModelRef;
  readonly toolCandidates: readonly PiNativeToolSpec[];
  readonly readContext?: import('@closure/shared-contracts').NativeReadContext;
  readonly continuations: Map<string, PersistedContinuationRecord>;
  readonly referenceReader: import('../../skill/runtime/referenceResolver').ScopedSkillReferenceReader;
  readonly tools: readonly ToolDefinition[];
  readonly artifacts: ArtifactStore;
};

export type SolverChildOrigin = NonNullable<
  import('@closure/shared-contracts').PiNativeChildInput['origin']
>;

export type ResearchReportRunner = Parameters<
  NonNullable<NativeDialoguePorts['runNativeEnhancedResearchReport']>
>[1];
export type ResearchReportAttempts = Parameters<ResearchReportRunner['normal']>[0]['attempts'];
export type ResearchReportRole = keyof ResearchReportAttempts;

export type ResearchReportOwner = {
  readonly sessionId: string;
  readonly operation: import('@closure/shared-contracts').PiNativeOperationRef;
  readonly toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
  readonly abort: AbortSignal;
  readonly assertCurrent: () => void;
  readonly memberAttempts: Record<ResearchReportRole, number>;
};

export interface BgWakeEntry {
  infos: BgCompletedEventInfo[];
  /** flush 时的 user 侧输入（单条 = renderBgCompletedEventMessage；聚合条目 = aggregate 渲染产物）。 */
  userContent: string;
}

export type ProjectYamlReadResult =
  | { kind: 'ok'; doc: Record<string, unknown> }
  | { kind: 'non_object' }
  | { kind: 'unreadable'; err: unknown }
  | { kind: 'malformed_yaml'; err: unknown };

export interface WorkflowRuntimeContext {
  readonly options: WorkflowRuntimeOptions;
  readonly generateImpl: typeof generate;
  readonly runState: RunStateStore;
  readonly permission: PermissionService;
  readonly ensureSubagents: () => SubagentRuntime;
  readonly skillRegistry: SkillRegistry;
  readonly externalSkillRoots: string[];
  readonly artifactStore: ArtifactStore;
  readonly notifiedChainRunIds: Map<string, string>;
  readonly runtimeEventPump: ((sessionId: string, event: RuntimeStreamEvent) => void) | undefined;
  readonly nativeDialogue: NativeDialoguePorts | undefined;
  readonly planWorldBackfillOpt: PlanWorldBackfillPort | undefined;
  readonly publishWorldGenerationOpt: WorldGenerationPublisher | undefined;
  readonly resolveLeaderPersonaOpt: LeaderPersonaProvider | undefined;
  readonly chapterOperations: Map<string, NativeChapterOperation>;
  readonly chapterCheckpointRefs: Map<string, PiNativeChapterCheckpointRef>;
  readonly chapterCheckpointClaims: Map<string, PiNativeChapterCheckpointClaim>;
  readonly chapterAuthorReplans: Map<string, { runId: string; brief: unknown }>;
  readonly chapterOperationControls: Map<string, NativeChapterOperationInput>;
  readonly inFlightChainSessions: Set<string>;
  readonly solverToolScopes: Map<string, SolverToolScope>;
  readonly solverDispatch: AsyncLocalStorage<{
    readonly sessionId: string;
    readonly origin: SolverChildOrigin;
  }>;
  readonly researchReportDispatch: AsyncLocalStorage<{
    readonly original: NativeTurnReference;
    readonly owner: ResearchReportOwner;
    readonly tools: Omit<ResearchReportRunner, 'normal'>;
  }>;
  readonly researchReportAttempt: AsyncLocalStorage<{
    readonly owner: ResearchReportOwner;
    readonly attempts: ResearchReportAttempts;
    active: boolean;
    lastOperation?: import('@closure/shared-contracts').PiNativeOperationRef;
  }>;
  readonly questionChannel: ReturnType<typeof createQuestionChannel>;
  readonly sweptPendingQuestionsBySession: Map<string, Map<string, PendingQuestionState>>;
  readonly notifiedBgTaskIds: Set<string>;
  readonly bgWakeQueues: Map<string, BgWakeEntry[]>;
  readonly bgWakeFlushChain: Map<string, Promise<void>>;
  readonly projectToolSpecForNative: (tool: ToolDefinition) => PiNativeToolSpec;
  readonly runtime: WorkflowRuntime;
}
