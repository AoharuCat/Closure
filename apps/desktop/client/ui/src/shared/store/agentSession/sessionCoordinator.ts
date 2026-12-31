import type { SessionTitleSource } from '@closure/shared-contracts';
import {
  coerceAuthoritativeSessionTrackScope,
  type SessionTrackScope,
} from '@closure/shared-contracts/renderer';
import { hasDesktopMethod, subscribeDesktopEvent } from '../../api/callDesktop';
import { clearChapterReviewSession } from '../domainActiveRunRegistry';
import { forgetSessionTrack } from '../agentEvents';
import { forgetSessionStreams } from '../agentStreamBuffer';
import { endSessionRunPhase } from '../agentRunPhaseTracker';
import { forgetChainRunBuffer } from '../chainStreamBuffer';
import { forgetChainTimeline } from '../chainTimeline';
import {
  normalizeProjectPathForCompare,
  sameProjectPath,
  showRunBusyToast,
} from '../projectRunBusy';
import {
  clearBackgroundToastThrottle,
  makeSessionInputDraftKey,
  omitSessionInputDraftsForSession,
  omitUnreadReply,
} from '../agentBackgroundUnread';
import { isSandboxShowcaseProject, omitPerRunSessionMaps } from '../agentSessionHelpers';
import type {
  AgentSessionCoordinator,
  AgentSessionDeps,
  AgentSessionGet,
  AgentSessionSet,
  InitialAgentPrefs,
} from './types';

export function createSessionCoordinator(
  set: AgentSessionSet,
  get: AgentSessionGet,
  initial: InitialAgentPrefs,
): AgentSessionCoordinator {
  const coord: AgentSessionCoordinator = {
    set,
    get,
    initial,
    projectEpoch: 0,
    lastResetProjectKey: '',
    pendingSessionTitles: new Map(),
    sessionRunGeneration: new Map(),
    abortingSessionPromises: new Map(),
    convergingAbortSendSessions: new Set(),
    sessionListToken: 0,
    sessionSwitchToken: 0,
    autoResumeToken: 0,
    localDraftFlight: null,
    localDraftCandidate: null,
    localDraftRequestId: 0,
    sessionListInFlight: null,
    modeSwitchToken: 0,
    confirmedMode: initial.initialMode,
    confirmedModeSessionId: null,
    behaviorSwitchToken: 0,
    confirmedBehavior: initial.initialBehavior,
    confirmedBehaviorSessionId: null,
    creationSwitchToken: 0,
    confirmedCreation: initial.initialCreation,
    confirmedCreationSessionId: null,
    gearSwitchToken: 0,
    confirmedGear: initial.initialGear,
    confirmedGearCategories: initial.initialGearCategories,
    confirmedGearTrust: initial.initialTrust,
    confirmedGearSessionId: null,
    gearOptionsExplicitSync: false,
    pendingGearOptionsRetry: null,
    modeSwitchQueue: Promise.resolve(),
    behaviorSwitchQueue: Promise.resolve(),
    gearSwitchQueue: Promise.resolve(),
    bumpSessionRunGeneration(sid) {
      const n = (coord.sessionRunGeneration.get(sid) ?? 0) + 1;
      coord.sessionRunGeneration.set(sid, n);
      return n;
    },
    invalidateLocalDraftIntent() {
      coord.localDraftCandidate = null;
      set({
        workbenchDraftSessionPending: false,
        workbenchDraftSessionError: false,
        workbenchDraftCreateRequest: null,
      });
    },
    isCurrentProjectScope(epoch, projectPath) {
      return coord.projectEpoch === epoch && get().currentProject?.path === projectPath;
    },
    resolveSessionTrackForState(requested?: SessionTrackScope): SessionTrackScope {
      const st = get() as AgentSessionDeps & {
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
    },
    notifyProjectRunBusy(heldBySessionId, projectPath) {
      const locale = (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
      showRunBusyToast({
        heldBySessionId,
        projectPath,
        locale,
        onJump: (sessionId) => {
          void get().switchAgentSession(sessionId);
        },
      });
    },
    cleanupAfterSessionDeletion(deletedId) {
      get().clearSessionPending(deletedId);
      if (get().clearPausedReviewFor) get().clearPausedReviewFor!(deletedId);
      get().clearPendingPatchFor(deletedId);
      if (get().clearReviewLocalStateFor) get().clearReviewLocalStateFor!(deletedId);
      if (!get().clearPausedReviewFor || !get().clearReviewLocalStateFor) {
        clearChapterReviewSession(deletedId);
      }
      coord.sessionRunGeneration.delete(deletedId);
      coord.abortingSessionPromises.delete(deletedId);
      coord.convergingAbortSendSessions.delete(deletedId);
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
        if (nextUnread === s.unreadReplyBySession && nextDrafts === s.inputDraftsBySessionKey) {
          return s;
        }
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
      // Remove dangling project chain anchors pointing to the deleted session.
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
      // Remove background task cards owned by or targeting the deleted session.
      set((s) => {
        const entries = Object.values(s.bgTasksByChildSession);
        const hit = entries.some(
          (e) => e.parentSessionId === deletedId || e.childSessionId === deletedId,
        );
        if (!hit) return s;
        const next = { ...s.bgTasksByChildSession };
        for (const e of entries) {
          if (e.parentSessionId === deletedId || e.childSessionId === deletedId) {
            delete next[e.childSessionId];
          }
        }
        return { bgTasksByChildSession: next };
      });
    },
  };

  installLiveSessionTitleListener(coord);
  return coord;
}

function applyLiveSessionTitleUpdate(
  coord: AgentSessionCoordinator,
  sessionId: string,
  title: string,
  titleSource: SessionTitleSource,
  eventProjectPath?: string,
): void {
  const currentProjectPath = coord.get().currentProject?.path;
  if (
    eventProjectPath &&
    currentProjectPath &&
    !sameProjectPath(currentProjectPath, eventProjectPath)
  ) {
    return;
  }
  const existing = coord.get().agentSessions.find((sess) => sess.id === sessionId);
  if (existing) {
    if (titleSource !== 'manual' && existing.titleSource === 'manual') return;
    if (titleSource === 'fallback' && existing.titleSource === 'auto') return;
    if (existing.title === title && existing.titleSource === titleSource) return;
    coord.set((s) => ({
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
  const prevPending = coord.pendingSessionTitles.get(sessionId);
  if (prevPending && titleSource !== 'manual' && prevPending.titleSource === 'manual') return;
  if (prevPending && titleSource === 'fallback' && prevPending.titleSource === 'auto') return;
  coord.pendingSessionTitles.set(sessionId, { title, titleSource, projectPath: eventProjectPath });
}

function installLiveSessionTitleListener(coord: AgentSessionCoordinator): void {
  if (typeof window === 'undefined' || !hasDesktopMethod('agent', 'onAgentStreamEvent')) {
    return;
  }
  const titleWin = window as Window & { __agentSessionTitleUnsubscribe?: () => void };
  titleWin.__agentSessionTitleUnsubscribe?.();
  titleWin.__agentSessionTitleUnsubscribe = subscribeDesktopEvent(
    'agent',
    'onAgentStreamEvent',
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
      if (!sid || !title || (source !== 'fallback' && source !== 'auto' && source !== 'manual')) {
        return;
      }
      const evProjectPath =
        typeof data?.projectPath === 'string'
          ? data.projectPath
          : typeof ev.projectPath === 'string'
            ? ev.projectPath
            : undefined;
      applyLiveSessionTitleUpdate(coord, sid, title, source, evProjectPath);
    },
  );
}
