import type {
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { readNativeManualChapterOperationInTx } from '../../nativeManualChapterLanding';
import {
  type NativeOperationSnapshot,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import type { NativeLiveToolProducer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { MANUAL_CHAPTER_RESULT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  assertNativeSourceUpdateCurrentInTx,
  readNativeSourceUpdateInTx,
} from '../../sourceUpdateActions';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WORKBENCH_CHILD_ROUND_BUDGET_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import {
  type NativeTurnControls,
  originalThinkingControl,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import {
  type NativeOwnerReadContext,
  permitsNativeMode,
  sessionRefusal,
} from '../types/ownerGuards';
import {
  readCachedBindingJson,
  readCachedRevisionsJson,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';
import type { createOneShotOriginSelectors } from './oneShotOriginSelectors';

export type ExactOperationBinding = {
  snapshot: NativeOperationSnapshot;
  block: PiRunBudgetBindingBlock;
  rawBlock: PiRunBudgetBindingBlock;
  conversationId: string;
  revisions: Record<string, string>;
  lineage: readonly PiNativeOperationRef[];
};

export function createOperationBindingSelectors(deps: {
  projectPath: string;
  actor: string;
  readOneShotOriginInTx: ReturnType<typeof createOneShotOriginSelectors>['readOneShotOriginInTx'];
  readReadContextOriginInTx: ReturnType<
    typeof createOneShotOriginSelectors
  >['readReadContextOriginInTx'];
}) {
  const { projectPath, actor, readOneShotOriginInTx, readReadContextOriginInTx } = deps;

  const readOperationBindingRecordInTx = (
    _host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history',
    visited: Set<string>,
  ) => {
    const lineage: readonly PiNativeOperationRef[] = [{ ...ref }];
    const key = `${ref.sessionId}\u0000${ref.originalRequestId}`;
    if (visited.has(key) || visited.size >= 64)
      return sessionRefusal('native-operation-parent-window-unsupported');
    visited.add(key);
    if (ref.projectPath !== projectPath || !ref.sessionId || !ref.originalRequestId)
      return sessionRefusal('native-operation-reference-invalid');
    const mappings = tx.allSync<{ conversation_id: string; map_kind: string }>(
      "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session','child','oneshot','card') AND business_id = ?",
      projectPath,
      ref.sessionId,
    );
    if (mappings.length !== 1)
      return sessionRefusal('native-operation-map-unavailable-or-ambiguous');
    const conversationId = mappings[0].conversation_id;
    const row = tx.getSync<{ binding_json: string; payload_hash: string }>(
      'SELECT binding_json, payload_hash FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      ref.originalRequestId,
    );
    let binding: Record<string, unknown>;
    let budget: ReturnType<typeof readRunBudgetFromBindingJson>;
    try {
      const cached = readCachedBindingJson(row?.binding_json ?? '', row?.payload_hash);
      binding = cached.parsed as Record<string, unknown>;
      budget = cached.budget ??= readRunBudgetFromBindingJson(row?.binding_json);
    } catch {
      return sessionRefusal('native-operation-binding-corrupt');
    }
    if (
      !isPlainObject(binding) ||
      String(binding.conversationId) !== conversationId ||
      binding.requestId !== ref.originalRequestId ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('native-operation-binding-unsupported');
    const snapshot = parseNativeOperationSnapshot(binding.authority.revisions[OPERATION_REVISION]);
    if (snapshot.rootKind === 'research-card') {
      return sessionRefusal('native-enhanced-activity-retired');
    }
    if (snapshot.rootKind === 'manual-chapter') {
      const original = readNativeManualChapterOperationInTx(tx, ref, actor, !forCancellation);
      if (!forCancellation) {
        if (
          tx.getSync(
            "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? LIMIT 1",
            Number(conversationId),
            MANUAL_CHAPTER_RESULT_KIND,
          )
        )
          return sessionRefusal('native-manual-chapter-operation-completed');
      }
      return {
        special: {
          snapshot,
          block: original.block,
          rawBlock: original.rawBlock,
          conversationId,
          revisions: binding.authority.revisions as Record<string, string>,
          lineage,
        },
      };
    }
    if (snapshot.rootKind === 'source-update') {
      const original = readNativeSourceUpdateInTx(tx, { operation: ref, actor });
      if (
        !original.artifact.modelCapture ||
        budget.kind !== 'block' ||
        mappings[0].map_kind !== 'oneshot' ||
        nativeSourceHash(snapshot.roles) !==
          nativeSourceHash(original.artifact.modelCapture.roles) ||
        snapshot.projectPath !== projectPath ||
        snapshot.sessionId !== ref.sessionId ||
        snapshot.originalRequestId !== ref.originalRequestId ||
        budget.block.sourceRef !== original.artifact.modelCapture.planId ||
        budget.block.source !== 'ordinary-run-plan' ||
        budget.block.outputCapTokens !== undefined
      )
        return sessionRefusal('native-source-update-model-domain-mismatch');
      if (!forCancellation)
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation: ref,
          actor,
          expectedPacketHash: original.packetHash,
        });
      return {
        special: {
          snapshot,
          block: budget.block,
          rawBlock: binding.runBudget as PiRunBudgetBindingBlock,
          conversationId,
          revisions: binding.authority.revisions as Record<string, string>,
          lineage,
        },
      };
    }
    if (
      snapshot.projectPath !== projectPath ||
      snapshot.sessionId !== ref.sessionId ||
      snapshot.originalRequestId !== ref.originalRequestId ||
      (snapshot.rootKind !== undefined
        ? mappings[0].map_kind !== snapshot.rootKind
        : snapshot.sessionId !== `oneshot:${snapshot.rootSource}:${snapshot.rootInvocationKey}` ||
          snapshot.originalRequestId !== `${snapshot.sessionId}#${snapshot.rootAttempt}`) ||
      budget.kind !== 'block' ||
      (budget.block.source !== 'ordinary-run-plan' &&
        !(
          snapshot.parentOperation !== undefined &&
          budget.block.source === 'research-maxTotalTokens'
        )) ||
      budget.block.sourceRef !== snapshot.planId ||
      budget.block.outputCapTokens !== undefined
    )
      return sessionRefusal('native-operation-domain-unsupported');
    return {
      special: undefined,
      snapshot,
      budget,
      binding,
      conversationId,
      lineage,
      frozenAuthority: binding.authority,
      frozenRevisions: binding.authority.revisions,
    };
  };

  const exactOperationBindingInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history' = false,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): ExactOperationBinding =>
    host.withChapterScope(ref, () =>
      exactOperationBindingCoreInTx(host, tx, ref, forCancellation, toolOccurrence, visited),
    );

  const exactOperationBindingCoreInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history' = false,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): ExactOperationBinding => {
    const record = readOperationBindingRecordInTx(host, tx, ref, forCancellation, visited);
    if (record.special !== undefined) return record.special;
    const { snapshot, budget, binding, conversationId, frozenAuthority, frozenRevisions } = record;
    let lineage = record.lineage;
    if (forCancellation) {
      const current = tx.getSync<{
        actor: string;
        project_path: string;
        revisions_json: string;
        permissions_json: string;
      }>(
        "SELECT actor,project_path,revisions_json,permissions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
        conversationId,
      );
      if (
        !current ||
        current.actor !== actor ||
        current.project_path !== projectPath ||
        frozenAuthority.actor !== actor ||
        frozenAuthority.projectPath !== projectPath
      )
        return sessionRefusal('native-operation-cancel-authority-unsupported');
      let revisions: unknown;
      try {
        revisions = readCachedRevisionsJson(current.revisions_json);
      } catch {
        return sessionRefusal('native-operation-cancel-revisions-corrupt');
      }
      if (!isPlainObject(revisions))
        return sessionRefusal('native-operation-cancel-revisions-corrupt');
      if (forCancellation === 'history') {
        const permissions = JSON.parse(current.permissions_json) as unknown;
        if (
          !Array.isArray(permissions) ||
          !permissions.every((permission) => typeof permission === 'string') ||
          !permitsNativeMode(permissions, 'readonly')
        )
          return sessionRefusal('native-operation-history-read-denied');
        const originalInput = tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(conversationId),
          ref.originalRequestId,
        );
        const inputRecord = JSON.parse(originalInput?.record ?? '') as unknown;
        if (
          !isPlainObject(inputRecord) ||
          inputRecord.type !== 'input' ||
          String(inputRecord.conversationId) !== conversationId ||
          inputRecord.requestId !== ref.originalRequestId
        )
          return sessionRefusal('native-operation-history-input-unavailable');
      } else
        for (const [key, revision] of Object.entries(frozenRevisions))
          if (revisions[key] !== revision) return sessionRefusal('native-operation-source-drift');
    } else {
      const controls = JSON.parse(
        String(frozenRevisions[TURN_CONTROLS_REVISION]),
      ) as NativeTurnControls;
      readOneShotOriginInTx(host, tx, {
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        toolOccurrence,
        configuredRoleWitness: true,
        expectedConversationId: conversationId,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
    }
    if (snapshot.parentOperation !== undefined) {
      const parent = snapshot.parentOperation;
      if (
        !isPlainObject(parent) ||
        !isPlainObject(parent.operation) ||
        typeof parent.role !== 'string'
      )
        return sessionRefusal('native-operation-parent-snapshot-corrupt');
      const parentMap = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
        projectPath,
        parent.operation.sessionId,
      );
      if (parentMap.length !== 1) return sessionRefusal('native-operation-parent-map-unsupported');
      const parentSubmission = tx.getSync<{ status: string }>(
        'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(parentMap[0].conversation_id),
        parent.operation.originalRequestId,
      );
      const useParentOccurrence =
        parentSubmission?.status === 'placed' ||
        (parentSubmission?.status === 'unanswered' &&
          parent.toolOccurrence !== undefined &&
          ['write_chapter', 'setting_md_update', 'save_craft_doc'].includes(
            parent.toolOccurrence.toolName,
          ));
      const original = exactOperationBindingInTx(
        host,
        tx,
        parent.operation,
        forCancellation === true ? 'history' : forCancellation,
        useParentOccurrence ? parent.toolOccurrence : undefined,
        visited,
      );
      lineage = [...lineage, ...original.lineage];
      if (
        !sameRunBudgetBindingBlock(original.block, budget.block) ||
        !Object.hasOwn(original.snapshot.roles, parent.role)
      )
        return sessionRefusal('native-operation-parent-domain-mismatch');
    }
    if (frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
      const priorRef = JSON.parse(
        String(frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION]),
      ) as PiNativeOperationRef;
      const prior = exactOperationBindingInTx(host, tx, priorRef, 'history', undefined, visited);
      if (!sameRunBudgetBindingBlock(prior.block, budget.block))
        return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
      lineage = [...lineage, ...prior.lineage];
    }
    const rawBlock = binding.runBudget as PiRunBudgetBindingBlock;
    return {
      snapshot,
      block: budget.block,
      rawBlock,
      conversationId,
      revisions: frozenRevisions as Record<string, string>,
      lineage,
    };
  };

  /** Qualify the current operation and ancestors for a local read, without paid-cost proof. */
  const readReadContextOperationBindingInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): ExactOperationBinding & {
    liveProducer?: NativeLiveToolProducer;
    ancestorOccurrences?: readonly {
      operation: PiNativeOperationRef;
      occurrence: PiNativeLiveToolOccurrence;
    }[];
  } =>
    host.withChapterScope(ref, () => {
      const record = readOperationBindingRecordInTx(host, tx, ref, false, visited);
      if (record.special !== undefined) return record.special;
      const { snapshot, budget, binding, conversationId, frozenRevisions } = record;
      let lineage = record.lineage;
      const ancestorOccurrences: Array<{
        operation: PiNativeOperationRef;
        occurrence: PiNativeLiveToolOccurrence;
      }> = [];
      const controls = JSON.parse(
        String(frozenRevisions[TURN_CONTROLS_REVISION]),
      ) as NativeTurnControls;
      const origin = readReadContextOriginInTx(host, tx, {
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        toolOccurrence,
        configuredRoleWitness: true,
        expectedConversationId: conversationId,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
      if (snapshot.parentOperation !== undefined) {
        const parent = snapshot.parentOperation;
        if (
          !isPlainObject(parent) ||
          !isPlainObject(parent.operation) ||
          typeof parent.role !== 'string'
        )
          return sessionRefusal('native-operation-parent-snapshot-corrupt');
        const parentMap = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
          projectPath,
          parent.operation.sessionId,
        );
        if (parentMap.length !== 1)
          return sessionRefusal('native-operation-parent-map-unsupported');
        const parentSubmission = tx.getSync<{ status: string }>(
          'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(parentMap[0].conversation_id),
          parent.operation.originalRequestId,
        );
        const useParentOccurrence =
          parentSubmission?.status === 'placed' ||
          (parentSubmission?.status === 'unanswered' &&
            parent.toolOccurrence !== undefined &&
            ['write_chapter', 'setting_md_update', 'save_craft_doc'].includes(
              parent.toolOccurrence.toolName,
            ));
        const original = readReadContextOperationBindingInTx(
          host,
          tx,
          parent.operation,
          useParentOccurrence ? parent.toolOccurrence : undefined,
          visited,
        );
        lineage = [...lineage, ...original.lineage];
        if (parentSubmission?.status === 'placed' && parent.toolOccurrence !== undefined) {
          ancestorOccurrences.push({
            operation: parent.operation,
            occurrence: parent.toolOccurrence,
          });
        }
        if (original.ancestorOccurrences?.length) {
          ancestorOccurrences.push(...original.ancestorOccurrences);
        }
        if (
          !sameRunBudgetBindingBlock(original.block, budget.block) ||
          !Object.hasOwn(original.snapshot.roles, parent.role)
        )
          return sessionRefusal('native-operation-parent-domain-mismatch');
      }
      if (frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
        const priorRef = JSON.parse(
          String(frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION]),
        ) as PiNativeOperationRef;
        const prior = exactOperationBindingInTx(host, tx, priorRef, 'history', undefined, visited);
        if (!sameRunBudgetBindingBlock(prior.block, budget.block))
          return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
        lineage = [...lineage, ...prior.lineage];
      }
      return {
        snapshot,
        block: budget.block,
        rawBlock: binding.runBudget as PiRunBudgetBindingBlock,
        conversationId,
        revisions: frozenRevisions as Record<string, string>,
        lineage,
        ...(origin.liveProducer ? { liveProducer: origin.liveProducer } : {}),
        ...(ancestorOccurrences.length > 0 ? { ancestorOccurrences } : {}),
      };
    });

  return {
    exactOperationBindingInTx,
    readReadContextOperationBindingInTx,
  };
}
