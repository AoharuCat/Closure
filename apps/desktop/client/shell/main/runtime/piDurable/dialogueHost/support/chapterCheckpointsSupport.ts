import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { nativeEnhancedBudgetInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import { chapterGoalLocator } from '../../nativeEnhancedChapter';
import {
  nativeEnhancedGoalId,
  type NativeEnhancedGoalState,
  nativeEnhancedGoalView,
  readNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  MANUAL_CHAPTER_REVISION,
  readNativeManualChapterInTx,
} from '../../nativeManualChapterAction';
import { OPERATION_ORIGIN_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { assertNativeOperationToolsSettledInTx, nativeSourceHash } from '../../nativeOperationTool';
import {
  isPlainObject,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import {
  cliObservedBudgetSchema,
  type PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createChapterExecutionQualify } from './chapterExecutionQualify';
import type { createChapterReadonlyFallback } from './chapterReadonlyFallback';
import type { createChapterAuthorProof } from './chapterAuthorProof';

export function createChapterCheckpointsSupport(
  kernel: HostKernel,
  state: SupportState,
  deps: {
    qualifyChapterExecution: ReturnType<typeof createChapterExecutionQualify>;
    readReadonlyFallbackInTx: ReturnType<typeof createChapterReadonlyFallback>;
    chapterAuthorProof: ReturnType<typeof createChapterAuthorProof>;
  },
) {
  const {
    actor,
    exactOperationBindingInTx,
    externalTurns,
    mutable,
    now,
    projectOperationUsageInTx,
    projectPath,
  } = kernel;
  const {
    enhancedGoalControllers,
    enhancedGoalContinuationControllers,
    chapterAuthorActive,
    chapterCancellationCaptures,
    chapterCancellationWrites,
    chapterAuthorIntakes,
    chapterOperationKey,
    inChapterAuthorScope,
  } = state;
  const { qualifyChapterExecution, readReadonlyFallbackInTx, chapterAuthorProof } = deps;
  const chapterCheckpoints = createNativeChapterCheckpointStore({
    projectPath,
    now,
    isLiveRunning: (tx, parentSessionId, _row, operation) => {
      const key = chapterOperationKey(operation);
      if (
        chapterCancellationCaptures.has(key) ||
        chapterAuthorActive.has(key) ||
        chapterCancellationWrites.has(key)
      )
        return true;
      const host = mutable.state;
      if (!host || host.closed) return false;
      const checkIds =
        chapterAuthorIntakes.length > 0
          ? [operation.sessionId]
          : [parentSessionId, operation.sessionId];
      const placeholders = checkIds.map(() => '?').join(',');
      const maps = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id IN (${placeholders}) AND map_kind IN ('session','child','oneshot')`,
        projectPath,
        ...checkIds,
      );
      return maps.some(
        (m) => host.activeTurns.has(m.conversation_id) || externalTurns.has(m.conversation_id),
      );
    },
    qualify: (tx, operation, cancelling, parentSessionId, snapshot) =>
      inChapterAuthorScope(chapterAuthorProof(tx, operation, parentSessionId, snapshot), () => {
        const host = mutable.state;
        if (!host || host.closed)
          return sessionRefusal('native-chapter-checkpoint-host-unavailable');
        const original = exactOperationBindingInTx(
          host,
          tx,
          operation,
          cancelling ? 'history' : false,
        );
        if (original.snapshot.rootSource !== 'chapter-chain')
          return sessionRefusal('native-chapter-checkpoint-source-unsupported');
        if (!cancelling) assertNativeOperationToolsSettledInTx(tx, original.lineage);
        let deadlineMs: number | undefined;
        for (const ref of original.lineage) {
          // The recursive exact qualification above already validated each live occurrence.
          // Re-entering a placed parent without its occurrence would require a final answer.
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            ref.sessionId,
          );
          const row =
            maps.length === 1
              ? tx.getSync<{ binding_json: string }>(
                  'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                  maps[0].conversation_id,
                  ref.originalRequestId,
                )
              : undefined;
          const frozen = JSON.parse(row?.binding_json ?? 'null');
          if (
            !isPlainObject(frozen) ||
            !isPlainObject(frozen.authority) ||
            !isPlainObject(frozen.authority.revisions)
          )
            return sessionRefusal('native-chapter-checkpoint-lineage-binding-unavailable');
          if (frozen.authority.revisions[MANUAL_CHAPTER_REVISION] !== undefined) {
            const manual = readNativeManualChapterInTx(tx, ref, actor);
            if (
              manual.conversationId !== maps[0].conversation_id ||
              manual.author.packetSha256 !== frozen.authority.revisions[MANUAL_CHAPTER_REVISION]
            )
              return sessionRefusal('native-manual-chapter-checkpoint-binding-mismatch');
            continue; // A genuine author write has no generation/CLI controls to invent.
          }
          const controls = JSON.parse(
            String(frozen.authority.revisions[TURN_CONTROLS_REVISION]),
          ) as NativeTurnControls;
          if (controls.cliBudget !== undefined) {
            const budget = cliObservedBudgetSchema.parse(controls.cliBudget);
            deadlineMs = Math.min(deadlineMs ?? Infinity, budget.deadlineMs);
          }
        }
        const binding = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          original.conversationId,
          operation.originalRequestId,
        );
        if (!binding) return sessionRefusal('native-chapter-checkpoint-binding-unavailable');
        const cancelled =
          tx.getSync<{ cancelled: number }>(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            original.conversationId,
          )?.cancelled === 1;
        const execution = qualifyChapterExecution(tx, original, parentSessionId, cancelling);
        if (
          execution.cancelledOwner ||
          chapterCancellationWrites.has(chapterOperationKey(operation))
        )
          exactOperationBindingInTx(host, tx, operation, true);
        return {
          actor,
          bindingHash: nativeSourceHash(JSON.parse(binding.binding_json)),
          ...execution,
          cancelled,
          ...(chapterCancellationWrites.has(chapterOperationKey(operation))
            ? { capturedCancellation: true as const }
            : {}),
          ...(deadlineMs === undefined ? {} : { deadlineMs }),
        };
      }),
    qualifyExplicitAbortHistory: (tx, operation, parentSessionId) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('native-chapter-checkpoint-host-unavailable');
      // Requalify the immutable original and its revocation, without requiring its
      // old filesystem basis to become current after a separate author edit.
      const original = exactOperationBindingInTx(host, tx, operation, true);
      if (
        original.snapshot.rootSource !== 'chapter-chain' ||
        qualifyChapterExecution(tx, original, parentSessionId, true).acceptedOwner !== true
      )
        return sessionRefusal('native-chapter-checkpoint-aborted-history-owner-not-accepted');
      assertNativeOperationToolsSettledInTx(tx, original.lineage);
    },
    qualifyReadonlyFallbackTransition: (tx, previous, next) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('native-chapter-checkpoint-host-unavailable');
      const original = exactOperationBindingInTx(host, tx, previous, false);
      const successor = exactOperationBindingInTx(host, tx, next, false);
      const origin = JSON.parse(
        successor.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
      ) as ConfiguredOrigin;
      if (
        !isPlainObject(origin) ||
        origin.kind !== 'operation' ||
        !origin.readonlyFallback ||
        !sameRunBudgetBindingBlock(original.block, successor.block)
      )
        return sessionRefusal('native-chapter-checkpoint-operation-swapped');
      // Captured root must match this checkpoint's immutable previous operation.
      const proof = origin.readonlyFallback;
      const captured = readReadonlyFallbackInTx(
        host,
        tx,
        proof.failed,
        proof.target,
        successor.snapshot,
        true,
        previous,
      );
      if (nativeSourceHash(captured.facts) !== nativeSourceHash(proof.facts))
        return sessionRefusal('native-writer-readonly-fallback-proof-changed');
    },
  });
  const enhancedChapterContinuationPendingInTx = (
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    saved: NativeEnhancedGoalState,
  ): boolean => {
    if (
      !saved.completed ||
      saved.publication.status !== 'confirmed' ||
      !['write', 'revise'].includes(saved.family) ||
      !ref.goalKey.startsWith('chapter:{')
    )
      return false;
    const locator = chapterGoalLocator(ref.goalKey);
    const checkpoint = chapterCheckpoints.read(tx, {
      projectPath,
      parentSessionId: locator.sessionId,
      expectedRunId: locator.runId,
      forCancellation: true,
    });
    if (
      !checkpoint ||
      nativeSourceHash(checkpoint.operation) !== nativeSourceHash(ref.operation) ||
      !isPlainObject(checkpoint.snapshot)
    )
      return false;
    const snapshot = checkpoint.snapshot;
    if (
      snapshot.status !== 'paused' &&
      !(snapshot.status === 'error' && snapshot.resumable === true)
    )
      return false;
    if (!isPlainObject(snapshot.artifacts)) return false;
    const descriptor = snapshot.artifacts.native_enhanced_chapter;
    if (
      !isPlainObject(descriptor) ||
      descriptor.input === undefined ||
      saved.input === undefined ||
      nativeSourceHash(descriptor.input) !== nativeSourceHash(saved.input)
    )
      return false;
    if (descriptor.deliveryMode === 'final-review-candidate') {
      const candidate = snapshot.artifacts.native_enhanced_discussion_candidate;
      return (
        isPlainObject(candidate) &&
        saved.publication.receipt !== undefined &&
        nativeSourceHash(candidate) === nativeSourceHash(saved.publication.receipt)
      );
    }
    if (descriptor.deliveryMode === 'discussion-candidate') return false;
    const landing = snapshot.artifacts.native_manual_pre_extraction_landing;
    return (
      isPlainObject(landing) &&
      landing.result !== undefined &&
      saved.publication.receipt !== undefined &&
      nativeSourceHash(landing.result) === nativeSourceHash(saved.publication.receipt)
    );
  };

  const enhancedOriginalWorkflowPendingInTx = (
    _host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
    saved: NativeEnhancedGoalState,
  ): boolean => {
    return enhancedChapterContinuationPendingInTx(tx, ref, saved);
  };
  const enhancedGoalViewInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRunInput['ref'],
  ) => {
    const root = exactOperationBindingInTx(host, tx, ref.operation, 'history');
    const record = readNativeEnhancedGoalState(tx, ref);
    if (!record) return undefined;
    const key = nativeEnhancedGoalId(ref);
    const running =
      enhancedGoalControllers.has(key) || enhancedGoalContinuationControllers.has(key);
    const base = nativeEnhancedGoalView(ref, record, running);
    const workflowPending = enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state);
    const view = workflowPending
      ? { ...base, canContinue: !running, originalWorkflowPending: true }
      : base;
    const effectiveBudget = nativeEnhancedBudgetInTx(tx, root.rawBlock);
    const multiUnit = effectiveBudget.multiUnit;
    const usageRoot = root.lineage[root.lineage.length - 1] ?? ref.operation;
    if (multiUnit) {
      const usage = projectOperationUsageInTx(host, tx, [usageRoot]);
      if (!usage.budgetUnits) throw new Error('native-enhanced-budget-projection-unavailable');
      return { ...view, budget: { caps: multiUnit.limits, ...usage.budgetUnits } };
    }
    if (effectiveBudget.ceilingTokens > 0) {
      const usage = projectOperationUsageInTx(host, tx, [usageRoot]);
      return {
        ...view,
        budget: {
          caps: { tokens: effectiveBudget.ceilingTokens },
          known: { tokens: usage.totalTokens },
          held: { tokens: usage.heldTokens },
          hasUnknown: usage.hasUnknown,
          hasViolation: usage.hasViolation,
        },
      };
    }
    return view;
  };
  return {
    chapterCheckpoints,
    enhancedChapterContinuationPendingInTx,
    enhancedOriginalWorkflowPendingInTx,
    enhancedGoalViewInTx,
  };
}
