import {
  BALANCED_ASK_CATEGORIES_DEFAULT,
  PARTICIPATION_GEAR_DEFAULT,
  TRUST_ADJUDICATION_DEFAULT,
  workbenchChildRoundTargetSchema,
  workbenchRecallSendRejectionSchema,
  type BalancedAskCategory,
  type ImageAttachment,
  type ModelConfig,
  type ModelRetryStatusEvent,
  type ParticipationGear,
  type ResolveInboxAttachmentResult,
  type RuntimeIncidentCardPayload,
  type SessionTitleSource,
} from '@closure/shared-contracts';
import type { StateCreator } from 'zustand';
import {
  coerceAuthoritativeSessionTrackScope,
  type SessionTrackScope,
} from '@closure/shared-contracts/renderer';
import type { AgentMode, AgentBehaviorMode } from './types';
import type { Attachment, FileAttachment } from '../types/attachment';
import {
  createAgentSession,
  fetchAgentSession,
  forkAgentSession as forkSessionAtEntry,
  setAgentSessionMode,
  setAgentSessionBehaviorMode,
  setAgentSessionCreationMode,
  setAgentSessionParticipationGear,
  deleteAgentSession as deleteSession,
  compactAgentSession,
  normalizeCompactSessionOutcome,
  type CompactSessionOutcome,
  renameAgentSession as apiRenameAgentSession,
  truncateAgentSession as truncateSession,
  type TruncateSessionResult,
  listAgentBgTasks,
  listAgentSessions,
  streamAgentMessage,
  isAuthorUserMessage,
  lastRetryableUserMessage,
  resumeAgentBgTask as apiResumeAgentBgTask,
  listInterruptedWork as apiListInterruptedWork,
  recoverInterruptedWork as apiRecoverInterruptedWork,
  type AgentMessage,
  type AgentSessionMeta,
  type ResumeTurnInput,
  type ResumeBgTaskResult,
  type InterruptedWorkItem,
  type RecoverInterruptedWorkResult,
} from '../api/agent';
import {
  classifyImportRejections,
  dialogueModelRefFromConfig,
  generateAttachmentDescription,
  hasImportFileBuffersBridge,
  importFileBuffersToInbox,
  importFilesToInbox,
  MAX_INBOX_UPLOAD_FILE_BYTES,
  NON_UTF8_ATTACHMENT_ADVISORY,
  pathForUploadFile,
  readInboxMaterialText,
  resolveInboxAttachment,
  shouldSkipAttachmentDescription,
  storeAttachmentDescription,
} from '../api/inboxAttachments';
import type { ImportFileBufferEntry, PickedImportFile } from '../preload';
import {
  compressChatImage,
  imageFileStem,
  saveChatImage,
  sha256Hex,
  type ChatImageCompressResult,
} from '../api/chatImages';
import { ensureWorkbenchLocalSession } from '../api/workbench';
import { randomUUID } from '../util/id';
import { registerProjectReset } from './resetRegistry';
import { storage } from './storage';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import { renderAgentErrorMessage } from '../utils/agentErrorDisplay';
import {
  rememberSessionMode,
  rememberSessionProject,
  forgetSessionTrack,
  getSessionProject,
  isSessionDeleted,
  type AgentRunState,
  type AgentRunStatePatch,
  type AgentRunOutcome,
  type AgentBgTaskView,
  type ModelFallbackNotice,
  type ModelSelectionNotice,
  type BridgeNotice,
  type ContextUsageSnapshot,
} from './agentEvents';
import { omitSessionRetryKey } from './agentModelRetry';
import { checkLocalOnlyStoreSend } from '../model/localOnlyReadiness';
import { forgetSessionStreams, purgeSessionStreams } from './agentStreamBuffer';
import {
  beginSessionRunPhase,
  clearAllSessionRunPhases,
  endSessionRunPhase,
} from './agentRunPhaseTracker';
import {
  forgetChainRunBuffer,
  hydrateChainModelHistory,
  hydrateChainModelProjection,
  type ChainRunState,
} from './chainStreamBuffer';
import {
  forgetChainTimeline,
  type ChainTimelineState,
  type EscalateFindingsEntry,
} from './chainTimeline';
import {
  normalizeProjectPathForCompare,
  sameProjectPath,
  showRunBusyToast,
  isPrimaryListableSession,
  isChainStubSession,
} from './projectRunBusy';
import {
  clearBackgroundToastThrottle,
  makeSessionInputDraftKey,
  migrateLocalDraftSlotToSession,
  omitSessionInputDraft,
  omitSessionInputDraftsForProject,
  omitSessionInputDraftsForSession,
  omitUnreadReply,
  pruneSessionInputDrafts,
  syncSessionDraftAttachments,
  transitionSessionDraftSlot,
  upsertSessionInputDraft,
  upsertUnreadReply,
  type SessionInputDraft,
  type UnreadSessionReply,
  type UnreadSessionReplyKind,
} from './agentBackgroundUnread';
import {
  AGENT_BEHAVIOR_KEY,
  AGENT_CREATION_KEY,
  AGENT_GEAR_CATEGORIES_KEY,
  AGENT_GEAR_KEY,
  AGENT_MODE_KEY,
  AGENT_TRUST_KEY,
  applySessionTitleOverrides,
  extractWorldConstitutionPatchData,
  gearOptionsIfChanged,
  hasOnlyRecoveredPendingQuestions,
  isProjectRunActive,
  isRecoveredPendingQuestion,
  isSandboxShowcaseProject,
  isWaitingOrPausedSessionStatus,
  nativeForkTarget,
  readPersistedBehavior,
  readPersistedCreation,
  readPersistedGear,
  readPersistedGearCategories,
  readPersistedMode,
  readPersistedTrust,
  resolveCompactFailureToast,
  writeSessionTitleOverride,
  type PendingQuestionLike,
} from './agentSessionHelpers';

export {
  extractWorldConstitutionPatchData,
  gearOptionsIfChanged,
  isProjectRunActive,
  nativeForkTarget,
  resolveCompactFailureToast,
};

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
      childRoundTarget?: import('@closure/shared-contracts').WorkbenchChildRoundTarget;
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

type Deps = AgentSessionSlice & {
  modelConfig?: ModelConfig;
  creativeFields?: { creative_preferences?: unknown };
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  resolvedLocale?: string;
  /** 跨 slice 清理面（cancelAgent / deleteAgentSession 清对应会话的键控挂起卡）。 */
  clearSessionPending: (sessionId: string) => void;
  clearPausedReviewFor: (sessionId: string) => void;
  clearPendingPatchFor: (sessionId: string) => void;
  /** 09-13 子3 W4：五审阅本地态键（reviewResuming/selection/intent 族）随会话消亡清理。 */
  clearReviewLocalStateFor: (sessionId: string) => void;
};

export const createAgentSessionSlice: StateCreator<Deps, [], [], AgentSessionSlice> = (
  set,
  get,
) => {
  const initialMode = readPersistedMode();
  const initialBehavior = readPersistedBehavior();
  const initialCreation = readPersistedCreation();
  const initialGear = readPersistedGear();
  const initialGearCategories = readPersistedGearCategories();
  const initialTrust = readPersistedTrust();
  let projectEpoch = 0;
  let lastResetProjectKey = '';
  const pendingSessionTitles = new Map<
    string,
    { title: string; titleSource: SessionTitleSource; projectPath?: string }
  >();
  const applyLiveSessionTitleUpdate = (
    sessionId: string,
    title: string,
    titleSource: SessionTitleSource,
    eventProjectPath?: string,
  ): void => {
    const currentProjectPath = get().currentProject?.path;
    if (
      eventProjectPath &&
      currentProjectPath &&
      !sameProjectPath(currentProjectPath, eventProjectPath)
    ) {
      return;
    }
    const existing = get().agentSessions.find((sess) => sess.id === sessionId);
    if (existing) {
      if (titleSource !== 'manual' && existing.titleSource === 'manual') return;
      if (titleSource === 'fallback' && existing.titleSource === 'auto') return;
      if (existing.title === title && existing.titleSource === titleSource) return;
      set((s) => ({
        agentSessions: s.agentSessions.map((sess) =>
          sess.id === sessionId
            ? titleSource !== 'manual' && sess.titleSource === 'manual'
              ? sess
              : { ...sess, title, titleSource }
            : sess,
        ),
      }));
      return;
    }
    const prevPending = pendingSessionTitles.get(sessionId);
    if (prevPending && titleSource !== 'manual' && prevPending.titleSource === 'manual') return;
    if (prevPending && titleSource === 'fallback' && prevPending.titleSource === 'auto') return;
    pendingSessionTitles.set(sessionId, { title, titleSource, projectPath: eventProjectPath });
  };
  if (
    typeof window !== 'undefined' &&
    typeof window.closureDesktop?.agent?.onAgentStreamEvent === 'function'
  ) {
    const titleWin = window as Window & { __agentSessionTitleUnsubscribe?: () => void };
    titleWin.__agentSessionTitleUnsubscribe?.();
    titleWin.__agentSessionTitleUnsubscribe = window.closureDesktop.agent.onAgentStreamEvent(
      (rawEvent) => {
        if (!rawEvent || typeof rawEvent !== 'object') return;
        const ev = rawEvent as {
          type?: unknown;
          sessionId?: unknown;
          projectPath?: unknown;
          data?: {
            sessionId?: unknown;
            title?: unknown;
            titleSource?: unknown;
            projectPath?: unknown;
          };
        };
        if (ev.type !== 'session-title-updated') return;
        const data = ev.data;
        const sid =
          typeof data?.sessionId === 'string' && data.sessionId
            ? data.sessionId
            : typeof ev.sessionId === 'string'
              ? ev.sessionId
              : '';
        const title = typeof data?.title === 'string' ? data.title.trim() : '';
        const source = data?.titleSource;
        if (!sid || !title || (source !== 'fallback' && source !== 'auto' && source !== 'manual'))
          return;
        const evProjectPath =
          typeof data?.projectPath === 'string'
            ? data.projectPath
            : typeof ev.projectPath === 'string'
              ? ev.projectPath
              : undefined;
        applyLiveSessionTitleUpdate(sid, title, source, evProjectPath);
      },
    );
  }
  const sessionRunGeneration = new Map<string, number>();
  const abortingSessionPromises = new Map<string, Promise<void>>();
  const convergingAbortSendSessions = new Set<string>();
  const ABORT_CONVERGE_TIMEOUT_MS = 1500;
  const bumpSessionRunGeneration = (sid: string): number => {
    const n = (sessionRunGeneration.get(sid) ?? 0) + 1;
    sessionRunGeneration.set(sid, n);
    return n;
  };
  let sessionListToken = 0;
  let sessionSwitchToken = 0;
  let autoResumeToken = 0;
  let localDraftFlight: { token: number; epoch: number; promise: Promise<void> } | null = null;
  let localDraftCandidate: {
    token: number;
    epoch: number;
    sessionId: string;
    preferences: string;
  } | null = null;
  let localDraftRequestId = 0;
  const invalidateLocalDraftIntent = () => {
    localDraftCandidate = null;
    set({
      workbenchDraftSessionPending: false,
      workbenchDraftSessionError: false,
      workbenchDraftCreateRequest: null,
    });
  };
  let sessionListInFlight: {
    promise: Promise<void>;
    token: number;
    includeChildren: boolean;
  } | null = null;
  let modeSwitchToken = 0;
  let confirmedMode = initialMode;
  let confirmedModeSessionId: string | null = null;
  let behaviorSwitchToken = 0;
  let confirmedBehavior = initialBehavior;
  let confirmedBehaviorSessionId: string | null = null;
  let creationSwitchToken = 0;
  let confirmedCreation = initialCreation;
  let confirmedCreationSessionId: string | null = null;
  let gearSwitchToken = 0;
  let confirmedGear = initialGear;
  let confirmedGearCategories = initialGearCategories;
  let confirmedGearTrust = initialTrust;
  let confirmedGearSessionId: string | null = null;
  let gearOptionsExplicitSync = false;
  let pendingGearOptionsRetry: {
    sessionId: string;
    gear: ParticipationGear;
    categories: BalancedAskCategory[];
    trust: boolean;
  } | null = null;
  let modeSwitchQueue: Promise<void> = Promise.resolve();
  let behaviorSwitchQueue: Promise<void> = Promise.resolve();
  let gearSwitchQueue: Promise<void> = Promise.resolve();

  const isCurrentProjectScope = (epoch: number, projectPath: string | undefined) =>
    projectEpoch === epoch && get().currentProject?.path === projectPath;

  const resolveSessionTrackForState = (requested?: SessionTrackScope): SessionTrackScope => {
    const st = get() as Deps & {
      projectWritingRulesByPath?: Readonly<Record<string, { bookDistributionProfile?: string }>>;
    };
    const projPath = st.currentProject?.path;
    const profile =
      projPath && st.projectWritingRulesByPath
        ? st.projectWritingRulesByPath[normalizeProjectPathForCompare(projPath)]
            ?.bookDistributionProfile
        : undefined;
    return coerceAuthoritativeSessionTrackScope(
      requested,
      profile,
      isSandboxShowcaseProject(st.currentProject),
    );
  };

  const notifyProjectRunBusy = (
    heldBySessionId: string | undefined,
    projectPath: string | undefined,
  ): void => {
    const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
    showRunBusyToast({
      heldBySessionId,
      projectPath,
      locale,
      onJump: (sessionId) => {
        void get().switchAgentSession(sessionId);
      },
    });
  };

  const omitRecordKey = <T>(rec: Record<string, T>, key: string): Record<string, T> | undefined => {
    if (!(key in rec)) return undefined;
    const next = { ...rec };
    delete next[key];
    return next;
  };
  const omitPerRunSessionMaps = (s: Deps, sid: string): Partial<AgentSessionSlice> | null => {
    const modelFallbackNotices = omitRecordKey(s.modelFallbackNotices, sid);
    const modelSelectionNotices = omitRecordKey(s.modelSelectionNotices, sid);
    const activeModelBySession = omitRecordKey(s.activeModelBySession, sid);
    const bridgeNoticesBySession = omitRecordKey(s.bridgeNoticesBySession, sid);
    const contextUsageBySession = omitRecordKey(s.contextUsageBySession, sid);
    const runOutcomeBySession = omitRecordKey(s.runOutcomeBySession, sid);
    const modelRetryBySession = omitSessionRetryKey(s.modelRetryBySession, sid);
    if (
      !modelFallbackNotices &&
      !modelSelectionNotices &&
      !activeModelBySession &&
      !bridgeNoticesBySession &&
      !contextUsageBySession &&
      !runOutcomeBySession &&
      !modelRetryBySession
    )
      return null;
    return {
      ...(modelFallbackNotices ? { modelFallbackNotices } : {}),
      ...(modelSelectionNotices ? { modelSelectionNotices } : {}),
      ...(activeModelBySession ? { activeModelBySession } : {}),
      ...(bridgeNoticesBySession ? { bridgeNoticesBySession } : {}),
      ...(contextUsageBySession ? { contextUsageBySession } : {}),
      ...(runOutcomeBySession ? { runOutcomeBySession } : {}),
      ...(modelRetryBySession ? { modelRetryBySession } : {}),
    };
  };

  const cleanupAfterSessionDeletion = (deletedId: string): void => {
    get().clearSessionPending(deletedId);
    get().clearPausedReviewFor(deletedId);
    get().clearPendingPatchFor(deletedId);
    get().clearReviewLocalStateFor(deletedId);
    sessionRunGeneration.delete(deletedId);
    abortingSessionPromises.delete(deletedId);
    convergingAbortSendSessions.delete(deletedId);
    endSessionRunPhase(deletedId);
    get().clearAgentRunState(deletedId);
    forgetSessionTrack(deletedId);
    forgetSessionStreams(deletedId);
    forgetChainRunBuffer(deletedId);
    forgetChainTimeline(deletedId);
    clearBackgroundToastThrottle(deletedId);
    set((s) => {
      const nextUnread = omitUnreadReply(s.unreadReplyBySession, deletedId);
      const nextDrafts = omitSessionInputDraftsForSession(s.inputDraftsBySessionKey, deletedId);
      if (nextUnread === s.unreadReplyBySession && nextDrafts === s.inputDraftsBySessionKey)
        return s;
      return {
        ...(nextUnread !== s.unreadReplyBySession ? { unreadReplyBySession: nextUnread } : {}),
        ...(nextDrafts !== s.inputDraftsBySessionKey
          ? { inputDraftsBySessionKey: nextDrafts }
          : {}),
      };
    });
    set((s) => {
      const hadTimeline = deletedId in s.chainTimelineBySession;
      const hadEscalate = deletedId in s.escalateFindingsBySession;
      if (!hadTimeline && !hadEscalate) return s;
      const nextTimeline = { ...s.chainTimelineBySession };
      const nextEscalate = { ...s.escalateFindingsBySession };
      if (hadTimeline) delete nextTimeline[deletedId];
      if (hadEscalate) delete nextEscalate[deletedId];
      return { chainTimelineBySession: nextTimeline, escalateFindingsBySession: nextEscalate };
    });
    // Clear per-session notices, active model, context usage, outcome, and retry state.
    set((s) => omitPerRunSessionMaps(s, deletedId) ?? s);
    set((s) => {
      if (!(deletedId in s.chainRunBySession)) return s;
      const next = { ...s.chainRunBySession };
      delete next[deletedId];
      return { chainRunBySession: next };
    });
    // 被删会话若持有某项目的链锚，一并清（防悬空锚指向已删条目）。
    set((s) => {
      if (!Object.values(s.chainRunAnchorByProject).includes(deletedId)) return s;
      const next: Record<string, string> = {};
      for (const [key, owner] of Object.entries(s.chainRunAnchorByProject)) {
        if (owner !== deletedId) next[key] = owner;
      }
      return { chainRunAnchorByProject: next };
    });
    if (get().agentSessionId === deletedId) {
      const fallbackDraftKey = makeSessionInputDraftKey(get().currentProject?.path, null);
      set((s) => ({
        agentSessionId: null,
        agentMessages: [],
        activeSessionRunning: false,
        agentViewReadonly: false,
        agentViewSessionRole: null,
        agentParentSessionId: null,
        runtimeIncidentCards: [],
        pendingAttachments: [...(s.inputDraftsBySessionKey[fallbackDraftKey]?.attachments ?? [])],
        attachmentUploadStates: {},
        activeDraftSlotKey: fallbackDraftKey,
      }));
    } else {
      set((s) => {
        const next = s.runtimeIncidentCards.filter((card) => card.sessionId !== deletedId);
        return next.length === s.runtimeIncidentCards.length ? s : { runtimeIncidentCards: next };
      });
    }
    // 被删会话名下（父）或其自身（子）的后台任务条目一并清（防悬空卡）。
    set((s) => {
      const entries = Object.values(s.bgTasksByChildSession);
      const hit = entries.some(
        (e) => e.parentSessionId === deletedId || e.childSessionId === deletedId,
      );
      if (!hit) return s;
      const next = { ...s.bgTasksByChildSession };
      for (const e of entries) {
        if (e.parentSessionId === deletedId || e.childSessionId === deletedId)
          delete next[e.childSessionId];
      }
      return { bgTasksByChildSession: next };
    });
  };

  // ── 09-01 A3：inbox 附件上传（uploading → parsing → ready | error 状态机）──

  /** description 异步回填串行链（API 并发纪律——多 fresh 附件逐个生成，不并发突刺）。 */
  let inboxDescriptionQueue: Promise<void> = Promise.resolve();

  const setUploadEntry = (uploadId: string, patch: Partial<InboxUploadEntry>) =>
    set((s) => {
      const prev = s.attachmentUploadStates[uploadId];
      // 在途移除守卫：chip 已被用户移除 → 不复活（完成回调据此弃挂）。
      if (!prev) return s;
      return {
        attachmentUploadStates: { ...s.attachmentUploadStates, [uploadId]: { ...prev, ...patch } },
      };
    });

  const deleteUploadEntry = (uploadId: string) =>
    set((s) => {
      if (!(uploadId in s.attachmentUploadStates)) return s;
      const next = { ...s.attachmentUploadStates };
      delete next[uploadId];
      return { attachmentUploadStates: next };
    });

  /** fresh 描述异步回填：读派生材料 → 生成一句话定性 → 回填附件并写回 sidecar（never-throws，乱码跳过，capturedMtime 守卫）。 */
  const backfillInboxDescription = async (args: {
    projectPath: string;
    epoch: number;
    attachmentId: string;
    derivedPath: string;
    /** resolve 返回的 mtime（= 附件 fileMtime）——CR-013 TOCTOU 守卫载荷。 */
    capturedMtime?: number;
  }): Promise<void> => {
    const { projectPath, epoch, attachmentId, derivedPath, capturedMtime } = args;
    try {
      const content = await readInboxMaterialText(projectPath, derivedPath);
      if (!content || !isCurrentProjectScope(epoch, projectPath)) return;
      // CR-010③：乱码守卫（生成输入同窗检测，纯代码判定）——跳过生成不报错。
      if (shouldSkipAttachmentDescription(content)) return;
      // 跨 slice 读（state-management spec 惯例：typed cleanup tracked）。
      const modelConfig = (get() as unknown as { modelConfig?: ModelConfig }).modelConfig;
      const description = await generateAttachmentDescription({
        modelRef: dialogueModelRefFromConfig(modelConfig),
        content,
      });
      if (description === null) return; // 失败/超时静默（preview 兜底，不报错不影响发送）
      if (!isCurrentProjectScope(epoch, projectPath)) return;
      if (!get().pendingAttachments.some((a) => a.id === attachmentId)) return; // 已发送/已移除
      const describedAt = Date.now();
      set((s) => ({
        pendingAttachments: s.pendingAttachments.map((a) =>
          a.id === attachmentId && a.type === 'file' ? { ...a, description, describedAt } : a,
        ),
      }));
      // 写回 sidecar（fire-and-forget；失败静默——缓存可再生，重新挂载时会重新生成）。
      void storeAttachmentDescription({
        projectPath,
        filePath: derivedPath,
        description,
        capturedMtime,
      }).catch(() => {});
    } catch {
      /* never-throws */
    }
  };

  /** 挂附件协议消费端：resolve 后挂 file 指针并迁移 ready；fresh 入队描述回填，失败标 error（原件保留）。 */
  const resolveAndAttachInboxFile = async (args: {
    projectPath: string;
    epoch: number;
    /** null = 无对应 chip（导入数超 chip 数的兜底路径），直接挂载不经状态机。 */
    uploadId: string | null;
    relPath: string;
    label: string;
  }): Promise<void> => {
    const { projectPath, epoch, uploadId, relPath, label } = args;
    if (uploadId) setUploadEntry(uploadId, { state: 'parsing' });
    let result: ResolveInboxAttachmentResult;
    try {
      result = await resolveInboxAttachment({ projectPath, filePath: relPath });
    } catch {
      if (uploadId && isCurrentProjectScope(epoch, projectPath)) {
        setUploadEntry(uploadId, { state: 'error' });
      }
      return;
    }
    if (!isCurrentProjectScope(epoch, projectPath)) return; // 复查 M3：切项目守卫
    if (!result.ok) {
      if (uploadId) {
        setUploadEntry(uploadId, {
          state: 'error',
          errorKind: result.kind === 'scanned' ? 'scanned' : undefined,
        });
      }
      return;
    }
    if (uploadId && !(uploadId in get().attachmentUploadStates)) return; // 在途移除守卫
    const attachment: FileAttachment = {
      type: 'file',
      id: result.derivedPath,
      label,
      // CR-010①：preview 被编码检测抑制为空（非 UTF-8/GBK）且带解析备注 → 填机器提示
      // 文案（指针块「预览:」行保门控成立——模型侧引导可达；与引导行同语言域，不走 i18n）。
      preview:
        result.preview ||
        (result.notes && result.notes.length > 0 ? NON_UTF8_ATTACHMENT_ADVISORY : undefined),
      description: result.description,
      describedAt: result.describedAt,
      fileMtime: result.mtime,
    };
    get().addAttachment(attachment);
    if (uploadId) {
      // 条目迁移 ready（键 = 附件 id；chip 转由 pendingAttachments 侧渲染）。CR-010②：
      // 备注首项随迁移携带（chip tooltip 消费——用户侧提示面）。
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        delete next[uploadId];
        next[result.derivedPath] = {
          state: 'ready',
          label,
          ...(result.notes && result.notes.length > 0 ? { note: result.notes[0] } : {}),
        };
        return { attachmentUploadStates: next };
      });
    }
    if (!result.description) {
      // 入队 thunk（非已启动的 promise）——真正串行：上一个回填完成后才发起下一个
      // generateText（API 并发纪律）。CR-013：携带 resolve 时 mtime 供 sidecar 写回守卫。
      inboxDescriptionQueue = inboxDescriptionQueue
        .then(() =>
          backfillInboxDescription({
            projectPath,
            epoch,
            attachmentId: result.derivedPath,
            derivedPath: result.derivedPath,
            capturedMtime: result.mtime,
          }),
        )
        .catch(() => {});
    }
  };

  /** 共享收口（uploadInboxFiles/uploadInboxGrantedFiles）：拒收 toast + chip 对位 + leftover 标错 + 串行 resolve。 */
  const finalizeInboxUploadBatch = async (args: {
    projectPath: string;
    epoch: number;
    entries: Array<{ uploadId: string; label: string }>;
    imported: string[];
    rejected: string[];
  }): Promise<void> => {
    const { projectPath, epoch, entries, imported, rejected } = args;
    if (!isCurrentProjectScope(epoch, projectPath)) return; // 复查 M3
    const rejectTiers = classifyImportRejections(rejected);
    if (rejected.length > 0) {
      const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
      const segments: string[] = [];
      if (rejectTiers.format.length > 0) {
        segments.push(
          translate(locale, 'agent.uploadRejectedFormat', {
            names: rejectTiers.format.slice(0, 5).join('、'),
          }),
        );
      }
      if (rejectTiers.tooLarge.length > 0) {
        segments.push(
          translate(locale, 'agent.uploadRejectedTooLarge', {
            names: rejectTiers.tooLarge.slice(0, 5).join('、'),
          }),
        );
      }
      if (rejectTiers.batchLimit.length > 0) {
        segments.push(
          translate(locale, 'agent.uploadRejectedBatchLimit', {
            names: rejectTiers.batchLimit.slice(0, 5).join('、'),
          }),
        );
      }
      if (segments.length > 0) {
        useToastStore.getState().showToast(segments.join('；'), 'warning', 5000);
      }
    }
    const used = new Set<string>();
    const resolveQueue: { uploadId: string | null; rel: string }[] = [];
    const unmatched: string[] = [];
    for (const rel of imported) {
      const base = rel.split('/').pop() ?? rel;
      const hit = entries.find((e) => !used.has(e.uploadId) && e.label === base);
      if (hit) {
        used.add(hit.uploadId);
        resolveQueue.push({ uploadId: hit.uploadId, rel });
      } else {
        unmatched.push(rel);
      }
    }
    for (const rel of unmatched) {
      const free = entries.find((e) => !used.has(e.uploadId));
      if (free) used.add(free.uploadId);
      resolveQueue.push({ uploadId: free ? free.uploadId : null, rel });
    }
    const rejectKindByBase = new Map<string, NonNullable<InboxUploadEntry['errorKind']>>();
    for (const n of rejectTiers.format) rejectKindByBase.set(n, 'rejected-format');
    for (const n of rejectTiers.tooLarge) rejectKindByBase.set(n, 'rejected-size');
    for (const n of rejectTiers.batchLimit) rejectKindByBase.set(n, 'rejected-batch');
    for (const e of entries) {
      if (!used.has(e.uploadId)) {
        setUploadEntry(e.uploadId, { state: 'error', errorKind: rejectKindByBase.get(e.label) });
      }
    }
    for (const { uploadId, rel } of resolveQueue) {
      const label =
        entries.find((e) => e.uploadId === uploadId)?.label ?? rel.split('/').pop() ?? rel;
      await resolveAndAttachInboxFile({ projectPath, epoch, uploadId, relPath: rel, label });
    }
  };

  // The agent conversation is keyed to a project path; drop it on switch so
  // messages, session id and pending cards can't bleed into the new
  // project. Delegates to the slice's own resetAgentForProjectSwitch action.
  registerProjectReset(() => {
    get().resetAgentForProjectSwitch();
  });

  // 09-13 子3 W2：escalate findings 挂起键按 owner 归属保留（mirror pausedReview 的
  // CR-T1-025 语义——escalate-pause 链停在等裁决，清了就永久丢：主进程 run 死等只能 abort
  // 救）。有归属（getSessionProject 已知）的键跨项目存活，渲染面按 sessionId 键控隔离；
  // 仅清无归属残键。
  registerProjectReset(() => {
    set((s) => {
      const next: Record<string, EscalateFindingsEntry> = {};
      for (const sid of Object.keys(s.escalateFindingsBySession)) {
        if (getSessionProject(sid) !== undefined) next[sid] = s.escalateFindingsBySession[sid];
      }
      return { escalateFindingsBySession: next };
    });
  });

  return {
    agentMode: initialMode,
    setAgentMode: (mode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_MODE_KEY, mode);
      set({ agentMode: mode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        confirmedMode = mode;
        confirmedModeSessionId = null;
        return;
      }
      if (confirmedModeSessionId !== sessionId) {
        confirmedMode = state.agentMode;
        confirmedModeSessionId = sessionId;
      }
      const token = ++modeSwitchToken;
      const epoch = projectEpoch;
      const projectPath = state.currentProject?.path;
      modeSwitchQueue = modeSwitchQueue.then(async () => {
        if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionMode(sessionId, projectPath, mode);
          if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            confirmedMode = mode;
          } else if (token === modeSwitchToken) {
            storage.set(AGENT_MODE_KEY, confirmedMode);
            set({ agentMode: confirmedMode, agentError: 'agent.modeSwitchFailed' });
          }
        } catch {
          if (
            token === modeSwitchToken &&
            isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_MODE_KEY, confirmedMode);
            set({ agentMode: confirmedMode, agentError: 'agent.modeSwitchFailed' });
          }
        }
      });
    },
    agentBehaviorMode: initialBehavior,
    // 9.8 创作模式（design D1）：会话级创作模式标志（localStorage 记忆初值；session 读回覆盖）。
    agentCreationMode: initialCreation,
    setAgentBehaviorMode: (behaviorMode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_BEHAVIOR_KEY, behaviorMode);
      set({ agentBehaviorMode: behaviorMode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        confirmedBehavior = behaviorMode;
        confirmedBehaviorSessionId = null;
        return;
      }
      if (confirmedBehaviorSessionId !== sessionId) {
        confirmedBehavior = state.agentBehaviorMode;
        confirmedBehaviorSessionId = sessionId;
      }
      const token = ++behaviorSwitchToken;
      const epoch = projectEpoch;
      const projectPath = state.currentProject?.path;
      behaviorSwitchQueue = behaviorSwitchQueue.then(async () => {
        if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionBehaviorMode(sessionId, projectPath, behaviorMode);
          if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            confirmedBehavior = behaviorMode;
          } else if (token === behaviorSwitchToken) {
            storage.set(AGENT_BEHAVIOR_KEY, confirmedBehavior);
            set({ agentBehaviorMode: confirmedBehavior, agentError: 'agent.behaviorSwitchFailed' });
          }
        } catch {
          if (
            token === behaviorSwitchToken &&
            isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_BEHAVIOR_KEY, confirmedBehavior);
            set({ agentBehaviorMode: confirmedBehavior, agentError: 'agent.behaviorSwitchFailed' });
          }
        }
      });
    },
    setAgentCreationMode: (creationMode) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      storage.set(AGENT_CREATION_KEY, creationMode);
      set({ agentCreationMode: creationMode });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        confirmedCreation = creationMode;
        confirmedCreationSessionId = null;
        return;
      }
      if (confirmedCreationSessionId !== sessionId) {
        confirmedCreation = state.agentCreationMode;
        confirmedCreationSessionId = sessionId;
      }
      const token = ++creationSwitchToken;
      const epoch = projectEpoch;
      const projectPath = state.currentProject?.path;
      void (async () => {
        if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionCreationMode(sessionId, projectPath, creationMode);
          if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          // CR-09-23-e9-8-7: token guard on the ok path too — this axis is NOT
          // queue-serialized (behaviorMode/gear run through a promise queue where
          // in-order arrival makes the guard redundant), so a stale switch's ok can
          // land after a newer switch already confirmed; without the guard it would
          // corrupt confirmedCreation, the rollback target for the next failure.
          if (ok && token === creationSwitchToken) {
            confirmedCreation = creationMode;
          } else if (token === creationSwitchToken) {
            storage.set(AGENT_CREATION_KEY, confirmedCreation);
            set({
              agentCreationMode: confirmedCreation,
              agentError: 'agent.creationModeSwitchFailed',
            });
          }
        } catch {
          if (
            token === creationSwitchToken &&
            isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_CREATION_KEY, confirmedCreation);
            set({
              agentCreationMode: confirmedCreation,
              agentError: 'agent.creationModeSwitchFailed',
            });
          }
        }
      })();
    },
    agentParticipationGear: initialGear,
    agentBalancedAskCategories: initialGearCategories,
    agentTrustAdjudication: initialTrust,
    setAgentParticipationGear: (gear, options) => {
      const state = get();
      if (state.activeSessionRunning && !state.agentSessionId) return;
      const nextCategories = options?.balancedAskCategories ?? state.agentBalancedAskCategories;
      const nextTrust = options?.trustAdjudication ?? state.agentTrustAdjudication;
      storage.set(AGENT_GEAR_KEY, gear);
      storage.set(AGENT_GEAR_CATEGORIES_KEY, nextCategories);
      storage.set(AGENT_TRUST_KEY, nextTrust);
      set({
        agentParticipationGear: gear,
        agentBalancedAskCategories: nextCategories,
        agentTrustAdjudication: nextTrust,
      });
      const sessionId = state.agentSessionId;
      if (!sessionId) {
        confirmedGear = gear;
        confirmedGearCategories = nextCategories;
        confirmedGearTrust = nextTrust;
        confirmedGearSessionId = null;
        return;
      }
      if (confirmedGearSessionId !== sessionId) {
        confirmedGear = state.agentParticipationGear;
        confirmedGearCategories = state.agentBalancedAskCategories;
        confirmedGearTrust = state.agentTrustAdjudication;
        confirmedGearSessionId = sessionId;
      }
      const token = ++gearSwitchToken;
      const epoch = projectEpoch;
      const projectPath = state.currentProject?.path;
      // CR-009：options 的显式发送判定加入 explicitSync 维度——一旦曾显式同步过非默认值，
      // 即便改回默认也始终发送（防陈旧窄化值残留撤销用户操作）。
      const ipcOptions = gearOptionsIfChanged(nextCategories, nextTrust, gearOptionsExplicitSync);
      const optionsNowDiffer = ipcOptions !== undefined;
      gearSwitchQueue = gearSwitchQueue.then(async () => {
        if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
          return;
        try {
          const { ok } = await setAgentSessionParticipationGear(
            sessionId,
            projectPath,
            gear,
            ipcOptions,
          );
          if (!isCurrentProjectScope(epoch, projectPath) || get().agentSessionId !== sessionId)
            return;
          if (ok) {
            confirmedGear = gear;
            confirmedGearCategories = nextCategories;
            confirmedGearTrust = nextTrust;
            if (optionsNowDiffer) gearOptionsExplicitSync = true;
            if (pendingGearOptionsRetry && pendingGearOptionsRetry.sessionId === sessionId) {
              pendingGearOptionsRetry = null;
            }
          } else if (token === gearSwitchToken) {
            storage.set(AGENT_GEAR_KEY, confirmedGear);
            storage.set(AGENT_GEAR_CATEGORIES_KEY, confirmedGearCategories);
            storage.set(AGENT_TRUST_KEY, confirmedGearTrust);
            set({
              agentParticipationGear: confirmedGear,
              agentBalancedAskCategories: confirmedGearCategories,
              agentTrustAdjudication: confirmedGearTrust,
              agentError: 'agent.gearSwitchFailed',
            });
          }
        } catch {
          if (
            token === gearSwitchToken &&
            isCurrentProjectScope(epoch, projectPath) &&
            get().agentSessionId === sessionId
          ) {
            storage.set(AGENT_GEAR_KEY, confirmedGear);
            storage.set(AGENT_GEAR_CATEGORIES_KEY, confirmedGearCategories);
            storage.set(AGENT_TRUST_KEY, confirmedGearTrust);
            set({
              agentParticipationGear: confirmedGear,
              agentBalancedAskCategories: confirmedGearCategories,
              agentTrustAdjudication: confirmedGearTrust,
              agentError: 'agent.gearSwitchFailed',
            });
          }
        }
      });
    },
    agentSessionId: null,
    agentSessionTrackScope: 'public',
    agentSessionBoundChapterId: null,
    agentMessages: [],
    toolPhase: undefined,
    // W4：检视态标记初始（无会话 = 非 readonly）。
    agentViewReadonly: false,
    agentViewSessionRole: null,
    agentParentSessionId: null,
    returnToParentSession: () => {
      const parent = get().agentParentSessionId;
      // CR-11：父会话已删（tombstone）→ 回落新会话草稿，不切进死会话（fetch 报错死胡同）；
      // 切换失败（父在别端被删等竞态）同款回落（newAgentSession 顺带清 agentError 横幅）。
      if (parent && !isSessionDeleted(parent)) {
        void get()
          .switchAgentSession(parent)
          .catch(() => get().newAgentSession());
        return;
      }
      void get().newAgentSession();
    },
    bgTasksByChildSession: {},
    // dogfood R2 #11⑤：输入行直出钮 → 流式消息拉满的跨组件信号（见类型注释）。
    streamRevealTick: 0,
    requestStreamReveal: () => set((s) => ({ streamRevealTick: s.streamRevealTick + 1 })),
    activeSessionRunning: false,
    sessionSwitching: false,
    forkingSessionId: null,
    compactingSessionIds: {},
    abortingSessionIds: {},
    agentError: null,
    agentSessionStatus: null,
    interruptedWorkItems: [],
    interruptedBannerDismissed: false,
    interruptedBannerDismissedByProject: {},
    recoveringInterruptedWork: false,
    recoveringItemIds: [],
    resumingBgTaskIds: [],
    interruptedRecoveryError: null,
    agentRunStates: {},
    // dogfood T1 Stage 6：链运行态（写入方 chainStreamBuffer，此 slice 只持字段）。
    chainRunBySession: {},
    // dogfood T1 CR-T1-048：项目级链锚（写入方 agentEvents.anchorChainRun，此 slice 只持字段）。
    chainRunAnchorByProject: {},
    agentChainFallbackHidden: false,
    // 09-13 子3 W2：写作页运行时间线（写入方 chainTimeline 模块，此 slice 只持字段）。
    chainTimelineBySession: {},
    // 09-13 子3 W2：escalate findings 路由缓存（写入方 agentEvents / chapterReviewSlice
    // fallback，此 slice 只持字段 + 项目重置 owner 过滤）。
    escalateFindingsBySession: {},
    // 09-12 子2：回退通知 + 当前模型 chip（写入方 agentEvents，此 slice 只持字段）。
    modelFallbackNotices: {},
    modelRetryBySession: {},
    activeModelBySession: {},
    // 9.8 W3：模型选中通知（写入方 agentEvents，此 slice 只持字段）。
    modelSelectionNotices: {},
    bridgeNoticesBySession: {},
    runOutcomeBySession: {},
    contextUsageBySession: {},
    runtimeIncidentCards: [],
    dismissRuntimeIncidentCard: (incidentId) => {
      if (!incidentId) return;
      set((s) => {
        const next = s.runtimeIncidentCards.filter((card) => card.incidentId !== incidentId);
        return next.length === s.runtimeIncidentCards.length ? s : { runtimeIncidentCards: next };
      });
    },
    unreadReplyBySession: {},
    markSessionUnread: (sessionId, kind, sessionTitle) => {
      if (!sessionId) return;
      set((s) => ({
        unreadReplyBySession: upsertUnreadReply(
          s.unreadReplyBySession,
          sessionId,
          kind,
          sessionTitle,
        ),
      }));
    },
    clearSessionUnread: (sessionId) => {
      if (!sessionId) return;
      clearBackgroundToastThrottle(sessionId);
      set((s) => {
        const next = omitUnreadReply(s.unreadReplyBySession, sessionId);
        return next === s.unreadReplyBySession ? s : { unreadReplyBySession: next };
      });
    },
    inputDraftsBySessionKey: {},
    activeDraftSlotKey: null,
    setSessionInputDraft: (key, patch) => {
      if (!key) return;
      set((s) => {
        const existing = s.inputDraftsBySessionKey[key];
        const next = upsertSessionInputDraft(s.inputDraftsBySessionKey, key, {
          text: patch.text !== undefined ? patch.text : (existing?.text ?? ''),
          attachments:
            patch.attachments !== undefined ? patch.attachments : (existing?.attachments ?? []),
        });
        return next === s.inputDraftsBySessionKey ? s : { inputDraftsBySessionKey: next };
      });
    },
    clearSessionInputDraft: (key) => {
      if (!key) return;
      set((s) => {
        const next = omitSessionInputDraft(s.inputDraftsBySessionKey, key);
        return next === s.inputDraftsBySessionKey ? s : { inputDraftsBySessionKey: next };
      });
    },
    syncSessionDraftOnSwitch: (prevKey, nextKey, prevText, nextSessionId) => {
      if (!prevKey || !nextKey || prevKey === nextKey) return;
      set((s) => {
        if (s.activeDraftSlotKey === nextKey) return s;
        const { inputDraftsBySessionKey, pendingAttachments } = transitionSessionDraftSlot({
          drafts: s.inputDraftsBySessionKey,
          prevKey,
          nextKey,
          prevAttachments: s.pendingAttachments,
          prevText,
          nextSessionId,
        });
        return {
          inputDraftsBySessionKey,
          pendingAttachments,
          attachmentUploadStates: {},
          activeDraftSlotKey: nextKey,
        };
      });
    },

    setAgentRunState: (sessionId, patch) =>
      set((s) => {
        const prev = s.agentRunStates[sessionId];
        const next: AgentRunState = {
          sessionId,
          phase: patch.phase ?? prev?.phase ?? 'idle',
          projectPath: 'projectPath' in patch ? patch.projectPath : prev?.projectPath,
          activity: 'activity' in patch ? patch.activity : prev?.activity,
          // W4：bg 子会话角色登记（isProjectRunActive 口径排除数据源；patch 缺席时保留 prev）。
          sessionRole: 'sessionRole' in patch ? patch.sessionRole : prev?.sessionRole,
          updatedAt: Date.now(),
        };
        // delta 频率防护：相位/活动/归属无变化则不写 store（r7「勿每 delta 一次 set」）。
        if (
          prev &&
          prev.phase === next.phase &&
          prev.activity === next.activity &&
          prev.projectPath === next.projectPath &&
          prev.sessionRole === next.sessionRole
        )
          return s;
        return { agentRunStates: { ...s.agentRunStates, [sessionId]: next } };
      }),

    clearAgentRunState: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.agentRunStates)) return s;
        const next = { ...s.agentRunStates };
        delete next[sessionId];
        return { agentRunStates: next };
      }),

    applyGenreContractToolMetadata: (metadata, projectPath) => {
      if (!metadata || typeof metadata !== 'object') return false;
      const meta = metadata as Record<string, unknown>;
      const wcpObj =
        meta.worldConstitutionPatch &&
        typeof meta.worldConstitutionPatch === 'object' &&
        !Array.isArray(meta.worldConstitutionPatch)
          ? (meta.worldConstitutionPatch as Record<string, unknown>)
          : null;
      const isApplied = meta.applied === true || wcpObj?.applied === true;
      if (!isApplied) return false;

      const currentProjectPath = (get() as Deps).currentProject?.path;
      if (projectPath && currentProjectPath && !sameProjectPath(currentProjectPath, projectPath)) {
        return false;
      }

      const creativeBriefPatch =
        meta.creative_brief &&
        typeof meta.creative_brief === 'object' &&
        !Array.isArray(meta.creative_brief)
          ? (meta.creative_brief as Record<string, unknown>)
          : null;
      const worldSettingPatch = extractWorldConstitutionPatchData(meta);
      if (!creativeBriefPatch && !worldSettingPatch) return false;

      set((state) => {
        const full = state as unknown as { creativeFields?: Record<string, unknown> };
        const prevFields = full.creativeFields ?? {};
        const nextFields: Record<string, unknown> = { ...prevFields };
        if (creativeBriefPatch) {
          nextFields.creative_brief = creativeBriefPatch;
        }
        if (worldSettingPatch) {
          const prevWorld =
            prevFields.world_setting &&
            typeof prevFields.world_setting === 'object' &&
            !Array.isArray(prevFields.world_setting)
              ? (prevFields.world_setting as Record<string, unknown>)
              : {};
          nextFields.world_setting = { ...prevWorld, ...worldSettingPatch };
        }
        return { creativeFields: nextFields } as unknown as Partial<AgentSessionSlice>;
      });
      return true;
    },

    pendingAttachments: [],
    addAttachment: (attachment) =>
      set((s) => {
        if (attachment.type === 'session' && (!attachment.id || attachment.id === s.agentSessionId))
          return s;
        if (s.pendingAttachments.some((a) => a.id === attachment.id && a.type === attachment.type))
          return s;
        const nextAttachments = [...s.pendingAttachments, attachment];
        return {
          pendingAttachments: nextAttachments,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            nextAttachments,
          ),
        };
      }),
    removeAttachment: (id) =>
      set((s) => {
        const nextStates = { ...s.attachmentUploadStates };
        delete nextStates[id];
        const nextAttachments = s.pendingAttachments.filter((a) => a.id !== id);
        return {
          pendingAttachments: nextAttachments,
          attachmentUploadStates: nextStates,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            nextAttachments,
          ),
        };
      }),
    clearAttachments: () =>
      set((s) => {
        const next: Record<string, InboxUploadEntry> = {};
        for (const [key, entry] of Object.entries(s.attachmentUploadStates)) {
          if (entry.state !== 'ready') next[key] = entry;
        }
        return {
          pendingAttachments: [],
          attachmentUploadStates: next,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            [],
          ),
        };
      }),

    // ── 09-01 A3：inbox 附件上传状态机 ──

    attachmentUploadStates: {},

    async uploadInboxFiles(files) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || files.length === 0) return;
      const epoch = projectEpoch;
      // 每 file 一 chip（uploading）——进件即有确定性反馈（design D-B）。
      const entries = files.map((file) => ({
        uploadId: `upload-${randomUUID()}`,
        label: file.name,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries) next[e.uploadId] = { state: 'uploading', label: e.label };
        return { attachmentUploadStates: next };
      });

      let imported: string[] = [];
      let rejected: string[] = [];
      if (hasImportFileBuffersBridge()) {
        // CR-waves-acd-1：OS 拖拽 File 经有界 ArrayBuffer 上传，零主进程裸路径读盘。
        const payloads: ImportFileBufferEntry[] = [];
        for (let i = 0; i < files.length; i++) {
          const file = files[i]!;
          if (file.size > MAX_INBOX_UPLOAD_FILE_BYTES) {
            payloads.push({
              name: file.name,
              bytes: new Uint8Array(0),
              declaredSize: file.size,
            });
            continue;
          }
          try {
            const ab =
              typeof file.arrayBuffer === 'function'
                ? await file.arrayBuffer()
                : await new Response(file).arrayBuffer();
            payloads.push({
              name: file.name,
              bytes: new Uint8Array(ab),
              declaredSize: file.size,
            });
          } catch {
            setUploadEntry(entries[i]!.uploadId, { state: 'error' });
          }
        }
        if (payloads.length > 0) {
          try {
            ({ imported, rejected } = await importFileBuffersToInbox(projectPath, payloads));
          } catch {
            /* 全批失败——下方 leftover 处理统一转 error 态 */
          }
        }
      } else {
        // 换绝对路径（非缓冲区桥回退，兼容无 importFileBuffers 的局部单测 mock）；取不到路径的落 error 态。
        const sourcePaths: string[] = [];
        files.forEach((file, i) => {
          const p = pathForUploadFile(file);
          if (p) sourcePaths.push(p);
          else setUploadEntry(entries[i]!.uploadId, { state: 'error' });
        });
        if (sourcePaths.length > 0) {
          try {
            ({ imported, rejected } = await importFilesToInbox(projectPath, sourcePaths));
          } catch {
            /* 全批失败——下方 leftover 处理统一转 error 态 */
          }
        }
      }
      await finalizeInboxUploadBatch({ projectPath, epoch, entries, imported, rejected });
    },

    async uploadInboxGrantedFiles(pickedFiles) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || pickedFiles.length === 0) return;
      const epoch = projectEpoch;
      const entries = pickedFiles.map((item) => ({
        uploadId: `upload-${randomUUID()}`,
        label: item.name,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries) next[e.uploadId] = { state: 'uploading', label: e.label };
        return { attachmentUploadStates: next };
      });
      const grantTokens = pickedFiles.map((item) => item.grantId).filter(Boolean);
      let imported: string[] = [];
      let rejected: string[] = [];
      if (grantTokens.length > 0) {
        try {
          ({ imported, rejected } = await importFilesToInbox(projectPath, grantTokens));
        } catch {
          /* 全批失败——下方 leftover 处理统一转 error 态 */
        }
      }
      await finalizeInboxUploadBatch({ projectPath, epoch, entries, imported, rejected });
    },

    // ── 09-01 B4：chat 图片附件（三入口统一；mirror uploadInboxFiles 状态机形态）──

    async uploadChatImages(files) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || files.length === 0) return;
      const epoch = projectEpoch;
      // 每 file 一 chip（uploading，variant=image）——压缩/落盘在途即有确定性反馈。
      const entries = files.map((file) => ({
        uploadId: `upload-${randomUUID()}`,
        label: file.name || 'image',
        file,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries)
          next[e.uploadId] = { state: 'uploading', label: e.label, variant: 'image' };
        return { attachmentUploadStates: next };
      });
      // 逐图串行：canvas 压缩 + 落盘 IPC（API 并发纪律 mirror A3 resolve 串行）。
      for (const e of entries) {
        let compressed: ChatImageCompressResult;
        try {
          compressed = await compressChatImage(e.file);
        } catch {
          compressed = { ok: false, reason: 'decode-failed' }; // never-throws 兜底（解码/环境异常）
        }
        if (!isCurrentProjectScope(epoch, projectPath)) return; // 复查 M3：切项目守卫
        if (!(e.uploadId in get().attachmentUploadStates)) continue; // 在途移除守卫（chip 已被用户移除）
        if (!compressed.ok) {
          setUploadEntry(e.uploadId, { state: 'error', errorKind: compressed.reason });
          continue;
        }
        // 缩小后的 ok 结果提为 const（下方 set 闭包保留 narrowing）。
        const image = compressed;
        // 压缩即显缩略图（仍在 uploading 态——落盘 IPC 在途 chip 已可预览，R2.6 pending 直显）。
        setUploadEntry(e.uploadId, { thumbDataUrl: image.dataUrl });
        // 🔴 b64hash 形态与 shell B3 逐字对齐（agentImageParts resolveImageBytes 以
        // `createHash('sha256').update(落盘字节).digest('hex')` 比对）：hash 输入 = 与
        // b64Json 载荷严格同源的字节（compressChatImage 契约），sha256Hex 见该模块头注释。
        // never-throws 兜底（WebCrypto 缺席等环境异常——error 态明示，不悬转圈）。
        let b64hash: string;
        try {
          b64hash = await sha256Hex(image.bytes);
        } catch {
          if (
            isCurrentProjectScope(epoch, projectPath) &&
            e.uploadId in get().attachmentUploadStates
          ) {
            setUploadEntry(e.uploadId, { state: 'error', errorKind: 'decode-failed' });
          }
          continue;
        }
        if (!isCurrentProjectScope(epoch, projectPath)) return;
        if (!(e.uploadId in get().attachmentUploadStates)) continue; // 在途移除守卫
        let saved: Awaited<ReturnType<typeof saveChatImage>>;
        try {
          saved = await saveChatImage(
            projectPath,
            compressed.b64,
            compressed.mimeType,
            imageFileStem(e.label),
          );
        } catch {
          if (
            isCurrentProjectScope(epoch, projectPath) &&
            e.uploadId in get().attachmentUploadStates
          ) {
            setUploadEntry(e.uploadId, { state: 'error' }); // 落盘失败（IPC 拒绝等）——可移除重试
          }
          continue;
        }
        if (!isCurrentProjectScope(epoch, projectPath)) return; // 复查 M3
        if (!(e.uploadId in get().attachmentUploadStates)) continue; // 在途移除守卫
        const attachment: ImageAttachment = {
          type: 'image',
          id: saved.relativePath,
          label: e.label,
          path: saved.relativePath,
          b64hash,
        };
        get().addAttachment(attachment);
        // 条目迁移 ready（键 = 附件 id = 落盘相对路径；thumbDataUrl 随迁移保留——chip 由
        // pendingAttachments 侧渲染时经此查缩略图，发送时随状态机整体清场）。
        set((s) => {
          const next = { ...s.attachmentUploadStates };
          delete next[e.uploadId];
          next[saved.relativePath] = {
            state: 'ready',
            label: e.label,
            variant: 'image',
            thumbDataUrl: image.dataUrl,
          };
          return { attachmentUploadStates: next };
        });
      }
    },

    async attachInboxMaterial(relPath, displayName) {
      const projectPath = get().currentProject?.path;
      if (!projectPath) return;
      const epoch = projectEpoch;
      const uploadId = `upload-${randomUUID()}`;
      set((s) => ({
        attachmentUploadStates: {
          ...s.attachmentUploadStates,
          [uploadId]: { state: 'parsing', label: displayName },
        },
      }));
      await resolveAndAttachInboxFile({
        projectPath,
        epoch,
        uploadId,
        relPath,
        label: displayName,
      });
    },

    removeAttachmentUpload: (uploadId) => {
      deleteUploadEntry(uploadId);
    },

    agentSessions: [],
    // R2 #14：初始非草稿（挂载即空白视图 = 无会话状态，非用户点过「新会话」）。
    draftSession: false,
    // U-501（task 09-25 W3）：历史列表开关态初始（默认关——现行为）。
    sessionListIncludeChildren: false,
    setSessionListIncludeChildren: (includeChildren) => {
      if (get().sessionListIncludeChildren === includeChildren) return;
      set({ sessionListIncludeChildren: includeChildren });
      // 开关翻转即按新 opts 重拉（不同 opts 不复用在途旧结果——in-flight 记录 opts 比对）。
      void get().loadAgentSessions({ includeChildren });
    },

    async truncateAgentMessages(messageId) {
      const state = get();
      if (!state.agentSessionId || state.activeSessionRunning || state.forkingSessionId !== null)
        return { ok: false, reason: 'running' };
      const index = state.agentMessages.findIndex((m) => m.id === messageId);
      if (index === -1) return { ok: false, reason: 'not-found' };
      // UI 侧同款纯对话尾巴闸门（按钮亲和性依据；runtime 是权威二次把关）。
      const tail = state.agentMessages.slice(index);
      const hasToolActivity = tail.some(
        (m) =>
          m.role === 'tool' || (m.toolCalls?.length ?? 0) > 0 || (m.toolResults?.length ?? 0) > 0,
      );
      if (hasToolActivity) return { ok: false, reason: 'tool-activity' };
      const epoch = projectEpoch;
      const projectPath = state.currentProject?.path;
      const targetSessionId = state.agentSessionId;
      const switchToken = sessionSwitchToken;
      const result = await truncateSession(targetSessionId, messageId);
      if (
        result.ok &&
        isCurrentProjectScope(epoch, projectPath) &&
        get().agentSessionId === targetSessionId &&
        sessionSwitchToken === switchToken
      ) {
        const latestMessages = get().agentMessages;
        const latestIndex = latestMessages.findIndex((m) => m.id === messageId);
        // dogfood T1 CR-T1-045：截断成功同步清 agentError——错误条所锚定的 run 尾部刚被
        // 移除，不清则重试钮（重发末条 user）锚点漂移到更早消息，用户答非所问。
        if (latestIndex !== -1)
          set({ agentMessages: latestMessages.slice(0, latestIndex), agentError: null });
      }
      return result;
    },

    async forkAgentMessage(messageId) {
      const state = get();
      const locale = state.resolvedLocale ?? 'zh-CN';
      const showToast = useToastStore.getState().showToast;
      if (state.forkingSessionId !== null) {
        showToast(translate(locale, 'agent.forkBusy'), 'warning');
        return false;
      }
      const message = state.agentMessages.find((entry) => entry.id === messageId);
      const target = message
        ? nativeForkTarget(state, message)
        : { ok: false as const, reason: 'no-anchor' as const };
      if (!target.ok) {
        showToast(
          translate(
            locale,
            target.reason === 'busy' ? 'agent.forkSourceBusy' : 'agent.forkNoAnchor',
          ),
          'warning',
        );
        return false;
      }
      const projectPath = state.currentProject!.path!;
      const epoch = projectEpoch;
      const switchToken = sessionSwitchToken;
      set({ forkingSessionId: target.sessionId });
      try {
        const fork = await forkSessionAtEntry(target.sessionId, target.message);
        if (!sameProjectPath(fork.projectPath, projectPath))
          throw new Error('native-session-fork:result-project-conflict');
        // A completed create belongs in history; user navigation during I/O must not be undone.
        if (!isCurrentProjectScope(epoch, projectPath)) return true;
        void get().loadAgentSessions();
        if (get().agentSessionId !== target.sessionId || sessionSwitchToken !== switchToken)
          return true;
        const selecting = get().switchAgentSession(fork.id);
        const selectionToken = sessionSwitchToken;
        await selecting;
        if (!isCurrentProjectScope(epoch, projectPath) || sessionSwitchToken !== selectionToken)
          return true;
        if (get().agentSessionId !== fork.id) {
          showToast(translate(locale, 'agent.forkOpenFailed'), 'error');
          return false;
        }
        showToast(translate(locale, 'agent.forkCreated'), 'success');
        return true;
      } catch (error) {
        if (isCurrentProjectScope(epoch, projectPath)) {
          const detail = error instanceof Error ? error.message : String(error);
          showToast(translate(locale, 'agent.forkFailed', { detail }), 'error');
        }
        return false;
      } finally {
        if (projectEpoch === epoch && get().forkingSessionId === target.sessionId)
          set({ forkingSessionId: null });
      }
    },

    async loadAgentBgTasks() {
      const projectPath = get().currentProject?.path;
      if (!projectPath) return;
      const epoch = projectEpoch;
      try {
        const { tasks } = await listAgentBgTasks(projectPath);
        if (!isCurrentProjectScope(epoch, projectPath)) return;
        set((s) => {
          const next = { ...s.bgTasksByChildSession };
          for (const t of tasks) {
            next[t.childSessionId] = {
              taskId: t.taskId,
              childSessionId: t.childSessionId,
              parentSessionId: t.parentSessionId,
              role: t.role,
              projectPath: t.projectPath,
              status: t.status,
              notify: t.notify,
              ...(t.promptDigest ? { digest: t.promptDigest } : {}),
              ...(t.error ? { error: t.error } : {}),
              ...(t.resumedBy ? { resumedBy: t.resumedBy } : {}),
              ...(typeof t.autoResumeCount === 'number'
                ? { autoResumeCount: t.autoResumeCount }
                : {}),
              startedAt: t.startedAt,
              updatedAt: t.updatedAt,
            };
          }
          return { bgTasksByChildSession: next };
        });
      } catch {
        /* hydrate 失败静默——bg-update 事件面仍驱动任务条 */
      }
    },

    async loadInterruptedWork() {
      const projectPath = get().currentProject?.path;
      if (!projectPath) {
        set({
          interruptedWorkItems: [],
          interruptedBannerDismissed: false,
          interruptedRecoveryError: null,
        });
        return;
      }
      const epoch = projectEpoch;
      try {
        const { items } = await apiListInterruptedWork({ projectPath });
        if (!isCurrentProjectScope(epoch, projectPath)) return;
        // 仅保留当前项目异常中断（非主动停止）待处理项，严禁跨项目或空路径混入
        const validItems = (items ?? []).filter(
          (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
        );
        const projectKey = normalizeProjectPathForCompare(projectPath);
        set((s) => {
          const nextByProject = { ...s.interruptedBannerDismissedByProject };
          if (validItems.length === 0) {
            delete nextByProject[projectKey];
          }
          return {
            interruptedWorkItems: validItems,
            interruptedBannerDismissedByProject: nextByProject,
            interruptedBannerDismissed: Boolean(nextByProject[projectKey]),
          };
        });
      } catch {
        /* 静默容错 */
      }
    },

    dismissInterruptedBanner() {
      const projectPath = get().currentProject?.path;
      const projectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
      set((s) => ({
        interruptedBannerDismissed: true,
        ...(projectKey
          ? {
              interruptedBannerDismissedByProject: {
                ...s.interruptedBannerDismissedByProject,
                [projectKey]: true,
              },
            }
          : {}),
      }));
    },

    clearAgentError() {
      set((s) => {
        const t = (k: string) => translate(s.resolvedLocale ?? 'zh-CN', k);
        const err = s.agentError ? renderAgentErrorMessage(s.agentError, t) : null;
        const sid = s.agentSessionId;
        const p = s.currentProject?.path;
        const cards = s.runtimeIncidentCards;
        const st = s.agentSessionStatus;
        const next =
          err && Array.isArray(cards)
            ? cards.filter(
                (c) =>
                  (c.sessionId && sid && c.sessionId !== sid) ||
                  (c.projectPath && p && !sameProjectPath(c.projectPath, p)) ||
                  (c.subsystem !== 'dialogue' && c.subsystem !== 'provider') ||
                  !c.summary ||
                  renderAgentErrorMessage(c.summary, t) !== err,
              )
            : cards;
        return {
          agentError: null,
          ...(st === 'interrupted' || st === 'error' ? { agentSessionStatus: 'idle' } : {}),
          ...(Array.isArray(cards) && Array.isArray(next) && next.length !== cards.length
            ? { runtimeIncidentCards: next }
            : {}),
        };
      });
    },

    async recoverInterruptedWork(input) {
      const currentProjectPath = get().currentProject?.path;
      if (!currentProjectPath) return null;
      if (input?.projectPath && !sameProjectPath(input.projectPath, currentProjectPath)) {
        return null;
      }
      const projectPath = currentProjectPath;
      const projectKey = normalizeProjectPathForCompare(projectPath);
      const epoch = projectEpoch;
      const action = input?.action ?? 'resume';
      const allItems = get().interruptedWorkItems;
      const currentProjectItems = allItems.filter(
        (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
      );
      const foreignIds = new Set(
        allItems
          .filter((item) => !item?.projectPath || !sameProjectPath(item.projectPath, projectPath))
          .map((item) => item.id),
      );
      const requestedIds = input?.itemIds;
      const scopedItemIds = requestedIds
        ? requestedIds.filter((id) => !foreignIds.has(id))
        : currentProjectItems.map((item) => item.id);
      if (requestedIds && requestedIds.length > 0 && scopedItemIds.length === 0) {
        return null;
      }
      const isBatch = input?.batch === true || !requestedIds;
      if (!isBatch && scopedItemIds.length > 0) {
        set((s) => ({
          recoveringItemIds: Array.from(new Set([...s.recoveringItemIds, ...scopedItemIds])),
          interruptedRecoveryError: null,
        }));
      } else {
        set({ recoveringInterruptedWork: true, interruptedRecoveryError: null });
      }
      try {
        const res = await apiRecoverInterruptedWork({
          projectPath,
          ...(scopedItemIds.length > 0 || requestedIds ? { itemIds: scopedItemIds } : {}),
          action,
        });
        if (!isCurrentProjectScope(epoch, projectPath)) return res;
        const legacyRecoveredIds = (res as { recoveredIds?: string[] }).recoveredIds ?? [];
        const removedSet = new Set<string>([
          ...(res.resumedIds ?? []),
          ...legacyRecoveredIds,
          ...(res.dismissedIds ?? []),
          ...(action === 'dismiss' ? scopedItemIds : []),
        ]);
        const failedList = res.failed ?? [];
        const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
        const isChainKind = (kind?: string) => kind === 'chapter-chain' || kind === 'chapter_chain';
        const isDiscussionModeRevoked = (err?: string) =>
          Boolean(err && /authority-revoked:discussion-mode/i.test(err));
        const isAuthorityRevoked = (err?: string) =>
          Boolean(
            err &&
              /authority-revoked:|workbench-legacy-resume-execution-authority-required/i.test(err),
          );
        const discussionBlockedChains =
          action === 'resume'
            ? failedList.filter((f) => isChainKind(f.kind) && isDiscussionModeRevoked(f.error))
            : [];
        const nonExecutionBlockedChains =
          action === 'resume'
            ? failedList.filter(
                (f) =>
                  isChainKind(f.kind) &&
                  isAuthorityRevoked(f.error) &&
                  !isDiscussionModeRevoked(f.error),
              )
            : [];
        const authorityBlockedChains = [...discussionBlockedChains, ...nonExecutionBlockedChains];
        const failedNotice =
          discussionBlockedChains.length > 0
            ? translate(locale, 'agent.interruptedBanner.discussionModeHint')
            : nonExecutionBlockedChains.length > 0
              ? translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint')
              : failedList.length > 0
                ? translate(locale, 'agent.interruptedBanner.partialFailed', {
                    count: failedList.length,
                  })
                : null;
        const activeSid = get().agentSessionId;
        const activeTurnRecovered = Boolean(
          activeSid &&
            currentProjectItems.some(
              (item) =>
                removedSet.has(item.id) &&
                (item.kind === 'dialogue-turn' || (item.kind as string) === 'session_turn') &&
                item.sessionId === activeSid,
            ),
        );
        set((s) => {
          const nextItems = s.interruptedWorkItems.filter(
            (item) =>
              !(
                Boolean(item?.projectPath) &&
                sameProjectPath(item.projectPath, projectPath) &&
                removedSet.has(item.id)
              ),
          );
          const hasRemainingForProject = nextItems.some(
            (item) => Boolean(item?.projectPath) && sameProjectPath(item.projectPath, projectPath),
          );
          const nextByProject = { ...s.interruptedBannerDismissedByProject };
          if (!hasRemainingForProject || authorityBlockedChains.length > 0) {
            delete nextByProject[projectKey];
          }
          return {
            interruptedWorkItems: nextItems,
            interruptedBannerDismissedByProject: nextByProject,
            interruptedBannerDismissed:
              authorityBlockedChains.length > 0 ? false : Boolean(nextByProject[projectKey]),
            interruptedRecoveryError: failedNotice,
            ...(activeTurnRecovered && action === 'resume'
              ? { agentError: null, agentSessionStatus: 'running', activeSessionRunning: true }
              : {}),
            ...(activeTurnRecovered && action === 'dismiss'
              ? { agentError: null, agentSessionStatus: 'idle' }
              : {}),
          };
        });
        if (discussionBlockedChains.length > 0) {
          const fallbackCandidate = discussionBlockedChains
            .map((failedEntry) => ({
              failedEntry,
              item: currentProjectItems.find((it) => it.id === failedEntry.id),
            }))
            .find((entry) => Boolean(entry.item?.sessionId));

          let fallbackDispatched = false;
          if (fallbackCandidate?.item?.sessionId) {
            const targetSid = fallbackCandidate.item.sessionId;
            if (get().agentSessionId !== targetSid) {
              await get().switchAgentSession(targetSid);
            }
            if (!isCurrentProjectScope(epoch, projectPath)) return res;
            const latest = get();
            const canFallbackToChat =
              !latest.activeSessionRunning &&
              !latest.sessionSwitching &&
              !latest.agentViewReadonly &&
              latest.agentSessionId === targetSid &&
              sameProjectPath(latest.currentProject?.path, projectPath);
            if (canFallbackToChat) {
              const chainRun = latest.chainRunBySession?.[targetSid];
              const completedStepCount =
                chainRun?.completedNodeCount ?? chainRun?.completedNodes?.length ?? 0;
              const continuePrompt =
                completedStepCount > 0
                  ? translate(locale, 'agent.chainCard.continueFromStep', {
                      step: completedStepCount + 1,
                    })
                  : translate(locale, 'agent.chainCard.continueChapter');
              fallbackDispatched = await get().sendAgentMessage(continuePrompt);
              if (fallbackDispatched && isCurrentProjectScope(epoch, projectPath)) {
                const remainingOtherFailed = failedList.length - 1;
                set((s) => ({
                  interruptedWorkItems: s.interruptedWorkItems.filter(
                    (it) =>
                      !(
                        Boolean(it?.projectPath) &&
                        sameProjectPath(it.projectPath, projectPath) &&
                        it.id === fallbackCandidate.item!.id
                      ),
                  ),
                  interruptedRecoveryError:
                    nonExecutionBlockedChains.length > 0
                      ? translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint')
                      : remainingOtherFailed > 0
                        ? translate(locale, 'agent.interruptedBanner.partialFailed', {
                            count: remainingOtherFailed,
                          })
                        : null,
                }));
              }
            }
          }
          if (!fallbackDispatched && isCurrentProjectScope(epoch, projectPath)) {
            const hint = translate(locale, 'agent.interruptedBanner.discussionModeHint');
            set((s) => {
              const nextByProject = { ...s.interruptedBannerDismissedByProject };
              delete nextByProject[projectKey];
              return {
                interruptedBannerDismissedByProject: nextByProject,
                interruptedBannerDismissed: false,
                interruptedRecoveryError: hint,
              };
            });
            useToastStore.getState().showToast(hint, 'warning', 6000);
          }
        } else if (
          nonExecutionBlockedChains.length > 0 &&
          isCurrentProjectScope(epoch, projectPath)
        ) {
          const hint = translate(locale, 'agent.interruptedBanner.executionAuthorityRequiredHint');
          set((s) => {
            const nextByProject = { ...s.interruptedBannerDismissedByProject };
            delete nextByProject[projectKey];
            return {
              interruptedBannerDismissedByProject: nextByProject,
              interruptedBannerDismissed: false,
              interruptedRecoveryError: hint,
            };
          });
          useToastStore.getState().showToast(hint, 'warning', 6000);
        }
        if (action === 'resume') {
          void get().loadAgentBgTasks();
        }
        return res;
      } catch (err) {
        if (isCurrentProjectScope(epoch, projectPath)) {
          const msg = err instanceof Error ? err.message : String(err);
          set({ interruptedRecoveryError: msg });
        }
        return null;
      } finally {
        if (isCurrentProjectScope(epoch, projectPath)) {
          if (!isBatch && scopedItemIds.length > 0) {
            const idSet = new Set(scopedItemIds);
            set((s) => ({
              recoveringItemIds: s.recoveringItemIds.filter((id) => !idSet.has(id)),
            }));
          } else {
            set({ recoveringInterruptedWork: false });
          }
        }
      }
    },

    async resumeAgentTurn(input) {
      const state = get();
      const projectPath = state.currentProject?.path;
      const sessionId = state.agentSessionId;
      if (
        !projectPath ||
        !sessionId ||
        state.activeSessionRunning ||
        state.sessionSwitching ||
        state.agentViewReadonly
      ) {
        return false;
      }
      const targetMsg = input.targetUserMessageId
        ? (state.agentMessages.find(
            (m) => m.id === input.targetUserMessageId && isAuthorUserMessage(m),
          ) ?? lastRetryableUserMessage(state.agentMessages))
        : lastRetryableUserMessage(state.agentMessages);
      if (targetMsg) {
        return get().sendAgentMessage(
          targetMsg.content,
          { projectPath, sessionId, messageId: targetMsg.id },
          {
            resumeTurn: {
              mode: input.mode,
              targetUserMessageId: input.targetUserMessageId ?? targetMsg.id,
            },
          },
        );
      }
      if (input.mode === 'continue') {
        return get().sendAgentMessage('', undefined, {
          resumeTurn: {
            mode: 'continue',
            ...(input.targetUserMessageId
              ? { targetUserMessageId: input.targetUserMessageId }
              : {}),
          },
        });
      }
      return false;
    },

    async resumeAgentBgTask(input) {
      const { taskId, additionalPrompt, initiatedBy = 'author' } = input;
      if (!taskId) return null;
      const projectPath = get().currentProject?.path;
      const epoch = projectEpoch;
      set((s) => ({
        resumingBgTaskIds: s.resumingBgTaskIds.includes(taskId)
          ? s.resumingBgTaskIds
          : [...s.resumingBgTaskIds, taskId],
      }));
      try {
        const res = await apiResumeAgentBgTask({
          taskId,
          ...(additionalPrompt ? { additionalPrompt } : {}),
          initiatedBy,
        });
        if (!isCurrentProjectScope(epoch, projectPath)) return res;
        if (res.ok) {
          const t = res.task;
          set((s) => {
            const prev = s.bgTasksByChildSession[t.childSessionId];
            const now = Date.now();
            const nextEntry: AgentBgTaskView = {
              taskId: t.taskId,
              childSessionId: t.childSessionId,
              parentSessionId: t.parentSessionId ?? prev?.parentSessionId ?? null,
              role: t.role,
              ...(t.projectPath
                ? { projectPath: t.projectPath }
                : prev?.projectPath
                  ? { projectPath: prev.projectPath }
                  : {}),
              status: t.status,
              notify: prev?.notify ?? 'toast',
              ...(t.promptDigest
                ? { digest: t.promptDigest }
                : prev?.digest
                  ? { digest: prev.digest }
                  : {}),
              resumedBy: t.resumedBy ?? initiatedBy,
              ...(typeof t.autoResumeCount === 'number'
                ? { autoResumeCount: t.autoResumeCount }
                : {}),
              startedAt: t.startedAt ?? prev?.startedAt ?? now,
              updatedAt: t.updatedAt ?? now,
            };
            const nextBg: Record<string, AgentBgTaskView> = {
              ...s.bgTasksByChildSession,
              [t.childSessionId]: nextEntry,
            };
            const nextInterrupted = s.interruptedWorkItems.filter((item) => {
              const ext = item as { taskId?: string; childSessionId?: string };
              return (
                ext.taskId !== taskId &&
                ext.childSessionId !== t.childSessionId &&
                item.sessionId !== t.childSessionId &&
                item.id !== `bg-task:${taskId}` &&
                item.id !== `bg_task:${taskId}` &&
                item.id !== `bg:${taskId}` &&
                item.id !== taskId
              );
            });
            return {
              bgTasksByChildSession: nextBg,
              interruptedWorkItems: nextInterrupted,
            };
          });
        } else {
          const locale =
            (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
          useToastStore
            .getState()
            .showToast(
              res.error || translate(locale, 'agent.bgTaskFailedToast', { role: taskId }),
              'error',
              5000,
            );
        }
        return res;
      } catch (err) {
        const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
        const detail = err instanceof Error ? err.message : String(err);
        useToastStore
          .getState()
          .showToast(
            detail || translate(locale, 'agent.bgTaskFailedToast', { role: taskId }),
            'error',
            5000,
          );
        return null;
      } finally {
        set((s) => ({
          resumingBgTaskIds: s.resumingBgTaskIds.filter((id) => id !== taskId),
        }));
      }
    },

    async sendAgentMessage(content, retrySource, childRound) {
      const state = get();
      if (state.forkingSessionId !== null) {
        useToastStore
          .getState()
          .showToast(translate(state.resolvedLocale ?? 'zh-CN', 'agent.forkBusy'), 'warning');
        return false;
      }
      const projectPath = state.currentProject?.path;
      if (
        !projectPath ||
        state.activeSessionRunning ||
        (state.agentSessionId !== null && convergingAbortSendSessions.has(state.agentSessionId))
      )
        return false;
      const isResumeTurn = Boolean(childRound?.resumeTurn);
      const hasChildRound = Boolean(
        childRound?.childRoundTarget !== undefined || childRound?.childRoundActionId !== undefined,
      );
      if (hasChildRound && childRound) {
        const target = workbenchChildRoundTargetSchema.safeParse(childRound.childRoundTarget);
        if (
          retrySource ||
          !target.success ||
          target.data.projectPath !== projectPath ||
          target.data.leaderSessionId !== state.agentSessionId ||
          !childRound.childRoundActionId ||
          childRound.childRoundActionId.length > 256 ||
          state.sessionSwitching
        )
          return false;
      }
      const retryMessage = retrySource ? lastRetryableUserMessage(state.agentMessages) : null;
      const ownChainStatus = state.agentSessionId
        ? state.chainRunBySession?.[state.agentSessionId]?.status
        : undefined;
      const anchorKey = normalizeProjectPathForCompare(projectPath);
      const anchorChainSid = !state.agentChainFallbackHidden
        ? state.chainRunAnchorByProject?.[anchorKey]
        : undefined;
      const anchorChainStatus = anchorChainSid
        ? state.chainRunBySession?.[anchorChainSid]?.status
        : undefined;
      const isRetryableChainStatus = (s: string | undefined) =>
        s === 'error' || s === 'aborted' || s === 'interrupted';
      const hasRetryableChain =
        isRetryableChainStatus(ownChainStatus) || isRetryableChainStatus(anchorChainStatus);
      const canRetryOrResume = Boolean(
        state.agentError ||
          state.agentSessionStatus === 'interrupted' ||
          hasRetryableChain ||
          isResumeTurn,
      );
      if (
        retrySource &&
        (!sameProjectPath(projectPath, retrySource.projectPath) ||
          state.agentSessionId !== retrySource.sessionId ||
          state.sessionSwitching ||
          !canRetryOrResume ||
          !retryMessage ||
          retryMessage.id !== retrySource.messageId ||
          retryMessage.content !== content)
      )
        return false;
      if (state.agentViewReadonly || !checkLocalOnlyStoreSend(state)) return false;
      const existingSid = state.agentSessionId;
      const pendingQuestionsBySession = (
        state as unknown as {
          pendingQuestionsBySession?: Record<
            string,
            ReadonlyArray<PendingQuestionLike> | undefined
          >;
        }
      ).pendingQuestionsBySession;
      const busyRun = Object.values(state.agentRunStates).find(
        (r) =>
          r.phase === 'running' &&
          r.sessionRole !== 'child' &&
          (r.projectPath === undefined || sameProjectPath(r.projectPath, projectPath)) &&
          r.sessionId !== existingSid &&
          !hasOnlyRecoveredPendingQuestions(pendingQuestionsBySession?.[r.sessionId]),
      );
      if (busyRun) {
        notifyProjectRunBusy(busyRun.sessionId, projectPath);
        return false;
      }
      const epoch = projectEpoch;
      const isCurrentScope = () => isCurrentProjectScope(epoch, projectPath);
      autoResumeToken += 1;
      const sendIntentToken = autoResumeToken;
      invalidateLocalDraftIntent();
      const pendingAbort = existingSid ? abortingSessionPromises.get(existingSid) : undefined;
      if (existingSid && pendingAbort) {
        const preGen = bumpSessionRunGeneration(existingSid);
        convergingAbortSendSessions.add(existingSid);
        let convergeTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            pendingAbort,
            new Promise<void>((resolve) => {
              convergeTimer = setTimeout(resolve, ABORT_CONVERGE_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (convergeTimer !== undefined) clearTimeout(convergeTimer);
          convergingAbortSendSessions.delete(existingSid);
        }
        if (
          !isCurrentScope() ||
          autoResumeToken !== sendIntentToken ||
          sessionRunGeneration.get(existingSid) !== preGen ||
          get().agentSessionId !== existingSid ||
          get().activeSessionRunning ||
          get().sessionSwitching ||
          get().agentViewReadonly
        )
          return false;
      }
      const sendState = get();
      set((s) => ({
        activeSessionRunning: true,
        agentError: null,
        agentSessionStatus: 'running',
        sessionSwitching: false,
        interruptedWorkItems: s.agentSessionId
          ? s.interruptedWorkItems.filter(
              (item) =>
                !(
                  (item.kind === 'dialogue-turn' || (item.kind as string) === 'session_turn') &&
                  item.sessionId === s.agentSessionId
                ),
            )
          : s.interruptedWorkItems,
      }));
      // Clear per-run notices, model selection, context bar, and prior outcome for this session.
      const resetSid = get().agentSessionId;
      if (resetSid !== null) {
        set((s) => omitPerRunSessionMaps(s, resetSid) ?? {});
      }

      // Structured references passed via IPC; runtime renders them into the prompt.
      const attachments: Attachment[] = retrySource
        ? (retryMessage?.references ?? []).map((reference) => {
            if (reference.type !== 'image') return reference;
            // Reuse the exact persisted pointer/hash. Preview bytes never enter IPC.
            return {
              type: reference.type,
              id: reference.id,
              label: reference.label,
              path: reference.path,
              b64hash: reference.b64hash,
            };
          })
        : hasChildRound || isResumeTurn
          ? []
          : sendState.pendingAttachments;

      const messageContent = content;

      const preSendDraftKey = makeSessionInputDraftKey(projectPath, sendState.agentSessionId);
      let sessionId = sendState.agentSessionId;
      try {
        if (!sessionId) {
          const trackScope = resolveSessionTrackForState(state.agentSessionTrackScope);
          const session = await createAgentSession(
            projectPath,
            state.agentMode,
            state.agentBehaviorMode,
            state.agentParticipationGear,
            state.agentCreationMode,
            {
              trackScope,
              ...(state.agentSessionBoundChapterId
                ? { boundChapterId: state.agentSessionBoundChapterId }
                : {}),
            },
          );
          if (!isCurrentScope()) return false;
          sessionId = session.id;
          confirmedMode = state.agentMode;
          confirmedModeSessionId = sessionId;
          confirmedBehavior = state.agentBehaviorMode;
          confirmedBehaviorSessionId = sessionId;
          confirmedCreation = state.agentCreationMode;
          confirmedCreationSessionId = sessionId;
          confirmedGear = state.agentParticipationGear;
          confirmedGearCategories = state.agentBalancedAskCategories;
          confirmedGearTrust = state.agentTrustAdjudication;
          confirmedGearSessionId = sessionId;
          const createdDraftKey = makeSessionInputDraftKey(projectPath, sessionId);
          set((s) => ({
            agentSessionId: sessionId,
            agentSessionTrackScope: session.trackScope ?? trackScope,
            draftSession: false,
            activeDraftSlotKey: createdDraftKey,
            ...(retrySource || hasChildRound || isResumeTurn
              ? {}
              : {
                  inputDraftsBySessionKey: omitSessionInputDraft(
                    s.inputDraftsBySessionKey,
                    preSendDraftKey,
                  ),
                }),
          }));
          void get().loadAgentSessions();
          const gearSyncOptions = gearOptionsIfChanged(
            state.agentBalancedAskCategories,
            state.agentTrustAdjudication,
          );
          if (gearSyncOptions) {
            const sid0 = sessionId as string;
            void setAgentSessionParticipationGear(
              sid0,
              projectPath,
              state.agentParticipationGear,
              gearSyncOptions,
            )
              .then(({ ok }: { ok: boolean }) => {
                if (!ok) {
                  pendingGearOptionsRetry = {
                    sessionId: sid0,
                    gear: state.agentParticipationGear,
                    categories: state.agentBalancedAskCategories,
                    trust: state.agentTrustAdjudication,
                  };
                } else {
                  gearOptionsExplicitSync = true;
                }
              })
              .catch(() => {
                pendingGearOptionsRetry = {
                  sessionId: sid0,
                  gear: state.agentParticipationGear,
                  categories: state.agentBalancedAskCategories,
                  trust: state.agentTrustAdjudication,
                };
              });
          }
        }
      } catch (err) {
        if (!isCurrentScope()) return false;
        const message = err instanceof Error ? err.message : String(err);
        set({
          agentError: `agent.sessionCreateFailed: ${message}`,
          activeSessionRunning: false,
          agentSessionStatus: 'error',
        });
        return false;
      }

      // Carry ready thumbnail dataUrl on optimistic UI references only (IPC keeps pointers).
      const references = retrySource
        ? retryMessage?.references
        : attachments.length > 0
          ? attachments.map((a) => {
              if (a.type !== 'image') return a;
              const thumb = state.attachmentUploadStates[a.id]?.thumbDataUrl;
              return thumb ? { ...a, dataUrl: thumb } : a;
            })
          : undefined;

      const userMsg: AgentMessage = {
        id: randomUUID(),
        role: 'user',
        content,
        references,
        createdAt: Date.now(),
      };
      const postSendDraftKey = makeSessionInputDraftKey(projectPath, sessionId);
      set((s) => {
        const clearsComposer = !(retrySource || hasChildRound || isResumeTurn);
        let nextDrafts = s.inputDraftsBySessionKey;
        if (clearsComposer) {
          nextDrafts = omitSessionInputDraft(
            omitSessionInputDraft(nextDrafts, preSendDraftKey),
            postSendDraftKey,
          );
        }
        const nextUnread = omitUnreadReply(s.unreadReplyBySession, sessionId);
        return {
          agentMessages:
            retrySource || isResumeTurn ? s.agentMessages : [...s.agentMessages, userMsg],
          agentError: null,
          ...(nextUnread !== s.unreadReplyBySession ? { unreadReplyBySession: nextUnread } : {}),
          // Retry and side-panel continuation own their input independently of
          // the unsent main composer draft and its upload state.
          ...(clearsComposer
            ? {
                pendingAttachments: [],
                attachmentUploadStates: {},
                inputDraftsBySessionKey: nextDrafts,
                activeDraftSlotKey: postSendDraftKey,
              }
            : {}),
        };
      });

      const sid = sessionId;
      const mode = sendState.agentMode;

      // Register run ownership and start the full-lifecycle run-phase watchdog.
      rememberSessionProject(sid, projectPath);
      rememberSessionMode(sid, mode);
      const myGen = bumpSessionRunGeneration(sid);
      get().setAgentRunState(sid, { phase: 'running', projectPath });
      beginSessionRunPhase(sid, { reset: true });

      const hasStreamOptions = Boolean(hasChildRound || isResumeTurn);
      const promise = hasStreamOptions
        ? streamAgentMessage(sid, messageContent, attachments, childRound)
        : streamAgentMessage(sid, messageContent, attachments);
      void promise
        .then((result) => {
          const recallRejection = workbenchRecallSendRejectionSchema.safeParse(result);
          if (
            recallRejection.success &&
            sameProjectPath(recallRejection.data.projectPath, projectPath) &&
            attachments.some(
              (attachment) => attachment.type === 'selection' && attachment.recallEvidence,
            )
          ) {
            if (
              sessionRunGeneration.get(sid) === myGen &&
              get().agentRunStates[sid]?.phase === 'running'
            ) {
              get().setAgentRunState(sid, { phase: 'idle', activity: undefined });
              endSessionRunPhase(sid);
            }
            if (
              !isCurrentScope() ||
              get().agentSessionId !== sid ||
              autoResumeToken !== sendIntentToken ||
              get().sessionSwitching
            )
              return;
            const uncommitted = get().agentMessages.some(
              (message) =>
                message.id === userMsg.id &&
                message.role === 'user' &&
                !message.nativeEntryId &&
                message.content === userMsg.content,
            );
            if (!uncommitted) {
              set({
                activeSessionRunning: false,
                agentError: translate(
                  get().resolvedLocale ?? 'zh-CN',
                  'workbench.recall.sendUnknown',
                ),
              });
              return;
            }
            set((current) => {
              const restoredAttachments = [
                ...current.pendingAttachments,
                ...attachments.filter(
                  (attachment) =>
                    !current.pendingAttachments.some(
                      (newer) => newer.id === attachment.id && newer.type === attachment.type,
                    ),
                ),
              ];
              return {
                activeSessionRunning: false,
                agentError: translate(
                  current.resolvedLocale ?? 'zh-CN',
                  'workbench.recall.sendRejected',
                ),
                agentMessages: current.agentMessages.filter(
                  (message) =>
                    !(
                      message.id === userMsg.id &&
                      message.role === 'user' &&
                      !message.nativeEntryId &&
                      message.content === userMsg.content
                    ),
                ),
                pendingAttachments: restoredAttachments,
                attachmentUploadStates: {
                  ...state.attachmentUploadStates,
                  ...current.attachmentUploadStates,
                },
                inputDraftsBySessionKey: syncSessionDraftAttachments(
                  current.inputDraftsBySessionKey,
                  projectPath,
                  sid,
                  restoredAttachments,
                ),
              };
            });
            const recovery = get() as unknown as {
              presetDraft?: (text: string) => void;
              draftPreset?: string | null;
            };
            recovery.presetDraft?.(
              recovery.draftPreset ? `${recovery.draftPreset}\n${content}` : content,
            );
            return;
          }
          if (result && result.status === 'rejected') {
            const rollbackRejectedSend = (keepSessionRunning: boolean) => {
              if (get().agentSessionId !== sid) return;
              set((current) => {
                const restoredAttachments = [
                  ...current.pendingAttachments,
                  ...attachments.filter(
                    (attachment) =>
                      !current.pendingAttachments.some(
                        (newer) => newer.id === attachment.id && newer.type === attachment.type,
                      ),
                  ),
                ];
                return {
                  activeSessionRunning: keepSessionRunning ? current.activeSessionRunning : false,
                  ...(retrySource || isResumeTurn
                    ? {}
                    : {
                        agentMessages: current.agentMessages.filter(
                          (message) =>
                            !(
                              message.id === userMsg.id &&
                              message.role === 'user' &&
                              !message.nativeEntryId &&
                              message.content === userMsg.content
                            ),
                        ),
                      }),
                  ...(retrySource || hasChildRound || isResumeTurn
                    ? {}
                    : {
                        pendingAttachments: restoredAttachments,
                        attachmentUploadStates: {
                          ...state.attachmentUploadStates,
                          ...current.attachmentUploadStates,
                        },
                        inputDraftsBySessionKey: syncSessionDraftAttachments(
                          current.inputDraftsBySessionKey,
                          projectPath,
                          sid,
                          restoredAttachments,
                        ),
                      }),
                };
              });
              if (!retrySource && !hasChildRound && !isResumeTurn && !get().sessionSwitching) {
                const recovery = get() as unknown as {
                  presetDraft?: (text: string) => void;
                  draftPreset?: string | null;
                };
                recovery.presetDraft?.(
                  recovery.draftPreset ? `${recovery.draftPreset}\n${content}` : content,
                );
              }
            };
            if (result.code === 'session_run_active') {
              get().setAgentRunState(sid, { phase: 'running' });
              if (!isCurrentScope()) return;
              rollbackRejectedSend(false);
              const locale =
                (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
              useToastStore
                .getState()
                .showToast(translate(locale, 'agent.sessionRunBusy'), 'warning', 5000);
              return;
            }
            if (
              sessionRunGeneration.get(sid) === myGen &&
              get().agentRunStates[sid]?.phase === 'running'
            ) {
              get().setAgentRunState(sid, { phase: 'idle', activity: undefined });
              endSessionRunPhase(sid);
            }
            if (!isCurrentScope()) return;
            rollbackRejectedSend(false);
            notifyProjectRunBusy(result.heldBySessionId, result.projectPath);
            return;
          }
          const settleInvoke = (isErr: boolean, errMsg?: string) => {
            if (sessionRunGeneration.get(sid) !== myGen) return;
            endSessionRunPhase(sid);
            if (get().agentRunStates[sid]?.phase === 'running' || isErr)
              get().setAgentRunState(sid, { phase: isErr ? 'error' : 'idle', activity: undefined });
            purgeSessionStreams({ getState: get, setState: set }, sid);
            set((s) => {
              const nextRetry = omitSessionRetryKey(s.modelRetryBySession, sid);
              const clearTool = s.toolPhase?.sid === sid ? { toolPhase: undefined } : {};
              const viewPatch =
                isCurrentScope() && s.agentSessionId === sid
                  ? {
                      activeSessionRunning: false,
                      ...(isErr
                        ? {
                            agentSessionStatus: 'error',
                            agentError: s.agentError ?? errMsg ?? 'error',
                          }
                        : {}),
                    }
                  : {};
              return {
                ...(nextRetry ? { modelRetryBySession: nextRetry } : {}),
                ...clearTool,
                ...viewPatch,
              };
            });
          };
          settleInvoke(
            result?.status === 'error',
            result?.status === 'error' ? result.message || undefined : undefined,
          );
        })
        .catch((err: unknown) => {
          if (sessionRunGeneration.get(sid) !== myGen) return;
          endSessionRunPhase(sid);
          const message = err instanceof Error ? err.message : String(err);
          get().setAgentRunState(sid, { phase: 'error', activity: undefined });
          purgeSessionStreams({ getState: get, setState: set }, sid);
          set((s) => {
            const nextRetry = omitSessionRetryKey(s.modelRetryBySession, sid);
            const clearTool = s.toolPhase?.sid === sid ? { toolPhase: undefined } : {};
            const viewPatch =
              isCurrentScope() && s.agentSessionId === sid
                ? { activeSessionRunning: false, agentError: message, agentSessionStatus: 'error' }
                : {};
            return {
              ...(nextRetry ? { modelRetryBySession: nextRetry } : {}),
              ...clearTool,
              ...viewPatch,
            };
          });
        });
      return true;
    },

    cancelAgent() {
      const sid = get().agentSessionId;
      if (!sid) return;
      const projectPath = get().currentProject?.path;
      const epoch = projectEpoch;
      const cancelIntentToken = autoResumeToken;
      const settleMsg = (m: AgentMessage) =>
        m.streaming || m.streamingToolName || m.stalled
          ? { ...m, streaming: false, streamingToolName: undefined, stalled: false }
          : m;
      bumpSessionRunGeneration(sid);
      endSessionRunPhase(sid);
      get().setAgentRunState(sid, { phase: 'idle', activity: undefined });
      set((s) => {
        const nextRetry = omitSessionRetryKey(s.modelRetryBySession, sid);
        return {
          abortingSessionIds: { ...s.abortingSessionIds, [sid]: true },
          runOutcomeBySession: { ...s.runOutcomeBySession, [sid]: 'aborted' },
          agentSessionStatus: 'aborted',
          activeSessionRunning: false,
          agentMessages: s.agentMessages.map(settleMsg),
          ...(nextRetry ? { modelRetryBySession: nextRetry } : {}),
        };
      });
      get().clearSessionPending(sid);
      const abortPromise = (async () => {
        try {
          await window.closureDesktop?.agent?.abortAgentRun?.(sid);
        } catch {
          /* ignore */
        }
      })();
      abortingSessionPromises.set(sid, abortPromise);
      void (async () => {
        try {
          await abortPromise;
        } finally {
          if (abortingSessionPromises.get(sid) === abortPromise) {
            abortingSessionPromises.delete(sid);
            set((s) => {
              if (!s.abortingSessionIds[sid]) return s;
              const { [sid]: _done, ...rest } = s.abortingSessionIds;
              return { abortingSessionIds: rest };
            });
          }
        }
        if (!isCurrentProjectScope(epoch, projectPath) || autoResumeToken !== cancelIntentToken)
          return;
        if (get().agentSessionId !== sid || get().activeSessionRunning) return;
        const session = await fetchAgentSession(sid, projectPath).catch(() => null);
        if (
          !session ||
          !isCurrentProjectScope(epoch, projectPath) ||
          autoResumeToken !== cancelIntentToken
        )
          return;
        const current = get();
        if (current.agentSessionId !== sid || current.activeSessionRunning) return;
        const alreadyAborted =
          current.agentSessionStatus === 'aborted' ||
          current.runOutcomeBySession[sid] === 'aborted';
        set({
          agentSessionStatus:
            session.status && !(alreadyAborted && session.status === 'running')
              ? session.status
              : 'aborted',
          agentMessages: session.messages.map((m) => ({
            ...settleMsg(m),
            settledHistory: true as const,
          })),
        });
      })();
    },

    workbenchDraftSessionPending: false,
    workbenchDraftSessionError: false,
    workbenchDraftCreateRequest: null,
    ensureWorkbenchDraftSession() {
      const state = get();
      const projectPath = state.currentProject?.path;
      if (
        !projectPath ||
        state.agentSessionId ||
        state.sessionSwitching ||
        state.activeSessionRunning
      )
        return Promise.resolve();
      if (localDraftFlight?.token === autoResumeToken && localDraftFlight.epoch === projectEpoch)
        return localDraftFlight.promise;
      const epoch = projectEpoch;
      const token = ++autoResumeToken;
      // A failed local bootstrap may reuse its genuine idle business session on retry.
      const draftTrackScope = resolveSessionTrackForState(state.agentSessionTrackScope);
      const preferences = JSON.stringify([
        state.agentMode,
        state.agentBehaviorMode,
        state.agentParticipationGear,
        state.agentCreationMode,
        state.agentBalancedAskCategories,
        state.agentTrustAdjudication,
        draftTrackScope,
        state.agentSessionBoundChapterId,
      ]);
      const candidate =
        localDraftCandidate?.preferences === preferences &&
        localDraftCandidate?.epoch === epoch &&
        localDraftCandidate.token === token - 1
          ? localDraftCandidate
          : null;
      const current = () =>
        epoch === projectEpoch &&
        token === autoResumeToken &&
        sameProjectPath(get().currentProject?.path, projectPath) &&
        get().agentSessionId === null &&
        !get().sessionSwitching;
      set({
        workbenchDraftSessionPending: true,
        workbenchDraftSessionError: false,
        workbenchDraftCreateRequest: null,
      });
      const promise = (async () => {
        try {
          const opts = state.agentSessionBoundChapterId
            ? { trackScope: draftTrackScope, boundChapterId: state.agentSessionBoundChapterId }
            : { trackScope: draftTrackScope };
          const sessionId =
            candidate?.sessionId ??
            (
              await createAgentSession(
                projectPath,
                state.agentMode,
                state.agentBehaviorMode,
                state.agentParticipationGear,
                state.agentCreationMode,
                opts,
              )
            ).id;
          if (!current()) return;
          localDraftCandidate = { epoch, token, sessionId, preferences };
          const options = gearOptionsIfChanged(
            state.agentBalancedAskCategories,
            state.agentTrustAdjudication,
          );
          if (options) {
            const result = await setAgentSessionParticipationGear(
              sessionId,
              projectPath,
              state.agentParticipationGear,
              options,
            );
            if (!current()) return;
            if (!result.ok) throw new Error('local session preferences unconfirmed');
          }
          await ensureWorkbenchLocalSession({ projectPath, sessionId });
          if (!current()) return;
          const latest = get();
          if (
            latest.agentMode !== state.agentMode ||
            latest.agentBehaviorMode !== state.agentBehaviorMode ||
            latest.agentCreationMode !== state.agentCreationMode ||
            latest.agentParticipationGear !== state.agentParticipationGear ||
            latest.agentTrustAdjudication !== state.agentTrustAdjudication ||
            JSON.stringify(latest.agentBalancedAskCategories) !==
              JSON.stringify(state.agentBalancedAskCategories)
          ) {
            localDraftCandidate = null;
            throw new Error('local session preferences changed');
          }
          confirmedMode = state.agentMode;
          confirmedModeSessionId = sessionId;
          confirmedBehavior = state.agentBehaviorMode;
          confirmedBehaviorSessionId = sessionId;
          confirmedCreation = state.agentCreationMode;
          confirmedCreationSessionId = sessionId;
          confirmedGear = state.agentParticipationGear;
          confirmedGearCategories = state.agentBalancedAskCategories;
          confirmedGearTrust = state.agentTrustAdjudication;
          confirmedGearSessionId = sessionId;
          gearOptionsExplicitSync = Boolean(options);
          pendingGearOptionsRetry = null;
          rememberSessionProject(sessionId, projectPath);
          rememberSessionMode(sessionId, state.agentMode);
          localDraftCandidate = null;
          set((s) => ({
            agentSessionId: sessionId,
            draftSession: false,
            workbenchDraftSessionPending: false,
            workbenchDraftCreateRequest: { sessionId, requestId: ++localDraftRequestId },
            ...migrateLocalDraftSlotToSession(s, projectPath, sessionId),
          }));
          void get().loadAgentSessions();
        } catch {
          if (current())
            set({ workbenchDraftSessionPending: false, workbenchDraftSessionError: true });
        } finally {
          if (localDraftFlight?.token === token) localDraftFlight = null;
        }
      })();
      localDraftFlight = { token, epoch, promise };
      return promise;
    },

    async newAgentSession(opts) {
      const nextMode: AgentMode = isSandboxShowcaseProject(get().currentProject)
        ? get().agentMode
        : 'execution';
      const nextTrackScope = resolveSessionTrackForState(opts?.trackScope);
      const nextBoundChapterId = opts?.boundChapterId?.trim() || null;
      confirmedMode = nextMode;
      confirmedModeSessionId = null;
      confirmedBehavior = get().agentBehaviorMode;
      confirmedBehaviorSessionId = null;
      confirmedCreation = get().agentCreationMode;
      confirmedCreationSessionId = null;
      confirmedGear = get().agentParticipationGear;
      confirmedGearCategories = get().agentBalancedAskCategories;
      confirmedGearTrust = get().agentTrustAdjudication;
      confirmedGearSessionId = null;
      gearOptionsExplicitSync = false;
      pendingGearOptionsRetry = null;
      autoResumeToken += 1;
      invalidateLocalDraftIntent();
      const projectPath = get().currentProject?.path;
      const nextDraftKey = makeSessionInputDraftKey(projectPath, null);
      set((s) => {
        const slot = transitionSessionDraftSlot({
          drafts: s.inputDraftsBySessionKey,
          prevKey: makeSessionInputDraftKey(projectPath, s.agentSessionId),
          nextKey: nextDraftKey,
          prevAttachments: s.pendingAttachments,
          nextSessionId: null,
          clearOnSameKey: true,
        });
        return {
          agentSessionId: null,
          agentSessionTrackScope: nextTrackScope,
          agentSessionBoundChapterId: nextBoundChapterId,
          agentMode: nextMode,
          agentChainFallbackHidden: true,
          agentMessages: [],
          activeSessionRunning: false,
          agentError: null,
          agentSessionStatus: null,
          pendingAttachments: slot.pendingAttachments,
          attachmentUploadStates: {},
          inputDraftsBySessionKey: slot.inputDraftsBySessionKey,
          activeDraftSlotKey: nextDraftKey,
          sessionSwitching: false,
          agentViewReadonly: false,
          agentViewSessionRole: null,
          agentParentSessionId: null,
          runtimeIncidentCards: [],
          draftSession: true,
        };
      });
    },

    resetAgentForProjectSwitch() {
      projectEpoch += 1;
      invalidateLocalDraftIntent();
      sessionListToken += 1;
      sessionSwitchToken += 1;
      modeSwitchToken += 1;
      behaviorSwitchToken += 1;
      creationSwitchToken += 1;
      gearSwitchToken += 1;
      confirmedMode = get().agentMode;
      confirmedModeSessionId = null;
      confirmedBehavior = get().agentBehaviorMode;
      confirmedBehaviorSessionId = null;
      confirmedCreation = get().agentCreationMode;
      confirmedCreationSessionId = null;
      confirmedGear = get().agentParticipationGear;
      confirmedGearCategories = get().agentBalancedAskCategories;
      confirmedGearTrust = get().agentTrustAdjudication;
      confirmedGearSessionId = null;
      gearOptionsExplicitSync = false;
      pendingGearOptionsRetry = null;
      const nextProjectPath = get().currentProject?.path;
      const nextProjectKey = nextProjectPath ? normalizeProjectPathForCompare(nextProjectPath) : '';
      const sameProjectReset = Boolean(nextProjectKey && nextProjectKey === lastResetProjectKey);
      lastResetProjectKey = nextProjectKey;
      clearBackgroundToastThrottle();
      clearAllSessionRunPhases();
      abortingSessionPromises.clear();
      convergingAbortSendSessions.clear();
      set((s) => {
        const nextDrafts = !nextProjectPath
          ? {}
          : sameProjectReset
            ? omitSessionInputDraftsForProject(s.inputDraftsBySessionKey, nextProjectPath)
            : pruneSessionInputDrafts(s.inputDraftsBySessionKey);
        const nextSlotKey = makeSessionInputDraftKey(nextProjectPath, null);
        return {
          agentSessionId: null,
          agentSessionTrackScope: resolveSessionTrackForState(undefined),
          agentSessionBoundChapterId: null,
          agentChainFallbackHidden: false,
          agentMessages: [],
          activeSessionRunning: false,
          sessionSwitching: false,
          forkingSessionId: null,
          compactingSessionIds: {},
          abortingSessionIds: {},
          agentError: null,
          agentSessionStatus: null,
          interruptedWorkItems: [],
          interruptedBannerDismissed: nextProjectKey
            ? Boolean(s.interruptedBannerDismissedByProject?.[nextProjectKey])
            : false,
          recoveringInterruptedWork: false,
          recoveringItemIds: [],
          resumingBgTaskIds: [],
          interruptedRecoveryError: null,
          pendingAttachments: nextProjectPath
            ? [...(nextDrafts[nextSlotKey]?.attachments ?? [])]
            : [],
          attachmentUploadStates: {},
          unreadReplyBySession: {},
          inputDraftsBySessionKey: nextDrafts,
          activeDraftSlotKey: nextSlotKey,
          agentSessions: [],
          draftSession: false,
          agentViewReadonly: false,
          agentViewSessionRole: null,
          agentParentSessionId: null,
          bgTasksByChildSession: {},
          runtimeIncidentCards: [],
        };
      });
    },

    async resumeAgentAfterProjectAssociation(projectPath) {
      // watchProject owns sender association. Read-only history can load before it;
      // pending author reads cannot. Resume only after that existing acknowledgment.
      if (
        !sameProjectPath(get().currentProject?.path, projectPath) ||
        get().agentSessionId ||
        get().draftSession ||
        get().sessionSwitching
      )
        return;
      const epoch = projectEpoch;
      const resumeToken = autoResumeToken;
      await get().loadAgentSessions();
      if (resumeToken !== autoResumeToken || !isCurrentProjectScope(epoch, projectPath)) return;
      if (get().agentSessionId || get().draftSession || get().sessionSwitching) return;
      const latest = get().agentSessions.find(isPrimaryListableSession);
      if (latest) await get().switchAgentSession(latest.id, { autoResume: true });
    },

    async loadAgentSessions(opts) {
      const projectPath = get().currentProject?.path;
      if (!projectPath) {
        set({ agentSessions: [] });
        return;
      }
      const includeChildren = opts?.includeChildren ?? get().sessionListIncludeChildren;
      if (
        sessionListInFlight &&
        sessionListInFlight.token === sessionListToken &&
        sessionListInFlight.includeChildren === includeChildren
      ) {
        return sessionListInFlight.promise;
      }
      const epoch = projectEpoch;
      const token = ++sessionListToken;
      const promise = (async () => {
        try {
          const sessions = await listAgentSessions(
            projectPath,
            includeChildren ? { includeAllRoles: true } : undefined,
          );
          if (token !== sessionListToken || !isCurrentProjectScope(epoch, projectPath)) return;
          const mergedSessions = applySessionTitleOverrides(projectPath, sessions ?? []).map(
            (sess) => {
              const pending = pendingSessionTitles.get(sess.id);
              if (!pending) return sess;
              if (pending.projectPath && !sameProjectPath(projectPath, pending.projectPath)) {
                return sess;
              }
              pendingSessionTitles.delete(sess.id);
              if (pending.titleSource !== 'manual' && sess.titleSource === 'manual') return sess;
              if (
                pending.titleSource === 'fallback' &&
                (sess.titleSource === 'auto' || sess.titleSource === 'manual')
              )
                return sess;
              return { ...sess, title: pending.title, titleSource: pending.titleSource };
            },
          );
          set({ agentSessions: mergedSessions });
          // 归属登记（agentEvents 模块级 Map）：项目重置按归属过滤键控槽的数据源 + 后台
          // tool 事件路由的 mode gate（会话列表带 permissionMode，未经发送即有值）。
          for (const s of sessions ?? []) {
            rememberSessionProject(s.id, s.projectPath ?? projectPath);
            if (s.permissionMode) rememberSessionMode(s.id, s.permissionMode);
          }
        } catch {
          if (token !== sessionListToken || !isCurrentProjectScope(epoch, projectPath)) return;
          set({ agentSessions: [] });
        }
      })();
      sessionListInFlight = { promise, token, includeChildren };
      try {
        await promise;
      } finally {
        if (sessionListInFlight?.token === token) sessionListInFlight = null;
      }
    },

    async switchAgentSession(sessionId, opts) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || isSessionDeleted(sessionId)) return;
      const epoch = projectEpoch;
      const token = ++sessionSwitchToken;
      const resumeToken = ++autoResumeToken;
      invalidateLocalDraftIntent();
      const capturedRun = get().chainRunBySession?.[sessionId];
      const capturedAgentRun = get().agentRunStates[sessionId];
      set({
        sessionSwitching: true,
        agentError: null,
        agentChainFallbackHidden: true,
        runtimeIncidentCards: [],
      });
      try {
        const session = await fetchAgentSession(sessionId, projectPath);
        if (
          token !== sessionSwitchToken ||
          resumeToken !== autoResumeToken ||
          !isCurrentProjectScope(epoch, projectPath)
        )
          return;
        if (isSessionDeleted(sessionId)) {
          set({ sessionSwitching: false });
          return;
        }
        if (!session) throw new Error('Session not found');
        // Same-session live events/author actions can win while IPC is pending too.
        const chainReadUnchanged =
          get().chainRunBySession?.[sessionId] === capturedRun &&
          get().agentRunStates[sessionId] === capturedAgentRun;
        const permissionMode = session.permissionMode ?? 'suggest';
        const behaviorMode = session.behaviorMode ?? 'normal';
        // Keep historical session permission mode in memory without mutating persisted new-session defaults.
        confirmedMode = permissionMode;
        confirmedModeSessionId = sessionId;
        storage.set(AGENT_BEHAVIOR_KEY, behaviorMode);
        confirmedBehavior = behaviorMode;
        confirmedBehaviorSessionId = sessionId;
        const creationMode = session.creationMode === true;
        storage.set(AGENT_CREATION_KEY, creationMode);
        confirmedCreation = creationMode;
        confirmedCreationSessionId = sessionId;
        const participationGear = session.participationGear ?? PARTICIPATION_GEAR_DEFAULT;
        const balancedAskCategories =
          session.balancedAskCategories ?? BALANCED_ASK_CATEGORIES_DEFAULT;
        const trustAdjudication = session.trustAdjudication ?? TRUST_ADJUDICATION_DEFAULT;
        storage.set(AGENT_GEAR_KEY, participationGear);
        storage.set(AGENT_GEAR_CATEGORIES_KEY, balancedAskCategories);
        storage.set(AGENT_TRUST_KEY, trustAdjudication);
        confirmedGear = participationGear;
        confirmedGearCategories = balancedAskCategories;
        confirmedGearTrust = trustAdjudication;
        confirmedGearSessionId = sessionId;
        const persistedCatsNonDefault =
          session.balancedAskCategories !== undefined &&
          !(
            balancedAskCategories.length === BALANCED_ASK_CATEGORIES_DEFAULT.length &&
            BALANCED_ASK_CATEGORIES_DEFAULT.every((c) => balancedAskCategories.includes(c))
          );
        const persistedTrustNonDefault = session.trustAdjudication === true;
        gearOptionsExplicitSync = persistedCatsNonDefault || persistedTrustNonDefault;
        pendingGearOptionsRetry = null;
        rememberSessionProject(sessionId, projectPath);
        rememberSessionMode(sessionId, permissionMode);
        if (session.sessionRole !== 'child' && chainReadUnchanged) {
          const chainStore = { getState: get, setState: set };
          const restored = hydrateChainModelHistory(
            chainStore,
            sessionId,
            session.messages,
            get().modelConfig,
          );
          const projected = hydrateChainModelProjection(
            chainStore,
            sessionId,
            projectPath,
            session.chainModelHistory,
            get().modelConfig,
          );
          if (restored || projected)
            set((s) => ({
              chainRunAnchorByProject: {
                ...s.chainRunAnchorByProject,
                [normalizeProjectPathForCompare(projectPath)]: sessionId,
              },
            }));
        }
        const viewRole =
          session.sessionRole === 'child' || session.sessionRole === 'fork'
            ? session.sessionRole
            : isChainStubSession(session)
              ? 'child'
              : 'primary';
        const pendingQuestions = session.pendingQuestions ?? [];
        const hasRecoveredPendingQuestion = pendingQuestions.some((q) =>
          isRecoveredPendingQuestion(q),
        );
        const staleRecoveredRun =
          hasRecoveredPendingQuestion && chainReadUnchanged && session.status !== 'running';
        const runningFromEvents =
          get().agentRunStates[sessionId]?.phase === 'running' && !staleRecoveredRun;
        const awaitingRehydratedQuestion =
          !runningFromEvents &&
          (pendingQuestions.length > 0 || isWaitingOrPausedSessionStatus(session.status));
        const normalizedSessionStatus = runningFromEvents
          ? 'running'
          : awaitingRehydratedQuestion && session.status === 'running'
            ? 'interrupted'
            : (session.status ?? 'idle');
        const nextActiveSessionRunning =
          runningFromEvents || (!awaitingRehydratedQuestion && session.status === 'running');
        if (staleRecoveredRun && get().agentRunStates[sessionId]?.phase === 'running') {
          get().setAgentRunState(sessionId, { phase: 'idle', activity: undefined });
        }
        if (nextActiveSessionRunning) beginSessionRunPhase(sessionId, { passive: true });
        clearBackgroundToastThrottle(sessionId);
        const nextDraftKey = makeSessionInputDraftKey(projectPath, sessionId);
        set((s) => {
          const slot = transitionSessionDraftSlot({
            drafts: s.inputDraftsBySessionKey,
            prevKey: makeSessionInputDraftKey(projectPath, s.agentSessionId),
            nextKey: nextDraftKey,
            prevAttachments: s.pendingAttachments,
            nextSessionId: sessionId,
          });
          const nextUnread = omitUnreadReply(s.unreadReplyBySession, sessionId);
          return {
            agentSessionId: sessionId,
            agentSessionTrackScope: resolveSessionTrackForState(session.trackScope),
            agentSessionBoundChapterId: session.boundChapterId ?? null,
            draftSession: false,
            agentMode: permissionMode,
            agentBehaviorMode: behaviorMode,
            agentCreationMode: creationMode,
            agentParticipationGear: participationGear,
            agentBalancedAskCategories: balancedAskCategories,
            agentTrustAdjudication: trustAdjudication,
            agentMessages: (session.messages ?? []).map((m) => ({
              id: m.id,
              ...(m.nativeEntryId !== undefined ? { nativeEntryId: m.nativeEntryId } : {}),
              ...(m.turnRequestId !== undefined ? { turnRequestId: m.turnRequestId } : {}),
              ...(m.nativeOutcome !== undefined ? { nativeOutcome: m.nativeOutcome } : {}),
              ...(m.generatedBy !== undefined ? { generatedBy: m.generatedBy } : {}),
              ...(m.usage !== undefined ? { usage: m.usage } : {}),
              ...(m.timing !== undefined ? { timing: m.timing } : {}),
              role: m.role,
              content: m.content,
              toolCalls: m.toolCalls,
              toolResults: m.toolResults,
              ...(m.kind ? { kind: m.kind } : {}),
              ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
              ...(m.batchId !== undefined ? { batchId: m.batchId } : {}),
              ...(m.batchKind !== undefined ? { batchKind: m.batchKind } : {}),
              ...(m.references ? { references: m.references } : {}),
              createdAt: m.createdAt,
              settledHistory: true as const,
            })),
            activeSessionRunning: nextActiveSessionRunning,
            agentSessionStatus: normalizedSessionStatus,
            agentError:
              !runningFromEvents &&
              (session.status === 'error' || session.status === 'interrupted') &&
              typeof session.error === 'string' &&
              !/^(cancelled|canceled)$/i.test(session.error.trim())
                ? session.error
                : null,
            agentViewReadonly: viewRole === 'child',
            agentViewSessionRole: viewRole,
            agentParentSessionId: viewRole === 'child' ? (session.parentId ?? null) : null,
            ...(session.status === 'aborted' ||
            (session.status === 'error' &&
              typeof session.error === 'string' &&
              /^(cancelled|canceled)$/i.test(session.error.trim()))
              ? {
                  runOutcomeBySession: {
                    ...s.runOutcomeBySession,
                    [sessionId]: 'aborted' as const,
                  },
                }
              : {}),
            pendingAttachments: slot.pendingAttachments,
            ...(slot.changedSlot ? { attachmentUploadStates: {} } : {}),
            inputDraftsBySessionKey: slot.inputDraftsBySessionKey,
            activeDraftSlotKey: nextDraftKey,
            ...(nextUnread !== s.unreadReplyBySession ? { unreadReplyBySession: nextUnread } : {}),
          };
        });
        // Reconcile pendingQuestions snapshot from backend on session switch.
        const questionSliceApis = get() as unknown as {
          upsertPendingQuestion?: (
            sessionId: string,
            view: {
              questionId: string;
              question: string;
              candidates?: Array<{ headline: string; detail?: string; axisTag?: string }>;
              createdAt: number;
              nativeRecovery?: { kind: string; reference?: Record<string, unknown> };
            },
          ) => void;
          removePendingQuestion?: (sessionId: string, questionId: string) => void;
          pendingQuestionsBySession?: Record<
            string,
            | Array<{
                questionId: string;
                question: string;
                candidates?: Array<{ headline: string; detail?: string; axisTag?: string }>;
                createdAt: number;
                nativeRecovery?: { kind: string; reference?: Record<string, unknown> };
              }>
            | undefined
          >;
        };
        const localQuestions = questionSliceApis.pendingQuestionsBySession?.[sessionId] ?? [];
        for (const question of pendingQuestions)
          questionSliceApis.upsertPendingQuestion?.(sessionId, question);
        for (const question of localQuestions) {
          if (!pendingQuestions.some((pending) => pending.questionId === question.questionId)) {
            questionSliceApis.removePendingQuestion?.(sessionId, question.questionId);
          }
        }
        set({ sessionSwitching: false });
      } catch (error) {
        if (
          token !== sessionSwitchToken ||
          resumeToken !== autoResumeToken ||
          !isCurrentProjectScope(epoch, projectPath)
        )
          return;
        if (isSessionDeleted(sessionId)) {
          set({ sessionSwitching: false });
          return;
        }
        if (opts?.autoResume) {
          const fallbackDraftKey = makeSessionInputDraftKey(projectPath, null);
          set((s) => ({
            agentError: null,
            sessionSwitching: false,
            agentSessionId: null,
            agentMessages: [],
            activeSessionRunning: false,
            draftSession: false,
            runtimeIncidentCards: [],
            pendingAttachments: [
              ...(s.inputDraftsBySessionKey[fallbackDraftKey]?.attachments ?? []),
            ],
            activeDraftSlotKey: fallbackDraftKey,
          }));
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        set({ agentError: message, sessionSwitching: false });
      }
    },

    async deleteAgentSession(sessionId, opts) {
      if (get().forkingSessionId === sessionId) {
        useToastStore
          .getState()
          .showToast(translate(get().resolvedLocale ?? 'zh-CN', 'agent.forkBusy'), 'warning');
        return;
      }
      const projectPath = get().currentProject?.path;
      const epoch = projectEpoch;
      try {
        const deleteMeta = get().agentSessions.find((s) => s.id === sessionId);
        const derivedRow =
          deleteMeta !== undefined &&
          (deleteMeta.sessionRole === 'child' || isChainStubSession(deleteMeta));
        if (!derivedRow) void window.closureDesktop.agent.abortAgentRun(sessionId);
        const wireOpts: { cascade?: boolean; deleteDrafts?: boolean } = {};
        if (opts?.cascade) wireOpts.cascade = true;
        if (opts?.deleteDrafts !== undefined) wireOpts.deleteDrafts = opts.deleteDrafts;
        const result =
          Object.keys(wireOpts).length > 0
            ? await deleteSession(sessionId, projectPath, wireOpts)
            : await deleteSession(sessionId, projectPath);
        if (!isCurrentProjectScope(epoch, projectPath)) return;
        if (!result.ok) {
          const locale =
            (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
          useToastStore
            .getState()
            .showToast(translate(locale, 'agent.deleteSessionChainActive'), 'warning', 5000);
          return;
        }
        if (result.deleted.length === 0) {
          void get().loadAgentSessions();
          return;
        }
        const deletedIds = new Set(result.deleted);
        set((s) => ({ agentSessions: s.agentSessions.filter((sess) => !deletedIds.has(sess.id)) }));
        for (const deletedId of result.deleted) {
          cleanupAfterSessionDeletion(deletedId);
          pendingSessionTitles.delete(deletedId);
          writeSessionTitleOverride(projectPath, deletedId, null);
        }
        void get().loadAgentSessions();
      } catch {
        /* ignore */
      }
    },

    async compactAgentContext(explicitSessionId) {
      const sid = explicitSessionId ?? get().agentSessionId;
      if (!sid || get().compactingSessionIds[sid]) return null;
      set((s) => ({ compactingSessionIds: { ...s.compactingSessionIds, [sid]: true } }));
      const locale = get().resolvedLocale ?? 'zh-CN';
      let outcome: CompactSessionOutcome;
      try {
        outcome = normalizeCompactSessionOutcome(await compactAgentSession(sid));
      } catch (err) {
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        outcome = {
          ok: false,
          reason: /project-restore-in-progress/i.test(detail) ? 'project-busy' : 'error',
          ...(detail.trim() ? { detail: detail.trim() } : {}),
        };
      } finally {
        set((s) => {
          if (!s.compactingSessionIds[sid]) return s;
          const { [sid]: _done, ...rest } = s.compactingSessionIds;
          return { compactingSessionIds: rest };
        });
      }
      const feedback = resolveCompactFailureToast(outcome, locale);
      if (feedback) {
        useToastStore.getState().showToast(feedback.message, feedback.variant, feedback.duration);
      }
      return outcome;
    },

    async renameAgentSession(sessionId, rawTitle) {
      const trimmed = rawTitle
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (!sessionId || !trimmed) return;
      const projectPath = get().currentProject?.path;
      const previousSession = get().agentSessions.find((sess) => sess.id === sessionId);
      pendingSessionTitles.delete(sessionId);
      set((s) => ({
        agentSessions: s.agentSessions.map((sess) =>
          sess.id === sessionId ? { ...sess, title: trimmed, titleSource: 'manual' } : sess,
        ),
      }));
      const hasNativeRenameIpc =
        typeof window !== 'undefined' &&
        typeof window.closureDesktop?.agent?.renameAgentSession === 'function';
      if (!hasNativeRenameIpc) {
        writeSessionTitleOverride(projectPath, sessionId, trimmed);
        return;
      }
      try {
        const result = await apiRenameAgentSession(sessionId, trimmed, projectPath);
        if (result.ok) {
          writeSessionTitleOverride(projectPath, sessionId, null);
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId
                ? { ...sess, title: result.title, titleSource: 'manual' }
                : sess,
            ),
          }));
        } else if (previousSession) {
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId ? previousSession : sess,
            ),
          }));
        }
      } catch {
        if (previousSession) {
          set((s) => ({
            agentSessions: s.agentSessions.map((sess) =>
              sess.id === sessionId ? previousSession : sess,
            ),
          }));
        }
      }
    },
  };
};
