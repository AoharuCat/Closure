import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import {
  ATLAS_STEP_REVISION,
  atlasAcceptedCall,
  type AtlasAgentOperationResult,
  atlasEnablingScope,
  atlasExecutionResult,
  type AtlasOuterIdentity,
  type AtlasStepIdentity,
  type AtlasStoredOuterRow,
  atlasTerminalSchema,
  classifyAtlasOperationResultInTx,
  installAtlasNativeHost,
  isAtlasNativeProducer,
  readAtlasAcceptedProducer,
  readAtlasBusinessApproval,
  readAtlasOuterProducer,
  readAtlasOuterRow,
  readAtlasPriorUnknownDeliveryInTx,
  readAtlasSealedRefusalInTx,
  readAtlasStepInTx,
  requireAtlasOperation,
} from '../../atlasHostProxy';
import {
  nativeSourceHash,
  nativeSourceJson,
  type NativeToolProducer,
} from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { readNativeWorkbenchTaskOrigin } from '../../nativeWorkbenchTaskOrigin';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeChildInput,
  PiNativeOperationRef,
  PiNativeToolCall,
  PiNativeToolExecute,
  PiNativeToolExecutionResult,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createDocParserAndImageAuth } from './docParserAndImageAuth';

export function createAtlasStepAndSettlement(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  docAuth: ReturnType<typeof createDocParserAndImageAuth>,
) {
  const {
    actor,
    assertProject,
    characterGraphLifetime,
    exactOperationBindingInTx,
    mutable,
    now,
    projectPath,
    readOneShotOriginInTx,
    toolOriginalRequests,
  } = kernel;
  const { captureOriginalRequestBookend, chapterOperationKey, readConfiguredOriginInTx } = enhanced;
  const { documentWorkIdentity, assertDocumentOwnerCurrent } = docAuth;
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
  return {
    atlasMutationCalls,
    stepRequestStartMs,
    atlasCallOccurrence,
    atlasWorkIdentity,
    atlasOperationForConversation,
    resolveAtlasBusinessParentInTx,
    readAtlasEnablingBusinessApproval,
    captureAtlasStepInTx,
    hasCurrentAtlasStep,
    findAtlasOuterForCallInTx,
    heldAtlasInstallation,
    readHeldAtlasOperationSettlementInternal,
    recoverAtlasPublicToolFailure,
    executeAtlasToolWithSettledDelivery,
  };
}
