import type { PiNativeOperationRef, PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import type { Conversation, ConversationId } from '@earendil-works/pi-durable';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { isClosurePiRuntimeAdapterClosed } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { readNativeBranchOrigin, readNativeForkPoint } from '@closure/pi-runtime-host/runtime/piDurable/nativeBranchOrigin';
import { nativeEnhancedGoalId, readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import { nativeSourceHash } from '../../nativeOperationTool';
import { assertNativeSourceUpdateCurrentInTx } from '../../sourceUpdateActions';
import { readSourceUpdateActionHistoryInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import { type BetterSqliteTransactionContext, SqliteQueueBusyError } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WorkbenchCheckpoints } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import { createNativeOwnerReadSelectors } from '../readSelectors/createOwnerReadSelectors';
import type { ProjectHostState } from '../types/internalHostState';
import {
  type NativeOwnerReadContext,
  type NativeReadTail,
  sessionRefusal,
} from '../types/ownerGuards';
import type { ClosureDialogueHostOptions } from '../types/publicContracts';
import { createEnsureHost } from './ensureHostRuntimeInit';
import { createKernelCoreState, type MapKind } from './kernelState';

export function createHostKernel(options: ClosureDialogueHostOptions) {
  const core = createKernelCoreState(options);
  const {
    mutable,
    late,
    projectPath,
    actor,
    log,
    now,
    mapKey,
    externalTurns,
    chapterParentSourceGuards,
    toolOriginalRequests,
    sourceUpdateExecutions,
    enhancedSourceUpdateOwners,
  } = core;

  const readMappedConversationId = async (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
  ): Promise<string | undefined> =>
    (
      await host.runtime.adapter.get<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?`,
        projectPath,
        kind,
        businessId,
      )
    )?.conversation_id;

  const recordMappingInTx = (
    tx: BetterSqliteTransactionContext,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): string => {
    const readWinner = () =>
      tx.getSync<{ conversation_id: string }>(
        'SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND map_kind = ? AND business_id = ?',
        projectPath,
        kind,
        businessId,
      )?.conversation_id ?? String(conversationId);
    if (parentBusinessId !== undefined && (kind === 'child' || kind === 'oneshot')) {
      const ins = tx.runSync(
        'INSERT OR IGNORE INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, parent_business_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
        projectPath,
        kind,
        businessId,
        String(conversationId),
        parentBusinessId,
        now(),
      );
      tx.runSync(
        'UPDATE closure_pi_session_map SET parent_business_id = ? WHERE project_path = ? AND map_kind = ? AND business_id = ?',
        parentBusinessId,
        projectPath,
        kind,
        businessId,
      );
      return ins.changes === 0 ? readWinner() : String(conversationId);
    }
    const ins = tx.runSync(
      'INSERT OR IGNORE INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      projectPath,
      kind,
      businessId,
      String(conversationId),
      now(),
    );
    return ins.changes === 0 ? readWinner() : String(conversationId);
  };

  const recordMappingQueued = (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): Promise<string> =>
    host.runtime.adapter.transactionSyncQueued((tx) =>
      recordMappingInTx(tx, kind, businessId, conversationId, parentBusinessId),
    );

  const recordMapping = (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
    conversationId: ConversationId,
    parentBusinessId?: string,
  ): string => {
    try {
      return host.runtime.adapter.transactionSync((tx) =>
        recordMappingInTx(tx, kind, businessId, conversationId, parentBusinessId),
      );
    } catch (error) {
      if (!(error instanceof SqliteQueueBusyError)) throw error;
      void recordMappingQueued(host, kind, businessId, conversationId, parentBusinessId).catch(
        (queuedError) => {
          log(
            `pi dialogue host: queued recordMapping failed for ${kind} ${businessId}: ${queuedError instanceof Error ? queuedError.message : String(queuedError)}`,
          );
        },
      );
      return String(conversationId);
    }
  };

  const inFlightConversationsByHost = new WeakMap<
    ProjectHostState,
    Map<string, Promise<Conversation>>
  >();

  const resolveConversation = async (
    host: ProjectHostState,
    kind: MapKind,
    businessId: string,
  ): Promise<Conversation> => {
    const key = mapKey(kind, businessId);
    const cached = host.conversations.get(key);
    if (cached !== undefined) return cached;
    let inFlight = inFlightConversationsByHost.get(host);
    if (inFlight === undefined) {
      inFlight = new Map();
      inFlightConversationsByHost.set(host, inFlight);
    }
    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;
    const resolving = (async (): Promise<Conversation> => {
      const mapped = await readMappedConversationId(host, kind, businessId);
      let conversation: Conversation | undefined;
      if (mapped !== undefined) {
        conversation = await host.runtime.harness.conversation(
          Number(mapped) as ConversationId,
          host.context,
        );
        if (conversation === undefined)
          throw new Error(
            `pi session map points at missing conversation ${mapped} (${kind} ${businessId})`,
          );
      } else {
        const created = await host.runtime.harness.createConversation(
          { ownership: { kind: 'ownerless' } },
          host.context,
        );
        const winningId = await recordMappingQueued(host, kind, businessId, created.id);
        if (winningId !== String(created.id)) {
          conversation = await host.runtime.harness.conversation(
            Number(winningId) as ConversationId,
            host.context,
          );
          if (conversation === undefined)
            throw new Error(
              `pi session map points at missing conversation ${winningId} (${kind} ${businessId})`,
            );
          log(
            `pi dialogue host: reconciled concurrent ${kind} conversation race for ${businessId} -> ${winningId}`,
          );
        } else {
          conversation = created;
          log(
            `pi dialogue host: created ${kind} conversation ${conversation.id} for ${businessId}`,
          );
        }
      }
      host.conversations.set(key, conversation);
      return conversation;
    })();
    inFlight.set(key, resolving);
    try {
      return await resolving;
    } finally {
      if (inFlight.get(key) === resolving) inFlight.delete(key);
    }
  };

  const nativeOwnerReaders = createNativeOwnerReadSelectors(
    projectPath,
    actor,
    options.resolveExternalModel ?? resolveModel,
  );
  const parseNativeParents = nativeOwnerReaders.parseNativeParents;
  const nativeOwnerContext = (host: ProjectHostState): NativeOwnerReadContext => ({
    authority: host.runtime.authority,
    classifyAmbiguous: (tx, row, block) =>
      host.runtime.services.classifyOperationProjectionAmbiguousInTx(tx, row, block),
    activeExternal: (id) => externalTurns.get(id)?.originalAdmission(),
    hasExternal: (id) => externalTurns.has(id),
    chapterContinuation: (tx, sessionId, requestId) =>
      late.chapterAuthorWitnessInTx(host, tx, sessionId, requestId),
    summaryContinuation: (tx, input) => {
      if (
        input.configuredRoleWitness !== true ||
        input.nativeAuthorParamsHash !== undefined ||
        !input.toolOccurrence ||
        !['setting_md_update', 'save_craft_doc'].includes(input.toolOccurrence.toolName)
      )
        return false;
      return tx
        .allSync<{ capture_json: string }>(
          'SELECT capture_json FROM closure_pi_enhanced_summary_inputs WHERE operation_json=? AND occurrence_json=?',
          JSON.stringify({
            projectPath,
            sessionId: input.sessionId,
            originalRequestId: input.originalRequestId,
          }),
          JSON.stringify(input.toolOccurrence),
        )
        .some((row) => {
          const locator = JSON.parse(row.capture_json) as NativeEnhancedSummaryIntake;
          const capture = readNativeEnhancedSummaryIntake(tx, locator.ref),
            goal = readNativeEnhancedGoalState(tx, locator.ref)?.state;
          if (
            !capture ||
            !goal ||
            goal.completed ||
            goal.stage === 'cancelled' ||
            !goal.continueActionIds.length ||
            (!late.enhancedGoalControllers.has(nativeEnhancedGoalId(locator.ref)) &&
              !late.enhancedGoalContinuationControllers.has(nativeEnhancedGoalId(locator.ref)))
          )
            return false;
          late.summaryOccurrenceInTx(host, tx, capture);
          return true;
        });
    },
    withChapterScope: (ref, run) =>
      late.inChapterAuthorScope(late.chapterAuthorActive.get(late.chapterOperationKey(ref)), run),
    receiptScope: (operation) =>
      [...chapterParentSourceGuards.entries()].find(
        ([id, value]) =>
          nativeSourceHash(value.anchor) === nativeSourceHash(operation) &&
          toolOriginalRequests.get(id) === value.requestId,
      )?.[1].family ?? operation,
    discussionHistory: (tx, origin) => late.discussionPlans.history(tx, origin),
  });

  const readNativeAuthorityChainInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readNativeAuthorityChainInTx>>
  ) => nativeOwnerReaders.readNativeAuthorityChainInTx(nativeOwnerContext(host), ...args);
  const readNativeParentsInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readNativeParentsInTx>>
  ) => nativeOwnerReaders.readNativeParentsInTx(nativeOwnerContext(host), ...args);
  const assertFrozenNativeParents = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.assertFrozenNativeParents>>
  ) => nativeOwnerReaders.assertFrozenNativeParents(nativeOwnerContext(host), ...args);
  const readOneShotOriginInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readOneShotOriginInTx>>
  ) => nativeOwnerReaders.readOneShotOriginInTx(nativeOwnerContext(host), ...args);
  const exactOperationBindingInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.exactOperationBindingInTx>>
  ) => nativeOwnerReaders.exactOperationBindingInTx(nativeOwnerContext(host), ...args);
  const projectOperationUsageInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.projectOperationUsageInTx>>
  ) => nativeOwnerReaders.projectOperationUsageInTx(nativeOwnerContext(host), ...args);
  const readOperationSourceReceiptsInTx = (
    host: ProjectHostState,
    ...args: NativeReadTail<Parameters<typeof nativeOwnerReaders.readOperationSourceReceiptsInTx>>
  ) => nativeOwnerReaders.readOperationSourceReceiptsInTx(nativeOwnerContext(host), ...args);

  const sourceUpdateClaimInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
    requireOwner = false,
    nonce?: string,
  ) => {
    const result = nativeOwnerReaders.sourceUpdateClaimFactsInTx(tx, operation, packetHash, nonce);
    const fact = result.claim;
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    if (requireOwner) {
      const live = sourceUpdateExecutions.get(nativeSourceHash(operation));
      if (
        !live ||
        live.packetHash !== packetHash ||
        live.nonce !== fact.data.nonce ||
        live.resumeActionId !== fact.data.resumeActionId ||
        history.terminal
      ) {
        const ref = enhancedSourceUpdateOwners.get(nativeSourceHash(operation));
        const goal = ref && readNativeEnhancedGoalState(tx, ref)?.state;
        if (
          !ref ||
          !late.enhancedGoalControllers.has(nativeEnhancedGoalId(ref)) ||
          !goal ||
          goal.family !== 'world-extraction' ||
          goal.completed ||
          goal.stage === 'cancelled' ||
          (!goal.resumeRequested &&
            !late.enhancedGoalContinuationControllers.has(nativeEnhancedGoalId(ref))) ||
          !goal.continueActionIds.length ||
          history.terminal?.data.state === 'stopped'
        )
          return sessionRefusal('native-source-update-claim-owner-unavailable');
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation,
          actor,
          expectedPacketHash: packetHash,
        });
      }
    }
    return result;
  };

  // Native parent records are immutable history edges, never permission grants.
  const readNativeBranchBudgetInTx = (
    tx: BetterSqliteTransactionContext,
    point: { conversationId: string; entryId?: string },
  ): { block?: PiRunBudgetBindingBlock; parentConversationId?: string } => {
    try {
      const origin =
        point.entryId === undefined
          ? readNativeForkPoint(tx, point.conversationId)
          : { conversationId: point.conversationId, entryId: point.entryId };
      return origin === undefined
        ? {}
        : readNativeBranchOrigin(tx, { ...origin, actor, projectPath });
    } catch (error) {
      return sessionRefusal(
        error instanceof Error ? error.message : 'native-session-budget-origin-unavailable',
      );
    }
  };

  const ensureHost = createEnsureHost({
    core,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    parseNativeParents,
    readNativeBranchBudgetInTx,
  });

  const workbenchCheckpoints = new WorkbenchCheckpoints(projectPath, async () =>
    mutable.state &&
    !mutable.state.closed &&
    !mutable.runtimeFailed &&
    !isClosurePiRuntimeAdapterClosed(mutable.state.runtime)
      ? mutable.state.runtime.adapter
      : (await ensureHost()).runtime.adapter,
  );

  return {
    options: core.options,
    mutable: core.mutable,
    late: core.late,
    activeNativeForkTargets: core.activeNativeForkTargets,
    actor: core.actor,
    assertFrozenNativeParents,
    assertProject: core.assertProject,
    cardRunTask: core.cardRunTask,
    chapterParentSourceGuards: core.chapterParentSourceGuards,
    characterGraphLifetime: core.characterGraphLifetime,
    checkDefaultExternalTurn: core.checkDefaultExternalTurn,
    completedRootReadPurpose: core.completedRootReadPurpose,
    documentToolDeliveries: core.documentToolDeliveries,
    drainSdkNwm: core.drainSdkNwm,
    enhancedPreflightChecks: core.enhancedPreflightChecks,
    enhancedPreflightConversations: core.enhancedPreflightConversations,
    enhancedPreflightOutcomes: core.enhancedPreflightOutcomes,
    enhancedSourceUpdateOwners: core.enhancedSourceUpdateOwners,
    ensureHost,
    exactOperationBindingInTx,
    externalTurns: core.externalTurns,
    localSessionInitializations: core.localSessionInitializations,
    log: core.log,
    mapKey: core.mapKey,
    nativeOwnerContext,
    nativeOwnerReaders,
    now: core.now,
    operationBinders: core.operationBinders,
    operationCalls: core.operationCalls,
    pendingNativeForks: core.pendingNativeForks,
    projectOperationUsageInTx,
    projectPath: core.projectPath,
    qualifyExternalTurn: core.qualifyExternalTurn,
    qualifySourceUpdateProducerInTx: nativeOwnerReaders.qualifySourceUpdateProducerInTx,
    readContextSourceValidationScope: core.readContextSourceValidationScope,
    readMappedConversationId,
    readNativeAuthorityChainInTx,
    readNativeBranchBudgetInTx,
    readNativeParentsInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    recordMapping,
    researchWriterScope: core.researchWriterScope,
    resolveConversation,
    sdkNwmCleanupErrors: core.sdkNwmCleanupErrors,
    sourceUpdateAdmissions: core.sourceUpdateAdmissions,
    sourceUpdateAnswerInTx: nativeOwnerReaders.sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions: core.sourceUpdateExecutions,
    sourceUpdatePublicationInTx: nativeOwnerReaders.sourceUpdatePublicationInTx,
    sourceUpdateReconciliations: core.sourceUpdateReconciliations,
    sourceUpdateRecoveryConfigHash: nativeOwnerReaders.sourceUpdateRecoveryConfigHash,
    sourceUpdateRecoveryHistoryHash: nativeOwnerReaders.sourceUpdateRecoveryHistoryHash,
    sourceUpdateStepFamilyInTx: nativeOwnerReaders.sourceUpdateStepFamilyInTx,
    sourceValidators: core.sourceValidators,
    toolOriginalRequests: core.toolOriginalRequests,
    toolSelections: core.toolSelections,
    trackSdkNwm: core.trackSdkNwm,
    workbenchCheckpoints,
    workbenchInputs: core.workbenchInputs,
  };
}

export type HostKernel = ReturnType<typeof createHostKernel>;
