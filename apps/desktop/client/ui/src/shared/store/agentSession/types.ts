import type {
  BalancedAskCategory,
  ChapterCheckpointProfile,
  ModelConfig,
  ModelRetryStatusEvent,
  ParticipationGear,
  RuntimeIncidentCardPayload,
  SessionTitleSource,
  WorkbenchChildRoundTarget,
} from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import type { StoreApi } from 'zustand';
import type { AgentMode, AgentBehaviorMode, DefaultWorkbenchModePreference } from '../types';
import type { Attachment } from '../../types/attachment';
import type {
  AgentMessage,
  AgentSessionMeta,
  CompactSessionOutcome,
  InterruptedWorkItem,
  RecoverInterruptedWorkResult,
  ResumeBgTaskResult,
  ResumeTurnInput,
  TruncateSessionResult,
} from '../../api/agent';
import type { PickedImportFile } from '../../preload';
import type {
  AgentBgTaskView,
  AgentRunOutcome,
  AgentRunState,
  AgentRunStatePatch,
  BridgeNotice,
  ContextUsageSnapshot,
  ModelFallbackNotice,
  ModelSelectionNotice,
} from '../agentEvents';
import type { ChainRunState } from '../chainStreamBuffer';
import type { ChainTimelineState, EscalateFindingsEntry } from '../chainTimeline';
import type {
  SessionInputDraft,
  UnreadSessionReply,
  UnreadSessionReplyKind,
} from '../agentBackgroundUnread';

export type { AgentMessage, AgentSessionMeta };

export type AttachmentUploadPhase = 'uploading' | 'parsing' | 'ready' | 'error';

export type InboxUploadEntry = {
  state: AttachmentUploadPhase;
  label: string;
  errorKind?:
    | 'scanned'
    | 'not-image'
    | 'too-large'
    | 'decode-failed'
    | 'rejected-format'
    | 'rejected-size'
    | 'rejected-batch';
  variant?: 'image';
  thumbDataUrl?: string;
  note?: string;
};

export type AgentSessionSlice = {
  agentMode: AgentMode;
  setAgentMode: (mode: AgentMode) => void;
  defaultWorkbenchMode: DefaultWorkbenchModePreference;
  setDefaultWorkbenchMode: (pref: DefaultWorkbenchModePreference) => void;
  /** Persist the latest explicit author workbench mode choice (for "remember last"). */
  recordWorkbenchModeChoice: (mode: 'discussion' | 'execution', sessionId?: string | null) => void;
  agentBehaviorMode: AgentBehaviorMode;
  setAgentBehaviorMode: (mode: AgentBehaviorMode) => void;
  agentParticipationGear: ParticipationGear;
  agentBalancedAskCategories: BalancedAskCategory[];
  agentTrustAdjudication: boolean;
  setAgentParticipationGear: (
    gear: ParticipationGear,
    options?: { balancedAskCategories?: BalancedAskCategory[]; trustAdjudication?: boolean },
  ) => void;
  /** Session-scoped creation mode flag (disabled while running). */
  agentCreationMode: boolean;
  setAgentCreationMode: (creationMode: boolean) => void;

  agentSessionId: string | null;
  agentSessionTrackScope: SessionTrackScope;
  agentSessionBoundChapterId: string | null;
  agentMessages: AgentMessage[];
  toolPhase?: { sid: string; count: number; firstAt: number; lastAt: number };
  /** Readonly view flag for derived bg child sessions. */
  agentViewReadonly: boolean;
  agentViewSessionRole: 'primary' | 'child' | 'fork' | null;
  agentParentSessionId: string | null;
  returnToParentSession: () => void;
  /** Background task views keyed by childSessionId; cleared on project switch. */
  bgTasksByChildSession: Record<string, AgentBgTaskView>;
  loadAgentBgTasks: () => Promise<void>;
  /** Monotonic tick signaling AgentMessageItem to reveal streaming output immediately. */
  streamRevealTick: number;
  requestStreamReveal: () => void;
  /** Active view session running flag (distinct from isProjectRunActive and sessionSwitching). */
  activeSessionRunning: boolean;
  sessionSwitching: boolean;
  /** Owned UI operation, separate from a model run; cleared on project reset. */
  forkingSessionId: string | null;
  /** In-flight manual compaction sessions keyed by sessionId; guards re-entrancy. */
  compactingSessionIds: Record<string, true>;
  /** In-flight abort requests keyed by sessionId; converges rapid stop-then-resend. */
  abortingSessionIds: Record<string, true>;
  agentError: string | null;
  /** 当前活跃会话后端状态（'idle' | 'running' | 'completed' | 'aborted' | 'interrupted' | 'error'）。 */
  agentSessionStatus: string | null;
  /** Phase 1 断点续传：当前项目异常中断待恢复工作清单（仅含 crash/disconnect interrupted，不含主动 aborted）。 */
  interruptedWorkItems: InterruptedWorkItem[];
  /** 当前会话期是否暂时收起异常中断横幅（与当前活跃项目同步）。 */
  interruptedBannerDismissed: boolean;
  /** 按标准化项目路径隔离记录的横幅临时收起状态（跨项目切换互不污染）。 */
  interruptedBannerDismissedByProject: Record<string, boolean>;
  /** 是否正在执行全量一键恢复。 */
  recoveringInterruptedWork: boolean;
  /** 正在执行单项恢复/忽略的条目 ID 列表。 */
  recoveringItemIds: string[];
  /** 正在执行后台子任务续跑的 taskId 列表。 */
  resumingBgTaskIds: string[];
  /** 恢复操作部分失败时的提示文案。 */
  interruptedRecoveryError: string | null;
  loadInterruptedWork: () => Promise<void>;
  recoverInterruptedWork: (input?: {
    projectPath?: string;
    itemIds?: string[];
    action?: 'resume' | 'dismiss';
    batch?: boolean;
  }) => Promise<RecoverInterruptedWorkResult | null>;
  dismissInterruptedBanner: () => void;
  clearAgentError: () => void;
  resumeAgentTurn: (input: ResumeTurnInput) => Promise<boolean>;
  resumeAgentBgTask: (input: {
    taskId: string;
    additionalPrompt?: string;
    initiatedBy?: 'author' | 'leader';
  }) => Promise<ResumeBgTaskResult | null>;
  /** Returns true if the turn IPC was dispatched; false allows the caller to keep draft input. */
  sendAgentMessage: (
    content: string,
    retrySource?: { projectPath: string; sessionId: string; messageId: string },
    childRound?: {
      childRoundTarget?: WorkbenchChildRoundTarget;
      childRoundActionId?: string;
      resumeTurn?: ResumeTurnInput;
    },
  ) => Promise<boolean>;
  truncateAgentMessages: (messageId: string) => Promise<TruncateSessionResult>;
  forkAgentMessage: (messageId: string) => Promise<boolean>;
  compactAgentContext: (sessionId?: string) => Promise<CompactSessionOutcome | null>;
  cancelAgent: () => void;
  newAgentSession: (opts?: {
    trackScope?: SessionTrackScope;
    boundChapterId?: string;
  }) => Promise<void>;
  ensureWorkbenchDraftSession: () => Promise<void>;
  workbenchDraftSessionPending: boolean;
  workbenchDraftSessionError: boolean;
  workbenchDraftCreateRequest: { sessionId: string; requestId: number } | null;
  /** Reset all agent conversation state when the active project changes. */
  resetAgentForProjectSwitch: () => void;
  /** Resume only after the existing watched-project association has been acknowledged. */
  resumeAgentAfterProjectAssociation: (projectPath: string) => Promise<void>;

  /** Per-session run states (persists across project switches). */
  agentRunStates: Record<string, AgentRunState>;
  setAgentRunState: (sessionId: string, patch: AgentRunStatePatch) => void;
  clearAgentRunState: (sessionId: string) => void;
  /** Per-session chapter chain run state (written by chainStreamBuffer). */
  chainRunBySession: Record<string, ChainRunState>;
  /** Terminal chain snapshot captured when a new turn begins on a session (distinguishes stale vs current-turn errors). */
  preTurnStaleChainBySession: Record<string, ChainRunState>;
  /** Normalized projectPath -> active chapter chain stub sessionId anchor. */
  chainRunAnchorByProject: Record<string, string>;
  /** Explicit conversation navigation hides cross-session project cards; stored runs remain intact. */
  agentChainFallbackHidden: boolean;
  /** Per-session writing timeline state (written by chainTimeline). */
  chainTimelineBySession: Record<string, ChainTimelineState>;
  /** Cached escalate findings keyed by sessionId. */
  escalateFindingsBySession: Record<string, EscalateFindingsEntry>;

  modelFallbackNotices: Record<string, ModelFallbackNotice[]>;
  modelRetryBySession: Record<string, ModelRetryStatusEvent>;
  activeModelBySession: Record<string, { keyId: string; modelId: string }>;
  modelSelectionNotices: Record<string, ModelSelectionNotice[]>;
  bridgeNoticesBySession: Record<string, BridgeNotice[]>;
  runOutcomeBySession: Record<string, AgentRunOutcome>;
  contextUsageBySession: Record<string, ContextUsageSnapshot>;
  /** Local zero-LLM runtime incident cards scoped to the active session & project epoch. */
  runtimeIncidentCards: RuntimeIncidentCardPayload[];
  dismissRuntimeIncidentCard: (incidentId: string) => void;
  /** Unread terminal replies/errors from background primary sessions in the current project. */
  unreadReplyBySession: Record<string, UnreadSessionReply>;
  markSessionUnread: (
    sessionId: string,
    kind: UnreadSessionReplyKind,
    sessionTitle?: string,
  ) => void;
  clearSessionUnread: (sessionId: string) => void;
  /** Per-session composer drafts keyed by `${normalizedProjectPath}::${sessionId ?? '__draft__'}`. */
  inputDraftsBySessionKey: Record<string, SessionInputDraft>;
  activeDraftSlotKey: string | null;
  setSessionInputDraft: (key: string, patch: { text?: string; attachments?: Attachment[] }) => void;
  clearSessionInputDraft: (key: string) => void;
  syncSessionDraftOnSwitch: (
    prevKey: string,
    nextKey: string,
    prevText: string,
    nextSessionId: string | null,
  ) => void;

  pendingAttachments: Attachment[];
  addAttachment: (attachment: Attachment) => void;
  removeAttachment: (id: string) => void;
  clearAttachments: () => void;

  attachmentUploadStates: Record<string, InboxUploadEntry>;
  uploadInboxFiles: (files: File[]) => Promise<void>;
  uploadInboxGrantedFiles: (pickedFiles: PickedImportFile[]) => Promise<void>;
  uploadChatImages: (files: File[]) => Promise<void>;
  attachInboxMaterial: (relPath: string, displayName: string) => Promise<void>;
  removeAttachmentUpload: (uploadId: string) => void;

  agentSessions: AgentSessionMeta[];
  draftSession: boolean;
  sessionListIncludeChildren: boolean;
  setSessionListIncludeChildren: (includeChildren: boolean) => void;
  loadAgentSessions: (opts?: { includeChildren?: boolean }) => Promise<void>;
  switchAgentSession: (sessionId: string, opts?: { autoResume?: boolean }) => Promise<void>;
  deleteAgentSession: (
    sessionId: string,
    opts?: { cascade?: boolean; deleteDrafts?: boolean },
  ) => Promise<void>;
  renameAgentSession: (sessionId: string, title: string) => Promise<void>;
  applyGenreContractToolMetadata: (metadata: unknown, projectPath?: string) => boolean;
};

export type AgentSessionDeps = AgentSessionSlice & {
  modelConfig?: ModelConfig;
  creativeFields?: { creative_preferences?: unknown };
  chapterCheckpointProfile?: ChapterCheckpointProfile;
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  resolvedLocale?: string;
  clearSessionPending: (sessionId: string) => void;
  clearPausedReviewFor?: (sessionId: string) => void;
  clearPendingPatchFor: (sessionId: string) => void;
  clearReviewLocalStateFor?: (sessionId: string) => void;
};

export type AgentSessionSet = StoreApi<AgentSessionDeps>['setState'];
export type AgentSessionGet = StoreApi<AgentSessionDeps>['getState'];

export type PendingSessionTitle = {
  title: string;
  titleSource: SessionTitleSource;
  projectPath?: string;
};

export type LocalDraftFlight = {
  token: number;
  epoch: number;
  promise: Promise<void>;
};

export type LocalDraftCandidate = {
  token: number;
  epoch: number;
  sessionId: string;
  preferences: string;
};

export type PendingGearOptionsRetry = {
  sessionId: string;
  gear: ParticipationGear;
  categories: BalancedAskCategory[];
  trust: boolean;
};

export type SessionListInFlight = {
  promise: Promise<void>;
  token: number;
  includeChildren: boolean;
};

export type InitialAgentPrefs = {
  initialDefaultWorkbenchMode: DefaultWorkbenchModePreference;
  initialMode: AgentMode;
  initialBehavior: AgentBehaviorMode;
  initialCreation: boolean;
  initialGear: ParticipationGear;
  initialGearCategories: BalancedAskCategory[];
  initialTrust: boolean;
};

export interface AgentSessionCoordinator {
  set: AgentSessionSet;
  get: AgentSessionGet;
  initial: InitialAgentPrefs;
  projectEpoch: number;
  lastResetProjectKey: string;
  pendingSessionTitles: Map<string, PendingSessionTitle>;
  sessionRunGeneration: Map<string, number>;
  abortingSessionPromises: Map<string, Promise<void>>;
  convergingAbortSendSessions: Set<string>;
  sessionListToken: number;
  sessionSwitchToken: number;
  autoResumeToken: number;
  localDraftFlight: LocalDraftFlight | null;
  localDraftCandidate: LocalDraftCandidate | null;
  localDraftRequestId: number;
  sessionListInFlight: SessionListInFlight | null;
  modeSwitchToken: number;
  confirmedMode: AgentMode;
  confirmedModeSessionId: string | null;
  behaviorSwitchToken: number;
  confirmedBehavior: AgentBehaviorMode;
  confirmedBehaviorSessionId: string | null;
  creationSwitchToken: number;
  confirmedCreation: boolean;
  confirmedCreationSessionId: string | null;
  gearSwitchToken: number;
  confirmedGear: ParticipationGear;
  confirmedGearCategories: BalancedAskCategory[];
  confirmedGearTrust: boolean;
  confirmedGearSessionId: string | null;
  gearOptionsExplicitSync: boolean;
  pendingGearOptionsRetry: PendingGearOptionsRetry | null;
  modeSwitchQueue: Promise<void>;
  behaviorSwitchQueue: Promise<void>;
  gearSwitchQueue: Promise<void>;
  bumpSessionRunGeneration: (sid: string) => number;
  invalidateLocalDraftIntent: () => void;
  isCurrentProjectScope: (epoch: number, projectPath: string | undefined) => boolean;
  resolveSessionTrackForState: (requested?: SessionTrackScope) => SessionTrackScope;
  notifyProjectRunBusy: (
    heldBySessionId: string | undefined,
    projectPath: string | undefined,
  ) => void;
  cleanupAfterSessionDeletion: (deletedId: string) => void;
}
