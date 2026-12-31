import type { AsyncLocalStorage } from 'node:async_hooks';
import type {
  ArcProgressionGap,
  ChapterCheckpointProfile,
  CommitmentEntry,
  CreativePreferences,
  GenerateFallbackEntry,
  MentionSignal,
  ModelRef,
  NativeDialoguePorts,
  NativeReadContext,
  PiNativeAtlasSyncReviewRequest,
  PiNativeChapterCheckpointClaim,
  PiNativeChapterCheckpointRef,
  PiNativeChildInput,
  PiNativeEnhancedGoalConsumer,
  PiNativeOperationCapture,
  PiNativeOperationRef,
  PiNativeRecoveredAuthorQuestion,
  PiNativeToolSpec,
  PipelineStageFacts,
  PlanWorldBackfillPort,
  PostWriteModePreference,
  StaleChapterNoticeItem,
  ThinkingControl,
} from '@closure/shared-contracts';
import type { PersistedContinuationRecord } from '../../../agent/persistence';
import type { SessionTitleModelResolver } from '../../../agent/sessionAutoTitle';
import type { ArtifactStore } from '../../../artifact/store';
import type {
  NativeChapterOperation,
  NativeChapterOperationInput,
  NativeChapterWriterToolBridge,
} from '../../../nodes/native-chapter-operation';
import type { WorldGenerationPublisher } from '../../../nodes/world-state-backfill';
import type { LeaderPersonaProvider } from '../../../prompt/leaderPersona';
import type { generate } from '../../../provider/ipc-provider';
import type { SkillRegistry } from '../../../skill/runtime/registry';
import type { ScopedSkillReferenceReader } from '../../../skill/runtime/referenceResolver';
import type {
  ChainStreamEvent,
  ChildStreamEvent,
  ExplicitChildTerminal,
  NativeTurnReference,
  PendingConfirmationState,
  PendingQuestionState,
  RuntimeStreamEvent,
  SessionMessage,
  SessionState,
  ToolDefinition,
} from '../../../types';
import type { MethodologyRecommendationItem } from '../../methodologyRecommendation';
import type { PermissionService } from '../../permission';
import type { createQuestionChannel } from '../../questionChannel';
import type { AssetCardSummary, ResearchRecommendationItem } from '../../researchRecommendation';
import type { RunStateStore } from '../../runState';
import type { SubagentRuntime } from '../../subagent';
import type { SessionPermissionMode } from '../../toolPolicy';
import type {
  BgCompletedEventInfo,
  LiveInquiryTreeBriefSummary,
  LiveStudioDraftBriefSummary,
} from './sessionInputTypes';
import type { WorkflowRuntime } from './workflowRuntimeContract';

export type LiveAncestorLookup = (
  sessionId: string,
) => { status?: string; permissionMode?: SessionPermissionMode; parentId?: string } | undefined;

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

export interface WorkflowRuntimeOptions {
  generate?: typeof generate;
  runState?: RunStateStore;
  permission?: PermissionService;
  subagents?: SubagentRuntime;
  skillRegistry?: SkillRegistry;
  externalSkillRoots?: string[];
  artifactStore?: ArtifactStore;
  onRuntimeEvent?: (sessionId: string, event: RuntimeStreamEvent) => void;
  nativeDialogue?: NativeDialoguePorts;
  planWorldBackfill?: PlanWorldBackfillPort;
  publishWorldGeneration?: WorldGenerationPublisher;
  resolveLeaderPersona?: LeaderPersonaProvider;
  listStaleChapters?: (
    projectPath: string,
  ) => Promise<readonly StaleChapterNoticeItem[]> | readonly StaleChapterNoticeItem[];
  getLiveStudioDraftSummary?: (
    projectPath: string,
  ) => Promise<LiveStudioDraftBriefSummary | null> | LiveStudioDraftBriefSummary | null;
  getLiveInquiryTreeSummary?: (
    projectPath: string,
  ) => Promise<LiveInquiryTreeBriefSummary | null> | LiveInquiryTreeBriefSummary | null;
  resolveSessionTitleModel?: SessionTitleModelResolver;
  runLeaderEventTurn?: (input: LeaderEventTurnWrapperInput) => Promise<void>;
  getProjectWorkStateSummary?: (
    projectPath: string,
    currentSessionId: string,
  ) => Promise<string | null>;
  resolveOrLoadSessionForWakeup?: (
    targetSessionId: string,
    projectPath: string,
  ) => Promise<string | null>;
}

export interface MethodologyRecommendationMaintenance {
  generate: typeof generate;
  modelRef: ModelRef;
  signal: AbortSignal;
  validateSource: () => void;
  resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
  finish: () => Promise<void>;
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

export interface ArcCoverageLeaderInfo {
  totalCurves: number;
  characterIds: readonly string[];
  gapTop: readonly ArcProgressionGap[];
  gapTotal: number;
  hasCharacterCards: boolean;
  skippedCurveCount: number;
}

export interface MentionSignalsLeaderInfo {
  episodes: ReadonlyArray<{ episodeId: string; signals: ReadonlyArray<MentionSignal> }>;
  total: number;
}

export type MentionSignalsSegment =
  { kind: 'info'; info: MentionSignalsLeaderInfo } | { kind: 'silent' } | { kind: 'degraded' };

export interface PipelineStageLeaderInfo {
  facts: PipelineStageFacts;
  preferences: CreativePreferences | undefined;
  preferencesParseFailed: boolean;
  genreTags: string[];
  commitments: CommitmentEntry[];
  briefParseFailed: boolean;
  rawRequirement?: string;
  assetCardSummaries?: readonly AssetCardSummary[];
  episodeTitles?: readonly string[];
}

export type SessionMethodologyRecommendation =
  { kind: 'judged'; items: readonly MethodologyRecommendationItem[] } | { kind: 'degraded' };

export type SessionResearchRecommendation =
  | { kind: 'judged'; items: readonly ResearchRecommendationItem[]; kaoguCoverageAgeMs?: number }
  | { kind: 'degraded' };

export type NativeDialogueTurnArgs = {
  sessionId: string;
  session: SessionState;
  userContent: string;
  userImages?: SessionMessage['images'];
  requestId: string;
  recoveredAuthorQuestion?: PiNativeRecoveredAuthorQuestion;
  followUpOfRequestId?: string;
  requirePresentResult?: boolean;
  completionRepair?: boolean;
  autoContinueDepth?: number;
  turnStartIndex: number;
  systemPrompt: string;
  tools: ToolDefinition[];
  explicitAgentAllowedTools?: readonly string[];
  toolCandidates?: readonly PiNativeToolSpec[];
  modelRef: ModelRef | undefined;
  thinking: ThinkingControl | undefined;
  fallbacks: readonly GenerateFallbackEntry[] | undefined;
  sourceRevisions?: Record<string, string>;
  abort: AbortSignal;
  sendEvent: ((event: RuntimeStreamEvent) => void) | undefined;
  onLaneMessage: (msg: SessionMessage) => void;
  emitChildEvent?: (event: ChildStreamEvent) => void;
  emitChainEvent?: (event: ChainStreamEvent) => void;
  emitConfirmation?: (pending: PendingConfirmationState) => void;
  postWriteMode?: PostWriteModePreference;
  checkpointProfileOverride?: ChapterCheckpointProfile;
  lane?: 'session' | 'child';
  parentSessionId?: string;
  role?: string;
  spawnDepth?: number;
  enableQuestionChannel?: boolean;
  childConversationId?: string;
  stopMarkers?: readonly string[];
  maxRounds?: number;
  shouldStripToolsForFinalRound?: () => boolean;
  onToolErrorStop?: () => void;
  onChildTerminal?: (terminal: ExplicitChildTerminal) => void;
  atlasSyncReview?: PiNativeAtlasSyncReviewRequest;
  runPlan?: { readonly planId: string };
  childRoundActionId?: string;
  childRoundTarget?: import('../../../../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchChildRoundTarget;
  operationCapture?: PiNativeOperationCapture;
  operation?: NonNullable<PiNativeChildInput['operation']>;
  origin?: PiNativeChildInput['origin'];
  readContext?: NativeReadContext;
  contextContinuation?: PiNativeChildInput['contextContinuation'];
  discussionClaim?: PiNativeChildInput['discussionClaim'];
  onModelSelected?: (modelRef: ModelRef) => void;
  observeToolExecution?: (d: {
    toolName: string;
    args?: unknown;
    inputSummary: string;
    resultCount: number;
    status: 'ok' | 'error';
  }) => void;
  onToolBridge?: (bridge: NativeChapterWriterToolBridge) => void;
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
  | 'postWriteMode'
  | 'checkpointProfileOverride'
  | 'enableQuestionChannel'
  | 'observeToolExecution'
  | 'requirePresentResult'
  | 'readContext'
  | 'maxRounds'
  | 'shouldStripToolsForFinalRound'
> & {
  readonly nativeParentSessionId?: string;
};

export type NativeSolverTools = NonNullable<PiNativeEnhancedGoalConsumer['prepareSolverTools']>;

export class VerifiedWorkbenchAuthorityAbsentError extends Error {
  constructor() {
    super('workbench-session-not-found');
  }
}

export type SolverToolScope = {
  readonly operation: PiNativeOperationRef;
  readonly modelRef: ModelRef;
  readonly toolCandidates: readonly PiNativeToolSpec[];
  readonly readContext?: NativeReadContext;
  readonly continuations: Map<string, PersistedContinuationRecord>;
  readonly referenceReader: ScopedSkillReferenceReader;
  readonly tools: readonly ToolDefinition[];
  readonly artifacts: ArtifactStore;
};

export type SolverChildOrigin = NonNullable<PiNativeChildInput['origin']>;
export type ResearchReportRunner = Parameters<
  NonNullable<NativeDialoguePorts['runNativeEnhancedResearchReport']>
>[1];
export type ResearchReportAttempts = Parameters<ResearchReportRunner['normal']>[0]['attempts'];
export type ResearchReportRole = keyof ResearchReportAttempts;

export type ResearchReportOwner = {
  readonly sessionId: string;
  readonly operation: PiNativeOperationRef;
  readonly toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
  readonly abort: AbortSignal;
  readonly assertCurrent: () => void;
  readonly memberAttempts: Record<ResearchReportRole, number>;
};

export interface BgWakeEntry {
  infos: BgCompletedEventInfo[];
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
    lastOperation?: PiNativeOperationRef;
  }>;
  readonly questionChannel: ReturnType<typeof createQuestionChannel>;
  readonly sweptPendingQuestionsBySession: Map<string, Map<string, PendingQuestionState>>;
  readonly notifiedBgTaskIds: Set<string>;
  readonly bgWakeQueues: Map<string, BgWakeEntry[]>;
  readonly bgWakeFlushChain: Map<string, Promise<void>>;
  readonly projectToolSpecForNative: (tool: ToolDefinition) => PiNativeToolSpec;
  readonly runtime: WorkflowRuntime;
}
