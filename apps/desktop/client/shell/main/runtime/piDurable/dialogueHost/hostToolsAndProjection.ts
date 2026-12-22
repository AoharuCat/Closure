import { resolvePdfToolTargetArg } from '../../../research/mineruCloudEgressPolicy';
import { filterNativeEnhancedConversationHistory } from '../nativeEnhancedConversation';
import { projectNativeEnhancedRequest, projectNativeEnhancedLcm } from '../nativeEnhancedContext';
import { readNativeEnhancedGoalState } from '../nativeEnhancedGoalStore';
import { ATLAS_SYNC_RECIPE_REVISION } from '../nativeAtlasSyncReview';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { installAtlasNativeHost } from '../../../atlas/nativeActions';
import type { AtlasAgentToolContext } from '../../../atlas/agentActions';
import { runConfiguredAtlasChild } from '@closure/desktop-agent';
import { stableStringify } from '@closure/shared-contracts/atlas';
import { readNativeWorkbenchTaskOrigin } from '../nativeWorkbenchTaskOrigin';
import { withWorkbenchWriteGuard } from '../workbenchWriteGuard';
import {
  requireAtlasOperation,
  type AtlasStepIdentity,
  readAtlasBusinessApproval,
  atlasEnablingScope,
  readAtlasAcceptedProducer,
  ATLAS_STEP_REVISION,
  readAtlasStepInTx,
  atlasAcceptedCall,
  type AtlasOuterIdentity,
  armAtlasOperationGate,
  atlasStepKeys,
  atlasStepSchema,
  isAtlasBootstrapOperationInput,
} from '../../../atlas/agentOperationProof';
import {
  type AtlasStoredOuterRow,
  readAtlasOuterProducer,
  isAtlasNativeProducer,
  type AtlasAgentOperationResult,
  readAtlasOuterRow,
  atlasExecutionResult,
  atlasTerminalSchema,
  classifyAtlasOperationResultInTx,
  readAtlasSealedRefusalInTx,
  sealAtlasAdmissionRefusal,
} from '../../../atlas/agentOperationRecords';
import { readAtlasPriorUnknownDeliveryInTx } from '../../../atlas/agentOperationRecords';
import type { ImageOperationCaller } from '../../../imageStudio/imageOperation';
import type { JsonValue } from '@earendil-works/chord/json';
import { assertPlanTurnCurrent, currentChatgptPlanTurn } from '../chatgptPlanNative';
import { resolveProjectWorkIdentity } from '../../../fs/sourceObserver';
import { observeNativeResearchQuery } from '../nativeResearchManifest';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '../nativeEnhancedSummary';
import { captureWorkbenchInputOrigin, readWorkbenchInputOrigin } from '../workbenchInputOrigin';
import { workbenchLcmMessages } from '../workbenchLcm';
import { workbenchMessageInputSchema } from '@closure/shared-contracts';
import { WORKBENCH_INPUT_KIND } from '../workbenchMessages';
import { randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { assertProjectRestoreAdmissionOpen } from '../../../fs/projectWriteLock';
import type { Context } from '@earendil-works/chord/context';
import { LiveDoc, defineExtension, InboxDoc } from '@earendil-works/pi-durable';
import type {
  ToolRegistration,
  HookApi,
  GenerationHooks,
  EntryId,
  GenerationCheckpoint,
  ConversationWatch,
  ConversationId,
  EntryDraft,
  Conversation,
  EntryRecord,
  LiveState,
} from '@earendil-works/pi-durable';
import type {
  AssistantMessage,
  UserMessage,
  SystemMessage,
  ToolResultMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
} from '@earendil-works/pi-ai';
import { getCurrentTools, declarationsEqual } from '@earendil-works/pi-ai/utils/transcript';
import type {
  PiNativeToolCall,
  PiNativeOperationRef,
  PiNativeChildInput,
  PiNativeToolExecutionResult,
  PiNativeToolExecute,
  PiNativeToolSpec,
  NativeAuthorToolSourceRef,
  Json,
  AuthorApplyTarget,
  PiAuthorityBinding,
  PiNativeUsage,
  ModelRef,
  PiNativeTurnEvent,
  PiNativeUserContent,
  PiNativeHistoryMessage,
} from '@closure/shared-contracts';
import { DEFAULT_TRANSIENT_MAX_RETRIES } from '@closure/model-protocols';
import {
  assetCardsSchema,
  assetCardActionSchema,
  applyAssetCardActions,
  classifyModelRetryReasonCode,
  type ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import { currentModelRetryObserver, notifyModelRetryEvent } from '../../../model/modelRetryContext';
import {
  emitConversationRunPhase,
  registerConversationRuntimeSink,
} from '../../../model/runPhaseContext';
import { loadProject } from '../../../sync';
import { withProjectLock } from '../../../fs/projectWriteLock';
import {
  nativeEnvelopeHash,
  nativeSettingTarget,
  nativeProfileTarget,
  nativeProfileCallMatches,
  nativeFieldEnvelopes,
  nativeTargetsOf,
  nativeToolSourceOf,
  NATIVE_AUTHOR_PROPOSAL_KIND,
  nativeSettingEnvelope,
  nativeProfileEnvelope,
} from '../../researchAuthor/nativeToolProposal';
import { encodeNativeImageReference } from '../nativeGenerationTransport';
import { qualifyToolImageReferences } from '../../../ipc/toolImageReferences';
import { reportedModelIdentityOf } from '../providerIdentity';
import { assertSafePath, assertWithinProject } from '../../../ipc/pathGuard';
import {
  withDocumentParseNativeOwnerOpening,
  type DocumentParseIndexResources,
  getDocumentParseIndexResources as getRegisteredDocumentParseIndexResources,
  type DocumentParseIndexRead,
} from '../../../research/documentParseService';
import type { DocumentParseOriginal } from '../../../research/documentParseJob';
import { withNativeInboxDocumentContext } from '../nativeInboxDocumentContext';
import { coerceParseDocParams } from '../../../ipc/toolHandlers/parseDocumentHandlers';
import { type NativeToolSourceFact, EXTERNAL_USAGE } from '../../cliBridge/nativeExternalTurn';
import { estimatePreparedContextUsage } from '../preparedContextUsage';
import {
  qualifyNativeToolInputScope,
  qualifyNativeToolErrorRequest,
  observeNativeToolErrorRound,
} from '../nativeToolRoundEvidence';
import {
  parseNativeLiveToolOccurrence,
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  qualifyNativeOriginalAnswer,
} from '../nativeOriginalRequestWitness';
import { sameRunBudgetBindingBlock, isPlainObject } from '../runBudget';
import { PiAdmissionAuthorityError } from '../authority';
import {
  isChapterReadToolId,
  parseNativeOperationSnapshot,
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
} from '../nativeOperation';
import { compactTurnControlsPayload, stagePendingPiBlobs } from '../piBlobStore';
import {
  nativeSourceHash,
  type NativeToolProducer,
  nativeSourceJson,
} from '../nativeOperationTool';
import {
  readNativeChapterProjectDocumentWithSha,
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
} from '../../nativeChapterSourceReceipt';
import {
  extractResearchWriterEpisodeId,
  isSingleChapterFullTextReadCall,
  isValidAtlasSyncChapterReadCall,
} from './hostTurnHelpers';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import { canonicalJsonHash } from '../../storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import {
  PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
  realKeyIdOf,
  PI_FALLBACK_DIAGNOSTIC_TYPE,
} from '../modelsGateway';
import { CODEMODE_TOOL_NAME } from '../../codeMode';
import { withNativeReadonlySnapshot } from '../nativeReadonlySnapshot';
import { authorApplicationLaneFor } from '../../researchAuthor';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import {
  computeStepTiming,
  recordRealFinalContextSnapshotFromRequest,
  resolveVerifiedContextWindowTokens,
} from '../../cocreationRuntimeHooks';
import {
  buildVerifiedGatewayModelInput,
  persistAndCollectMidRunSteering,
} from './hostRuntimeHelpers';
import { createLiveCompactionProjection } from './compactionProjection';
import {
  AGENT_TOOLS_EXTENSION_NAME,
  type ConfiguredOrigin,
  evaluateAdmittedTurnFacts,
  exactToolSubset,
  IMPORT_API,
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  sessionRefusal,
  TURN_CONTROLS_REVISION,
  type TurnToolErrorPolicy,
  type TurnToolVisibility,
} from './typesAndGuards';
import type { HostKernel } from './hostKernel';
import type { HostEnhancedAndChapterSupport } from './hostEnhancedAndChapterSupport';
import {
  createProjectionRefusalObserver,
  recordCommittedToolResultOnHost,
} from './preWriteCheckpoint';

const NATIVE_OVERFLOW_COMPACTION_AUDIT_ERROR_RE =
  /(?:request_too_large\s*:.*native\s+compaction\s+required|cli-acp-input-transfer-unqualified|cli-acp-context-reset)/i;

/**
 * Matches synthetic empty `assistant` error audit entries injected solely to
 * trigger PiDurable native overflow compaction (e.g. `nativeExternalTurn.emitContextOverflow`).
 * Live projection skips emitting these intermediate audit records to `.jsonl`/UI
 * without touching PiDurable's native entries, compaction flow, or genuine terminal failures.
 */
export function isNativeOverflowCompactionAuditMessage(
  message: Pick<AssistantMessage, 'role' | 'stopReason' | 'content' | 'errorMessage'> | undefined,
): boolean {
  if (!message || message.role !== 'assistant') return false;
  if (message.stopReason !== 'error') return false;
  if (!Array.isArray(message.content) || message.content.length !== 0) return false;
  if (typeof message.errorMessage !== 'string' || message.errorMessage.trim().length === 0)
    return false;
  return NATIVE_OVERFLOW_COMPACTION_AUDIT_ERROR_RE.test(message.errorMessage);
}

export function createHostToolsAndProjection(deps: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
}) {
  const {
    actor,
    assertProject,
    characterGraphLifetime,
    documentToolDeliveries,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    ensureHost,
    exactOperationBindingInTx,
    externalTurns,
    late,
    log,
    mutable,
    now,
    operationBinders,
    options,
    projectPath,
    readOneShotOriginInTx,
    researchWriterScope,
    sourceValidators,
    toolOriginalRequests,
    workbenchCheckpoints,
  } = deps.kernel;
  const {
    captureOriginalRequestBookend,
    chapterRecord,
    enhancedConversationIntakes,
    enhancedConversationService,
    enhancedSolverVisibility,
    isNativeSafetyRefusalAssistantMessage,
    readConfiguredOriginInTx,
    runOperationTool,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const atlasMutationCalls = new WeakSet<object>();
  const stepRequestStartMs = new Map<string, number>();
  const atlasCallOccurrence = (call: PiNativeToolCall) =>
    parseNativeLiveToolOccurrence({
      kind: 'live-tool',
      sourceMessageId: call.sourceMessageId,
      callId: call.callId,
      callIndex: call.callIndex,
      toolName: call.toolName,
    });
  const atlasWorkIdentity = (host: ProjectHostState) => {
    const identity = documentWorkIdentity();
    assertDocumentOwnerCurrent(host, identity);
    return {
      runtime: host.runtime,
      actor,
      projectPath,
      projectId: identity.registryId,
      workId: identity.workId,
    };
  };
  function atlasOperationForConversation(
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    requestId: string,
  ): PiNativeOperationRef {
    const maps = tx.allSync<{ business_id: string }>(
      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      conversationId,
    );
    requireAtlasOperation(maps.length === 1, 'business-parent-unavailable');
    return { projectPath, sessionId: maps[0].business_id, originalRequestId: requestId };
  }
  function resolveAtlasBusinessParentInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    original: ReturnType<typeof readConfiguredOriginInTx>,
    operation: PiNativeOperationRef,
  ): string {
    for (const ref of original.lineage ?? [operation]) {
      const root = exactOperationBindingInTx(host, tx, ref, 'history');
      requireAtlasOperation(
        sameRunBudgetBindingBlock(root.block, original.block),
        'step-budget-assignment-mismatch',
      );
      const maps = tx.allSync<{ business_id: string }>(
        "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
        projectPath,
        root.conversationId,
      );
      requireAtlasOperation(maps.length < 2, 'business-parent-ambiguous');
      if (maps.length === 1) return maps[0].business_id;
    }
    return sessionRefusal('native-atlas-business-parent-unavailable');
  }
  function readAtlasEnablingBusinessApproval(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    businessOwner: AtlasStepIdentity['businessOwner'],
    toolId: 'atlas_edit' | 'atlas_operation',
  ) {
    const verdict = host.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      businessOwner.conversationId,
      { actor, expectedProjectPath: projectPath },
    );
    requireAtlasOperation(verdict.ok, 'business-authority-unavailable');
    const originalRequestId = readNativeWorkbenchTaskOrigin(
      tx,
      businessOwner.conversationId,
      verdict.binding,
    );
    requireAtlasOperation(
      typeof originalRequestId === 'string' && originalRequestId.length > 0,
      'business-authority-unavailable',
    );
    return readAtlasBusinessApproval(
      tx,
      atlasWorkIdentity(host),
      { projectPath, sessionId: businessOwner.sessionId, originalRequestId },
      businessOwner.conversationId,
      toolId,
    );
  }
  function captureAtlasStepInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: NonNullable<PiNativeChildInput['operation']>,
    original: ReturnType<typeof readConfiguredOriginInTx>,
    child: { sessionId: string; requestId: string },
  ): string {
    const actual = atlasEnablingScope.getStore();
    requireAtlasOperation(
      actual &&
        operation.localRoot === true &&
        operation.attempt === 1 &&
        operation.role === actual.role &&
        operation.invocationKey === actual.invocationKey &&
        nativeSourceHash(operation.ref) === nativeSourceHash(actual.enablingOperation) &&
        nativeSourceHash(operation.toolOccurrence) ===
          nativeSourceHash(actual.enablingOccurrence) &&
        child.sessionId === actual.childSessionId &&
        child.requestId === actual.childRequestId &&
        original.conversationId === actual.enablingConversationId &&
        nativeSourceHash(original.block) === actual.budgetBlockHash &&
        nativeSourceHash(original.selection) === actual.assignmentHash,
      'step-binding-mismatch',
    );
    readAtlasAcceptedProducer(tx, {
      projectPath,
      conversationId: actual.enablingConversationId,
      originalRequestId: actual.enablingRequestId,
      occurrence: actual.enablingOccurrence,
      paramsHash: actual.enablingAcceptedInputHash,
    });
    readAtlasEnablingBusinessApproval(
      host,
      tx,
      actual.businessOwner,
      actual.role === 'atlas-design' ? 'atlas_edit' : 'atlas_operation',
    );
    return JSON.stringify(actual);
  }
  async function hasCurrentAtlasStep(
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
  ): Promise<boolean> {
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const requestId = toolOriginalRequests.get(conversationId);
      requireAtlasOperation(requestId, 'current-tool-required');
      const row = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
      requireAtlasOperation(
        isPlainObject(binding) &&
          isPlainObject(binding.authority) &&
          isPlainObject(binding.authority.revisions),
        'parent-binding-unavailable',
      );
      if (binding.authority.revisions[ATLAS_STEP_REVISION] === undefined) return false;
      const operation = atlasOperationForConversation(tx, conversationId, requestId);
      const { step } = readAtlasStepInTx(tx, operation, actor);
      requireAtlasOperation(
        (step.role === 'atlas-design' ? 'atlas_edit' : 'atlas_operation') === call.toolName &&
          nativeSourceHash(atlasAcceptedCall(call.toolName, call.args).acceptedInput) ===
            step.enablingAcceptedInputHash,
        'step-accepted-call-mismatch',
      );
      return true;
    });
  }
  function findAtlasOuterForCallInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    call: Pick<PiNativeToolCall, 'sourceMessageId' | 'callId' | 'callIndex' | 'toolName' | 'args'>,
  ) {
    const occurrence = atlasCallOccurrence(call),
      params = atlasAcceptedCall(call.toolName, call.args).acceptedInput;
    const rows = tx.allSync<AtlasStoredOuterRow>(
      'SELECT occurrence_key,session_id,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json FROM closure_pi_occurrences WHERE origin=? AND tool_id=? LIMIT 32769',
      'native-operation-tool',
      call.toolName,
    );
    requireAtlasOperation(rows.length <= 32768, 'operation-accounting-window-exhausted');
    let found:
      | { row: AtlasStoredOuterRow; producer: NativeToolProducer; identity: AtlasOuterIdentity }
      | undefined;
    for (const row of rows) {
      const producer = readAtlasOuterProducer(row);
      if (!isAtlasNativeProducer(producer) || producer.operation.projectPath !== projectPath)
        continue;
      const { step } = readAtlasStepInTx(tx, producer.operation, actor);
      const direct =
        producer.conversationId === conversationId &&
        nativeSourceHash(producer.toolOccurrence) === nativeSourceHash(occurrence);
      const enabling =
        step.enablingConversationId === conversationId &&
        nativeSourceHash(step.enablingOccurrence) === nativeSourceHash(occurrence);
      if (!direct && !enabling) continue;
      requireAtlasOperation(
        !found && producer.paramsHash === nativeSourceHash(params),
        'agent-operation-id-conflict',
      );
      found = {
        row,
        producer,
        identity: {
          outerOccurrenceKey: row.occurrence_key,
          producerHash: nativeSourceHash(producer),
          acceptedInputHash: producer.paramsHash,
        },
      };
    }
    return found;
  }
  function heldAtlasInstallation() {
    const held = mutable.state;
    if (!held || held.closed || mutable.closing || mutable.restoreOwner)
      throw new Error('native-atlas-agent-held-owner-required');
    const identity = documentWorkIdentity();
    const assertCurrent = () => {
      characterGraphLifetime.signal.throwIfAborted();
      if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-agent-held-owner-changed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity);
    };
    assertCurrent();
    const native = installAtlasNativeHost({
      runtime: held.runtime,
      actor,
      context: held.context,
      projectId: identity.registryId,
      capture: { projectPath, signal: characterGraphLifetime.signal, assertCurrent },
    });
    return { held, native, assertCurrent };
  }
  async function readHeldAtlasOperationSettlementInternal(
    identity: AtlasOuterIdentity,
  ): Promise<AtlasAgentOperationResult | undefined> {
    const installation = heldAtlasInstallation();
    try {
      // Mandatory actual held S current owner/source/map/receipt proof FIRST.
      // A staged digest below is serialization reuse, never substitute authority.
      const actual = await installation.native.readAtlasOperationSettlement(identity);
      installation.assertCurrent();
      if (actual === undefined) return undefined;
      await installation.held.runtime.adapter.transactionSyncQueued((tx) => {
        installation.held.runtime.owner.guard(tx);
        const row = readAtlasOuterRow(tx, identity.outerOccurrenceKey);
        requireAtlasOperation(row, 'link-mismatch');
        const producer = readAtlasOuterProducer(row),
          expected = atlasExecutionResult(actual, true);
        const terminal = atlasTerminalSchema.safeParse(JSON.parse(row.evidence_json ?? 'null'));
        const outcome = actual.outcome;
        if (
          row.status === 'unknown' &&
          terminal.success &&
          terminal.data.innerStatus === 'unknown' &&
          outcome.status === 'settled' &&
          'delivery' in outcome &&
          outcome.delivery.warnings.some((warning) => warning.code === 'native-reconciled')
        ) {
          // Actual held S already proved the current installed receipt. The old
          // unknown SDK delivery remains historical; serialize the fresh truth.
          readAtlasPriorUnknownDeliveryInTx(tx, producer, row);
          return;
        }
        if (terminal.success)
          requireAtlasOperation(
            terminal.data.responseDigest === nativeSourceHash(actual.response) &&
              terminal.data.executionDigest === nativeSourceHash(expected) &&
              nativeSourceHash(JSON.parse(row.result_json ?? 'null')) ===
                nativeSourceHash(expected),
            'link-mismatch',
          );
        if (!['confirmed', 'failed-no-effect'].includes(row.status)) {
          const proof = classifyAtlasOperationResultInTx(
            tx,
            producer,
            row.occurrence_key,
            expected,
          );
          installation.held.runtime.services.settleLeafOccurrence(
            row.occurrence_key,
            { status: proof.status, evidence: proof.evidence, result: nativeSourceJson(expected) },
            tx,
          );
        }
      });
      return actual;
    } finally {
      await installation.native.dispose();
    }
  }
  async function recoverAtlasPublicToolFailure(
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
    error: unknown,
  ): Promise<PiNativeToolExecutionResult> {
    const found = await host.runtime.adapter.transactionSyncQueued((tx) =>
      findAtlasOuterForCallInTx(host, tx, conversationId, call),
    );
    // No associated outcome can be recovered. Keep the original failure;
    // enclosing occurrence settlement still records unknown, not no-effect.
    if (!found || found.row.evidence_json === null) throw error;
    const actual = await readHeldAtlasOperationSettlementInternal(found.identity);
    if (actual !== undefined) {
      const child = await host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          readAtlasStepInTx(tx, found.producer.operation, actor).conversationId === conversationId,
      );
      return atlasExecutionResult(actual, child);
    }
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const row = readAtlasOuterRow(tx, found.row.occurrence_key);
      requireAtlasOperation(row, 'link-mismatch');
      return readAtlasSealedRefusalInTx(tx, found.producer, row).execution;
    });
  }
  async function executeAtlasToolWithSettledDelivery(
    host: ProjectHostState,
    producer: NativeToolProducer,
    call: PiNativeToolCall,
    execute: PiNativeToolExecute,
  ): Promise<PiNativeToolExecutionResult> {
    try {
      const result = await execute(call);
      // The agent pipeline also represents thrown Main failures as error results.
      // Recover only a real associated outcome; otherwise retain that error.
      if (result.isError)
        return recoverAtlasPublicToolFailure(
          host,
          producer.conversationId,
          call,
          new Error(result.output),
        );
      return { ...result, terminal: true };
    } catch (error) {
      return recoverAtlasPublicToolFailure(host, producer.conversationId, call, error);
    }
  }
  async function runAtlasOperationTool(
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
    spec: PiNativeToolSpec,
  ): Promise<PiNativeToolExecutionResult> {
    const actual = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const requestId = toolOriginalRequests.get(conversationId);
      requireAtlasOperation(requestId, 'current-tool-required');
      const operation = atlasOperationForConversation(tx, conversationId, requestId),
        { step } = readAtlasStepInTx(tx, operation, actor);
      requireAtlasOperation(
        step.enablingAcceptedInputHash ===
          nativeSourceHash(atlasAcceptedCall(spec.id, call.args).acceptedInput),
        'step-accepted-call-mismatch',
      );
      return { requestId, operation, step };
    });
    const callKey = nativeSourceHash({
      operation: actual.operation,
      occurrence: atlasCallOccurrence(call),
    });
    const previous = await host.runtime.adapter.transactionSyncQueued((tx) =>
      findAtlasOuterForCallInTx(host, tx, conversationId, call),
    );
    if (previous)
      return recoverAtlasPublicToolFailure(
        host,
        conversationId,
        call,
        new Error('native-atlas-retained-result-required'),
      );
    const active = host.activeTurns.get(conversationId);
    requireAtlasOperation(active?.requestId === actual.requestId, 'current-tool-required');
    requireAtlasOperation(!atlasMutationCalls.has(active), 'one-mutation-per-step');
    atlasMutationCalls.add(active);
    const occurrence = atlasCallOccurrence(call),
      execute = host.toolExecute.get(conversationId);
    requireAtlasOperation(execute, 'tool-executor-unavailable');
    const abort = call.abort ? AbortSignal.any([call.abort, active.abort]) : active.abort;
    const ctx: AtlasAgentToolContext = {
      params: atlasAcceptedCall(spec.id, call.args).acceptedInput,
      projectDir: projectPath,
      sessionId: actual.operation.sessionId,
      abort,
      nativeTurnReference: {
        sessionId: actual.operation.sessionId,
        originalRequestId: actual.requestId,
        toolOccurrence: occurrence,
      },
    };
    const result = await runOperationTool(
      host,
      {
        operation: actual.operation,
        role: actual.step.role,
        invocationKey: callKey,
        toolId: spec.id,
        params: structuredClone(call.args),
        conversationId,
        requestId: actual.requestId,
        toolOccurrence: occurrence,
        rootToolOccurrence: occurrence,
      },
      async (nativeOccurrence) => {
        const producer = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const row = readAtlasOuterRow(tx, nativeOccurrence.occurrenceKey);
          requireAtlasOperation(row, 'link-mismatch');
          return readAtlasOuterProducer(row);
        });
        const original = captureOriginalRequestBookend({
          ...actual.operation,
          toolOccurrence: occurrence,
        });
        const deps = atlasWorkIdentity(host);
        const qualify = async () => {
          ctx.abort.throwIfAborted();
          original.assertCurrent();
          await host.runtime.adapter.transactionSyncQueued((tx) =>
            readAtlasBusinessApproval(
              tx,
              deps,
              actual.operation,
              conversationId,
              producer.toolId === 'atlas_edit' ? 'atlas_edit' : 'atlas_operation',
            ),
          );
        };
        try {
          await qualify();
          await workbenchCheckpoints.begin(conversationId, actual.requestId);
          await qualify();
          return await withWorkbenchWriteGuard(projectPath, qualify, async () => {
            await host.runtime.adapter.transactionSyncQueued((tx) =>
              armAtlasOperationGate(tx, deps, ctx, original, producer),
            );
            return executeAtlasToolWithSettledDelivery(
              host,
              producer,
              { ...call, abort, nativeOccurrence },
              execute,
            );
          });
        } catch (error) {
          if (
            error instanceof PiAdmissionAuthorityError &&
            error.code === 'policy-denied' &&
            error.detail === 'workbench-discussion'
          ) {
            const source = readNativeChapterProjectDocumentWithSha(projectPath).source;
            return sealAtlasAdmissionRefusal(host.runtime, producer, error, {
              actor,
              projectPath,
              projectId: deps.projectId,
              workId: deps.workId,
              sourceHash: nativeSourceHash(source),
            });
          }
          throw error;
        }
      },
    );
    return { ...result, terminal: true };
  }
  async function runAtlasAuthoringStep(
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
    spec: PiNativeToolSpec,
  ): Promise<PiNativeToolExecutionResult> {
    const prior = await host.runtime.adapter.transactionSyncQueued((tx) =>
      findAtlasOuterForCallInTx(host, tx, conversationId, call),
    );
    if (prior)
      return recoverAtlasPublicToolFailure(
        host,
        conversationId,
        call,
        new Error('native-atlas-retained-result-required'),
      );
    const accepted = atlasAcceptedCall(spec.id, call.args),
      occurrence = atlasCallOccurrence(call);
    const role =
      spec.id === 'atlas_edit' ? ('atlas-design' as const) : ('atlas-authoring' as const);
    const requestId = toolOriginalRequests.get(conversationId);
    requireAtlasOperation(requestId, 'current-tool-required');
    const prepared = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const operation = atlasOperationForConversation(tx, conversationId, requestId);
      const original = readConfiguredOriginInTx(host, tx, {
        kind: 'operation',
        operation,
        role,
        toolOccurrence: occurrence,
      });
      const live = readAtlasAcceptedProducer(tx, {
        projectPath,
        conversationId,
        originalRequestId: requestId,
        occurrence,
        paramsHash: nativeSourceHash(accepted.acceptedInput),
      });
      requireAtlasOperation(
        live.callArgumentsHash === nativeSourceHash(accepted.acceptedInput),
        'accepted-params-mismatch',
      );
      const keys = atlasStepKeys(operation, occurrence),
        snapshot = parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]);
      const businessSessionId = resolveAtlasBusinessParentInTx(host, tx, original, operation);
      const businessMap = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
        projectPath,
        businessSessionId,
      );
      requireAtlasOperation(businessMap.length === 1, 'business-parent-unavailable');
      readAtlasEnablingBusinessApproval(
        host,
        tx,
        { sessionId: businessSessionId, conversationId: businessMap[0].conversation_id },
        accepted.toolId,
      );
      const step = atlasStepSchema.parse({
        version: 1,
        role,
        enablingOperation: operation,
        enablingOccurrence: occurrence,
        enablingConversationId: conversationId,
        enablingRequestId: requestId,
        enablingAcceptedInputHash: nativeSourceHash(accepted.acceptedInput),
        childSessionId: keys.childSessionId,
        childRequestId: keys.requestId,
        invocationKey: keys.invocationKey,
        attempt: 1,
        budgetRef: original.block.budgetRef,
        budgetBlockHash: nativeSourceHash(original.block),
        assignmentHash: nativeSourceHash(snapshot.roles[role]),
        nativeLineage: original.lineage ?? [operation],
        businessOwner: {
          sessionId: businessSessionId,
          conversationId: businessMap[0].conversation_id,
        },
      });
      const existing = tx.allSync(
        'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind=?',
        projectPath,
        step.childSessionId,
        'child',
      );
      requireAtlasOperation(existing.length === 0, 'child-result-unavailable');
      return { operation, original, step, keys };
    });
    const original = captureOriginalRequestBookend({
      ...prepared.operation,
      toolOccurrence: occurrence,
    });
    const execute = host.rawToolExecute.get(conversationId) ?? host.toolExecute.get(conversationId);
    requireAtlasOperation(execute, 'tool-executor-unavailable');
    original.assertCurrent();
    const active = host.activeTurns.get(conversationId);
    requireAtlasOperation(active?.requestId === requestId, 'current-tool-required');
    const abort = call.abort ? AbortSignal.any([call.abort, active.abort]) : active.abort;
    const selection = prepared.original.selection;
    requireAtlasOperation(
      selection.permissionMode && selection.maxRounds,
      'role-manifest-unavailable',
    );
    const tools = captureToolManifest(selection.toolCandidates ?? []);
    let childError: unknown;
    try {
      await atlasEnablingScope.run(prepared.step, () =>
        runConfiguredAtlasChild(execute, {
          projectPath,
          childSessionId: prepared.keys.childSessionId,
          requestId: prepared.keys.requestId,
          parentSessionId: prepared.step.businessOwner.sessionId,
          role,
          tools,
          toolCandidates: tools,
          permissionMode: selection.permissionMode!,
          maxRounds: selection.maxRounds,
          modelRef: selection.modelRef,
          ...(selection.fallbacks === undefined ? {} : { fallbacks: selection.fallbacks }),
          systemPrompt:
            'Execute this one author-approved Atlas task. Read necessary Atlas context, emit exactly the requested mutation tool with exactly the supplied operands, then stop. Do not replace it with prose or another operation.',
          taskPrompt: stableStringify({ tool: accepted.toolId, params: accepted.acceptedInput }),
          abort,
          operation: {
            ref: prepared.operation,
            role,
            source: 'atlas-authoring',
            localRoot: true,
            invocationKey: prepared.keys.invocationKey,
            attempt: 1,
            toolOccurrence: occurrence,
            validateSource: async () => {
              original.assertCurrent();
              const validateParentSource = sourceValidators.get(conversationId);
              requireAtlasOperation(validateParentSource, 'source-validator-unavailable');
              await validateParentSource();
              original.assertCurrent();
            },
          },
        }),
      );
    } catch (error) {
      childError = error;
    }
    // A failed/aborted child can still have a real committed inner outcome. The
    // mandatory held reader, never child prose or a cached result, decides it.
    return recoverAtlasPublicToolFailure(
      host,
      conversationId,
      call,
      childError ?? new Error('native-atlas-child-result-unavailable'),
    );
  }
  async function runResearchWriter(
    host: ProjectHostState,
    call: PiNativeToolCall,
    execute: () => Promise<PiNativeToolExecutionResult>,
  ): Promise<PiNativeToolExecutionResult> {
    // The task's conversation, rather than a model/tool argument, supplies the
    // actual original tuple. SourceMessageId is an entry locator, not a session.
    const owner = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const entry = chapterRecord(tx, 'entries', Number(call.sourceMessageId.slice(3)));
      if (!isPlainObject(entry)) return sessionRefusal('native-research-writer-unavailable');
      const conversationId = String(entry.conversationId),
        actualRequest = toolOriginalRequests.get(conversationId);
      const maps = tx.allSync<{ business_id: string }>(
        "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
        projectPath,
        conversationId,
      );
      if (!actualRequest || maps.length !== 1)
        return sessionRefusal('native-research-writer-unavailable');
      return {
        operation: {
          projectPath,
          sessionId: maps[0].business_id,
          originalRequestId: actualRequest,
        },
        occurrence: parseNativeLiveToolOccurrence({
          kind: 'live-tool',
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        }),
      };
    });
    const original = captureOriginalRequestBookend({
      ...owner.operation,
      toolOccurrence: owner.occurrence,
    });
    const episodeId = extractResearchWriterEpisodeId(call.args);
    const writer = { ...owner, original, ...(episodeId ? { episodeId } : {}), active: true };
    try {
      return await researchWriterScope.run(writer, execute);
    } finally {
      writer.active = false;
    }
  }

  // ── occurrence 源反查（提交事实，不是 watcher 时序）──

  const documentWorkIdentity = () => {
    const selected = options.resolveWorkIdentity?.();
    if (selected) return Object.freeze({ ...selected });
    const resolved = resolveProjectWorkIdentity(projectPath);
    if (!resolved.ok) throw new Error('native-document-work-unavailable');
    return Object.freeze({ ...resolved.identity });
  };
  const assertDocumentOwnerCurrent = (
    host: ProjectHostState,
    identity: ReturnType<typeof documentWorkIdentity>,
    renewLease = false,
  ) => {
    if (mutable.state !== host || host.closed) throw new Error('native-document-owner-unavailable');
    assertSafePath(projectPath);
    const current = documentWorkIdentity();
    if (current.workId !== identity.workId || current.registryId !== identity.registryId)
      throw new Error('native-document-work-changed');
    if (renewLease) host.runtime.owner.renew(host.runtime.adapter);
    withNativeReadonlySnapshot(projectPath, (tx) => {
      host.runtime.owner.guard(tx);
      const lease = tx.getSync<{ lease_expires_at_ms: number }>(
        'SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1',
      );
      if (!lease || lease.lease_expires_at_ms <= now())
        throw new Error('native-document-owner-lease-expired');
    });
  };
  const qualifyImageCaller = (caller: ImageOperationCaller) => {
    assertProject(caller.capture.projectPath);
    caller.capture.assertCurrent();
    caller.studio.assertCurrent();
    const identity = documentWorkIdentity();
    if (
      caller.studio.novelId !== identity.workId ||
      caller.studio.registryId !== identity.registryId
    ) {
      throw new Error('image-operation-caller-project-mismatch');
    }
    return identity;
  };
  const qualifyImageOwner = (held: ProjectHostState, caller: ImageOperationCaller) => {
    const identity = qualifyImageCaller(caller);
    const assertHeld = () => {
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity);
    };
    assertHeld();
    return { identity, assertHeld };
  };

  const assertDocumentIntakeOpen = () => {
    if (mutable.documentParserIntakeClosed || mutable.closing || mutable.restoreOwner)
      throw new Error('native-document-intake-closed');
    assertProjectRestoreAdmissionOpen(projectPath);
  };
  const registerDocumentParser = (assertAdmission?: () => void): Promise<void> => {
    if (mutable.documentParserIntakeClosed || mutable.closing || mutable.restoreOwner)
      return Promise.reject(new Error('native-document-intake-closed'));
    if (mutable.documentParserOpening) return mutable.documentParserOpening;
    try {
      assertDocumentIntakeOpen();
      mutable.documentParserOpening = withDocumentParseNativeOwnerOpening(() =>
        (async () => {
          const host = await ensureHost(),
            identity = documentWorkIdentity();
          const artifactRoot = join(
            projectPath,
            WORKSPACE_DIRECTORY_NAME,
            'runtime',
            'parser-artifacts',
          );
          const assertCurrent = () => {
            assertDocumentOwnerCurrent(host, identity);
            assertWithinProject(projectPath, artifactRoot);
          };
          assertAdmission?.();
          assertDocumentIntakeOpen();
          assertWithinProject(projectPath, artifactRoot);
          if (assertAdmission) assertDocumentOwnerCurrent(host, identity, true);
          assertDocumentIntakeOpen();
          assertCurrent();
          if (mutable.documentParserRegistration) {
            mutable.documentParserAssertCurrent!();
            return;
          }
          const service = await import('../../../research/documentParseService');
          assertAdmission?.();
          assertDocumentIntakeOpen();
          assertCurrent();
          mutable.documentParserRegistration = service.registerDocumentParseNativeOwner({
            runtime: host.runtime,
            namespace: {
              kind: 'project',
              projectPath,
              workId: identity.workId,
              registryId: identity.registryId,
            },
            artifactRoot,
            assertCurrent,
          });
          mutable.documentParserAssertCurrent = assertCurrent;
          mutable.documentParserReadAdmission = () => {
            assertWithinProject(projectPath, artifactRoot);
            assertDocumentOwnerCurrent(host, identity, true);
            assertCurrent();
            return assertCurrent;
          };
        })().finally(() => {
          mutable.documentParserOpening = undefined;
        }),
      );
      return mutable.documentParserOpening;
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const drainDocumentParser = async () => {
    mutable.documentParserIntakeClosed = true;
    // A late import must recheck intake. Its original caller still receives any
    // registration refusal; it cannot install after this drain has captured it.
    if (mutable.documentParserOpening) await Promise.allSettled([mutable.documentParserOpening]);
    mutable.documentParserRegistration?.sealIntake();
    mutable.documentParserRegistration?.stopWaiting();
    await mutable.documentParserRegistration?.drain();
  };
  const admitDocumentParserStateRead = (assertAdmission: () => void): (() => void) | undefined => {
    assertAdmission();
    assertDocumentIntakeOpen();
    const assertCurrent = mutable.documentParserReadAdmission?.();
    assertAdmission();
    assertDocumentIntakeOpen();
    return assertCurrent;
  };
  const getDocumentParseIndexResources = (
    namespace: DocumentParseOriginal['namespace'],
  ): DocumentParseIndexResources => {
    assertDocumentIntakeOpen();
    if (namespace.kind !== 'project') throw new Error('native-document-project-owner-required');
    assertProject(namespace.projectPath);
    const registration = mutable.documentParserRegistration;
    if (!registration) throw new Error('native-document-owner-unavailable');
    mutable.documentParserAssertCurrent!();
    const resources = getRegisteredDocumentParseIndexResources(namespace);
    if (
      resources.documentParseIndexRead !== registration.documentParseIndexRead ||
      resources.indexDocumentParseArtifact !== registration.indexDocumentParseArtifact
    )
      throw new Error('native-document-owner-changed');
    return resources;
  };
  const documentParseIndexRead: DocumentParseIndexRead = async (locator) => {
    assertDocumentIntakeOpen();
    const registration = mutable.documentParserRegistration;
    if (!registration) throw new Error('native-document-owner-unavailable');
    mutable.documentParserAssertCurrent!();
    // The same Task10 registration owns this read flight and its drain. Accepted
    // reads retain that owner's currentness during close, rather than consulting
    // the new-intake flag again after their await.
    return registration.documentParseIndexRead(locator);
  };

  const resolveSourceOccurrence = async (
    host: ProjectHostState,
    conversationId: string,
    toolTaskId: string,
    callId: string,
    toolName: string,
  ): Promise<{
    sourceMessageId: string;
    callIndex: number;
    hasVisibleText: boolean;
    fact: NativeToolSourceFact;
  }> => {
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', Number(toolTaskId))
          ?.record ?? '',
      );
      if (
        task.kind !== 'pi.tool' ||
        String(task.conversationId) !== conversationId ||
        task.input?.callId !== callId ||
        !Number.isSafeInteger(task.input?.assistant)
      )
        throw new Error('native-tool-source-task-mismatch');
      const entry = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          task.input.assistant,
        )?.record ?? '',
      );
      const message = entry.model?.[0] as AssistantMessage | undefined;
      if (
        entry.kind !== 'pi.assistant' ||
        String(entry.conversationId) !== conversationId ||
        entry.byTaskId !== task.owner ||
        message?.role !== 'assistant'
      )
        throw new Error('native-tool-source-assistant-mismatch');
      const calls = message.content.filter((part) => part.type === 'toolCall');
      const index = calls.findIndex((call) => call.id === callId && call.name === toolName);
      if (index < 0 || calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        throw new Error('native-tool-source-call-mismatch');
      const hasVisibleText = message.content.some(
        (part) =>
          part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
      );
      const resolved = {
        sourceMessageId: `pi@${entry.id}`,
        callIndex: index,
        hasVisibleText,
        fact: Object.freeze({
          toolTaskId,
          assistantEntryId: String(entry.id),
          generationTaskId: String(task.owner),
        }),
      };
      let perConversation = host.occurrenceByCall.get(conversationId);
      if (perConversation === undefined) {
        perConversation = new Map();
        host.occurrenceByCall.set(conversationId, perConversation);
      }
      perConversation.set(toolTaskId, resolved);
      return resolved;
    });
  };

  // ── 工具注册（closure.agent-tools 并集；per-conversation 精确选择）──

  const nativeAuthorMappingInTx = (tx: BetterSqliteTransactionContext, conversationId: string) => {
    const rows = tx.allSync<{ business_id: string; parent_business_id: string | null }>(
      `SELECT business_id, parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ? AND map_kind IN ('session', 'child', 'oneshot')`,
      projectPath,
      conversationId,
    );
    if (rows.length !== 1) throw new Error('native-author-producer-map-unavailable');
    const producerSessionId = rows[0].business_id;
    let row = rows[0];
    const seen = new Set<string>();
    while (row.parent_business_id !== null) {
      if (seen.has(row.business_id) || seen.size >= 64)
        throw new Error('native-author-owner-lineage-unsupported');
      seen.add(row.business_id);
      const parents = tx.allSync<typeof row>(
        `SELECT business_id, parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot')`,
        projectPath,
        row.parent_business_id,
      );
      if (parents.length !== 1) throw new Error('native-author-owner-map-unavailable');
      row = parents[0];
    }
    return { producerSessionId, ownerSessionId: row.business_id };
  };

  const qualifyNativeAuthorSourceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    source: NativeAuthorToolSourceRef,
    publication?: { proposalId: string; version: number; manifestHash: string },
  ): void => {
    if (source.projectPath !== projectPath) throw new Error('native-author-cross-project');
    const mapping = nativeAuthorMappingInTx(tx, source.conversationId);
    if (
      mapping.producerSessionId !== source.producerSessionId ||
      mapping.ownerSessionId !== source.ownerSessionId
    )
      throw new Error('native-author-owner-producer-mismatch');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      source.conversationId,
      source.originalRequestId,
    );
    const binding = JSON.parse(row?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    if (canonicalJsonHash(binding as Json) !== source.originalBindingHash)
      throw new Error('native-author-original-binding-mismatch');
    const controls = JSON.parse(
      binding.authority?.revisions?.['closure.turn-controls'] ?? '',
    ) as NativeTurnControls;
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: source.producerSessionId,
      originalRequestId: source.originalRequestId,
      expectedConversationId: source.conversationId,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      configuredRoleWitness: true,
      ...(source.planId === undefined ? {} : { planId: source.planId }),
      ...(publication === undefined
        ? { toolOccurrence: source.occurrence, nativeAuthorParamsHash: source.paramsHash }
        : { acceptedToolSource: source }),
    });
    const producer = witness.liveProducer;
    if (
      !producer ||
      producer.taskId !== source.taskId ||
      producer.toolTaskId !== source.toolTaskId ||
      producer.submissionId !== source.submissionId ||
      producer.paramsHash !== source.paramsHash ||
      producer.callArgumentsHash !== source.callArgumentsHash
    )
      throw new Error('native-author-producer-identity-mismatch');
    if (publication === undefined) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', source.taskId)
          ?.record ?? '',
      );
      if (
        canonicalJsonHash(task.memos?.[PREPARATION_ORIGIN_MEMO] as Json) !==
        canonicalJsonHash(source.preparedOrigin as unknown as Json)
      )
        throw new Error('native-author-prepared-origin-mismatch');
    }
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id = ?',
        source.submissionId,
      )?.record ?? '',
    );
    if (submission.entry !== source.inputEntryId)
      throw new Error('native-author-original-input-mismatch');
    if (publication !== undefined) {
      const tool = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', source.toolTaskId)
          ?.record ?? '',
      );
      const result = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          tool.state.outcome.result.entryId,
        )?.record ?? '',
      );
      const details = result.model[0].details;
      if (
        !isPlainObject(details) ||
        nativeEnvelopeHash(details) !== source.resultHash ||
        !isPlainObject(details.authorProposal) ||
        details.authorProposal.proposalId !== publication.proposalId ||
        details.authorProposal.version !== publication.version ||
        details.authorProposal.manifestHash !== publication.manifestHash
      )
        throw new Error('native-author-publication-mismatch');
    }
  };

  const stageNativeToolProposal = async (
    host: ProjectHostState,
    conversationId: string,
    call: PiNativeToolCall,
    originalResult: PiNativeToolExecutionResult,
    basis: Record<string, unknown>,
  ): Promise<PiNativeToolExecutionResult> =>
    withProjectLock(projectPath, async () => {
      const lane = authorApplicationLaneFor(projectPath);
      if (!lane) throw new Error('native-author-lane-unavailable');
      let metadata = originalResult.metadata;
      const settingTarget = nativeSettingTarget(metadata, projectPath);
      const profileTarget = nativeProfileTarget(metadata);
      if (
        profileTarget?.targetKind === 'author-profile-note' &&
        !nativeProfileCallMatches(profileTarget.note, call)
      )
        throw new Error('native-author-profile-producer-mismatch');
      if (profileTarget && nativeFieldEnvelopes(metadata).length)
        throw new Error('native-author-mixed-profile-envelope-unsupported');
      if (settingTarget && nativeFieldEnvelopes(metadata).length)
        throw new Error('native-author-mixed-setting-envelope-unsupported');
      let targets = settingTarget
        ? [settingTarget]
        : profileTarget
          ? [profileTarget]
          : nativeTargetsOf(nativeFieldEnvelopes(metadata), basis);
      const originalRequestId = toolOriginalRequests.get(conversationId);
      if (!originalRequestId) throw new Error('native-author-original-request-unavailable');
      const source = await host.runtime.adapter.transactionSyncQueued(
        (tx): NativeAuthorToolSourceRef => {
          const mapping = nativeAuthorMappingInTx(tx, conversationId);
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
            conversationId,
            originalRequestId,
          );
          const binding = JSON.parse(row?.binding_json ?? '') as {
            authority?: { revisions?: Record<string, string> };
          };
          const controls = JSON.parse(
            binding.authority?.revisions?.['closure.turn-controls'] ?? '',
          ) as NativeTurnControls;
          const occurrence = parseNativeLiveToolOccurrence({
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          });
          const witness = readOneShotOriginInTx(host, tx, {
            sessionId: mapping.producerSessionId,
            originalRequestId,
            modelRef: controls.modelRef,
            fallbacks: controls.fallbacks,
            thinkingLevel: originalThinkingControl(controls),
            generation: controls.generation ?? undefined,
            toolOccurrence: occurrence,
            configuredRoleWitness: true,
            nativeAuthorParamsHash: canonicalJsonHash(call.args as Json),
          });
          const producer = witness.liveProducer;
          if (
            !producer?.paramsHash ||
            !producer.callArgumentsHash ||
            producer.paramsHash !== canonicalJsonHash(call.args as Json)
          )
            throw new Error('native-author-tool-arguments-mismatch');
          const submission = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id = ?',
              producer.submissionId,
            )?.record ?? '',
          );
          return {
            kind: 'native-tool',
            projectPath,
            ...mapping,
            conversationId,
            originalRequestId,
            ...(witness.block.source === 'ordinary-run-plan'
              ? { planId: witness.block.sourceRef }
              : {}),
            submissionId: producer.submissionId,
            inputEntryId: submission.entry,
            taskId: producer.taskId,
            toolTaskId: producer.toolTaskId,
            preparedOrigin: JSON.parse(
              JSON.stringify(
                JSON.parse(
                  tx.getSync<{ record: string }>(
                    'SELECT record FROM tasks WHERE id = ?',
                    producer.taskId,
                  )?.record ?? '',
                ).memos[PREPARATION_ORIGIN_MEMO],
              ),
            ),
            occurrence,
            originalBindingHash: canonicalJsonHash(binding as Json),
            paramsHash: producer.paramsHash,
            callArgumentsHash: producer.callArgumentsHash,
            resultHash: nativeEnvelopeHash(metadata),
          };
        },
      );
      const pending = await lane.sessionPending(projectPath, source.ownerSessionId);
      if (pending.status !== 'accepted') throw new Error(pending.reason);
      const related = pending.candidates.filter(
        (candidate) =>
          !profileTarget &&
          candidate.proposal.targets.some((target) =>
            targets.some(
              (next) => target.targetKind === next.targetKind && target.targetId === next.targetId,
            ),
          ) &&
          candidate.proposal.sourceRefs.some(
            (ref) =>
              ref.kind === 'native-tool' &&
              ref.conversationId === source.conversationId &&
              ref.originalRequestId === source.originalRequestId,
          ),
      );
      if (
        related.length > 1 ||
        related.some((candidate) => candidate.targets.some((target) => target.state !== 'pending'))
      )
        throw new Error(
          'native-author-competing-continuation: settle the exact outstanding candidate; propose all desired unapplied cards in one complete ordered proposal',
        );
      const previous = related[0];
      if (settingTarget && previous)
        throw new Error(
          'native-author-setting-competing-proposal: decide the outstanding file proposal before requesting another',
        );
      if (previous) {
        const prior = nativeToolSourceOf(previous.proposal.sourceRefs)!;
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          qualifyNativeAuthorSourceInTx(host, tx, prior, {
            proposalId: previous.proposal.proposalId,
            version: prior.publicationVersion!,
            manifestHash:
              tx.getSync<{ manifest_hash: string }>(
                'SELECT manifest_hash FROM closure_research_author_proposals WHERE project_path = ? AND proposal_id = ? AND version = ?',
                projectPath,
                previous.proposal.proposalId,
                prior.publicationVersion ?? 0,
              )?.manifest_hash ?? '',
          });
          const records = tx.allSync<{ record: string }>(
            `SELECT record FROM entries WHERE conversation_id = ? AND id >= ? AND id <= ? LIMIT 513`,
            Number(conversationId),
            source.inputEntryId,
            Number(source.occurrence.sourceMessageId.slice(3)),
          );
          if (
            records.length > 512 ||
            records.some((row) => {
              const entry = JSON.parse(row.record);
              return entry.kind === 'pi.user' && entry.id !== source.inputEntryId;
            })
          )
            throw new Error('native-author-continuation-history-unsupported');
          const tool = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id = ?',
              prior.toolTaskId,
            )?.record ?? '',
          );
          if (
            tool.state.outcome.result.entryId >= Number(source.occurrence.sourceMessageId.slice(3))
          )
            throw new Error('native-author-continuation-not-causal');
        });
        if (
          call.toolName === 'asset_cards_update' &&
          isPlainObject(call.args) &&
          Array.isArray(call.args.actions)
        ) {
          const priorTarget = previous.proposal.targets.find(
            (target) => target.targetId === 'asset_cards',
          );
          if (
            !priorTarget ||
            priorTarget.targetKind !== 'creative-field' ||
            priorTarget.ops.length !== 1 ||
            priorTarget.ops[0].action !== 'set' ||
            !isPlainObject(metadata) ||
            metadata.field !== 'asset_cards' ||
            metadata.action !== 'set'
          )
            throw new Error('native-author-asset-continuation-unsupported');
          const cards = assetCardsSchema.parse(priorTarget.ops[0].data);
          const actions = call.args.actions.map((action) => assetCardActionSchema.parse(action));
          const complete = assetCardsSchema.parse(metadata.data);
          const completeIds = new Set(complete.map((card) => card.id));
          const replacesCompleteCandidate = cards.every((card) => completeIds.has(card.id));
          const available = new Set(cards.map((card) => card.id));
          for (const action of actions) {
            if (action.op === 'add_card') {
              if (available.has(action.card.id) && !replacesCompleteCandidate)
                throw new Error(
                  'native-author-asset-continuation-duplicate: propose all desired unapplied cards in one complete ordered proposal',
                );
              available.add(action.card.id);
            } else if (action.op === 'update_card' && !available.has(action.cardId))
              throw new Error('native-author-asset-continuation-target-missing');
            else if (action.op === 'remove_card') available.delete(action.cardId);
          }
          metadata = {
            ...metadata,
            data: replacesCompleteCandidate
              ? complete
              : assetCardsSchema.parse(applyAssetCardActions(cards, actions)),
          };
          targets = nativeTargetsOf(nativeFieldEnvelopes(metadata), basis);
        }
        for (const target of targets) {
          const old = previous.proposal.targets.find((entry) => entry.targetId === target.targetId);
          if (
            old &&
            canonicalJsonHash(old.baseline as unknown as Json) !==
              canonicalJsonHash(target.baseline as unknown as Json)
          )
            throw new Error('native-author-continuation-baseline-mismatch');
        }
        const revised = new Map<string, AuthorApplyTarget>(
          previous.proposal.targets.map((target) => [target.targetId, target]),
        );
        for (const target of targets) {
          const old = revised.get(target.targetId);
          if (
            target.targetId === 'world_setting' &&
            call.toolName === 'genre_contract_update' &&
            isPlainObject(call.args) &&
            call.args.world_constitution !== undefined &&
            old
          ) {
            if (
              old.targetKind !== 'creative-field' ||
              target.targetKind !== 'creative-field' ||
              old.ops.length !== 1 ||
              target.ops.length !== 1 ||
              old.ops[0].action !== 'set' ||
              target.ops[0].action !== 'set' ||
              !isPlainObject(old.ops[0].data) ||
              !isPlainObject(target.ops[0].data) ||
              !Array.isArray(target.ops[0].data.world_constitution) ||
              canonicalJsonHash(target.ops[0].data.world_constitution as Json) !==
                canonicalJsonHash(call.args.world_constitution as Json)
            ) {
              throw new Error('native-author-world-constitution-continuation-unsupported');
            }
            revised.set(target.targetId, {
              ...target,
              ops: [
                {
                  action: 'set',
                  data: {
                    ...old.ops[0].data,
                    world_constitution: target.ops[0].data.world_constitution,
                  },
                },
              ],
            });
          } else revised.set(target.targetId, target);
        }
        targets = [...revised.values()];
      }
      const fresh = loadProject(projectPath);
      if (fresh === null) throw new Error('native-author-current-baseline-unavailable');
      const checkTargets = settingTarget
        ? [nativeSettingTarget(metadata, projectPath)!]
        : profileTarget
          ? [nativeProfileTarget(metadata)!]
          : nativeTargetsOf(
              targets.flatMap((target) =>
                target.targetKind === 'creative-field'
                  ? target.ops.map((op) => ({ field: target.targetId, ...op }))
                  : nativeFieldEnvelopes(metadata).filter((env) => env.field === target.targetId),
              ),
              fresh as unknown as Record<string, unknown>,
            );
      if (
        targets.some(
          (target) =>
            canonicalJsonHash(target.baseline as unknown as Json) !==
            canonicalJsonHash(
              checkTargets.find((current) => current.targetId === target.targetId)
                ?.baseline as unknown as Json,
            ),
        )
      )
        throw new Error('native-author-producer-baseline-changed');
      const staged = await lane.stageNative({
        projectPath,
        payload: {
          proposalKind: NATIVE_AUTHOR_PROPOSAL_KIND,
          ...(previous
            ? {
                proposalId: previous.proposal.proposalId,
                parent: {
                  version: previous.proposal.version,
                  manifestHash: previous.proposal.manifestHash,
                  reason: 'native-continuation' as const,
                },
              }
            : {}),
          ...(previous
            ? {
                draftChoices: {
                  parentVersion: previous.proposal.version,
                  selectedTargetIds: targets
                    .filter(
                      (target) =>
                        previous.targets.find((old) => old.targetId === target.targetId)
                          ?.selected ?? true,
                    )
                    .map((target) => target.targetId)
                    .sort(),
                },
              }
            : {}),
          sourceRefs: [
            ...(previous?.proposal.sourceRefs ?? []),
            { ...source, resultHash: nativeEnvelopeHash(metadata) },
          ],
          targets,
          summaryText: originalResult.output,
          generatedBy: call.toolName,
        },
      });
      if (staged.status !== 'accepted') throw new Error(staged.reason);
      return {
        ...originalResult,
        metadata: {
          ...metadata,
          authorProposal: {
            proposalId: staged.proposalId,
            version: staged.version,
            manifestHash: staged.manifestHash,
          },
        },
      };
    });

  // AgentChange.tools 收 ToolRegistration[]（applyAgentChange 只取 .name 折成
  // AgentState.tools 的字符串过滤表——agent.js names()），因此选择集也用完整
  // registration 对象表达，不伪造字符串捷径。
  const buildToolRegistration = (
    host: ProjectHostState,
    spec: PiNativeToolSpec,
  ): ToolRegistration => ({
    name: spec.id,
    description: spec.description,
    // typebox TSchema 是空接口形状：plain JSON Schema 对象直接可赋值（D1 先例）。
    parameters: spec.parametersJson as ToolRegistration['parameters'],
    // agent 管线内自有 occurrence/receipt/unknown 语义：native 重放不得自动重执行
    // 真实效果（MR-1 gateway 才是 effect 权威），保守 unsafe。
    replay: 'unsafe',
    execute: async (args, api) => {
      const conversationId = String(api.conversationId);
      const taskRow = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM tasks WHERE id=?',
        Number(api.taskId),
      );
      const toolTask = taskRow ? JSON.parse(taskRow.record) : undefined;
      const parentRow =
        toolTask?.owner === undefined
          ? undefined
          : await host.runtime.adapter.get<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              Number(toolTask.owner),
            );
      const replan = parentRow
        ? JSON.parse(parentRow.record).memos?.['closure.workbench-replan']
        : undefined;
      if (replan?.version === 1 && Array.isArray(replan.inputs) && replan.inputs.length > 0) {
        return {
          output: [
            {
              type: 'text',
              text: 'Error: new author input arrived before this tool batch was issued; no tool executed. Replan with the queued input.',
            },
          ],
          isError: true,
        };
      }
      const execute = host.toolExecute.get(conversationId);
      if (execute === undefined) {
        // pi-durable 1.3.0：ToolExecutionResult 的模型通道字段由 content 改名
        // output（appendToolResult 读 result.output）——1.0.0 形状的 content 键被
        // 静默丢弃，tool 事件投影出空串。
        return {
          output: [{ type: 'text', text: 'pi host: no tool executor bound for this conversation' }],
          isError: true,
        };
      }
      const occurrence = await resolveSourceOccurrence(
        host,
        conversationId,
        String(api.taskId),
        api.callId,
        spec.id,
      );
      const call: PiNativeToolCall = {
        ...(externalTurns.get(conversationId)
          ? { abort: externalTurns.get(conversationId)!.signal }
          : {}),
        callId: api.callId,
        sourceMessageId: occurrence.sourceMessageId,
        callIndex: occurrence.callIndex,
        toolName: spec.id,
        args,
      };
      let result: PiNativeToolExecutionResult;
      let modelImages: ReturnType<typeof encodeNativeImageReference>[] = [];
      const isAtlasBootstrapCall =
        spec.id === 'atlas_operation' && isAtlasBootstrapOperationInput(args);
      try {
        const external = externalTurns.get(conversationId);
        if (external) await external.assertToolConsent(call, spec, occurrence.fact);
        // The accepted document basis is captured before the producer runs, then compared under the same project lock.
        const basis =
          options.authorApplication === undefined
            ? undefined
            : await withProjectLock(projectPath, async () => {
                const doc = loadProject(projectPath);
                return doc === null
                  ? undefined
                  : (JSON.parse(JSON.stringify(doc)) as Record<string, unknown>);
              });
        const isDualModeProposalTool =
          options.authorApplication !== undefined &&
          'genre_contract_update asset_cards_update setting_md_update story_decisions_update outline_update scene_graph_update overview_update creative_brief_update creative_preferences_update growth_curve_update pacing_curve_update episode_outlines_update promise_ledger_update arc_ledger_update info_release_map_update emotion_curve_update story_sync_apply'
            .split(' ')
            .includes(spec.id) &&
          !(isPlainObject(args) && args.autoApply === true);
        const shouldUseOperationTool =
          (NATIVE_CHAPTER_SOURCE_TOOL_IDS.includes(spec.id) ||
            spec.id === 'chapter_read' ||
            isSingleChapterFullTextReadCall(spec.id, args)) &&
          (!isDualModeProposalTool ||
            (await host.runtime.adapter.transactionSyncQueued((tx) => {
              const wb = host.runtime.authority.readWorkbenchInTx(tx, conversationId);
              if (wb?.state === 'execution' && wb.grant && wb.grant.revokedAtMs === undefined)
                return true;
              const reqId = toolOriginalRequests.get(conversationId);
              if (reqId === undefined) return false;
              const row = tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                conversationId,
                reqId,
              );
              const revisions = row
                ? (
                    JSON.parse(row.binding_json) as {
                      authority?: { revisions?: Record<string, string> };
                    }
                  ).authority?.revisions
                : undefined;
              return revisions?.[OPERATION_ORIGIN_REVISION] !== undefined;
            })));
        if ((spec.id === 'atlas_edit' || spec.id === 'atlas_operation') && !isAtlasBootstrapCall) {
          result = await ((await hasCurrentAtlasStep(host, conversationId, call))
            ? runAtlasOperationTool(host, conversationId, call, spec)
            : runAtlasAuthoringStep(host, conversationId, call, spec));
        } else if (shouldUseOperationTool) {
          const requestId = toolOriginalRequests.get(conversationId);
          if (requestId === undefined)
            return sessionRefusal('native-operation-tool-original-request-unavailable');
          const occurrence = parseNativeLiveToolOccurrence({
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          });
          const grant = await host.runtime.adapter.transactionSyncQueued((tx) => {
            const row = tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              conversationId,
              requestId,
            );
            const binding = JSON.parse(row?.binding_json ?? '') as {
              authority?: { revisions?: Record<string, string> };
            };
            const revisions = binding.authority?.revisions;
            if (revisions === undefined)
              return sessionRefusal('native-operation-tool-original-binding-unavailable');
            if (revisions[ATLAS_SYNC_RECIPE_REVISION] !== undefined) {
              const recipe = JSON.parse(revisions[ATLAS_SYNC_RECIPE_REVISION]);
              if (!isValidAtlasSyncChapterReadCall(spec.id, args, recipe.coverage.members))
                return sessionRefusal('native-atlas-sync-read-member-required');
            }
            if (revisions[OPERATION_REVISION] !== undefined) {
              const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
              if (snapshot.originalRequestId !== requestId)
                return sessionRefusal('native-operation-tool-local-original-mismatch');
              return {
                operation: {
                  projectPath,
                  sessionId: snapshot.sessionId,
                  originalRequestId: snapshot.originalRequestId,
                },
                role: snapshot.rootRole,
                rootToolOccurrence: occurrence,
              };
            }
            if (revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
              const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin;
              if (origin.kind === 'discussion') {
                if (!isChapterReadToolId(spec.id))
                  return sessionRefusal('workbench-discussion-readonly-source-required');
                late.discussionPlans.qualify(tx, origin);
                return {
                  operation: origin.operation,
                  role: origin.role,
                  rootToolOccurrence: origin.toolOccurrence,
                  discussionOrigin: origin,
                };
              }
              if (origin.kind !== 'operation')
                return sessionRefusal('native-operation-tool-original-role-unsupported');
              return {
                operation: origin.operation,
                role: origin.role,
                rootToolOccurrence: origin.toolOccurrence,
              };
            }
            return sessionRefusal('native-operation-tool-original-operation-unavailable');
          });
          result = await runOperationTool(
            host,
            {
              ...grant,
              conversationId,
              requestId,
              toolOccurrence: occurrence,
              invocationKey: `${call.sourceMessageId}:${call.callIndex}:${call.callId}`,
              toolId: spec.id,
              params: args,
            },
            async (nativeOccurrence) =>
              execute({ ...call, args: structuredClone(args), nativeOccurrence }),
          );
        } else {
          assertPlanTurnCurrent(
            host.runtime.services.chatgptPlanTurnFor(conversationId) ??
              currentChatgptPlanTurn(conversationId),
          );
          const file = isPlainObject(args)
            ? resolvePdfToolTargetArg(spec.id, args, coerceParseDocParams)
            : undefined;
          const relativePath =
            file === undefined
              ? undefined
              : relative(projectPath, resolve(projectPath, file)).replace(/\\/g, '/');
          if (relativePath?.toLowerCase().endsWith('.pdf')) {
            assertDocumentIntakeOpen();
            assertWithinProject(projectPath, resolve(projectPath, relativePath));
            const identity = documentWorkIdentity();
            const requestId = toolOriginalRequests.get(conversationId);
            const mapping = await host.runtime.adapter.transactionSyncQueued((tx) =>
              tx.allSync<{ business_id: string }>(
                "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot')",
                projectPath,
                conversationId,
              ),
            );
            if (!requestId || mapping.length !== 1)
              throw new Error('native-inbox-context-unavailable');
            const original = captureOriginalRequestBookend({
              projectPath,
              sessionId: mapping[0].business_id,
              originalRequestId: requestId,
              actor,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            });
            const document = await withNativeInboxDocumentContext(
              {
                kind: 'native-inbox',
                projectPath,
                work: identity,
                original: original.original,
                assertCurrent: () => {
                  assertDocumentOwnerCurrent(host, identity);
                  original.assertCurrent();
                },
              },
              () => execute({ ...call, args: structuredClone(args) }),
            );
            result = document.result;
            documentToolDeliveries.set(String(api.taskId), document.delivery);
          } else if (spec.id === 'write_chapter')
            result = await runResearchWriter(host, call, () =>
              execute({ ...call, args: structuredClone(args) }),
            );
          else if (spec.id === 'present_result' && !external && !occurrence.hasVisibleText) {
            result = {
              output:
                'Error: present_result 调用被拒绝——本条消息未包含任何呈现给用户的回复正文（消息文本为空，思考过程对用户不可见）。请直接将你要呈现给用户的完整回复文字作为消息正文输出，并在同一条消息中调用 present_result 收尾。',
              isError: true,
            };
          } else
            result = await observeNativeResearchQuery(
              spec.id,
              args,
              () => execute({ ...call, args: structuredClone(args) }),
              call,
            );
          assertPlanTurnCurrent(
            host.runtime.services.chatgptPlanTurnFor(conversationId) ??
              currentChatgptPlanTurn(conversationId),
          );
        }
        if (
          result.isError !== true &&
          (nativeFieldEnvelopes(result.metadata).length > 0 ||
            nativeSettingEnvelope(result.metadata) ||
            nativeProfileEnvelope(result.metadata))
        ) {
          if (!basis) throw new Error('native-author-producer-baseline-unavailable');
          result = await stageNativeToolProposal(host, conversationId, call, result, basis);
        }
        if (result.modelImages !== undefined) {
          const originalRequestId = toolOriginalRequests.get(conversationId);
          const mappings = await host.runtime.adapter.all<{ business_id: string }>(
            'SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=?',
            projectPath,
            conversationId,
          );
          if (!originalRequestId || mappings.length !== 1)
            throw new Error('tool-image: original native binding unavailable');
          const references = qualifyToolImageReferences(
            projectPath,
            {
              sessionId: mappings[0].business_id,
              originalRequestId,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
            result.modelImages,
          );
          modelImages = references.map((reference) =>
            encodeNativeImageReference(reference, projectPath, mappings[0].business_id, {
              originalRequestId,
              toolOccurrence: result.modelImages!.toolOccurrence,
            }),
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result =
          (spec.id === 'atlas_edit' || spec.id === 'atlas_operation') && !isAtlasBootstrapCall
            ? await recoverAtlasPublicToolFailure(host, conversationId, call, error)
            : { output: `tool execution failed: ${message}`, isError: true };
      }
      if (spec.id === 'setting_md_update' || spec.id === 'save_craft_doc') {
        const pending = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const operation = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            conversationId,
            toolOriginalRequests.get(conversationId) ?? '',
          );
          const frozen =
            operation &&
            JSON.parse(operation.binding_json)?.authority?.revisions?.[OPERATION_REVISION];
          const snapshot =
            typeof frozen === 'string' ? parseNativeOperationSnapshot(frozen) : undefined;
          if (!snapshot?.enhancedGeneration) return false;
          const original = {
            projectPath,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          };
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          };
          return tx
            .allSync<{ capture_json: string }>(
              'SELECT capture_json FROM closure_pi_enhanced_summary_inputs WHERE operation_json=? AND occurrence_json=?',
              JSON.stringify(original),
              JSON.stringify(occurrence),
            )
            .some((row) => {
              const locator = JSON.parse(row.capture_json) as NativeEnhancedSummaryIntake;
              const capture = readNativeEnhancedSummaryIntake(tx, locator.ref),
                goal = readNativeEnhancedGoalState(tx, locator.ref)?.state;
              return !!capture && !!goal && !goal.completed;
            });
        });
        // The original file effect may already be confirmed. Stop the parent
        // at its existing author barrier while the same summary goal is paused.
        if (pending) result = { ...result, authorWaiting: true };
      }
      const external = externalTurns.get(conversationId);
      // No await separates this guard from the current synchronous external
      // reply staging. The native commit guard remains live after its promise.
      try {
        documentToolDeliveries.get(String(api.taskId))?.assertCurrent();
        if (external) await external.acceptToolResult(call, result, spec);
      } catch (error) {
        if ((spec.id !== 'atlas_edit' && spec.id !== 'atlas_operation') || isAtlasBootstrapCall)
          throw error;
        result = await recoverAtlasPublicToolFailure(host, conversationId, call, error);
      }
      if (result.authorWaiting === true) {
        host.runtime.services.markAuthorWaiting(conversationId, `tool:${spec.id}`);
      }
      if (result.terminal === true) {
        host.anyTerminalRound.set(conversationId, true);
      }
      return {
        output: [{ type: 'text', text: result.output }, ...modelImages],
        ...(result.isError === true ? { isError: true } : {}),
        ...(result.metadata !== undefined ? { details: result.metadata as never } : {}),
        ...(result.terminal === true ? { control: { terminate: true } } : {}),
      };
    },
  });

  /**
   * MR-3 D3 mcp-entry：当前由 connected MCP extension 提供的工具名集（registry
   * 同名后写覆盖——这些名字的注册/派发归 MCP extension，agent-tools 不得再写
   * 同名注册遮蔽真实 stdio/http 派发；disconnect 后名字回到消费方 executeTool）。
   */
  const mcpResidentToolNames = (host: ProjectHostState): Set<string> => {
    const names = new Set<string>();
    if (host.mcpService === undefined) return names;
    for (const server of host.mcpService.listServers()) {
      if (!server.connected) continue;
      for (const entry of host.mcpService.listEntries(server.serverId)) {
        names.add(entry.providerSafeName);
      }
    }
    return names;
  };

  const mcpSelectionRevision = 'closure-mcp-selection-v1:';
  const nativeMcpCatalog = (host: ProjectHostState) => {
    const service = host.mcpService;
    return service
      ? service
          .listServers()
          .filter((server) => server.connected)
          .flatMap((server) => service.listEntries(server.serverId))
      : [];
  };
  const nativeMcpToolSpec = (
    entry: ReturnType<typeof nativeMcpCatalog>[number],
  ): PiNativeToolSpec => ({
    id: entry.providerSafeName,
    description: entry.description ?? entry.remoteName,
    parametersJson: structuredClone(entry.inputSchema) as Record<string, unknown>,
    manifestRevision:
      mcpSelectionRevision +
      nativeSourceHash({
        hostId: entry.hostId,
        catalogRevision: entry.catalogRevision,
        connectionGeneration: entry.connectionGeneration,
        inputFingerprint: entry.inputFingerprint,
      }),
  });
  const partitionNativeMcpTools = (
    host: ProjectHostState,
    candidates: readonly PiNativeToolSpec[],
  ) => {
    const catalog = nativeMcpCatalog(host);
    const remote: PiNativeToolSpec[] = [],
      local: PiNativeToolSpec[] = [];
    for (const spec of candidates) {
      if (!spec.manifestRevision?.startsWith(mcpSelectionRevision)) {
        local.push(spec);
        continue;
      }
      const matches = catalog.filter(
        (entry) =>
          entry.providerSafeName === spec.id &&
          JSON.stringify(nativeMcpToolSpec(entry)) === JSON.stringify(spec),
      );
      if (matches.length !== 1) throw new Error('native-enhanced-mcp-selection-not-current');
      remote.push(spec);
    }
    return { remote, local };
  };

  const qualifyWorkbenchToolInputs =
    (host: ProjectHostState, api: HookApi, context: Context, requestId: string) =>
    async (inputs: readonly number[], candidate?: unknown) =>
      host.runtime.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
          Number(api.taskId),
          Number(api.conversationId),
        );
        const task = row ? JSON.parse(row.record) : undefined;
        const memo = task?.memos?.[PREPARATION_ORIGIN_MEMO];
        const common = {
          conversationId: String(api.conversationId),
          taskId: String(api.taskId),
          originalRequestId: requestId,
          projectPath,
        };
        let origin =
          candidate === undefined && task?.state?.checkpoint?.phase === 'request'
            ? captureWorkbenchInputOrigin(tx, {
                ...common,
                memo,
                cutoff: task.state.checkpoint.cutoff,
              })
            : readWorkbenchInputOrigin(tx, { ...common, candidate });
        if (candidate === undefined && task?.state?.checkpoint?.phase !== 'request') {
          const rows = tx.allSync<{ outcome_json: string }>(
            "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status='settled' LIMIT 129",
            String(api.conversationId),
            String(api.taskId),
          );
          if (rows.length > 128) throw new Error('tool-refresh-preparation-window');
          const prepared = rows
            .map((row) =>
              readWorkbenchInputOrigin(tx, {
                ...common,
                candidate: JSON.parse(row.outcome_json)?.workbenchInputOrigin,
              }),
            )
            .filter((value) => value !== undefined);
          if (prepared.length === 1) origin = prepared[0];
        }
        if (
          !origin ||
          JSON.stringify(origin.inputs.map((item) => item.submissionId)) !== JSON.stringify(inputs)
        )
          throw new Error('tool-error-rounds:workbench-input-origin-unsupported');
        return origin;
      });

  const qualifyToolPolicyNaturalAnswer =
    (host: ProjectHostState, requestId: string) =>
    async (
      entry: import('@earendil-works/pi-durable').EntryRecord,
      task: import('@earendil-works/pi-durable').TaskRecord<JsonValue, JsonValue, JsonValue>,
    ) =>
      host.runtime.adapter.transactionSyncQueued((tx) => {
        const originalRow = tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(entry.conversationId),
          requestId,
        );
        const original = originalRow ? JSON.parse(originalRow.record) : undefined;
        if (original?.status === 'done' && original.answer === entry.id) {
          qualifyNativeOriginalAnswer({
            conversationId: String(entry.conversationId),
            originalRequestId: requestId,
            submission: original,
            answer: entry,
            task,
          });
          return true;
        }
        const rows = tx.allSync<{ outcome_json: string }>(
          "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status='settled' LIMIT 129",
          String(entry.conversationId),
          String(task.id),
        );
        if (rows.length > 128)
          throw new Error('tool-error-rounds:natural-answer-preparation-window');
        const origins = rows
          .map((row) =>
            readWorkbenchInputOrigin(tx, {
              conversationId: String(entry.conversationId),
              taskId: String(task.id),
              originalRequestId: requestId,
              projectPath,
              candidate: JSON.parse(row.outcome_json)?.workbenchInputOrigin,
            }),
          )
          .filter((value) => value !== undefined);
        if (origins.length !== 1) return false;
        for (const input of origins[0].inputs) {
          const row = tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE id=?',
            input.submissionId,
          );
          const submission = row ? JSON.parse(row.record) : undefined;
          if (submission?.entry !== input.entryId) return false;
          qualifyNativeOriginalAnswer({
            conversationId: String(entry.conversationId),
            originalRequestId: input.requestId,
            submission,
            answer: entry,
            task,
          });
        }
        return true;
      });

  const qualifyToolVisibility = async (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    api: HookApi,
    context: Context,
  ): Promise<void> => {
    const conversationId = String(api.conversationId);
    const [live, submission] = await Promise.all([
      api.snapshot(LiveDoc, visibility.conversation.id, context),
      host.runtime.storage.submissionByRequest(
        visibility.conversation.id,
        visibility.requestId,
        context,
      ),
    ]);
    if (
      String(visibility.conversation.id) !== conversationId ||
      live?.run?.taskId !== api.taskId ||
      submission?.type !== 'input' ||
      !['placed', 'done'].includes(submission.status)
    )
      throw new Error('tool-refresh-origin-unsupported');
    if (live.run.inputs.length !== 1 || live.run.inputs[0] !== submission.id) {
      await qualifyNativeToolInputScope({
        storage: host.runtime.storage,
        api,
        context,
        requestId: visibility.requestId,
        qualifyInputs: qualifyWorkbenchToolInputs(host, api, context, visibility.requestId),
      });
    } else if (submission.status !== 'placed') throw new Error('tool-refresh-origin-unsupported');
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    ) {
      throw new Error('tool-refresh-owner-unsupported');
    }
  };

  const assertToolVisibilityAuthority = (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
  ): void => {
    const conversationId = String(visibility.conversation.id);
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    ) {
      throw new Error('tool-refresh-owner-unsupported');
    }
    if (visibility.abort.aborted) throw new Error('tool-refresh-aborted');
    const facts = host.admittedFacts.get(conversationId);
    if (facts === undefined) throw new Error('tool-refresh-state-unsupported');
    const verdict = evaluateAdmittedTurnFacts({
      conversationId,
      facts,
      authority: host.runtime.authority,
      actor,
      projectPath,
    });
    if (!verdict.ok) throw new Error(verdict.reason);
  };

  const retainToolRefreshFailure = (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    error: unknown,
  ): void => {
    const conversationId = String(visibility.conversation.id);
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    )
      return;
    const message = error instanceof Error ? error.message : String(error);
    visibility.failure =
      message.startsWith('tool-refresh-') || message.startsWith('turn-')
        ? message
        : `tool-refresh-failed: ${message}`;
  };

  const refreshToolVisibility = async (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    api: HookApi,
    context: Context,
  ): Promise<void> => {
    const conversationId = String(api.conversationId);
    let qualified = false;
    try {
      await qualifyToolVisibility(host, visibility, api, context);
      qualified = true;
      assertToolVisibilityAuthority(host, visibility);
      if (visibility.preparedTask !== String(api.taskId))
        throw new Error('tool-refresh-owner-unsupported');
      if (visibility.failure !== undefined) throw new Error(visibility.failure);
      const selection = exactToolSubset(visibility.candidates, await visibility.resolveTools());
      assertToolVisibilityAuthority(host, visibility);
      await visibility.conversation.configure(
        { tools: selection.map((spec) => buildToolRegistration(host, spec)) },
        context,
      );
      assertToolVisibilityAuthority(host, visibility);
      visibility.selection = selection;
      await externalTurns.get(conversationId)?.refreshTools(selection);
      visibility.refreshedTask = String(api.taskId);
    } catch (error) {
      if (qualified) retainToolRefreshFailure(host, visibility, error);
      throw error;
    }
  };

  const ensureTools = (host: ProjectHostState, specs: readonly PiNativeToolSpec[]): void => {
    for (const spec of specs) {
      const installed = host.toolSpecs.get(spec.id);
      if (installed !== undefined && JSON.stringify(installed) !== JSON.stringify(spec)) {
        throw new Error(`tool-refresh-installed-definition-conflict: ${spec.id}`);
      }
    }
    for (const spec of specs) {
      if (host.toolSpecs.has(spec.id)) continue;
      host.toolSpecs.set(spec.id, spec);
    }
    const mcpResident = mcpResidentToolNames(host);
    // MR-5/MR-3 M5 P2：code_mode 与 MCP-resident 名同规则——codeMode extension
    // 已提供该名注册（host open 先装），agent-tools 后装不得 last-write-wins 覆盖
    // 真实 Worker/WASM 派发；configure 名字过滤仍照常含 input.tools 全集。
    if (host.codeModeInstalled) mcpResident.add(CODEMODE_TOOL_NAME);
    // 本 extension 只注册非 MCP-resident 名（configure 的名字过滤仍含全部 input.tools
    // ——MCP 名经 registry 里真实 extension 到达模型面）。
    const desiredSpecs = [...host.toolSpecs.values()].filter((spec) => !mcpResident.has(spec.id));
    const desiredKey = desiredSpecs.map((spec) => spec.id).join('\u0000');
    // 已安装且名集未变 → 原样保留（零回归）；未安装（含空 specs 首轮）也要装——
    // extension 现携带 afterResponse hook，marker 车道不依赖工具集非空。MCP
    // connect/disconnect 改变 resident 名集 → 重装（防同名遮蔽或注册缺口）。
    if (
      desiredKey === host.agentToolsNamesKey &&
      host.runtime.registry.snapshot().extension(AGENT_TOOLS_EXTENSION_NAME) !== undefined
    )
      return;
    host.agentToolsNamesKey = desiredKey;
    const registrations: ToolRegistration[] = desiredSpecs.map((spec) =>
      buildToolRegistration(host, spec),
    );
    // MR-3 D3：同一 extension 携带 pi.generation afterResponse hook（stop-marker 命中
    // 记账 + D3-B01 轮数计数）。缺省 selection 含全部 installed extensions（selectExtensions
    // 缺省路径），本 extension 已随工具注册安装 → hook 对所有会话生效；重装（replace by
    // name）恒重建 hooks。空 markers 会话记账 no-op（turnStopMarkers 未登记）。
    host.runtime.registry.install(
      defineExtension({
        name: AGENT_TOOLS_EXTENSION_NAME,
        tools: registrations,
        hooks: [
          {
            task: 'pi.generation',
            handlers: {
              beforeRequest: async (
                _request: Parameters<GenerationHooks['beforeRequest']>[0],
                api: HookApi,
                context: Context,
              ) => {
                const conversationId = String(api.conversationId);
                const errorPolicy = host.toolErrorPolicies.get(conversationId);
                try {
                  await operationBinders.get(conversationId)?.();
                  await sourceValidators.get(conversationId)?.();
                  const live = await api.snapshot(LiveDoc, api.conversationId, context);
                  const workbenchEntries: number[] = [];
                  for (const submissionId of live?.run?.taskId === api.taskId
                    ? live.run.inputs
                    : []) {
                    const submission = await host.runtime.storage.submission(submissionId, context);
                    if (submission?.type !== 'input' || submission.entry === undefined) continue;
                    const row = await host.runtime.adapter.get<{ record: string }>(
                      'SELECT record FROM entries WHERE id=?',
                      Number(submission.entry),
                    );
                    const entry = row ? JSON.parse(row.record) : undefined;
                    if (entry?.kind === WORKBENCH_INPUT_KIND) {
                      const supplement = workbenchMessageInputSchema.parse(entry.data);
                      if (
                        supplement.target.operation.projectPath !== projectPath ||
                        supplement.target.conversationId !== conversationId ||
                        supplement.target.operation.originalRequestId !==
                          toolOriginalRequests.get(conversationId)
                      )
                        throw new Error('workbench-input-stale-operation');
                      const owner = host.runtime.authority.adjudicateMirror(
                        'conversation',
                        conversationId,
                        {
                          actor,
                          expectedProjectPath: projectPath,
                          expectedInputRevision: supplement.target.inputRevision,
                        },
                      );
                      if (!owner.ok) throw new Error(`workbench-input-${owner.code}`);
                      const expected = entry.model?.[0];
                      if (
                        !expected ||
                        !_request.messages.some(
                          (message) => JSON.stringify(message) === JSON.stringify(expected),
                        )
                      )
                        throw new Error('workbench-input-not-in-prepared-request');
                      workbenchEntries.push(Number(submission.entry));
                    }
                  }
                  if (workbenchEntries.length) {
                    const conversation = await host.runtime.harness.conversation(
                      api.conversationId,
                      context,
                    );
                    if (!conversation) throw new Error('workbench-input-conversation-missing');
                    await conversation.submit(
                      {
                        type: 'write',
                        requestId: `workbench-admission:${api.taskId}`,
                        entry: {
                          kind: 'closure.workbench-admission',
                          data: { taskId: Number(api.taskId), entries: workbenchEntries },
                        },
                      },
                      context,
                    );
                  }
                  // Native CompactionTask remains the only producer. The ordinary request consumes its qualified view.
                  const taskRow = await host.runtime.adapter.get<{ record: string }>(
                    'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
                    Number(api.taskId),
                    Number(api.conversationId),
                  );
                  const task = JSON.parse(taskRow?.record ?? 'null');
                  const cutoff = task?.state?.checkpoint?.cutoff;
                  if (task?.kind !== 'pi.generation' || !Number.isSafeInteger(cutoff) || cutoff < 1)
                    throw new Error('native-enhanced-context-generation-cutoff-unavailable');
                  const conversation = await host.runtime.harness.conversation(
                    api.conversationId,
                    context,
                  );
                  if (!conversation)
                    throw new Error('native-enhanced-context-conversation-unavailable');
                  const nativeView = await conversation.context(context, { at: cutoff });
                  const service = await enhancedConversationService(host);
                  const visibilities = [];
                  for (const sourceConversation of new Set([
                    conversationId,
                    ...nativeView.entries.map((entry) => String(entry.conversationId)),
                  ]))
                    visibilities.push(await service.readConversationVisibility(sourceConversation));
                  _request = {
                    messages: projectNativeEnhancedRequest(
                      nativeView,
                      _request.messages,
                      visibilities,
                    ),
                  };
                  const checkpointModel = task?.state?.checkpoint?.model as
                    | { provider?: unknown; modelId?: unknown }
                    | undefined;
                  const admittedFacts = host.admittedFacts.get(conversationId);
                  const activeProvider =
                    typeof checkpointModel?.provider === 'string'
                      ? checkpointModel.provider
                      : admittedFacts?.providerId;
                  const activeModelId =
                    typeof checkpointModel?.modelId === 'string'
                      ? checkpointModel.modelId
                      : admittedFacts?.modelId;
                  const verifiedWindowTokens = resolveVerifiedContextWindowTokens({
                    gatewayModel: buildVerifiedGatewayModelInput(
                      host,
                      activeProvider,
                      activeModelId,
                    ),
                    planHardLimitsContextWindow:
                      currentChatgptPlanTurn(conversationId)?.registration.hardLimits
                        ?.contextWindow,
                    modelId: activeModelId,
                  });
                  const activeWindowTokens = verifiedWindowTokens ?? 128_000;
                  const systemPrefixItems: { label: string; content: string }[] = [];
                  for (let idx = 0; idx < _request.messages.length; idx += 1) {
                    const msg = _request.messages[idx] as
                      | { role?: unknown; content?: unknown }
                      | undefined;
                    if (msg?.role !== 'system') continue;
                    const text =
                      typeof msg.content === 'string'
                        ? msg.content
                        : Array.isArray(msg.content)
                          ? msg.content
                              .map((part) =>
                                part !== null &&
                                typeof part === 'object' &&
                                typeof (part as { text?: unknown }).text === 'string'
                                  ? (part as { text: string }).text
                                  : '',
                              )
                              .join('\n')
                          : '';
                    if (text.length > 0) {
                      systemPrefixItems.push({ label: `system:${idx}`, content: text });
                    }
                  }
                  let lcmView = await host.runtime.lcm?.assembleView(conversationId, {
                    limits: { maxTokens: activeWindowTokens },
                    cutoffEntryId: cutoff,
                    ...(systemPrefixItems.length > 0 ? { pinnedPrefix: systemPrefixItems } : {}),
                    overflowStrategy: 'trim-tool-results',
                  });
                  if (lcmView?.toolResultsFolded?.length) {
                    log(
                      `pi dialogue host: lcm folded ${lcmView.toolResultsFolded.length} oversized historical tool result(s) for ${conversationId} to stay within ${activeWindowTokens} tokens`,
                    );
                  }
                  for (const visibility of visibilities)
                    lcmView = projectNativeEnhancedLcm(lcmView, nativeView.entries, visibility);
                  _request = { messages: workbenchLcmMessages(_request.messages, lcmView, now()) };
                  for (const entryId of workbenchEntries) {
                    const row = await host.runtime.adapter.get<{ record: string }>(
                      'SELECT record FROM entries WHERE id=?',
                      entryId,
                    );
                    const expected = row ? JSON.parse(row.record).model?.[0] : undefined;
                    if (
                      !expected ||
                      !_request.messages.some(
                        (message) => JSON.stringify(message) === JSON.stringify(expected),
                      )
                    )
                      throw new Error('workbench-input-not-in-final-prepared-request');
                  }
                  let candidate: JsonValue;
                  if (
                    live?.run?.taskId === api.taskId &&
                    live.run.inputs.length === 1 &&
                    !workbenchEntries.length
                  ) {
                    const submission = await host.runtime.storage.submission(
                      live.run.inputs[0],
                      context,
                    );
                    if (
                      submission?.type !== 'input' ||
                      submission.status !== 'placed' ||
                      submission.conversationId !== api.conversationId ||
                      !submission.requestId ||
                      submission.entry === undefined
                    )
                      throw new Error('native-preparation-submission-unavailable');
                    candidate = {
                      version: 1,
                      conversationId: Number(api.conversationId),
                      taskId: Number(api.taskId),
                      submissionId: Number(submission.id),
                      requestId: submission.requestId,
                      inputEntryId: Number(submission.entry),
                    };
                  } else {
                    const authority = host.runtime.authority.adjudicateMirror(
                      'conversation',
                      conversationId,
                      { actor, expectedProjectPath: projectPath },
                    );
                    if (!authority.ok)
                      throw new Error(`native-preparation-generic-${authority.code}`);
                    candidate = JSON.parse(
                      JSON.stringify({
                        version: 1,
                        kind: 'generic',
                        conversationId: Number(api.conversationId),
                        taskId: Number(api.taskId),
                        inputs:
                          live?.run?.taskId === api.taskId ? live.run.inputs.map(Number) : null,
                        authority: authority.binding,
                      }),
                    ) as JsonValue;
                  }
                  const memo = await api.memo(PREPARATION_ORIGIN_MEMO, candidate, context);
                  if (JSON.stringify(memo) !== JSON.stringify(candidate))
                    throw new Error('native-preparation-origin-mismatch');
                  const preflightCheck = enhancedPreflightChecks.get(conversationId);
                  if (preflightCheck !== undefined) {
                    enhancedPreflightChecks.delete(conversationId);
                    await preflightCheck();
                  }
                  if (enhancedPreflightConversations.has(conversationId)) {
                    return { messages: _request.messages };
                  }
                  const externalOrigin = externalTurns.get(conversationId)?.originalAdmission();
                  if (
                    externalOrigin &&
                    externalOrigin.taskId !== String(api.taskId) &&
                    !(await externalTurns
                      .get(conversationId)
                      ?.isSupplementSuccessor(_request.messages))
                  ) {
                    const externalMemo = {
                      version: 1,
                      originalRequestId: toolOriginalRequests.get(conversationId)!,
                      ...externalOrigin,
                    };
                    const recorded = await api.memo(
                      'closure.external-invocation',
                      externalMemo,
                      context,
                    );
                    if (JSON.stringify(recorded) !== JSON.stringify(externalMemo))
                      throw new Error('cli-native-original-memo-mismatch');
                  }
                  if (errorPolicy !== undefined) {
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    if (errorPolicy.failure !== undefined) throw new Error(errorPolicy.failure);
                    await qualifyNativeToolErrorRequest({
                      storage: host.runtime.storage,
                      harness: host.runtime.harness,
                      api,
                      context,
                      requestId: errorPolicy.requestId,
                      previousRound: errorPolicy.rounds.at(-1),
                      qualifyInputs: qualifyWorkbenchToolInputs(
                        host,
                        api,
                        context,
                        errorPolicy.requestId,
                      ),
                    });
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    errorPolicy.preparedTask = String(api.taskId);
                  }
                  const finalizePreparedRequest = async () => {
                    const sessionRow = await host.runtime.adapter.get<{ business_id: string }>(
                      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='session'",
                      projectPath,
                      conversationId,
                    );
                    const businessSessionId = sessionRow?.business_id;
                    if (businessSessionId) {
                      const turnId = `${toolOriginalRequests.get(conversationId) ?? api.taskId}:step:${api.taskId}`;
                      try {
                        const steeredMsgs = await persistAndCollectMidRunSteering({
                          host,
                          conversation,
                          conversationId,
                          projectPath,
                          businessSessionId,
                          turnId,
                          cutoff,
                          context,
                          now,
                        });
                        if (steeredMsgs.length > 0)
                          _request = { messages: [..._request.messages, ...steeredMsgs] };
                      } catch (steerErr) {
                        log(
                          `pi dialogue host: mid-run steering persistence skipped for ${conversationId}: ${steerErr instanceof Error ? steerErr.message : String(steerErr)}`,
                        );
                      }
                      try {
                        const compRow = await host.runtime.adapter.get<{ cnt: number }>(
                          "SELECT COUNT(*) AS cnt FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.compaction'",
                          Number(conversationId),
                        );
                        recordRealFinalContextSnapshotFromRequest({
                          sessionId: businessSessionId,
                          projectPath,
                          turnId,
                          compactionEpoch: compRow?.cnt ?? 0,
                          contextWindowTokens: verifiedWindowTokens ?? activeWindowTokens,
                          messages: _request.messages,
                          toolResultsFolded: lcmView?.toolResultsFolded,
                          revokedOmitted: lcmView?.revokedOmitted,
                          lcmSummaryPresent: Boolean(lcmView?.summary?.text),
                        });
                      } catch {
                        /* best-effort RAM inspector */
                      }
                    }
                    await publishPreparedContextUsage(
                      host,
                      _request,
                      api,
                      context,
                      verifiedWindowTokens,
                    );
                    stepRequestStartMs.set(conversationId, now());
                    return { messages: _request.messages };
                  };
                  const visibility = host.toolVisibility.get(conversationId);
                  if (visibility === undefined) return finalizePreparedRequest();
                  let qualified = false;
                  try {
                    await qualifyToolVisibility(host, visibility, api, context);
                    qualified = true;
                    assertToolVisibilityAuthority(host, visibility);
                    const taskId = String(api.taskId);
                    if (visibility.failure !== undefined) throw new Error(visibility.failure);
                    if (
                      visibility.preparedTask !== undefined &&
                      visibility.preparedTask !== taskId &&
                      visibility.refreshedTask !== visibility.preparedTask
                    ) {
                      throw new Error('tool-refresh-required');
                    }
                    if (enhancedSolverVisibility.has(conversationId)) {
                      const liveSelection = exactToolSubset(
                        visibility.candidates,
                        await visibility.resolveTools(),
                      );
                      assertToolVisibilityAuthority(host, visibility);
                      if (
                        nativeSourceHash(liveSelection) !== nativeSourceHash(visibility.selection)
                      )
                        throw new Error('tool-refresh-selection-changed-before-request');
                    }
                    const offered = getCurrentTools(_request.messages);
                    if (
                      offered.length !== visibility.selection.length ||
                      offered.some((tool, index) => {
                        const spec = visibility.selection[index];
                        return !declarationsEqual(tool, {
                          name: spec.id,
                          description: spec.description,
                          parameters: spec.parametersJson as ToolRegistration['parameters'],
                        });
                      })
                    )
                      throw new Error('tool-refresh-offered-definition-mismatch');
                    visibility.preparedTask = taskId;
                    visibility.refreshedTask = undefined;
                  } catch (error) {
                    if (qualified) retainToolRefreshFailure(host, visibility, error);
                    throw error;
                  }
                  return finalizePreparedRequest();
                } catch (error) {
                  if (
                    errorPolicy !== undefined &&
                    host.toolErrorPolicies.get(conversationId) === errorPolicy &&
                    host.activeTurns.get(conversationId) === errorPolicy.token
                  ) {
                    errorPolicy.failure ??= error instanceof Error ? error.message : String(error);
                  }
                  log(
                    `pi dialogue host: beforeRequest failed for ${conversationId}/${api.taskId}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
                  );
                  throw error;
                }
              },
              afterTools: async (
                _assistant: EntryId,
                _results: readonly EntryId[],
                api: HookApi,
                context: Context,
              ) => {
                const conversationId = String(api.conversationId);
                const errorPolicy = host.toolErrorPolicies.get(conversationId);
                if (errorPolicy !== undefined) {
                  try {
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    if (errorPolicy.failure !== undefined) throw new Error(errorPolicy.failure);
                    if (errorPolicy.preparedTask !== String(api.taskId))
                      throw new Error('tool-error-rounds:unprepared-round');
                    if (errorPolicy.observation?.scope.assistantId === Number(_assistant))
                      throw new Error('tool-error-rounds:duplicate-observation');
                    errorPolicy.preparedTask = undefined;
                    const observation = await observeNativeToolErrorRound({
                      storage: host.runtime.storage,
                      harness: host.runtime.harness,
                      api,
                      context,
                      requestId: errorPolicy.requestId,
                      assistant: _assistant,
                      results: _results,
                      previousRounds: errorPolicy.rounds,
                      qualifyInputs: qualifyWorkbenchToolInputs(
                        host,
                        api,
                        context,
                        errorPolicy.requestId,
                      ),
                      qualifyNaturalAnswer: qualifyToolPolicyNaturalAnswer(
                        host,
                        errorPolicy.requestId,
                      ),
                    });
                    assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
                    errorPolicy.observation = observation;
                    if (observation.verdict.kind !== 'unsupported')
                      errorPolicy.rounds = [...errorPolicy.rounds.slice(-2), observation.scope];
                  } catch (error) {
                    errorPolicy.failure = error instanceof Error ? error.message : String(error);
                    throw error;
                  }
                }
                if (host.anyTerminalRound.get(conversationId) === true) {
                  externalTurns.get(conversationId)?.markNativeTerminalCommitted();
                  return;
                }
                const visibility = host.toolVisibility.get(conversationId);
                if (visibility === undefined) return;
                await refreshToolVisibility(host, visibility, api, context);
              },
              afterResponse: async (
                message: {
                  content: readonly { type: string; text?: string }[];
                  // MR-6 R1：adapter hook 传完整 AssistantMessage——usage 面按 Pi Usage
                  // 键消费（研究预算镜记账）。类型收窄处仅加字段，不改 marker 语义。
                  stopReason?: string;
                  usage?: {
                    input?: number;
                    output?: number;
                    reasoning?: number;
                    cacheRead?: number;
                  };
                  // MR-6 R1 safety followup（Contract B）：wire usage 已知性诊断面
                  // （closure.usage-unknown）——研究镜据 unknown 计价，零投影不冒充已知 0。
                  diagnostics?: readonly { type: string }[];
                },
                api: HookApi,
                context: Context,
              ) => {
                const conversationId = String(api.conversationId);
                if (message.content.some((part) => part.type === 'toolCall')) {
                  const inbox = await api.snapshot(InboxDoc, api.conversationId, context);
                  const inputs =
                    inbox?.items
                      .filter(
                        (item) =>
                          item.mode === 'steer' && item.entry?.kind === WORKBENCH_INPUT_KIND,
                      )
                      .map((item) => Number(item.id)) ?? [];
                  if (inputs.length)
                    await api.memo('closure.workbench-replan', { version: 1, inputs }, context);
                }
                // MR-3 D3-B01：committed assistant response 计数先于 marker 判定——
                // afterResponse await 于 entry 写入前、下一轮 generation admission 前
                // （同 task 流内顺序执行），保险丝读数覆盖已定稿的全部轮次。同轮
                // fallback 物理 attempts 不经过此处（一次 response 一次递增）。
                if (
                  host.turnRoundBudget.has(conversationId) &&
                  !externalTurns.has(conversationId)
                ) {
                  host.turnAssistantRounds.set(
                    conversationId,
                    (host.turnAssistantRounds.get(conversationId) ?? 0) + 1,
                  );
                }
                // Native afterResponse errors are logged and the answer still commits.
                // Account that answer first. Refresh regardless of an inbox snapshot:
                // onYield/final placement can accept steer after this hook returns.
                if (
                  message.stopReason === 'stop' &&
                  !message.content.some((part) => part.type === 'toolCall')
                ) {
                  const visibility = host.toolVisibility.get(conversationId);
                  if (visibility !== undefined)
                    await refreshToolVisibility(host, visibility, api, context);
                }
                const markers = host.stopMarkers.get(conversationId);
                if (markers === undefined || markers.length === 0) return;
                let text = '';
                for (const part of message.content) {
                  if (part.type === 'text' && part.text !== undefined) text += part.text;
                }
                // legacy 同判据：非空 marker 子串命中拼接正文（agent-loop hitMarker）。
                host.markerHit.set(
                  conversationId,
                  markers.some((m) => m.length > 0 && text.includes(m)),
                );
              },
            },
          },
        ],
      }),
    );
  };

  function assertToolErrorPolicyOwner(
    host: ProjectHostState,
    conversationId: string,
    policy: TurnToolErrorPolicy,
  ): void {
    if (host.activeTurns.get(conversationId) !== policy.token || policy.abort.aborted)
      throw new Error('tool-error-rounds:owner-or-abort-unsupported');
    const facts = host.admittedFacts.get(conversationId);
    if (facts === undefined) throw new Error('tool-error-rounds:admitted-facts-missing');
    const verdict = evaluateAdmittedTurnFacts({
      conversationId,
      facts,
      authority: host.runtime.authority,
      actor,
      projectPath,
    });
    if (!verdict.ok) throw new Error(verdict.reason);
  }

  async function publishPreparedContextUsage(
    host: ProjectHostState,
    request: Parameters<GenerationHooks['beforeRequest']>[0],
    api: HookApi,
    context: Context,
    precomputedWindowTokens?: number,
  ): Promise<void> {
    const conversationId = String(api.conversationId);
    const target = host.contextUsageEvents.get(conversationId);
    if (
      target === undefined ||
      target.abort.aborted ||
      host.activeTurns.get(conversationId) !== target.token
    )
      return;
    try {
      const task = await host.runtime.harness.getTask(api.taskId, context);
      if (
        task?.kind !== 'pi.generation' ||
        task.conversationId !== api.conversationId ||
        task.abortRequested ||
        !('checkpoint' in task.state) ||
        task.state.checkpoint === undefined
      )
        return;
      const checkpoint = task.state.checkpoint as unknown as GenerationCheckpoint;
      if (checkpoint.phase !== 'request' || !Number.isSafeInteger(checkpoint.cutoff)) return;
      const facts = host.admittedFacts.get(conversationId);
      if (
        facts === undefined ||
        checkpoint.model.provider !== facts.providerId ||
        checkpoint.model.modelId !== facts.modelId
      )
        return;
      const verdict = evaluateAdmittedTurnFacts({
        conversationId,
        facts,
        authority: host.runtime.authority,
        actor,
        projectPath,
      });
      if (!verdict.ok) return;
      const conversation = await host.runtime.harness.conversation(api.conversationId, context);
      if (conversation === undefined) return;
      const agent = await conversation.agent(context);
      const observers = agent.extensions.filter((extension) =>
        extension.hooks?.some(
          (registration) =>
            registration.task === 'pi.generation' && 'beforeRequest' in registration.handlers,
        ),
      );
      if (observers.at(-1)?.name !== AGENT_TOOLS_EXTENSION_NAME) return;
      if (target.abort.aborted || host.activeTurns.get(conversationId) !== target.token) return;
      const verifiedWindowTokens =
        precomputedWindowTokens ??
        resolveVerifiedContextWindowTokens({
          gatewayModel: buildVerifiedGatewayModelInput(
            host,
            checkpoint.model.provider,
            checkpoint.model.modelId,
          ),
          planHardLimitsContextWindow:
            currentChatgptPlanTurn(conversationId)?.registration.hardLimits?.contextWindow,
          modelId: checkpoint.model.modelId,
        });
      const compactionCfg = (
        agent as { compaction?: { enabled?: boolean; reserveTokens?: number } }
      ).compaction;
      const compaction =
        compactionCfg &&
        typeof compactionCfg.enabled === 'boolean' &&
        typeof compactionCfg.reserveTokens === 'number'
          ? { enabled: compactionCfg.enabled, reserveTokens: compactionCfg.reserveTokens }
          : undefined;
      target.onEvent({
        kind: 'context_usage',
        ...estimatePreparedContextUsage({
          messages: request.messages,
          ...(verifiedWindowTokens !== undefined ? { verifiedWindowTokens } : {}),
          ...(compaction !== undefined ? { compaction } : {}),
        }),
      });
    } catch (error) {
      log(
        `native prepared-context estimate unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ── authority 签发（configure ModelRef 与 carrier.model 同源闭合）──

  const issueAuthority = async (
    host: ProjectHostState,
    conversationId: string,
    input: {
      permissionMode: string;
      role?: string;
      media?: readonly string[];
      modelProvider: string;
      modelId: string;
      /** D2-I01：本轮输入时点的源修订族——签入权威行；在途宿主侧推进 = 下一物理请求 stale。 */
      revisions?: Record<string, string>;
    },
  ): Promise<PiAuthorityBinding | undefined> => {
    // 排队版合一签发（issue + inputRevision bump 单事务）：executeTurn 异步宿主上下文
    // 撞在途 async facade 事务时 FIFO 串行而非把 would-block 当 typed 失败（2026-10-06
    // run-budget 伴随修复；调用点的独立 bumpInputRevision 已并入，勿重复 bump）。
    // Wave 12 P1: deduplicate `closure.turn-controls` `toolManifest` into `closure_pi_blobs`
    // (staged synchronously and flushed atomically inside `issueTurnAuthorityQueued`'s single tx)
    // and update `input.revisions` in place so authority, bindings, and `host.admittedFacts`
    // share the exact same compact string.
    const rawTurnControls = input.revisions?.[TURN_CONTROLS_REVISION];
    if (typeof rawTurnControls === 'string') {
      const packed = compactTurnControlsPayload(rawTurnControls);
      if (packed.blobs.length > 0) {
        stagePendingPiBlobs(host.runtime.adapter, packed.blobs);
        input.revisions![TURN_CONTROLS_REVISION] = packed.compactedJson;
      }
    }
    return host.runtime.authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: conversationId,
      actor,
      projectPath,
      // 权限模式作为行记录的限制面（当前 D1 检查路径比较 actor/project/model；
      // permissions 是审计 + 后续 leaf 检查的声明事实，不构成绕过面）。
      permissions: [input.permissionMode],
      ...(input.role !== undefined ? { role: input.role } : {}),
      model: { provider: input.modelProvider, modelId: input.modelId },
      ...(input.media !== undefined ? { media: { allowed: [...input.media] } } : {}),
      ...(input.revisions !== undefined ? { revisions: input.revisions } : {}),
    });
  };

  // ── 事件投影（native 是唯一原文；本投影只做业务转发）──
  const projectUsage = (usage: AssistantMessage['usage'] | undefined): PiNativeUsage | undefined =>
    usage === undefined
      ? undefined
      : {
          promptTokens: usage.input,
          completionTokens: usage.output,
          totalTokens: usage.totalTokens,
          ...(usage.reasoning !== undefined ? { thinkingTokens: usage.reasoning } : {}),
          ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
          ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
        };

  const projectAssistantUsage = (message: AssistantMessage): PiNativeUsage | undefined => {
    const external = message.diagnostics?.find((item) => item.type === EXTERNAL_USAGE);
    if (external) return (external.details as { usage?: PiNativeUsage } | undefined)?.usage;
    if (message.diagnostics?.some((item) => item.type === PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE))
      return undefined;
    return projectUsage(message.usage);
  };

  const projectionModelRef = (provider: string, modelId: string): ModelRef => ({
    keyId: realKeyIdOf(provider),
    modelId,
  });

  const startProjection = (
    host: ProjectHostState,
    conversationId: string,
    onEvent: (event: PiNativeTurnEvent) => void,
  ): { ready: Promise<void>; stop: () => Promise<void> } => {
    let watch: ConversationWatch | undefined;
    let stopped = false;
    let streamMessageId: string | undefined;
    let activeGenKey: string | undefined;
    let streamStartedAtMs: number | undefined;
    let firstNonEmptyDeltaAtMs: number | undefined;
    let lastRetryEmitKey: string | undefined;
    const capturedRetryObserver = currentModelRetryObserver();
    const unregisterRuntimeSink = registerConversationRuntimeSink(conversationId, onEvent);
    const compactionProjection = createLiveCompactionProjection({
      conversationId,
      now,
      onEvent,
      readCompactedEntryCount: async (summaryEntryId) => {
        const row = await host.runtime.adapter.get<{ source_entry_ids_json: string }>(
          'SELECT source_entry_ids_json FROM closure_pi_compaction WHERE conversation_id = ? AND summary_entry_id = ? LIMIT 1',
          conversationId,
          summaryEntryId,
        );
        const parsed: unknown = row?.source_entry_ids_json
          ? JSON.parse(row.source_entry_ids_json)
          : undefined;
        return Array.isArray(parsed) && parsed.length > 0 ? parsed.length : 1;
      },
    });
    const observedBlocks = new Map<number, { field: 'text' | 'reasoning'; text: string }>();
    const clearStreamState = (): void => {
      streamMessageId = undefined;
      activeGenKey = undefined;
      streamStartedAtMs = undefined;
      firstNonEmptyDeltaAtMs = undefined;
      stepRequestStartMs.delete(conversationId);
      observedBlocks.clear();
    };
    const startFreshStream = (useStepStart: boolean): string => {
      observedBlocks.clear();
      streamStartedAtMs = useStepStart ? (stepRequestStartMs.get(conversationId) ?? now()) : now();
      firstNonEmptyDeltaAtMs = undefined;
      streamMessageId = `pi-stream-${randomUUID()}`;
      return streamMessageId;
    };
    const refusalObserver = createProjectionRefusalObserver({
      host,
      conversationId,
      now,
      onEvent,
      notifyRetry: (retry) => notifyModelRetryEvent(retry, capturedRetryObserver?.onRetry),
      clearStreamState,
      resetStreamForReplacement: () => startFreshStream(false),
    });
    const emitBlock = (contentIndex: number, block: AssistantMessage['content'][number]): void => {
      if (streamMessageId === undefined || block.type === 'toolCall') return;
      const field = block.type === 'text' ? 'text' : 'reasoning';
      const text = block.type === 'text' ? block.text : block.thinking;
      const previous = observedBlocks.get(contentIndex);
      if (previous && (previous.field !== field || !text.startsWith(previous.text))) {
        log(`pi dialogue host: non-append partial block ${contentIndex} for ${conversationId}`);
        return;
      }
      const delta = text.slice(previous?.text.length ?? 0);
      observedBlocks.set(contentIndex, { field, text });
      if (delta) {
        if (firstNonEmptyDeltaAtMs === undefined) firstNonEmptyDeltaAtMs = now();
        onEvent({ kind: 'delta', messageId: streamMessageId, field, text: delta });
      }
    };
    const emitSnapshot = (message: AssistantMessage): void => {
      message.content.forEach((block, index) => emitBlock(index, block));
    };

    const projectCommittedEntry = async (
      entry: EntryRecord,
      suppressDeltas: boolean,
    ): Promise<void> => {
      if (await compactionProjection.handleCommittedEntry(entry)) return;
      if (refusalObserver.handleCommittedEntry(entry)) return;
      const rawMessage = entry.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | ToolResultMessage
        | undefined;
      if (rawMessage === undefined) return;
      if (rawMessage.role === 'toolResult') {
        const result = rawMessage;
        recordCommittedToolResultOnHost(
          host,
          conversationId,
          Number(entry.id),
          result.toolCallId,
          result.toolName,
        );
        const occurrence = host.occurrenceByCall.get(conversationId)?.get(String(entry.byTaskId));
        const output = result.content
          .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
          .join('');
        onEvent({
          kind: 'tool',
          messageId: occurrence?.sourceMessageId ?? `pi@${entry.id}`,
          nativeEntryId: String(entry.id),
          callId: result.toolCallId,
          toolName: result.toolName,
          output,
          isError: result.isError === true,
          metadata:
            result.details !== undefined && typeof result.details === 'object'
              ? (result.details as Record<string, unknown>)
              : undefined,
        });
        return;
      }
      if (rawMessage.role !== 'assistant') return;
      if (isNativeOverflowCompactionAuditMessage(rawMessage)) {
        clearStreamState();
        refusalObserver.resetReplaceCounter();
        return;
      }
      if (streamMessageId === undefined) {
        onEvent({ kind: 'assistant_start', messageId: startFreshStream(true) });
        if (!suppressDeltas) emitSnapshot(rawMessage);
      }
      const stepTiming = computeStepTiming({
        startedAtMs: streamStartedAtMs ?? stepRequestStartMs.get(conversationId),
        firstDeltaAtMs: firstNonEmptyDeltaAtMs,
        finishedAtMs: now(),
        messageDurationMs: (rawMessage as { durationMs?: unknown }).durationMs,
      });
      clearStreamState();
      refusalObserver.resetReplaceCounter();
      refusalObserver.syncCommittedAssistantDiagnostics(String(entry.id), rawMessage);
      const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
        conversationId,
      );
      const projected = filterNativeEnhancedConversationHistory([entry], visibility)[0];
      const message = projected?.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | undefined;
      if (
        message === undefined ||
        message.role !== 'assistant' ||
        isNativeOverflowCompactionAuditMessage(message) ||
        (safetyRefusalFallbackConversations.has(conversationId) &&
          isNativeSafetyRefusalAssistantMessage(message))
      ) {
        return;
      }
      const messageId = `pi@${entry.id}`;
      let text = '';
      let reasoning = '';
      const signatures = new Set<string>();
      const toolCalls: { id: string; name: string; arguments: string }[] = [];
      for (const part of message.content) {
        if (part.type === 'text') text += part.text;
        else if (part.type === 'thinking') {
          reasoning += (reasoning.length > 0 ? '\n\n' : '') + part.thinking;
          if (part.thinkingSignature !== undefined && part.thinkingSignature !== '') {
            signatures.add(part.thinkingSignature);
          }
        } else {
          toolCalls.push({
            id: part.id,
            name: part.name,
            arguments: JSON.stringify(part.arguments),
          });
        }
      }
      const usage = projectAssistantUsage(message);
      const timing =
        stepTiming ??
        computeStepTiming({
          finishedAtMs: now(),
          messageDurationMs: (message as { durationMs?: unknown }).durationMs,
        });
      const modelIdentity = reportedModelIdentityOf(message);
      const turnRequestId = toolOriginalRequests.get(conversationId);
      onEvent({
        kind: 'assistant',
        messageId,
        nativeEntryId: String(entry.id),
        ...(turnRequestId !== undefined ? { turnRequestId } : {}),
        text,
        reasoning: reasoning.length > 0 ? reasoning : undefined,
        reasoningSignature: signatures.size === 1 ? [...signatures][0] : undefined,
        toolCalls,
        modelRef: projectionModelRef(message.provider, message.model),
        stopReason: message.stopReason,
        modelIdentity,
        usage,
        timing,
      } as PiNativeTurnEvent);
      for (const diagnostic of message.diagnostics ?? []) {
        if (diagnostic.type !== PI_FALLBACK_DIAGNOSTIC_TYPE) continue;
        const details = diagnostic.details as
          | {
              from?: { keyId?: string; modelId?: string };
              to?: { keyId?: string; modelId?: string };
              reason?: string;
              attempt?: number;
            }
          | undefined;
        if (!details?.from || !details.to) continue;
        onEvent({
          kind: 'model_fallback',
          from: { keyId: String(details.from.keyId), modelId: String(details.from.modelId) },
          to: { keyId: String(details.to.keyId), modelId: String(details.to.modelId) },
          reason: String(details.reason ?? 'unknown'),
          attempt: Number(details.attempt ?? 0),
        });
      }
    };

    const attach = (async () => {
      const conversation = await host.runtime.harness.conversation(
        Number(conversationId) as ConversationId,
        host.context,
      );
      if (conversation === undefined) throw new Error(`conversation ${conversationId} not found`);
      const handle = await conversation.watch(host.context);
      if (stopped) {
        void handle.stop().catch(() => undefined);
        return;
      }
      watch = handle;
      let lastEntryId = Number(handle.value.entries.at(-1)?.id ?? handle.value.before ?? 0);
      handle.start(async (call) => {
        if (call.kind !== 'value') return;
        const { value } = call;
        const intake = enhancedConversationIntakes.get(conversationId);
        const staged = intake !== undefined;
        const suppressDeltas = staged && intake.streamDeltas !== true;
        for (const entry of value.entries) {
          if (Number(entry.id) <= lastEntryId) continue;
          lastEntryId = Number(entry.id);
          try {
            await projectCommittedEntry(entry, suppressDeltas);
          } catch (err) {
            log(
              `pi dialogue host: projection entry error (${entry.kind}) for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        try {
          const live = value.docs['pi.live'] as LiveState | undefined;
          compactionProjection.observeLiveState(live);
          const gen = live?.generation as
            | {
                attempt?: number;
                retry?: { at?: number; error?: string };
                message?: AssistantMessage;
              }
            | undefined;
          const retryMeta = gen?.retry;
          if (retryMeta && typeof retryMeta.at === 'number') {
            const retryAttempt = Math.max(1, gen?.attempt ?? 1);
            const retryKey = `${live?.run?.taskId ?? 'run'}:${retryAttempt}:${retryMeta.at}`;
            if (retryKey !== lastRetryEmitKey) {
              lastRetryEmitKey = retryKey;
              const retryEvent: ModelRetryStatusEvent = {
                attempt: retryAttempt,
                maxRetries: DEFAULT_TRANSIENT_MAX_RETRIES,
                delayMs: Math.max(0, retryMeta.at - now()),
                nextRetryAt: retryMeta.at,
                reasonCode: classifyModelRetryReasonCode(retryMeta.error ?? ''),
              };
              onEvent({ kind: 'model_retry', retry: retryEvent });
              notifyModelRetryEvent(retryEvent, capturedRetryObserver?.onRetry);
              emitConversationRunPhase(conversationId, { phase: 'retrying', startedAtMs: now() });
            }
          }
          const partial = gen?.message;
          if (partial !== undefined && partial.role === 'assistant') {
            lastRetryEmitKey = undefined;
            const genKey = `${live?.run?.taskId ?? 'run'}:${gen?.attempt ?? 0}`;
            if (streamMessageId === undefined || activeGenKey !== genKey) {
              activeGenKey = genKey;
              refusalObserver.resetReplaceCounter();
              onEvent({ kind: 'assistant_start', messageId: startFreshStream(true) });
            }
            refusalObserver.observePartialDiagnostics(partial, genKey);
            if (!suppressDeltas) emitSnapshot(partial);
          }
        } catch (err) {
          log(
            `pi dialogue host: projection partial error for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    })().catch((err) => {
      log(
        `pi dialogue host: event projection failed for ${conversationId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    return {
      ready: attach,
      stop: async () => {
        stopped = true;
        unregisterRuntimeSink();
        compactionProjection.stop();
        await watch?.stop().catch(() => undefined);
      },
    };
  };
  const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } as const;

  const nativeUserContent = (
    content: PiNativeUserContent,
    parentBusinessId?: string,
  ): UserMessage['content'] =>
    typeof content === 'string'
      ? content
      : content.map((part) =>
          part.type === 'text'
            ? { type: 'text', text: part.text }
            : part.type === 'image'
              ? { type: 'image', data: part.image.b64Json, mimeType: part.image.mimeType }
              : encodeNativeImageReference(part, projectPath, parentBusinessId ?? ''),
        );

  const historyEntryDraft = (
    message: PiNativeHistoryMessage,
    parentBusinessId?: string,
  ): EntryDraft => {
    if (message.role === 'user') {
      return {
        kind: 'pi.user',
        model: [
          {
            role: 'user',
            content: nativeUserContent(message.content, parentBusinessId),
            timestamp: now(),
          },
        ],
      };
    }
    if (message.role === 'assistant') {
      const content: (TextContent | ThinkingContent | ToolCall)[] = [];
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        content.push({
          type: 'thinking',
          thinking: message.reasoning,
          ...(message.reasoningSignature !== undefined
            ? { thinkingSignature: message.reasoningSignature }
            : {}),
        });
      }
      if (message.content.length > 0) content.push({ type: 'text', text: message.content });
      for (const call of message.toolCalls ?? []) {
        let arguments_: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(call.arguments);
          arguments_ =
            parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
        } catch {
          arguments_ = {};
        }
        content.push({
          type: 'toolCall',
          id: call.id,
          name: call.name,
          arguments: arguments_ as ToolCall['arguments'],
        });
      }
      return {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content,
            api: IMPORT_API,
            provider: 'closure-import',
            model: 'imported',
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: ZERO_COST,
            },
            stopReason: 'stop',
            timestamp: now(),
          },
        ],
      };
    }
    return {
      kind: 'pi.tool-result',
      model: [
        {
          role: 'toolResult',
          toolCallId: message.callId,
          toolName: message.name,
          content: [{ type: 'text', text: message.output }],
          isError: false,
          timestamp: now(),
        },
      ],
    };
  };

  const seedHistory = async (
    host: ProjectHostState,
    conversation: Conversation,
    history: readonly PiNativeHistoryMessage[],
  ): Promise<void> => {
    const mapping = await host.runtime.adapter.get<{ business_id: string }>(
      'SELECT business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ?',
      projectPath,
      String(conversation.id),
    );
    for (const message of history)
      await conversation.submit(
        { type: 'write', entry: historyEntryDraft(message, mapping?.business_id) },
        host.context,
      );
  };
  /** MR-3 D5（root Correction A2/A1）：会话内已提交轮次不再重复 seed（按单调游标包含匹配；含 toolCalls/reasoning 不跳过）。 */
  const seedHistoryIfMissing = async (
    host: ProjectHostState,
    conversation: Conversation,
    history: readonly PiNativeHistoryMessage[],
  ): Promise<void> => {
    if (history.length === 0) return;
    const turns: { role: 'user' | 'assistant'; content: string }[] = [];
    const page = await conversation.entries({}, 50, undefined, host.context);
    const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
      String(conversation.id),
    );
    for (const entry of filterNativeEnhancedConversationHistory(
      [...page.items].reverse(),
      visibility,
    )) {
      const message = entry.model?.[0] as
        | AssistantMessage
        | UserMessage
        | SystemMessage
        | undefined;
      if (message === undefined) continue;
      if (message.role === 'user') {
        const text =
          typeof message.content === 'string'
            ? message.content
            : message.content
                .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
                .join('');
        turns.push({ role: 'user', content: text });
      } else if (message.role === 'assistant') {
        turns.push({
          role: 'assistant',
          content: message.content
            .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
            .join(''),
        });
      }
    }
    let skip = 0;
    let cursor = 0;
    for (; skip < history.length; skip += 1) {
      const message = history[skip];
      if (
        message.role === 'tool' ||
        (message.role === 'assistant' &&
          ((message.toolCalls !== undefined && message.toolCalls.length > 0) ||
            message.reasoning !== undefined))
      ) {
        break;
      }
      let found = -1;
      for (let j = cursor; j < turns.length; j += 1) {
        if (turns[j].role === message.role && turns[j].content === message.content) {
          found = j;
          break;
        }
      }
      if (found === -1) break;
      cursor = found + 1;
    }
    await seedHistory(host, conversation, history.slice(skip));
  };

  late.qualifyNativeAuthorSourceInTx = qualifyNativeAuthorSourceInTx;

  return {
    ZERO_COST,
    admitDocumentParserStateRead,
    assertDocumentOwnerCurrent,
    buildToolRegistration,
    captureAtlasStepInTx,
    documentParseIndexRead,
    documentWorkIdentity,
    drainDocumentParser,
    ensureTools,
    findAtlasOuterForCallInTx,
    getDocumentParseIndexResources,
    heldAtlasInstallation,
    issueAuthority,
    nativeMcpCatalog,
    nativeMcpToolSpec,
    nativeUserContent,
    partitionNativeMcpTools,
    projectAssistantUsage,
    projectionModelRef,
    qualifyImageCaller,
    qualifyImageOwner,
    readHeldAtlasOperationSettlementInternal,
    registerDocumentParser,
    resolveAtlasBusinessParentInTx,
    seedHistoryIfMissing,
    startProjection,
    stepRequestStartMs,
  };
}

export type HostToolsAndProjection = ReturnType<typeof createHostToolsAndProjection>;
