import {
  atlasSyncProposeParamsSchema,
  atlasSyncCommandSchema,
  resolveEnhancedGenerationForTrack,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { createNativeDecisionExecutor } from '../nativeDecisionExecutor';
import { qualifyNativeEnhancedDecision } from '../nativeEnhancedDecisionQualification';
import {
  resolveNativeEnhancedClassificationPolicy,
  evaluateNativePreflightSources,
  createNativeEnhancedClassification,
} from '../nativeEnhancedClassification';
import {
  chapterGoalLocator,
  prepareNativeEnhancedChapter,
  readNativeEnhancedChapterMaterial,
  readNativeEnhancedChapterPublication,
} from '../nativeEnhancedChapter';
import {
  createNativeEnhancedFileQualifier,
  type SolverVisibility,
  withNativeEnhancedSolverVisibility,
} from '../nativeEnhancedVisibility';
import {
  prepareNativeEnhancedMedia,
  classifyNativeEnhancedInputMedia,
} from '../nativeEnhancedMedia';
import type { NativeEnhancedConversationReceipt } from '../nativeEnhancedConversation';
import { withdrawStaleQueuedCompactions } from '../compactionInboxHygiene';
import {
  type NativeEnhancedResearchReportIntake,
  installNativeEnhancedResearchReportSchema,
  writeNativeEnhancedResearchReportIntake,
  readNativeEnhancedResearchReportIntake,
} from '../nativeEnhancedResearchReport';
import {
  qualifyNativeEnhancedProjectFile,
  readNativeEnhancedProjectFile,
} from '../nativeEnhancedProjectFiles';
import { createNativeEnhancedDynamicMaterial } from '../nativeEnhancedDynamicMaterial';
import { createNativeContentRatingStore } from '../nativeContentRatingStore';
import { createNativeContentRatingService } from '../nativeContentRating';
import { nativeDecisionIdentity } from '../nativeDecisionIdentity';
import { assertNativeEnhancedAuthorAction } from '../nativeEnhancedAuthorAction';
import {
  type EnhancedStopReason,
  EnhancedHostStopError,
  type EnhancedCandidate,
} from '@closure/desktop-agent';
import { runNativeEnhancedGoal as driveNativeEnhancedGoal } from '../nativeEnhancedGoal';
import {
  bindNativeEnhancedBudget,
  nativeEnhancedBudgetFailureDimension,
  addNativeEnhancedBudgetInTx,
} from '../nativeEnhancedBudget';
import type { PiNativeEnhancedGoalRunInput } from '@closure/shared-contracts';
import { nativeEnhancedDecisionOperationId } from '../nativeEnhancedDecisionAdmission';
import {
  assertNativeEnhancedDecisionModelsCurrent,
  selectNativeDirectAssignments,
  nativeEnhancedGeneratorAvailable,
} from '../nativeEnhancedCapture';
import { readModelConfigFromDisk } from '../../../ipc/configIpc';
import { resolveProjectEffectiveRatingTrack } from '../../../core/showcaseExecutionPolicy';
import { resolveEnhancedConfigForSessionTrack } from '../../../ipc/dualTrackShellHelpers';
import { getLogger } from '../../../logger';
import {
  readNativeEnhancedGoalState,
  nativeEnhancedGoalId,
  writeNativeEnhancedGoalState,
  nativeEnhancedGoalView,
  type EnhancedGoalTriggerReason,
} from '../nativeEnhancedGoalStore';
import {
  nativeEnhancedRole,
  consumeNativeEnhancedAttempt,
  issueNativeEnhancedAttempt,
} from '../nativeEnhancedAttempts';
import {
  carrierKeyForSelection,
  withNativeEnhancedCarrierLease,
} from '../nativeEnhancedCarrierGuard';
import { AtlasReadWork } from '../../../atlas/nativeRead';
import { qualifyAtlasSyncSource, captureAtlasSyncCoverage } from '../../../atlas/syncReview';
import {
  captureAtlasSyncProducerInTx,
  atlasSyncProposedResultSchema,
  resolveAtlasSyncProposalInTx,
  stableReviewTask,
  readNativeAtlasSyncReviewInTx,
  atlasSyncRetainedReviewSchema,
} from '../nativeAtlasSyncReview';
import {
  qualifySource,
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
  reportProjectDocumentSaved,
} from '../../../fs/sourceObserver';
import { readNativeResearchManifest as reopenNativeResearchManifest } from '../nativeResearchManifest';
import {
  readSourceUpdateActionHistoryInTx,
  type SourceUpdateResumePlan,
  sourceUpdateResumeRequestId,
  SOURCE_UPDATE_RESUME_KIND,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
} from '../sourceUpdateResumeFacts';
import { readWorkbenchChildRoundAction, readWorkbenchChildRound } from '../workbenchChildRounds';
import {
  consumeNativeManualChapterCapture,
  manualChapterOperation,
  readNativeManualChapterInTx,
  MANUAL_CHAPTER_REVISION,
  assertNativeManualChapterCurrentInTx,
  MANUAL_CHAPTER_QUESTION_KIND,
  MANUAL_CHAPTER_ANSWER_KIND,
} from '../nativeManualChapterAction';
import {
  projectNativeManualChapterInTx,
  MANUAL_CHAPTER_RESULT_KIND,
} from '../nativeManualChapterRead';
import {
  consumeNativeSourceUpdateCapture,
  sourceUpdateOperation,
  validateNativeSourceUpdateArtifact,
  readNativeSourceUpdateInTx,
  sourceUpdatePromptVariables,
  SOURCE_UPDATE_REVISION,
  assertNativeSourceUpdateCurrentInTx,
  SOURCE_UPDATE_CLAIM_KIND,
  SOURCE_UPDATE_RESULT_KIND,
} from '../sourceUpdateActions';
import { SOURCE_UPDATE_ENHANCED_FIELDS } from '../../sourceUpdates/sourceUpdateEnhancedConsumer';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '../nativeEnhancedSummary';
import {
  type ArchivableNativeEnhancedGoalState,
  classifyEnhancedStopReason,
  collectLiveEnhancedGoalIds,
  collectWildcardEnhancedGoalViewsInTx,
  deriveEnhancedGoalTargetKey,
  isEnhancedGoalStopSaveState,
  parseArchivedGoalRow,
  reconcileOrphanEnhancedGoalsInTx,
  resolveEnhancedGoalTargetChapterIds,
  supersedePriorEnhancedGoalsInTx,
} from '../enhancedGoalLifecycle';
import { loadAgentPrompt, renderTemplate, parseAxisExtraction } from '@closure/desktop-agent';
import { readChapterSource } from '../../../db/chapterChunkIndexer';
import { readNativeConsumedFile } from '../../../fs/nativeConsumedFiles';
import { getProject } from '../../../db/projectRepository';
import {
  runSourceUpdateStages,
  readSourceUpdateStageState,
  SOURCE_UPDATE_STAGE_ORDER,
} from '../../sourceUpdates/sourceUpdateProducer';
import {
  readPreparedNativeSourceUpdateDetached,
  projectNativeSourceUpdateInTx,
  readNativeSourceUpdateDetached,
  findNativeSourceUpdatesDetached,
  findSourceUpdateResumeDetached,
} from '../sourceUpdateRead';
import {
  workbenchSourceUpdateStartInputSchema,
  type WorkbenchSourceUpdateView,
  workbenchSourceUpdateActionInputSchema,
} from '@closure/shared-contracts';
import {
  workbenchChildRoundActionInputSchema,
  workbenchChildRoundTargetInputSchema,
} from '@closure/shared-contracts';
import type { DiscussionClaimOrigin } from '../workbenchDiscussionPlans';
import {
  createWorkbenchTaskViewReader,
  type WorkbenchTaskViewAncestor,
  type WorkbenchTaskViewSourceConstraint,
} from '../workbenchTaskView';
import { createWorkbenchPorts } from '../workbenchHost';
import { readWorkbenchInputOrigin } from '../workbenchInputOrigin';
import { captureNativeSourceUpdateModelRetry } from '../nativeModelRetry';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import * as yaml from 'yaml';
import { invalidateParsedProjectDocumentCache } from '../../../sync';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { isProjectLockHeld } from '../../../fs/projectWriteLock';
import type { ConversationId } from '@earendil-works/pi-durable';
import type {
  Json,
  PiNativeOperationRef,
  PiNativeOperationOneShotInput,
  PiNativeOperationToolInput,
  PiNativeOccurrenceContext,
} from '@closure/shared-contracts';
import type {
  PiNativeChapterSourceMutationReceipt,
  PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { loadProject } from '../../../sync';
import { withProjectLock } from '../../../fs/projectWriteLock';
import { resolveModel } from '../../../ipc/modelGatewayIpc';
import { readNativeForkPoint } from '../nativeBranchOrigin';
import { readNativeMentionByteAssemblyDetached } from '../nativeManualChapterRead';
import { isCliProtocol } from '@closure/shared-contracts';
import {
  parseNativeLiveToolOccurrence,
  qualifyNativeOriginalAnswer,
} from '../nativeOriginalRequestWitness';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '../runBudget';
import {
  parseNativeConfiguredRole,
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
  type NativeOperationSnapshot,
  parseNativeOperationSnapshot,
} from '../nativeOperation';
import { readTurnControls } from '../piBlobStore';
import {
  nativeSourceHash,
  nativeSourceJson,
  withCurrentNativeToolSourceGuard,
} from '../nativeOperationTool';
import {
  createNativeChapterSourceValidator,
  readNativeChapterWorldSource,
  assertNativeChapterSourceReceiptsCurrent,
  nativeChapterSourceMutationReceiptSchema,
  readNativeChapterProjectDocumentWithSha,
  nativeChapterCandidateMutation,
} from '../../nativeChapterSourceReceipt';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import {
  CHAPTER_AUTHOR_CONTINUATION,
  type NativeChapterAuthorContinuation,
} from '../nativeChapterAuthorContinuation';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { withNativeReadonlySnapshot } from '../nativeReadonlySnapshot';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import { readNativeManualChapterLandingInTx } from '../nativeManualChapterLanding';
import {
  BUILTIN_ENHANCED_GOAL_RESTORERS,
  type ChapterAuthor,
  type ConfiguredOrigin,
  type DialogueHostAllPorts,
  exactToolSubset,
  type NativeTurnControls,
  permitsNativeMode,
  sessionRefusal,
  type SourceUpdateRecoveryIntent,
  TURN_CONTROLS_REVISION,
} from './typesAndGuards';
import type { HostKernel } from './hostKernel';
import type { HostEnhancedAndChapterSupport } from './hostEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from './hostToolsAndProjection';
import type { HostTurnEngine } from './hostTurnEngine';
import type { HostWorkflowSupport } from './hostWorkflowSupport';
import type { CorePortKeys } from './hostCorePorts';

export function createHostDomainAndEnhancedPorts(deps: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
  turnEngine: HostTurnEngine;
  workflow: HostWorkflowSupport;
}): Omit<DialogueHostAllPorts, CorePortKeys> {
  const {
    actor,
    assertProject,
    completedRootReadPurpose,
    enhancedPreflightOutcomes,
    enhancedSourceUpdateOwners,
    ensureHost,
    exactOperationBindingInTx,
    externalTurns,
    late,
    log,
    mutable,
    now,
    options,
    projectOperationUsageInTx,
    projectPath,
    readMappedConversationId,
    readOperationSourceReceiptsInTx,
    resolveConversation,
    sourceUpdateAdmissions,
    sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
    sourceUpdateReconciliations,
    sourceUpdateRecoveryHistoryHash,
    workbenchCheckpoints,
    workbenchInputs,
  } = deps.kernel;
  const {
    chapterAuthorActive,
    chapterAuthorBinding,
    chapterAuthorIntakes,
    chapterAuthorProof,
    chapterCancellationCaptures,
    chapterCancellationWrites,
    chapterCheckpoints,
    chapterOperationKey,
    chapterRecord,
    collectNativeProjectPreflightContext,
    enhancedConversationService,
    enhancedDecisionContinuations,
    enhancedDecisionLifetime,
    enhancedForceEffectiveRefs,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    enhancedGoalRestorers,
    enhancedGoalViewInTx,
    enhancedInitialOutcomeRefs,
    enhancedOriginalWorkflowPendingInTx,
    enhancedPublishedDecisions,
    enhancedSolverVisibility,
    isNativeSafetyRefusalText,
    readConfiguredOriginInTx,
    readProfileAutoSourceInTx,
    researchReportInTx,
    restoreEnhancedDialogue,
    restoreResearchReport,
    retainEnhancedActivity,
    runOperationTool,
  } = deps.enhanced;
  const { partitionNativeMcpTools } = deps.tools;
  const { finishNativeTurn } = deps.turnEngine;
  const {
    assertSourceUpdateRecoveryInTx,
    atlasSyncHeld,
    atlasSyncLive,
    atlasSyncSource,
    buildEnhancedWorldConsumer,
    captureResearchManifest,
    discussionPlans,
    installSourceUpdateRecoveryWriter,
    installSourceUpdateResumeWriter,
    readContextQuestions,
    readQuestionOperationBindingInTx,
    readSourceUpdateAxisCompletions,
    readSourceUpdatePublication,
    researchReadGuards,
    sourceUpdatePublish,
    sourceUpdateRecoveryIntents,
    sourceUpdateResumeIntents,
    sourceUpdateResumePlanInTx,
    sourceUpdateValidate,
    summaryBindingHash,
    summaryOccurrenceInTx,
  } = deps.workflow;
  return {
    async runNativeEnhancedResearchReport(input, runner) {
      assertProject(input.operation.projectPath);
      input.abort.throwIfAborted();
      const host = await ensureHost();
      const intake = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.toolOccurrence,
        );
        if (!root.snapshot.enhancedGeneration) return undefined;
        if (input.toolOccurrence.toolName !== 'dispatch_researcher')
          throw new Error('native-enhanced-research-report-dispatch-required');
        readConfiguredOriginInTx(host, tx, {
          kind: 'operation',
          operation: input.operation,
          role: 'research-report',
          toolOccurrence: input.toolOccurrence,
        });
        for (const role of ['search-boost-searcher-agent', 'search-boost-summarizer-agent'])
          if (!root.snapshot.roles[role])
            throw new Error('native-enhanced-research-report-role-unavailable');
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(input.toolOccurrence.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const call = assistant?.model?.[0]?.content?.filter(
          (part: { type: string }) => part.type === 'toolCall',
        )[input.toolOccurrence.callIndex];
        const params = call?.arguments;
        if (
          call?.id !== input.toolOccurrence.callId ||
          call.name !== 'dispatch_researcher' ||
          !isPlainObject(params) ||
          typeof params.researchQuestion !== 'string' ||
          (!params.workflow && (!Array.isArray(params.tasks) || params.tasks.length === 0))
        )
          throw new Error('native-enhanced-research-report-arguments-unavailable');
        const binding = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          root.conversationId,
          input.operation.originalRequestId,
        );
        if (!binding) throw new Error('native-enhanced-research-report-binding-unavailable');
        const ref = {
          operation: input.operation,
          goalKey: `research-report:${nativeSourceHash(input.toolOccurrence)}`,
        };
        const captured: NativeEnhancedResearchReportIntake = {
          version: 1,
          ref,
          occurrence: input.toolOccurrence,
          params: structuredClone(params) as Record<string, Json>,
          bindingSha256: nativeSourceHash(JSON.parse(binding.binding_json)),
          original: JSON.stringify({
            systemPrompt:
              'Complete the original authorized finite research dispatch and deliver its complete evidence report. Preserve the supplied workflow, tasks, source constraints, alternatives and negations. Unverified normal drafts and solver history are private.',
            content: JSON.stringify(params),
            history: [],
          }),
        };
        installNativeEnhancedResearchReportSchema(tx);
        writeNativeEnhancedResearchReportIntake(tx, captured);
        return captured;
      });
      if (!intake) return undefined;
      const descriptor = {
        ref: intake.ref,
        family: 'research' as const,
        role: 'research-report',
        fields: [{ name: 'content', type: 'string' as const }],
        materials: [],
        toolOccurrence: intake.occurrence,
      };
      const restored = await restoreResearchReport(host, descriptor, input.abort, runner);
      const goal = await late.ports.runNativeEnhancedGoal!(
        { ...descriptor, abort: input.abort, validateSource: restored.validateSource },
        restored.consumer,
      );
      if (!goal.view.completed || goal.view.publication !== 'confirmed' || !goal.receipt)
        throw new Error('native-enhanced-dialogue-goal-pending', { cause: goal });
      const published = goal.receipt as unknown as NativeEnhancedConversationReceipt;
      const entry = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        published.entryId,
        Number(published.conversationId),
      );
      const data = entry ? JSON.parse(entry.record).data : undefined;
      if (data?.publication !== 'tool-report' || typeof data.content !== 'string')
        throw new Error('native-enhanced-research-report-released-content-unavailable');
      return { content: data.content, ref: intake.ref, receipt: goal.receipt };
    },
    async restoreNativeEnhancedResearchReport(input, signal, prepareRunner) {
      assertProject(input.ref.operation.projectPath);
      signal.throwIfAborted();
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        installNativeEnhancedResearchReportSchema(tx);
        const intake = readNativeEnhancedResearchReportIntake(tx, input.ref);
        if (!intake) throw new Error('native-enhanced-research-report-intake-unavailable');
        const root = researchReportInTx(host, tx, intake);
        return {
          operation: intake.ref.operation,
          toolOccurrence: intake.occurrence,
          params: intake.params,
          modelRef: parseNativeConfiguredRole(root.snapshot.roles['research-report']).modelRef,
        };
      });
      const runner = await prepareRunner(original);
      return restoreResearchReport(host, input, signal, runner);
    },
    async restoreNativeEnhancedDialogue(input, signal, tools) {
      assertProject(input.ref.operation.projectPath);
      signal.throwIfAborted();
      return restoreEnhancedDialogue(await ensureHost(), input, signal, tools, undefined, {
        emitPublishedAssistant: true,
      });
    },
    async proposeNativeAtlasSync(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_propose', work);
      const params = atlasSyncProposeParamsSchema.parse(input.params);
      const producer = withNativeReadonlySnapshot(projectPath, (tx) =>
        captureAtlasSyncProducerInTx(tx, held.original, params, work),
      );
      const command = atlasSyncCommandSchema.parse({
        ...params.edit,
        projectId: held.native.projectId,
        actor: { id: actor, kind: 'ai' as const },
        operationId: `atlas-sync:${nativeSourceHash({ operation: input.operation, occurrence: input.toolOccurrence })}`,
      });
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command,
        selection: params.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      held.assertHeld();
      source.assertSourcesCurrent();
      const selection = {
        operation: input.operation,
        occurrence: input.toolOccurrence,
        commandSha256: source.proposal.commandSha256,
        basisSha256: source.proposal.basisSha256,
      };
      const result = atlasSyncProposedResultSchema.parse({
        kind: 'atlas-sync-proposed',
        version: 1,
        proposal: source.proposal,
        selection,
        producer,
      });
      return { selection: result.selection, result: nativeSourceJson(result) };
    },
    async prepareNativeAtlasSyncReviewChild(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_review', work);
      if (nativeSourceHash(input.selection.operation) !== nativeSourceHash(input.operation))
        throw new Error('native-atlas-sync-same-parent-required');
      const resolved = withNativeReadonlySnapshot(projectPath, (tx) => {
        captureAtlasSyncProducerInTx(tx, held.original, { proposal: input.selection }, work);
        readConfiguredOriginInTx(held.held, tx, {
          kind: 'operation',
          operation: input.operation,
          role: 'atlas-sync-review-agent',
          toolOccurrence: input.toolOccurrence,
        });
        return resolveAtlasSyncProposalInTx(tx, input.selection, work);
      });
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command: resolved.proposal.command,
        selection: resolved.proposal.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      if (nativeSourceHash(source.proposal) !== nativeSourceHash(resolved.proposal))
        throw new Error('native-atlas-sync-proposal-stale');
      const coverage = captureAtlasSyncCoverage(source);
      held.assertHeld();
      source.assertSourcesCurrent();
      return {
        operation: {
          ref: input.operation,
          role: 'atlas-sync-review-agent',
          source: 'atlas-sync-review',
          invocationKey: `atlas-sync-review:${input.childSessionId}`,
          attempt: 1,
          toolOccurrence: input.toolOccurrence,
          validateSource: async () => {
            held.assertHeld();
            held.validateParentRequest();
          },
        },
        request: { proposal: resolved.locator },
        promptVars: { atlasSyncInput: stableReviewTask(source.proposal, coverage) },
      };
    },
    async readNativeAtlasSyncReview(input) {
      const prepared = await atlasSyncSource(input);
      prepared.assertHeld();
      const result = withNativeReadonlySnapshot(projectPath, (tx) =>
        readNativeAtlasSyncReviewInTx(tx, input, prepared.work, prepared.source),
      );
      prepared.assertHeld();
      prepared.source.assertSourcesCurrent();
      return result;
    },
    async completeNativeAtlasSyncReview(input) {
      const work = new AtlasReadWork(input.signal),
        held = await atlasSyncLive(input, 'atlas_sync_review', work);
      const resolved = withNativeReadonlySnapshot(projectPath, (tx) =>
        resolveAtlasSyncProposalInTx(tx, input.selection, work),
      );
      if (
        nativeSourceHash(input.selection.operation) !== nativeSourceHash(input.operation) ||
        nativeSourceHash(input.child.operation) !== nativeSourceHash(input.operation)
      )
        throw new Error('native-atlas-sync-same-parent-required');
      const source = await qualifyAtlasSyncSource({
        installation: held.native,
        command: resolved.proposal.command,
        selection: resolved.proposal.selection,
        readAcceptedPublication: held.publication,
        work,
      });
      held.assertHeld();
      held.original.assertCurrent();
      const result = withNativeReadonlySnapshot(projectPath, (tx) => {
        const producer = captureAtlasSyncProducerInTx(
          tx,
          held.original,
          { proposal: input.selection },
          work,
        );
        const review = readNativeAtlasSyncReviewInTx(
          tx,
          { proposal: resolved.locator, child: input.child },
          work,
          source,
        );
        return atlasSyncRetainedReviewSchema.parse({
          kind: 'atlas-sync-review',
          version: 1,
          proposal: resolved.locator,
          child: input.child,
          review,
          producer,
        });
      });
      held.assertHeld();
      source.assertSourcesCurrent();
      return nativeSourceJson(result);
    },
    async applyNativeAtlasSync(input) {
      assertProject(input.operation.projectPath);
      if (input.toolOccurrence.toolName !== 'atlas_sync_apply')
        throw new Error('native-atlas-sync-apply-purpose');
      const held = atlasSyncHeld(input.signal);
      // Receipt lookup stays first. Only the fresh source branch below creates
      // a parent-scoped read installation after captureParent(work) succeeds.
      const native = held.installNative(held.assertHeld);
      const result = await native.executeSyncChange(
        {
          projectDir: projectPath,
          sessionId: input.operation.sessionId,
          nativeTurnReference: {
            sessionId: input.operation.sessionId,
            originalRequestId: input.operation.originalRequestId,
            toolOccurrence: input.toolOccurrence,
          },
          params: { proposal: input.selection, review: input.review },
          abort: input.signal,
        },
        async (work) => {
          const live = await atlasSyncLive(input, 'atlas_sync_apply', work);
          return { original: live.original, openAuthoredRead: live.native.openAuthoredRead };
        },
        held.publication,
      );
      return nativeSourceJson(result);
    },
    captureNativeResearchManifest: captureResearchManifest,
    async readNativeResearchManifest(locator) {
      assertProject(locator.operation.projectPath);
      assertProject(locator.phaseOperation.projectPath);
      if (!mutable.state || mutable.state.closed)
        throw new Error('native-research-owner-unavailable');
      return reopenNativeResearchManifest(locator, researchReadGuards);
    },
    readNativeSourceUpdateAxisCompletions: readSourceUpdateAxisCompletions,
    readNativeSourceUpdatePublication: readSourceUpdatePublication,
    ...discussionPlans.methods,
    async readNativeWorkbenchChildRoundAction(input) {
      input = workbenchChildRoundActionInputSchema.parse(input);
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
          projectPath,
          input.sessionId,
        );
        return readWorkbenchChildRoundAction(
          tx,
          projectPath,
          actor,
          input,
          maps.length === 1 && host.activeTurns.has(maps[0].conversation_id),
          (claim) => discussionPlans.history(tx, claim as DiscussionClaimOrigin),
        );
      });
    },
    async readNativeWorkbenchChildRoundTarget(input) {
      input = workbenchChildRoundTargetInputSchema.parse(input);
      assertProject(input.projectPath);
      if (
        input.operation &&
        (input.operation.projectPath !== projectPath ||
          input.operation.sessionId !== input.sessionId)
      )
        return sessionRefusal('workbench-child-round-foreign-operation');
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          readWorkbenchChildRound(tx, projectPath, actor, {
            parentSessionId: input.parentSessionId,
            sessionId: input.sessionId,
            requestId: input.operation?.originalRequestId,
          }).target,
      );
    },
    async readNativeWorkbenchTaskView(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      let capturedUsage: import('@closure/shared-contracts').PiNativeOperationUsage | undefined;
      const read = createWorkbenchTaskViewReader({
        projectPath,
        now,
        readTarget: (address) => late.ports.readNativeWorkbenchTarget!(address),
        readOperationUsage: async ({ operation }) => {
          if (
            !capturedUsage ||
            !capturedUsage.operations.some(
              (ref) => nativeSourceHash(ref) === nativeSourceHash(operation),
            )
          )
            throw new Error('native-operation-usage-selection-changed');
          return capturedUsage;
        },
        resolveSelection: async (selected) =>
          host.runtime.adapter.transactionSyncQueued((tx) => {
            const workId =
              options.resolveWorkbenchIdentity?.().workId ?? loadProject(projectPath)?.meta.id;
            if (!workId) return undefined;
            const readAncestry = (leaf: string) => {
              const ancestry: WorkbenchTaskViewAncestor[] = [];
              const seen = new Set<string>();
              let sid = leaf;
              for (let depth = 0; depth < 32; depth++) {
                if (seen.has(sid)) return undefined;
                seen.add(sid);
                const maps = tx.allSync<{
                  conversation_id: string;
                  map_kind: 'session' | 'child';
                  parent_business_id: string | null;
                }>(
                  "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
                  projectPath,
                  sid,
                );
                if (maps.length !== 1) return undefined;
                const mapping = maps[0];
                // Cancellation blocks dispatch, not the author's read of an exact historical child.
                const authority = tx.getSync<{
                  actor: string;
                  project_path: string;
                  permissions_json: string;
                  revisions_json: string;
                  input_revision: number;
                }>(
                  "SELECT actor,project_path,permissions_json,revisions_json,input_revision FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                  mapping.conversation_id,
                );
                if (
                  !authority ||
                  authority.actor !== actor ||
                  authority.project_path !== projectPath ||
                  !permitsNativeMode(JSON.parse(authority.permissions_json), 'readonly')
                )
                  return undefined;
                const originRequestId = JSON.parse(
                  JSON.parse(authority.revisions_json)[TURN_CONTROLS_REVISION] ?? 'null',
                )?.originRequestId;
                ancestry.unshift({
                  projectPath,
                  workId,
                  sessionId: sid,
                  conversationId: mapping.conversation_id,
                  mapKind: mapping.map_kind,
                  ...(mapping.parent_business_id
                    ? { parentSessionId: mapping.parent_business_id }
                    : {}),
                  inputRevision: authority.input_revision,
                  ...(typeof originRequestId === 'string' ? { originRequestId } : {}),
                  nativePermissions: JSON.parse(authority.permissions_json),
                  authority:
                    host.runtime.authority.readWorkbenchInTx(tx, mapping.conversation_id) ?? null,
                });
                if (!mapping.parent_business_id) break;
                sid = mapping.parent_business_id;
              }
              return ancestry.length && !ancestry[0].parentSessionId ? ancestry : undefined;
            };
            const ancestry = readAncestry(selected.sessionId);
            if (!ancestry) return undefined;
            const own = ancestry.at(-1)!;
            const originalRequestId = selected.operation?.originalRequestId ?? own.originRequestId;
            if (!originalRequestId) return undefined;
            const operation = { projectPath, sessionId: selected.sessionId, originalRequestId };
            const original = tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              own.conversationId,
              originalRequestId,
            );
            const binding = JSON.parse(original?.binding_json ?? 'null');
            if (
              !isPlainObject(binding) ||
              binding.conversationId !== own.conversationId ||
              binding.requestId !== originalRequestId ||
              !isPlainObject(binding.authority) ||
              binding.authority.actor !== actor ||
              binding.authority.projectPath !== projectPath ||
              !isPlainObject(binding.authority.revisions)
            )
              return undefined;
            let usageOperation: PiNativeOperationRef;
            if (binding.authority.revisions[OPERATION_REVISION] !== undefined) {
              const qualified = exactOperationBindingInTx(host, tx, operation, 'history');
              usageOperation = qualified.lineage.at(-1)!;
            } else {
              const origin = JSON.parse(
                String(binding.authority.revisions[OPERATION_ORIGIN_REVISION] ?? 'null'),
              ) as ConfiguredOrigin | null;
              if (origin?.kind !== 'operation' && origin?.kind !== 'discussion') return undefined;
              let accounting = origin.operation;
              if (origin.kind === 'discussion') {
                const history = discussionPlans.history(tx, origin);
                if (
                  origin.childSessionId !== selected.sessionId ||
                  origin.childRequestId !== originalRequestId ||
                  history.bindingHash !==
                    nativeSourceHash(
                      JSON.parse(
                        tx.getSync<{ binding_json: string }>(
                          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                          origin.plan.conversationId,
                          origin.operation.originalRequestId,
                        )?.binding_json ?? 'null',
                      ),
                    )
                )
                  return undefined;
                accounting = history.executionBudget?.operation ?? accounting;
              }
              const root = exactOperationBindingInTx(host, tx, accounting, 'history');
              const budget = readRunBudgetFromBindingJson(original!.binding_json);
              if (
                budget.kind !== 'block' ||
                !sameRunBudgetBindingBlock(budget.block, root.block) ||
                !ancestry.some((node) => node.sessionId === origin.operation.sessionId)
              )
                return undefined;
              usageOperation = root.lineage.at(-1)!;
            }
            // Reuse the existing complete accounting qualification in this same read transaction.
            // The pure view later filters these real attempts; no second charge calculation or index.
            capturedUsage = projectOperationUsageInTx(host, tx, [usageOperation]);
            const taskIds = new Set<string>();
            for (const attempt of capturedUsage.byCallKey.flatMap((group) => group.attempts)) {
              if (attempt.conversationId !== own.conversationId) continue;
              const row = tx.getSync<{ outcome_json: string }>(
                'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
                attempt.attemptId,
              );
              const facts = JSON.parse(row?.outcome_json ?? 'null');
              if (
                facts?.cliInvocation?.originalRequestId === originalRequestId ||
                facts?.nativeInputOrigin?.requestId === originalRequestId ||
                facts?.workbenchInputOrigin?.originalRequestId === originalRequestId
              )
                taskIds.add(attempt.taskId);
            }
            const rows = tx.allSync<{ id: number; record: string }>(
              'SELECT id,record FROM tasks WHERE conversation_id=? ORDER BY id DESC LIMIT 129',
              Number(own.conversationId),
            );
            if (rows.length > 128) return undefined;
            const tasks = rows.map((row) => ({
              taskId: String(row.id),
              conversationId: own.conversationId,
              raw: JSON.parse(row.record) as Record<string, unknown>,
            }));
            // Native owner edges add only tools/tasks belonging to an already qualified generation.
            for (let depth = 0; depth < 128; depth++) {
              let added = false;
              for (const task of tasks)
                if (
                  typeof task.raw.owner === 'number' &&
                  taskIds.has(String(task.raw.owner)) &&
                  !taskIds.has(task.taskId)
                ) {
                  taskIds.add(task.taskId);
                  added = true;
                }
              if (!added) break;
            }
            const submission = JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                Number(own.conversationId),
                originalRequestId,
              )?.record ?? 'null',
            );
            const entry =
              typeof submission?.entry === 'number'
                ? JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
                      Number(own.conversationId),
                      submission.entry,
                    )?.record ?? 'null',
                  )
                : undefined;
            const sourceConstraints: WorkbenchTaskViewSourceConstraint[] = [];
            let sourceConstraintsUnavailable: string | undefined;
            let forkConversation = own.conversationId;
            const forks = new Set<string>();
            try {
              for (let depth = 0; depth < 33; depth++) {
                const fork = readNativeForkPoint(tx, forkConversation);
                if (!fork) break;
                if (depth === 32 || forks.has(fork.conversationId))
                  throw new Error('native-source-constraint-limit');
                forks.add(fork.conversationId);
                const maps = tx.allSync<{ business_id: string }>(
                  "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='child'",
                  projectPath,
                  fork.conversationId,
                );
                if (maps.length !== 1) throw new Error('native-source-constraint-unavailable');
                const submissions = tx.allSync<{ record: string }>(
                  "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.answer')=? LIMIT 2",
                  Number(fork.conversationId),
                  Number(fork.entryId),
                );
                if (submissions.length !== 1) throw new Error('native-source-cutoff-unavailable');
                const request = JSON.parse(submissions[0].record).requestId;
                const prior = readWorkbenchChildRound(tx, projectPath, actor, {
                  parentSessionId: selected.parentSessionId,
                  sessionId: maps[0].business_id,
                  requestId: request,
                });
                if (prior.target.answerEntryId !== fork.entryId)
                  throw new Error('native-source-cutoff-mismatch');
                const chain = readAncestry(maps[0].business_id);
                if (!chain) throw new Error('native-source-ancestry-unavailable');
                const original = exactOperationBindingInTx(host, tx, prior.budgetOrigin, 'history');
                if (!sameRunBudgetBindingBlock(original.block, prior.block))
                  throw new Error('native-source-budget-origin-mismatch');
                sourceConstraints.push({
                  kind: 'context-continuation',
                  target: prior.target,
                  budgetOperation: prior.budgetOrigin,
                  ancestry: chain,
                });
                forkConversation = fork.conversationId;
              }
            } catch (error) {
              sourceConstraintsUnavailable =
                error instanceof Error && /^native-source-[a-z-]{1,100}$/.test(error.message)
                  ? error.message
                  : 'native-source-constraints-unavailable';
            }
            return {
              projectPath,
              workId,
              ancestry,
              conversationId: own.conversationId,
              operation,
              usageOperation,
              sourceConstraints,
              ...(sourceConstraintsUnavailable ? { sourceConstraintsUnavailable } : {}),
              selection:
                originalRequestId === own.originRequestId
                  ? ('current' as const)
                  : ('history' as const),
              taskIds: [...taskIds],
              tasks: tasks.filter((task) => taskIds.has(task.taskId)),
              ...(entry && entry.kind === 'pi.user' && String(entry.id) === String(submission.entry)
                ? { inputEntry: { entryId: String(entry.id), raw: entry } }
                : {}),
            };
          }),
      });
      return read(input);
    },
    ...createWorkbenchPorts({
      projectPath,
      actor,
      now,
      inputs: workbenchInputs,
      host: ensureHost,
      sources: options.workbenchSources,
      readContextQuestions,
      bootstrapArchiveOwner: async (sessionId) => {
        const host = await ensureHost();
        await resolveConversation(host, 'session', sessionId);
      },
      qualifySupplement: (conversationId) => {
        const external = externalTurns.get(conversationId);
        if (external && !external.supportsSupplementResume)
          throw new Error('workbench-message-external-carrier-qualified-resume-unavailable');
      },
      prepareEffect: (conversationId, requestId) =>
        workbenchCheckpoints.begin(conversationId, requestId),
      workId: () => {
        const verified = options.resolveWorkbenchIdentity?.();
        if (verified) return verified.workId;
        const doc = loadProject(projectPath);
        if (!doc?.meta.id) throw new Error('workbench-work-identity-unavailable');
        return doc.meta.id;
      },
    }),
    async prepareNativeManualChapter(envelope) {
      const input = envelope.request;
      assertProject(input.projectPath);
      const artifact = consumeNativeManualChapterCapture(input);
      const operation = manualChapterOperation(projectPath, input.actionId);
      const host = await ensureHost();
      const conversation = await resolveConversation(host, 'session', operation.sessionId);
      const conversationId = String(conversation.id);
      const prior = await host.runtime.adapter.get(
        'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        operation.originalRequestId,
      );
      if (prior)
        return host.runtime.adapter.transactionSyncQueued((tx) => {
          const original = readNativeManualChapterInTx(tx, operation, actor);
          const incoming = {
            ...artifact,
            packet: { ...artifact.packet, capturedAtMs: original.artifact.packet.capturedAtMs },
          };
          if (nativeSourceHash(incoming) !== original.author.packetSha256)
            return sessionRefusal('native-manual-chapter-action-conflict');
          return projectNativeManualChapterInTx(tx, operation, actor);
        });
      const source = await createNativeChapterSourceValidator({
        projectPath,
        basis: artifact.basis,
        readReceipts: async () => [],
      });
      await source.validateSource();
      const model = artifact.modelCapture;
      const snapshot: NativeOperationSnapshot = {
        version: 1,
        ...model,
        sessionId: operation.sessionId,
        originalRequestId: operation.originalRequestId,
        rootKind: 'manual-chapter',
        rootRole: 'chain-mutation',
        rootCallKey: 'manual-author-action#1',
        rootSource: 'chapter-chain',
        rootInvocationKey: `chapter:${operation.sessionId}`,
        rootAttempt: 1,
      };
      if (nativeSourceHash(source.sourceRevisions) !== nativeSourceHash(artifact.sourceRevisions))
        return sessionRefusal('native-manual-chapter-source-projection-mismatch');
      const revisions = {
        ...artifact.sourceRevisions,
        [MANUAL_CHAPTER_REVISION]: nativeSourceHash(artifact),
        ...(snapshot.enhancedGeneration
          ? {
              'closure.enhanced-original-input': JSON.stringify({
                systemPrompt:
                  'Author action: generate the requested chapter and save it through the original chapter publication workflow.',
                content: JSON.stringify({
                  request: artifact.packet.request,
                  chapterId: artifact.packet.chapterId,
                  ...(artifact.packet.createPlan ? { createPlan: artifact.packet.createPlan } : {}),
                }),
                history: [],
              }),
            }
          : {}),
        'closure.operation-source-validation': 'required',
        [OPERATION_REVISION]: JSON.stringify(snapshot),
      };
      const issued = await host.runtime.authority.issueTurnAuthorityQueued(
        {
          scope: 'conversation',
          scopeId: conversationId,
          actor,
          projectPath,
          permissions: ['discussion'],
          role: 'manual-chapter',
          revisions,
        },
        (tx) => {
          const existing = tx.getSync<{
            actor: string;
            project_path: string;
            input_revision: number;
            cancel_generation: number;
            cancelled: number;
            permissions_json: string;
            revisions_json: string;
            role: string | null;
            model_json: string | null;
            media_json: string | null;
            workbench_json: string | null;
            policy_ceiling: string | null;
          }>(
            "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            conversationId,
          );
          if (
            existing &&
            (existing.actor !== actor ||
              existing.project_path !== projectPath ||
              existing.cancelled ||
              existing.input_revision !== 1 ||
              existing.cancel_generation !== 0 ||
              existing.revisions_json !== '{}' ||
              existing.permissions_json !== '[]' ||
              existing.role !== null ||
              existing.model_json !== null ||
              existing.media_json !== null ||
              existing.workbench_json !== null ||
              existing.policy_ceiling !== null)
          )
            return sessionRefusal('native-manual-chapter-uncommitted-authority-conflict');
          if (
            tx.getSync(
              'SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM tasks WHERE conversation_id=? LIMIT 1',
              Number(conversationId),
            ) ||
            tx.getSync(
              'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
              conversationId,
            ) ||
            tx.getSync(
              'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
              conversationId,
            )
          )
            return sessionRefusal('native-manual-chapter-original-unavailable');
        },
      );
      if (!issued) return sessionRefusal('native-manual-chapter-authority-unavailable');
      const block: PiRunBudgetBindingBlock = {
        version: 1,
        unit: 'total-tokens',
        budgetRef: `run-budget:${conversationId}:${operation.originalRequestId}`,
        ceilingTokens: model.ceilingTokens,
        source: 'ordinary-run-plan',
        sourceRef: model.planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        ...(() => {
          const id = `run-budget:${conversationId}:${operation.originalRequestId}`;
          const multiUnit = bindNativeEnhancedBudget(model.multiUnitLimits, {
            rootOperationId: id,
            operationId: id,
            cancelGeneration: issued.cancelGeneration,
          });
          return multiUnit ? { multiUnit } : {};
        })(),
      };
      await source.validateSource();
      await host.authorActionWriter.write(
        {
          purpose: 'manual-chapter',
          conversation,
          requestId: operation.originalRequestId,
          artifact: nativeSourceJson(artifact),
          expectedAuthority: issued,
          runBudget: block,
        },
        host.context,
      );
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeManualChapterInTx(tx, operation, actor),
      );
    },
    async readNativeManualChapter(input) {
      const operation = 'author' in input ? input.author.operation : input.operation;
      assertProject(operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeManualChapterInTx(
          tx,
          operation,
          actor,
          'author' in input ? input.author : undefined,
        ),
      );
    },
    async publishNativeReadContextQuestion(input) {
      return readContextQuestions.publish(input);
    },
    async observeNativeChapterWorldSource(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        if (input.author)
          assertNativeManualChapterCurrentInTx(tx, input.operation, actor, input.author);
        else exactOperationBindingInTx(host, tx, input.operation, false, input.toolOccurrence);
      });
      const registry = getProject(resolve(projectPath));
      // A fingerprint observation exposes no narrative patches or T/POV facts.
      return registry
        ? {
            state: 'present',
            projectId: registry.projectId,
            ...readNativeChapterWorldSource(registry.projectId),
          }
        : { state: 'absent' };
    },
    async answerNativeReadContextQuestion(input) {
      return readContextQuestions.answer(input);
    },
    async readNativeReadContext(input) {
      if (!('author' in input)) {
        if (input.sessionId.startsWith('manual-chapter-')) {
          try {
            assertProject(input.projectPath);
            const host = await ensureHost();
            const manual = await host.runtime.adapter.transactionSyncQueued((tx) =>
              assertNativeManualChapterCurrentInTx(
                tx,
                {
                  projectPath: input.projectPath,
                  sessionId: input.sessionId,
                  originalRequestId: input.originalRequestId,
                },
                actor,
              ),
            );
            const resolved = await late.ports.readNativeReadContext!({
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              source: 'manual',
              episodeId: input.episodeId ?? manual.artifact.packet.request.episodeId,
              author: manual.author,
            });
            if (
              resolved.status === 'qualified' &&
              input.expectedContextSha256 &&
              resolved.context.contextSha256 !== input.expectedContextSha256
            )
              return { status: 'unavailable', reason: 'source-changed' };
            return resolved;
          } catch {
            return { status: 'unavailable', reason: 'manual-not-current' };
          }
        }
        const resolve = () =>
          readContextQuestions.resolve({
            operation: {
              projectPath: input.projectPath,
              sessionId: input.sessionId,
              originalRequestId: input.originalRequestId,
            },
            toolOccurrence: input.toolOccurrence,
            episodeId: input.episodeId,
            expectedContextSha256: input.expectedContextSha256,
          });
        if (input.toolOccurrence) return resolve();
        const purpose = {
          operationKey: nativeSourceHash({
            projectPath: input.projectPath,
            sessionId: input.sessionId,
            originalRequestId: input.originalRequestId,
          }),
          active: true,
        };
        try {
          return await completedRootReadPurpose.run(purpose, resolve);
        } finally {
          purpose.active = false;
        }
      }
      assertProject(input.projectPath);
      return readContextQuestions.resolveManual({
        author: input.author,
        episodeId: input.episodeId,
        expectedContextSha256: input.expectedContextSha256,
      });
    },
    async readNativeMentionByteAssembly(input) {
      assertProject(input.operation.projectPath);
      return readNativeMentionByteAssemblyDetached(input, actor);
    },
    async readNativeManualChapterLanding(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeManualChapterLandingInTx(tx, input, actor),
      );
    },
    async publishNativeManualChapterQuestion(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      if (
        !input.runId ||
        input.questionId !== `chapter-content:${input.runId}` ||
        !input.text ||
        input.text.length > 10000 ||
        input.candidates.length < 1 ||
        input.candidates.length > 20 ||
        input.candidates.some(
          (candidate) => !candidate.headline || candidate.headline.length > 4000,
        )
      )
        return sessionRefusal('native-manual-chapter-question-invalid');
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = assertNativeManualChapterCurrentInTx(
          tx,
          input.author.operation,
          actor,
          input.author,
        );
        const saved = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.author.operation.sessionId,
          expectedRunId: input.runId,
          forCancellation: true,
        });
        if (!saved) return sessionRefusal('native-manual-chapter-question-checkpoint-unavailable');
        return { ...original, checkpoint: saved.ref };
      });
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-question-owner-unavailable');
      const data = nativeSourceJson({ ...input, checkpoint: original.checkpoint });
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-question:${input.questionId}`,
          entry: { kind: MANUAL_CHAPTER_QUESTION_KIND, data },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        assertNativeManualChapterCurrentInTx(tx, input.author.operation, actor, input.author);
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_QUESTION_KIND ||
          String(entry.conversationId) !== original.conversationId ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-question-uncommitted');
      });
    },
    async answerNativeManualChapterQuestion(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session' LIMIT 2",
          projectPath,
          input.sessionId,
        );
        if (maps.length !== 1) return undefined;
        const current = tx.getSync<{ revisions_json: string }>(
          "SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
          maps[0].conversation_id,
        );
        const revisions = JSON.parse(current?.revisions_json ?? '{}');
        if (revisions[MANUAL_CHAPTER_REVISION] === undefined) return undefined;
        const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        const original = assertNativeManualChapterCurrentInTx(
          tx,
          {
            projectPath,
            sessionId: input.sessionId,
            originalRequestId: snapshot.originalRequestId,
          },
          actor,
        );
        const rows = tx.allSync<{ record: string }>(
          "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.data.questionId')=? ORDER BY id LIMIT 2",
          Number(original.conversationId),
          MANUAL_CHAPTER_QUESTION_KIND,
          input.questionId,
        );
        if (rows.length !== 1) return sessionRefusal('native-manual-chapter-question-unavailable');
        const question = JSON.parse(rows[0].record);
        if (
          nativeSourceHash(question.data.author) !== nativeSourceHash(original.author) ||
          input.questionId !== `chapter-content:${question.data.runId}`
        )
          return sessionRefusal('native-manual-chapter-question-origin-mismatch');
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.sessionId,
          expectedRunId: question.data.runId,
          forCancellation: true,
        });
        if (
          !checkpoint ||
          nativeSourceHash(checkpoint.ref) !== nativeSourceHash(question.data.checkpoint)
        )
          return sessionRefusal('native-manual-chapter-question-stale');
        if (
          input.answer.kind === 'candidate' &&
          (!Number.isSafeInteger(input.answer.index) ||
            input.answer.index < 0 ||
            question.data.candidates[input.answer.index]?.headline !== input.answer.text)
        )
          return sessionRefusal('native-manual-chapter-answer-candidate-mismatch');
        if (!input.answer.text.trim() || input.answer.text.length > 10000)
          return sessionRefusal('native-manual-chapter-answer-invalid');
        return { ...original, questionEntryId: String(question.id) };
      });
      if (!original) return false;
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-answer-owner-unavailable');
      const data = nativeSourceJson({
        author: original.author,
        questionId: input.questionId,
        questionEntryId: original.questionEntryId,
        answer: input.answer,
      });
      await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-answer:${input.questionId}`,
          entry: {
            kind: MANUAL_CHAPTER_ANSWER_KIND,
            data,
            model: [{ role: 'user', content: input.answer.text, timestamp: now() }],
          },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        assertNativeManualChapterCurrentInTx(tx, original.author.operation, actor, original.author);
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_ANSWER_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-answer-conflict');
      });
      return true;
    },
    async finishNativeManualChapter(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeManualChapterInTx(tx, input.author.operation, actor, input.author),
      );
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-result-owner-unavailable');
      let postFailure: unknown;
      const retainedPre = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ record_json: string }>(
          'SELECT record_json FROM closure_pi_workbench_checkpoints WHERE conversation_id=? AND request_id=?',
          original.conversationId,
          input.author.operation.originalRequestId,
        );
        if (!row) return false;
        const checkpoint: unknown = JSON.parse(row.record_json);
        if (
          !isPlainObject(checkpoint) ||
          checkpoint.version !== 1 ||
          typeof checkpoint.preOid !== 'string' ||
          !/^[a-f0-9]{40,64}$/.test(checkpoint.preOid)
        )
          return sessionRefusal('native-manual-chapter-pre-checkpoint-corrupt');
        return checkpoint.status === 'prepared';
      });
      // Reattach the durable native prepared version; begin() reads it without minting post-hoc checkpoints.
      if (retainedPre)
        await workbenchCheckpoints.begin(
          original.conversationId,
          input.author.operation.originalRequestId,
        );
      const resultMeta =
        isPlainObject(input.result) && isPlainObject(input.result.metadata)
          ? input.result.metadata
          : undefined;
      const cancelled = await host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          tx.getSync<{ cancelled: number }>(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            original.conversationId,
          )?.cancelled === 1,
      );
      try {
        await workbenchCheckpoints.finish(
          original.conversationId,
          input.author.operation.originalRequestId,
          cancelled
            ? 'aborted'
            : resultMeta?.type === 'workbench-chapter-landed'
              ? 'completed'
              : 'error',
        );
      } catch (error) {
        postFailure = error;
      }
      const data = nativeSourceJson({
        ...input,
        ...(postFailure
          ? {
              postCheckpointFailure:
                postFailure instanceof Error ? postFailure.message : String(postFailure),
            }
          : {}),
      });
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-result:${input.author.operation.originalRequestId}`,
          entry: { kind: MANUAL_CHAPTER_RESULT_KIND, data },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_RESULT_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-result-conflict');
      });
      const authority = await late.ports.readNativeWorkbench?.({
        projectPath,
        sessionId: input.author.operation.sessionId,
      });
      if (authority?.state === 'execution')
        await late.ports.revokeNativeWorkbenchExecution?.({
          projectPath,
          sessionId: input.author.operation.sessionId,
          expectedRevision: authority.revision,
        });
      if (postFailure) throw postFailure;
    },
    async prepareNativeSourceUpdate(input) {
      assertProject(input.projectPath);
      const artifact = consumeNativeSourceUpdateCapture(input);
      const prepared = readPreparedNativeSourceUpdateDetached(input, actor);
      if (prepared) return prepared;
      const operation = sourceUpdateOperation(projectPath, artifact.packet.actionId);
      const previous = sourceUpdateAdmissions.get(operation.sessionId) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => held);
      sourceUpdateAdmissions.set(operation.sessionId, tail);
      await previous;
      try {
        await validateNativeSourceUpdateArtifact(artifact, undefined, options.resolveExternalModel);
        const host = await ensureHost();
        const conversation = await resolveConversation(host, 'oneshot', operation.sessionId);
        const conversationId = String(conversation.id);
        const prior = await host.runtime.adapter.get<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          operation.originalRequestId,
        );
        if (prior) {
          return host.runtime.adapter.transactionSyncQueued((tx) => {
            const original = readNativeSourceUpdateInTx(tx, { operation, actor });
            const incoming = structuredClone(artifact);
            incoming.packet.capturedAtMs = original.artifact.packet.capturedAtMs;
            if (nativeSourceHash(incoming) !== original.packetHash)
              return sessionRefusal('native-source-update-action-conflict');
            return projectNativeSourceUpdateInTx(tx, { operation }, actor);
          });
        }
        const source = await createNativeChapterSourceValidator({
          projectPath,
          basis: artifact.basis,
          readReceipts: async () => [],
        });
        await source.validateSource();
        const packetHash = nativeSourceHash(artifact);
        const model = artifact.modelCapture;
        const snapshot: NativeOperationSnapshot | undefined = model
          ? {
              version: 1,
              ...model,
              sessionId: operation.sessionId,
              originalRequestId: operation.originalRequestId,
              rootKind: 'source-update',
              rootRole: 'source-update-world',
              rootCallKey: 'source-update:original#1',
              rootSource: 'source-update',
              rootInvocationKey: operation.sessionId,
              rootAttempt: 1,
            }
          : undefined;
        const worldInputs: Record<string, string> = {};
        if (model?.enhancedGeneration)
          for (const selected of artifact.packet.selections) {
            const prose = readChapterSource(projectPath, selected.chapterId);
            if (prose === undefined) throw new Error('native-source-update-chapter-unavailable');
            const tasks = [];
            for (const step of artifact.packet.steps.filter(
              (item) => item.chapterId === selected.chapterId,
            )) {
              const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`);
              const content = renderTemplate(
                prompt.userTemplate,
                sourceUpdatePromptVariables(
                  prose,
                  selected.episodeId,
                  artifact.basis,
                  artifact.annotationIdentities,
                ),
              );
              if (
                createHash('sha256').update(content).digest('hex') !== step.inputSha256 ||
                createHash('sha256').update(prompt.system).digest('hex') !== step.systemSha256
              )
                throw new Error('native-source-update-step-payload-mismatch');
              tasks.push({ axis: step.axis, systemPrompt: prompt.system, content });
            }
            worldInputs[`world:${selected.chapterId}`] = JSON.stringify({
              systemPrompt:
                'Complete all five original extraction tasks for this selected chapter and publish their source-bound world generation through the original authorized native effect.',
              content: JSON.stringify({ selection: selected, tasks }),
              history: [],
            });
          }
        const revisions = {
          ...source.sourceRevisions,
          [SOURCE_UPDATE_REVISION]: packetHash,
          ...(model?.enhancedGeneration
            ? {
                'closure.enhanced-original-input': JSON.stringify({
                  systemPrompt:
                    'Extract and publish the requested five world-state axes from the original selected complete chapter sources. Preserve all source-bound annotation and publication requirements.',
                  content: artifact.packet,
                  history: [],
                }),
              }
            : {}),
          ...(model?.enhancedGeneration
            ? { 'closure.enhanced-world-inputs': JSON.stringify(worldInputs) }
            : {}),
          'closure.operation-source-validation': 'required',
          ...(snapshot ? { [OPERATION_REVISION]: JSON.stringify(snapshot) } : {}),
        };
        const issued = await host.runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: conversationId,
            actor,
            projectPath,
            permissions: ['readonly'],
            role: 'source-update',
            revisions,
          },
          (tx) => {
            const existing = tx.getSync<{
              actor: string;
              project_path: string;
              revisions_json: string;
              permissions_json: string;
              role: string | null;
              model_json: string | null;
              media_json: string | null;
              workbench_json: string | null;
              policy_ceiling: string | null;
              cancelled: number;
              input_revision: number;
              cancel_generation: number;
            }>(
              "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              conversationId,
            );
            if (existing) {
              if (
                existing.actor !== actor ||
                existing.project_path !== projectPath ||
                existing.cancelled
              )
                return sessionRefusal('native-source-update-uncommitted-authority-conflict');
              if (
                nativeSourceHash(JSON.parse(existing.revisions_json)) ===
                nativeSourceHash(revisions)
              )
                return false;
              const pristine =
                existing.input_revision === 1 &&
                existing.cancel_generation === 0 &&
                existing.revisions_json === '{}' &&
                existing.permissions_json === '[]' &&
                existing.role === null &&
                existing.model_json === null &&
                existing.media_json === null &&
                existing.workbench_json === null &&
                existing.policy_ceiling === null;
              if (!pristine)
                return sessionRefusal('native-source-update-uncommitted-authority-conflict');
            }
            if (
              tx.getSync(
                'SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM tasks WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
                conversationId,
              ) ||
              tx.getSync(
                'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
                conversationId,
              )
            )
              return sessionRefusal('native-source-update-original-unavailable');
          },
        );
        if (!issued) return sessionRefusal('native-source-update-authority-unavailable');
        const block: PiRunBudgetBindingBlock | undefined = model
          ? {
              version: 1,
              unit: 'total-tokens',
              budgetRef: `run-budget:${conversationId}:${operation.originalRequestId}`,
              ceilingTokens: model.ceilingTokens,
              source: 'ordinary-run-plan',
              sourceRef: model.planId,
              boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
              ...(() => {
                const id = `run-budget:${conversationId}:${operation.originalRequestId}`;
                const multiUnit = bindNativeEnhancedBudget(model.multiUnitLimits, {
                  rootOperationId: id,
                  operationId: id,
                  cancelGeneration: issued.cancelGeneration,
                });
                return multiUnit ? { multiUnit } : {};
              })(),
            }
          : undefined;
        host.activeRunBudget.set(conversationId, block ?? null);
        try {
          await validateNativeSourceUpdateArtifact(
            artifact,
            undefined,
            options.resolveExternalModel,
          );
          await source.validateSource();
          await host.authorActionWriter.write(
            {
              purpose: 'source-update',
              conversation,
              requestId: operation.originalRequestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority: issued,
              runBudget: block,
            },
            host.context,
          );
        } finally {
          host.activeRunBudget.delete(conversationId);
        }
        return host.runtime.adapter.transactionSyncQueued((tx) =>
          projectNativeSourceUpdateInTx(tx, { operation }, actor),
        );
      } finally {
        release();
        if (sourceUpdateAdmissions.get(operation.sessionId) === tail)
          sourceUpdateAdmissions.delete(operation.sessionId);
      }
    },
    async readNativeSourceUpdate(input) {
      assertProject(input.operation.projectPath);
      return readNativeSourceUpdateDetached(input, actor);
    },
    async findNativeSourceUpdates(input) {
      assertProject(input.projectPath);
      return findNativeSourceUpdatesDetached(input, actor);
    },
    async startNativeSourceUpdate(input) {
      workbenchSourceUpdateStartInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      input = structuredClone(input);
      const key = nativeSourceHash(input.operation),
        active = sourceUpdateExecutions.get(key);
      if (active) {
        if (active.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        if (input.resumeActionId !== undefined && active.resumeActionId !== input.resumeActionId)
          return sessionRefusal('native-source-update-resume-in-progress');
        if (active.promise) return active.promise;
        return sessionRefusal('native-source-update-start-in-progress');
      }
      const detached = readNativeSourceUpdateDetached(
        { operation: input.operation, limit: 1 },
        actor,
      );
      if (detached.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      if (
        input.resumeActionId === undefined &&
        findSourceUpdateResumeDetached(input.operation, undefined, actor)
      )
        return detached;
      if (input.resumeActionId !== undefined) {
        // Read-only targeted lookup uses native committed claims, not a cached
        // successful Promise. Never open a Harness to acknowledge an old action.
        const known = findSourceUpdateResumeDetached(input.operation, input.resumeActionId, actor);
        if (known) return detached;
      }
      const host = await ensureHost();
      const initial = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
        const original = history.original;
        if (original.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        if (input.resumeActionId !== undefined) {
          if (history.resumes.some((item) => item.data.resumeActionId === input.resumeActionId))
            return {
              history: projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
            };
          if (!history.initial || !history.terminal)
            return sessionRefusal('native-source-update-resume-unclosed-original');
          if (['completed', 'stopped'].includes(String(history.terminal.data.state)))
            return sessionRefusal('native-source-update-resume-not-needed');
          return {
            original,
            plan: sourceUpdateResumePlanInTx(tx, input.operation, original.packetHash),
            previousResultEntryId: String(history.terminal.id),
          };
        }
        if (history.initial)
          return {
            history: projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
          };
        return { original: assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor }) };
      });
      if (initial.history) return initial.history;
      const original = initial.original!;
      const validate = sourceUpdateValidate(original.artifact, input.operation);
      await validate();
      const raced = sourceUpdateExecutions.get(key);
      if (raced) {
        if (
          raced.packetHash !== input.expectedPacketHash ||
          raced.resumeActionId !== input.resumeActionId
        )
          return sessionRefusal('native-source-update-resume-in-progress');
        if (raced.promise) return raced.promise;
        return sessionRefusal('native-source-update-start-in-progress');
      }
      const nonce = randomUUID();
      const owner: {
        nonce: string;
        packetHash: string;
        resumeActionId?: string;
        plan?: SourceUpdateResumePlan;
        retryCapture?: PiNativeOperationOneShotInput['modelRetryCapture'];
        promise?: Promise<WorkbenchSourceUpdateView>;
      } = {
        nonce,
        packetHash: original.packetHash,
        ...(input.resumeActionId === undefined
          ? {}
          : { resumeActionId: input.resumeActionId, plan: initial.plan }),
      };
      sourceUpdateExecutions.set(key, owner);
      const run = async (): Promise<WorkbenchSourceUpdateView> => {
        const conversation = await host.runtime.harness.conversation(
          Number(original.conversationId) as ConversationId,
          host.context,
        );
        if (!conversation) return sessionRefusal('native-source-update-owner-unavailable');
        if (input.resumeActionId !== undefined) {
          const requestId = sourceUpdateResumeRequestId(input.resumeActionId);
          const data = {
            version: 1,
            operation: input.operation,
            packetHash: original.packetHash,
            inputEntryId: String(original.entry.id),
            nonce,
            resumeActionId: input.resumeActionId,
            previousResultEntryId: initial.previousResultEntryId,
            plan: initial.plan,
          };
          installSourceUpdateResumeWriter(host);
          if (sourceUpdateResumeIntents.has(requestId))
            return sessionRefusal('native-source-update-resume-already-armed');
          sourceUpdateResumeIntents.set(requestId, { operation: input.operation, data });
          try {
            const submitted = await conversation.submit(
              {
                type: 'write',
                requestId,
                entry: { kind: SOURCE_UPDATE_RESUME_KIND, data: nativeSourceJson(data) },
              },
              host.context,
            );
            const status = await submitted.status(host.context);
            await host.runtime.adapter.transactionSyncQueued((tx) => {
              const claim = sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
              const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
              if (
                history.latest?.id !== status.entry ||
                nativeSourceHash(claim.claim.data) !== nativeSourceHash(data)
              )
                return sessionRefusal('native-source-update-resume-committed-owner-mismatch');
            });
          } finally {
            sourceUpdateResumeIntents.delete(requestId);
          }
          const retrySteps = initial
            .plan!.steps.filter((item) => item.retry)
            .map(
              (item) =>
                original.artifact.packet.steps.find((step) => step.id === item.stepId)!
                  .invocationKey,
            );
          if (retrySteps.length)
            owner.retryCapture = captureNativeSourceUpdateModelRetry({
              projectPath,
              rootInvocationKey: input.operation.sessionId,
              resumeActionId: input.resumeActionId,
              stepKeys: retrySteps,
            });
        } else {
          const existing = await host.runtime.adapter.transactionSyncQueued((tx) =>
            tx.getSync(
              "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? LIMIT 1",
              Number(original.conversationId),
              SOURCE_UPDATE_CLAIM_KIND,
            ),
          );
          if (existing)
            return host.runtime.adapter.transactionSyncQueued((tx) =>
              projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
            );
          const submitted = await conversation.submit(
            {
              type: 'write',
              requestId: `source-update-claim:${input.operation.originalRequestId}`,
              entry: {
                kind: SOURCE_UPDATE_CLAIM_KIND,
                data: nativeSourceJson({
                  version: 1,
                  operation: input.operation,
                  packetHash: original.packetHash,
                  inputEntryId: String(original.entry.id),
                  nonce,
                }),
              },
            },
            host.context,
          );
          await submitted.status(host.context);
        }
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
          assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor });
        });
        let state: 'completed' | 'recovery' | 'stopped' | 'blocked' = 'completed';
        let results: unknown;
        let reason: string | undefined;
        let stageError: unknown;
        try {
          const stageResults: Array<
            Awaited<ReturnType<typeof runSourceUpdateStages>>[number] & { qualification?: unknown }
          > = [];
          results = stageResults;
          const reExtractedChapterIds = new Set<string>();
          const worldSimSettledSkippedEpisodes = new Set<string>();
          for (const stage of SOURCE_UPDATE_STAGE_ORDER.filter((item) =>
            original.artifact.packet.stages.includes(item),
          ))
            for (const selectedStage of original.artifact.packet.selections) {
              const executeStage = async () => {
                await validate();
                await host.runtime.adapter.transactionSyncQueued((tx) => {
                  sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
                  assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor });
                });
                if (stage !== 'world' && original.artifact.packet.stages.includes('world')) {
                  const current = await readSourceUpdateStageState(
                    projectPath,
                    original.artifact.packet.work.registryId,
                    [selectedStage.episodeId],
                  );
                  if (current[0]?.world.status !== 'current')
                    return [
                      {
                        episodeId: selectedStage.episodeId,
                        stage,
                        outcome: 'failed' as const,
                        detail: 'required-world-stage-not-current',
                        qualification: current[0]?.world,
                      },
                    ];
                }
                const stageResult = await runSourceUpdateStages(
                  projectPath,
                  original.artifact.packet.work.registryId,
                  {
                    episodeIds: [selectedStage.episodeId],
                    stages: [stage],
                    deps: {
                      chapterReindex: { resolveModel: () => null },
                      runExtendedStage: async (request) => {
                        if (
                          request.projectPath !== projectPath ||
                          request.projectId !== original.artifact.packet.work.registryId ||
                          request.episodeId !== selectedStage.episodeId
                        )
                          return sessionRefusal('native-source-update-stage-target-mismatch');
                        if (request.stage === 'world-sim') {
                          const { runWorldSimTickForSourceUpdate } = await import(
                            '../../../ipc/worldSimV2Ipc'
                          );
                          const simRes = await runWorldSimTickForSourceUpdate({
                            projectPath,
                            projectId: request.projectId,
                            episodeId: request.episodeId,
                            ...(request.signal ? { signal: request.signal } : {}),
                          });
                          if (!simRes.ok) {
                            return { ok: false, detail: simRes.error ?? 'world-sim tick failed' };
                          }
                          if (simRes.skipped) {
                            worldSimSettledSkippedEpisodes.add(request.episodeId);
                            return { ok: true, detail: simRes.detail ?? 'world-sim skipped' };
                          }
                          return { ok: true, detail: `world-sim tick (${simRes.tickId ?? 'ok'})` };
                        }
                        const targetChapterId = request.chapterId ?? selectedStage.chapterId;
                        if (reExtractedChapterIds.has(targetChapterId)) {
                          return { ok: true, detail: `${request.stage} merged re-extract` };
                        }
                        const [
                          { getAgentRuntime },
                          { clearChapterStaleAfterReExtractBestEffort },
                          { settleStorySyncSettingMdPatches },
                        ] = await Promise.all([
                          import('../../../ipc/agentIpc'),
                          import('../../../ipc/closureChainIpc'),
                          import('../../../ipc/toolHandlers/settingMdSurgicalGuardBridge'),
                        ]);
                        const runtime = getAgentRuntime();
                        const stub = runtime.createSession({
                          agentName: 'chapter-reextract',
                          projectPath,
                          mode: 'suggest',
                        });
                        try {
                          const res = await runtime.reExtractChapter(stub.id, {
                            chapterId: targetChapterId,
                            ...(request.signal ? { abort: request.signal } : {}),
                          });
                          if (!res.ok) {
                            return { ok: false, detail: res.reason ?? 're-extract failed' };
                          }
                          const settled = await settleStorySyncSettingMdPatches(
                            projectPath,
                            targetChapterId,
                            res,
                          );
                          if (settled.blocked) return { ok: false, detail: settled.detail };
                          await clearChapterStaleAfterReExtractBestEffort(
                            projectPath,
                            targetChapterId,
                          );
                          reExtractedChapterIds.add(targetChapterId);
                          return { ok: true, detail: `${request.stage} synchronized` };
                        } finally {
                          try {
                            runtime.deleteSession(stub.id);
                          } catch {}
                        }
                      },
                      runWorldExtraction: async (request) => {
                        if (
                          request.projectPath !== projectPath ||
                          request.projectId !== original.artifact.packet.work.registryId ||
                          request.episodeIds.length !== 1
                        )
                          return sessionRefusal('native-source-update-stage-target-mismatch');
                        const selected = original.artifact.packet.selections.find(
                          (item) => item.episodeId === request.episodeIds[0],
                        );
                        if (!selected)
                          return sessionRefusal('native-source-update-stage-target-mismatch');
                        if (original.artifact.modelCapture?.enhancedGeneration) {
                          // P2 cleanup: execute runNativeEnhancedGoal once (reusing frozen materials on resume).
                          const prepared = await buildEnhancedWorldConsumer(
                            host,
                            input.operation,
                            selected.chapterId,
                            enhancedDecisionLifetime.signal,
                          );
                          const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
                            readNativeEnhancedGoalState(tx, prepared.ref),
                          );
                          const materials =
                            saved?.state.input?.materials ??
                            (await Promise.all(
                              selected.sourceRefs.map(async (source) => {
                                const material = await prepared.readMaterial(source);
                                return { source: material.source, text: material.text };
                              }),
                            ));
                          const result = await late.ports.runNativeEnhancedGoal!(
                            {
                              ref: prepared.ref,
                              family: 'world-extraction',
                              role: 'source-update-world',
                              fields: SOURCE_UPDATE_ENHANCED_FIELDS,
                              materials,
                              abort: enhancedDecisionLifetime.signal,
                              validateSource: prepared.validateSource,
                            },
                            prepared.consumer,
                          );
                          if (!result.view.completed)
                            throw new Error('native-source-update-enhanced-goal-pending');
                          await validate();
                          return;
                        }
                        for (const step of original.artifact.packet.steps.filter(
                          (item) => item.chapterId === selected.chapterId,
                        )) {
                          await validate();
                          await host.runtime.adapter.transactionSyncQueued((tx) =>
                            sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true),
                          );
                          const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`);
                          const prose = readChapterSource(projectPath, selected.chapterId);
                          if (prose === undefined)
                            return sessionRefusal('native-source-update-chapter-unavailable');
                          const user = renderTemplate(
                            prompt.userTemplate,
                            sourceUpdatePromptVariables(
                              prose,
                              selected.episodeId,
                              original.artifact.basis,
                              original.artifact.annotationIdentities,
                            ),
                          );
                          const planned = owner.plan?.steps.find((item) => item.stepId === step.id);
                          if (planned?.answerEntryId) {
                            const retained = await host.runtime.adapter.transactionSyncQueued(
                              (tx) =>
                                sourceUpdateAnswerInTx(
                                  tx,
                                  input.operation,
                                  original.artifact,
                                  step,
                                ),
                            );
                            if (!retained || retained.entryId !== planned.answerEntryId)
                              return sessionRefusal('native-source-update-retained-answer-changed');
                            parseAxisExtraction(retained.raw, step.axis);
                            continue;
                          }
                          await late.ports.runNativeOperationOneShot!({
                            operation: input.operation,
                            source: 'source-update',
                            invocationKey: step.invocationKey,
                            attempt: 1,
                            role: step.role,
                            systemPrompt: prompt.system,
                            userContent: user,
                            ...(planned?.retry ? { modelRetryCapture: owner.retryCapture } : {}),
                          });
                          const answered = await host.runtime.adapter.transactionSyncQueued((tx) =>
                            sourceUpdateAnswerInTx(tx, input.operation, original.artifact, step),
                          );
                          if (!answered)
                            return sessionRefusal('native-source-update-step-answer-missing');
                          parseAxisExtraction(answered.raw, step.axis);
                        }
                        await sourceUpdatePublish(
                          host,
                          input.operation,
                          original.artifact,
                          selected.chapterId,
                        );
                        await validate();
                      },
                    },
                  },
                );
                await validate();
                const qualification = await readSourceUpdateStageState(
                  projectPath,
                  original.artifact.packet.work.registryId,
                  [selectedStage.episodeId],
                );
                const worldSimLegitimatelySkipped =
                  stage === 'world-sim' &&
                  worldSimSettledSkippedEpisodes.has(selectedStage.episodeId);
                if (
                  qualification[0]?.[stage].status !== 'current' &&
                  !worldSimLegitimatelySkipped
                ) {
                  state = 'blocked';
                  reason = `${selectedStage.episodeId}:${stage}:${qualification[0]?.[stage].status ?? 'unavailable'}`;
                }
                return stageResult.map((item) => ({
                  ...item,
                  qualification: qualification[0]?.[stage],
                }));
              };
              const needsOuterProjectLock = stage === 'summary' || stage === 'index';
              const landed = await (needsOuterProjectLock
                ? withProjectLock(projectPath, executeStage)
                : executeStage());
              stageResults.push(...landed);
              if (landed.some((item) => !['rebuilt', 'current-reused'].includes(item.outcome)))
                throw new Error(
                  `native-source-update-stage-not-settled:${selectedStage.episodeId}:${stage}`,
                );
            }
          results = stageResults;
          const outcomes = results as { outcome: string }[];
          if (outcomes.some((item) => !['rebuilt', 'current-reused'].includes(item.outcome)))
            state = 'recovery';
        } catch (error) {
          stageError = error;
          state = 'recovery';
          reason = error instanceof Error ? error.message : String(error);
        }
        // Close the stage claim without depending on child history projection; preserve original failure.
        const cancelled = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const current = readNativeSourceUpdateInTx(tx, { operation: input.operation, actor });
          const authority = tx.getSync<{ actor: string; project_path: string; cancelled: number }>(
            "SELECT actor,project_path,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            current.conversationId,
          );
          if (!authority || authority.actor !== actor || authority.project_path !== projectPath)
            return sessionRefusal('native-source-update-history-authority-unavailable');
          return authority.cancelled;
        });
        if (cancelled) state = 'stopped';
        const result = await conversation.submit(
          {
            type: 'write',
            requestId:
              input.resumeActionId === undefined
                ? `source-update-result:${input.operation.originalRequestId}`
                : sourceUpdateResumeRequestId(input.resumeActionId) + ':result',
            entry: {
              kind:
                input.resumeActionId === undefined
                  ? SOURCE_UPDATE_RESULT_KIND
                  : SOURCE_UPDATE_RESUME_RESULT_KIND,
              data: nativeSourceJson({
                version: 1,
                operation: input.operation,
                packetHash: original.packetHash,
                nonce,
                ...(input.resumeActionId === undefined
                  ? {}
                  : { resumeActionId: input.resumeActionId }),
                state,
                results: results ?? null,
                ...(reason ? { reason } : {}),
              }),
            },
          },
          host.context,
        );
        await result.status(host.context);
        try {
          return await host.runtime.adapter.transactionSyncQueued((tx) =>
            projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
          );
        } catch (error) {
          if (stageError !== undefined)
            throw new Error(error instanceof Error ? error.message : String(error), {
              cause: { stageError, projectionError: error },
            });
          throw error;
        }
      };
      owner.promise = run().finally(() => {
        if (sourceUpdateExecutions.get(key) === owner) sourceUpdateExecutions.delete(key);
      });
      return owner.promise;
    },
    async cancelNativeSourceUpdate(input) {
      workbenchSourceUpdateActionInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeSourceUpdateInTx(tx, { operation: input.operation, actor }),
      );
      if (original.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      if (original.artifact.modelCapture) {
        if (!late.ports.cancelNativeOperation)
          return sessionRefusal('native-source-update-cancel-unavailable');
        await late.ports.cancelNativeOperation({ operation: input.operation });
      } else {
        await host.runtime.authority.cancelAuthorityQueued(
          'conversation',
          original.conversationId,
          (tx) => {
            const current = readNativeSourceUpdateInTx(tx, { operation: input.operation, actor });
            if (current.packetHash !== input.expectedPacketHash)
              return sessionRefusal('native-source-update-packet-conflict');
          },
        );
      }
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
      );
    },
    async reconcileNativeSourceUpdate(input) {
      workbenchSourceUpdateActionInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      input = structuredClone(input);
      const view = readNativeSourceUpdateDetached({ operation: input.operation }, actor);
      if (view.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      const key = nativeSourceHash(input.operation);
      if (sourceUpdateExecutions.has(key) || sourceUpdateAdmissions.has(input.operation.sessionId))
        return sessionRefusal('native-source-update-reconcile-in-progress');
      const pending = sourceUpdateReconciliations.get(key);
      if (pending) {
        if (pending.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        return pending.promise;
      }
      // Completed native history is an acknowledgement, including after source
      // drift. Only an explicit reconcile of an unclosed claim opens a writer.
      if (
        view.state === 'prepared' ||
        (view.lastResult &&
          view.latestResume?.state !== 'unfinished' &&
          view.lastResult.actionId === (view.latestResume?.actionId ?? view.packet.actionId))
      )
        return view;
      const recover = async () => {
        const host = await ensureHost();
        const initial = await host.runtime.adapter.transactionSyncQueued((tx) =>
          assertSourceUpdateRecoveryInTx(host, tx, input.operation, input.expectedPacketHash),
        );
        if (initial.history.terminal || !initial.history.latest)
          return host.runtime.adapter.transactionSyncQueued((tx) =>
            projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
          );
        await sourceUpdateValidate(initial.history.original.artifact, input.operation)();
        const qualifications = await Promise.all(
          initial.history.original.artifact.packet.selections
            .flatMap((item) => item.sourceRefs)
            .map((ref) => qualifySource({ projectPath, ref })),
        );
        const claim = initial.history.latest;
        const resumeActionId = claim.data.resumeActionId;
        const requestId =
          resumeActionId === undefined
            ? `source-update-result:${input.operation.originalRequestId}`
            : sourceUpdateResumeRequestId(String(resumeActionId)) + ':result';
        const intent: SourceUpdateRecoveryIntent = {
          operation: input.operation,
          conversationId: initial.history.original.conversationId,
          requestId,
          historyHash: sourceUpdateRecoveryHistoryHash(initial.history),
          plan: initial.plan,
          configHash: initial.configHash,
          qualifications,
          data: {
            version: 1,
            operation: input.operation,
            packetHash: input.expectedPacketHash,
            nonce: claim.data.nonce,
            ...(resumeActionId === undefined ? {} : { resumeActionId }),
            state: 'recovery',
            results: null,
            reason: 'native-source-update-interrupted-claim-reconciled',
          },
        };
        const conversation = await host.runtime.harness.conversation(
          Number(initial.history.original.conversationId) as ConversationId,
          host.context,
        );
        if (!conversation) return sessionRefusal('native-source-update-owner-unavailable');
        installSourceUpdateRecoveryWriter(host);
        const intentKey = `${intent.conversationId}\0${requestId}`;
        if (sourceUpdateRecoveryIntents.has(intentKey))
          return sessionRefusal('native-source-update-reconcile-already-armed');
        sourceUpdateRecoveryIntents.set(intentKey, intent);
        try {
          const submitted = await conversation.submit(
            {
              type: 'write',
              requestId,
              entry: {
                kind:
                  resumeActionId === undefined
                    ? SOURCE_UPDATE_RESULT_KIND
                    : SOURCE_UPDATE_RESUME_RESULT_KIND,
                data: nativeSourceJson(intent.data),
              },
            },
            host.context,
          );
          const status = await submitted.status(host.context);
          sourceUpdateRecoveryIntents.delete(intentKey);
          return await host.runtime.adapter.transactionSyncQueued((tx) => {
            const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
            const terminal = chapterRecord(tx, 'entries', Number(status.entry));
            const retained = [history.initial, ...history.resumes].find(
              (item) => item?.id === claim.id,
            );
            if (
              !retained ||
              !isPlainObject(terminal) ||
              String(terminal.conversationId) !== intent.conversationId ||
              terminal.kind !==
                (resumeActionId === undefined
                  ? SOURCE_UPDATE_RESULT_KIND
                  : SOURCE_UPDATE_RESUME_RESULT_KIND) ||
              nativeSourceHash(terminal.data) !== nativeSourceHash(intent.data) ||
              sourceUpdateRecoveryHistoryHash({
                ...history,
                latest: retained,
                resumes: history.resumes.filter((item) => item.id <= retained.id),
              }) !== intent.historyHash
            )
              return sessionRefusal('native-source-update-reconcile-result-conflict');
            return projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor);
          });
        } finally {
          sourceUpdateRecoveryIntents.delete(intentKey);
        }
      };
      const owner = { packetHash: input.expectedPacketHash, promise: recover() };
      sourceUpdateReconciliations.set(key, owner);
      try {
        return await owner.promise;
      } finally {
        if (sourceUpdateReconciliations.get(key) === owner) sourceUpdateReconciliations.delete(key);
      }
    },
    async persistNativeChapterCheckpoint(input) {
      assertProject(input.projectPath);
      const snapshotSource = input.snapshot;
      input = {
        ...input,
        snapshot: structuredClone(input.snapshot),
        operation: Object.freeze({ ...input.operation }),
        previous: input.previous === undefined ? undefined : Object.freeze({ ...input.previous }),
      };
      const host = await ensureHost();
      const ref = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const proof = chapterAuthorActive.get(chapterOperationKey(input.operation));
        if (proof && isPlainObject(input.snapshot) && isPlainObject(input.snapshot.artifacts)) {
          const supplied = input.snapshot.artifacts[CHAPTER_AUTHOR_CONTINUATION];
          if (supplied !== undefined && nativeSourceHash(supplied) !== nativeSourceHash(proof))
            return sessionRefusal('native-chapter-author-reserved-proof');
          input.snapshot.artifacts[CHAPTER_AUTHOR_CONTINUATION] = structuredClone(proof);
        }
        const key = chapterOperationKey(input.operation);
        const capture = chapterCancellationCaptures.get(key);
        if (
          isPlainObject(input.snapshot) &&
          input.snapshot.status === 'aborted' &&
          capture &&
          snapshotSource === capture.snapshotSource &&
          input.snapshot.runId === capture.runId &&
          input.previous?.runId === capture.runId &&
          input.previous.revision === capture.revision &&
          input.previous.snapshotHash === capture.snapshotHash
        ) {
          chapterCancellationWrites.set(key, capture.runId);
        }
        let ref;
        try {
          ref = chapterCheckpoints.persist(tx, input);
        } finally {
          chapterCancellationWrites.delete(key);
        }
        if (isPlainObject(input.snapshot) && input.snapshot.status !== 'running')
          chapterAuthorActive.delete(chapterOperationKey(input.operation));
        return ref;
      });
      const key = chapterOperationKey(input.operation);
      if (
        isPlainObject(input.snapshot) &&
        input.snapshot.status === 'running' &&
        isPlainObject(snapshotSource)
      )
        chapterCancellationCaptures.set(
          key,
          Object.freeze({
            parentSessionId: input.parentSessionId,
            runId: ref.runId,
            revision: ref.revision,
            snapshotHash: ref.snapshotHash,
            snapshotSource,
          }),
        );
      else chapterCancellationCaptures.delete(key);
      return ref;
    },
    async readNativeChapterCheckpoint(input) {
      assertProject(input.projectPath);
      input = { ...input };
      const host = await ensureHost();
      let retirement:
        | {
            key: string;
            capture: ReturnType<typeof chapterCancellationCaptures.get>;
            author: ReturnType<typeof chapterAuthorActive.get>;
          }
        | undefined;
      const result = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const cancelledClosed = chapterCheckpoints.reconcileCancelled(tx, input);
        if (cancelledClosed) {
          const key = chapterOperationKey(cancelledClosed.operation);
          const capture = chapterCancellationCaptures.get(key);
          if (!capture || capture.runId === cancelledClosed.runId)
            retirement = { key, capture, author: chapterAuthorActive.get(key) };
        }
        if (!input.author) return chapterCheckpoints.read(tx, input);
        const row = tx.getSync<{ status: string }>(
          'SELECT status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
          projectPath,
          input.parentSessionId,
        );
        if (!row) {
          const own = chapterAuthorBinding(tx, {
            projectPath,
            sessionId: input.parentSessionId,
            originalRequestId: input.author.originalRequestId,
          });
          if (
            tx.getSync(
              'SELECT 1 FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? LIMIT 1',
              projectPath,
              input.parentSessionId,
            )
          )
            return sessionRefusal('native-chapter-checkpoint-current-unavailable');
          // Presentation is never a resume grant. Its presence can only prevent
          // silently replacing a pause whose authoritative snapshot was not saved.
          const count = tx.getSync<{ n: number }>(
            'SELECT count(*) AS n FROM (SELECT id FROM entries WHERE conversation_id=? LIMIT 32769)',
            Number(own.conversationId),
          );
          if (!count || count.n > 32768)
            return sessionRefusal('native-chapter-checkpoint-history-window-unsupported');
          let pause: unknown;
          try {
            pause = tx.getSync(
              "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolName')='write_chapter' AND json_extract(record,'$.model[0].details.summary.status')='paused' LIMIT 1",
              Number(own.conversationId),
            );
          } catch {
            return sessionRefusal('native-chapter-checkpoint-history-corrupt');
          }
          if (pause) return sessionRefusal('native-chapter-checkpoint-presentation-only');
          return undefined;
        }
        if (row?.status === 'terminal') {
          const completed = chapterCheckpoints.read(tx, { ...input, forCancellation: true });
          // A completed run is history. A separately admitted author call can start
          // a fresh operation; failed/cancelled/expired pauses are never cleared here.
          if (
            isPlainObject(completed?.snapshot) &&
            (completed.snapshot.status === 'completed' || cancelledClosed)
          )
            return undefined;
          const abandoned = chapterCheckpoints.readExplicitAbortHistory(tx, input);
          if (!abandoned) return sessionRefusal('native-chapter-checkpoint-terminal');
          const old = chapterAuthorBinding(tx, abandoned.operation);
          const origin = parseNativeOperationSnapshot(
            old.revisions[OPERATION_REVISION],
          ).parentOperation;
          const occurrence = parseNativeLiveToolOccurrence(input.author.toolOccurrence);
          if (
            !origin?.toolOccurrence ||
            occurrence.toolName !== 'write_chapter' ||
            input.author.originalRequestId === origin.operation.originalRequestId ||
            input.author.originalRequestId === abandoned.operation.originalRequestId ||
            Number(occurrence.sourceMessageId.slice(3)) <=
              Number(origin.toolOccurrence.sourceMessageId.slice(3))
          )
            return sessionRefusal('native-chapter-author-fresh-source-invalid');
          // This is a new admitted source, not the old-author continuation
          // exception: current authority/capture/finite budget remain mandatory.
          exactOperationBindingInTx(
            host,
            tx,
            {
              projectPath,
              sessionId: input.parentSessionId,
              originalRequestId: input.author.originalRequestId,
            },
            false,
            occurrence,
          );
          const assistant = chapterRecord(
            tx,
            'entries',
            Number(occurrence.sourceMessageId.slice(3)),
          );
          const message =
            isPlainObject(assistant) && Array.isArray(assistant.model)
              ? assistant.model[0]
              : undefined;
          const calls =
            isPlainObject(message) && Array.isArray(message.content)
              ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
              : [];
          const call = calls[occurrence.callIndex];
          if (
            !isPlainObject(call) ||
            !isPlainObject(call.arguments) ||
            nativeSourceHash(call.arguments) !== nativeSourceHash(input.author.params)
          )
            return sessionRefusal('native-chapter-author-params-mismatch');
          return undefined;
        }
        const intake = {
          parentSessionId: input.parentSessionId,
          author: structuredClone(input.author),
        };
        chapterAuthorIntakes.push(intake);
        try {
          return chapterCheckpoints.read(tx, input);
        } finally {
          chapterAuthorIntakes.pop();
        }
      });
      // The transaction must commit before process state is retired. Identity
      // checks preserve a newer run/capture or author entry installed meanwhile.
      if (retirement && chapterCancellationCaptures.get(retirement.key) === retirement.capture) {
        chapterCancellationCaptures.delete(retirement.key);
        if (chapterAuthorActive.get(retirement.key) === retirement.author)
          chapterAuthorActive.delete(retirement.key);
      }
      return result;
    },
    async consumeNativeChapterCheckpoint(input) {
      assertProject(input.checkpoint.projectPath);
      const checkpoint = Object.freeze({ ...input.checkpoint });
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const intake:
          | {
              parentSessionId: string;
              author: ChapterAuthor;
              proof?: NativeChapterAuthorContinuation;
            }
          | undefined = input.author
          ? { parentSessionId: checkpoint.parentSessionId, author: structuredClone(input.author) }
          : undefined;
        if (intake) chapterAuthorIntakes.push(intake);
        try {
          const saved = chapterCheckpoints.read(tx, {
            projectPath,
            parentSessionId: checkpoint.parentSessionId,
            expectedRunId: checkpoint.runId,
          });
          if (!saved || nativeSourceHash(saved.ref) !== nativeSourceHash(checkpoint))
            return sessionRefusal('native-chapter-checkpoint-revision-conflict');
          const proof =
            intake?.proof ??
            chapterAuthorProof(tx, saved.operation, checkpoint.parentSessionId, saved.snapshot);
          const claim = chapterCheckpoints.consume(tx, checkpoint);
          if (proof) chapterAuthorActive.set(chapterOperationKey(saved.operation), proof);
          return claim;
        } finally {
          if (intake) chapterAuthorIntakes.pop();
        }
      });
    },
    async qualifyNativeAuthorProfileTool(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const { witness } = readProfileAutoSourceInTx(host, tx, input);
        return {
          projectPath,
          conversationId: witness.conversationId,
          toolTaskId: witness.liveProducer!.toolTaskId,
        };
      });
    },
    async runNativeOperationTool<T>(
      input: PiNativeOperationToolInput,
      execute: (context: PiNativeOccurrenceContext) => Promise<T>,
    ): Promise<T> {
      assertProject(input.operation.projectPath);
      if (input.role !== 'chain-mutation' && input.role !== 'author-profile-auto')
        return sessionRefusal('native-operation-tool-role-unsupported');
      const host = await ensureHost();
      return runOperationTool(
        host,
        input.role === 'author-profile-auto'
          ? { ...input, toolId: 'author_profile_update', invocationKey: '' }
          : input,
        execute,
      );
    },
    async readNativeOperationSourceRevisions(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => ({
        ...exactOperationBindingInTx(host, tx, operation, 'history').revisions,
      }));
    },
    async readNativeOperationRoleToolCandidates(input) {
      assertProject(input.operation.projectPath);
      const origin: ConfiguredOrigin = {
        kind: 'operation',
        operation: Object.freeze({ ...input.operation }),
        role: input.role,
        ...(input.toolOccurrence === undefined
          ? {}
          : { toolOccurrence: parseNativeLiveToolOccurrence(input.toolOccurrence) }),
      };
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          'history',
          input.toolOccurrence,
        );
        // Reading a captured local root's manifest is not a model invocation.
        const selection =
          original.snapshot.rootRole === input.role && input.toolOccurrence === undefined
            ? parseNativeConfiguredRole(original.snapshot.roles[input.role])
            : readConfiguredOriginInTx(host, tx, origin).selection;
        return captureToolManifest(selection.toolCandidates ?? []);
      });
    },
    async readNativeOperationRoleModel(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(host, tx, input.operation, 'history');
        const role = original.snapshot.roles[input.role];
        if (!role) throw new Error('native-operation-role-unavailable');
        return structuredClone(parseNativeConfiguredRole(role).modelRef);
      });
    },
    async readNativeOperationAssistantText(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      if (!/^pi[@:][1-9][0-9]*$/.test(input.sourceMessageId))
        throw new Error('native-operation-assistant-identity-invalid');
      const location = await host.runtime.adapter.transactionSyncQueued(
        (tx) => exactOperationBindingInTx(host, tx, input.operation, 'history').conversationId,
      );
      const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
        location,
      );
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(host, tx, input.operation, 'history');
        const answer = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=? AND conversation_id=?',
            Number(input.sourceMessageId.slice(3)),
            Number(original.conversationId),
          )?.record ?? 'null',
        );
        if (!answer) return undefined;
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
            answer.byTaskId,
            Number(original.conversationId),
          )?.record ?? 'null',
        );
        if (
          answer.kind !== 'pi.assistant' ||
          task?.kind !== 'pi.generation' ||
          task.id !== answer.byTaskId
        )
          throw new Error('native-operation-assistant-producer-mismatch');
        const memo = task.memos?.[PREPARATION_ORIGIN_MEMO];
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(original.conversationId),
            input.operation.originalRequestId,
          )?.record ?? 'null',
        );
        if (
          visibility.scopes.some(
            (scope) =>
              nativeSourceHash(scope.operation) === nativeSourceHash(input.operation) &&
              scope.taskIds.includes(task.id),
          )
        ) {
          // The helper requalified the immutable task identity captured while
          // its actual memo still existed, including after terminal cleanup.
        } else if (submission?.status === 'done' && submission.answer === answer.id) {
          qualifyNativeOriginalAnswer({
            conversationId: original.conversationId,
            originalRequestId: input.operation.originalRequestId,
            submission,
            answer,
            task,
          });
        } else if (memo?.kind === 'generic') {
          if (
            !submission ||
            memo.conversationId !== Number(original.conversationId) ||
            memo.taskId !== task.id ||
            !Array.isArray(memo.inputs) ||
            memo.inputs.length !== 1 ||
            memo.inputs[0] !== submission.id
          )
            throw new Error('native-operation-assistant-origin-mismatch');
        } else if (isPlainObject(memo) && memo.kind === undefined && memo.version === 1) {
          if (
            !submission ||
            String(memo.conversationId) !== original.conversationId ||
            memo.taskId !== task.id ||
            memo.requestId !== input.operation.originalRequestId ||
            memo.submissionId !== submission.id ||
            memo.inputEntryId !== submission.entry
          )
            throw new Error('native-operation-assistant-origin-mismatch');
        } else {
          const origin = readWorkbenchInputOrigin(tx, {
            conversationId: original.conversationId,
            taskId: String(task.id),
            originalRequestId: input.operation.originalRequestId,
            projectPath,
            candidate: memo,
          });
          if (!origin) throw new Error('native-operation-assistant-origin-mismatch');
        }
        return (answer.model ?? [])
          .flatMap(
            (message: { role?: string; content?: readonly { type: string; text?: string }[] }) =>
              message.role === 'assistant'
                ? (message.content ?? []).flatMap((part) =>
                    part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
                  )
                : [],
          )
          .join('');
      });
    },
    async readNativeOperationSourceReceipts(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const expected =
        input.expectedSourceRevisions === undefined
          ? undefined
          : { ...input.expectedSourceRevisions };
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        readOperationSourceReceiptsInTx(host, tx, operation, expected),
      );
    },
    registerNativeEnhancedGoalRestorer(restorer) {
      const prior = enhancedGoalRestorers.get(restorer.family);
      if (prior && prior !== restorer) {
        // Preserve Shell's built-in authoritative restorer (setting-summary / world-extraction)
        // when workflow.ts replays fallback registration at project host open (#829).
        if (BUILTIN_ENHANCED_GOAL_RESTORERS.has(prior)) return;
        throw new Error('native-enhanced-restorer-conflict');
      }
      enhancedGoalRestorers.set(restorer.family, restorer);
    },
    async resolveNativeEnhancedGoals(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        if (input.activityId !== undefined) {
          return { status: 'unavailable' as const, reason: 'mapping-unavailable' as const };
        }
        const liveGoalIds = collectLiveEnhancedGoalIds(
          enhancedGoalControllers,
          enhancedGoalContinuationControllers,
        );
        if (input.sessionId === '*') {
          return {
            status: 'available' as const,
            goals: collectWildcardEnhancedGoalViewsInTx(tx, {
              projectPath,
              liveGoalIds,
              nowMs: now(),
              goalIdOf: nativeEnhancedGoalId,
              isWorkflowPending: (ref, state) =>
                enhancedOriginalWorkflowPendingInTx(host, tx, ref, state),
              buildView: (ref) => enhancedGoalViewInTx(host, tx, ref),
            }),
          };
        }
        const mappings = tx.allSync<{ business_id: string; conversation_id: string }>(
          `WITH RECURSIVE linked(business_id) AS (
          SELECT ? UNION SELECT m.business_id FROM closure_pi_session_map m JOIN linked l ON m.parent_business_id=l.business_id WHERE m.project_path=?
        ) SELECT DISTINCT m.business_id,m.conversation_id FROM closure_pi_session_map m JOIN linked l ON l.business_id=m.business_id
          WHERE m.project_path=? AND m.map_kind IN ('session','child','oneshot')`,
          input.sessionId,
          projectPath,
          projectPath,
        );
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.sessionId,
          forCancellation: true,
        });
        const { sessionId } = input;
        if (!mappings.length && !checkpoint)
          return { status: 'unavailable' as const, reason: 'mapping-unavailable' as const };
        const sessionIds = new Set<string>([sessionId, ...mappings.map((m) => m.business_id)]);
        if (checkpoint) sessionIds.add(checkpoint.operation.sessionId);
        reconcileOrphanEnhancedGoalsInTx(tx, {
          projectPath,
          sessionIds: [...sessionIds],
          liveGoalIds,
          nowMs: now(),
        });
        const operations = new Map<string, PiNativeOperationRef>();
        let armed = false;
        const add = (operation: PiNativeOperationRef) => {
          const root = exactOperationBindingInTx(host, tx, operation, 'history');
          if (!root.snapshot.enhancedGeneration) return;
          armed = true;
          operations.set(nativeSourceHash(operation), operation);
        };
        if (checkpoint) add(checkpoint.operation);
        for (const mapping of mappings) {
          const latest = tx.getSync<{ request_id: string; binding_json: string }>(
            `SELECT request_id,binding_json FROM closure_pi_bindings
             WHERE conversation_id=?
               AND request_id NOT LIKE 'workbench-input:%'
               AND request_id NOT LIKE 'workbench-accepted:%'
               AND request_id NOT LIKE 'workbench-admission:%'
               AND request_id NOT LIKE 'workbench-mode:%'
               AND request_id NOT LIKE 'workbench-question:%'
               AND request_id NOT LIKE 'workbench-answer:%'
               AND request_id NOT LIKE 'workbench-parent:%'
               AND request_id NOT LIKE 'read-context-question:%'
               AND request_id NOT LIKE 'read-context-answer:%'
               AND request_id NOT LIKE 'discussion-plan:%'
               AND request_id NOT LIKE 'discussion-answer:%'
               AND request_id NOT LIKE 'discussion-member:%'
               AND request_id NOT LIKE 'enhanced-normal-history:%'
             ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`,
            mapping.conversation_id,
          );
          if (!latest) continue;
          const binding = JSON.parse(latest.binding_json) as {
            authority?: { revisions?: Record<string, string> };
          };
          const rawOperation = binding.authority?.revisions?.[OPERATION_REVISION];
          if (!rawOperation) continue;
          let resolvedRequestId = latest.request_id;
          try {
            const parsedOp = JSON.parse(rawOperation) as {
              projectPath?: unknown;
              sessionId?: unknown;
              originalRequestId?: unknown;
            };
            if (
              parsedOp &&
              typeof parsedOp === 'object' &&
              parsedOp.projectPath === projectPath &&
              parsedOp.sessionId === mapping.business_id &&
              typeof parsedOp.originalRequestId === 'string' &&
              parsedOp.originalRequestId.length > 0 &&
              parsedOp.originalRequestId !== latest.request_id
            ) {
              const rootBinding = tx.getSync<{ request_id: string }>(
                'SELECT request_id FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                mapping.conversation_id,
                parsedOp.originalRequestId,
              );
              if (rootBinding) resolvedRequestId = parsedOp.originalRequestId;
            }
          } catch {
            /* fall through to exactOperationBindingInTx which fails closed */
          }
          add({
            projectPath,
            sessionId: mapping.business_id,
            originalRequestId: resolvedRequestId,
          });
        }
        // P0-3: Union all non-terminal paused goals (from earlier request_ids in the
        // same session tree) so sending a new turn never evaporates paused goals.
        const pausedGoals: import('@closure/shared-contracts').PiNativeEnhancedGoalView[] = [];
        const seenGoalIds = new Set<string>();
        for (const mapping of mappings) {
          const rows = tx.allSync<{ operation_json: string; goal_key: string; state_json: string }>(
            `SELECT operation_json,goal_key,state_json FROM closure_pi_enhanced_goals
             WHERE json_extract(operation_json,'$.projectPath')=? AND json_extract(operation_json,'$.sessionId')=?
             ORDER BY updated_at_ms DESC`,
            projectPath,
            mapping.business_id,
          );
          for (const row of rows) {
            const state = JSON.parse(
              row.state_json,
            ) as import('../nativeEnhancedGoalStore').NativeEnhancedGoalState;
            const operation = JSON.parse(row.operation_json) as PiNativeOperationRef;
            const ref = { operation, goalKey: row.goal_key };
            const nonTerminal = !state.completed && state.stage !== 'cancelled';
            const workflowPending =
              state.completed && enhancedOriginalWorkflowPendingInTx(host, tx, ref, state);
            if (!nonTerminal && !workflowPending) continue;
            try {
              const root = exactOperationBindingInTx(host, tx, operation, 'history');
              if (!root.snapshot.enhancedGeneration) continue;
              armed = true;
              const view = enhancedGoalViewInTx(host, tx, ref);
              const goalId = nativeEnhancedGoalId(ref);
              if (view && !seenGoalIds.has(goalId)) {
                seenGoalIds.add(goalId);
                pausedGoals.push(view);
              }
            } catch {
              /* ignore unbindable rows */
            }
          }
        }
        if (!armed) return { status: 'unavailable' as const, reason: 'not-armed' as const };
        const goals: import('@closure/shared-contracts').PiNativeEnhancedGoalView[] = [];
        for (const operation of operations.values()) {
          for (const row of tx.allSync<{ goal_key: string; state_json: string }>(
            `SELECT goal_key,state_json FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=?
            AND json_extract(operation_json,'$.sessionId')=? AND json_extract(operation_json,'$.originalRequestId')=? ORDER BY updated_at_ms DESC`,
            projectPath,
            operation.sessionId,
            operation.originalRequestId,
          )) {
            const ref = { operation, goalKey: row.goal_key };
            const goalId = nativeEnhancedGoalId(ref);
            if (seenGoalIds.has(goalId) || parseArchivedGoalRow(row.state_json)) continue;
            const view = enhancedGoalViewInTx(host, tx, ref);
            if (view) {
              seenGoalIds.add(goalId);
              goals.push(view);
            }
          }
        }
        goals.push(...pausedGoals);
        return { status: 'available' as const, goals };
      });
    },
    async prepareNativeEnhancedChapter(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      if (input.preChainDirectCheck) {
        // P0 B-01: preChainDirectCheck runs during the live parent turn (before submission
        // reaches 'done'), so use 'history' binding + explicit authority adjudication.
        const capture = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const root = exactOperationBindingInTx(host, tx, input.operation, 'history');
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          return root.snapshot.enhancedGeneration;
        });
        if (!capture) return undefined;
        const targetChapterForTrack = input.chapterId || input.preChainDirectCheck.episodeId;
        const preflightContext = collectNativeProjectPreflightContext({
          ...(targetChapterForTrack ? { targetChapterId: targetChapterForTrack } : {}),
          ...(input.preChainDirectCheck.promptText
            ? { promptText: input.preChainDirectCheck.promptText }
            : {}),
        });
        const { config: effectiveConfig } = resolveEnhancedConfigForSessionTrack(
          projectPath,
          capture.config,
          {
            sessionId: input.operation.sessionId,
            ...(targetChapterForTrack ? { targetChapterId: targetChapterForTrack } : {}),
            writingRulesR18: preflightContext.writingRulesR18 === true,
          },
        );
        if (!effectiveConfig.r18TagDirectTrigger) return undefined;
        const directAssignments = selectNativeDirectAssignments(effectiveConfig);
        const currentConfig = readModelConfigFromDisk();
        const availableDirect = directAssignments.find((assignment) =>
          nativeEnhancedGeneratorAvailable(capture, assignment, currentConfig),
        );
        if (!availableDirect) return undefined;
        const store = createNativeContentRatingStore((fn) =>
          host.runtime.adapter.transactionSyncQueued(fn),
        );
        const r18CheckConfig = {
          ...effectiveConfig,
          manualEnabled: false,
          sexAuto: { ...effectiveConfig.sexAuto, enabled: false },
          violenceAuto: { ...effectiveConfig.violenceAuto, enabled: false },
        };
        const preflight = await evaluateNativePreflightSources({
          config: r18CheckConfig,
          ...preflightContext,
          materials: [],
          store,
        });
        const promptTagsMatched =
          typeof input.preChainDirectCheck.promptText === 'string' &&
          /(?:^|[\s#\[,"'])(?:r18|r-18|18\+|18禁)(?:$|[\s\]"',:;])/i.test(
            input.preChainDirectCheck.promptText,
          );
        if (!preflight.shortCircuitEffective && !promptTagsMatched) return undefined;
        const directIndex = directAssignments.indexOf(availableDirect);
        const directAttempt = issueNativeEnhancedAttempt({
          version: 1,
          ref: { operation: input.operation, goalKey: input.goalKey },
          role: 'writer-draft',
          phase: 'direct',
          ...(directIndex >= 0 ? { directIndex } : { directIndex: 0 }),
        });
        return {
          ref: { operation: { ...input.operation }, goalKey: input.goalKey },
          materials: [],
          directTrigger: true,
          directModelRef: { keyId: availableDirect.keyId, modelId: availableDirect.modelId },
          directAttempt,
        };
      }
      const locator = chapterGoalLocator(input.goalKey);
      if (locator.runId !== input.runId) throw new Error('native-enhanced-chapter-run-mismatch');
      const armed = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, input.operation);
        if (!root.snapshot.enhancedGeneration) return false;
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: locator.sessionId,
          expectedRunId: input.runId,
          forCancellation: true,
        });
        const snapshot = checkpoint?.snapshot as
          | { artifacts?: Record<string, unknown> }
          | undefined;
        const candidate = snapshot?.artifacts?.chapter_accept as
          | { chapterId?: unknown }
          | undefined;
        if (
          !checkpoint ||
          nativeSourceHash(checkpoint.operation) !== nativeSourceHash(input.operation) ||
          candidate?.chapterId !== input.chapterId
        )
          throw new Error('native-enhanced-chapter-original-mismatch');
        return true;
      });
      return armed ? prepareNativeEnhancedChapter(input) : undefined;
    },
    async readNativeEnhancedChapterMaterial(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      const descriptor = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, input.ref.operation);
        if (!root.snapshot.enhancedGeneration)
          throw new Error('native-enhanced-operation-not-armed');
        const saved = readNativeEnhancedGoalState(tx, input.ref);
        if (saved) {
          if (
            !saved.state.input?.materials.some(
              (material) => nativeSourceHash(material.source) === nativeSourceHash(input.source),
            )
          )
            throw new Error('native-enhanced-chapter-source-outside-goal');
          return undefined;
        }
        const locator = chapterGoalLocator(input.ref.goalKey);
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: locator.sessionId,
          expectedRunId: locator.runId,
          forCancellation: true,
        });
        const candidate = (
          checkpoint?.snapshot as { artifacts?: { chapter_accept?: { chapterId?: string } } }
        )?.artifacts?.chapter_accept;
        if (
          !checkpoint ||
          nativeSourceHash(checkpoint.operation) !== nativeSourceHash(input.ref.operation) ||
          !candidate?.chapterId
        )
          throw new Error('native-enhanced-chapter-original-mismatch');
        return {
          operation: input.ref.operation,
          goalKey: input.ref.goalKey,
          family: 'write' as const,
          chapterId: candidate.chapterId,
          runId: locator.runId,
        };
      });
      if (descriptor) {
        const prepared = await prepareNativeEnhancedChapter(descriptor);
        if (
          !prepared.materials.some(
            (material) => nativeSourceHash(material.source) === nativeSourceHash(input.source),
          )
        )
          throw new Error('native-enhanced-chapter-source-outside-original');
      }
      return readNativeEnhancedChapterMaterial(input);
    },
    async qualifyNativeEnhancedChapterCandidate(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        withCurrentNativeToolSourceGuard(() => {
          const saved = readNativeEnhancedGoalState(tx, input.ref);
          const previous = saved?.state.publicationHistory?.at(-1);
          const root = exactOperationBindingInTx(
            host,
            tx,
            input.ref.operation,
            previous ? 'history' : false,
          );
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            root.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          if (previous)
            assertNativeChapterSourceReceiptsCurrent(
              projectPath,
              root.revisions,
              readOperationSourceReceiptsInTx(host, tx, input.ref.operation),
            );
          if (
            !saved ||
            !['write', 'revise'].includes(saved.state.family) ||
            saved.state.completed ||
            saved.state.stage === 'cancelled' ||
            saved.state.publication.status !== 'dispatching' ||
            saved.state.candidate?.hash !== input.candidateSha256
          )
            throw new Error('native-enhanced-chapter-candidate-not-dispatching');
          return {
            data: structuredClone(saved.state.candidate.data) as Readonly<Record<string, Json>>,
            ...(previous
              ? {
                  previousPublication: {
                    candidateSha256: previous.candidate.hash,
                    receipt: structuredClone(previous.receipt),
                  },
                }
              : {}),
          };
        }),
      );
    },
    async readNativeEnhancedChapterPublication(input) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      const confirmedReceipt = await host.runtime.adapter.transactionSyncQueued((tx) =>
        withCurrentNativeToolSourceGuard(() => {
          exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
          const saved = readNativeEnhancedGoalState(tx, input.ref);
          if (
            !saved ||
            !['write', 'revise'].includes(saved.state.family) ||
            (saved.state.candidate?.hash !== input.candidateSha256 &&
              !saved.state.publicationHistory?.some(
                (publication) => publication.candidate.hash === input.candidateSha256,
              ))
          )
            throw new Error('native-enhanced-chapter-candidate-unavailable');
          for (const receipt of readOperationSourceReceiptsInTx(host, tx, input.ref.operation)) {
            if (
              receipt.kind !== 'native-chapter-source-mutation' ||
              receipt.toolId !== 'accept_chapter_candidate'
            )
              continue;
            const row = tx.getSync<{ result_json: string }>(
              "SELECT result_json FROM closure_pi_occurrences WHERE occurrence_key=? AND status='confirmed'",
              receipt.occurrenceKey,
            );
            if (!row) continue;
            const result = JSON.parse(row.result_json) as {
              metadata?: { nativeEnhancedChapter?: { ref: unknown; candidateSha256?: string } };
            };
            const binding = result.metadata?.nativeEnhancedChapter;
            if (
              binding?.candidateSha256 === input.candidateSha256 &&
              nativeSourceHash(binding.ref) === nativeSourceHash(input.ref)
            )
              return result as Json;
          }
          return undefined;
        }),
      );
      return readNativeEnhancedChapterPublication(input, { confirmedReceipt });
    },
    async runNativeEnhancedGoal(input, consumer) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      input = {
        ...input,
        ref: structuredClone(input.ref),
        fields: structuredClone(input.fields),
        materials: structuredClone(input.materials),
      };
      const key = nativeEnhancedGoalId(input.ref);
      const controller = new AbortController();
      const signal = AbortSignal.any([
        input.abort,
        controller.signal,
        enhancedDecisionLifetime.signal,
      ]);
      if (enhancedGoalControllers.has(key)) throw new Error('native-enhanced-goal-writer-busy');
      const continuing = enhancedGoalContinuationControllers.get(key);
      if (continuing && input.abort !== continuing.signal)
        throw new Error('native-enhanced-goal-writer-busy');
      input = { ...input, abort: signal };
      const readOriginal = (
        tx: BetterSqliteTransactionContext,
        pendingPostTagReceipt?: PiNativeChapterSourceMutationReceipt,
      ) => {
        signal.throwIfAborted();
        const saved = readNativeEnhancedGoalState(tx, input.ref);
        const mapping = tx.getSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
          projectPath,
          input.ref.operation.sessionId,
        );
        const done =
          mapping &&
          tx.getSync<{ status: string }>(
            'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(mapping.conversation_id),
            input.ref.operation.originalRequestId,
          )?.status === 'done';
        const occurrence =
          saved?.state.continueActionIds.length && done ? undefined : input.toolOccurrence;
        const effectStarted =
          !!saved &&
          (saved.state.publication.status !== 'pending' ||
            !!saved.state.publicationHistory?.length);
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.ref.operation,
          effectStarted ? 'history' : false,
          occurrence,
        );
        const capture = root.snapshot.enhancedGeneration;
        if (!capture) throw new Error('native-enhanced-operation-not-armed');
        assertNativeEnhancedDecisionModelsCurrent(capture, readModelConfigFromDisk());
        if (!Object.hasOwn(root.snapshot.roles, input.role))
          throw new Error('native-enhanced-role-unavailable');
        let original = root.revisions['closure.enhanced-original-input'];
        let summary: NativeEnhancedSummaryIntake | undefined;
        if (input.family === 'setting-summary') {
          summary = readNativeEnhancedSummaryIntake(tx, input.ref);
          if (
            !summary ||
            input.role !== 'setting-summary' ||
            summaryBindingHash(root) !== summary.bindingSha256 ||
            nativeSourceHash(input.toolOccurrence) !== nativeSourceHash(summary.occurrence)
          )
            throw new Error('native-summary-original-unavailable');
          summaryOccurrenceInTx(host, tx, summary);
          original = summary.original;
        }
        if (input.family === 'world-extraction') {
          if (root.snapshot.rootKind !== 'source-update' || input.role !== 'source-update-world')
            throw new Error('native-source-update-enhanced-original-mismatch');
          const frozen = JSON.parse(root.revisions['closure.enhanced-world-inputs'] ?? 'null');
          if (!isPlainObject(frozen) || typeof frozen[input.ref.goalKey] !== 'string')
            throw new Error('native-source-update-enhanced-original-unavailable');
          original = frozen[input.ref.goalKey] as string;
        }
        if (input.family === 'research' && input.role === 'research-report') {
          const intake = readNativeEnhancedResearchReportIntake(tx, input.ref);
          if (
            !intake ||
            nativeSourceHash(intake.occurrence) !== nativeSourceHash(input.toolOccurrence)
          )
            throw new Error('native-enhanced-research-report-original-unavailable');
          researchReportInTx(host, tx, intake);
          original = intake.original;
        }
        if (!original) throw new Error('native-enhanced-original-input-unavailable');
        const lineage = root.lineage;
        if (saved?.state.decisionOriginal) {
          const member = exactOperationBindingInTx(
            host,
            tx,
            saved.state.decisionOriginal,
            effectStarted ? 'history' : false,
          );
          if (
            !sameRunBudgetBindingBlock(member.rawBlock, root.rawBlock) ||
            (!member.lineage.some(
              (ref) => nativeSourceHash(ref) === nativeSourceHash(input.ref.operation),
            ) &&
              nativeSourceHash(saved.state.decisionOriginal) !==
                nativeSourceHash(input.ref.operation))
          )
            throw new Error('native-enhanced-decision-member-unrelated');
        }
        const authority = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          root.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
        if (
          effectStarted &&
          ['write', 'revise'].includes(input.family) &&
          root.revisions.native_chapter_source_basis !== undefined
        ) {
          const receipts = readOperationSourceReceiptsInTx(host, tx, input.ref.operation);
          assertNativeChapterSourceReceiptsCurrent(
            projectPath,
            root.revisions,
            pendingPostTagReceipt &&
              !receipts.some(
                (r) =>
                  r.kind === 'native-chapter-source-mutation' &&
                  r.occurrenceKey === pendingPostTagReceipt.occurrenceKey,
              )
              ? [...receipts, pendingPostTagReceipt]
              : receipts,
          );
        }
        return {
          root,
          capture,
          original,
          selection: parseNativeConfiguredRole(root.snapshot.roles[input.role]),
          occurrence,
          lineage,
          cancelGeneration: authority.binding.cancelGeneration,
          summary,
        };
      };
      const initial = await host.runtime.adapter.transactionSyncQueued(readOriginal);
      const media = prepareNativeEnhancedMedia({
        projectPath,
        sessionId: input.ref.operation.sessionId,
        original: initial.original,
      });
      const assertCurrent = async () => {
        signal.throwIfAborted();
        media.assertCurrent();
        const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
          readNativeEnhancedGoalState(tx, input.ref),
        );
        if (saved?.state.publication.status === 'confirmed' && saved.state.candidate) {
          if (
            !(await consumer.validatePublished({
              data: saved.state.candidate.data as Readonly<Record<string, Json>>,
              receipt: saved.state.publication.receipt as Json,
            }))
          )
            throw new Error('native-enhanced-publication-readback-unconfirmed');
        } else if (!saved || saved.state.publication.status === 'pending')
          await input.validateSource();
        signal.throwIfAborted();
        const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
        if (
          current.original !== initial.original ||
          nativeSourceHash(current.capture) !== nativeSourceHash(initial.capture)
        )
          throw new Error('native-enhanced-original-changed');
      };
      const verifyMaterial = async (
        material: PiNativeEnhancedGoalRunInput['materials'][number],
      ) => {
        const historical = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const saved = readNativeEnhancedGoalState(tx, input.ref)?.state;
          if (!saved?.publicationHistory?.length || !['write', 'revise'].includes(saved.family))
            return false;
          const frozen = saved.input?.materials.find(
            (item) => nativeSourceHash(item) === nativeSourceHash(material),
          );
          if (!frozen) throw new Error('native-enhanced-historical-material-mismatch');
          const root = readOriginal(tx).root;
          // These exact full bytes were SourceLifecycle-qualified before the
          // first publication and persisted with the original goal. Only the
          // original chapter's real mutation chain may advance their sources.
          assertNativeChapterSourceReceiptsCurrent(
            projectPath,
            root.revisions,
            readOperationSourceReceiptsInTx(host, tx, input.ref.operation),
          );
          return true;
        });
        if (historical) return;
        if (!consumer.readMaterial)
          throw new Error('native-enhanced-whole-material-reader-required');
        const observed = await consumer.readMaterial(material.source);
        if (
          !observed.complete ||
          observed.text !== material.text ||
          nativeSourceHash(observed.source) !== nativeSourceHash(material.source)
        )
          throw new Error('native-enhanced-material-payload-unqualified');
        const qualified = await (options.workbenchSources?.qualifySource({
          projectPath,
          ref: material.source,
        }) ?? qualifySource({ projectPath, ref: material.source, signal }));
        if (qualified.status !== 'current')
          throw new Error('native-enhanced-material-source-not-current');
      };
      const stopReason = (cause: unknown): EnhancedStopReason => {
        if (signal.aborted) return { kind: 'cancelled' };
        if (cause instanceof EnhancedHostStopError) return cause.reason;
        return classifyEnhancedStopReason(cause, false, nativeEnhancedBudgetFailureDimension);
      };
      const stopped = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn();
        } catch (cause) {
          throw new EnhancedHostStopError(stopReason(cause));
        }
      };
      const decision = async (request: import('@closure/shared-contracts').DecisionRequest) =>
        stopped(async () => {
          const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
            readNativeEnhancedGoalState(tx, input.ref),
          );
          const original = saved?.state.decisionOriginal ?? input.ref.operation;
          const actionId = saved?.state.continueActionIds.at(-1);
          if (actionId) enhancedDecisionContinuations.set(request, { ref: input.ref, actionId });
          if (
            saved?.state.publication.status === 'confirmed' &&
            saved.state.candidate &&
            ['goal-validation', 'content-rating'].includes(request.purpose)
          )
            enhancedPublishedDecisions.set(request, {
              ref: input.ref,
              candidateSha256: saved.state.candidate.hash,
              receiptSha256: nativeSourceHash(saved.state.publication.receipt),
            });
          else if (saved?.state.publicationHistory?.length) {
            const prior = saved.state.publicationHistory.at(-1)!;
            enhancedPublishedDecisions.set(request, {
              ref: input.ref,
              candidateSha256: prior.candidate.hash,
              receiptSha256: nativeSourceHash(prior.receipt),
              prior: true,
            });
          }
          const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
          const selectionForCarrier =
            request.purpose === 'content-rating'
              ? initial.capture.classifier
              : initial.capture.evaluator;
          const carrierKey = carrierKeyForSelection({
            keyId: request.model.keyId,
            backend: request.backend,
            ...(selectionForCarrier && 'endpoint' in selectionForCarrier.connection
              ? { endpoint: selectionForCarrier.connection.endpoint }
              : {}),
          });
          return withNativeEnhancedCarrierLease(
            {
              carrierKey,
              capacity: request.backend === 'llama-systemone' ? 1 : 8,
              label: `decision:${request.purpose}`,
            },
            () =>
              late.ports.runNativeEnhancedDecision!({
                operation: original,
                request,
                abort: signal,
                validateSource: assertCurrent,
                ...(nativeSourceHash(original) === nativeSourceHash(input.ref.operation) &&
                current.occurrence
                  ? { toolOccurrence: current.occurrence }
                  : {}),
              }),
          );
        });
      const decide: import('../nativeEnhancedRequirements').NativeEnhancedDecide = (request) => {
        if (!initial.capture.evaluator) throw new Error('native-enhanced-evaluator-unconfigured');
        return decision({
          ...request,
          input: [...request.input, ...media.images.map((image) => image.input)],
          model: initial.capture.evaluator.modelRef,
          backend: initial.capture.evaluator.connection.backend,
        });
      };
      const localRuntime = options.resolveLocalDecisionRuntime
        ? options.resolveLocalDecisionRuntime()
        : options.localDecisionRuntime;
      const store = createNativeContentRatingStore((fn) =>
        host.runtime.adapter.transactionSyncQueued(fn),
      );
      const classificationPolicy =
        options.enhancedClassificationPolicy ??
        resolveNativeEnhancedClassificationPolicy({
          capture: initial.capture,
          accessScopeKey: nativeSourceHash({ projectPath }),
          ...(localRuntime ? { localRuntime } : {}),
        });
      const { targetChapterIdFromGoal, cachedTargetChapterId } =
        await resolveEnhancedGoalTargetChapterIds({
          family: input.family,
          goalKey: input.ref.goalKey,
          materials: input.materials,
          readCheckpointSnapshot: (goalKey) => {
            const locator = chapterGoalLocator(goalKey);
            return host.runtime.adapter.transactionSyncQueued(
              (tx) =>
                chapterCheckpoints.read(tx, {
                  projectPath,
                  parentSessionId: locator.sessionId,
                  expectedRunId: locator.runId,
                  forCancellation: true,
                })?.snapshot,
            );
          },
        });
      const inferGoalTargetChapterId = (): string | undefined => cachedTargetChapterId;
      const preflightContext = collectNativeProjectPreflightContext({
        targetChapterId: inferGoalTargetChapterId(),
        promptText: media.text,
      });
      const effectiveCapture = initial.capture.config.tracks
        ? {
            ...initial.capture,
            config: resolveEnhancedConfigForSessionTrack(projectPath, initial.capture.config, {
              sessionId: input.ref.operation.sessionId,
              targetChapterId: cachedTargetChapterId,
              writingRulesR18: preflightContext.writingRulesR18 === true,
            }).config,
          }
        : initial.capture;
      const preflight = await evaluateNativePreflightSources({
        config: effectiveCapture.config,
        ...preflightContext,
        materials: input.materials,
        ...(initial.summary
          ? {
              settingDocuments: [
                ...preflightContext.settingDocuments,
                {
                  settingId: initial.summary.target.relativePath,
                  content: initial.summary.target.source,
                },
              ],
            }
          : {}),
        store,
      });
      const hasPreflightOutcome = enhancedPreflightOutcomes.has(nativeSourceHash(input.ref));
      const forceEffective =
        (!hasPreflightOutcome && enhancedForceEffectiveRefs.has(nativeSourceHash(input.ref))) ||
        preflight.shortCircuitEffective;
      const triggerReason: EnhancedGoalTriggerReason | undefined =
        input.forceDirect === true
          ? 'force-direct'
          : (preflight.shortCircuitReason ??
            (enhancedForceEffectiveRefs.has(nativeSourceHash(input.ref))
              ? 'classifier-auto'
              : undefined));
      const hasInitialOutcome =
        enhancedInitialOutcomeRefs.has(nativeSourceHash(input.ref)) ||
        (consumer as { initialOutcome?: unknown }).initialOutcome !== undefined;
      const classification = createNativeEnhancedClassification({
        capture: effectiveCapture,
        operation: {
          operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
          budgetRef: initial.root.rawBlock.budgetRef,
          cancelGeneration: initial.cancelGeneration,
          signal,
        },
        store,
        executeDecision: (request) => decision(request),
        materials: preflight.remainingMaterials,
        exemptedSafeSources:
          preflight.exemptedSafeSources + media.images.length + (media.texts?.length ?? 0),
        reusedReferences: preflight.reusedReferences,
        allowReusableSourceCache: true,
        ...(localRuntime ? { localRuntime } : {}),
        policy: classificationPolicy,
        assertCurrent,
        proofPayload: async (proof) => {
          await assertCurrent();
          if (
            !effectiveCapture.classifier ||
            nativeSourceHash(proof.selection) !== nativeSourceHash(effectiveCapture.classifier) ||
            !classificationPolicy ||
            nativeSourceHash(proof.policy) !== nativeSourceHash(classificationPolicy)
          )
            return false;
          if (proof.kind === 'material') {
            await verifyMaterial(proof.material);
            return true;
          }
          if (proof.kind === 'prompt') return proof.promptText === media.text;
          const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
            readNativeEnhancedGoalState(tx, input.ref),
          );
          const actual = saved?.state.pendingTvdData ?? saved?.state.candidate;
          return !!actual && nativeSourceHash(actual) === nativeSourceHash(proof.candidate);
        },
      });
      enhancedGoalControllers.set(key, controller);
      if (input.family === 'world-extraction')
        enhancedSourceUpdateOwners.set(nativeSourceHash(input.ref.operation), input.ref);
      const releaseActivity = retainEnhancedActivity();
      const targetKey = deriveEnhancedGoalTargetKey(
        input.ref.goalKey,
        input.family,
        input.family === 'revise' ? cachedTargetChapterId : targetChapterIdFromGoal,
      );
      try {
        const existing = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const found = readNativeEnhancedGoalState(tx, input.ref);
          if (!found) {
            supersedePriorEnhancedGoalsInTx(tx, {
              projectPath,
              sessionId: input.ref.operation.sessionId,
              family: input.family,
              targetKey,
              excludeGoalId: key,
              liveGoalIds: collectLiveEnhancedGoalIds(
                enhancedGoalControllers,
                enhancedGoalContinuationControllers,
              ),
              nowMs: now(),
            });
          }
          return found;
        });
        if (!existing || existing.state.publication.status === 'pending')
          for (const material of input.materials) await verifyMaterial(material);
        const advance = () =>
          driveNativeEnhancedGoal(input, consumer, {
            capture: effectiveCapture,
            forceEffective,
            ...(triggerReason ? { triggerReason } : {}),
            hasInitialOutcome,
            scope: {
              operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
              requestId: input.ref.goalKey,
              signal,
            },
            sources: [
              {
                id: 'original-native-input',
                revision: nativeSourceHash(initial.original),
                kind: 'requirements',
                text: media.text,
              },
              ...(initial.summary
                ? [
                    {
                      id: 'summary-document',
                      revision: initial.summary.target.bodySha256,
                      kind: 'material' as const,
                      text: initial.summary.body,
                    },
                  ]
                : []),
              ...input.materials.map((material, index) => ({
                id: `material-${index + 1}`,
                revision: nativeSourceHash(material.source),
                kind: 'material' as const,
                text: material.text,
              })),
            ],
            read: () =>
              host.runtime.adapter.transactionSyncQueued((tx) =>
                readNativeEnhancedGoalState(tx, input.ref),
              ),
            save: (state, revision) =>
              host.runtime.adapter.transactionSyncQueued((tx) => {
                if (targetKey !== input.ref.goalKey)
                  (state as ArchivableNativeEnhancedGoalState).targetKey = targetKey;
                if (isEnhancedGoalStopSaveState(state))
                  exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
                else
                  readOriginal(
                    tx,
                    state.postGenerationSourceReceipt
                      ? nativeChapterSourceMutationReceiptSchema.parse(
                          state.postGenerationSourceReceipt,
                        )
                      : undefined,
                  );
                return writeNativeEnhancedGoalState(tx, state, revision, now());
              }),
            assertCurrent: () => stopped(assertCurrent),
            decide,
            classify: (state) =>
              stopped(async () => {
                const preflightOutcome = enhancedPreflightOutcomes.get(nativeSourceHash(input.ref));
                if (preflightOutcome !== undefined) {
                  enhancedPreflightOutcomes.delete(nativeSourceHash(input.ref));
                  if (preflightOutcome.kind === 'error') throw preflightOutcome.error;
                  if (preflightOutcome.originalMediaRatings?.length) {
                    state.originalMediaRatings = [
                      ...(state.originalMediaRatings ?? []),
                      ...preflightOutcome.originalMediaRatings,
                    ];
                  }
                  return preflightOutcome.verdict;
                }
                if (forceEffective)
                  return {
                    effective: true,
                    pending: false,
                    references: [...preflight.reusedReferences],
                  };
                const originalMedia = await classifyNativeEnhancedInputMedia({
                  state,
                  media,
                  capture: effectiveCapture,
                  originalSha256: nativeSourceHash(initial.original),
                  cancelGeneration: initial.cancelGeneration,
                  policyIdentity: classificationPolicy && nativeSourceHash(classificationPolicy),
                  ...(classificationPolicy ? { policy: classificationPolicy } : {}),
                  ...(localRuntime ? { localRuntime } : {}),
                  assertCurrent,
                  executeDecision: decision,
                });
                if (originalMedia.effective || originalMedia.pending)
                  return {
                    effective: originalMedia.effective,
                    pending: originalMedia.pending,
                    references: [...preflight.reusedReferences, ...originalMedia.references],
                  };
                const content = await classification(state);
                return {
                  effective: originalMedia.effective || content.effective,
                  pending: content.pending,
                  references: [...originalMedia.references, ...content.references],
                };
              }),
            stopReason,
            isSafetyRefusal: (cause) => {
              if (cause instanceof Error)
                return (
                  (cause as { code?: unknown }).code === 'tavern-refusal-intercepted' ||
                  isNativeSafetyRefusalText(cause.message)
                );
              if (isPlainObject(cause)) {
                if (cause.safetyRefusal === true || cause.code === 'tavern-refusal-intercepted')
                  return true;
                if (typeof cause.error === 'string') return isNativeSafetyRefusalText(cause.error);
              }
              return isNativeSafetyRefusalText(typeof cause === 'string' ? cause : undefined);
            },
            directAdmission: async (index) => {
              const assignment = selectNativeDirectAssignments(effectiveCapture.config)[index];
              if (
                !assignment ||
                !nativeEnhancedGeneratorAvailable(
                  effectiveCapture,
                  assignment,
                  readModelConfigFromDisk(),
                )
              )
                return 'generator-unavailable';
              return 'eligible';
            },
            onPublished: async ({ candidate, receipt: publishedReceipt }) => {
              try {
                if (signal.aborted) return undefined;
                if (!['write', 'revise'].includes(input.family)) return undefined;
                if (
                  !effectiveCapture.config.postGenerationTagging ||
                  !effectiveCapture.classifier ||
                  !classificationPolicy
                )
                  return undefined;
                const receiptObj = isPlainObject(publishedReceipt) ? publishedReceipt : undefined;
                const meta = isPlainObject(receiptObj?.metadata) ? receiptObj.metadata : receiptObj;
                let chapterId =
                  typeof meta?.chapterId === 'string' && meta.chapterId
                    ? meta.chapterId
                    : inferGoalTargetChapterId();
                let relativePath =
                  typeof meta?.relativePath === 'string' && meta.relativePath
                    ? meta.relativePath
                    : undefined;
                const projectYamlPath = join(projectPath, 'project.yaml');
                if (
                  !chapterId &&
                  existsSync(projectYamlPath) &&
                  typeof candidate.data.title === 'string'
                ) {
                  try {
                    const loaded = yaml.parse(readFileSync(projectYamlPath, 'utf8')) as
                      | {
                          novel?: {
                            chapters?: {
                              id?: string;
                              title?: string;
                              sections?: { content_file?: string }[];
                            }[];
                          };
                        }
                      | undefined;
                    const matched = loaded?.novel?.chapters?.find(
                      (ch) => ch.title === candidate.data.title,
                    );
                    if (matched?.id) {
                      chapterId = matched.id;
                      relativePath ??= matched.sections?.[0]?.content_file;
                    }
                  } catch {
                    /* ignore */
                  }
                }
                if (!chapterId) return undefined;
                relativePath = (relativePath ?? `chapters/${chapterId}.md`).replace(/\\/g, '/');
                const fullChapterPath = resolve(projectPath, relativePath);
                const chapterText = existsSync(fullChapterPath)
                  ? readFileSync(fullChapterPath, 'utf8')
                  : typeof candidate.data.content === 'string'
                    ? candidate.data.content
                    : '';
                if (!chapterText.trim()) return undefined;
                const contentHash = createHash('sha256').update(chapterText, 'utf8').digest('hex');
                let chapterSourceRef: import('@closure/shared-contracts').SourceRef;
                const workResolved = resolveProjectWorkIdentity(projectPath);
                const observed = workResolved.ok
                  ? await sourceLifecycleReadPort.observeSource({
                      projectPath,
                      identity: {
                        work: workResolved.identity,
                        domain: 'chapter-file',
                        sourceId: chapterId,
                      },
                    })
                  : undefined;
                if (observed?.ok) {
                  chapterSourceRef = observed.observation.ref.contentHash
                    ? observed.observation.ref
                    : { ...observed.observation.ref, contentHash };
                } else {
                  let workId = '00000000-0000-0000-0000-000000000000';
                  if (existsSync(projectYamlPath)) {
                    try {
                      const loaded = yaml.parse(readFileSync(projectYamlPath, 'utf8')) as
                        | { meta?: { id?: unknown } }
                        | undefined;
                      if (typeof loaded?.meta?.id === 'string' && loaded.meta.id)
                        workId = loaded.meta.id;
                    } catch {
                      /* ignore */
                    }
                  }
                  chapterSourceRef = {
                    work: workResolved.ok
                      ? workResolved.identity
                      : { namespace: 'project', workId, registryId: '00001' },
                    domain: 'chapter-file',
                    sourceId: chapterId,
                    clock: 'chapter-file-sha',
                    revision: contentHash,
                    contentHash,
                    locator: { kind: 'chapter-file', key: relativePath },
                  };
                }
                const selection = effectiveCapture.classifier;
                const qualificationKey = nativeDecisionIdentity({
                  selection,
                  policy: classificationPolicy,
                });
                const window =
                  classificationPolicy.contextAdmission === 'server-validated-whole-request'
                    ? { chunkCharacters: Math.max(2, chapterText.length), contextCharacters: 0 }
                    : {
                        chunkCharacters: classificationPolicy.chunkCharacters,
                        contextCharacters: classificationPolicy.contextCharacters ?? 0,
                      };
                const ratingService = createNativeContentRatingService({
                  store,
                  executeDecision: (request) => stopped(() => decision(request)),
                  allowReusableSourceCache: true,
                  ...window,
                  qualify: async () => true,
                });
                const rated = await ratingService.rate({
                  operation: {
                    operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
                    budgetRef: initial.root.rawBlock.budgetRef,
                    cancelGeneration: initial.cancelGeneration,
                    signal,
                  },
                  content: { kind: 'text', text: chapterText },
                  binding: {
                    model: selection.modelRef,
                    backend: selection.connection.backend,
                    rubricVersion: initial.capture.config.rubricVersion,
                    adapterVersion: classificationPolicy.adapterVersion,
                    accessScopeKey: classificationPolicy.accessScopeKey,
                    qualificationKey,
                    contextPolicy: classificationPolicy.contextPolicy,
                    ...(classificationPolicy.modelRevision === undefined
                      ? {}
                      : { modelRevision: classificationPolicy.modelRevision }),
                    source: chapterSourceRef,
                    coverage: {
                      scopeId: `source:${nativeDecisionIdentity(chapterSourceRef)}`,
                      unit: 'characters',
                      totalUnits: chapterText.length,
                      ranges: [{ start: 0, end: chapterText.length }],
                      modalities: ['text'],
                      method: 'native-enhanced-full-text-v1',
                      complete: true,
                      gaps: [],
                    },
                  },
                });
                if (signal.aborted) return undefined;
                if (rated.privateFailure) {
                  log(
                    `pi dialogue host: post-generation content rating skipped: ${rated.privateFailure.cause instanceof Error ? rated.privateFailure.cause.message : String(rated.privateFailure.cause)}`,
                  );
                  return undefined;
                }
                if (rated.observation.status !== 'current' || !rated.complete) return undefined;
                const persistedTag: PersistedContentRatingTag = {
                  sex: rated.observation.levels.sex,
                  violence: rated.observation.levels.violence,
                  // P1 B-09 dual-track isolation: automatic tagging must never synthesize r18=true
                  // (especially from V3 violence). sexAuto/violenceAuto trigger directly on sex/violence
                  // levels; r18=true is strictly reserved for explicit author declaration.
                  r18: false,
                  contentHash,
                  rubricVersion: initial.capture.config.rubricVersion,
                  origin: 'automatic',
                  updatedAt: new Date(now()).toISOString(),
                };
                if (!existsSync(projectYamlPath) || !existsSync(fullChapterPath)) return undefined;
                const writeChapterTagSync = ():
                  | PiNativeChapterSourceMutationReceipt
                  | undefined => {
                  if (
                    signal.aborted ||
                    !existsSync(projectYamlPath) ||
                    !existsSync(fullChapterPath)
                  )
                    return undefined;
                  let beforeDoc: ReturnType<typeof readNativeChapterProjectDocumentWithSha>;
                  let consumedChapter: ReturnType<typeof readNativeConsumedFile>;
                  let rawYaml: string;
                  let nextYaml: string;
                  try {
                    beforeDoc = readNativeChapterProjectDocumentWithSha(projectPath);
                    consumedChapter = readNativeConsumedFile(fullChapterPath, projectPath);
                    if (consumedChapter.bytes === null) return undefined;
                    rawYaml = readFileSync(projectYamlPath, 'utf8');
                    const parsedDoc = yaml.parse(rawYaml);
                    if (
                      !isPlainObject(parsedDoc) ||
                      !isPlainObject(parsedDoc.novel) ||
                      !Array.isArray(parsedDoc.novel.chapters)
                    )
                      return undefined;
                    const targetEntry = parsedDoc.novel.chapters.find(
                      (ch: unknown) => isPlainObject(ch) && ch.id === chapterId,
                    ) as Record<string, unknown> | undefined;
                    if (!targetEntry) return undefined;
                    targetEntry.content_rating = persistedTag;
                    nextYaml = yaml.stringify(parsedDoc, {
                      lineWidth: 0,
                      aliasDuplicateObjects: false,
                    });
                    const previewAfterDoc = yaml.parse(nextYaml);
                    if (!isPlainObject(previewAfterDoc)) return undefined;
                    const previewSha = createHash('sha256').update(nextYaml, 'utf8').digest('hex');
                    const previewMutation = nativeChapterCandidateMutation({
                      chapterId,
                      relativePath,
                      before: {
                        project: beforeDoc.doc,
                        fileBytes: consumedChapter.bytes,
                        fileSource: consumedChapter.source,
                      },
                      after: {
                        project: previewAfterDoc,
                        fileBytes: consumedChapter.bytes,
                        fileSource: consumedChapter.source,
                      },
                      document: {
                        before: beforeDoc,
                        after: {
                          doc: previewAfterDoc,
                          sha256: previewSha,
                          source: { ...beforeDoc.source, sha256: previewSha },
                        },
                      },
                    });
                    nativeChapterSourceMutationReceiptSchema.parse({
                      kind: 'native-chapter-source-mutation',
                      version: 1,
                      operation: input.ref.operation,
                      occurrenceKey: `enhanced-post-tag:${key}`,
                      toolId: 'chapter_write',
                      paramsHash: nativeSourceHash({ goalKey: input.ref.goalKey, contentHash }),
                      manifestRevision: 'closure-enhanced-post-tag-v1',
                      mutation: previewMutation,
                    });
                  } catch (previewErr) {
                    getLogger().warn(
                      {
                        projectPath,
                        chapterId,
                        err: previewErr instanceof Error ? previewErr.message : String(previewErr),
                      },
                      'hostDomainAndEnhancedPorts: post-tag chapter mutation preview failed; skipping write',
                    );
                    return undefined;
                  }
                  atomicWriteFileSync(projectYamlPath, nextYaml);
                  invalidateParsedProjectDocumentCache(projectPath);
                  try {
                    const afterDoc = readNativeChapterProjectDocumentWithSha(projectPath);
                    const mutation = nativeChapterCandidateMutation({
                      chapterId,
                      relativePath,
                      before: {
                        project: beforeDoc.doc,
                        fileBytes: consumedChapter.bytes,
                        fileSource: consumedChapter.source,
                      },
                      after: {
                        project: afterDoc.doc,
                        fileBytes: consumedChapter.bytes,
                        fileSource: consumedChapter.source,
                      },
                      document: { before: beforeDoc, after: afterDoc },
                    });
                    const receipt = nativeChapterSourceMutationReceiptSchema.parse({
                      kind: 'native-chapter-source-mutation',
                      version: 1,
                      operation: input.ref.operation,
                      occurrenceKey: `enhanced-post-tag:${key}`,
                      toolId: 'chapter_write',
                      paramsHash: nativeSourceHash({ goalKey: input.ref.goalKey, contentHash }),
                      manifestRevision: 'closure-enhanced-post-tag-v1',
                      mutation,
                    });
                    try {
                      reportProjectDocumentSaved(projectPath);
                    } catch {
                      /* optional when unregistered */
                    }
                    return receipt;
                  } catch (commitErr) {
                    getLogger().warn(
                      {
                        projectPath,
                        chapterId,
                        err: commitErr instanceof Error ? commitErr.message : String(commitErr),
                      },
                      'hostDomainAndEnhancedPorts: post-tag chapter receipt failed after write; rolling back project.yaml',
                    );
                    try {
                      atomicWriteFileSync(projectYamlPath, rawYaml);
                      invalidateParsedProjectDocumentCache(projectPath);
                    } catch (rollbackErr) {
                      getLogger().warn(
                        {
                          projectPath,
                          chapterId,
                          err:
                            rollbackErr instanceof Error
                              ? rollbackErr.message
                              : String(rollbackErr),
                        },
                        'hostDomainAndEnhancedPorts: rollback of project.yaml after post-tag receipt failure also failed',
                      );
                    }
                    return undefined;
                  }
                };
                const sourceReceipt = isProjectLockHeld(projectPath)
                  ? writeChapterTagSync()
                  : await withProjectLock(projectPath, async () => writeChapterTagSync());
                return sourceReceipt;
              } catch (error) {
                if (!signal.aborted) {
                  log(
                    `pi dialogue host: post-generation content rating skipped: ${error instanceof Error ? error.message : String(error)}`,
                  );
                }
                return undefined;
              }
            },
            taggedAdmission: async (index) => {
              const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
              const assignment = initial.capture.config.taggedRetry.enabled
                ? initial.capture.config.taggedRetry.models[index]
                : undefined;
              if (
                !assignment ||
                !nativeEnhancedGeneratorAvailable(
                  initial.capture,
                  assignment,
                  readModelConfigFromDisk(),
                )
              )
                return 'generator-unavailable';
              const selected = nativeEnhancedRole(current.selection, initial.capture, {
                version: 1,
                ref: input.ref,
                role: input.role,
                phase: 'tagged',
                taggedIndex: index,
              });
              return nativeSourceHash(selected.modelRef) ===
                nativeSourceHash(current.selection.modelRef) &&
                nativeSourceHash(selected.generation) ===
                  nativeSourceHash(current.selection.generation) &&
                selected.thinkingLevel === current.selection.thinkingLevel
                ? 'duplicate-model-skipped'
                : 'eligible';
            },
            propose: (prompt, attempt, ordinal) =>
              stopped(async () => {
                const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
                const proposeModel = (options.resolveExternalModel ?? resolveModel)(
                  current.selection.modelRef,
                );
                const carrierKey = carrierKeyForSelection({
                  protocol: proposeModel.protocol,
                  keyId: current.selection.modelRef.keyId,
                });
                const answer = await withNativeEnhancedCarrierLease(
                  {
                    carrierKey,
                    capacity: isCliProtocol(proposeModel.protocol) ? 1 : 8,
                    label: 'enhanced-requirements',
                  },
                  () =>
                    late.ports.runNativeOperationOneShot!({
                      operation: input.ref.operation,
                      role: input.role,
                      enhancedAttempt: attempt,
                      source: 'enhanced-requirements',
                      invocationKey: `${key}:requirements`,
                      attempt: Math.max(1, ordinal),
                      userContent: media.generationParts.length
                        ? [{ type: 'text', text: prompt }, ...media.generationParts]
                        : prompt,
                      systemPrompt:
                        'Compile the requested source-bound requirement IR. Return only its JSON.',
                      ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
                      abort: signal,
                      validateSource: assertCurrent,
                    }),
                );
                return { content: answer.content, operation: answer.operation };
              }),
            solve: (adapter, attempt, ordinal, saveData) =>
              stopped(async () => {
                const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
                const workspaceTools = adapter.tools.map((tool) => ({
                  id: tool.name,
                  description: tool.description,
                  parametersJson: tool.inputSchema as Record<string, unknown>,
                  manifestRevision: 'closure-enhanced-workspace-v1',
                }));
                const toolCandidates = [
                  ...(current.selection.toolCandidates ?? []),
                  ...workspaceTools,
                ];
                const solverCandidates = partitionNativeMcpTools(
                  host,
                  current.selection.toolCandidates ?? [],
                );
                const solverSelection = nativeEnhancedRole(
                  current.selection,
                  initial.capture,
                  consumeNativeEnhancedAttempt(attempt, input.ref.operation, input.role),
                  readModelConfigFromDisk(),
                );
                const childSessionId = `enhanced-tvd:${key}:${ordinal}`;
                const solverOperation = {
                  projectPath,
                  sessionId: childSessionId,
                  originalRequestId: `${childSessionId}:fresh`,
                };
                const inventory = current.root.snapshot.projectFiles;
                const originalFileVisible = createNativeEnhancedFileQualifier({
                  projectPath,
                  revisions: current.root.revisions,
                  materials: input.materials,
                });
                const deliveredFiles = new Set<string>();
                const qualifyFile = (owner: string, file: string) => {
                  const eligible =
                    inventory !== undefined
                      ? owner === projectPath &&
                        qualifyNativeEnhancedProjectFile(owner, file, inventory)
                      : originalFileVisible(owner, file);
                  if (eligible) deliveredFiles.add(file);
                  return eligible;
                };
                const assertSolverCurrent = async () => {
                  await assertCurrent();
                  for (const file of deliveredFiles)
                    if (!qualifyFile(projectPath, file))
                      throw new Error('native-enhanced-material-source-changed');
                };
                let dynamic: ReturnType<typeof createNativeEnhancedDynamicMaterial> | undefined;
                const visibility: SolverVisibility = {
                  projectPath,
                  operation: solverOperation,
                  materials: input.materials,
                  assertCurrent: assertSolverCurrent,
                  qualifyFile,
                  ...(inventory
                    ? {
                        readFile: (
                          ...args: Parameters<NonNullable<SolverVisibility['readFile']>>
                        ) => dynamic!.readFile(...args),
                      }
                    : {}),
                };
                if (inventory)
                  dynamic = createNativeEnhancedDynamicMaterial({
                    rootOperation: input.ref.operation,
                    solverOperation,
                    signal,
                    assertCurrent: assertSolverCurrent,
                    executeReadFile: async (request) =>
                      (await import('../../../ipc/toolExecution')).handleToolExecute(request),
                    prepareRead: async (reference) => {
                      const operation = Object.freeze({ ...reference.operation });
                      const toolOccurrence = parseNativeLiveToolOccurrence(
                        reference.toolOccurrence,
                      );
                      await assertSolverCurrent();
                      const fullPath = resolve(projectPath, reference.path);
                      const mapping = await readMappedConversationId(
                        host,
                        'child',
                        operation.sessionId,
                      );
                      if (
                        operation.projectPath !== projectPath ||
                        !mapping ||
                        enhancedSolverVisibility.get(mapping) !== visibility
                      )
                        throw new Error('native-enhanced-reference-child-required');
                      const read = { operation, toolOccurrence };
                      const context = await readContextQuestions.resolve(read);
                      if (context.status !== 'qualified')
                        throw new Error(`native-enhanced-reference-${context.reason}`);
                      const qualify = (tx: BetterSqliteTransactionContext) => {
                        readOriginal(tx);
                        const row = tx.getSync<{ binding_json: string }>(
                          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                          mapping,
                          operation.originalRequestId,
                        );
                        const controls = readTurnControls<NativeTurnControls>(
                          JSON.parse(row?.binding_json ?? 'null')?.authority?.revisions?.[
                            TURN_CONTROLS_REVISION
                          ],
                          { projectPath },
                        );
                        if (
                          !controls ||
                          (toolOccurrence.toolName === 'read_file' &&
                            !(controls.toolManifest ?? []).some((tool) => tool.id === 'read_file'))
                        )
                          throw new Error('native-enhanced-reference-controls-required');
                        const actual = readQuestionOperationBindingInTx(
                          host,
                          tx,
                          operation,
                          toolOccurrence,
                        );
                        const lineage = actual.lineage;
                        if (
                          ![input.ref.operation, solverOperation].every((ref) =>
                            lineage.some(
                              (item) => nativeSourceHash(item) === nativeSourceHash(ref),
                            ),
                          )
                        )
                          throw new Error('native-enhanced-reference-lineage-mismatch');
                        const currentContext = readContextQuestions.resolveInTx(tx, {
                          ...read,
                          expectedContextSha256: context.context.contextSha256,
                        });
                        if (currentContext.status !== 'qualified')
                          throw new Error(`native-enhanced-reference-${currentContext.reason}`);
                        return lineage;
                      };
                      const lineage = await host.runtime.adapter.transactionSyncQueued(qualify);
                      const consumed = readNativeEnhancedProjectFile(
                        projectPath,
                        fullPath,
                        inventory,
                      );
                      const assertReadCurrent = () => {
                        signal.throwIfAborted();
                        if (
                          mutable.state !== host ||
                          host.closed ||
                          enhancedSolverVisibility.get(mapping) !== visibility
                        )
                          throw new Error('native-enhanced-reference-owner-unavailable');
                        withNativeReadonlySnapshot(projectPath, qualify);
                        consumed.assertCurrent();
                      };
                      assertReadCurrent();
                      return {
                        operation,
                        toolOccurrence,
                        lineage,
                        fullPath,
                        readContext: context.context,
                        bytes: consumed.bytes,
                        source: consumed.source,
                        assertCurrent: assertReadCurrent,
                      };
                    },
                  });
                const solverBridge = consumer.prepareSolverTools
                  ? await consumer.prepareSolverTools({
                      ref: input.ref,
                      operation: solverOperation,
                      modelRef: solverSelection.modelRef,
                      toolCandidates: solverCandidates.local,
                      abort: signal,
                      readProjectReference: async (reference) =>
                        withNativeEnhancedSolverVisibility(visibility, async () => {
                          if (!dynamic)
                            throw new Error('native-enhanced-project-material-capture-unavailable');
                          return dynamic.readProjectReference(reference);
                        }),
                    })
                  : undefined;
                try {
                  if (solverCandidates.local.length && !solverBridge)
                    throw new Error('native-enhanced-solver-tool-bridge-required');
                  const resolveTools = async () => {
                    await assertCurrent();
                    const latest = await host.runtime.adapter.transactionSyncQueued(readOriginal);
                    const candidates = latest.selection.toolCandidates ?? [];
                    const catalog = partitionNativeMcpTools(host, candidates);
                    const visible = solverBridge ? await solverBridge.resolveTools() : [];
                    const local = exactToolSubset(catalog.local, visible);
                    const selected = candidates.filter(
                      (spec) => catalog.remote.includes(spec) || local.includes(spec),
                    );
                    await assertCurrent();
                    return exactToolSubset(toolCandidates, [...selected, ...workspaceTools]);
                  };
                  // The real child has no binding yet. Configure only the explicitly
                  // prepared projection; its native pre-I/O hook refreshes live tools
                  // after admission and before every physical request.
                  const initialLocal = exactToolSubset(
                    solverCandidates.local,
                    solverBridge?.initialTools ?? [],
                  );
                  const initialSelected = (current.selection.toolCandidates ?? []).filter(
                    (spec) => solverCandidates.remote.includes(spec) || initialLocal.includes(spec),
                  );
                  const tools = exactToolSubset(toolCandidates, [
                    ...initialSelected,
                    ...workspaceTools,
                  ]);
                  const solverModel = (options.resolveExternalModel ?? resolveModel)(
                    solverSelection.modelRef,
                  );
                  const externalMode = isCliProtocol(solverModel.protocol)
                    ? ('closure-tools' as const)
                    : undefined;
                  const solverCarrierKey = carrierKeyForSelection({
                    protocol: solverModel.protocol,
                    keyId: solverSelection.modelRef.keyId,
                  });
                  const answer = await withNativeEnhancedCarrierLease(
                    {
                      carrierKey: solverCarrierKey,
                      capacity: isCliProtocol(solverModel.protocol) ? 1 : 8,
                      label: 'enhanced-tvd-solver',
                    },
                    () =>
                      withNativeEnhancedSolverVisibility(visibility, () =>
                        late.ports.runNativeChild(
                          {
                            projectPath,
                            parentSessionId: input.ref.operation.sessionId,
                            childSessionId,
                            role: input.role,
                            requestId: `${childSessionId}:fresh`,
                            systemPrompt: adapter.bootProtocol,
                            taskPrompt: JSON.stringify(adapter.view),
                            operation: {
                              ref: input.ref.operation,
                              role: input.role,
                              enhancedAttempt: attempt,
                              source: 'enhanced-tvd',
                              invocationKey: key,
                              attempt: ordinal,
                              ...(['chat', 'research'].includes(input.family)
                                ? { localRoot: true }
                                : {}),
                              ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
                              validateSource: assertCurrent,
                            },
                            tools,
                            toolCandidates,
                            resolveTools,
                            permissionMode: current.selection.permissionMode ?? 'readonly',
                            maxRounds: current.selection.maxRounds ?? 16,
                            ...(externalMode === undefined ? {} : { externalMode }),
                            abort: signal,
                          },
                          async (call) => {
                            if (!adapter.tools.some((tool) => tool.name === call.toolName))
                              return withNativeEnhancedSolverVisibility(visibility, () => {
                                if (!solverBridge)
                                  throw new Error('native-enhanced-solver-tool-bridge-required');
                                return solverBridge.executeTool(call);
                              });
                            const outcome = await adapter.executeTool(call.toolName, call.args);
                            if (outcome.ok && call.toolName === 'tvd_write_data')
                              await saveData(outcome.value as EnhancedCandidate);
                            return {
                              output: JSON.stringify(outcome),
                              ...(!outcome.ok ? { isError: true } : {}),
                            };
                          },
                        ),
                      ),
                  );
                  if (answer.status === 'aborted')
                    throw new EnhancedHostStopError({ kind: 'cancelled' });
                  if (answer.status === 'error') throw new Error(answer.error);
                } finally {
                  solverBridge?.dispose?.();
                }
              }),
          });
        // P0 B-10: Bounded cooperative-yield & no-progress safety valve to prevent unbounded spin loops.
        const MAX_COOPERATIVE_YIELD_BATCHES = 8;
        const MAX_STAGNANT_YIELD_BATCHES = 3;
        let yieldBatches = 0;
        let stagnantBatches = 0;
        let lastProgressFingerprint: string | undefined;
        for (;;) {
          const outcome = await advance();
          if (outcome.view.completed && ['chat', 'research'].includes(input.family)) {
            const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
              exactOperationBindingInTx(host, tx, input.ref.operation, 'history'),
            );
            await finishNativeTurn(
              host,
              original.conversationId,
              input.ref.operation.originalRequestId,
              'completed',
            );
          }
          const current = await host.runtime.adapter.transactionSyncQueued((tx) =>
            readNativeEnhancedGoalState(tx, input.ref),
          );
          if (
            !current?.state.revisionReady &&
            !current?.state.cooperativeYield &&
            current?.state.processingReason !== 'yield'
          )
            return outcome;
          yieldBatches++;
          const fingerprint = `${current.state.stage}:${current.state.candidate?.hash ?? ''}:${current.state.engine?.phase ?? ''}:${current.state.engine?.candidate?.hash ?? ''}:${current.state.publicationHistory?.length ?? 0}`;
          if (fingerprint === lastProgressFingerprint) stagnantBatches++;
          else {
            stagnantBatches = 0;
            lastProgressFingerprint = fingerprint;
          }
          if (
            yieldBatches >= MAX_COOPERATIVE_YIELD_BATCHES ||
            stagnantBatches >= MAX_STAGNANT_YIELD_BATCHES
          ) {
            const paused = await host.runtime.adapter.transactionSyncQueued((tx) => {
              const latest = readNativeEnhancedGoalState(tx, input.ref);
              if (!latest) return undefined;
              latest.state.completed = false;
              latest.state.stage = 'resource-paused';
              latest.state.processingReason = 'no-progress';
              latest.state.cooperativeYieldCount =
                (latest.state.cooperativeYieldCount ?? 0) + yieldBatches;
              delete latest.state.cooperativeYield;
              delete latest.state.revisionReady;
              delete latest.state.resumeRequested;
              const nextRev = writeNativeEnhancedGoalState(
                tx,
                latest.state,
                latest.revision,
                now(),
              );
              return { revision: nextRev, state: latest.state };
            });
            return paused ? { view: nativeEnhancedGoalView(input.ref, paused) } : outcome;
          }
          // A scheduler yield retains this execution and its original authority.
          // Physical attempts still pass through the same budget/currentness gates.
          await new Promise<void>((resolve) => setImmediate(resolve));
          await assertCurrent();
        }
      } finally {
        if (
          input.family === 'world-extraction' &&
          enhancedSourceUpdateOwners.get(nativeSourceHash(input.ref.operation)) === input.ref
        )
          enhancedSourceUpdateOwners.delete(nativeSourceHash(input.ref.operation));
        if (enhancedGoalControllers.get(key) === controller) enhancedGoalControllers.delete(key);
        releaseActivity();
      }
    },
    async runNativeEnhancedDecision(input) {
      assertProject(input.operation.projectPath);
      const continuation = enhancedDecisionContinuations.get(input.request);
      const publication = enhancedPublishedDecisions.get(input.request);
      input = {
        ...input,
        operation: Object.freeze({ ...input.operation }),
        request: structuredClone(input.request),
        abort: AbortSignal.any([input.abort, enhancedDecisionLifetime.signal]),
      };
      const host = await ensureHost();
      const revalidate = async () => {
        input.abort.throwIfAborted();
        await input.validateSource?.();
        input.abort.throwIfAborted();
      };
      const read = (tx: BetterSqliteTransactionContext) => {
        input.abort.throwIfAborted();
        if (publication) {
          const saved = readNativeEnhancedGoalState(tx, publication.ref)?.state;
          const matches = publication.prior
            ? saved?.publicationHistory?.some(
                (previous) =>
                  previous.candidate.hash === publication.candidateSha256 &&
                  nativeSourceHash(previous.receipt) === publication.receiptSha256,
              )
            : saved?.publication.status === 'confirmed' &&
              saved.candidate?.hash === publication.candidateSha256 &&
              nativeSourceHash(saved.publication.receipt) === publication.receiptSha256 &&
              ['goal-validation', 'content-rating'].includes(input.request.purpose);
          if (
            !saved ||
            saved.stage === 'cancelled' ||
            !matches ||
            (nativeSourceHash(input.operation) !== nativeSourceHash(publication.ref.operation) &&
              nativeSourceHash(input.operation) !== nativeSourceHash(saved.decisionOriginal))
          )
            throw new Error('native-enhanced-published-decision-binding-mismatch');
        }
        const preflightPlaced =
          !publication &&
          input.toolOccurrence === undefined &&
          input.request.purpose === 'content-rating' &&
          (() => {
            const mapping = tx.getSync<{ conversation_id: string }>(
              "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
              projectPath,
              input.operation.sessionId,
            );
            if (!mapping) return false;
            const sub = JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                Number(mapping.conversation_id),
                input.operation.originalRequestId,
              )?.record ?? 'null',
            );
            return isPlainObject(sub) && sub.status === 'placed' && sub.answer === undefined;
          })();
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          publication ? 'history' : preflightPlaced ? true : false,
          input.toolOccurrence,
        );
        const capture = root.snapshot.enhancedGeneration;
        if (!capture) return sessionRefusal('native-enhanced-decision-not-armed');
        assertNativeEnhancedDecisionModelsCurrent(capture, readModelConfigFromDisk());
        const selection =
          input.request.purpose === 'content-rating' ? capture.classifier : capture.evaluator;
        if (
          !selection ||
          input.request.model.keyId !== selection.modelRef.keyId ||
          input.request.model.modelId !== selection.modelRef.modelId ||
          input.request.backend !== selection.connection.backend
        )
          return sessionRefusal('native-enhanced-decision-role-mismatch');
        const verdict = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          root.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!verdict.ok) return sessionRefusal(`native-enhanced-decision-${verdict.code}`);
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(root.conversationId),
            input.operation.originalRequestId,
          )?.record ?? 'null',
        );
        if (
          input.toolOccurrence === undefined &&
          (submission?.status === 'unanswered' ||
            (input.request.purpose === 'content-rating' &&
              submission?.status === 'placed' &&
              submission?.answer === undefined))
        ) {
          const inputEntry =
            typeof submission?.entry === 'number'
              ? JSON.parse(
                  tx.getSync<{ record: string }>(
                    'SELECT record FROM entries WHERE id=? AND conversation_id=?',
                    submission.entry,
                    Number(root.conversationId),
                  )?.record ?? 'null',
                )
              : null;
          if (
            !isPlainObject(submission) ||
            submission.type !== 'input' ||
            String(submission.conversationId) !== root.conversationId ||
            submission.requestId !== input.operation.originalRequestId ||
            !isPlainObject(inputEntry) ||
            inputEntry.kind !== 'pi.user' ||
            inputEntry.id !== submission.entry
          )
            return sessionRefusal('native-enhanced-decision-original-completion-required');
          return {
            root,
            capture,
            selection,
            authority: verdict.binding,
            taskId: undefined as string | undefined,
            assistantEntryId: undefined as number | undefined,
          };
        }
        const answerId = input.toolOccurrence
          ? Number(input.toolOccurrence.sourceMessageId.slice(3))
          : submission?.status === 'done'
            ? submission.answer
            : undefined;
        const answer =
          answerId === undefined
            ? undefined
            : JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM entries WHERE id=? AND conversation_id=?',
                  answerId,
                  Number(root.conversationId),
                )?.record ?? 'null',
              );
        if (
          !isPlainObject(answer) ||
          answer.id !== answerId ||
          answer.kind !== 'pi.assistant' ||
          typeof answer.byTaskId !== 'number' ||
          !Number.isSafeInteger(answer.byTaskId)
        )
          return sessionRefusal('native-enhanced-decision-original-completion-required');
        const task = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer.byTaskId)
            ?.record ?? 'null',
        );
        if (
          !isPlainObject(task) ||
          task.kind !== 'pi.generation' ||
          String(task.conversationId) !== root.conversationId ||
          task.abortRequested !== false
        )
          return sessionRefusal('native-enhanced-decision-original-task-required');
        return {
          root,
          capture,
          selection,
          authority: verdict.binding,
          taskId: String(answer.byTaskId) as string | undefined,
          assistantEntryId: answerId as number | undefined,
        };
      };
      await revalidate();
      const original = await host.runtime.adapter.transactionSyncQueued(read);
      const localRuntime = options.resolveLocalDecisionRuntime
        ? options.resolveLocalDecisionRuntime()
        : options.localDecisionRuntime;
      const qualification = (
        options.enhancedDecisionQualification ?? qualifyNativeEnhancedDecision
      )({
        selection: original.selection,
        request: input.request,
        ...(localRuntime ? { localRuntime } : {}),
      });
      const budget = original.root.rawBlock;
      const context = {
        operationId: nativeEnhancedDecisionOperationId(budget),
        budgetRef: budget.budgetRef,
        cancelGeneration: original.authority.cancelGeneration,
        signal: input.abort,
      };
      const executor = createNativeDecisionExecutor({
        services: host.runtime.services,
        selection: original.selection,
        qualification,
        ...(localRuntime ? { localRuntime } : {}),
        readModelConfig: readModelConfigFromDisk,
        privateRoot: join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'enhanced-private'),
        assertCurrent: (_request, scope) => {
          input.abort.throwIfAborted();
          if (
            scope.signal !== input.abort ||
            scope.operationId !== context.operationId ||
            scope.budgetRef !== context.budgetRef ||
            scope.cancelGeneration !== context.cancelGeneration
          )
            throw new Error('native-enhanced-decision-context-mismatch');
          assertNativeEnhancedDecisionModelsCurrent(original.capture, readModelConfigFromDisk());
        },
        revalidate: async () => {
          await revalidate();
          await host.runtime.adapter.transactionSyncQueued(read);
        },
        admit: (physical) =>
          host.runtime.services.beginNativeDecisionAttemptQueued({
            ...physical,
            operation: input.operation,
            conversationId: original.root.conversationId,
            originalRequestId: input.operation.originalRequestId,
            ...(original.taskId === undefined ? {} : { nativeTaskId: original.taskId }),
            ...(original.assistantEntryId === undefined
              ? {}
              : { assistantEntryId: original.assistantEntryId }),
            expectedAuthority: original.authority,
            block: original.root.rawBlock,
            selection: original.selection,
            purpose: input.request.purpose,
            ...(continuation ? { continuation } : {}),
            qualify: (tx, call) => {
              const current = read(tx);
              if (
                nativeSourceHash(current.root.rawBlock) !==
                  nativeSourceHash(original.root.rawBlock) ||
                current.taskId !== original.taskId ||
                current.assistantEntryId !== original.assistantEntryId ||
                nativeSourceHash(current.authority) !== nativeSourceHash(original.authority) ||
                nativeSourceHash(call.request) !== nativeSourceHash(input.request)
              )
                throw new Error('native-enhanced-decision-original-changed');
            },
          }),
      });
      const releaseActivity = retainEnhancedActivity();
      try {
        return await executor(input.request, context);
      } finally {
        releaseActivity();
      }
    },
    async readNativeEnhancedGoal({ ref }) {
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        enhancedGoalViewInTx(host, tx, ref),
      );
    },
    async listNativeEnhancedGoals({ operation }) {
      assertProject(operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, operation, 'history');
        return tx
          .allSync<{ goal_key: string }>(
            `SELECT goal_key FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=?
          AND json_extract(operation_json,'$.sessionId')=? AND json_extract(operation_json,'$.originalRequestId')=? ORDER BY updated_at_ms DESC`,
            projectPath,
            operation.sessionId,
            operation.originalRequestId,
          )
          .map((row) => enhancedGoalViewInTx(host, tx, { operation, goalKey: row.goal_key })!);
      });
    },
    async readNativeEnhancedContentRatings({ ref }) {
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      const projections = await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, ref.operation, 'history');
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) return [];
        return record.state.classificationReferences.flatMap((reference) => {
          // Intake images have private, goal-bound observations, not research
          // SourceRefs or generated candidates. Keep their recorded cache facts
          // in the goal checkpoint instead of inventing a public source row.
          if (
            record.state.originalMediaRatings?.some(
              (rating) => rating.id === reference.observationId,
            )
          )
            return [];
          const row = tx.getSync<{ observation_json: string; target_kind: 'source' | 'candidate' }>(
            `SELECT observation_json,'source' AS target_kind FROM closure_pi_content_ratings WHERE observation_id=?
            UNION ALL SELECT observation_json,'candidate' AS target_kind FROM closure_pi_candidate_content_ratings WHERE observation_id=?`,
            reference.observationId,
            reference.observationId,
          );
          if (!row) throw new Error('native-enhanced-rating-reference-unavailable');
          const observation = JSON.parse(
            row.observation_json,
          ) as import('@closure/shared-contracts').ContentRatingObservation;
          return [
            {
              observationId: observation.id,
              targetKind: row.target_kind,
              status: observation.status,
              cache: reference.cache,
              complete: observation.coverage.complete,
              ...(row.target_kind === 'source'
                ? {
                    source: observation.source,
                    coverage: observation.coverage,
                    rubricVersion: observation.rubricVersion,
                    observedAt: observation.observedAt,
                    ...(observation.status === 'current' ? { levels: observation.levels } : {}),
                  }
                : {}),
            },
          ];
        });
      });
      for (const projection of projections) {
        if (
          projection.targetKind !== 'source' ||
          !projection.source ||
          projection.status !== 'current'
        )
          continue;
        const current = await (options.workbenchSources?.qualifySource({
          projectPath,
          ref: projection.source,
        }) ?? qualifySource({ projectPath, ref: projection.source }));
        if (current.status !== 'current') {
          projection.status = 'stale';
          projection.complete = false;
          delete projection.levels;
        }
      }
      await host.runtime.adapter.transactionSyncQueued((tx) =>
        exactOperationBindingInTx(host, tx, ref.operation, 'history'),
      );
      return projections;
    },
    async continueNativeEnhancedGoal(input) {
      assertNativeEnhancedAuthorAction('continue', input);
      const { ref } = input;
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      const key = nativeEnhancedGoalId(ref);
      if (enhancedGoalControllers.has(key) || enhancedGoalContinuationControllers.has(key))
        throw new Error('native-enhanced-goal-writer-busy');
      const controller = new AbortController();
      enhancedGoalContinuationControllers.set(key, controller);
      const stopContinuation = () => controller.abort(enhancedDecisionLifetime.signal.reason);
      enhancedDecisionLifetime.signal.addEventListener('abort', stopContinuation, { once: true });
      if (enhancedDecisionLifetime.signal.aborted) stopContinuation();
      const releaseActivity = retainEnhancedActivity();
      try {
        const readControl = (tx: BetterSqliteTransactionContext) => {
          controller.signal.throwIfAborted();
          const record = readNativeEnhancedGoalState(tx, ref);
          if (!record) throw new Error('native-enhanced-goal-unavailable');
          const effectsStarted =
            record.state.publication.status !== 'pending' ||
            !!record.state.publicationHistory?.length;
          const original = exactOperationBindingInTx(
            host,
            tx,
            ref.operation,
            effectsStarted ? 'history' : false,
          );
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            original.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          if (!original.snapshot.enhancedGeneration)
            throw new Error('native-enhanced-operation-not-armed');
          assertNativeEnhancedDecisionModelsCurrent(
            original.snapshot.enhancedGeneration,
            readModelConfigFromDisk(),
          );
          return { record, original };
        };
        const before = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const { record } = readControl(tx);
          if (record.state.continueActionIds.includes(input.actionId)) {
            const addition = tx.getSync<{ addition_json: string }>(
              'SELECT addition_json FROM closure_pi_enhanced_budget_actions WHERE action_id=?',
              input.actionId,
            );
            if (
              nativeSourceHash(addition ? JSON.parse(addition.addition_json) : null) !==
              nativeSourceHash(input.additionalBudget ?? null)
            )
              throw new Error('native-enhanced-budget-action-conflict');
          }
          return {
            record,
            afterCompleted: enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state),
          };
        });
        if (
          before.record.state.continueActionIds.includes(input.actionId) &&
          !before.record.state.resumeRequested &&
          !before.afterCompleted
        )
          return nativeEnhancedGoalView(ref, before.record);
        const factory = enhancedGoalRestorers.get(before.record.state.family);
        const descriptor = before.record.state.input;
        if (!descriptor || !factory) throw new Error('native-enhanced-goal-restorer-unavailable');
        const original = await factory.restore(structuredClone(descriptor), controller.signal);
        const restored = {
          input: {
            ...descriptor,
            abort: controller.signal,
            validateSource: original.validateSource,
          },
          consumer: original.consumer,
        };
        if (before.record.state.publication.status === 'confirmed') {
          const saved = before.record.state;
          if (
            !saved.candidate ||
            !(await restored.consumer.validatePublished({
              data: saved.candidate.data as Readonly<Record<string, Json>>,
              receipt: saved.publication.receipt as Json,
            }))
          )
            throw new Error('native-enhanced-publication-readback-unconfirmed');
        } else if (before.record.state.publication.status === 'pending')
          await restored.input.validateSource();
        // Dispatching/unknown publications enter only the driver's read-only
        // reconciliation path; no source refresh can authorize effect replay.
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          const { original, record } = readControl(tx);
          if (!input.actionId || input.actionId.length > 256)
            throw new Error('native-enhanced-goal-action-invalid');
          if (record.state.completed) {
            if (record.revision !== input.expectedRevision)
              throw new Error('native-enhanced-goal-control-stale');
            if (
              !enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state) ||
              !restored.consumer.continueAfterCompleted
            )
              throw new Error('native-enhanced-goal-continuation-refused');
            if (input.additionalBudget)
              addNativeEnhancedBudgetInTx(tx, {
                ref,
                actionId: input.actionId,
                block: original.rawBlock,
                addition: input.additionalBudget,
                nowMs: now(),
              });
            return;
          }
          if (input.additionalBudget)
            addNativeEnhancedBudgetInTx(tx, {
              ref,
              actionId: input.actionId,
              block: original.rawBlock,
              addition: input.additionalBudget,
              nowMs: now(),
            });
          if (record.state.continueActionIds.includes(input.actionId)) return;
          if (record.revision !== input.expectedRevision)
            throw new Error('native-enhanced-goal-control-stale');
          if (!nativeEnhancedGoalView(ref, record).canContinue)
            throw new Error('native-enhanced-goal-continuation-refused');
          if (
            record.state.processingReason?.startsWith('budget-paused:') &&
            record.state.processingReason !== 'budget-paused:provider-quota' &&
            (original.rawBlock.multiUnit || original.rawBlock.ceilingTokens > 0) &&
            !input.additionalBudget
          )
            throw new Error('native-enhanced-budget-addition-required');
          record.state.continueActionIds.push(input.actionId);
          record.state.resumeRequested = true;
          writeNativeEnhancedGoalState(tx, record.state, record.revision, now());
        });
        const resumed = before.record.state.completed
          ? { view: nativeEnhancedGoalView(ref, before.record) }
          : await late.ports.runNativeEnhancedGoal!(restored.input, restored.consumer);
        if (resumed.view.completed) await restored.consumer.continueAfterCompleted?.();
      } finally {
        enhancedDecisionLifetime.signal.removeEventListener('abort', stopContinuation);
        if (enhancedGoalContinuationControllers.get(key) === controller)
          enhancedGoalContinuationControllers.delete(key);
        releaseActivity();
      }
      const view = await late.ports.readNativeEnhancedGoal!({ ref });
      if (!view) throw new Error('native-enhanced-goal-unavailable');
      return view;
    },
    async cancelNativeEnhancedGoal(input) {
      assertNativeEnhancedAuthorAction('cancel', input);
      const { ref } = input;
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, ref.operation, 'history');
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) throw new Error('native-enhanced-goal-unavailable');
        if (record.revision !== input.expectedRevision)
          throw new Error('native-enhanced-goal-control-stale');
        if (record.state.completed) throw new Error('native-enhanced-goal-already-completed');
      });
      await late.ports.cancelNativeOperation!({
        operation: ref.operation,
        reason: 'enhanced-author-cancel',
      });
      enhancedGoalControllers
        .get(nativeEnhancedGoalId(ref))
        ?.abort(new Error('enhanced-author-cancel'));
      enhancedGoalContinuationControllers
        .get(nativeEnhancedGoalId(ref))
        ?.abort(new Error('enhanced-author-cancel'));
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) throw new Error('native-enhanced-goal-unavailable');
        record.state.completed = false;
        record.state.stage = 'cancelled';
        record.state.processingReason = 'author-cancelled';
        writeNativeEnhancedGoalState(tx, record.state, record.revision, now());
      });
      const view = await late.ports.readNativeEnhancedGoal!({ ref });
      if (!view) throw new Error('native-enhanced-goal-unavailable');
      return view;
    },
  };
}
