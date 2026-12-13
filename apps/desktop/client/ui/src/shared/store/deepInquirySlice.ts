import type { StateCreator, StoreApi } from 'zustand';
import type {
  BranchDryRunMergeReport,
  BranchMergeSelection,
  CardBoardDispatchInput,
  CardBoardRunView,
  CoverageMapAuditReport,
  DeepInquiryBranchRulingInput,
  DeepInquiryBranchRulingResult,
  DeepInquiryConsultInput,
  DeepInquiryConsultResult,
  DeepInquiryControlInput,
  DeepInquiryControlResult,
  DeepInquiryCreateInput,
  DeepInquiryCreateResult,
  DeepInquiryDecisionInput,
  DeepInquiryDecisionResult,
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryListExpertProfilesInput,
  DeepInquiryListExpertProfilesResult,
  DeepInquiryPlanChangeInput,
  DeepInquiryPlanChangeResult,
  DeepInquiryPromoteConsultationInput,
  DeepInquiryReadingDagActionInput,
  DeepInquiryReadingDagActionResult,
  DeepInquiryRunSummary,
  DeepInquiryShadowSlotUsage,
  DeepInquiryStageApplyInput,
  DeepInquiryStageApplyResult,
  DeepInquirySteerInput,
  DeepInquirySteerResult,
  DeepInquiryStreamEvent,
  DeepInquiryUpdateLimitsInput,
  DeepInquiryUpdateLimitsResult,
  DeepInquiryWorkspaceMode,
  DeepReadingActionInput,
  DeepReadingDetailResult,
  DeepReadingSessionSummary,
  DeepReadingStartInput,
  DeleteDeepInquiryRunResult,
  DeleteDeepReadingSessionResult,
  ExpertProfileCatalogItem,
  InquiryPendingAuthorPrompt,
  LivingGapTreeSnapshot,
  PromoteReadingNoteInput,
  ReadingDagGraphSnapshot,
} from '@closure/shared-contracts';
import {
  deepInquiryApi,
  getDeepInquiryBridgeOrNull,
  hasDeepInquiryBridge,
  hasWave18DeepInquiryBridge,
  type DeepInquiryBranchDiscardResult,
  type DeepInquiryBranchDryRunResult,
  type DeepInquiryBranchMergeResult,
} from '../api/deepInquiryApi';
import {
  createDeepInquiryRunActions,
  isShowcaseSandboxProjectLike,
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
  removeOpenTabId,
  upsertOpenTabId,
  writePersistedOpenTabs,
  writePersistedProposalState,
  type DeepInquiryCardDraft,
  type DeepInquiryProposalKeyInput,
  type DeepInquiryRunDraft,
  type DeepReadingSessionDraft,
  type ProposalUiState,
} from './deepInquiryMultiOpenHelpers';
import { createDeepInquiryReadingActions } from './deepInquiryReadingActions';
import {
  applyDeepInquiryRetryEvent,
  deriveAwaitingBranchFocus,
  dropRecordKey,
  mapInquiryLinkTabToDetailTab,
  patchRunSummaryInState,
  pruneCompletedStreamingEntries,
  syncCachedDetailsWithRunList,
} from './deepInquiryStateHelpers';
import { registerProjectReset } from './resetRegistry';
import { sameProjectPath } from './projectRunBusy';

export {
  buildDeepInquiryProposalKey,
  deriveAwaitingBranchFocus,
  DI_PROPOSAL_STATES_STORAGE_KEY,
  type DeepInquiryCardDraft,
  type DeepInquiryProposalKeyInput,
  type DeepInquiryRunDraft,
  type DeepReadingSessionDraft,
  type ProposalUiState,
};

export type DeepInquiryWorkbenchMode = 'inquiry' | 'read' | 'legacy';
export type DeepInquiryDetailTabTarget =
  | 'dag'
  | 'sisters'
  | 'contradictions'
  | 'divergence'
  | 'coverage'
  | 'report';
export type DeepInquiryLinkTab = 'report' | 'cards' | 'triage' | 'route' | 'dag' | 'coverage';

export interface DeepInquiryAwaitingBranchFocus {
  runId: string;
  runTitle: string;
  nodeId: string;
  nodeTitle: string;
  realDepth: number;
  prompt: InquiryPendingAuthorPrompt;
}

export interface DeepInquiryMilestoneSignal {
  runId: string;
  kind: string;
  nodeId?: string;
  promptSummary?: string;
  timestampMs: number;
}

export type DeepInquiryIncomingEvent =
  | DeepInquiryStreamEvent
  | {
      projectPath: string;
      runId?: string;
      readingSessionId?: string;
      kind: 'inquiry_milestone';
      nodeId?: string;
      cardId?: string;
      promptSummary?: string;
      timestampMs?: number;
    };

export type DeepInquiryReadingDagMutationInput =
  | (Omit<Extract<DeepInquiryReadingDagActionInput, { action: 'fork' }>, 'projectPath'> & {
      projectPath?: string;
    })
  | (Omit<Extract<DeepInquiryReadingDagActionInput, { action: 'compare' }>, 'projectPath'> & {
      projectPath?: string;
    })
  | (Omit<Extract<DeepInquiryReadingDagActionInput, { action: 'reread' }>, 'projectPath'> & {
      projectPath?: string;
    })
  | (Omit<Extract<DeepInquiryReadingDagActionInput, { action: 'presuppose' }>, 'projectPath'> & {
      projectPath?: string;
    });

export type DeepInquiryBranchActionBusyKind = 'dry_run' | 'merging' | 'discarding';

export interface DeepInquirySlice {
  diWorkbenchMode: DeepInquiryWorkbenchMode;
  diRuns: DeepInquiryRunSummary[];
  diShadowSlotUsage: DeepInquiryShadowSlotUsage | null;
  diRunsLoading: boolean;
  diRunsError: string | null;
  /** U1: Persisted multi-open tab IDs per project for Deep Inquiry & Deep Reading. */
  diOpenRunIds: string[];
  diOpenReadingIds: string[];
  diCurrentRunId: string | null;
  diCurrentDetail: DeepInquiryDetailResult | null;
  /** U2: Keyed detail, living gap tree, and coverage caches preventing stale cross-run flash. */
  diDetailByRunId: Record<string, DeepInquiryDetailResult>;
  diDetailLoading: boolean;
  diDetailError: string | null;
  /** U5: Per-run error & awaiting-branch focus maps preventing cross-run bleed. */
  diDetailErrorByRunId: Record<string, string>;
  /** Keyed by `${runId}:${cardId}` for live sister-delta streaming text. */
  diStreamingByCard: Record<string, string>;

  /** Wave 18D: Living Gap Tree snapshot, semantic coverage audit, and active single-branch focus. */
  diLivingGapTree: LivingGapTreeSnapshot | null;
  diLivingGapTreeByRunId: Record<string, LivingGapTreeSnapshot>;
  diLivingGapTreeLoading: boolean;
  diCoverageAudit: CoverageMapAuditReport | null;
  diCoverageAuditByRunId: Record<string, CoverageMapAuditReport>;
  diActiveAwaitingFocus: DeepInquiryAwaitingBranchFocus | null;
  diAwaitingFocusByRunId: Record<string, DeepInquiryAwaitingBranchFocus>;
  diLastMilestoneEvent: DeepInquiryMilestoneSignal | null;

  diReadingSessions: DeepReadingSessionSummary[];
  diReadingLoading: boolean;
  diReadingError: string | null;
  diReadingErrorBySessionId: Record<string, string>;
  diCurrentReadingId: string | null;
  diCurrentReadingDetail: DeepReadingDetailResult | null;
  diReadingDetailBySessionId: Record<string, DeepReadingDetailResult>;
  diReadingActionBusy: boolean;
  diReadingActionBusyBySessionId: Record<string, boolean>;
  diReadingStartingCount: number;
  /** Wave 18D: Co-reading DAG graph snapshot for the active reading session. */
  diReadingDagGraph: ReadingDagGraphSnapshot | null;
  diReadingDagGraphBySessionId: Record<string, ReadingDagGraphSnapshot>;
  diReadingDagLoading: boolean;

  /** U7: Per-run, per-card, and per-session user drafts preserved across tab switches. */
  diRunDraftByRunId: Record<string, DeepInquiryRunDraft>;
  diCardDraftByKey: Record<string, DeepInquiryCardDraft>;
  diReadingDraftBySessionId: Record<string, DeepReadingSessionDraft>;

  /** Wave 18D: 2-layer Expert Profiles catalog (Layer 1 metadata + security verdicts). */
  diExpertProfiles: ExpertProfileCatalogItem[];
  diExpertProfilesLoading: boolean;
  diExpertProfilesError: string | null;

  /** Wave 20C: Per-run shadow branch dry-run reports, in-flight action states, and errors. */
  diBranchDryRunByRunId: Record<string, BranchDryRunMergeReport>;
  diBranchBusyByRunId: Record<string, DeepInquiryBranchActionBusyKind>;
  diBranchErrorByRunId: Record<string, string>;

  /** Inline chat CardOwner boards keyed by runId. */
  diCardBoardsByRunId: Record<string, CardBoardRunView>;
  /** Chat proposal cards keyed by proposalId. */
  diProposalsById: Record<string, ProposalUiState>;

  /** Monotonic signal allowing chat cards / banners to open the Deep Creative workbench. */
  diOpenWorkbenchTick: number;
  /** Optional one-shot tab/card deep-link targets consumed by DeepInquiryWorkbench on open. */
  diPendingDetailTab: DeepInquiryDetailTabTarget | null;
  diPendingFocusCardId: string | null;

  diSetWorkbenchMode: (mode: DeepInquiryWorkbenchMode) => void;
  diRequestOpenWorkbench: (opts?: {
    mode?: DeepInquiryWorkbenchMode;
    runId?: string;
    readingSessionId?: string;
    tab?: DeepInquiryLinkTab;
    cardId?: string;
  }) => void;
  diConsumePendingNavigation: () => void;
  diHydrateOpenTabs: () => void;
  diLoadRuns: () => Promise<void>;
  diOpenRun: (runId: string) => Promise<void>;
  diCloseRun: () => void;
  diCloseRunTab: (runId: string) => void;
  diRefreshCurrentRun: () => Promise<void>;
  diCreateRun: (
    input: Omit<DeepInquiryCreateInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryCreateResult | null>;
  diControlRun: (
    input: Omit<DeepInquiryControlInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryControlResult | null>;
  diArchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  diUnarchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  diDeleteRun: (runId: string) => Promise<DeleteDeepInquiryRunResult | null>;
  /** Wave 20C: Shadow branch dry-run, direct merge & discard actions. */
  diBranchDryRun: (input: {
    runId: string;
    selection?: BranchMergeSelection;
    projectPath?: string;
  }) => Promise<DeepInquiryBranchDryRunResult | null>;
  diDirectMergeInquiryBranch: (input: {
    runId: string;
    selection?: BranchMergeSelection;
    requireCleanDirectMerge?: boolean;
    commitMessage?: string;
    deleteBranchAfter?: boolean;
    projectPath?: string;
  }) => Promise<DeepInquiryBranchMergeResult | null>;
  diDiscardInquiryBranch: (input: {
    runId: string;
    projectPath?: string;
  }) => Promise<DeepInquiryBranchDiscardResult | null>;
  diClearBranchError: (runId: string) => void;
  diSendSteer: (
    input: Omit<DeepInquirySteerInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquirySteerResult | null>;
  diMarkRunSeen: (runId: string) => Promise<boolean>;
  diSubmitDecision: (
    input: Omit<DeepInquiryDecisionInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryDecisionResult | null>;
  diConsultCard: (
    input: Omit<DeepInquiryConsultInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryConsultResult | null>;
  diPromoteConsultation: (
    input: Omit<DeepInquiryPromoteConsultationInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryDetailResult | null>;
  diStageApplyPlan: (
    input: Omit<DeepInquiryStageApplyInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryStageApplyResult | null>;

  /** Wave 18D Panorama / Hot Limits / Plan Change / Branch Ruling actions. */
  diLoadLivingGapTree: (
    runId?: string,
    opts?: { includeCoverageAudit?: boolean; focusOnly?: boolean },
  ) => Promise<LivingGapTreeSnapshot | null>;
  diUpdateLimits: (
    input: Omit<DeepInquiryUpdateLimitsInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryUpdateLimitsResult | null>;
  diPlanChange: (
    input: Omit<DeepInquiryPlanChangeInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryPlanChangeResult | null>;
  diSubmitBranchRuling: (
    input: Omit<DeepInquiryBranchRulingInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryBranchRulingResult | null>;

  diLoadReadingSessions: () => Promise<void>;
  diStartReading: (
    input: Omit<DeepReadingStartInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepReadingDetailResult | null>;
  diOpenReadingSession: (
    sessionId: string,
    physicalPage?: number,
    opts?: { silent?: boolean },
  ) => Promise<void>;
  diCloseReadingSession: () => void;
  diCloseReadingTab: (sessionId: string) => void;
  diDeleteReadingSession: (sessionId: string) => Promise<DeleteDeepReadingSessionResult | null>;
  diRunReadingAction: (
    input: Omit<DeepReadingActionInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepReadingDetailResult | null>;
  diPromoteNoteToInquiry: (
    input: Omit<PromoteReadingNoteInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryCreateResult | null>;
  /** Wave 18D Reading DAG graph & operations. */
  diLoadReadingDagGraph: (sessionId?: string) => Promise<ReadingDagGraphSnapshot | null>;
  diRunReadingDagAction: (
    input: DeepInquiryReadingDagMutationInput,
  ) => Promise<DeepInquiryReadingDagActionResult | null>;
  /** Wave 18D 2-layer Expert Profiles catalog loader. */
  diLoadExpertProfiles: (
    input?: Omit<DeepInquiryListExpertProfilesInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryListExpertProfilesResult | null>;

  diDispatchCardBoard: (
    input: Omit<CardBoardDispatchInput, 'projectPath'> & { projectPath?: string },
  ) => Promise<CardBoardRunView | null>;
  diUpsertCardBoardView: (board: CardBoardRunView) => void;
  diSetProposalState: (proposalId: string, patch: Partial<ProposalUiState>) => void;
  diPatchRunDraft: (runId: string, patch: Partial<DeepInquiryRunDraft>) => void;
  diClearRunDraft: (runId: string) => void;
  diPatchCardDraft: (runId: string, cardId: string, patch: Partial<DeepInquiryCardDraft>) => void;
  diPatchReadingDraft: (sessionId: string, patch: Partial<DeepReadingSessionDraft>) => void;
  diApplyStreamEvent: (event: DeepInquiryIncomingEvent, opts?: { debounceMs?: number }) => void;
}

type SliceHost = DeepInquirySlice & {
  currentProject?: { path: string; projectId?: string; isSandboxShowcase?: boolean } | null;
  resolvedLocale?: string;
};

export function sisterStreamKey(runId: string, cardId: string): string {
  return `${runId}:${cardId}`;
}

const INITIAL_DI_STATE = {
  diWorkbenchMode: 'inquiry' as DeepInquiryWorkbenchMode,
  diRuns: [] as DeepInquiryRunSummary[],
  diShadowSlotUsage: null as DeepInquiryShadowSlotUsage | null,
  diRunsLoading: false,
  diRunsError: null as string | null,
  diOpenRunIds: [] as string[],
  diOpenReadingIds: [] as string[],
  diCurrentRunId: null as string | null,
  diCurrentDetail: null as DeepInquiryDetailResult | null,
  diDetailByRunId: {} as Record<string, DeepInquiryDetailResult>,
  diDetailLoading: false,
  diDetailError: null as string | null,
  diDetailErrorByRunId: {} as Record<string, string>,
  diStreamingByCard: {} as Record<string, string>,
  diLivingGapTree: null as LivingGapTreeSnapshot | null,
  diLivingGapTreeByRunId: {} as Record<string, LivingGapTreeSnapshot>,
  diLivingGapTreeLoading: false,
  diCoverageAudit: null as CoverageMapAuditReport | null,
  diCoverageAuditByRunId: {} as Record<string, CoverageMapAuditReport>,
  diActiveAwaitingFocus: null as DeepInquiryAwaitingBranchFocus | null,
  diAwaitingFocusByRunId: {} as Record<string, DeepInquiryAwaitingBranchFocus>,
  diLastMilestoneEvent: null as DeepInquiryMilestoneSignal | null,
  diReadingSessions: [] as DeepReadingSessionSummary[],
  diReadingLoading: false,
  diReadingError: null as string | null,
  diReadingErrorBySessionId: {} as Record<string, string>,
  diCurrentReadingId: null as string | null,
  diCurrentReadingDetail: null as DeepReadingDetailResult | null,
  diReadingDetailBySessionId: {} as Record<string, DeepReadingDetailResult>,
  diReadingActionBusy: false,
  diReadingActionBusyBySessionId: {} as Record<string, boolean>,
  diReadingStartingCount: 0,
  diReadingDagGraph: null as ReadingDagGraphSnapshot | null,
  diReadingDagGraphBySessionId: {} as Record<string, ReadingDagGraphSnapshot>,
  diReadingDagLoading: false,
  diRunDraftByRunId: {} as Record<string, DeepInquiryRunDraft>,
  diCardDraftByKey: {} as Record<string, DeepInquiryCardDraft>,
  diReadingDraftBySessionId: {} as Record<string, DeepReadingSessionDraft>,
  diExpertProfiles: [] as ExpertProfileCatalogItem[],
  diExpertProfilesLoading: false,
  diExpertProfilesError: null as string | null,
  diBranchDryRunByRunId: {} as Record<string, BranchDryRunMergeReport>,
  diBranchBusyByRunId: {} as Record<string, DeepInquiryBranchActionBusyKind>,
  diBranchErrorByRunId: {} as Record<string, string>,
  diCardBoardsByRunId: {} as Record<string, CardBoardRunView>,
  diProposalsById: {} as Record<string, ProposalUiState>,
  diOpenWorkbenchTick: 0,
  diPendingDetailTab: null as DeepInquiryDetailTabTarget | null,
  diPendingFocusCardId: null as string | null,
};

export const createDeepInquirySlice: StateCreator<SliceHost, [], [], DeepInquirySlice> = (
  set,
  get,
) => {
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

  registerProjectReset(() => {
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
    eventDebouncer.cancelAll();
    streamPersister.cancel();
    resetDeepInquiryBranchSeqTracking();
    set({ ...INITIAL_DI_STATE, diProposalsById: readPersistedProposalStates() });
  });

  const resolveProjectPath = (explicit?: string): string | null => {
    const candidate = explicit ?? get().currentProject?.path;
    return candidate && candidate.trim().length > 0 ? candidate : null;
  };

  const isCurrentProjectScope = (originEpoch: number, projectPath: string): boolean =>
    originEpoch === projectEpoch && sameProjectPath(get().currentProject?.path, projectPath);

  const setRunError = (runId: string | null, errMsg: string) => {
    set((state) => ({
      ...(runId
        ? { diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg } }
        : {}),
      ...(!runId || state.diCurrentRunId === runId ? { diDetailError: errMsg } : {}),
    }));
  };

  const applyFocusUpdate = (
    state: DeepInquirySlice,
    runId: string,
    nextFocus: DeepInquiryAwaitingBranchFocus | null,
  ): Pick<DeepInquirySlice, 'diAwaitingFocusByRunId' | 'diActiveAwaitingFocus'> => {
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

  return {
    ...INITIAL_DI_STATE,
    diProposalsById: readPersistedProposalStates(),
    ...createDeepInquiryRunActions({
      get,
      set,
      resolveProjectPath,
      getProjectEpoch: () => projectEpoch,
      isCurrentProjectScope,
      invalidateCurrentRunDetail: () => {
        runDetailReqSeq += 1;
      },
      onStreamingChanged: (p, streaming) => {
        streamPersister.schedule(p, streaming);
      },
    }),
    ...createDeepInquiryReadingActions({
      get,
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

    diHydrateOpenTabs: () => {
      const projectPath = resolveProjectPath();
      if (!projectPath) return;
      const persisted = readPersistedOpenTabs(projectPath);
      const persistedStream = readPersistedStreamingByCard(projectPath);
      set((state) => {
        const mergedRunIds = Array.from(new Set([...state.diOpenRunIds, ...persisted.runIds]));
        const mergedReadingIds = Array.from(
          new Set([...state.diOpenReadingIds, ...persisted.readingIds]),
        );
        const mergedStream =
          Object.keys(persistedStream).length > 0
            ? { ...persistedStream, ...state.diStreamingByCard }
            : state.diStreamingByCard;
        return {
          diOpenRunIds: mergedRunIds,
          diOpenReadingIds: mergedReadingIds,
          diStreamingByCard: mergedStream,
        };
      });
    },

    diPatchRunDraft: (runId, patch) => {
      if (!runId) return;
      set((state) => ({
        diRunDraftByRunId: {
          ...state.diRunDraftByRunId,
          [runId]: { ...state.diRunDraftByRunId[runId], ...patch },
        },
      }));
    },

    diClearRunDraft: (runId) => {
      if (!runId) return;
      set((state) => ({ diRunDraftByRunId: dropRecordKey(state.diRunDraftByRunId, runId) }));
    },

    diPatchCardDraft: (runId, cardId, patch) => {
      if (!runId || !cardId) return;
      const key = sisterStreamKey(runId, cardId);
      set((state) => ({
        diCardDraftByKey: {
          ...state.diCardDraftByKey,
          [key]: { ...state.diCardDraftByKey[key], ...patch },
        },
      }));
    },

    diPatchReadingDraft: (sessionId, patch) => {
      if (!sessionId) return;
      set((state) => ({
        diReadingDraftBySessionId: {
          ...state.diReadingDraftBySessionId,
          [sessionId]: { ...state.diReadingDraftBySessionId[sessionId], ...patch },
        },
      }));
    },

    diSetWorkbenchMode: (mode) => set({ diWorkbenchMode: mode }),

    diRequestOpenWorkbench: (opts) => {
      const targetTab = mapInquiryLinkTabToDetailTab(opts?.tab, opts?.cardId);
      const targetCardId = opts?.cardId?.trim() || null;
      set((state) => ({
        diWorkbenchMode: opts?.mode ?? state.diWorkbenchMode,
        diCurrentRunId: opts?.runId !== undefined ? opts.runId : state.diCurrentRunId,
        diCurrentReadingId:
          opts?.readingSessionId !== undefined ? opts.readingSessionId : state.diCurrentReadingId,
        diPendingDetailTab: targetTab,
        diPendingFocusCardId: targetCardId,
        diOpenWorkbenchTick: state.diOpenWorkbenchTick + 1,
      }));
      if (opts?.runId) {
        void get().diOpenRun(opts.runId);
      } else if (opts?.readingSessionId) {
        void get().diOpenReadingSession(opts.readingSessionId);
      }
    },

    diConsumePendingNavigation: () => set({ diPendingDetailTab: null, diPendingFocusCardId: null }),

    diLoadRuns: async () => {
      const seq = ++runsReqSeq;
      const originEpoch = projectEpoch;
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) {
        set({ diRuns: [], diShadowSlotUsage: null, diRunsLoading: false, diRunsError: null });
        return;
      }
      set({ diRunsLoading: true, diRunsError: null });
      try {
        const res = await deepInquiryApi.listRuns({ projectPath });
        if (seq !== runsReqSeq || !isCurrentProjectScope(originEpoch, projectPath)) return;
        const freshRuns = Array.isArray(res?.runs) ? res.runs : [];
        set((state) => ({
          diRuns: freshRuns,
          diShadowSlotUsage: res?.shadowSlotUsage ?? null,
          ...syncCachedDetailsWithRunList(state, freshRuns),
          diRunsLoading: false,
          diRunsError: null,
        }));
      } catch (err) {
        if (seq !== runsReqSeq || !isCurrentProjectScope(originEpoch, projectPath)) return;
        set({
          diRunsLoading: false,
          diRunsError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    diOpenRun: async (runId) => {
      const seq = ++runDetailReqSeq;
      const originEpoch = projectEpoch;
      const projectPath = resolveProjectPath();
      gapTreeReqSeq += 1;
      set((state) => {
        const cachedDetail = state.diDetailByRunId[runId] ?? null;
        const cachedTree =
          state.diLivingGapTreeByRunId[runId] ?? cachedDetail?.livingGapTree ?? null;
        const cachedAudit =
          state.diCoverageAuditByRunId[runId] ?? cachedDetail?.coverageAudit ?? null;
        const nextOpenRunIds = upsertOpenTabId(state.diOpenRunIds, runId);
        writePersistedOpenTabs(projectPath, {
          runIds: nextOpenRunIds,
          readingIds: state.diOpenReadingIds,
        });
        return {
          diWorkbenchMode: 'inquiry' as const,
          diCurrentRunId: runId,
          diOpenRunIds: nextOpenRunIds,
          diCurrentDetail: cachedDetail,
          diDetailLoading: true,
          diDetailError: state.diDetailErrorByRunId[runId] ?? null,
          diLivingGapTree: cachedTree,
          diCoverageAudit: cachedAudit,
        };
      });
      if (!projectPath || !hasDeepInquiryBridge()) {
        set({ diDetailLoading: false });
        return;
      }
      try {
        const detail = await deepInquiryApi.getRunDetail({
          projectPath,
          runId,
          includeApplyPlanCandidates: true,
        });
        if (
          seq !== runDetailReqSeq ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== runId
        )
          return;
        if (!detail.ok) {
          const errMsg = detail.error ?? 'Failed to load run detail';
          set((state) => ({
            diDetailLoading: false,
            diDetailError: errMsg,
            diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg },
          }));
          return;
        }
        commitLoadedRunDetail(projectPath, runId, detail, false);
      } catch (err) {
        if (
          seq !== runDetailReqSeq ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== runId
        )
          return;
        const errMsg = err instanceof Error ? err.message : String(err);
        set((state) => ({
          diDetailLoading: false,
          diDetailError: errMsg,
          diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg },
        }));
      }
    },

    diCloseRun: () => {
      runDetailReqSeq += 1;
      gapTreeReqSeq += 1;
      set({
        diCurrentRunId: null,
        diCurrentDetail: null,
        diDetailError: null,
        diDetailLoading: false,
        diLivingGapTree: null,
        diLivingGapTreeLoading: false,
        diCoverageAudit: null,
      });
    },

    diCloseRunTab: (runId) => {
      const projectPath = resolveProjectPath();
      let nextRunToOpen: string | null = null;
      let nextReadingToOpen: string | null = null;
      set((state) => {
        const idx = state.diOpenRunIds.indexOf(runId);
        const nextOpenRunIds = removeOpenTabId(state.diOpenRunIds, runId);
        writePersistedOpenTabs(projectPath, {
          runIds: nextOpenRunIds,
          readingIds: state.diOpenReadingIds,
        });
        if (state.diCurrentRunId !== runId) {
          return { diOpenRunIds: nextOpenRunIds };
        }
        runDetailReqSeq += 1;
        gapTreeReqSeq += 1;
        if (nextOpenRunIds.length > 0) {
          const fallbackIdx = Math.min(Math.max(0, idx), nextOpenRunIds.length - 1);
          nextRunToOpen = nextOpenRunIds[fallbackIdx] ?? null;
        } else if (state.diOpenReadingIds.length > 0) {
          nextReadingToOpen = state.diOpenReadingIds[state.diOpenReadingIds.length - 1] ?? null;
        }
        return {
          diOpenRunIds: nextOpenRunIds,
          diCurrentRunId: nextRunToOpen,
          diCurrentDetail: nextRunToOpen ? (state.diDetailByRunId[nextRunToOpen] ?? null) : null,
          diDetailError: nextRunToOpen ? (state.diDetailErrorByRunId[nextRunToOpen] ?? null) : null,
          diLivingGapTree: nextRunToOpen
            ? (state.diLivingGapTreeByRunId[nextRunToOpen] ?? null)
            : null,
          diCoverageAudit: nextRunToOpen
            ? (state.diCoverageAuditByRunId[nextRunToOpen] ?? null)
            : null,
          diDetailLoading: false,
          diLivingGapTreeLoading: false,
        };
      });
      if (nextRunToOpen) {
        void get().diOpenRun(nextRunToOpen);
      } else if (nextReadingToOpen) {
        void get().diOpenReadingSession(nextReadingToOpen);
      }
    },

    diRefreshCurrentRun: async () => {
      const { diCurrentRunId } = get();
      const projectPath = resolveProjectPath();
      if (!projectPath || !diCurrentRunId || !hasDeepInquiryBridge()) return;
      const seq = ++runDetailReqSeq;
      const originEpoch = projectEpoch;
      try {
        const detail = await deepInquiryApi.getRunDetail({
          projectPath,
          runId: diCurrentRunId,
          includeApplyPlanCandidates: true,
        });
        if (
          seq !== runDetailReqSeq ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== diCurrentRunId
        )
          return;
        if (detail.ok) {
          commitLoadedRunDetail(projectPath, diCurrentRunId, detail, true);
        } else if (get().diDetailLoading) {
          set({ diDetailLoading: false });
        }
      } catch {
        // Silent during background poll/event refresh; explicit user actions surface errors.
        if (
          seq === runDetailReqSeq &&
          isCurrentProjectScope(originEpoch, projectPath) &&
          get().diCurrentRunId === diCurrentRunId &&
          get().diDetailLoading
        ) {
          set({ diDetailLoading: false });
        }
      }
    },

    diCreateRun: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      const effectiveWorkspaceMode: DeepInquiryWorkspaceMode =
        isShowcaseSandboxProjectLike(get().currentProject) || input.scenarioId === 'world-sandbox'
          ? 'readonly_research'
          : (input.workspaceMode ?? 'branch_workspace');
      try {
        const res = await deepInquiryApi.createRun({
          ...input,
          projectPath,
          workspaceMode: effectiveWorkspaceMode,
        });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.run) {
          const created = res.run;
          set((state) => {
            const nextOpenRunIds = upsertOpenTabId(state.diOpenRunIds, created.runId);
            writePersistedOpenTabs(projectPath, {
              runIds: nextOpenRunIds,
              readingIds: state.diOpenReadingIds,
            });
            return {
              diOpenRunIds: nextOpenRunIds,
              diRuns: [created, ...state.diRuns.filter((r) => r.runId !== created.runId)],
            };
          });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diRunsError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diControlRun: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.controlRun({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.run) {
          const updatedRun = res.run;
          set((state) => patchRunSummaryInState(state, updatedRun));
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diSendSteer: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.sendSteerMessage({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.receipt) {
          const receipt = res.receipt;
          set((state) => {
            const target =
              state.diDetailByRunId[input.runId] ??
              (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
            if (!target) return {};
            const existing = target.steerReceipts;
            const nextReceipts = existing.some((r) => r.steerId === receipt.steerId)
              ? existing.map((r) => (r.steerId === receipt.steerId ? receipt : r))
              : [...existing, receipt];
            const nextDetail = { ...target, steerReceipts: nextReceipts };
            return {
              diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
              ...(state.diCurrentRunId === input.runId ? { diCurrentDetail: nextDetail } : {}),
            };
          });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diMarkRunSeen: async (runId) => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return false;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.markSeen({ projectPath, runId });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return Boolean(res.ok);
        if (res.ok) {
          set((state) => {
            const run = state.diRuns.find((r) => r.runId === runId);
            return run ? patchRunSummaryInState(state, { ...run, unreadResults: 0 }) : {};
          });
        }
        return Boolean(res.ok);
      } catch {
        return false;
      }
    },

    diSubmitDecision: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.submitDecision({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.detail) {
          const nextDetail = res.detail;
          set((state) => ({
            diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
            diDetailErrorByRunId: dropRecordKey(state.diDetailErrorByRunId, input.runId),
            ...(state.diCurrentRunId === input.runId
              ? { diCurrentDetail: nextDetail, diDetailError: null }
              : {}),
            diRuns: nextDetail.run
              ? state.diRuns.map((r) => (r.runId === nextDetail.run!.runId ? nextDetail.run! : r))
              : state.diRuns,
          }));
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diConsultCard: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.consultCard({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.consultation) {
          const consultation = res.consultation;
          set((state) => {
            const target =
              state.diDetailByRunId[input.runId] ??
              (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
            if (!target) return {};
            const nextDetail = {
              ...target,
              consultations: [...target.consultations, consultation],
            };
            return {
              diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
              ...(state.diCurrentRunId === input.runId ? { diCurrentDetail: nextDetail } : {}),
            };
          });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diPromoteConsultation: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const detail = await deepInquiryApi.promoteConsultation({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return detail;
        if (detail.ok) {
          set((state) => ({
            diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: detail },
            ...(state.diCurrentRunId === input.runId ? { diCurrentDetail: detail } : {}),
            diRuns: detail.run
              ? state.diRuns.map((r) => (r.runId === detail.run!.runId ? detail.run! : r))
              : state.diRuns,
          }));
        }
        return detail;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diStageApplyPlan: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        return await deepInquiryApi.stageApplyPlan({ ...input, projectPath });
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diLoadLivingGapTree: async (explicitRunId, opts) => {
      const targetRunId = explicitRunId ?? get().diCurrentRunId;
      const projectPath = resolveProjectPath();
      if (!projectPath || !targetRunId || !hasDeepInquiryBridge()) return null;
      const focusOnly = opts?.focusOnly === true;
      const seq = focusOnly ? gapTreeReqSeq : ++gapTreeReqSeq;
      const originEpoch = projectEpoch;
      if (!focusOnly) {
        set({ diLivingGapTreeLoading: true });
      }
      try {
        const res = await deepInquiryApi.getLivingGapTree({
          projectPath,
          runId: targetRunId,
          includeCoverageAudit: opts?.includeCoverageAudit ?? true,
        });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        if (!focusOnly && (seq !== gapTreeReqSeq || get().diCurrentRunId !== targetRunId)) {
          return res.livingGapTree ?? null;
        }
        if (res.ok && res.livingGapTree) {
          const nextTree = res.livingGapTree;
          const nextFocus = deriveAwaitingBranchFocus(nextTree);
          set((state) => ({
            diLivingGapTreeByRunId: { ...state.diLivingGapTreeByRunId, [targetRunId]: nextTree },
            ...(res.coverageAudit
              ? {
                  diCoverageAuditByRunId: {
                    ...state.diCoverageAuditByRunId,
                    [targetRunId]: res.coverageAudit,
                  },
                }
              : {}),
            ...(focusOnly
              ? {}
              : {
                  diLivingGapTree: nextTree,
                  diLivingGapTreeLoading: false,
                  ...(res.coverageAudit ? { diCoverageAudit: res.coverageAudit } : {}),
                }),
            ...applyFocusUpdate(state, targetRunId, nextFocus),
          }));
          return nextTree;
        }
        if (!focusOnly) {
          set({ diLivingGapTreeLoading: false });
        }
        return null;
      } catch {
        if (
          !focusOnly &&
          seq === gapTreeReqSeq &&
          isCurrentProjectScope(originEpoch, projectPath)
        ) {
          set({ diLivingGapTreeLoading: false });
        }
        return null;
      }
    },

    diUpdateLimits: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.updateLimits({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          if (res.run) {
            const updatedRun = res.run;
            set((state) => patchRunSummaryInState(state, updatedRun));
          }
          const isActive = get().diCurrentRunId === input.runId;
          void get().diLoadLivingGapTree(input.runId, {
            includeCoverageAudit: isActive,
            focusOnly: !isActive,
          });
        } else if (res.error) {
          setRunError(input.runId, res.error);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diPlanChange: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.planChange({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          set((state) => {
            const patch: Partial<DeepInquirySlice> = {};
            if (res.detail) {
              patch.diDetailByRunId = { ...state.diDetailByRunId, [input.runId]: res.detail };
              if (state.diCurrentRunId === input.runId) patch.diCurrentDetail = res.detail;
              if (res.detail.run) {
                patch.diRuns = state.diRuns.map((r) =>
                  r.runId === res.detail!.run!.runId ? res.detail!.run! : r,
                );
              }
            } else if (res.consultation) {
              const target =
                state.diDetailByRunId[input.runId] ??
                (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
              if (target) {
                const nextDetail = {
                  ...target,
                  consultations: [...target.consultations, res.consultation],
                };
                patch.diDetailByRunId = { ...state.diDetailByRunId, [input.runId]: nextDetail };
                if (state.diCurrentRunId === input.runId) patch.diCurrentDetail = nextDetail;
              }
            }
            if (res.livingGapTree) {
              patch.diLivingGapTreeByRunId = {
                ...state.diLivingGapTreeByRunId,
                [input.runId]: res.livingGapTree,
              };
              if (state.diCurrentRunId === input.runId) patch.diLivingGapTree = res.livingGapTree;
              Object.assign(
                patch,
                applyFocusUpdate(state, input.runId, deriveAwaitingBranchFocus(res.livingGapTree)),
              );
            }
            return patch;
          });
          const isActive = get().diCurrentRunId === input.runId;
          if (!res.livingGapTree) {
            void get().diLoadLivingGapTree(input.runId, {
              includeCoverageAudit: isActive,
              focusOnly: !isActive,
            });
          }
          if (!res.detail && isActive) {
            void get().diRefreshCurrentRun();
          }
        } else if (res.error) {
          setRunError(input.runId, res.error);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diSubmitBranchRuling: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const res = await deepInquiryApi.branchRuling({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          if (res.detail) {
            const nextDetail = res.detail;
            const nextTree = nextDetail.livingGapTree ?? null;
            const nextAudit = nextDetail.coverageAudit ?? null;
            set((state) => ({
              diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
              diDetailErrorByRunId: dropRecordKey(state.diDetailErrorByRunId, input.runId),
              ...(state.diCurrentRunId === input.runId
                ? { diCurrentDetail: nextDetail, diDetailError: null }
                : {}),
              diRuns: nextDetail.run
                ? state.diRuns.map((r) => (r.runId === nextDetail.run!.runId ? nextDetail.run! : r))
                : state.diRuns,
              ...(nextTree
                ? {
                    diLivingGapTreeByRunId: {
                      ...state.diLivingGapTreeByRunId,
                      [input.runId]: nextTree,
                    },
                    ...(state.diCurrentRunId === input.runId ? { diLivingGapTree: nextTree } : {}),
                    ...applyFocusUpdate(state, input.runId, deriveAwaitingBranchFocus(nextTree)),
                  }
                : {}),
              ...(nextAudit
                ? {
                    diCoverageAuditByRunId: {
                      ...state.diCoverageAuditByRunId,
                      [input.runId]: nextAudit,
                    },
                    ...(state.diCurrentRunId === input.runId ? { diCoverageAudit: nextAudit } : {}),
                  }
                : {}),
            }));
          }
          void get().diLoadLivingGapTree(input.runId, {
            includeCoverageAudit: true,
            focusOnly: get().diCurrentRunId !== input.runId,
          });
          void get().diLoadRuns();
        } else if (res.error) {
          setRunError(input.runId, res.error);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diLoadExpertProfiles: async (input) => {
      const projectPath = resolveProjectPath(input?.projectPath);
      const seq = ++expertProfilesReqSeq;
      const originEpoch = projectEpoch;
      set({ diExpertProfilesLoading: true, diExpertProfilesError: null });
      try {
        const res = await deepInquiryApi.listExpertProfiles({
          ...(projectPath ? { projectPath } : {}),
          ...(input?.preset ? { preset: input.preset } : {}),
          includeBlocked: input?.includeBlocked ?? true,
        });
        if (
          seq !== expertProfilesReqSeq ||
          (projectPath && !isCurrentProjectScope(originEpoch, projectPath))
        ) {
          return res;
        }
        if (res.ok) {
          set({
            diExpertProfiles: Array.isArray(res.profiles) ? res.profiles : [],
            diExpertProfilesLoading: false,
            diExpertProfilesError: null,
          });
        } else {
          set({
            diExpertProfilesLoading: false,
            diExpertProfilesError: res.error ?? null,
          });
        }
        return res;
      } catch (err) {
        if (seq === expertProfilesReqSeq) {
          set({
            diExpertProfilesLoading: false,
            diExpertProfilesError: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      }
    },

    diDispatchCardBoard: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = projectEpoch;
      try {
        const view = await deepInquiryApi.dispatchCardBoard({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return view;
        if (view.ok && view.runId) {
          set((state) => ({
            diCardBoardsByRunId: {
              ...state.diCardBoardsByRunId,
              [view.runId]: view,
            },
          }));
        }
        return view;
      } catch {
        return null;
      }
    },

    diUpsertCardBoardView: (board) => {
      if (!board?.runId) return;
      set((state) => ({
        diCardBoardsByRunId: {
          ...state.diCardBoardsByRunId,
          [board.runId]: board,
        },
      }));
    },

    diSetProposalState: (proposalId, patch) => {
      let nextState: ProposalUiState | null = null;
      set((state) => {
        const prev = state.diProposalsById[proposalId] ?? { status: 'idle' };
        const merged: ProposalUiState = { ...prev, ...patch };
        if (merged.status === 'dismissed' || merged.status === 'started') {
          const { error: _ignored, ...clean } = merged;
          nextState = clean;
        } else {
          nextState = merged;
        }
        return { diProposalsById: { ...state.diProposalsById, [proposalId]: nextState } };
      });
      if (
        nextState &&
        ((nextState as ProposalUiState).status === 'dismissed' ||
          (nextState as ProposalUiState).status === 'started')
      ) {
        writePersistedProposalState(proposalId, nextState);
      }
    },

    diApplyStreamEvent: (event, opts) => {
      const activeProject = get().currentProject?.path;
      if (!activeProject || !sameProjectPath(activeProject, event.projectPath)) return;
      const delayMs = opts?.debounceMs ?? 0;
      const scheduleRefresh = (key: string, fn: () => void) => {
        if (delayMs > 0) {
          eventDebouncer.schedule(key, delayMs, fn);
        } else {
          fn();
        }
      };

      if (event.kind === 'sister-delta') {
        if (!event.runId || !event.cardId || (!event.resetStream && !event.deltaText)) return;
        const runId = event.runId;
        const cardId = event.cardId;
        const key = sisterStreamKey(runId, cardId);
        const delta = event.deltaText ?? '';
        const retrySet = retryingCardIdsByRunId.get(runId);
        const wasRetrying = retrySet?.delete(cardId) ?? false;
        if (retrySet && retrySet.size === 0) retryingCardIdsByRunId.delete(runId);
        const bgRetryCount = wasRetrying ? (retrySet?.size ?? 0) : undefined;
        let nextStreamingForPersist: Record<string, string> | null = null;
        set((state) => {
          const targetDetail =
            state.diDetailByRunId[runId] ??
            (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
          const patch = applyDeepInquiryRetryEvent(
            targetDetail,
            state.diRuns,
            state.diCurrentRunId,
            event,
            bgRetryCount,
          );
          const prev = event.resetStream ? '' : (state.diStreamingByCard[key] ?? '');
          const nextStreaming = { ...state.diStreamingByCard, [key]: prev + delta };
          nextStreamingForPersist = nextStreaming;
          return {
            diStreamingByCard: nextStreaming,
            ...(patch.changed
              ? {
                  diRuns: patch.runs,
                  ...(patch.detail
                    ? {
                        diDetailByRunId: { ...state.diDetailByRunId, [runId]: patch.detail },
                        ...(state.diCurrentRunId === runId
                          ? { diCurrentDetail: patch.detail }
                          : {}),
                      }
                    : {}),
                }
              : {}),
          };
        });
        if (nextStreamingForPersist) {
          streamPersister.schedule(activeProject, nextStreamingForPersist);
        }
        return;
      }

      if (event.kind === 'card-completed' && event.runId && event.cardId) {
        const runId = event.runId;
        const cardId = event.cardId;
        const key = sisterStreamKey(runId, cardId);
        const retrySet = retryingCardIdsByRunId.get(runId);
        const wasRetrying = retrySet?.delete(cardId) ?? false;
        if (retrySet && retrySet.size === 0) retryingCardIdsByRunId.delete(runId);
        const bgRetryCount = wasRetrying ? (retrySet?.size ?? 0) : undefined;
        let nextStreamingForPersist: Record<string, string> | null = null;
        set((state) => {
          const targetDetail =
            state.diDetailByRunId[runId] ??
            (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
          const retryPatch = applyDeepInquiryRetryEvent(
            targetDetail,
            state.diRuns,
            state.diCurrentRunId,
            event,
            bgRetryCount,
          );
          const hasStream = Object.prototype.hasOwnProperty.call(state.diStreamingByCard, key);
          if (!hasStream && !retryPatch.changed) return {};
          const nextStreaming = hasStream
            ? dropRecordKey(state.diStreamingByCard, key)
            : state.diStreamingByCard;
          if (hasStream) nextStreamingForPersist = nextStreaming;
          return {
            ...(hasStream ? { diStreamingByCard: nextStreaming } : {}),
            ...(retryPatch.changed
              ? {
                  diRuns: retryPatch.runs,
                  ...(retryPatch.detail
                    ? {
                        diDetailByRunId: { ...state.diDetailByRunId, [runId]: retryPatch.detail },
                        ...(state.diCurrentRunId === runId
                          ? { diCurrentDetail: retryPatch.detail }
                          : {}),
                      }
                    : {}),
                }
              : {}),
          };
        });
        if (nextStreamingForPersist) {
          streamPersister.schedule(activeProject, nextStreamingForPersist);
        }
      }

      if ((event.kind === 'card-retrying' || event.kind === 'node-retrying') && event.runId) {
        const runId = event.runId;
        const retryKey = event.cardId ?? event.nodeId ?? '__run__';
        let setForRun = retryingCardIdsByRunId.get(runId);
        if (!setForRun) {
          setForRun = new Set<string>();
          retryingCardIdsByRunId.set(runId, setForRun);
        }
        setForRun.add(retryKey);
        const bgRetryCount = setForRun.size;
        set((state) => {
          const targetDetail =
            state.diDetailByRunId[runId] ??
            (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
          const retryPatch = applyDeepInquiryRetryEvent(
            targetDetail,
            state.diRuns,
            state.diCurrentRunId,
            event,
            bgRetryCount,
          );
          if (!retryPatch.changed) return {};
          return {
            diRuns: retryPatch.runs,
            ...(retryPatch.detail
              ? {
                  diDetailByRunId: { ...state.diDetailByRunId, [runId]: retryPatch.detail },
                  ...(state.diCurrentRunId === runId ? { diCurrentDetail: retryPatch.detail } : {}),
                }
              : {}),
          };
        });
      }

      if (event.kind === 'reading-turn-updated') {
        scheduleRefresh('readingList', () => {
          void get().diLoadReadingSessions();
        });
        if (event.readingSessionId) {
          const targetSid = event.readingSessionId;
          const tracked =
            get().diCurrentReadingId === targetSid ||
            Boolean(get().diReadingDetailBySessionId[targetSid]);
          if (tracked) {
            scheduleRefresh(`reading:${targetSid}`, () => {
              void get().diOpenReadingSession(targetSid, undefined, { silent: true });
              if (hasWave18DeepInquiryBridge()) {
                void get().diLoadReadingDagGraph(targetSid);
              }
            });
          }
        }
        return;
      }

      const isWave18Milestone =
        event.kind === 'inquiry_milestone' ||
        event.kind === 'branch-awaiting-author' ||
        event.kind === 'limits-updated' ||
        event.kind === 'plan-changed' ||
        event.kind === 'gap-tree-updated';
      if (isWave18Milestone && event.runId) {
        set({
          diLastMilestoneEvent: {
            runId: event.runId,
            kind: event.kind,
            nodeId: event.nodeId,
            promptSummary: event.promptSummary,
            timestampMs: event.timestampMs ?? Date.now(),
          },
        });
      }

      scheduleRefresh('listRuns', () => {
        void get().diLoadRuns();
      });
      if (event.runId) {
        const targetRunId = event.runId;
        if (get().diCurrentRunId === targetRunId) {
          scheduleRefresh(`run:${targetRunId}`, () => {
            if (get().diCurrentRunId === targetRunId) {
              void get().diRefreshCurrentRun();
              if (isWave18Milestone && hasWave18DeepInquiryBridge()) {
                void get().diLoadLivingGapTree(targetRunId, { includeCoverageAudit: true });
              }
            }
          });
        } else {
          if (isWave18Milestone && hasWave18DeepInquiryBridge()) {
            scheduleRefresh(`tree:${targetRunId}`, () => {
              void get().diLoadLivingGapTree(targetRunId, {
                includeCoverageAudit: false,
                focusOnly: true,
              });
            });
          }
          if (get().diCardBoardsByRunId[targetRunId]) {
            const originEpoch = projectEpoch;
            const refreshBoard = () => {
              const seq = ++cardBoardReqSeq;
              latestCardBoardSeqByRunId.set(targetRunId, seq);
              void (async () => {
                try {
                  const detail = await deepInquiryApi.getRunDetail({
                    projectPath: activeProject,
                    runId: targetRunId,
                    includeApplyPlanCandidates: true,
                  });
                  if (
                    !detail.ok ||
                    latestCardBoardSeqByRunId.get(targetRunId) !== seq ||
                    !isCurrentProjectScope(originEpoch, activeProject)
                  )
                    return;
                  set((state) => {
                    const prevBoard = state.diCardBoardsByRunId[targetRunId];
                    if (!prevBoard) return {};
                    return {
                      diDetailByRunId: { ...state.diDetailByRunId, [targetRunId]: detail },
                      diCardBoardsByRunId: {
                        ...state.diCardBoardsByRunId,
                        [targetRunId]: {
                          ...prevBoard,
                          cards: detail.cards,
                          status:
                            detail.run?.status === 'completed'
                              ? 'completed'
                              : detail.run?.status === 'error'
                                ? 'partial_error'
                                : 'running',
                        },
                      },
                    };
                  });
                } catch {
                  // Ignore transient IPC failure during stream refresh
                }
              })();
            };
            scheduleRefresh(`board:${targetRunId}`, refreshBoard);
          }
        }
      }
    },
  };
};

let activeBoundBridge: DeepInquiryDesktopApi | null = null;
let activeBridgeUnsub: (() => void) | null = null;

/**
 * Ensures the active `window.closureDesktop?.deepInquiry` bridge is subscribed
 * to `diApplyStreamEvent`. Safe to call both at store creation time and inside
 * component mount effects (handles per-test `vi.stubGlobal('closureDesktop', ...)`).
 */
export function ensureDeepInquiryEventSubscription(store: StoreApi<SliceHost>): void {
  const currentBridge = getDeepInquiryBridgeOrNull();
  if (currentBridge === activeBoundBridge) return;
  if (activeBridgeUnsub) {
    try {
      activeBridgeUnsub();
    } catch {
      /* noop */
    }
    activeBridgeUnsub = null;
  }
  activeBoundBridge = currentBridge;
  if (currentBridge && typeof currentBridge.onEvent === 'function') {
    activeBridgeUnsub = currentBridge.onEvent((ev) => {
      store.getState().diApplyStreamEvent(ev, { debounceMs: 180 });
    });
  }
}
