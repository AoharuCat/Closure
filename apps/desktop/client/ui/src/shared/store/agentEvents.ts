import type {
  ChapterReviewMetadata,
  InterruptedWorkItem,
  ModelConfig,
  ModelRetryStatusEvent,
  ProjectFieldPatch,
  RuntimeIncidentCardPayload,
} from '@closure/shared-contracts';
import { clearSessionModelRetry, setSessionModelRetry } from './agentModelRetry';
import { getDesktopBridge } from '../api/callDesktop';
import type { AgentMode, AgentRunPhase, AgentRunStatePatch } from './types';
export type { AgentRunPhase, AgentRunStatePatch } from './types';
import type { AgentMessage, AgentStreamEvent } from '../api/agent';
import { abortAgentRun, fetchAgentSession } from '../api/agent';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';
import {
  clearBackgroundToastThrottle,
  isBackgroundNotifiableSession,
  omitUnreadReply,
  showBackgroundSessionReplyToast,
  upsertUnreadReply,
  type UnreadSessionReply,
  type UnreadSessionReplyKind,
} from './agentBackgroundUnread';
import { useToastStore } from './toastStore';
import { hasPausedChapterReview, isChapterReviewResuming } from './domainActiveRunRegistry';
import { translate } from '../i18n/useI18n';
import type { PendingDiff, PendingQuestionView, PendingToolConfirm } from './agentDiffSlice';
import { roleLabel } from './agentRoleLabel';
import {
  beginSessionRunPhase,
  clearAllSessionRunPhases,
  endSessionRunPhase,
  noteSessionRunActivity,
  recordSessionRunPhase,
} from './agentRunPhaseTracker';
import {
  bufferStreamDelta,
  bufferChildStreamDelta,
  childTagPrefix,
  discardChildStartedPlaceholder,
  ensureChildStartedPlaceholder,
  purgeSessionStreams,
  recordCalibratedTurnSpeed,
  settleStreamPlaceholder,
} from './agentStreamBuffer';
import { handleRefusalStreamEvent } from './agentRefusalEvents';
import {
  applyChainDelta,
  applyChainModelFallback,
  applyChainModelSelected,
  applyChainNodeDone,
  applyChainRunBoundary,
  chainNodeLabel,
  finalizeChainRun,
  hydrateChainModelHistory,
  hydrateChainModelProjection,
  isChainModelSelectedData,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainRunState,
} from './chainStreamBuffer';
import { modelDisplayName } from '../model/modelDisplay';
// Writing timeline records remain factual; legacy decision approvals are no longer staged.
import {
  applyTimelineArtifact,
  applyTimelineChainDelta,
  applyTimelineNodeDone,
  applyTimelineTool,
  finalizeChainTimeline,
  type ChainTimelineState,
  type EscalateFindingsEntry,
} from './chainTimeline';
import { parseBridgeConsentError, useAgyBridgeStore } from './agyBridgeStore';
import { isChatD, mergeChatDCard, omitSessionChatIncidentCards } from './sessionChatIncidentCards';
import { randomUUID } from '../util/id';
import { hasDesktopMethod } from '../api/callDesktop';

// Store-scoped singleton stream event dispatcher (idempotent via WeakSet; active view vs background routing).

/** 全局监听订阅面（preload 注入；测试经 window.orisonDesktop mock）。 */
type StreamEventApi = {
  agent?: { onAgentStreamEvent: (callback: (event: unknown) => void) => () => void };
};

export type AgentStreamWireEvent = AgentStreamEvent & {
  sessionId?: string;
  projectPath?: string;
  projectOpenEpoch?: number;
  sessionRole?: 'primary' | 'child' | 'fork';
};

/** 单会话 run 态（徽标数据源；跨项目切换存活——不随项目重置清）。 */
export type AgentRunState = {
  sessionId: string;
  phase: AgentRunPhase;
  projectPath?: string;
  activity?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  updatedAt: number;
};

/** Per-session terminal run outcome observed from done/error/cancel. */
export type AgentRunOutcome = 'ok' | 'error' | 'aborted';

/** Max local zero-LLM runtime incident cards retained per active session. */
export const RUNTIME_INCIDENT_CARD_CAP = 5;

export type ModelFallbackNotice = {
  id: string;
  from: { keyId: string; modelId: string };
  to: { keyId: string; modelId: string };
  reason: string;
  attempt: number;
  at: number;
  scopeLabel?: string;
};

export const MODEL_FALLBACK_NOTICE_CAP = 5;

export type ModelSelectionNotice = {
  id: string;
  keyId: string;
  modelId: string;
  /** Exact child envelope identity; selection is not evidence that the member completed. */
  childSessionId?: string;
  sceneTag?: string;
  at: number;
  scopeLabel?: string;
};

export const MODEL_SELECTION_NOTICE_CAP = 5;

export type BridgeNoticeKind =
  | 'sendback'
  | 'sendback-missed'
  | 'soft-denied'
  | 'builtin-tool-started'
  | 'builtin-tool-denied'
  | 'skill-narrow-denied'
  | 'stall-nudged';

export type BridgeNotice = {
  id: string;
  notice: BridgeNoticeKind;
  toolName?: string;
  at: number;
  count?: number;
};

export const BRIDGE_NOTICE_CAP = 5;

export type AgentBgTaskStatus = 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';

export type AgentBgTaskView = {
  taskId: string | null;
  childSessionId: string;
  parentSessionId: string | null;
  role: string;
  projectPath?: string;
  status: AgentBgTaskStatus;
  notify: 'toast' | 'wake' | 'silent';
  digest?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
  resumedBy?: 'author' | 'leader';
  autoResumeCount?: number;
};

export type AgentBgTaskPatch = Partial<Omit<AgentBgTaskView, 'childSessionId'>> & {
  childSessionId: string;
};

export type ContextUsageSnapshot = {
  usedTokens: number;
  windowTokens: number | null;
  redlinePercent: number;
  updatedAt: number;
};

/** Structural store interface satisfied by appStore without circular imports. */
export type AgentDispatchState = {
  agentSessionId: string | null;
  agentMessages: AgentMessage[];
  toolPhase?: { sid: string; count: number; firstAt: number; lastAt: number };
  activeSessionRunning: boolean;
  agentError: string | null;
  currentProject: { path?: string } | null;
  projectOpenEpoch?: number;
  runtimeIncidentCards?: RuntimeIncidentCardPayload[];
  dismissRuntimeIncidentCard?: (incidentId: string) => void;
  modelConfig?: ModelConfig;
  agentRunStates: Record<string, AgentRunState>;
  setAgentRunState: (sessionId: string, patch: AgentRunStatePatch) => void;
  chainRunBySession: Record<string, ChainRunState>;
  chainRunAnchorByProject?: Record<string, string>;
  modelFallbackNotices?: Record<string, ModelFallbackNotice[]>;
  modelRetryBySession?: Record<string, ModelRetryStatusEvent>;
  activeModelBySession?: Record<string, { keyId: string; modelId: string }>;
  modelSelectionNotices?: Record<string, ModelSelectionNotice[]>;
  bridgeNoticesBySession?: Record<string, BridgeNotice[]>;
  runOutcomeBySession?: Record<string, AgentRunOutcome>;
  contextUsageBySession?: Record<string, ContextUsageSnapshot>;
  /** Writing-page chain timeline cache (optional for minimal test stores). */
  chainTimelineBySession?: Record<string, ChainTimelineState>;
  /** Escalate findings route cache for adjudication cards (optional for minimal test stores). */
  escalateFindingsBySession?: Record<string, EscalateFindingsEntry>;
  /** Background subagent task feed keyed by childSessionId (optional for minimal test stores). */
  bgTasksByChildSession?: Record<string, AgentBgTaskView>;
  /** Interrupted resumable work items for the current project. */
  interruptedWorkItems?: InterruptedWorkItem[];
  /** Active session persisted status synced on terminal events. */
  agentSessionStatus?: string | null;
  /** @deprecated Legacy slice seam retained for existing store compositions; this dispatcher never stages approvals. */
  setPendingToolConfirm?: (sessionId: string, value: PendingToolConfirm | null) => void;
  /** Per-session pending author questions and mutators (optional for minimal test stores). */
  pendingQuestionsBySession?: Record<string, PendingQuestionView[] | undefined>;
  upsertPendingQuestion?: (sessionId: string, view: PendingQuestionView) => void;
  removePendingQuestion?: (sessionId: string, questionId: string) => void;
  /** @deprecated Legacy slice seam retained for existing store compositions; this dispatcher never stages diffs. */
  pushPendingDiff?: (sessionId: string, diff: PendingDiff) => void;
  setPausedReview?: (sessionId: string, meta: ChapterReviewMetadata | null) => void;
  setPendingPatch: (sessionId: string, patch: ProjectFieldPatch | null) => void;
  restoreNativeAuthorProposals?: (sessionId: string) => Promise<boolean>;
  applyGenreContractToolMetadata?: (metadata: unknown, projectPath?: string) => boolean;
  fieldMetadata: Record<string, { version: number } | undefined>;
  resolvedLocale?: string;
  agentSessions?: ReadonlyArray<{
    id: string;
    title?: string;
    sessionRole?: 'primary' | 'child' | 'fork' | null;
    agentName?: string;
  }>;
  unreadReplyBySession?: Record<string, UnreadSessionReply>;
  markSessionUnread?: (
    sessionId: string,
    kind: UnreadSessionReplyKind,
    sessionTitle?: string,
  ) => void;
  clearSessionUnread?: (sessionId: string) => void;
  switchAgentSession?: (sessionId: string, opts?: { autoResume?: boolean }) => Promise<void>;
  setAgentPanelOpen?: (open: boolean) => void;
};

export type AgentDispatchStore<S extends AgentDispatchState = AgentDispatchState> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

// ── 模块级追踪（跨项目切换存活；不进 store 的高频/低价值数据） ──

/** sessionId → projectPath。事件/发送/切换时记录；项目重置按归属过滤键控槽的数据源。 */
const sessionProjectPaths = new Map<string, string>();

/** sessionId → legacy reported mode. This is not execution permission or an approval routing gate. */
const sessionModes = new Map<string, AgentMode>();

const sessionDeltaActivity = new Map<string, { count: number; lastAt: number }>();

const childGroupLastEventAt = new Map<string, number>();
const childTagSessionIds = new Map<string, string>();

export const getChildSessionIdForTag = (tag: string): string | undefined =>
  childTagSessionIds.get(tag);

export const CHILD_DISPATCH_GRACE_MS = 10_000;

/** 组级「仍在跑」判定（live 占位优先；否则 leader 在途 + 迟滞窗内有事件）。 */
export function isChildGroupDispatchActive(
  tag: string,
  live: boolean,
  leaderRunning: boolean,
  now: number = Date.now(),
): boolean {
  if (live) return true;
  if (!leaderRunning) return false;
  const last = childGroupLastEventAt.get(tag);
  return last !== undefined && now - last < CHILD_DISPATCH_GRACE_MS;
}

/** 迟滞窗剩余毫秒（无记录 = 0）——组件到期定时复核用。 */
export function childGroupGraceRemainingMs(tag: string, now: number = Date.now()): number {
  const last = childGroupLastEventAt.get(tag);
  return last === undefined ? 0 : Math.max(CHILD_DISPATCH_GRACE_MS - (now - last), 0);
}

export function rememberSessionProject(
  sessionId: string,
  projectPath: string | undefined | null,
): void {
  if (projectPath && sessionProjectPaths.get(sessionId) !== projectPath)
    sessionProjectPaths.set(sessionId, projectPath);
}

export const getSessionProject = (sessionId: string): string | undefined =>
  sessionProjectPaths.get(sessionId);

export function rememberSessionMode(sessionId: string, mode: AgentMode | undefined): void {
  if (mode) sessionModes.set(sessionId, mode);
}

export const getSessionMode = (sessionId: string): AgentMode | undefined =>
  sessionModes.get(sessionId);

export const getSessionDeltaActivity = (sessionId: string) => sessionDeltaActivity.get(sessionId);

const deletedSessionIds = new Set<string>();
const incidentStoreEpochs = new WeakMap<object, { gen: number; epoch: number | undefined }>();
let incidentTrackGen = 0;

/** 删除会话成功后登记 tombstone（分发器丢弃该 id 后续事件）。 */
export function rememberDeletedSession(sessionId: string): void {
  deletedSessionIds.add(sessionId);
}

/** tombstone 查询（CR-11：检视返回键 / 回父导航防切进已删会话的死胡同——fetch 会报错）。 */
export function isSessionDeleted(sessionId: string): boolean {
  return deletedSessionIds.has(sessionId);
}

const deltaRunPhaseVerifiedSessions = new Set<string>();

export function forgetSessionTrack(sessionId: string): void {
  sessionProjectPaths.delete(sessionId);
  sessionModes.delete(sessionId);
  sessionDeltaActivity.delete(sessionId);
  deltaRunPhaseVerifiedSessions.delete(sessionId);
  deletedSessionIds.add(sessionId);
  clearBackgroundToastThrottle(sessionId);
  endSessionRunPhase(sessionId);
}

export function __clearAgentEventTracks(): void {
  sessionProjectPaths.clear();
  sessionModes.clear();
  sessionDeltaActivity.clear();
  deltaRunPhaseVerifiedSessions.clear();
  childGroupLastEventAt.clear();
  childTagSessionIds.clear();
  deletedSessionIds.clear();
  clearBackgroundToastThrottle();
  clearAllSessionRunPhases();
  incidentTrackGen += 1;
}

/** Dismiss a local runtime incident card from the store by incidentId. */
export function dismissRuntimeIncidentCard<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  incidentId: string,
): void {
  if (!incidentId) return;
  const state = store.getState();
  if (typeof state.dismissRuntimeIncidentCard === 'function') {
    state.dismissRuntimeIncidentCard(incidentId);
    return;
  }
  if (!Array.isArray(state.runtimeIncidentCards)) return;
  const next = state.runtimeIncidentCards.filter((card) => card.incidentId !== incidentId);
  if (next.length !== state.runtimeIncidentCards.length) {
    writeState(store, { runtimeIncidentCards: next });
  }
}

function notifyBackgroundMainSession<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  opts: {
    sessionId: string;
    kind: UnreadSessionReplyKind;
    sessionRole?: 'primary' | 'child' | 'fork';
    projectPath?: string;
  },
): void {
  if (isSessionDeleted(opts.sessionId)) return;
  const state = store.getState();
  if (!state.currentProject?.path) return;
  const eventProjectPath = opts.projectPath ?? getSessionProject(opts.sessionId);
  if (
    eventProjectPath !== undefined &&
    !sameProjectPath(eventProjectPath, state.currentProject.path)
  )
    return;
  const originProjectPath = eventProjectPath ?? state.currentProject.path;
  const sessionMeta = state.agentSessions?.find((sess) => sess.id === opts.sessionId);
  if (
    !isBackgroundNotifiableSession({
      sessionId: opts.sessionId,
      sessionRole: opts.sessionRole,
      runStateRole: state.agentRunStates[opts.sessionId]?.sessionRole,
      isBgChild: Boolean(
        state.bgTasksByChildSession && opts.sessionId in state.bgTasksByChildSession,
      ),
      sessionMeta,
    })
  )
    return;
  const sessionTitle = sessionMeta?.title?.trim() || undefined;
  if (typeof state.markSessionUnread === 'function') {
    state.markSessionUnread(opts.sessionId, opts.kind, sessionTitle);
  } else if (state.unreadReplyBySession !== undefined) {
    writeState(store, (s) => ({
      unreadReplyBySession: upsertUnreadReply(
        s.unreadReplyBySession ?? {},
        opts.sessionId,
        opts.kind,
        sessionTitle,
      ),
    }));
  }
  showBackgroundSessionReplyToast({
    sessionId: opts.sessionId,
    kind: opts.kind,
    sessionTitle,
    locale: state.resolvedLocale ?? 'zh-CN',
    onJump:
      typeof state.switchAgentSession === 'function'
        ? (targetSid) => {
            if (isSessionDeleted(targetSid)) return;
            const latest = store.getState();
            if (
              !latest.currentProject?.path ||
              !sameProjectPath(latest.currentProject.path, originProjectPath)
            )
              return;
            latest.setAgentPanelOpen?.(true);
            void latest.switchAgentSession?.(targetSid);
          }
        : undefined,
  });
}

function handleRuntimeIncidentCardEvent<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  event: AgentStreamWireEvent & { type: 'runtime_incident_card' },
): void {
  const card = event.card;
  if (!card || typeof card.incidentId !== 'string' || !card.incidentId.trim()) return;
  const cardSid = event.sessionId ?? card.sessionId;
  if (cardSid && deletedSessionIds.has(cardSid)) return;
  const state = store.getState();
  if (state.runtimeIncidentCards === undefined) return;
  if (
    event.projectOpenEpoch !== undefined &&
    state.projectOpenEpoch !== undefined &&
    event.projectOpenEpoch !== state.projectOpenEpoch
  )
    return;
  const cardProjectPath = event.projectPath ?? card.projectPath;
  if (
    cardProjectPath !== undefined &&
    (!state.currentProject?.path || !sameProjectPath(cardProjectPath, state.currentProject.path))
  )
    return;
  if (cardSid !== undefined && state.agentSessionId !== cardSid) {
    if (card.severity !== 'info') {
      notifyBackgroundMainSession(store, {
        sessionId: cardSid,
        kind: 'error',
        sessionRole: event.sessionRole,
        projectPath: cardProjectPath,
      });
    }
    return;
  }
  const tracked = incidentStoreEpochs.get(store);
  const epochChanged =
    tracked !== undefined &&
    tracked.gen === incidentTrackGen &&
    tracked.epoch !== state.projectOpenEpoch;
  incidentStoreEpochs.set(store, { gen: incidentTrackGen, epoch: state.projectOpenEpoch });
  const incoming: RuntimeIncidentCardPayload = {
    ...card,
    ...(cardSid !== undefined ? { sessionId: cardSid } : {}),
    ...(cardProjectPath !== undefined ? { projectPath: cardProjectPath } : {}),
  };
  writeState(store, (s) => {
    const prev = epochChanged ? [] : (s.runtimeIncidentCards ?? []);
    const idx = prev.findIndex(
      (item) =>
        item.incidentId === incoming.incidentId ||
        (Boolean(incoming.runId) && item.runId === incoming.runId) ||
        (isChatD(incoming) && isChatD(item) && item.category === incoming.category),
    );
    const merged = idx >= 0 ? mergeChatDCard(prev[idx], incoming) : incoming;
    return {
      runtimeIncidentCards:
        idx >= 0
          ? [...prev.slice(0, idx), merged, ...prev.slice(idx + 1)]
          : [...prev, merged].slice(-RUNTIME_INCIDENT_CARD_CAP),
    };
  });
}

/** Session badge derived from active run state and pending author questions. */
export type SessionBadgeState =
  'running' | 'awaiting_confirm' | 'awaiting_review' | 'awaiting_answer' | 'idle';

/** Structural input for `deriveSessionBadge`. */
export type BadgeStateInput = {
  agentRunStates: Record<string, AgentRunState>;
  /** @deprecated Retired approval slot ignored by `deriveSessionBadge`. */
  pendingToolConfirmBySession?: Record<string, unknown>;
  /** @deprecated Retired diff slot ignored by `deriveSessionBadge`. */
  pendingDiffsBySession?: Record<string, unknown[] | undefined>;
  /** @deprecated Historical patch slot ignored by `deriveSessionBadge`. */
  pendingPatchBySession?: Record<string, unknown>;
  /** @deprecated Historical review slot ignored by `deriveSessionBadge`. */
  pausedReviewBySession?: Record<string, unknown>;
  /** Per-session pending author questions slot (read-only length check). */
  pendingQuestionsBySession?: Record<string, readonly { questionId: string }[] | undefined>;
};

/** Author questions and actual run activity own badges; retired approval slots are historical data only. */
export function deriveSessionBadge(state: BadgeStateInput, sessionId: string): SessionBadgeState {
  if ((state.pendingQuestionsBySession?.[sessionId]?.length ?? 0) > 0) return 'awaiting_answer';
  if (state.agentRunStates[sessionId]?.phase === 'running') return 'running';
  return 'idle';
}

/** Single write adapter from `AgentDispatchState` partials into generic `AgentDispatchStore<S>`. */
function writeState<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  partial:
    | Partial<AgentDispatchState>
    | ((state: AgentDispatchState) => Partial<AgentDispatchState>),
): void {
  (store.setState as unknown as (p: typeof partial) => void)(partial);
}

function clearToolPhaseForSession<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  sid: string,
): void {
  if (store.getState().toolPhase?.sid === sid)
    writeState(store, (s) =>
      s.toolPhase !== undefined && s.toolPhase.sid === sid ? { toolPhase: undefined } : {},
    );
}

// ── 全局监听初始化（单例；一次注册永不清退） ──

const initedStores = new WeakSet<object>();

/** Singleton store listener installed once on appStore (HMR replaces previous listener). */
type WindowWithAgentEventsToken = Window & { __agentEventsUnsubscribe?: () => void };

export function initAgentEvents<S extends AgentDispatchState>(store: AgentDispatchStore<S>): void {
  const api = getDesktopBridge() as unknown as StreamEventApi | undefined;
  if (!api?.agent?.onAgentStreamEvent) return;
  if (initedStores.has(store)) return;
  initedStores.add(store);
  const tokenWindow = window as WindowWithAgentEventsToken;
  tokenWindow.__agentEventsUnsubscribe?.(); // HMR：退订旧模块实例的 listener（最新 wins）
  tokenWindow.__agentEventsUnsubscribe = api.agent.onAgentStreamEvent((event) => {
    handleAgentStreamEvent(store, event as AgentStreamWireEvent);
  });
}

// ── 事件分发（活跃视图 / 后台双分支） ──

function anchorChainRun<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  sid: string,
  projectPath: string | undefined,
): void {
  if (projectPath === undefined) return;
  const key = normalizeProjectPathForCompare(projectPath);
  const anchors = store.getState().chainRunAnchorByProject;
  if (anchors?.[key] === sid) return;
  writeState(store, (s) => ({
    chainRunAnchorByProject: { ...s.chainRunAnchorByProject, [key]: sid },
  }));
}

function upsertBgTaskEntry<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  patch: AgentBgTaskPatch,
): void {
  if (store.getState().bgTasksByChildSession === undefined) return;
  const prev = store.getState().bgTasksByChildSession?.[patch.childSessionId];
  if (
    prev &&
    (patch.taskId ?? prev.taskId) === prev.taskId &&
    (patch.role ?? prev.role) === prev.role &&
    (patch.status ?? prev.status) === prev.status &&
    (patch.notify ?? prev.notify) === prev.notify &&
    (patch.digest ?? prev.digest) === prev.digest &&
    (patch.error ?? prev.error) === prev.error &&
    (patch.projectPath ?? prev.projectPath) === prev.projectPath &&
    (patch.resumedBy ?? prev.resumedBy) === prev.resumedBy &&
    (patch.autoResumeCount ?? prev.autoResumeCount) === prev.autoResumeCount
  )
    return;
  writeState(store, (s) => {
    const current = s.bgTasksByChildSession?.[patch.childSessionId];
    const now = Date.now();
    const nextStatus = patch.status ?? current?.status ?? 'running';
    const nextTaskId = patch.taskId ?? current?.taskId ?? null;
    const next: AgentBgTaskView = {
      ...patch,
      taskId: nextTaskId,
      parentSessionId: patch.parentSessionId ?? current?.parentSessionId ?? null,
      role: patch.role ?? current?.role ?? '',
      status: nextStatus,
      notify: patch.notify ?? current?.notify ?? 'toast',
      ...(patch.projectPath !== undefined
        ? { projectPath: patch.projectPath }
        : current?.projectPath !== undefined
          ? { projectPath: current.projectPath }
          : {}),
      ...(patch.digest !== undefined
        ? { digest: patch.digest }
        : current?.digest !== undefined
          ? { digest: current.digest }
          : {}),
      ...(patch.error !== undefined
        ? { error: patch.error }
        : nextStatus === 'running'
          ? {}
          : current?.error !== undefined
            ? { error: current.error }
            : {}),
      ...(patch.resumedBy !== undefined
        ? { resumedBy: patch.resumedBy }
        : current?.resumedBy !== undefined
          ? { resumedBy: current.resumedBy }
          : {}),
      ...(patch.autoResumeCount !== undefined
        ? { autoResumeCount: patch.autoResumeCount }
        : current?.autoResumeCount !== undefined
          ? { autoResumeCount: current.autoResumeCount }
          : {}),
      startedAt: patch.startedAt ?? current?.startedAt ?? now,
      updatedAt: now,
    };
    const shouldPruneInterrupted =
      nextStatus === 'running' &&
      Array.isArray(s.interruptedWorkItems) &&
      s.interruptedWorkItems.some(
        (item) =>
          item.id === patch.childSessionId ||
          item.sessionId === patch.childSessionId ||
          (nextTaskId !== null && item.id === nextTaskId),
      );
    return {
      bgTasksByChildSession: { ...(s.bgTasksByChildSession ?? {}), [patch.childSessionId]: next },
      ...(shouldPruneInterrupted
        ? {
            interruptedWorkItems: s.interruptedWorkItems!.filter(
              (item) =>
                item.id !== patch.childSessionId &&
                item.sessionId !== patch.childSessionId &&
                (nextTaskId === null || item.id !== nextTaskId),
            ),
          }
        : {}),
    };
  });
}

function handleBgChildLaneEvent<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  event: AgentStreamWireEvent & { type: 'child' },
): void {
  const sid = event.sessionId;
  if (!sid) return;
  const { source, role, event: inner } = event.data;
  const state = store.getState();
  const isActiveView =
    sid === state.agentSessionId &&
    (event.projectPath === undefined ||
      sameProjectPath(event.projectPath, state.currentProject?.path));

  state.setAgentRunState(sid, {
    phase: 'running',
    sessionRole: 'child',
    activity: `${source}:${role}`,
    ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
  });
  const entryProjectPath = event.projectPath ?? getSessionProject(sid);
  if (entryProjectPath !== undefined) {
    upsertBgTaskEntry(store, {
      childSessionId: sid,
      role,
      status: 'running',
      projectPath: entryProjectPath,
    });
  }

  if (inner.type === 'model_retry') {
    setSessionModelRetry(store, sid, inner.data);
    noteSessionRunActivity(sid);
    return;
  }
  if (inner.type === 'delta') {
    clearSessionModelRetry(store, sid);
    noteSessionRunActivity(sid);
    const prev = sessionDeltaActivity.get(sid);
    sessionDeltaActivity.set(sid, { count: (prev?.count ?? 0) + 1, lastAt: Date.now() });
  }
  if (inner.type === 'assistant' || inner.type === 'tool') {
    clearSessionModelRetry(store, sid);
    noteSessionRunActivity(sid);
  }
  if (inner.type === 'assistant' && (inner.data.content ?? '').trim().length > 0)
    clearToolPhaseForSession(store, sid);
  if (
    inner.type === 'delta' &&
    inner.data.channel === 'text' &&
    inner.data.delta.trim().length > 0
  ) {
    clearToolPhaseForSession(store, sid);
  }
  if (!isActiveView) return;

  switch (inner.type) {
    case 'assistant':
      settleStreamPlaceholder(store, sid, {
        id: inner.data.id,
        ...(inner.data.nativeEntryId !== undefined
          ? { nativeEntryId: inner.data.nativeEntryId }
          : {}),
        ...(inner.data.turnRequestId !== undefined
          ? { turnRequestId: inner.data.turnRequestId }
          : {}),
        role: 'assistant',
        content: inner.data.content ?? '',
        toolCalls: inner.data.toolCalls as AgentMessage['toolCalls'],
        ...(inner.data.generatedBy !== undefined ? { generatedBy: inner.data.generatedBy } : {}),
        ...(inner.data.reasoning !== undefined ? { reasoning: inner.data.reasoning } : {}),
        createdAt: Date.now(),
      });
      return;
    case 'tool':
      handleToolEvent(store, sid, true, { type: 'tool', data: inner.data });
      return;
    case 'delta':
      bufferStreamDelta(
        store,
        sid,
        inner.data.messageId,
        inner.data.channel,
        inner.data.delta,
        inner.data.toolName,
      );
      return;
    case 'started':
      return;
    case 'model-fallback': {
      if (store.getState().modelFallbackNotices === undefined) return;
      const notice: ModelFallbackNotice = {
        id: randomUUID(),
        from: inner.data.from,
        to: inner.data.to,
        reason: inner.data.reason,
        attempt: inner.data.attempt,
        at: Date.now(),
        scopeLabel: role,
      };
      writeState(store, (s) => ({
        modelFallbackNotices: {
          ...(s.modelFallbackNotices ?? {}),
          [sid]: [...(s.modelFallbackNotices?.[sid] ?? []), notice].slice(
            -MODEL_FALLBACK_NOTICE_CAP,
          ),
        },
      }));
      return;
    }
    case 'model-selected': {
      if (store.getState().modelSelectionNotices === undefined) return;
      const notice: ModelSelectionNotice = {
        id: randomUUID(),
        keyId: inner.data.keyId,
        modelId: inner.data.modelId,
        ...(inner.data.sceneTag !== undefined ? { sceneTag: inner.data.sceneTag } : {}),
        at: Date.now(),
        scopeLabel: role,
        childSessionId: sid,
      };
      writeState(store, (s) => ({
        modelSelectionNotices: {
          ...(s.modelSelectionNotices ?? {}),
          [sid]: [...(s.modelSelectionNotices?.[sid] ?? []), notice].slice(
            -MODEL_SELECTION_NOTICE_CAP,
          ),
        },
      }));
      return;
    }
  }
}

/** Enrich only the same settled message's missing facts; a late fetch must not rewrite a newer live route/content. */
function mergeCommittedProvenance(
  current: AgentMessage,
  committed: AgentMessage | undefined,
): AgentMessage {
  if (
    !committed ||
    current.role !== 'assistant' ||
    committed.role !== current.role ||
    current.id !== committed.id ||
    current.streaming === true ||
    current.content !== committed.content ||
    (current.nativeEntryId !== undefined &&
      committed.nativeEntryId !== undefined &&
      current.nativeEntryId !== committed.nativeEntryId)
  )
    return current;
  const known = current.generatedBy;
  const nativeEntryId =
    current.nativeEntryId === undefined &&
    typeof committed.nativeEntryId === 'string' &&
    committed.nativeEntryId.trim()
      ? committed.nativeEntryId
      : undefined;
  const turnRequestId =
    current.turnRequestId === undefined &&
    typeof committed.turnRequestId === 'string' &&
    committed.turnRequestId.trim()
      ? committed.turnRequestId
      : undefined;
  const anchored =
    nativeEntryId || turnRequestId
      ? {
          ...current,
          ...(nativeEntryId ? { nativeEntryId } : {}),
          ...(turnRequestId ? { turnRequestId } : {}),
        }
      : current;
  if (!committed.generatedBy) return anchored;
  if (!known) return { ...anchored, generatedBy: committed.generatedBy };
  if (
    known.keyId !== committed.generatedBy.keyId ||
    known.modelId !== committed.generatedBy.modelId
  )
    return current;
  const reportedModelIds =
    !known.reportedModelIds?.length && committed.generatedBy.reportedModelIds?.length
      ? committed.generatedBy.reportedModelIds
      : undefined;
  const fallbackFrom =
    !known.fallbackFrom?.length && committed.generatedBy.fallbackFrom?.length
      ? committed.generatedBy.fallbackFrom
      : undefined;
  if (!reportedModelIds && !fallbackFrom) return anchored;
  return {
    ...anchored,
    generatedBy: {
      ...known,
      ...(reportedModelIds ? { reportedModelIds } : {}),
      ...(fallbackFrom ? { fallbackFrom } : {}),
    },
  };
}

/** Human waits can happen before done; read committed facts without altering the question or run state. */
function refreshWaitingMessageFacts<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  sessionId: string,
  projectPath: string | undefined,
): void {
  if (
    !store
      .getState()
      .agentMessages.some(
        (message) =>
          message.role === 'assistant' &&
          message.streaming !== true &&
          (message.generatedBy === undefined || message.nativeEntryId === undefined),
      )
  )
    return;
  void fetchAgentSession(sessionId, projectPath)
    .then((session) => {
      const current = store.getState();
      if (
        !session ||
        session.id !== sessionId ||
        current.agentSessionId !== sessionId ||
        !sameProjectPath(current.currentProject?.path, projectPath)
      )
        return;
      const committedById = new Map(session.messages.map((message) => [message.id, message]));
      const enriched = current.agentMessages.map((message) =>
        mergeCommittedProvenance(message, committedById.get(message.id)),
      );
      if (enriched.some((message, index) => message !== current.agentMessages[index]))
        writeState(store, { agentMessages: enriched });
    })
    .catch(() => {
      /* The wait remains usable and missing provenance stays unknown when its read fails. */
    });
}

/** Synchronizes active leader run flags when a main-process wakeup or in-flight event arrives. */
function markActiveLeaderRunRunning<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  sid: string,
  isActiveView: boolean,
  projectPath: string | undefined,
  sessionRole?: 'primary' | 'child' | 'fork',
  allowFromAborted = false,
): void {
  if (!isActiveView || sessionRole === 'child') return;
  const current = store.getState();
  if ((current.pendingQuestionsBySession?.[sid]?.length ?? 0) > 0) return;
  if (!allowFromAborted && current.runOutcomeBySession?.[sid] === 'aborted') return;
  if (current.agentRunStates[sid]?.phase !== 'running') {
    current.setAgentRunState(sid, {
      phase: 'running',
      ...(projectPath !== undefined ? { projectPath } : {}),
    });
  }
  const needsStatusSync =
    current.agentSessionStatus !== undefined && current.agentSessionStatus !== 'running';
  if (!current.activeSessionRunning || needsStatusSync) {
    writeState(store, (s) => ({
      ...(s.activeSessionRunning ? {} : { activeSessionRunning: true }),
      ...(s.agentSessionStatus !== undefined && s.agentSessionStatus !== 'running'
        ? { agentSessionStatus: 'running' }
        : {}),
    }));
  }
}

/** Synchronous single-event dispatcher (exported for direct test invocation). */
export function handleAgentStreamEvent<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  event: AgentStreamWireEvent,
): void {
  if (event.type === 'runtime_incident_card') {
    handleRuntimeIncidentCardEvent(store, event);
    return;
  }
  const sid = event.sessionId;
  if (!sid) return;
  if (deletedSessionIds.has(sid)) return;
  const chainEvent =
    event.type.startsWith('chain-') ||
    (event.type === 'model-fallback' && event.data.nodeId !== undefined);
  if (chainEvent) {
    const owner = getSessionProject(sid);
    if (
      event.sessionRole === 'child' ||
      (owner !== undefined &&
        event.projectPath !== undefined &&
        !sameProjectPath(owner, event.projectPath))
    )
      return;
  }
  if (event.type === 'chain-model-selected') {
    if (!event.projectPath || !isChainModelSelectedData(event.data)) return;
  }
  if (event.projectPath !== undefined) rememberSessionProject(sid, event.projectPath);

  const state = store.getState();
  const isActiveView =
    sid === state.agentSessionId &&
    (event.projectPath === undefined ||
      sameProjectPath(event.projectPath, state.currentProject?.path));

  if (event.type === 'model_retry' || event.type === 'run_phase') {
    const cur = store.getState();
    const runPhase = cur.agentRunStates[sid]?.phase;
    const outcome = cur.runOutcomeBySession?.[sid];
    if (
      runPhase === 'error' ||
      outcome === 'error' ||
      outcome === 'aborted' ||
      (outcome === 'ok' && runPhase !== 'running')
    )
      return;
    if (runPhase !== 'running')
      state.setAgentRunState(sid, {
        phase: 'running',
        ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
      });
    markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
    if (event.type === 'model_retry') {
      setSessionModelRetry(store, sid, event.data);
      noteSessionRunActivity(sid, {
        ensureActive: true,
        phaseFallback: { phase: 'retrying', startedAtMs: Date.now() },
      });
    } else {
      recordSessionRunPhase(sid, event.data);
    }
    return;
  }
  if (
    event.type === 'delta' ||
    event.type === 'assistant' ||
    event.type === 'tool' ||
    event.type === 'done' ||
    event.type === 'error' ||
    event.type === 'question_pending'
  )
    clearSessionModelRetry(store, sid);
  switch (event.type) {
    case 'run-started': {
      if (event.sessionRole === 'child') return;
      const cur = store.getState();
      if (cur.agentRunStates[sid]?.phase !== 'running') {
        cur.setAgentRunState(sid, {
          phase: 'running',
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
      }
      const hasOutcome = Boolean(cur.runOutcomeBySession && sid in cur.runOutcomeBySession);
      const hasUnread = Boolean(cur.unreadReplyBySession && sid in cur.unreadReplyBySession);
      const shouldClearError = isActiveView && cur.agentError !== null;
      const runProj = event.projectPath ?? (isActiveView ? cur.currentProject?.path : undefined);
      const runStartOpts = { includeUnscoped: isActiveView };
      const shouldClearIncidents =
        omitSessionChatIncidentCards(cur.runtimeIncidentCards, sid, runProj, runStartOpts) !==
        cur.runtimeIncidentCards;
      if (hasUnread) {
        if (typeof cur.clearSessionUnread === 'function') cur.clearSessionUnread(sid);
        else {
          writeState(store, (s) => ({
            unreadReplyBySession: omitUnreadReply(s.unreadReplyBySession ?? {}, sid),
          }));
        }
      }
      if (hasOutcome || shouldClearError || shouldClearIncidents) {
        writeState(store, (s) => {
          const patch: Partial<AgentDispatchState> = {};
          if (s.runOutcomeBySession && sid in s.runOutcomeBySession) {
            const nextOutcome = { ...s.runOutcomeBySession };
            delete nextOutcome[sid];
            patch.runOutcomeBySession = nextOutcome;
          }
          if (isActiveView && s.agentError !== null) patch.agentError = null;
          const p = event.projectPath ?? (isActiveView ? s.currentProject?.path : undefined);
          const nextInc = omitSessionChatIncidentCards(
            s.runtimeIncidentCards,
            sid,
            p,
            runStartOpts,
          );
          if (nextInc !== s.runtimeIncidentCards) patch.runtimeIncidentCards = nextInc;
          return patch;
        });
      }
      beginSessionRunPhase(sid, { reset: !(cur.activeSessionRunning && isActiveView) });
      markActiveLeaderRunRunning(
        store,
        sid,
        isActiveView,
        event.projectPath,
        event.sessionRole,
        true,
      );
      return;
    }
    case 'chain-model-selected': {
      applyChainModelSelected(
        store,
        sid,
        event.data,
        modelDisplayName(state.modelConfig, event.data.modelRef),
      );
      anchorChainRun(store, sid, event.projectPath);
      return;
    }
    case 'assistant': {
      noteSessionRunActivity(sid, {
        firstDelta: (event.data.content ?? '').length > 0,
        clearPhase: true,
      });
      if (event.data.usage || event.data.timing)
        recordCalibratedTurnSpeed(sid, event.data.usage, event.data.timing);
      if ((event.data.content ?? '').trim().length > 0) clearToolPhaseForSession(store, sid);
      if (!isActiveView) return;
      settleStreamPlaceholder(store, sid, {
        id: event.data.id,
        ...(event.data.nativeEntryId !== undefined
          ? { nativeEntryId: event.data.nativeEntryId }
          : {}),
        ...(event.data.turnRequestId !== undefined
          ? { turnRequestId: event.data.turnRequestId }
          : {}),
        role: 'assistant',
        content: event.data.content,
        toolCalls: event.data.toolCalls as AgentMessage['toolCalls'],
        ...(event.data.generatedBy !== undefined ? { generatedBy: event.data.generatedBy } : {}),
        ...(event.data.kind ? { kind: event.data.kind } : {}),
        ...(event.data.reasoning !== undefined ? { reasoning: event.data.reasoning } : {}),
        ...(event.data.batchId !== undefined ? { batchId: event.data.batchId } : {}),
        ...(event.data.batchKind !== undefined ? { batchKind: event.data.batchKind } : {}),
        ...(event.data.usage !== undefined ? { usage: event.data.usage } : {}),
        ...(event.data.timing !== undefined ? { timing: event.data.timing } : {}),
        createdAt: Date.now(),
      });
      return;
    }
    case 'tool': {
      deltaRunPhaseVerifiedSessions.delete(sid);
      noteSessionRunActivity(sid, { clearPhase: true });
      markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
      handleToolEvent(store, sid, isActiveView, event);
      return;
    }
    case 'stream_replaced':
    case 'turn_rollback':
      handleRefusalStreamEvent(store, sid, isActiveView, event);
      return;
    case 'confirm_required': {
      const diagnostic = translate(
        state.resolvedLocale ?? 'zh-CN',
        'workbench.legacyApprovalStopped',
      );
      state.setAgentRunState(sid, {
        phase: 'running',
        ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
      });
      const pendingRun = store.getState().agentRunStates[sid];
      if (isActiveView) writeState(store, { activeSessionRunning: true, agentError: diagnostic });
      if (state.runOutcomeBySession !== undefined)
        writeState(store, (s) => ({
          runOutcomeBySession: { ...(s.runOutcomeBySession ?? {}), [sid]: 'error' },
        }));
      useToastStore.getState().showToast(diagnostic, 'warning', 7000);
      void (async () => {
        const stopped = await abortAgentRun(sid);
        if (
          !stopped ||
          isSessionDeleted(sid) ||
          store.getState().agentRunStates[sid] !== pendingRun
        )
          return;
        store.getState().setAgentRunState(sid, { phase: 'idle', activity: undefined });
        const cur = store.getState();
        if (
          cur.agentSessionId === sid &&
          sameProjectPath(cur.currentProject?.path, event.projectPath ?? getSessionProject(sid))
        ) {
          writeState(store, { activeSessionRunning: false });
        }
      })().catch(() => {});
      return;
    }
    case 'question_pending': {
      // Hold activeSessionRunning false while waiting for author choice; keep background run phase running.
      if (
        state.upsertPendingQuestion === undefined ||
        state.pendingQuestionsBySession === undefined
      )
        return;
      state.upsertPendingQuestion(sid, {
        questionId: event.data.questionId,
        question: event.data.question,
        ...(event.data.readContextChoices !== undefined
          ? { readContextChoices: event.data.readContextChoices }
          : {}),
        ...(event.data.ordinalDomains !== undefined
          ? { ordinalDomains: event.data.ordinalDomains }
          : {}),
        ...(event.data.readContextQuestion !== undefined
          ? { readContextQuestion: event.data.readContextQuestion }
          : {}),
        ...(event.data.candidates !== undefined ? { candidates: event.data.candidates } : {}),
        ...(event.data.discussionPlan !== undefined
          ? { discussionPlan: event.data.discussionPlan }
          : {}),
        createdAt: Date.now(),
      });
      endSessionRunPhase(sid);
      if (isActiveView) {
        writeState(store, { activeSessionRunning: false });
        refreshWaitingMessageFacts(store, sid, state.currentProject?.path);
      } else
        state.setAgentRunState(sid, {
          phase: 'running',
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
      return;
    }
    case 'question_resolved': {
      state.removePendingQuestion?.(sid, event.data.questionId);
      return;
    }
    case 'child': {
      const { source, role, depth, sessionId: childSessionId, event: inner } = event.data;
      const tag = childTagPrefix({ source, role, depth });
      if (event.sessionRole === 'child') {
        handleBgChildLaneEvent(store, event);
        return;
      }
      if (!childTagSessionIds.has(tag)) childTagSessionIds.set(tag, childSessionId);
      if (inner.type === 'tool') {
        handleToolEvent(
          store,
          sid,
          isActiveView,
          { type: 'tool', data: inner.data },
          {
            tag,
            ...(source === 'subagent'
              ? { childSource: { parentSessionId: sid, childSessionId, role, depth } }
              : {}),
          },
        );
      }
      if (!isActiveView) {
        state.setAgentRunState(sid, {
          phase: 'running',
          activity: `${source}:${role}`,
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
        return;
      }
      childGroupLastEventAt.set(tag, Date.now());
      noteSessionRunActivity(sid);
      markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
      if (inner.type === 'model_retry') {
        setSessionModelRetry(store, sid, inner.data);
        return;
      }
      if (inner.type === 'assistant' || inner.type === 'tool' || inner.type === 'delta')
        clearSessionModelRetry(store, sid);
      if (inner.type === 'assistant') {
        discardChildStartedPlaceholder(store, sid, childSessionId);
        settleStreamPlaceholder(store, sid, {
          id: inner.data.id,
          ...(inner.data.nativeEntryId !== undefined
            ? { nativeEntryId: inner.data.nativeEntryId }
            : {}),
          ...(inner.data.turnRequestId !== undefined
            ? { turnRequestId: inner.data.turnRequestId }
            : {}),
          role: 'assistant',
          content: `${tag} ${inner.data.content ?? ''}`.trimEnd(),
          ...(source === 'subagent'
            ? { childSource: { parentSessionId: sid, childSessionId, role, depth } }
            : {}),
          toolCalls: inner.data.toolCalls as AgentMessage['toolCalls'],
          ...(inner.data.generatedBy !== undefined ? { generatedBy: inner.data.generatedBy } : {}),
          ...(inner.data.reasoning !== undefined ? { reasoning: inner.data.reasoning } : {}),
          createdAt: Date.now(),
        });
      } else if (inner.type === 'tool') {
        // Already recorded above; do not duplicate the grouped factual message.
      } else if (inner.type === 'delta') {
        bufferChildStreamDelta(
          store,
          sid,
          { childSessionId, source, role, depth },
          inner.data.messageId,
          inner.data.channel,
          inner.data.delta,
          inner.data.toolName,
        );
      } else if (inner.type === 'started') {
        ensureChildStartedPlaceholder(store, sid, { childSessionId, source, role, depth });
      } else if (inner.type === 'model-fallback') {
        if (store.getState().modelFallbackNotices === undefined) return;
        const notice: ModelFallbackNotice = {
          id: randomUUID(),
          from: inner.data.from,
          to: inner.data.to,
          reason: inner.data.reason,
          attempt: inner.data.attempt,
          at: Date.now(),
          scopeLabel: role,
        };
        writeState(store, (s) => ({
          modelFallbackNotices: {
            ...(s.modelFallbackNotices ?? {}),
            [sid]: [...(s.modelFallbackNotices?.[sid] ?? []), notice].slice(
              -MODEL_FALLBACK_NOTICE_CAP,
            ),
          },
        }));
      } else if (inner.type === 'model-selected') {
        if (store.getState().modelSelectionNotices === undefined) return;
        const notice: ModelSelectionNotice = {
          id: randomUUID(),
          keyId: inner.data.keyId,
          modelId: inner.data.modelId,
          ...(inner.data.sceneTag !== undefined ? { sceneTag: inner.data.sceneTag } : {}),
          at: Date.now(),
          scopeLabel: role,
          childSessionId,
        };
        writeState(store, (s) => ({
          modelSelectionNotices: {
            ...(s.modelSelectionNotices ?? {}),
            [sid]: [...(s.modelSelectionNotices?.[sid] ?? []), notice].slice(
              -MODEL_SELECTION_NOTICE_CAP,
            ),
          },
        }));
      }
      return;
    }
    case 'delta':
    case 'chain-delta': {
      const prev = sessionDeltaActivity.get(sid);
      sessionDeltaActivity.set(sid, { count: (prev?.count ?? 0) + 1, lastAt: Date.now() });
      if (event.type === 'delta') {
        const isTextOrReasoning =
          event.data.channel === 'text' || event.data.channel === 'reasoning';
        const verified = deltaRunPhaseVerifiedSessions.has(sid);
        if (
          verified &&
          isTextOrReasoning &&
          isActiveView &&
          store.getState().runOutcomeBySession?.[sid] !== 'aborted'
        ) {
          noteSessionRunActivity(sid, {
            ensureActive: true,
            firstDelta: event.data.delta.length > 0,
          });
          bufferStreamDelta(
            store,
            sid,
            event.data.messageId,
            event.data.channel,
            event.data.delta,
            event.data.toolName,
          );
          return;
        }
        const curState = store.getState();
        const abortedLeaderDelta = curState.runOutcomeBySession?.[sid] === 'aborted';
        if (!abortedLeaderDelta && curState.agentRunStates[sid]?.phase !== 'running') {
          curState.setAgentRunState(sid, {
            phase: 'running',
            ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
          });
        }
        if (!abortedLeaderDelta) {
          noteSessionRunActivity(sid, {
            ensureActive: true,
            firstDelta: isTextOrReasoning && event.data.delta.length > 0,
          });
        }
        markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
        if (event.data.channel === 'text' && event.data.delta.trim().length > 0) {
          clearToolPhaseForSession(store, sid);
          if (!abortedLeaderDelta) deltaRunPhaseVerifiedSessions.add(sid);
        }
        if (isActiveView) {
          bufferStreamDelta(
            store,
            sid,
            event.data.messageId,
            event.data.channel,
            event.data.delta,
            event.data.toolName,
          );
        }
        return;
      }
      const curState = store.getState();
      if (curState.agentRunStates[sid]?.phase !== 'running') {
        curState.setAgentRunState(sid, {
          phase: 'running',
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
      }
      anchorChainRun(store, sid, event.projectPath);
      applyTimelineChainDelta(store, sid, event.data);
      applyChainDelta(store, sid, event.data);
      return;
    }
    case 'model-fallback': {
      const data = event.data;
      const curFallbackState = store.getState();
      const abortedLeaderFallback =
        data.nodeId === undefined && curFallbackState.runOutcomeBySession?.[sid] === 'aborted';
      if (!abortedLeaderFallback && curFallbackState.agentRunStates[sid]?.phase !== 'running') {
        curFallbackState.setAgentRunState(sid, {
          phase: 'running',
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
      }
      const { nodeId } = data;
      if (nodeId !== undefined) {
        anchorChainRun(store, sid, event.projectPath);
        applyChainModelFallback(
          store,
          sid,
          { ...data, nodeId },
          modelDisplayName(state.modelConfig, data.from),
        );
      } else {
        markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
        if (store.getState().activeModelBySession !== undefined) {
          writeState(store, (s) => ({
            activeModelBySession: { ...(s.activeModelBySession ?? {}), [sid]: data.to },
          }));
        }
      }
      if (store.getState().modelFallbackNotices === undefined) return;
      const notice: ModelFallbackNotice = {
        id: randomUUID(),
        from: data.from,
        to: data.to,
        reason: data.reason,
        attempt: data.attempt,
        at: Date.now(),
        ...(nodeId !== undefined ? { scopeLabel: chainNodeLabel(nodeId) } : {}),
      };
      writeState(store, (s) => ({
        modelFallbackNotices: {
          ...(s.modelFallbackNotices ?? {}),
          [sid]: [...(s.modelFallbackNotices?.[sid] ?? []), notice].slice(
            -MODEL_FALLBACK_NOTICE_CAP,
          ),
        },
      }));
      return;
    }
    case 'chain-node-done': {
      anchorChainRun(store, sid, event.projectPath);
      applyTimelineNodeDone(store, sid, event.data);
      if (event.data.nodeId === CHAIN_RUN_SENTINEL_NODE_ID) {
        const status = event.data.status;
        const settle: 'idle' | 'error' =
          status === 'completed' ||
          status === 'paused' ||
          status === 'aborted' ||
          status === 'auto_revise_pending'
            ? 'idle'
            : 'error';
        store.getState().setAgentRunState(sid, {
          phase: settle,
          activity: undefined,
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
        applyChainNodeDone(store, sid, event.data);
        return;
      }
      store.getState().setAgentRunState(sid, {
        phase: 'running',
        activity: event.data.nodeId,
        ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
      });
      applyChainNodeDone(store, sid, event.data);
      return;
    }
    case 'compaction': {
      const { compactedCount } = event.data;
      if (compactedCount === 0) {
        state.setAgentRunState(sid, {
          phase: 'running',
          activity: 'compaction',
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
        markActiveLeaderRunRunning(store, sid, isActiveView, event.projectPath, event.sessionRole);
        if (isActiveView)
          bufferStreamDelta(
            store,
            sid,
            `pi-compaction-live-${sid}`,
            'tool',
            '',
            translate(state.resolvedLocale ?? 'zh-CN', 'agent.compactContext'),
          );
        return;
      }
      const wasInRunCompaction = store.getState().agentRunStates[sid]?.activity === 'compaction';
      if (wasInRunCompaction) {
        state.setAgentRunState(sid, {
          phase: 'running',
          activity: undefined,
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
        if (compactedCount > 0) {
          markActiveLeaderRunRunning(
            store,
            sid,
            isActiveView,
            event.projectPath,
            event.sessionRole,
          );
        }
      }
      purgeSessionStreams(store, sid);
      if (compactedCount > 0 && isActiveView)
        useToastStore
          .getState()
          .showToast(`上下文已自动压缩，压缩了 ${compactedCount} 条历史消息`, 'info', 3000);
      return;
    }
    case 'done': {
      deltaRunPhaseVerifiedSessions.delete(sid);
      endSessionRunPhase(sid);
      clearToolPhaseForSession(store, sid);
      const rawDoneStatus = (event.data as { status?: unknown } | undefined)?.status;
      const doneStatus =
        typeof rawDoneStatus === 'string' ? rawDoneStatus.trim().toLowerCase() : '';
      const isAbortedDone =
        doneStatus === 'aborted' || doneStatus === 'cancelled' || doneStatus === 'canceled';
      const isErrorDone = doneStatus === 'error';
      const prevOutcome = store.getState().runOutcomeBySession?.[sid];
      if (store.getState().runOutcomeBySession !== undefined) {
        const nextOutcome = isAbortedDone
          ? 'aborted'
          : isErrorDone && prevOutcome !== 'aborted'
            ? 'error'
            : !isErrorDone && prevOutcome !== 'aborted' && prevOutcome !== 'error'
              ? 'ok'
              : null;
        if (nextOutcome) {
          writeState(store, (s) => ({
            runOutcomeBySession: { ...(s.runOutcomeBySession ?? {}), [sid]: nextOutcome },
          }));
        }
      }
      if (event.data.usage || event.data.timing)
        recordCalibratedTurnSpeed(sid, event.data.usage, event.data.timing);
      purgeSessionStreams(store, sid);
      // Skip chain abort fallback while an explicit chapter-review resume IPC is in flight for this session.
      const resumeProbe = store.getState() as AgentDispatchState & {
        reviewResumingBySession?: Record<string, boolean | undefined>;
        pausedReviewBySession?: Record<string, unknown>;
        escalateFindingsBySession?: Record<string, unknown>;
      };
      const resumeInFlight =
        (resumeProbe.reviewResumingBySession?.[sid] ?? isChapterReviewResuming(sid)) === true &&
        (Boolean(resumeProbe.pausedReviewBySession?.[sid] ?? hasPausedChapterReview(sid)) ||
          resumeProbe.escalateFindingsBySession?.[sid] !== undefined ||
          resumeProbe.chainRunBySession?.[sid]?.resumable === true);
      if (!resumeInFlight) {
        finalizeChainRun(store, sid, 'aborted');
        finalizeChainTimeline(store, sid);
        store.getState().setAgentRunState(sid, { phase: 'idle', activity: undefined });
      }
      if (!isActiveView) {
        if (
          !resumeInFlight &&
          !isAbortedDone &&
          !isErrorDone &&
          prevOutcome !== 'aborted' &&
          prevOutcome !== 'error'
        ) {
          notifyBackgroundMainSession(store, {
            sessionId: sid,
            kind: 'done',
            sessionRole: event.sessionRole,
            projectPath: event.projectPath,
          });
        }
        return;
      }
      const isOkDone =
        !isAbortedDone && !isErrorDone && prevOutcome !== 'aborted' && prevOutcome !== 'error';
      writeState(store, (s) => {
        const nextInc = isOkDone
          ? omitSessionChatIncidentCards(
              s.runtimeIncidentCards,
              sid,
              event.projectPath ?? s.currentProject?.path,
            )
          : s.runtimeIncidentCards;
        return {
          activeSessionRunning: false,
          ...(s.agentSessionStatus !== undefined
            ? {
                agentSessionStatus:
                  s.runOutcomeBySession?.[sid] === 'aborted' ? 'aborted' : 'completed',
              }
            : {}),
          ...(nextInc !== s.runtimeIncidentCards ? { runtimeIncidentCards: nextInc } : {}),
        };
      });
      // Reconcile persisted messages for active view on done.
      const projectPath = store.getState().currentProject?.path;
      void fetchAgentSession(sid, projectPath).then((session) => {
        if (!session || session.id !== sid) return;
        const current = store.getState();
        if (current.agentSessionId !== sid) return;
        if (!sameProjectPath(current.currentProject?.path, projectPath)) return;
        if (session.sessionRole !== 'child') {
          const restored = hydrateChainModelHistory(
            store,
            sid,
            session.messages,
            current.modelConfig,
          );
          const projected =
            projectPath !== undefined &&
            hydrateChainModelProjection(
              store,
              sid,
              projectPath,
              session.chainModelHistory,
              current.modelConfig,
            );
          if (restored || projected) anchorChainRun(store, sid, projectPath);
        }
        if (session.messages.length > current.agentMessages.length) {
          writeState(store, { agentMessages: session.messages });
          return;
        }
        // A terminal event can precede native metadata projection without adding a new message.
        const committedById = new Map(session.messages.map((message) => [message.id, message]));
        const enriched = current.agentMessages.map((message) =>
          mergeCommittedProvenance(message, committedById.get(message.id)),
        );
        if (enriched.some((message, index) => message !== current.agentMessages[index])) {
          writeState(store, { agentMessages: enriched });
        }
      });
      return;
    }
    case 'error': {
      deltaRunPhaseVerifiedSessions.delete(sid);
      endSessionRunPhase(sid);
      clearToolPhaseForSession(store, sid);
      const wasAborted = store.getState().runOutcomeBySession?.[sid] === 'aborted';
      if (store.getState().runOutcomeBySession !== undefined && !wasAborted) {
        writeState(store, (s) => ({
          runOutcomeBySession: { ...(s.runOutcomeBySession ?? {}), [sid]: 'error' },
        }));
      }
      purgeSessionStreams(store, sid);
      finalizeChainRun(store, sid, 'error');
      finalizeChainTimeline(store, sid);
      store.getState().setAgentRunState(sid, { phase: 'error', activity: undefined });
      const errorMessage = event.data?.message ?? (event as { error?: string }).error ?? '';
      const consentAsk = parseBridgeConsentError(errorMessage);
      if (consentAsk !== null && consentAsk.state !== 'declined') {
        useAgyBridgeStore.getState().openAsk({
          ...(consentAsk.protocol === undefined ? {} : { protocol: consentAsk.protocol }),
          state: consentAsk.state,
          conflicts: consentAsk.conflicts,
        });
      }
      if (!isActiveView) {
        if (!wasAborted) {
          notifyBackgroundMainSession(store, {
            sessionId: sid,
            kind: 'error',
            sessionRole: event.sessionRole,
            projectPath: event.projectPath,
          });
        }
        return;
      }
      const nextAgentError =
        consentAsk === null
          ? errorMessage
          : consentAsk.state === 'conflict'
            ? 'agent.bridgeConsentConflict'
            : consentAsk.state === 'declined'
              ? 'agent.bridgeConsentDeclined'
              : 'agent.bridgeConsentNeeded';
      writeState(store, (s) => ({
        agentError: nextAgentError,
        activeSessionRunning: false,
        ...(s.agentSessionStatus !== undefined ? { agentSessionStatus: 'error' } : {}),
      }));
      return;
    }
    case 'bridge-notice': {
      if (store.getState().bridgeNoticesBySession === undefined) return;
      const at = Date.now();
      writeState(store, (s) => {
        const prev = s.bridgeNoticesBySession?.[sid] ?? [];
        const last = prev[prev.length - 1];
        if (
          last !== undefined &&
          last.notice === event.data.notice &&
          last.toolName === event.data.toolName
        ) {
          return {
            bridgeNoticesBySession: {
              ...(s.bridgeNoticesBySession ?? {}),
              [sid]: [...prev.slice(0, -1), { ...last, count: (last.count ?? 1) + 1, at }],
            },
          };
        }
        const notice: BridgeNotice = {
          id: randomUUID(),
          notice: event.data.notice,
          ...(event.data.toolName !== undefined ? { toolName: event.data.toolName } : {}),
          at,
        };
        return {
          bridgeNoticesBySession: {
            ...(s.bridgeNoticesBySession ?? {}),
            [sid]: [...prev, notice].slice(-BRIDGE_NOTICE_CAP),
          },
        };
      });
      return;
    }
    case 'context-usage': {
      const state0 = store.getState();
      if (state0.contextUsageBySession === undefined) return;
      const { usedTokens, windowTokens, redlinePercent } = event.data;
      const prev = state0.contextUsageBySession[sid];
      if (
        prev &&
        prev.usedTokens === usedTokens &&
        prev.windowTokens === windowTokens &&
        prev.redlinePercent === redlinePercent
      )
        return;
      writeState(store, (s) => ({
        contextUsageBySession: {
          ...(s.contextUsageBySession ?? {}),
          [sid]: { usedTokens, windowTokens, redlinePercent, updatedAt: Date.now() },
        },
      }));
      return;
    }
    case 'chain-node-artifact': {
      applyChainRunBoundary(store, sid, event.data.runId);
      anchorChainRun(store, sid, event.projectPath);
      applyTimelineArtifact(store, sid, event.data);
      return;
    }
    case 'chain-tool': {
      applyChainRunBoundary(store, sid, event.data.runId);
      anchorChainRun(store, sid, event.projectPath);
      applyTimelineTool(store, sid, event.data);
      return;
    }
    case 'bg-update':
    case 'bg:task': {
      const data = event.data;
      if (deletedSessionIds.has(data.childSessionId)) return;
      const digest =
        'digest' in data && typeof data.digest === 'string'
          ? data.digest
          : 'promptDigest' in data && typeof data.promptDigest === 'string'
            ? data.promptDigest
            : undefined;
      upsertBgTaskEntry(store, {
        childSessionId: data.childSessionId,
        taskId: data.taskId,
        ...('parentSessionId' in data && typeof data.parentSessionId === 'string'
          ? { parentSessionId: data.parentSessionId }
          : { parentSessionId: sid }),
        role: data.role,
        status: data.status,
        ...(data.notify ? { notify: data.notify } : {}),
        ...(digest !== undefined ? { digest } : {}),
        ...(typeof data.startedAt === 'number' ? { startedAt: data.startedAt } : {}),
        ...(data.error !== undefined ? { error: data.error } : {}),
        ...(data.resumedBy === 'author' || data.resumedBy === 'leader'
          ? { resumedBy: data.resumedBy }
          : {}),
        ...(typeof data.autoResumeCount === 'number'
          ? { autoResumeCount: data.autoResumeCount }
          : {}),
        ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
      });
      if (data.status === 'running') {
        store.getState().setAgentRunState(data.childSessionId, {
          phase: 'running',
          sessionRole: 'child',
          activity: `subagent:${data.role}`,
          ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
        });
        return;
      }
      store.getState().setAgentRunState(data.childSessionId, {
        phase: data.status === 'failed' ? 'error' : 'idle',
        activity: undefined,
        ...(event.projectPath !== undefined ? { projectPath: event.projectPath } : {}),
      });
      purgeSessionStreams(store, data.childSessionId);
      endSessionRunPhase(data.childSessionId);
      clearToolPhaseForSession(store, data.childSessionId);
      if (data.notify === 'toast' && (data.status === 'completed' || data.status === 'failed')) {
        const locale = store.getState().resolvedLocale ?? 'zh-CN';
        useToastStore
          .getState()
          .showToast(
            translate(
              locale,
              data.status === 'completed'
                ? 'agent.bgTaskCompletedToast'
                : 'agent.bgTaskFailedToast',
              { role: roleLabel(data.role, (key) => translate(locale, key)) },
            ),
            data.status === 'failed' ? 'warning' : 'info',
            5000,
          );
      }
      return;
    }
    default:
      return;
  }
}

// ── tool 事件路由（从 agentSessionSlice send 回调整体迁来，按键控改写） ──

type ToolResultShape = {
  toolCallId?: string;
  toolName?: string;
  toolId?: string;
  output?: string;
  metadata?: unknown;
};

/** Exact child identity and presentation grouping; neither grants write authority. */
type ToolEventOrigin = {
  tag: string;
  childSource?: AgentMessage['childSource'];
};

function handleToolEvent<S extends AgentDispatchState>(
  store: AgentDispatchStore<S>,
  sid: string,
  isActiveView: boolean,
  event: AgentStreamWireEvent & { type: 'tool' },
  origin?: ToolEventOrigin,
): void {
  const results = event.data.results as ToolResultShape[];
  if (
    !origin &&
    event.sessionRole !== 'child' &&
    hydrateChainModelHistory(
      store,
      sid,
      [
        {
          id: event.data.id,
          role: 'tool',
          content: '',
          toolResults: results as AgentMessage['toolResults'],
          createdAt: Date.now(),
        },
      ],
      store.getState().modelConfig,
    )
  )
    anchorChainRun(store, sid, event.projectPath);

  for (const result of results) {
    type BgFields = Record<string, unknown>;
    const bgMeta = result.metadata as
      | (BgFields & { task?: BgFields; handle?: BgFields })
      | undefined;
    if (!bgMeta) continue;
    const pickBgStr = (k: 'taskId' | 'childSessionId' | 'role'): string | undefined =>
      typeof bgMeta[k] === 'string'
        ? bgMeta[k]
        : typeof bgMeta.task?.[k] === 'string'
          ? bgMeta.task[k]
          : typeof bgMeta.handle?.[k] === 'string'
            ? bgMeta.handle[k]
            : undefined;
    const taskId = pickBgStr('taskId');
    const childSessionId = pickBgStr('childSessionId');
    const status = bgMeta.status ?? bgMeta.task?.status ?? bgMeta.handle?.status;
    if (!taskId || !childSessionId || status !== 'running') continue;
    const projectPath = event.projectPath ?? getSessionProject(sid);
    if (projectPath === undefined) continue;
    const role = pickBgStr('role');
    const notify = bgMeta.notify ?? bgMeta.task?.notify;
    const rawResumedBy = bgMeta.resumedBy ?? bgMeta.task?.resumedBy;
    const isResumeTool = (result.toolName ?? result.toolId) === 'bg_task_resume';
    const resumedBy: 'author' | 'leader' | undefined =
      rawResumedBy === 'author' || rawResumedBy === 'leader'
        ? rawResumedBy
        : isResumeTool
          ? 'leader'
          : undefined;
    const rawAutoCount = bgMeta.autoResumeCount ?? bgMeta.task?.autoResumeCount;
    const autoResumeCount = typeof rawAutoCount === 'number' ? rawAutoCount : undefined;
    upsertBgTaskEntry(store, {
      childSessionId,
      taskId,
      ...(role !== undefined ? { role } : {}),
      parentSessionId: sid,
      status: 'running',
      notify: notify === 'wake' || notify === 'silent' ? notify : 'toast',
      ...(resumedBy !== undefined ? { resumedBy } : {}),
      ...(autoResumeCount !== undefined ? { autoResumeCount } : {}),
      projectPath,
    });
  }

  if (isActiveView) {
    const toolMsg: AgentMessage = {
      id: event.data.id,
      role: 'tool',
      content: origin?.tag ?? '',
      ...(origin?.childSource ? { childSource: origin.childSource } : {}),
      toolResults: event.data.results as AgentMessage['toolResults'],
      ...(event.data.batchId !== undefined ? { batchId: event.data.batchId } : {}),
      ...(event.data.batchKind !== undefined ? { batchKind: event.data.batchKind } : {}),
      createdAt: Date.now(),
    };
    writeState(store, (s) => ({
      agentMessages: [...s.agentMessages, toolMsg],
      toolPhase:
        s.toolPhase && s.toolPhase.sid === sid
          ? { ...s.toolPhase, count: s.toolPhase.count + 1, lastAt: Date.now() }
          : { sid, count: 1, firstAt: Date.now(), lastAt: Date.now() },
    }));
  }

  // Sync auto-applied genre_contract_update metadata and refresh unapplied worldConstitutionPatch proposals.
  const eventProject = event.projectPath ?? getSessionProject(sid);
  let shouldRefreshNativeProposals = false;
  for (const result of results) {
    const meta = result.metadata;
    if (!meta || typeof meta !== 'object') continue;
    const rec = meta as Record<string, unknown>;
    if (
      rec.applied === true ||
      (rec.worldConstitutionPatch && typeof rec.worldConstitutionPatch === 'object')
    ) {
      store.getState().applyGenreContractToolMetadata?.(rec, eventProject);
    }
    if (
      rec.worldConstitutionPatch &&
      typeof rec.worldConstitutionPatch === 'object' &&
      rec.applied !== true
    ) {
      shouldRefreshNativeProposals = true;
    }
  }
  if (
    shouldRefreshNativeProposals &&
    typeof window !== 'undefined' &&
    hasDesktopMethod('research', 'authorSessionPending')
  ) {
    void store.getState().restoreNativeAuthorProposals?.(sid);
  }
  // Legacy review/patch metadata stays factual; native drafts are read via host API.
}
