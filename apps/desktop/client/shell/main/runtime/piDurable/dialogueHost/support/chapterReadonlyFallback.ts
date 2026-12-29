import {
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { assertNativeOperationToolsSettledInTx, nativeSourceHash } from '../../nativeOperationTool';
import { qualifyNativeChapterToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  qualifyReadonlyWriterFailure,
  WRITER_READONLY_FALLBACK_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeWriterReadonlyFallback';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { THREE_TOOL_ERROR_ROUNDS } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import {
  assertConfiguredRoleControls,
  type ConfiguredOrigin,
  sessionRefusal,
} from '../types/ownerGuards';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createChapterExecutionQualify } from './chapterExecutionQualify';

export function createChapterReadonlyFallback(
  kernel: HostKernel,
  state: SupportState,
  qualifyChapterExecution: ReturnType<typeof createChapterExecutionQualify>,
) {
  const {
    actor,
    assertFrozenNativeParents,
    exactOperationBindingInTx,
    projectPath,
    readNativeAuthorityChainInTx,
  } = kernel;
  const { chapterRecord } = state;
  const readReadonlyFallbackInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    failedRef: PiNativeOperationRef,
    target: PiNativeOperationRef,
    existing?: NativeOperationSnapshot,
    completedParent = false,
    checkpointPredecessor?: PiNativeOperationRef,
  ) => {
    const maps = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
      "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
      projectPath,
      failedRef.sessionId,
    );
    if (
      maps.length !== 1 ||
      failedRef.projectPath !== projectPath ||
      target.projectPath !== projectPath
    )
      return sessionRefusal('native-writer-readonly-fallback-origin-unqualified');
    const own = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      failedRef.originalRequestId,
    );
    const ownBinding = JSON.parse(own?.binding_json ?? 'null');
    if (
      !isPlainObject(ownBinding) ||
      ownBinding.requestId !== failedRef.originalRequestId ||
      String(ownBinding.conversationId) !== maps[0].conversation_id ||
      !isPlainObject(ownBinding.authority) ||
      !isPlainObject(ownBinding.authority.revisions)
    )
      return sessionRefusal('native-writer-readonly-fallback-binding-unavailable');
    const revisions = ownBinding.authority.revisions as Record<string, string>;
    const budget = readRunBudgetFromBindingJson(own?.binding_json);
    if (budget.kind !== 'block')
      return sessionRefusal('native-writer-readonly-fallback-domain-unavailable');
    let root: ReturnType<typeof exactOperationBindingInTx>;
    if (revisions[OPERATION_REVISION] !== undefined)
      root = exactOperationBindingInTx(host, tx, failedRef, 'history');
    else {
      const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION] ?? 'null') as ConfiguredOrigin;
      if (
        !isPlainObject(origin) ||
        origin.kind !== 'operation' ||
        origin.readonlyFallback !== undefined ||
        maps[0].parent_business_id !== origin.operation.sessionId
      )
        return sessionRefusal('native-writer-readonly-fallback-member-unqualified');
      root = exactOperationBindingInTx(host, tx, origin.operation, false, origin.toolOccurrence);
      const selection = parseNativeConfiguredRole(root.snapshot.roles[origin.role]);
      assertConfiguredRoleControls(
        selection,
        JSON.parse(revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls,
      );
    }
    if (
      checkpointPredecessor &&
      (checkpointPredecessor.projectPath !== projectPath ||
        checkpointPredecessor.sessionId !== root.snapshot.sessionId ||
        checkpointPredecessor.originalRequestId !== root.snapshot.originalRequestId)
    )
      return sessionRefusal('native-chapter-checkpoint-operation-swapped');
    const failed = {
      ...root,
      conversationId: maps[0].conversation_id,
      revisions,
      block: budget.block,
    };
    const parent = root.snapshot.parentOperation;
    if (
      root.snapshot.rootSource !== 'chapter-chain' ||
      !parent?.toolOccurrence ||
      parent.toolOccurrence.toolName !== 'write_chapter' ||
      !sameRunBudgetBindingBlock(root.block, budget.block)
    )
      return sessionRefusal('native-writer-readonly-fallback-origin-unqualified');
    const parentMap = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      parent.operation.sessionId,
    );
    if (parentMap.length !== 1)
      return sessionRefusal('native-writer-readonly-fallback-parent-unavailable');
    const parentSubmission = tx.getSync<{ status: string }>(
      'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(parentMap[0].conversation_id),
      parent.operation.originalRequestId,
    );
    const parentOriginal = exactOperationBindingInTx(
      host,
      tx,
      parent.operation,
      false,
      completedParent && parentSubmission?.status === 'done' ? undefined : parent.toolOccurrence,
    );
    if (!sameRunBudgetBindingBlock(failed.block, parentOriginal.block))
      return sessionRefusal('native-writer-readonly-fallback-domain-mismatch');
    const targetKey =
      /^oneshot:chapter-chain:chain:(.+):node:(draft-writer-agent):revision:([1-9][0-9]*):node:draft-writer-agent:draft-writer-agent:revision:(0|[1-9][0-9]*)$/.exec(
        target.sessionId,
      );
    const physical =
      /^chain:(.+):node:(draft-writer-agent):revision:([1-9][0-9]*):writer-draft:child:([1-9][0-9]*):turn:([1-9][0-9]*)$/.exec(
        revisions[OPERATION_CALL_KEY_REVISION],
      );
    const executionKey = `chapter:${parent.operation.sessionId}:leaf:${parent.toolOccurrence.sourceMessageId}:${parent.toolOccurrence.callIndex}:${parent.toolOccurrence.callId}`;
    if (
      !targetKey ||
      !physical ||
      targetKey[1] !== executionKey ||
      physical[1] !== executionKey ||
      physical[2] !== targetKey[2] ||
      physical[3] !== targetKey[3] ||
      target.originalRequestId !== `${target.sessionId}#1`
    )
      return sessionRefusal('native-writer-readonly-fallback-target-unqualified');
    if (root.snapshot.sessionId === failedRef.sessionId)
      qualifyChapterExecution(tx, root, parent.operation.sessionId);
    const parentAssistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    if (!isPlainObject(parentAssistant))
      return sessionRefusal('native-writer-readonly-fallback-parent-unavailable');
    const parentGeneration = chapterRecord(tx, 'tasks', Number(parentAssistant.byTaskId));
    const checkpoint =
      isPlainObject(parentGeneration) && isPlainObject(parentGeneration.state)
        ? parentGeneration.state.checkpoint
        : undefined;
    const toolIds =
      isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
    if (toolIds.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
      return sessionRefusal('native-writer-readonly-fallback-parent-window');
    if (!completedParent || parentSubmission?.status !== 'done') {
      const live = qualifyNativeChapterToolProducer(
        tx,
        {
          conversationId: parentOriginal.conversationId,
          originalRequestId: parent.operation.originalRequestId,
          occurrence: parent.toolOccurrence,
          submission: JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
              Number(parentOriginal.conversationId),
              parent.operation.originalRequestId,
            )?.record ?? 'null',
          ),
          inputEntry: chapterRecord(
            tx,
            'entries',
            Number(
              JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                  Number(parentOriginal.conversationId),
                  parent.operation.originalRequestId,
                )!.record,
              ).entry,
            ),
          ),
          assistant: parentAssistant,
          generation: parentGeneration,
          tools: toolIds.map((id) => chapterRecord(tx, 'tasks', Number(id))),
        },
        projectPath,
      );
      if (!live.paramsHash)
        return sessionRefusal('native-writer-readonly-fallback-parent-not-live');
    }
    const bindingRow = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      failed.conversationId,
      failedRef.originalRequestId,
    );
    const binding = JSON.parse(bindingRow?.binding_json ?? 'null');
    const current = readNativeAuthorityChainInTx(host, tx, failed.conversationId, ['readonly'])[0];
    if (!isPlainObject(binding) || !isPlainObject(binding.authority))
      return sessionRefusal('native-writer-readonly-fallback-binding-unavailable');
    for (const key of [
      'actor',
      'projectPath',
      'inputRevision',
      'cancelGeneration',
      'permissions',
      'role',
      'model',
      'media',
      'revisions',
    ] as const) {
      if (
        nativeSourceHash(binding.authority[key] ?? null) !== nativeSourceHash(current[key] ?? null)
      )
        return sessionRefusal('native-writer-readonly-fallback-source-changed');
    }
    const failedControls = JSON.parse(
      failed.revisions[TURN_CONTROLS_REVISION],
    ) as NativeTurnControls;
    if (failedControls.toolErrorPolicy !== THREE_TOOL_ERROR_ROUNDS)
      return sessionRefusal('native-writer-readonly-fallback-policy-unqualified');
    // Keep immediate captured parent; never substitute grandparent for frozen cancel witness.
    assertFrozenNativeParents(
      host,
      tx,
      failed.conversationId,
      root.snapshot.sessionId === failedRef.sessionId
        ? parentOriginal.conversationId
        : root.conversationId,
      failed.revisions[TURN_CONTROLS_REVISION],
    );
    assertNativeOperationToolsSettledInTx(tx, failed.lineage);
    const facts = qualifyReadonlyWriterFailure(tx, {
      actor,
      conversationId: failed.conversationId,
      requestId: failedRef.originalRequestId,
      binding,
      budgetRef: failed.block.budgetRef,
      ceilingTokens: failed.block.ceilingTokens,
    });
    const claims = tx.allSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE json_extract(binding_json,\'$.authority.revisions."closure.writer-readonly-fallback"\') IS NOT NULL LIMIT 513',
    );
    if (claims.length > 512) return sessionRefusal('native-writer-readonly-fallback-claim-window');
    for (const claim of claims) {
      const saved = JSON.parse(claim.binding_json);
      const proof = JSON.parse(saved.authority.revisions[WRITER_READONLY_FALLBACK_REVISION]);
      if (
        !isPlainObject(proof) ||
        proof.version !== 1 ||
        !isPlainObject(proof.failed) ||
        !isPlainObject(proof.target)
      )
        return sessionRefusal('native-writer-readonly-fallback-claim-corrupt');
      if (nativeSourceHash(proof.failed) !== nativeSourceHash(failedRef)) continue;
      if (
        !existing ||
        existing.sessionId !== target.sessionId ||
        existing.originalRequestId !== target.originalRequestId ||
        nativeSourceHash(proof.target) !== nativeSourceHash(target) ||
        nativeSourceHash(proof.facts) !== nativeSourceHash(facts)
      )
        return sessionRefusal('native-writer-readonly-fallback-consumed');
    }
    return { version: 1 as const, failed: { ...failedRef }, target: { ...target }, facts, parent };
  };
  return readReadonlyFallbackInTx;
}
