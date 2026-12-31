import type { HostKernel } from '../kernel/kernelSessionMappings';
import { liveNativeChapterClaimChecks } from '../types/ownerGuards';
import { createSupportState } from './supportState';
import { createEnhancedConversationLifecycle } from './enhancedConversationLifecycle';
import { createRestoreEnhancedDialogue } from './restoreEnhancedDialogue';
import { createEnhancedResearchRestore } from './enhancedResearchRestore';
import { createEnhancedDialoguePreflight } from './enhancedDialoguePreflight';
import { createChapterWitnessAndCapture } from './chapterWitnessAndCapture';
import { createChapterExecutionQualify } from './chapterExecutionQualify';
import { createChapterReadonlyFallback } from './chapterReadonlyFallback';
import { createChapterAuthorProof } from './chapterAuthorProof';
import { createChapterCheckpointsSupport } from './chapterCheckpointsSupport';
import { createConfiguredOriginReader } from './configuredOriginReader';
import { createConfiguredRoleAndRetry } from './configuredRoleAndRetry';
import { createSelectedRoleCall } from './selectedRoleCall';
import { createOperationToolAutoProfile } from './operationToolAutoProfile';
import { createManualChapterWorldGuard } from './manualChapterWorldGuard';
import { createOperationToolRunner } from './operationToolRunner';
import { createSessionWitnessAndBookends } from './sessionWitnessAndBookends';

export function createHostEnhancedAndChapterSupport({ kernel }: { kernel: HostKernel }) {
  const state = createSupportState(kernel);
  const { enhancedConversationService, collectNativeProjectPreflightContext } =
    createEnhancedConversationLifecycle(kernel, state);
  const restoreEnhancedDialogue = createRestoreEnhancedDialogue(kernel, state, {
    enhancedConversationService,
  });
  const { researchReportInTx, restoreResearchReport } = createEnhancedResearchRestore(kernel, {
    enhancedConversationService,
  });
  const { prepareEnhancedDialoguePreflight, releaseEnhancedDialogue } =
    createEnhancedDialoguePreflight(kernel, state, {
      enhancedConversationService,
      collectNativeProjectPreflightContext,
      restoreEnhancedDialogue,
    });
  const { chapterAuthorBinding, chapterAuthorWitnessInTx, captureChapterExecution } =
    createChapterWitnessAndCapture(kernel, state);
  const readReadonlyFallbackRef: {
    current?: ReturnType<typeof createChapterReadonlyFallback>;
  } = {};
  const qualifyChapterExecution = createChapterExecutionQualify(
    kernel,
    state,
    () => readReadonlyFallbackRef.current!,
  );
  const readReadonlyFallbackInTx = createChapterReadonlyFallback(
    kernel,
    state,
    qualifyChapterExecution,
  );
  readReadonlyFallbackRef.current = readReadonlyFallbackInTx;
  const chapterAuthorProof = createChapterAuthorProof(kernel, state, { chapterAuthorBinding });
  const { chapterCheckpoints, enhancedOriginalWorkflowPendingInTx, enhancedGoalViewInTx } =
    createChapterCheckpointsSupport(kernel, state, {
      qualifyChapterExecution,
      readReadonlyFallbackInTx,
      chapterAuthorProof,
    });
  const hasActiveChapterClaimInHost = (claimId: string): boolean =>
    !kernel.mutable.state?.closed && chapterCheckpoints.hasActiveClaim(claimId);
  let hostClaimChecks = liveNativeChapterClaimChecks.get(state.normalizedHostProjectKey);
  if (!hostClaimChecks) {
    hostClaimChecks = new Set();
    liveNativeChapterClaimChecks.set(state.normalizedHostProjectKey, hostClaimChecks);
  }
  hostClaimChecks.add(hasActiveChapterClaimInHost);
  const { readConfiguredOriginInTx, discoverOperationFamilyInTx } = createConfiguredOriginReader(
    kernel,
    { readReadonlyFallbackInTx },
  );
  const { configuredRoleCap, resolveExplicitModelRetryInTx } = createConfiguredRoleAndRetry(
    kernel,
    state,
  );
  const selectedRoleCall = createSelectedRoleCall(kernel, state, {
    captureChapterExecution,
    readConfiguredOriginInTx,
    configuredRoleCap,
  });
  const { readProfileAutoSourceInTx, runAuthorProfileAutoOperationTool } =
    createOperationToolAutoProfile(kernel);
  const assertManualChapterWorldToolInTx = createManualChapterWorldGuard(kernel, {
    chapterCheckpoints,
  });
  const runOperationTool = createOperationToolRunner(kernel, {
    readConfiguredOriginInTx,
    runAuthorProfileAutoOperationTool,
    assertManualChapterWorldToolInTx,
  });
  const {
    readSessionWitness,
    assertSessionWitness,
    assertLiveOwnerLease,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
  } = createSessionWitnessAndBookends(kernel);

  const { late } = kernel;
  late.chapterAuthorActive = state.chapterAuthorActive;
  late.chapterAuthorWitnessInTx = chapterAuthorWitnessInTx;
  late.chapterOperationKey = state.chapterOperationKey;
  late.enhancedConversationService = enhancedConversationService;
  late.enhancedGoalContinuationControllers = state.enhancedGoalContinuationControllers;
  late.enhancedGoalControllers = state.enhancedGoalControllers;
  late.inChapterAuthorScope = state.inChapterAuthorScope;
  late.readConfiguredOriginInTx = readConfiguredOriginInTx;
  late.reconcileOrphanedChapterCheckpointsInTx = (tx, parentSessionId) =>
    chapterCheckpoints.reconcileOrphanedConsumed(tx, {
      ...(parentSessionId ? { parentSessionId } : {}),
      isLiveRunning: (sid) => state.isParentChainLiveInHost(sid),
    });

  return {
    enhancedGoalRestorers: state.enhancedGoalRestorers,
    enhancedConversations: state.enhancedConversations,
    enhancedConversationHooks: state.enhancedConversationHooks,
    enhancedConversationIntakes: state.enhancedConversationIntakes,
    safetyRefusalFallbackConversations: state.safetyRefusalFallbackConversations,
    deferredTurnFinishes: state.deferredTurnFinishes,
    enhancedConversationService,
    isNativeSafetyRefusalText: state.isNativeSafetyRefusalText,
    isNativeSafetyRefusalAssistantMessage: state.isNativeSafetyRefusalAssistantMessage,
    resolveRefusalRollbackPolicy: state.resolveRefusalRollbackPolicy,
    isNativeSafetyRefusalOutcome: state.isNativeSafetyRefusalOutcome,
    collectNativeProjectPreflightContext,
    restoreEnhancedDialogue,
    researchReportInTx,
    restoreResearchReport,
    enhancedForceEffectiveRefs: state.enhancedForceEffectiveRefs,
    enhancedInitialOutcomeRefs: state.enhancedInitialOutcomeRefs,
    prepareEnhancedDialoguePreflight,
    releaseEnhancedDialogue,
    enhancedGoalControllers: state.enhancedGoalControllers,
    enhancedGoalContinuationControllers: state.enhancedGoalContinuationControllers,
    enhancedActivities: state.enhancedActivities,
    enhancedDecisionLifetime: state.enhancedDecisionLifetime,
    retainEnhancedActivity: state.retainEnhancedActivity,
    enhancedSolverVisibility: state.enhancedSolverVisibility,
    enhancedDecisionContinuations: state.enhancedDecisionContinuations,
    enhancedPublishedDecisions: state.enhancedPublishedDecisions,
    enhancedGoalViewInTx,
    enhancedOriginalWorkflowPendingInTx,
    chapterAuthorActive: state.chapterAuthorActive,
    chapterCancellationCaptures: state.chapterCancellationCaptures,
    chapterCancellationWrites: state.chapterCancellationWrites,
    normalizedHostProjectKey: state.normalizedHostProjectKey,
    isParentChainLiveInHost: state.isParentChainLiveInHost,
    hasActiveChapterClaimInHost,
    chapterAuthorIntakes: state.chapterAuthorIntakes,
    chapterAuthorBinding,
    chapterOperationKey: state.chapterOperationKey,
    chapterExecutionRevision: state.chapterExecutionRevision,
    chapterRecord: state.chapterRecord,
    captureChapterExecution,
    readReadonlyFallbackInTx,
    chapterAuthorProof,
    chapterCheckpoints,
    readConfiguredOriginInTx,
    discoverOperationFamilyInTx,
    configuredRoleCap,
    retiredModelRetryCaptures: state.retiredModelRetryCaptures,
    resolveExplicitModelRetryInTx,
    modelRetryCalls: state.modelRetryCalls,
    selectedRoleCall,
    readProfileAutoSourceInTx,
    runOperationTool,
    readSessionWitness,
    assertSessionWitness,
    assertLiveOwnerLease,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
  };
}

export type HostEnhancedAndChapterSupport = ReturnType<typeof createHostEnhancedAndChapterSupport>;
