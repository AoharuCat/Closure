import type { AtlasAgentToolContext } from '../../../../atlas/agentActions';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { readNativeChapterProjectDocumentWithSha } from '../../../nativeChapterSourceReceipt';
import {
  armAtlasOperationGate,
  atlasAcceptedCall,
  atlasEnablingScope,
  atlasStepKeys,
  atlasStepSchema,
  readAtlasAcceptedProducer,
  readAtlasBusinessApproval,
  readAtlasOuterProducer,
  readAtlasOuterRow,
  readAtlasStepInTx,
  requireAtlasOperation,
  sealAtlasAdmissionRefusal,
} from '../../atlasHostProxy';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { OPERATION_REVISION, parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
} from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { extractResearchWriterEpisodeId } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/hostTurnHelpers';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import { runConfiguredAtlasChild } from '@closure/desktop-agent';
import type {
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { stableStringify } from '@closure/shared-contracts/atlas';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createAtlasStepAndSettlement } from './atlasStepAndSettlement';

export function createAtlasOperationExecution(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  atlasStep: ReturnType<typeof createAtlasStepAndSettlement>,
) {
  const {
    actor,
    exactOperationBindingInTx,
    now,
    projectPath,
    researchWriterScope,
    sourceValidators,
    toolOriginalRequests,
    workbenchCheckpoints,
  } = kernel;
  const {
    captureOriginalRequestBookend,
    chapterRecord,
    readConfiguredOriginInTx,
    runOperationTool,
  } = enhanced;
  const {
    atlasMutationCalls,
    atlasCallOccurrence,
    atlasWorkIdentity,
    atlasOperationForConversation,
    resolveAtlasBusinessParentInTx,
    readAtlasEnablingBusinessApproval,
    findAtlasOuterForCallInTx,
    recoverAtlasPublicToolFailure,
    executeAtlasToolWithSettledDelivery,
  } = atlasStep;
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
  return { runAtlasOperationTool, runAtlasAuthoringStep, runResearchWriter };
}
