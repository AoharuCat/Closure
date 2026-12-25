import {
  BALANCED_ASK_CATEGORIES_DEFAULT,
  PARTICIPATION_GEAR_DEFAULT,
  TRUST_ADJUDICATION_DEFAULT,
} from '@closure/shared-contracts';
import { fetchAgentSession, listAgentSessions } from '../../api/agent';
import { storage } from '../storage';
import { isSessionDeleted, rememberSessionMode, rememberSessionProject } from '../agentEvents';
import { beginSessionRunPhase } from '../agentRunPhaseTracker';
import { hydrateChainModelHistory, hydrateChainModelProjection } from '../chainStreamBuffer';
import {
  isChainStubSession,
  normalizeProjectPathForCompare,
  sameProjectPath,
} from '../projectRunBusy';
import {
  clearBackgroundToastThrottle,
  makeSessionInputDraftKey,
  omitUnreadReply,
  transitionSessionDraftSlot,
} from '../agentBackgroundUnread';
import {
  AGENT_BEHAVIOR_KEY,
  AGENT_CREATION_KEY,
  AGENT_GEAR_CATEGORIES_KEY,
  AGENT_GEAR_KEY,
  AGENT_TRUST_KEY,
  applySessionTitleOverrides,
  isRecoveredPendingQuestion,
  isWaitingOrPausedSessionStatus,
} from '../agentSessionHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice } from './types';

export function createSessionSwitchAndLoadActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  | 'agentSessions'
  | 'draftSession'
  | 'sessionListIncludeChildren'
  | 'setSessionListIncludeChildren'
  | 'returnToParentSession'
  | 'loadAgentSessions'
  | 'switchAgentSession'
> {
  const { set, get } = coord;

  return {
    agentSessions: [],
    draftSession: false,
    sessionListIncludeChildren: false,
    setSessionListIncludeChildren: (includeChildren) => {
      if (get().sessionListIncludeChildren === includeChildren) return;
      set({ sessionListIncludeChildren: includeChildren });
      void get().loadAgentSessions({ includeChildren });
    },
    returnToParentSession: () => {
      const parent = get().agentParentSessionId;
      if (parent && !isSessionDeleted(parent)) {
        void get()
          .switchAgentSession(parent)
          .catch(() => get().newAgentSession());
        return;
      }
      void get().newAgentSession();
    },

    async loadAgentSessions(opts) {
      const projectPath = get().currentProject?.path;
      if (!projectPath) {
        set({ agentSessions: [] });
        return;
      }
      const includeChildren = opts?.includeChildren ?? get().sessionListIncludeChildren;
      if (
        coord.sessionListInFlight &&
        coord.sessionListInFlight.token === coord.sessionListToken &&
        coord.sessionListInFlight.includeChildren === includeChildren
      ) {
        return coord.sessionListInFlight.promise;
      }
      const epoch = coord.projectEpoch;
      const token = ++coord.sessionListToken;
      const promise = (async () => {
        try {
          const sessions = await listAgentSessions(
            projectPath,
            includeChildren ? { includeAllRoles: true } : undefined,
          );
          if (token !== coord.sessionListToken || !coord.isCurrentProjectScope(epoch, projectPath)) {
            return;
          }
          const mergedSessions = applySessionTitleOverrides(projectPath, sessions ?? []).map(
            (sess) => {
              const pending = coord.pendingSessionTitles.get(sess.id);
              if (!pending) return sess;
              if (pending.projectPath && !sameProjectPath(projectPath, pending.projectPath)) {
                return sess;
              }
              coord.pendingSessionTitles.delete(sess.id);
              if (pending.titleSource !== 'manual' && sess.titleSource === 'manual') return sess;
              if (
                pending.titleSource === 'fallback' &&
                (sess.titleSource === 'auto' || sess.titleSource === 'manual')
              ) {
                return sess;
              }
              return { ...sess, title: pending.title, titleSource: pending.titleSource };
            },
          );
          set({ agentSessions: mergedSessions });
          for (const s of sessions ?? []) {
            rememberSessionProject(s.id, s.projectPath ?? projectPath);
            if (s.permissionMode) rememberSessionMode(s.id, s.permissionMode);
          }
        } catch {
          if (token !== coord.sessionListToken || !coord.isCurrentProjectScope(epoch, projectPath)) {
            return;
          }
          set({ agentSessions: [] });
        }
      })();
      coord.sessionListInFlight = { promise, token, includeChildren };
      try {
        await promise;
      } finally {
        if (coord.sessionListInFlight?.token === token) coord.sessionListInFlight = null;
      }
    },

    async switchAgentSession(sessionId, opts) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || isSessionDeleted(sessionId)) return;
      const epoch = coord.projectEpoch;
      const token = ++coord.sessionSwitchToken;
      const resumeToken = ++coord.autoResumeToken;
      coord.invalidateLocalDraftIntent();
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
          token !== coord.sessionSwitchToken ||
          resumeToken !== coord.autoResumeToken ||
          !coord.isCurrentProjectScope(epoch, projectPath)
        ) {
          return;
        }
        if (isSessionDeleted(sessionId)) {
          set({ sessionSwitching: false });
          return;
        }
        if (!session) throw new Error('Session not found');
        const chainReadUnchanged =
          get().chainRunBySession?.[sessionId] === capturedRun &&
          get().agentRunStates[sessionId] === capturedAgentRun;
        const permissionMode = session.permissionMode ?? 'suggest';
        const behaviorMode = session.behaviorMode ?? 'normal';
        coord.confirmedMode = permissionMode;
        coord.confirmedModeSessionId = sessionId;
        storage.set(AGENT_BEHAVIOR_KEY, behaviorMode);
        coord.confirmedBehavior = behaviorMode;
        coord.confirmedBehaviorSessionId = sessionId;
        const creationMode = session.creationMode === true;
        storage.set(AGENT_CREATION_KEY, creationMode);
        coord.confirmedCreation = creationMode;
        coord.confirmedCreationSessionId = sessionId;
        const participationGear = session.participationGear ?? PARTICIPATION_GEAR_DEFAULT;
        const balancedAskCategories =
          session.balancedAskCategories ?? BALANCED_ASK_CATEGORIES_DEFAULT;
        const trustAdjudication = session.trustAdjudication ?? TRUST_ADJUDICATION_DEFAULT;
        storage.set(AGENT_GEAR_KEY, participationGear);
        storage.set(AGENT_GEAR_CATEGORIES_KEY, balancedAskCategories);
        storage.set(AGENT_TRUST_KEY, trustAdjudication);
        coord.confirmedGear = participationGear;
        coord.confirmedGearCategories = balancedAskCategories;
        coord.confirmedGearTrust = trustAdjudication;
        coord.confirmedGearSessionId = sessionId;
        const persistedCatsNonDefault =
          session.balancedAskCategories !== undefined &&
          !(
            balancedAskCategories.length === BALANCED_ASK_CATEGORIES_DEFAULT.length &&
            BALANCED_ASK_CATEGORIES_DEFAULT.every((c) => balancedAskCategories.includes(c))
          );
        const persistedTrustNonDefault = session.trustAdjudication === true;
        coord.gearOptionsExplicitSync = persistedCatsNonDefault || persistedTrustNonDefault;
        coord.pendingGearOptionsRetry = null;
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
          if (restored || projected) {
            set((s) => ({
              chainRunAnchorByProject: {
                ...s.chainRunAnchorByProject,
                [normalizeProjectPathForCompare(projectPath)]: sessionId,
              },
            }));
          }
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
            agentSessionTrackScope: coord.resolveSessionTrackForState(session.trackScope),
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
        for (const question of pendingQuestions) {
          questionSliceApis.upsertPendingQuestion?.(sessionId, question);
        }
        for (const question of localQuestions) {
          if (!pendingQuestions.some((pending) => pending.questionId === question.questionId)) {
            questionSliceApis.removePendingQuestion?.(sessionId, question.questionId);
          }
        }
        set({ sessionSwitching: false });
      } catch (error) {
        if (
          token !== coord.sessionSwitchToken ||
          resumeToken !== coord.autoResumeToken ||
          !coord.isCurrentProjectScope(epoch, projectPath)
        ) {
          return;
        }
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
  };
}
