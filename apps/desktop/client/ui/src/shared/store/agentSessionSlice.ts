import type { StateCreator } from 'zustand';
import { getSessionProject } from './agentEvents';
import { registerProjectReset } from './resetRegistry';
import {
  clearBackgroundToastThrottle,
  omitSessionInputDraft,
  omitUnreadReply,
  transitionSessionDraftSlot,
  upsertSessionInputDraft,
  upsertUnreadReply,
} from './agentBackgroundUnread';
import type { EscalateFindingsEntry } from './chainTimeline';
import {
  extractWorldConstitutionPatchData,
  gearOptionsIfChanged,
  isProjectRunActive,
  nativeForkTarget,
  readInitialAgentPreferences,
  resolveCompactFailureToast,
} from './agentSessionHelpers';
import { createSessionCoordinator } from './agentSession/sessionCoordinator';
import { createModeSwitchActions } from './agentSession/modeSwitchActions';
import { createInboxAndAttachmentActions } from './agentSession/inboxAndAttachmentActions';
import { createInterruptedRecoveryActions } from './agentSession/interruptedRecoveryActions';
import { createSendMessageActions } from './agentSession/sendMessageAction';
import { createSessionCrudAndResetActions } from './agentSession/sessionCrudAndReset';
import { createSessionEditActions } from './agentSession/sessionEditActions';
import { createSessionSwitchAndLoadActions } from './agentSession/sessionSwitchAndLoad';
import type {
  AgentMessage,
  AgentSessionDeps,
  AgentSessionMeta,
  AgentSessionSlice,
  AttachmentUploadPhase,
  InboxUploadEntry,
} from './agentSession/types';

export {
  extractWorldConstitutionPatchData,
  gearOptionsIfChanged,
  isProjectRunActive,
  nativeForkTarget,
  resolveCompactFailureToast,
};

export type {
  AgentMessage,
  AgentSessionMeta,
  AgentSessionSlice,
  AttachmentUploadPhase,
  InboxUploadEntry,
};

export const createAgentSessionSlice: StateCreator<AgentSessionDeps, [], [], AgentSessionSlice> = (
  set,
  get,
) => {
  const coord = createSessionCoordinator(set, get, readInitialAgentPreferences());

  registerProjectReset(() => {
    get().resetAgentForProjectSwitch();
  });

  // Preserve escalate-pause entries for known session owners across project switches.
  registerProjectReset(() => {
    set((s) => {
      const next: Record<string, EscalateFindingsEntry> = {};
      for (const sid of Object.keys(s.escalateFindingsBySession)) {
        if (getSessionProject(sid) !== undefined) next[sid] = s.escalateFindingsBySession[sid];
      }
      return { escalateFindingsBySession: next, preTurnStaleChainBySession: {} };
    });
  });

  return {
    agentSessionId: null,
    agentSessionTrackScope: 'public',
    agentSessionBoundChapterId: null,
    agentMessages: [],
    toolPhase: undefined,
    agentViewReadonly: false,
    agentViewSessionRole: null,
    agentParentSessionId: null,
    streamRevealTick: 0,
    requestStreamReveal: () => set((s) => ({ streamRevealTick: s.streamRevealTick + 1 })),
    activeSessionRunning: false,
    sessionSwitching: false,
    forkingSessionId: null,
    compactingSessionIds: {},
    abortingSessionIds: {},
    agentError: null,
    agentSessionStatus: null,
    agentRunStates: {},
    chainRunBySession: {},
    preTurnStaleChainBySession: {},
    chainRunAnchorByProject: {},
    agentChainFallbackHidden: false,
    chainTimelineBySession: {},
    escalateFindingsBySession: {},
    modelFallbackNotices: {},
    modelRetryBySession: {},
    activeModelBySession: {},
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
    ...createModeSwitchActions(coord),
    ...createInboxAndAttachmentActions(coord),
    ...createInterruptedRecoveryActions(coord),
    ...createSendMessageActions(coord),
    ...createSessionCrudAndResetActions(coord),
    ...createSessionEditActions(coord),
    ...createSessionSwitchAndLoadActions(coord),
  };
};
