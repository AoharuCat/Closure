import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  nativeEnhancedRole,
  type NativeEnhancedAttemptBinding,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import {
  nativeEnhancedGoalId,
  readNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { readNativeSourceUpdateInTx } from './sourceUpdateActions';

type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
type OriginalSourceUpdate = ReturnType<typeof readNativeSourceUpdateInTx>;

interface EnhancedMemberRow {
  readonly conversation_id: string;
  readonly request_id: string;
  readonly binding_json: string;
}

function controlsMatchRoleSelection(
  revisions: Record<string, unknown>,
  projectPath: string,
  selected: {
    modelRef?: unknown;
    generation?: unknown;
    fallbacks?: unknown;
    thinkingLevel?: unknown;
    permissionMode?: unknown;
  },
  expectedToolCandidates: readonly unknown[] | undefined,
): boolean {
  const controls: unknown =
    typeof revisions['closure.turn-controls'] === 'string'
      ? readTurnControls(revisions['closure.turn-controls'], { projectPath })
      : undefined;
  return (
    isPlainObject(controls) &&
    nativeSourceHash(controls.modelRef ?? null) === nativeSourceHash(selected.modelRef) &&
    nativeSourceHash(controls.generation ?? null) === nativeSourceHash(selected.generation) &&
    nativeSourceHash(controls.fallbacks ?? null) === nativeSourceHash(selected.fallbacks) &&
    controls.thinkingLevel === selected.thinkingLevel &&
    controls.permissionMode === selected.permissionMode &&
    Array.isArray(controls.toolManifest) &&
    !controls.toolManifest.some(
      (tool) =>
        !expectedToolCandidates?.some(
          (candidate) => nativeSourceHash(candidate) === nativeSourceHash(tool),
        ),
    )
  );
}

/**
 * Qualify persisted private enhanced-generation members under a source-update
 * root operation (both `origin.enhanced` attempts and `source-update-enhanced-normal`
 * normal-retry turns). Returns `true` when the row is a qualified private member
 * that must be skipped from public facts, `false` when it is not an enhanced
 * private member, and throws fail-closed on any invariant mismatch.
 */
export function qualifySourceUpdateEnhancedMemberInTx(input: {
  readonly tx: Reader;
  readonly operation: PiNativeOperationRef;
  readonly actor: string;
  readonly conversationId: string;
  readonly original: OriginalSourceUpdate;
  readonly row: EnhancedMemberRow;
  readonly binding: unknown;
  readonly revisions: Record<string, unknown>;
  readonly snapshot: unknown;
  readonly origin: unknown;
}): boolean {
  const {
    tx,
    operation,
    actor,
    conversationId,
    original,
    row,
    binding,
    revisions,
    snapshot,
    origin,
  } = input;
  const { artifact } = original;
  if (
    !isPlainObject(origin) ||
    origin.kind !== 'operation' ||
    nativeSourceHash(origin.operation) !== nativeSourceHash(operation)
  ) {
    return false;
  }

  if (origin.enhanced !== undefined) {
    const reject = (): never => {
      throw new Error('native-source-update-history-enhanced-member-mismatch', {
        cause: {
          conversationId: row.conversation_id,
          requestId: row.request_id,
          invocationKey: isPlainObject(snapshot) ? snapshot.rootInvocationKey : undefined,
        },
      });
    };
    const capture = artifact.modelCapture?.enhancedGeneration;
    const enhancement = origin.enhanced;
    if (!capture || !isPlainObject(enhancement) || !isPlainObject(enhancement.ref)) return reject();
    const ref = enhancement.ref;
    if (
      nativeSourceHash(ref.operation) !== nativeSourceHash(operation) ||
      !artifact.packet.selections.some((item) => ref.goalKey === `world:${item.chapterId}`) ||
      origin.role !== 'source-update-world' ||
      enhancement.role !== origin.role ||
      origin.toolOccurrence !== undefined ||
      !isPlainObject(binding) ||
      binding.conversationId !== row.conversation_id ||
      binding.requestId !== row.request_id ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== operation.projectPath
    )
      return reject();
    const attempt = enhancement as unknown as NativeEnhancedAttemptBinding;
    const goal = readNativeEnhancedGoalState(tx, attempt.ref)?.state;
    const block = readRunBudgetFromBindingJson(row.binding_json);
    const rootBlock = readRunBudgetFromBindingJson(JSON.stringify(original.binding));
    if (
      !goal ||
      goal.family !== 'world-extraction' ||
      goal.input?.role !== origin.role ||
      block.kind !== 'block' ||
      rootBlock.kind !== 'block' ||
      !sameRunBudgetBindingBlock(block.block, rootBlock.block) ||
      revisions['origin-parent-conversation'] !== conversationId
    )
      return reject();
    const selected = nativeEnhancedRole(
      artifact.modelCapture!.roles['source-update-world'],
      capture,
      attempt,
    );
    const expected =
      attempt.phase === 'tvd'
        ? {
            ...selected,
            toolCandidates: [...(selected.toolCandidates ?? []), ...(goal.solverTools ?? [])],
          }
        : selected;
    if (
      (attempt.phase === 'tvd' && !goal.solverTools) ||
      !controlsMatchRoleSelection(
        revisions,
        operation.projectPath,
        selected,
        expected.toolCandidates,
      )
    )
      return reject();
    const mapping = tx.allSync<{
      business_id: string;
      parent_business_id: string | null;
      map_kind: string;
    }>(
      "SELECT business_id,parent_business_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('oneshot','child')",
      operation.projectPath,
      row.conversation_id,
    );
    if (mapping.length !== 1) return reject();
    if (snapshot !== undefined) {
      const member = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
      if (
        member.sessionId !== mapping[0].business_id ||
        member.originalRequestId !== row.request_id ||
        member.rootRole !== origin.role ||
        nativeSourceHash(member.parentOperation ?? null) !==
          nativeSourceHash({ operation, role: origin.role }) ||
        nativeSourceHash(member.enhancedGeneration ?? null) !== nativeSourceHash(capture) ||
        nativeSourceHash(member.roles[origin.role] ?? null) !== nativeSourceHash(expected)
      )
        return reject();
    } else if (
      attempt.phase !== 'tvd' ||
      mapping[0].map_kind !== 'child' ||
      mapping[0].parent_business_id !== operation.sessionId
    )
      return reject();
    return true;
  }

  if (
    isPlainObject(snapshot) &&
    snapshot.rootSource === 'source-update-enhanced-normal' &&
    origin.role === 'source-update-world'
  ) {
    const reject = (): never => {
      throw new Error('native-source-update-history-step-mismatch', {
        cause: {
          conversationId: row.conversation_id,
          requestId: row.request_id,
          invocationKey: snapshot.rootInvocationKey,
          parentRole: origin.role,
        },
      });
    };
    const capture = artifact.modelCapture?.enhancedGeneration;
    const selected = artifact.modelCapture?.roles?.['source-update-world'];
    if (
      !capture ||
      !selected ||
      origin.toolOccurrence !== undefined ||
      !isPlainObject(binding) ||
      binding.conversationId !== row.conversation_id ||
      binding.requestId !== row.request_id ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== operation.projectPath ||
      revisions['origin-parent-conversation'] !== conversationId ||
      typeof snapshot.rootInvocationKey !== 'string'
    )
      return reject();
    const parts = snapshot.rootInvocationKey.split(':');
    if (parts.length !== 3) return reject();
    const [goalId, attemptText, axis] = parts;
    if (!goalId || !/^[1-9]\d*$/.test(attemptText) || !axis) return reject();
    const attemptNum = Number(attemptText);
    if (!Number.isSafeInteger(attemptNum) || attemptNum < 2) return reject();
    const matchedSelection = artifact.packet.selections.find(
      (item) => nativeEnhancedGoalId({ operation, goalKey: `world:${item.chapterId}` }) === goalId,
    );
    if (
      !matchedSelection ||
      !artifact.packet.steps.some(
        (step) =>
          step.chapterId === matchedSelection.chapterId &&
          step.axis === axis &&
          step.role === 'source-update-world',
      )
    )
      return reject();
    const goal = readNativeEnhancedGoalState(tx, {
      operation,
      goalKey: `world:${matchedSelection.chapterId}`,
    })?.state;
    const block = readRunBudgetFromBindingJson(row.binding_json);
    const rootBlock = readRunBudgetFromBindingJson(JSON.stringify(original.binding));
    if (
      !goal ||
      goal.family !== 'world-extraction' ||
      goal.input?.role !== origin.role ||
      !Number.isSafeInteger(goal.normalAttempts) ||
      attemptNum > goal.normalAttempts ||
      block.kind !== 'block' ||
      rootBlock.kind !== 'block' ||
      !sameRunBudgetBindingBlock(block.block, rootBlock.block) ||
      !controlsMatchRoleSelection(
        revisions,
        operation.projectPath,
        selected,
        selected.toolCandidates,
      )
    )
      return reject();
    const mapping = tx.allSync<{
      business_id: string;
      parent_business_id: string | null;
      map_kind: string;
    }>(
      "SELECT business_id,parent_business_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='oneshot'",
      operation.projectPath,
      row.conversation_id,
    );
    if (mapping.length !== 1) return reject();
    let member;
    try {
      member = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
    } catch {
      return reject();
    }
    if (
      member.sessionId !== mapping[0].business_id ||
      member.originalRequestId !== row.request_id ||
      member.rootRole !== origin.role ||
      member.rootSource !== 'source-update-enhanced-normal' ||
      member.rootAttempt !== 1 ||
      nativeSourceHash(member.parentOperation ?? null) !==
        nativeSourceHash({ operation, role: origin.role }) ||
      nativeSourceHash(member.enhancedGeneration ?? null) !== nativeSourceHash(capture) ||
      nativeSourceHash(member.roles[origin.role] ?? null) !== nativeSourceHash(selected)
    )
      return reject();
    return true;
  }

  return false;
}
