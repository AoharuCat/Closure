import {
  extractProjectPostWriteDepth,
  workbenchChildRoundTargetSchema,
  workbenchRecallSendRejectionSchema,
} from '@closure/shared-contracts';
import type { Attachment } from '../../types/attachment';
import {
  createAgentSession,
  fetchAgentSession,
  lastRetryableUserMessage,
  setAgentSessionParticipationGear,
  streamAgentMessage,
  type AgentMessage,
} from '../../api/agent';
import { callDesktopOptional } from '../../api/callDesktop';
import { randomUUID } from '../../util/id';
import { useToastStore } from '../toastStore';
import { translate } from '../../i18n/useI18n';
import { rememberSessionMode, rememberSessionProject } from '../agentEvents';
import { omitSessionChatIncidentCards } from '../sessionChatIncidentCards';
import { omitSessionRetryKey } from '../agentModelRetry';
import { checkLocalOnlyStoreSend } from '../../model/localOnlyReadiness';
import { beginSessionRunPhase, endSessionRunPhase } from '../agentRunPhaseTracker';
import { getChapterReviewPostWriteModeOverride } from '../domainActiveRunRegistry';
import { normalizeProjectPathForCompare, sameProjectPath } from '../projectRunBusy';
import {
  makeSessionInputDraftKey,
  omitSessionInputDraft,
  omitUnreadReply,
} from '../agentBackgroundUnread';
import {
  gearOptionsIfChanged,
  hasOnlyRecoveredPendingQuestions,
  omitPerRunSessionMaps,
  type PendingQuestionLike,
} from '../agentSessionHelpers';
import {
  buildOptimisticReferences,
  handleRecallRejectedSend,
  isRetryableChainStatus,
  rollbackRejectedSend,
  settleSendInvoke,
  stripImagePreviewBytes,
  waitForPendingAbortConvergence,
} from './sendMessageHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice } from './types';

export function createSendMessageActions(
  coord: AgentSessionCoordinator,
): Pick<AgentSessionSlice, 'sendAgentMessage' | 'cancelAgent'> {
  const { set, get } = coord;

  return {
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
        (state.agentSessionId !== null &&
          coord.convergingAbortSendSessions.has(state.agentSessionId))
      ) {
        return false;
      }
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
        ) {
          return false;
        }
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
      const canRetryOrResume = Boolean(
        state.agentError ||
          state.agentSessionStatus === 'interrupted' ||
          isRetryableChainStatus(ownChainStatus) ||
          isRetryableChainStatus(anchorChainStatus) ||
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
      ) {
        return false;
      }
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
        coord.notifyProjectRunBusy(busyRun.sessionId, projectPath);
        return false;
      }
      const epoch = coord.projectEpoch;
      const isCurrentScope = () => coord.isCurrentProjectScope(epoch, projectPath);
      coord.autoResumeToken += 1;
      const sendIntentToken = coord.autoResumeToken;
      coord.invalidateLocalDraftIntent();
      if (
        existingSid &&
        !(await waitForPendingAbortConvergence(coord, existingSid, sendIntentToken, isCurrentScope))
      ) {
        return false;
      }
      const sendState = get();
      set((s) => {
        const nextIncidents = omitSessionChatIncidentCards(
          s.runtimeIncidentCards,
          s.agentSessionId,
          projectPath,
        );
        return {
          activeSessionRunning: true,
          agentError: null,
          agentSessionStatus: 'running',
          sessionSwitching: false,
          ...(nextIncidents !== s.runtimeIncidentCards
            ? { runtimeIncidentCards: nextIncidents }
            : {}),
          interruptedWorkItems: s.agentSessionId
            ? s.interruptedWorkItems.filter(
                (item) =>
                  !(
                    (item.kind === 'dialogue-turn' || (item.kind as string) === 'session_turn') &&
                    item.sessionId === s.agentSessionId
                  ),
              )
            : s.interruptedWorkItems,
        };
      });
      const resetSid = get().agentSessionId;
      if (resetSid !== null) set((s) => omitPerRunSessionMaps(s, resetSid) ?? {});

      const attachments: Attachment[] = retrySource
        ? stripImagePreviewBytes(retryMessage?.references ?? [])
        : hasChildRound || isResumeTurn
          ? []
          : sendState.pendingAttachments;
      const preSendDraftKey = makeSessionInputDraftKey(projectPath, sendState.agentSessionId);
      let sessionId = sendState.agentSessionId;
      try {
        if (!sessionId) {
          const trackScope = coord.resolveSessionTrackForState(state.agentSessionTrackScope);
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
            const sid0 = sessionId;
            void setAgentSessionParticipationGear(
              sid0,
              projectPath,
              state.agentParticipationGear,
              gearSyncOptions,
            )
              .then(({ ok }: { ok: boolean }) => {
                if (!ok) {
                  coord.pendingGearOptionsRetry = {
                    sessionId: sid0,
                    gear: state.agentParticipationGear,
                    categories: state.agentBalancedAskCategories,
                    trust: state.agentTrustAdjudication,
                  };
                } else {
                  coord.gearOptionsExplicitSync = true;
                }
              })
              .catch(() => {
                coord.pendingGearOptionsRetry = {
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

      const references = retrySource
        ? retryMessage?.references
        : buildOptimisticReferences(attachments, state.attachmentUploadStates);
      const userMsg: AgentMessage = {
        id: randomUUID(),
        role: 'user',
        content,
        references,
        createdAt: Date.now(),
      };
      const postSendDraftKey = makeSessionInputDraftKey(projectPath, sessionId);
      const keepComposer = Boolean(retrySource || hasChildRound || isResumeTurn);
      set((s) => {
        const nextDrafts = keepComposer
          ? s.inputDraftsBySessionKey
          : omitSessionInputDraft(
              omitSessionInputDraft(s.inputDraftsBySessionKey, preSendDraftKey),
              postSendDraftKey,
            );
        const nextUnread = omitUnreadReply(s.unreadReplyBySession, sessionId);
        return {
          agentMessages:
            retrySource || isResumeTurn ? s.agentMessages : [...s.agentMessages, userMsg],
          agentError: null,
          ...(nextUnread !== s.unreadReplyBySession ? { unreadReplyBySession: nextUnread } : {}),
          ...(keepComposer
            ? {}
            : {
                pendingAttachments: [],
                attachmentUploadStates: {},
                inputDraftsBySessionKey: nextDrafts,
                activeDraftSlotKey: postSendDraftKey,
              }),
        };
      });

      const sid = sessionId;
      rememberSessionProject(sid, projectPath);
      rememberSessionMode(sid, sendState.agentMode);
      const myGen = coord.bumpSessionRunGeneration(sid);
      get().setAgentRunState(sid, { phase: 'running', projectPath });
      beginSessionRunPhase(sid, { reset: true });

      const projectPostWriteDepth = extractProjectPostWriteDepth(
        get().creativeFields?.creative_preferences,
      );
      const rawPostWriteModeOverride = getChapterReviewPostWriteModeOverride();
      const postWriteMode =
        projectPostWriteDepth === 'full' ? undefined : (rawPostWriteModeOverride ?? undefined);
      const streamOptions =
        hasChildRound || isResumeTurn || postWriteMode !== undefined
          ? {
              ...(hasChildRound || isResumeTurn ? childRound : {}),
              ...(postWriteMode !== undefined ? { postWriteMode } : {}),
            }
          : undefined;
      const promise = streamOptions
        ? streamAgentMessage(sid, content, attachments, streamOptions)
        : streamAgentMessage(sid, content, attachments);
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
            handleRecallRejectedSend({
              coord,
              sid,
              myGen,
              projectPath,
              isCurrentScope,
              sendIntentToken,
              userMsg,
              content,
              attachments,
              initialUploadStates: state.attachmentUploadStates,
            });
            return;
          }
          if (result && result.status === 'rejected') {
            const rollback = () =>
              rollbackRejectedSend({
                coord,
                sid,
                projectPath,
                userMsg,
                content,
                attachments,
                initialUploadStates: state.attachmentUploadStates,
                keepSessionRunning: false,
                isRetryOrResume: Boolean(retrySource || isResumeTurn),
                keepComposer,
              });
            if (result.code === 'session_run_active') {
              get().setAgentRunState(sid, { phase: 'running' });
              if (!isCurrentScope()) return;
              rollback();
              const locale =
                (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
              useToastStore
                .getState()
                .showToast(translate(locale, 'agent.sessionRunBusy'), 'warning', 5000);
              return;
            }
            if (
              coord.sessionRunGeneration.get(sid) === myGen &&
              get().agentRunStates[sid]?.phase === 'running'
            ) {
              get().setAgentRunState(sid, { phase: 'idle', activity: undefined });
              endSessionRunPhase(sid);
            }
            if (!isCurrentScope()) return;
            rollback();
            coord.notifyProjectRunBusy(result.heldBySessionId, result.projectPath);
            return;
          }
          settleSendInvoke({
            coord,
            sid,
            myGen,
            isCurrentScope,
            isErr: result?.status === 'error',
            errMsg: result?.status === 'error' ? result.message || undefined : undefined,
          });
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          settleSendInvoke({ coord, sid, myGen, isCurrentScope, isErr: true, errMsg: message });
        });
      return true;
    },

    cancelAgent() {
      const sid = get().agentSessionId;
      if (!sid) return;
      const projectPath = get().currentProject?.path;
      const epoch = coord.projectEpoch;
      const cancelIntentToken = coord.autoResumeToken;
      const settleMsg = (m: AgentMessage) =>
        m.streaming || m.streamingToolName || m.stalled
          ? { ...m, streaming: false, streamingToolName: undefined, stalled: false }
          : m;
      coord.bumpSessionRunGeneration(sid);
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
          await callDesktopOptional('agent', 'abortAgentRun', sid);
        } catch {
          /* ignore */
        }
      })();
      coord.abortingSessionPromises.set(sid, abortPromise);
      void (async () => {
        try {
          await abortPromise;
        } finally {
          if (coord.abortingSessionPromises.get(sid) === abortPromise) {
            coord.abortingSessionPromises.delete(sid);
            set((s) => {
              if (!s.abortingSessionIds[sid]) return s;
              const { [sid]: _done, ...rest } = s.abortingSessionIds;
              return { abortingSessionIds: rest };
            });
          }
        }
        if (
          !coord.isCurrentProjectScope(epoch, projectPath) ||
          coord.autoResumeToken !== cancelIntentToken
        ) {
          return;
        }
        if (get().agentSessionId !== sid || get().activeSessionRunning) return;
        const session = await fetchAgentSession(sid, projectPath).catch(() => null);
        if (
          !session ||
          !coord.isCurrentProjectScope(epoch, projectPath) ||
          coord.autoResumeToken !== cancelIntentToken
        ) {
          return;
        }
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
  };
}
