import type {
  AgentBehaviorMode,
  AgentSkillInfo,
  BalancedAskCategory,
  CardBoardDispatchInput,
  CardBoardRunView,
  ChapterAcceptArtifact,
  ChapterAcceptResult,
  DeepInquiryConsultInput,
  DeepInquiryConsultResult,
  LeaderMilestoneEventPayload,
  MethodologyRecommendationPayload,
  NativeReadContextResolution,
  ParticipationGear,
  PiNativeEnhancedGoalRef,
  PiNativeManualChapterContentQuestion,
  PiNativeManualChapterView,
  PiNativeOccurrenceContext,
  PiNativeSessionHistoryResult,
  PiNativeToolSpec,
  PlanWorldBackfillPort,
  ReExtractChapterResult,
  RevisionIntent,
  WorkbenchAuthority,
  planAutoCreateChapter,
} from '@closure/shared-contracts';
import type { listSessions } from '../../../agent/persistence';
import type { TruncateSessionResult } from '../../../agent/session';
import type { SkillRuntimeContext } from '../../../context/builder';
import type { CompactedConversation } from '../../../context/compaction';
import type {
  ContinuationSnapshot,
  restoreContinuationSnapshot,
} from '../../../context/continuation';
import type { CheckpointPolicy, RunSnapshot, RunSnapshotSummary } from '../../../contracts/run';
import type { NativeChapterOperationInput } from '../../../nodes/native-chapter-operation';
import type { AuthorPlanOverrideAck } from '../../../nodes/writerNodeAuthorialHelper';
import type { WorldGenerationPublisher } from '../../../nodes/world-state-backfill';
import type {
  WorkflowExecutionContext,
  WorkflowExecutionResult,
} from '../../../skill/runtime/workflowExecutor';
import type { NormalizedSkill } from '../../../skill/types';
import type {
  AuthorAnswer,
  AuthorCandidate,
  BgNotifyChannel,
  BgTaskHandle,
  BgTaskInitiator,
  ChainStreamEvent,
  ChapterAuthorReference,
  ChildStreamEvent,
  ConfirmationResolution,
  ExplicitChildInvokeOptions,
  ExplicitChildResult,
  NativeTurnReference,
  PendingConfirmationState,
  PendingQuestionState,
  QuestionChannelRef,
  ResumeBgTaskResult,
  SessionMessage,
  SessionState,
  SkillExecutorInvokeOptions,
  SkillExecutorRef,
  ToolResult,
} from '../../../types';
import type { ChapterChainPostWriteRunOptions } from '../creativePreferenceGuidance';
import type { RunCheckpoint, RunStateSnapshot } from '../../runState';
import type { SkillRunState } from '../../skillRunState';
import type { SubagentDispatchInput, SubagentDispatchOutput } from '../../subagent';
import type { SessionPermissionMode } from '../../toolPolicy';
import type {
  BgCompletedEventInfo,
  ChainCompletedEventPayload,
  ContinuationSummary,
  CreateSessionInput,
  ExecuteSkillRequest,
  ExecuteSkillResponse,
  ManualCompactionOptions,
  MethodologyRecommendationReadOptions,
  RestoredContinuationResponse,
  SendMessageInput,
  StreamMessageInput,
} from './sessionInputTypes';

export interface WorkflowRuntime {
  atlasSyncPropose: NonNullable<SkillExecutorRef['atlasSyncPropose']>;
  atlasSyncReview: NonNullable<SkillExecutorRef['atlasSyncReview']>;
  atlasSyncApply: NonNullable<SkillExecutorRef['atlasSyncApply']>;
  createSession(input: CreateSessionInput): SessionState;
  getSession(id: string, projectPath?: string): SessionState | undefined;
  setSessionPermissionMode(id: string, mode: SessionPermissionMode): boolean;
  refreshWorkbenchAuthority(id: string): Promise<WorkbenchAuthority>;
  setSessionBehaviorMode(id: string, behaviorMode: AgentBehaviorMode): boolean;
  setSessionCreationMode(id: string, creationMode: boolean): boolean;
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
  deleteSession(
    id: string,
    projectPath?: string,
    opts?: { cascadeChildren?: boolean },
  ): { deleted: string[] };
  listChildDescendants(id: string, projectPath?: string): string[];
  truncateSessionFromMessage(id: string, messageId: string): TruncateSessionResult;
  getRunState(sessionId: string): RunStateSnapshot | undefined;
  abortRun(sessionId: string): boolean;
  resumeRun(sessionId: string): RunCheckpoint | undefined;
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
  persistClaimedChapterSnapshotRunning(sessionId: string, snapshot: RunSnapshot): Promise<void>;
  releaseChapterSnapshotResume(
    sessionId: string,
    options?: { readonly rollbackClaim?: boolean },
  ): Promise<void> | void;
  captureChapterRoleToolCandidates(
    permissionMode: SessionPermissionMode,
    purpose?: 'manual-chapter',
  ): Readonly<Record<string, readonly PiNativeToolSpec[]>>;
  runManualChapter(
    view: PiNativeManualChapterView,
    abort: AbortSignal,
    assertAssociation: () => void,
    emitChainEvent?: (event: ChainStreamEvent) => void,
    resumeExisting?: true,
  ): Promise<ToolResult>;
  publishManualChapterQuestion(input: PiNativeManualChapterContentQuestion): Promise<void>;
  resolveNativeReadContext(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    episodeId: string | undefined,
  ): Promise<NativeReadContextResolution | undefined>;
  qualifyChapterLanding(
    sessionId: string,
    original: ChapterAuthorReference | undefined,
    chapterId: string,
    create: boolean,
  ): Promise<boolean>;
  landChapterCandidate(
    sessionId: string,
    candidate: ChapterAcceptArtifact,
    original: ChapterAuthorReference,
    abort: AbortSignal,
    createPlan?: NonNullable<ReturnType<typeof planAutoCreateChapter>>,
    episodeId?: string,
    enhanced?: { ref: PiNativeEnhancedGoalRef; candidateSha256: string },
  ): Promise<ToolResult>;
  prepareChapterOperation(
    sessionId: string,
    artifacts: Record<string, unknown>,
    control: NativeChapterOperationInput,
  ): Promise<void>;
  prepareChapterContinuation(
    sessionId: string,
    params: { episodeId: string; chapterBrief?: unknown },
    original: NativeTurnReference | undefined,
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
    execute: (occurrence: PiNativeOccurrenceContext) => Promise<T>,
    actionKey?: string,
  ): Promise<T>;
  applyChapterStorySync(
    sessionId: string,
    payload: NonNullable<RunSnapshotSummary['storySync']>,
    original: ChapterAuthorReference,
    abort: AbortSignal,
  ): Promise<ToolResult>;
  getChainSnapshot(sessionId: string): RunStateSnapshot['chainSnapshot'];
  registerPendingConfirmation(
    sessionId: string,
    toolName: string,
    input: unknown,
  ): PendingConfirmationState;
  getPendingConfirmation(sessionId: string): PendingConfirmationState | undefined;
  resolveConfirmation(sessionId: string, callId: string, approved: boolean): ConfirmationResolution;
  registerPendingQuestion(
    sessionId: string,
    input: { question: string; candidates?: AuthorCandidate[] },
  ): PendingQuestionState;
  resolveQuestion(
    sessionId: string,
    questionId: string,
    answer: AuthorAnswer,
    projectPath?: string,
  ): AuthorAnswer & { fallback?: boolean };
  listPendingQuestions(sessionId: string, projectPath?: string): PendingQuestionState[];
  readonly questionChannel: QuestionChannelRef;
  abortPendingQuestions(sessionId: string): void;
  dispatchSubagent(input: SubagentDispatchInput): Promise<SubagentDispatchOutput>;
  runSubagent(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: SkillExecutorInvokeOptions,
  ): Promise<{ content: string }>;
  canRunExplicitChildren?(sessionId: string): Promise<boolean>;
  runSubagentBackground(
    parentSessionId: string,
    role: string,
    prompt: string,
    options?: { spawnDepth?: number; notify?: BgNotifyChannel },
  ): BgTaskHandle;
  resumeBgTask(
    taskId: string,
    options?: {
      projectPath?: string;
      initiatedBy?: BgTaskInitiator;
      additionalPrompt?: string;
      newParentSessionId?: string;
    },
  ): Promise<ResumeBgTaskResult>;
  planWorkbenchDiscussion: NonNullable<SkillExecutorRef['planWorkbenchDiscussion']>;
  publishReadContextQuestion: NonNullable<SkillExecutorRef['publishReadContextQuestion']>;
  observeNativeChapterWorldSource: NonNullable<SkillExecutorRef['observeNativeChapterWorldSource']>;
  readWorkbenchDiscussion: NonNullable<SkillExecutorRef['readWorkbenchDiscussion']>;
  runResearchReport: NonNullable<SkillExecutorRef['runResearchReport']>;
  runAgentWithExplicitSystem(
    parentSessionId: string,
    role: string,
    vars: Record<string, string>,
    options?: ExplicitChildInvokeOptions,
  ): Promise<ExplicitChildResult>;
  runChapterChain(
    parentSessionId: string,
    initialArtifacts: Record<string, unknown>,
    options?: {
      requirement?: string;
      abort?: AbortSignal;
      nativeOperation?: NativeChapterOperationInput;
      retryDerived?: true;
      enhancedCandidateOnly?: true;
      enhancedOriginalRunId?: string;
      onAccept?: (
        snapshot: RunSnapshot,
        ctx: { nowISO: string },
      ) => ChapterAcceptResult | undefined;
      nowISO?: string;
      resume?: {
        fromSnapshot?: boolean;
        editedDraft?: string;
        redoFrom?: string;
        planOverrideAck?: AuthorPlanOverrideAck;
        acceptEscalateDraft?: true;
      };
      mode?: CheckpointPolicy;
      redo?: {
        nodeId: string;
        feedback?: string;
        revisionIntent?: RevisionIntent;
        guardOverride?: 'force-accept';
        loopNodes?: string[];
      };
      emitChainEvent?: (event: ChainStreamEvent) => void;
      emitChildEvent?: (event: ChildStreamEvent) => void;
    } & ChapterChainPostWriteRunOptions,
  ): Promise<RunSnapshotSummary>;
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
  reExtractChapter(
    parentSessionId: string,
    options: { chapterId: string; abort?: AbortSignal; skipWorldExtraction?: boolean },
  ): Promise<ReExtractChapterResult>;
  loadSkill(sessionId: string, skillName: string): Promise<NormalizedSkill | undefined>;
  loadSkillsForSession(sessionId: string): Promise<string[]>;
  listSkillNames(sessionId: string): Promise<string[]>;
  listSkills(projectPath: string): Promise<AgentSkillInfo[]>;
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
  notifyLeaderChainCompleted(
    sessionId: string,
    payload: ChainCompletedEventPayload,
  ): Promise<boolean>;
  notifyLeaderEvent(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      dedupeKey: string;
      projectPath?: string;
      bgInfo?: BgCompletedEventInfo;
      milestone?: LeaderMilestoneEventPayload;
      notifyMode?: 'wake' | 'digest_queue';
      logMeta?: Record<string, unknown>;
    },
  ): Promise<boolean>;
  dispatchDeepCardBoard(input: CardBoardDispatchInput): Promise<CardBoardRunView | undefined>;
  consultCompletedCard(
    input: DeepInquiryConsultInput,
  ): Promise<DeepInquiryConsultResult | undefined>;
}
