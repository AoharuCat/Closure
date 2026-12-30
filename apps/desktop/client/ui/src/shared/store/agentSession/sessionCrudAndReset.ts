import {
  createAgentSession,
  deleteAgentSession as deleteSession,
  setAgentSessionParticipationGear,
} from '../../api/agent';
import { callDesktop } from '../../api/callDesktop';
import { ensureWorkbenchLocalSession } from '../../api/workbench';
import { useToastStore } from '../toastStore';
import { translate } from '../../i18n/useI18n';
import { rememberSessionMode, rememberSessionProject } from '../agentEvents';
import { clearAllSessionRunPhases } from '../agentRunPhaseTracker';
import {
  isChainStubSession,
  isPrimaryListableSession,
  normalizeProjectPathForCompare,
  sameProjectPath,
} from '../projectRunBusy';
import {
  clearBackgroundToastThrottle,
  makeSessionInputDraftKey,
  migrateLocalDraftSlotToSession,
  omitSessionInputDraftsForProject,
  pruneSessionInputDrafts,
  transitionSessionDraftSlot,
} from '../agentBackgroundUnread';
import {
  gearOptionsIfChanged,
  resolveProjectDraftWorkbenchMode,
  writeSessionTitleOverride,
} from '../agentSessionHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice } from './types';

export function createSessionCrudAndResetActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  | 'workbenchDraftSessionPending'
  | 'workbenchDraftSessionError'
  | 'workbenchDraftCreateRequest'
  | 'ensureWorkbenchDraftSession'
  | 'newAgentSession'
  | 'resetAgentForProjectSwitch'
  | 'resumeAgentAfterProjectAssociation'
  | 'deleteAgentSession'
> {
  const { set, get } = coord;

  return {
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
      ) {
        return Promise.resolve();
      }
      if (
        coord.localDraftFlight?.token === coord.autoResumeToken &&
        coord.localDraftFlight.epoch === coord.projectEpoch
      ) {
        return coord.localDraftFlight.promise;
      }
      const epoch = coord.projectEpoch;
      const token = ++coord.autoResumeToken;
      const draftTrackScope = coord.resolveSessionTrackForState(state.agentSessionTrackScope);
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
        coord.localDraftCandidate?.preferences === preferences &&
        coord.localDraftCandidate?.epoch === epoch &&
        coord.localDraftCandidate.token === token - 1
          ? coord.localDraftCandidate
          : null;
      const current = () =>
        epoch === coord.projectEpoch &&
        token === coord.autoResumeToken &&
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
          coord.localDraftCandidate = { epoch, token, sessionId, preferences };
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
            coord.localDraftCandidate = null;
            throw new Error('local session preferences changed');
          }
          coord.confirmedMode = state.agentMode;
          coord.confirmedModeSessionId = sessionId;
          coord.confirmedBehavior = state.agentBehaviorMode;
          coord.confirmedBehaviorSessionId = sessionId;
          coord.confirmedCreation = state.agentCreationMode;
          coord.confirmedCreationSessionId = sessionId;
          coord.confirmedGear = state.agentParticipationGear;
          coord.confirmedGearCategories = state.agentBalancedAskCategories;
          coord.confirmedGearTrust = state.agentTrustAdjudication;
          coord.confirmedGearSessionId = sessionId;
          coord.gearOptionsExplicitSync = Boolean(options);
          coord.pendingGearOptionsRetry = null;
          rememberSessionProject(sessionId, projectPath);
          rememberSessionMode(sessionId, state.agentMode);
          coord.localDraftCandidate = null;
          set((s) => ({
            agentSessionId: sessionId,
            draftSession: false,
            workbenchDraftSessionPending: false,
            workbenchDraftCreateRequest: {
              sessionId,
              requestId: ++coord.localDraftRequestId,
            },
            ...migrateLocalDraftSlotToSession(s, projectPath, sessionId),
          }));
          void get().loadAgentSessions();
        } catch {
          if (current()) {
            set({ workbenchDraftSessionPending: false, workbenchDraftSessionError: true });
          }
        } finally {
          if (coord.localDraftFlight?.token === token) coord.localDraftFlight = null;
        }
      })();
      coord.localDraftFlight = { token, epoch, promise };
      return promise;
    },

    async newAgentSession(opts) {
      const nextMode = resolveProjectDraftWorkbenchMode(
        get().currentProject,
        get().defaultWorkbenchMode,
      );
      const nextTrackScope = coord.resolveSessionTrackForState(opts?.trackScope);
      const nextBoundChapterId = opts?.boundChapterId?.trim() || null;
      coord.confirmedMode = nextMode;
      coord.confirmedModeSessionId = null;
      coord.confirmedBehavior = get().agentBehaviorMode;
      coord.confirmedBehaviorSessionId = null;
      coord.confirmedCreation = get().agentCreationMode;
      coord.confirmedCreationSessionId = null;
      coord.confirmedGear = get().agentParticipationGear;
      coord.confirmedGearCategories = get().agentBalancedAskCategories;
      coord.confirmedGearTrust = get().agentTrustAdjudication;
      coord.confirmedGearSessionId = null;
      coord.gearOptionsExplicitSync = false;
      coord.pendingGearOptionsRetry = null;
      coord.autoResumeToken += 1;
      coord.invalidateLocalDraftIntent();
      (
        get() as unknown as { setSelectedChainSessionId?: (sessionId: string | null) => void }
      ).setSelectedChainSessionId?.(null);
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
      coord.projectEpoch += 1;
      coord.invalidateLocalDraftIntent();
      coord.sessionListToken += 1;
      coord.sessionSwitchToken += 1;
      coord.modeSwitchToken += 1;
      coord.behaviorSwitchToken += 1;
      coord.creationSwitchToken += 1;
      coord.gearSwitchToken += 1;
      const nextMode = resolveProjectDraftWorkbenchMode(
        get().currentProject,
        get().defaultWorkbenchMode,
      );
      coord.confirmedMode = nextMode;
      coord.confirmedModeSessionId = null;
      coord.confirmedBehavior = get().agentBehaviorMode;
      coord.confirmedBehaviorSessionId = null;
      coord.confirmedCreation = get().agentCreationMode;
      coord.confirmedCreationSessionId = null;
      coord.confirmedGear = get().agentParticipationGear;
      coord.confirmedGearCategories = get().agentBalancedAskCategories;
      coord.confirmedGearTrust = get().agentTrustAdjudication;
      coord.confirmedGearSessionId = null;
      coord.gearOptionsExplicitSync = false;
      coord.pendingGearOptionsRetry = null;
      const nextProjectPath = get().currentProject?.path;
      const nextProjectKey = nextProjectPath ? normalizeProjectPathForCompare(nextProjectPath) : '';
      const sameProjectReset = Boolean(
        nextProjectKey && nextProjectKey === coord.lastResetProjectKey,
      );
      coord.lastResetProjectKey = nextProjectKey;
      clearBackgroundToastThrottle();
      clearAllSessionRunPhases();
      coord.abortingSessionPromises.clear();
      coord.convergingAbortSendSessions.clear();
      set((s) => {
        const nextDrafts = !nextProjectPath
          ? {}
          : sameProjectReset
            ? omitSessionInputDraftsForProject(s.inputDraftsBySessionKey, nextProjectPath)
            : pruneSessionInputDrafts(s.inputDraftsBySessionKey);
        const nextSlotKey = makeSessionInputDraftKey(nextProjectPath, null);
        return {
          agentSessionId: null,
          agentSessionTrackScope: coord.resolveSessionTrackForState(undefined),
          agentSessionBoundChapterId: null,
          agentMode: nextMode,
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
      if (
        !sameProjectPath(get().currentProject?.path, projectPath) ||
        get().agentSessionId ||
        get().draftSession ||
        get().sessionSwitching
      ) {
        return;
      }
      const epoch = coord.projectEpoch;
      const resumeToken = coord.autoResumeToken;
      await get().loadAgentSessions();
      if (
        resumeToken !== coord.autoResumeToken ||
        !coord.isCurrentProjectScope(epoch, projectPath)
      ) {
        return;
      }
      if (get().agentSessionId || get().draftSession || get().sessionSwitching) return;
      const latest = get().agentSessions.find(isPrimaryListableSession);
      if (latest) await get().switchAgentSession(latest.id, { autoResume: true });
    },

    async deleteAgentSession(sessionId, opts) {
      if (get().forkingSessionId === sessionId) {
        useToastStore
          .getState()
          .showToast(translate(get().resolvedLocale ?? 'zh-CN', 'agent.forkBusy'), 'warning');
        return;
      }
      const projectPath = get().currentProject?.path;
      const epoch = coord.projectEpoch;
      try {
        const deleteMeta = get().agentSessions.find((s) => s.id === sessionId);
        const derivedRow =
          deleteMeta !== undefined &&
          (deleteMeta.sessionRole === 'child' || isChainStubSession(deleteMeta));
        if (!derivedRow) void callDesktop('agent', 'abortAgentRun', sessionId);
        const wireOpts: { cascade?: boolean; deleteDrafts?: boolean } = {};
        if (opts?.cascade) wireOpts.cascade = true;
        if (opts?.deleteDrafts !== undefined) wireOpts.deleteDrafts = opts.deleteDrafts;
        const result =
          Object.keys(wireOpts).length > 0
            ? await deleteSession(sessionId, projectPath, wireOpts)
            : await deleteSession(sessionId, projectPath);
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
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
          coord.cleanupAfterSessionDeletion(deletedId);
          coord.pendingSessionTitles.delete(deletedId);
          writeSessionTitleOverride(projectPath, deletedId, null);
        }
        void get().loadAgentSessions();
      } catch {
        /* ignore */
      }
    },
  };
}
