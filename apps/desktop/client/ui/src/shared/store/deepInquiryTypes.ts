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
  DeepInquiryControlResult,
  DeepInquiryCreateInput,
  DeepInquiryCreateResult,
  DeepInquiryDecisionInput,
  DeepInquiryDecisionResult,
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
import type {
  DeepInquiryBranchDiscardResult,
  DeepInquiryBranchDryRunResult,
  DeepInquiryBranchMergeResult,
  DeepInquiryControlRequest,
} from '../api/deepInquiryApi';
import type {
  DeepInquiryCardDraft,
  DeepInquiryProposalKeyInput,
  DeepInquiryRunDraft,
  DeepReadingSessionDraft,
  ProposalUiState,
} from './deepInquiryMultiOpenHelpers';

export type {
  DeepInquiryCardDraft,
  DeepInquiryProposalKeyInput,
  DeepInquiryRunDraft,
  DeepReadingSessionDraft,
  ProposalUiState,
};

export type DeepInquiryWorkbenchMode = 'inquiry' | 'read' | 'legacy';
export type DeepInquiryDetailTabTarget =
  'dag' | 'sisters' | 'contradictions' | 'divergence' | 'coverage' | 'report';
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

export function sisterStreamKey(runId: string, cardId: string): string {
  return `${runId}:${cardId}`;
}

export interface DeepInquiryStoreState {
  diWorkbenchMode: DeepInquiryWorkbenchMode;
  diRuns: DeepInquiryRunSummary[];
  diShadowSlotUsage: DeepInquiryShadowSlotUsage | null;
  diRunsLoading: boolean;
  diRunsError: string | null;
  diOpenRunIds: string[];
  diOpenReadingIds: string[];
  diCurrentRunId: string | null;
  diCurrentDetail: DeepInquiryDetailResult | null;
  diDetailByRunId: Record<string, DeepInquiryDetailResult>;
  diDetailLoading: boolean;
  diDetailError: string | null;
  diDetailErrorByRunId: Record<string, string>;
  diStreamingByCard: Record<string, string>;
  diRetryingCardKeys: Record<string, boolean>;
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
  diReadingDagGraph: ReadingDagGraphSnapshot | null;
  diReadingDagGraphBySessionId: Record<string, ReadingDagGraphSnapshot>;
  diReadingDagLoading: boolean;
  diRunDraftByRunId: Record<string, DeepInquiryRunDraft>;
  diCardDraftByKey: Record<string, DeepInquiryCardDraft>;
  diReadingDraftBySessionId: Record<string, DeepReadingSessionDraft>;
  diExpertProfiles: ExpertProfileCatalogItem[];
  diExpertProfilesLoading: boolean;
  diExpertProfilesError: string | null;
  diBranchDryRunByRunId: Record<string, BranchDryRunMergeReport>;
  diBranchBusyByRunId: Record<string, DeepInquiryBranchActionBusyKind>;
  diBranchErrorByRunId: Record<string, string>;
  diCardBoardsByRunId: Record<string, CardBoardRunView>;
  diProposalsById: Record<string, ProposalUiState>;
  diOpenWorkbenchTick: number;
  diPendingDetailTab: DeepInquiryDetailTabTarget | null;
  diPendingFocusCardId: string | null;

  diSetWorkbenchMode: (mode: DeepInquiryWorkbenchMode) => void;
  diRequestOpenWorkbench: (opts?: {
    mode?: DeepInquiryWorkbenchMode;
    runId?: string;
    readingSessionId?: string | null;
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
    input: Omit<DeepInquiryControlRequest, 'projectPath'> & { projectPath?: string },
  ) => Promise<DeepInquiryControlResult | null>;
  diArchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  diUnarchiveRun: (runId: string) => Promise<DeepInquiryControlResult | null>;
  diDeleteRun: (runId: string) => Promise<DeleteDeepInquiryRunResult | null>;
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
  diLoadReadingDagGraph: (sessionId?: string) => Promise<ReadingDagGraphSnapshot | null>;
  diRunReadingDagAction: (
    input: DeepInquiryReadingDagMutationInput,
  ) => Promise<DeepInquiryReadingDagActionResult | null>;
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

export const INITIAL_DI_STATE = {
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
  diRetryingCardKeys: {} as Record<string, boolean>,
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
