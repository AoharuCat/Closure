import { create } from 'zustand';
import type { DeepInquiryDetailResult } from '@closure/shared-contracts';
import { hasWave18DeepInquiryBridge } from '../api/deepInquiryApi';
import { createAgentSession } from '../api/agent';
import { hasDesktopMethod } from '../api/callDesktop';
import { rememberSessionMode, rememberSessionProject } from './agentEvents';
import { isSandboxShowcaseMeta } from '../../features/tour/sandboxGuard';
import {
  createDeepInquiryRunActions,
  resetDeepInquiryBranchSeqTracking,
} from './deepInquiryRunActions';
import {
  buildDeepInquiryProposalKey,
  createDeepInquiryEventDebouncer,
  createPerKeySeqTracker,
  createThrottledStreamingPersister,
  DI_PROPOSAL_STATES_STORAGE_KEY,
  readPersistedOpenTabs,
  readPersistedProposalStates,
  readPersistedStreamingByCard,
} from './deepInquiryMultiOpenHelpers';
import { createDeepInquiryReadingActions } from './deepInquiryReadingActions';
import {
  deriveAwaitingBranchFocus,
  dropRecordKey,
  mapInquiryLinkTabToDetailTab,
  pruneCompletedStreamingEntries,
} from './deepInquiryStateHelpers';
import { registerDomainStoreReset } from './resetRegistry';
import { sameProjectPath } from './projectRunBusy';
import { setActiveDeepInquiryCount } from './domainActiveRunRegistry';
import { useAppStore } from './appStore';
import {
  INITIAL_DI_STATE,
  sisterStreamKey,
  type DeepInquiryAwaitingBranchFocus,
  type DeepInquiryStoreState,
} from './deepInquiryTypes';
import { createDeepInquiryPanoramaActions } from './deepInquiryPanoramaActions';
import { createDeepInquiryCrudActions } from './deepInquiryCrudActions';
import { createDeepInquiryLifecycleActions } from './deepInquiryLifecycleActions';
import {
  createDeepInquiryStreamHandler,
  ensureDeepInquiryEventSubscription,
  syncDeepInquiryActiveCount,
} from './deepInquiryStreamHandler';

let boundSessionFlight: { key: string; promise: Promise<string | undefined> } | null = null;

export async function ensureBoundChatSessionId(
  suggestedTitle?: string,
): Promise<string | undefined> {
  const initial = useAppStore.getState();
  const originProjectPath = initial.currentProject?.path;
  const originEpoch = projectEpoch;
  if (!originProjectPath || isSandboxShowcaseMeta(initial.currentProject)) return undefined;
  if (initial.agentSessionId) return initial.agentSessionId;
  if (!hasDesktopMethod('agent', 'createAgentSession')) return undefined;
  const flightKey = `${originEpoch}:${originProjectPath}`;
  if (boundSessionFlight?.key === flightKey) return boundSessionFlight.promise;
  const isSame = () =>
    originEpoch === projectEpoch &&
    sameProjectPath(useAppStore.getState().currentProject?.path, originProjectPath);
  const promise = (async () => {
    try {
      const s = useAppStore.getState();
      const created = await createAgentSession(
        originProjectPath,
        s.agentMode,
        s.agentBehaviorMode,
        s.agentParticipationGear,
        s.agentCreationMode,
        {
          trackScope: s.agentSessionTrackScope,
          ...(s.agentSessionBoundChapterId ? { boundChapterId: s.agentSessionBoundChapterId } : {}),
        },
      );
      if (!isSame()) return undefined;
      const existingId = useAppStore.getState().agentSessionId;
      if (existingId) return existingId;
      const sessionId = created.id;
      rememberSessionProject(sessionId, originProjectPath);
      rememberSessionMode(sessionId, s.agentMode);
      useAppStore.setState({
        agentSessionId: sessionId,
        agentSessionTrackScope: created.trackScope ?? s.agentSessionTrackScope,
        draftSession: false,
      });
      void useAppStore.getState().loadAgentSessions();
      const title = suggestedTitle?.trim();
      if (title && isSame()) {
        void useAppStore
          .getState()
          .renameAgentSession(sessionId, title)
          .catch(() => {});
      }
      return sessionId;
    } catch {
      return undefined;
    } finally {
      if (boundSessionFlight?.key === flightKey) boundSessionFlight = null;
    }
  })();
  boundSessionFlight = { key: flightKey, promise };
  return promise;
}

export {
  buildDeepInquiryProposalKey,
  deriveAwaitingBranchFocus,
  DI_PROPOSAL_STATES_STORAGE_KEY,
  ensureDeepInquiryEventSubscription,
  sisterStreamKey,
};
export type {
  DeepInquiryAwaitingBranchFocus,
  DeepInquiryBranchActionBusyKind,
  DeepInquiryCardDraft,
  DeepInquiryDetailTabTarget,
  DeepInquiryIncomingEvent,
  DeepInquiryLinkTab,
  DeepInquiryMilestoneSignal,
  DeepInquiryProposalKeyInput,
  DeepInquiryReadingDagMutationInput,
  DeepInquiryRunDraft,
  DeepInquiryStoreState,
  DeepInquiryWorkbenchMode,
  DeepReadingSessionDraft,
  ProposalUiState,
} from './deepInquiryTypes';

let projectEpoch = 0;
let runsReqSeq = 0;
let runDetailReqSeq = 0;
let gapTreeReqSeq = 0;
let readingSessionsReqSeq = 0;
const readingDetailSeq = createPerKeySeqTracker();
const readingDagSeq = createPerKeySeqTracker();
let expertProfilesReqSeq = 0;
let cardBoardReqSeq = 0;
const latestCardBoardSeqByRunId = new Map<string, number>();
const retryingCardIdsByRunId = new Map<string, Set<string>>();
const eventDebouncer = createDeepInquiryEventDebouncer();
const streamPersister = createThrottledStreamingPersister(1500);

const resolveProjectPath = (explicit?: string): string | null => {
  const candidate = explicit ?? useAppStore.getState().currentProject?.path;
  return candidate && candidate.trim().length > 0 ? candidate : null;
};

const isCurrentProjectScope = (originEpoch: number, projectPath: string): boolean =>
  originEpoch === projectEpoch &&
  sameProjectPath(useAppStore.getState().currentProject?.path, projectPath);

export const useDeepInquiryStore = create<DeepInquiryStoreState>()((set, get) => {
  const getHost = () => {
    const app = useAppStore.getState();
    return {
      ...get(),
      currentProject: app.currentProject as {
        path: string;
        projectId?: string;
        isSandboxShowcase?: boolean;
      } | null,
      resolvedLocale: app.resolvedLocale,
    };
  };

  const setRunError = (runId: string | null, errMsg: string) => {
    set((state) => ({
      ...(runId
        ? { diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg } }
        : {}),
      ...(!runId || state.diCurrentRunId === runId ? { diDetailError: errMsg } : {}),
    }));
  };

  const applyRunDetailPatch = (
    state: DeepInquiryStoreState,
    runId: string,
    detail: DeepInquiryDetailResult,
    clearError: boolean,
  ): Partial<DeepInquiryStoreState> => ({
    diDetailByRunId: { ...state.diDetailByRunId, [runId]: detail },
    ...(clearError
      ? { diDetailErrorByRunId: dropRecordKey(state.diDetailErrorByRunId, runId) }
      : {}),
    ...(state.diCurrentRunId === runId
      ? { diCurrentDetail: detail, ...(clearError ? { diDetailError: null } : {}) }
      : {}),
    diRuns: detail.run
      ? state.diRuns.map((r) => (r.runId === detail.run!.runId ? detail.run! : r))
      : state.diRuns,
  });

  const refreshRunGapTree = (runId: string) => {
    const isActive = get().diCurrentRunId === runId;
    void get().diLoadLivingGapTree(runId, { includeCoverageAudit: isActive, focusOnly: !isActive });
  };

  const applyFocusUpdate = (
    state: DeepInquiryStoreState,
    runId: string,
    nextFocus: DeepInquiryAwaitingBranchFocus | null,
  ): Pick<DeepInquiryStoreState, 'diAwaitingFocusByRunId' | 'diActiveAwaitingFocus'> => {
    const nextByRunId = nextFocus
      ? { ...state.diAwaitingFocusByRunId, [runId]: nextFocus }
      : dropRecordKey(state.diAwaitingFocusByRunId, runId);
    const activeFocus =
      nextFocus ??
      (state.diActiveAwaitingFocus?.runId === runId
        ? (Object.values(nextByRunId)[0] ?? null)
        : state.diActiveAwaitingFocus);
    return { diAwaitingFocusByRunId: nextByRunId, diActiveAwaitingFocus: activeFocus };
  };

  const commitLoadedRunDetail = (
    projectPath: string,
    runId: string,
    detail: DeepInquiryDetailResult,
    syncCardBoard: boolean,
  ) => {
    const embeddedTree = detail.livingGapTree ?? null;
    const embeddedAudit = detail.coverageAudit ?? null;
    const embeddedFocus = syncCardBoard
      ? embeddedTree
        ? deriveAwaitingBranchFocus(embeddedTree)
        : undefined
      : deriveAwaitingBranchFocus(embeddedTree);
    let prunedStreaming: Record<string, string> | null = null;
    set((state) => {
      const nextStreaming = pruneCompletedStreamingEntries(
        state.diStreamingByCard,
        runId,
        detail.cards,
      );
      if (nextStreaming !== state.diStreamingByCard) prunedStreaming = nextStreaming;
      return {
        diCurrentDetail: detail,
        diDetailByRunId: { ...state.diDetailByRunId, [runId]: detail },
        diDetailLoading: false,
        diDetailError: null,
        diDetailErrorByRunId: dropRecordKey(state.diDetailErrorByRunId, runId),
        ...(embeddedTree
          ? {
              diLivingGapTree: embeddedTree,
              diLivingGapTreeByRunId: { ...state.diLivingGapTreeByRunId, [runId]: embeddedTree },
            }
          : {}),
        ...(embeddedAudit
          ? {
              diCoverageAudit: embeddedAudit,
              diCoverageAuditByRunId: { ...state.diCoverageAuditByRunId, [runId]: embeddedAudit },
            }
          : {}),
        ...(embeddedFocus !== undefined ? applyFocusUpdate(state, runId, embeddedFocus) : {}),
        diStreamingByCard: nextStreaming,
        diRuns: detail.run
          ? state.diRuns.some((r) => r.runId === detail.run!.runId)
            ? state.diRuns.map((r) => (r.runId === detail.run!.runId ? detail.run! : r))
            : [detail.run, ...state.diRuns]
          : state.diRuns,
        ...(syncCardBoard && state.diCardBoardsByRunId[runId]
          ? {
              diCardBoardsByRunId: {
                ...state.diCardBoardsByRunId,
                [runId]: {
                  ...state.diCardBoardsByRunId[runId],
                  cards: detail.cards,
                  status:
                    detail.run?.status === 'completed'
                      ? 'completed'
                      : detail.run?.status === 'error'
                        ? 'partial_error'
                        : 'running',
                },
              },
            }
          : {}),
      };
    });
    if (prunedStreaming) streamPersister.schedule(projectPath, prunedStreaming);
    if (hasWave18DeepInquiryBridge()) {
      void get().diLoadLivingGapTree(runId, { includeCoverageAudit: true });
    }
  };

  const syncCount = () =>
    syncDeepInquiryActiveCount(get().diRuns, get().diReadingStartingCount, get().diReadingSessions);

  const diApplyStreamEvent = createDeepInquiryStreamHandler({
    get,
    set,
    getProjectEpoch: () => projectEpoch,
    isCurrentProjectScope,
    scheduleRefresh: (key, delayMs, fn) => {
      if (delayMs > 0) eventDebouncer.schedule(key, delayMs, fn);
      else fn();
    },
    schedulePersistStreaming: (p, streaming) => streamPersister.schedule(p, streaming),
    nextCardBoardReqSeq: () => ++cardBoardReqSeq,
    latestCardBoardSeqByRunId,
    retryingCardIdsByRunId,
  });

  return {
    ...INITIAL_DI_STATE,
    diProposalsById: readPersistedProposalStates(),
    ...createDeepInquiryRunActions({
      get: getHost,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      invalidateCurrentRunDetail: () => {
        runDetailReqSeq += 1;
      },
      onStreamingChanged: (p, streaming) => streamPersister.schedule(p, streaming),
    }),
    ...createDeepInquiryReadingActions({
      get: getHost,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      nextReadingSessionsReqSeq: () => ++readingSessionsReqSeq,
      getReadingSessionsReqSeq: () => readingSessionsReqSeq,
      nextReadingDetailReqSeq: readingDetailSeq.next,
      getReadingDetailReqSeq: readingDetailSeq.get,
      nextReadingDagReqSeq: readingDagSeq.next,
      getReadingDagReqSeq: readingDagSeq.get,
      bumpReadingDetailAndDagSeq: (sid) => {
        readingDetailSeq.bump(sid);
        readingDagSeq.bump(sid);
      },
    }),
    ...createDeepInquiryPanoramaActions({
      get,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      nextGapTreeReqSeq: () => ++gapTreeReqSeq,
      getGapTreeReqSeq: () => gapTreeReqSeq,
      setRunError,
      applyRunDetailPatch,
      applyFocusUpdate,
      refreshRunGapTree,
      setExpertProfilesReqSeq: () => ++expertProfilesReqSeq,
      getExpertProfilesReqSeq: () => expertProfilesReqSeq,
    }),
    ...createDeepInquiryCrudActions({
      get,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      setRunError,
      applyRunDetailPatch,
      refreshRunGapTree,
      syncCount,
    }),
    ...createDeepInquiryLifecycleActions({
      get,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      nextRunsReqSeq: () => ++runsReqSeq,
      getRunsReqSeq: () => runsReqSeq,
      nextRunDetailReqSeq: () => ++runDetailReqSeq,
      getRunDetailReqSeq: () => runDetailReqSeq,
      bumpGapTreeReqSeq: () => {
        gapTreeReqSeq += 1;
      },
      commitLoadedRunDetail,
      syncCount,
    }),

    diHydrateOpenTabs: () => {
      const projectPath = resolveProjectPath();
      if (!projectPath) return;
      const persisted = readPersistedOpenTabs(projectPath);
      const persistedStream = readPersistedStreamingByCard(projectPath);
      set((state) => ({
        diOpenRunIds: Array.from(new Set([...state.diOpenRunIds, ...persisted.runIds])),
        diOpenReadingIds: Array.from(new Set([...state.diOpenReadingIds, ...persisted.readingIds])),
        diStreamingByCard:
          Object.keys(persistedStream).length > 0
            ? { ...persistedStream, ...state.diStreamingByCard }
            : state.diStreamingByCard,
      }));
    },
    diPatchRunDraft: (runId, patch) => {
      if (runId)
        set((s) => ({
          diRunDraftByRunId: {
            ...s.diRunDraftByRunId,
            [runId]: { ...s.diRunDraftByRunId[runId], ...patch },
          },
        }));
    },
    diClearRunDraft: (runId) => {
      if (runId) set((s) => ({ diRunDraftByRunId: dropRecordKey(s.diRunDraftByRunId, runId) }));
    },
    diPatchCardDraft: (runId, cardId, patch) => {
      if (!runId || !cardId) return;
      const k = sisterStreamKey(runId, cardId);
      set((s) => ({
        diCardDraftByKey: { ...s.diCardDraftByKey, [k]: { ...s.diCardDraftByKey[k], ...patch } },
      }));
    },
    diPatchReadingDraft: (sessionId, patch) => {
      if (sessionId)
        set((s) => ({
          diReadingDraftBySessionId: {
            ...s.diReadingDraftBySessionId,
            [sessionId]: { ...s.diReadingDraftBySessionId[sessionId], ...patch },
          },
        }));
    },
    diSetWorkbenchMode: (mode) => set({ diWorkbenchMode: mode }),
    diRequestOpenWorkbench: (opts) => {
      const targetTab = mapInquiryLinkTabToDetailTab(opts?.tab, opts?.cardId);
      const targetCardId = opts?.cardId?.trim() || null;
      const clearingReading = opts?.readingSessionId === null;
      set((state) => ({
        diWorkbenchMode: opts?.mode ?? state.diWorkbenchMode,
        diCurrentRunId: opts?.runId !== undefined ? opts.runId : state.diCurrentRunId,
        diCurrentReadingId:
          opts?.readingSessionId !== undefined ? opts.readingSessionId : state.diCurrentReadingId,
        ...(clearingReading ? { diCurrentReadingDetail: null, diReadingDagGraph: null } : {}),
        diPendingDetailTab: targetTab,
        diPendingFocusCardId: targetCardId,
        diOpenWorkbenchTick: state.diOpenWorkbenchTick + 1,
      }));
      if (opts?.runId) void get().diOpenRun(opts.runId);
      else if (opts?.readingSessionId) void get().diOpenReadingSession(opts.readingSessionId);
    },
    diConsumePendingNavigation: () => set({ diPendingDetailTab: null, diPendingFocusCardId: null }),
    diApplyStreamEvent,
  };
});

registerDomainStoreReset('deep-inquiry', () => {
  projectEpoch += 1;
  runsReqSeq += 1;
  runDetailReqSeq += 1;
  gapTreeReqSeq += 1;
  readingSessionsReqSeq += 1;
  readingDetailSeq.clear();
  readingDagSeq.clear();
  expertProfilesReqSeq += 1;
  cardBoardReqSeq += 1;
  latestCardBoardSeqByRunId.clear();
  retryingCardIdsByRunId.clear();
  boundSessionFlight = null;
  eventDebouncer.cancelAll();
  streamPersister.cancel();
  resetDeepInquiryBranchSeqTracking();
  useDeepInquiryStore.setState({
    ...INITIAL_DI_STATE,
    diProposalsById: readPersistedProposalStates(),
  });
  setActiveDeepInquiryCount(0);
});

ensureDeepInquiryEventSubscription(useDeepInquiryStore);
