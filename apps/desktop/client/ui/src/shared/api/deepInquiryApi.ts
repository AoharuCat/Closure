import type {
  BranchDryRunMergeReport,
  BranchMergeSelection,
  CardBoardDispatchInput,
  CardBoardRunView,
  CraftCrystallizeLearnedSkillInput,
  CraftCrystallizeLearnedSkillResult,
  DeepInquiryAdoptSandboxInput,
  DeepInquiryAdoptSandboxResult,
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
  DeepInquiryGetLivingGapTreeInput,
  DeepInquiryGetLivingGapTreeResult,
  DeepInquiryListExpertProfilesInput,
  DeepInquiryListExpertProfilesResult,
  DeepInquiryListResult,
  DeepInquiryPlanChangeInput,
  DeepInquiryPlanChangeResult,
  DeepInquiryPromoteConsultationInput,
  DeepInquiryReadingDagActionInput,
  DeepInquiryReadingDagActionResult,
  DeepInquiryRunSummary,
  DeepInquiryStageApplyInput,
  DeepInquiryStageApplyResult,
  DeepInquirySteerInput,
  DeepInquirySteerResult,
  DeepInquiryStreamEvent,
  DeepInquiryUpdateLimitsInput,
  DeepInquiryUpdateLimitsResult,
  DeepReadingActionInput,
  DeepReadingDetailResult,
  DeepReadingListDocsInput,
  DeepReadingListDocsResult,
  DeepReadingListResult,
  DeepReadingStartInput,
  DeepReadingSyncToChatInput,
  DeepReadingSyncToChatResult,
  DeleteDeepInquiryRunResult,
  PromoteReadingNoteInput,
} from '@closure/shared-contracts';
import {
  bindDesktop,
  callDesktopFallback,
  getDesktopNamespace,
  hasDesktopMethod,
  subscribeDesktopEvent,
  toDesktopErrorMessage,
} from './callDesktop';

export type DeepInquiryRunSummaryWithArchive = DeepInquiryRunSummary & { archivedAtMs?: number };

export type DeepInquiryControlRequest = Omit<DeepInquiryControlInput, 'action'> & {
  action: DeepInquiryControlInput['action'] | 'retry-card';
  cardId?: string;
};

export function isDeepInquiryRunArchived(run: DeepInquiryRunSummary | null | undefined): boolean {
  const archivedAtMs = run?.archivedAtMs;
  return typeof archivedAtMs === 'number' && Number.isFinite(archivedAtMs) && archivedAtMs > 0;
}

export interface DeepInquiryBranchDryRunInput {
  projectPath: string;
  runId: string;
  selection?: BranchMergeSelection;
}
export interface DeepInquiryBranchDryRunResult {
  ok: boolean;
  report?: BranchDryRunMergeReport;
  error?: string;
}
export interface DeepInquiryBranchMergeInput {
  projectPath: string;
  runId: string;
  selection?: BranchMergeSelection;
  requireCleanDirectMerge?: boolean;
  commitMessage?: string;
  deleteBranchAfter?: boolean;
}
export interface DeepInquiryBranchGlobalProposalNote {
  opId: string;
  summary: string;
  content: string;
  domain?: string;
  createdAt: string;
  payload: Record<string, unknown>;
}
export interface DeepInquiryBranchMergeResult {
  ok: boolean;
  reason?: string;
  report?: BranchDryRunMergeReport;
  mergeCommitOid?: string;
  preMergeSnapshotOid?: string;
  writtenPaths?: string[];
  deletedPaths?: string[];
  globalProposalsToSurface?: DeepInquiryBranchGlobalProposalNote[];
  error?: string;
}
export interface DeepInquiryBranchDiscardInput {
  projectPath: string;
  runId: string;
}
export interface DeepInquiryBranchDiscardResult {
  ok: boolean;
  branchName?: string;
  refDeleted?: boolean;
  error?: string;
}

export interface ExtendedDeepInquiryApi extends Omit<DeepInquiryDesktopApi, 'controlRun'> {
  controlRun(input: DeepInquiryControlRequest): Promise<DeepInquiryControlResult>;
  archiveRun(projectPath: string, runId: string): Promise<DeepInquiryControlResult>;
  unarchiveRun(projectPath: string, runId: string): Promise<DeepInquiryControlResult>;
  deleteRun(projectPath: string, runId: string): Promise<DeleteDeepInquiryRunResult>;
  getLivingGapTree(
    input: DeepInquiryGetLivingGapTreeInput,
  ): Promise<DeepInquiryGetLivingGapTreeResult>;
  updateLimits(input: DeepInquiryUpdateLimitsInput): Promise<DeepInquiryUpdateLimitsResult>;
  planChange(input: DeepInquiryPlanChangeInput): Promise<DeepInquiryPlanChangeResult>;
  branchRuling(input: DeepInquiryBranchRulingInput): Promise<DeepInquiryBranchRulingResult>;
  readingDagAction(
    input: DeepInquiryReadingDagActionInput,
  ): Promise<DeepInquiryReadingDagActionResult>;
  listExpertProfiles(
    input?: DeepInquiryListExpertProfilesInput,
  ): Promise<DeepInquiryListExpertProfilesResult>;
  branchDryRun(input: DeepInquiryBranchDryRunInput): Promise<DeepInquiryBranchDryRunResult>;
  branchMerge(input: DeepInquiryBranchMergeInput): Promise<DeepInquiryBranchMergeResult>;
  branchDiscard(input: DeepInquiryBranchDiscardInput): Promise<DeepInquiryBranchDiscardResult>;
}

const readBridge = () => getDesktopNamespace('deepInquiry');

export const hasDeepInquiryBridge = (): boolean => Boolean(readBridge());
export const hasAuthorApplicationBridge = (): boolean =>
  hasDesktopMethod('research', 'authorStage');
export const getDeepInquiryBridgeOrNull = (): DeepInquiryDesktopApi | null =>
  (readBridge() as DeepInquiryDesktopApi | undefined) ?? null;

function readAdoptSandboxFn():
  | ((input: DeepInquiryAdoptSandboxInput) => Promise<DeepInquiryAdoptSandboxResult>)
  | undefined {
  const primary = readBridge()?.adoptSandboxToUndercurrent;
  if (typeof primary === 'function') return primary;
  const fallback = getDesktopNamespace('worldSimV2')?.adoptSandboxToUndercurrent;
  return typeof fallback === 'function' ? fallback : undefined;
}

export const hasAdoptSandboxToUndercurrentBridge = (): boolean =>
  typeof readAdoptSandboxFn() === 'function';

export async function adoptSandboxToUndercurrent(
  input: DeepInquiryAdoptSandboxInput,
): Promise<DeepInquiryAdoptSandboxResult> {
  const fn = readAdoptSandboxFn();
  if (!fn) return { ok: false, error: 'desktop adoptSandboxToUndercurrent bridge unavailable' };
  try {
    return await fn(input);
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}

const safeInquiry =
  <I, O extends { ok: boolean; error?: string }>(method: string) =>
  (input: I): Promise<O> =>
    callDesktopFallback(
      'deepInquiry',
      method as never,
      (err, unavailable) =>
        ({
          ok: false,
          error: unavailable ? `desktop ${method} bridge unavailable` : toDesktopErrorMessage(err),
        }) as O,
      input as never,
    ) as Promise<O>;

const reqControl = bindDesktop('deepInquiry', 'controlRun') as (
  input: DeepInquiryControlRequest,
) => Promise<DeepInquiryControlResult>;
export const archiveRun = (projectPath: string, runId: string): Promise<DeepInquiryControlResult> =>
  reqControl({ projectPath, runId, action: 'archive' });
export const unarchiveRun = (
  projectPath: string,
  runId: string,
): Promise<DeepInquiryControlResult> => reqControl({ projectPath, runId, action: 'unarchive' });
export const deleteRun = (
  projectPath: string,
  runId: string,
): Promise<DeleteDeepInquiryRunResult> =>
  bindDesktop(
    'deepInquiry',
    'deleteDeepInquiryRun',
    'desktop deleteDeepInquiryRun bridge unavailable',
  )({ projectPath, runId });

export const hasWave18DeepInquiryBridge = (): boolean =>
  (
    [
      'getLivingGapTree',
      'updateLimits',
      'planChange',
      'branchRuling',
      'readingDagAction',
      'listExpertProfiles',
    ] as const
  ).some((m) => hasDesktopMethod('deepInquiry', m));

export const getLivingGapTree = safeInquiry<
  DeepInquiryGetLivingGapTreeInput,
  DeepInquiryGetLivingGapTreeResult
>('getLivingGapTree');
export const planChange = safeInquiry<DeepInquiryPlanChangeInput, DeepInquiryPlanChangeResult>(
  'planChange',
);
export const branchRuling = safeInquiry<
  DeepInquiryBranchRulingInput,
  DeepInquiryBranchRulingResult
>('branchRuling');
export const readingDagAction = safeInquiry<
  DeepInquiryReadingDagActionInput,
  DeepInquiryReadingDagActionResult
>('readingDagAction');

export async function updateLimits(
  input: DeepInquiryUpdateLimitsInput,
): Promise<DeepInquiryUpdateLimitsResult> {
  const bridge = readBridge();
  if (!bridge) return { ok: false, error: 'desktop updateLimits bridge unavailable' };
  try {
    if (typeof bridge.updateLimits === 'function') return await bridge.updateLimits(input);
    if (typeof bridge.controlRun === 'function') {
      return await bridge.controlRun({
        projectPath: input.projectPath,
        runId: input.runId,
        action: 'update-limits',
        limitsPatch: input.limitsPatch,
        userInstructions: input.userInstructions,
      });
    }
    return { ok: false, error: 'desktop updateLimits bridge unavailable' };
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}

export async function listExpertProfiles(
  input?: DeepInquiryListExpertProfilesInput,
): Promise<DeepInquiryListExpertProfilesResult> {
  const fn = readBridge()?.listExpertProfiles;
  if (typeof fn !== 'function') return { ok: true, profiles: [] };
  try {
    const res = await fn(input);
    return {
      ok: Boolean(res?.ok),
      ...(res?.error ? { error: res.error } : {}),
      profiles: Array.isArray(res?.profiles) ? res.profiles : [],
    };
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err), profiles: [] };
  }
}

export const hasDeepInquiryBranchBridge = (): boolean =>
  (['branchDryRun', 'branchMerge', 'branchDiscard'] as const).some((m) =>
    hasDesktopMethod('deepInquiry', m),
  );

export const branchDryRun = safeInquiry<
  DeepInquiryBranchDryRunInput,
  DeepInquiryBranchDryRunResult
>('branchDryRun');
export const branchMerge = safeInquiry<DeepInquiryBranchMergeInput, DeepInquiryBranchMergeResult>(
  'branchMerge',
);
export const branchDiscard = safeInquiry<
  DeepInquiryBranchDiscardInput,
  DeepInquiryBranchDiscardResult
>('branchDiscard');

export const crystallizeLearnedSkill = (
  input: CraftCrystallizeLearnedSkillInput,
): Promise<CraftCrystallizeLearnedSkillResult> =>
  callDesktopFallback(
    'craft',
    'crystallizeLearnedSkill',
    (err, unavailable): CraftCrystallizeLearnedSkillResult => ({
      ok: false,
      slug: '',
      descriptionTruncated: false,
      security: { verdict: 'clean', findings: [], blockedReasons: [], warnings: [] },
      error: unavailable
        ? 'desktop craft.crystallizeLearnedSkill bridge unavailable'
        : toDesktopErrorMessage(err),
    }),
    input,
  );

export async function listReadingDocs(
  input: DeepReadingListDocsInput,
): Promise<DeepReadingListDocsResult> {
  const fn = readBridge()?.listReadingDocs;
  if (typeof fn !== 'function') {
    return { ok: false, docs: [], error: 'desktop listReadingDocs bridge unavailable' };
  }
  try {
    const res = await fn(input);
    return {
      ok: Boolean(res?.ok),
      docs: Array.isArray(res?.docs) ? res.docs : [],
      ...(res?.error ? { error: res.error } : {}),
    };
  } catch (err) {
    return { ok: false, docs: [], error: toDesktopErrorMessage(err) };
  }
}

export async function syncReadingTurnToChat(
  input: DeepReadingSyncToChatInput,
): Promise<DeepReadingSyncToChatResult> {
  const fn = readBridge()?.syncReadingTurnToChat;
  if (typeof fn !== 'function') {
    return {
      ok: false,
      notified: false,
      error: 'desktop syncReadingTurnToChat bridge unavailable',
    };
  }
  try {
    const res = await fn(input);
    return {
      ok: Boolean(res?.ok),
      notified: Boolean(res?.notified),
      ...(res?.targetSessionId ? { targetSessionId: res.targetSessionId } : {}),
      ...(res?.error ? { error: res.error } : {}),
    };
  } catch (err) {
    return { ok: false, notified: false, error: toDesktopErrorMessage(err) };
  }
}

export const deepInquiryApi: ExtendedDeepInquiryApi = {
  createRun: bindDesktop('deepInquiry', 'createRun') as (
    input: DeepInquiryCreateInput,
  ) => Promise<DeepInquiryCreateResult>,
  listRuns: bindDesktop('deepInquiry', 'listRuns') as (input: {
    projectPath: string;
  }) => Promise<DeepInquiryListResult>,
  getRunDetail: bindDesktop('deepInquiry', 'getRunDetail') as (input: {
    projectPath: string;
    runId: string;
  }) => Promise<DeepInquiryDetailResult>,
  controlRun: reqControl,
  archiveRun,
  unarchiveRun,
  deleteRun,
  getLivingGapTree,
  updateLimits,
  planChange,
  branchRuling,
  readingDagAction,
  listExpertProfiles,
  branchDryRun,
  branchMerge,
  branchDiscard,
  sendSteerMessage: bindDesktop('deepInquiry', 'sendSteerMessage') as (
    input: DeepInquirySteerInput,
  ) => Promise<DeepInquirySteerResult>,
  markSeen: bindDesktop('deepInquiry', 'markSeen'),
  submitDecision: bindDesktop('deepInquiry', 'submitDecision') as (
    input: DeepInquiryDecisionInput,
  ) => Promise<DeepInquiryDecisionResult>,
  consultCard: bindDesktop('deepInquiry', 'consultCard') as (
    input: DeepInquiryConsultInput,
  ) => Promise<DeepInquiryConsultResult>,
  promoteConsultation: bindDesktop('deepInquiry', 'promoteConsultation') as (
    input: DeepInquiryPromoteConsultationInput,
  ) => Promise<DeepInquiryDetailResult>,
  stageApplyPlan: bindDesktop('deepInquiry', 'stageApplyPlan') as (
    input: DeepInquiryStageApplyInput,
  ) => Promise<DeepInquiryStageApplyResult>,
  startReading: bindDesktop('deepInquiry', 'startReading') as (
    input: DeepReadingStartInput,
  ) => Promise<DeepReadingDetailResult>,
  listReadingDocs,
  syncReadingTurnToChat,
  runReadingAction: bindDesktop('deepInquiry', 'runReadingAction') as (
    input: DeepReadingActionInput,
  ) => Promise<DeepReadingDetailResult>,
  listReadingSessions: bindDesktop('deepInquiry', 'listReadingSessions') as (input: {
    projectPath: string;
  }) => Promise<DeepReadingListResult>,
  getReadingDetail: bindDesktop('deepInquiry', 'getReadingDetail') as (input: {
    projectPath: string;
    sessionId: string;
    physicalPage?: number;
  }) => Promise<DeepReadingDetailResult>,
  promoteNoteToInquiry: bindDesktop('deepInquiry', 'promoteNoteToInquiry') as (
    input: PromoteReadingNoteInput,
  ) => Promise<DeepInquiryCreateResult>,
  dispatchCardBoard: bindDesktop('deepInquiry', 'dispatchCardBoard') as (
    input: CardBoardDispatchInput,
  ) => Promise<CardBoardRunView>,
  adoptSandboxToUndercurrent,
  onEvent: (listener: (event: DeepInquiryStreamEvent) => void) =>
    subscribeDesktopEvent('deepInquiry', 'onEvent', listener),
};
