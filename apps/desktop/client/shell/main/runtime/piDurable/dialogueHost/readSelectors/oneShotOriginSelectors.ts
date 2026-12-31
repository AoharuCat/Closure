import { readExternalNativeCompletion } from '@closure/pi-runtime-host/runtime/piDurable/nativeCompletionFacts';
import {
  type NativeLiveToolProducer,
  type NativeOriginalRequestWitness,
  type NativeReadContextIdentity,
  readNativeOriginalRequestWitness,
  readNativeReadContextIdentity,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { RUN_BUDGET_TASK_HOLD_SCAN_LIMIT, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeOriginalOriginInput,
  type NativeOwnerReadContext,
  sessionRefusal,
} from '../types/ownerGuards';
import type { createAuthorityAndAncestrySelectors } from './authorityAndAncestry';
import type { createOriginalProducerSelector } from './originalProducerSelector';

export function createOneShotOriginSelectors(deps: {
  projectPath: string;
  actor: string;
  readOriginalProducerInTx: ReturnType<typeof createOriginalProducerSelector>;
  readOriginalAncestryInTx: ReturnType<
    typeof createAuthorityAndAncestrySelectors
  >['readOriginalAncestryInTx'];
}) {
  const { projectPath, actor, readOriginalProducerInTx, readOriginalAncestryInTx } = deps;

  const readOneShotOriginInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited = new Set<string>(),
  ): NativeOriginalRequestWitness & {
    conversationId: string;
    liveProducer?: NativeLiveToolProducer;
  } => {
    const facts = readOriginalProducerInTx(host, tx, input, visited);
    const { conversationId, liveProducer, binding, current, costTaskId, invocationDiagnostics } =
      facts;
    const activeExternal = host.activeExternal(conversationId);
    const rows = facts.unansweredChapterLocalRoot
      ? tx.allSync<{ attempt_id: string; outcome_json: string | null; status: string }>(
          `SELECT attempt_id, outcome_json, status FROM closure_pi_attempts WHERE conversation_id = ? AND status != 'denied'
           AND phase NOT LIKE 'enhanced-decision:%'
           LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
          conversationId,
        )
      : tx.allSync<{ attempt_id: string; outcome_json: string | null; status: string }>(
          `SELECT attempt_id, outcome_json, status FROM closure_pi_attempts WHERE conversation_id = ? AND task_id = ? AND status != 'denied'
           AND phase NOT LIKE 'enhanced-decision:%'
           LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
          conversationId,
          String(costTaskId),
        );
    const holds = rows.map((row) => ({
      ...row,
      nativeCompletionQualified:
        readExternalNativeCompletion(tx, {
          attemptId: row.attempt_id,
          conversationId,
          originalRequestId: input.originalRequestId,
          outcome: JSON.parse(row.outcome_json ?? 'null'),
        }) !== undefined,
    }));
    if (holds.length > RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)
      return sessionRefusal('native-one-shot-original-hold-window-exhausted');
    const chapterContinuation = host.chapterContinuation(
      tx,
      input.sessionId,
      input.originalRequestId,
    );
    const witness = readNativeOriginalRequestWitness({
      ...input,
      conversationId,
      bindingJson: binding?.binding_json,
      ...(chapterContinuation === undefined ? {} : { chapterContinuation }),
      current: current.binding,
      actor,
      projectPath,
      holds,
      fallbacks: input.fallbacks,
      maxOutputTokens: input.maxOutputTokens,
      planId: input.planId,
      ...(facts.enhancedPreflight ? { enhancedPreflight: true } : {}),
      ...(facts.unansweredChapterLocalRoot ? { unansweredChapterLocalRoot: true } : {}),
      ...(facts.crashedWriteChapterParent ? { crashedWriteChapterParent: true } : {}),
      ...(activeExternal &&
      activeExternal.taskId === String(costTaskId) &&
      (!invocationDiagnostics?.length ||
        invocationDiagnostics[0].details?.invocationAttemptId === activeExternal.attemptId)
        ? { cliInFlight: true }
        : {}),
      ...(input.acceptedToolSource === undefined ? {} : { acceptedToolRead: true }),
    });
    const nested = readOriginalAncestryInTx(host, tx, input, facts, witness);
    if (nested) {
      const parent = readOneShotOriginInTx(host, tx, nested.input, visited);
      if (
        nested.explicitParent !== parent.conversationId ||
        !sameRunBudgetBindingBlock(parent.block, witness.block)
      )
        return sessionRefusal('native-one-shot-original-parent-domain-mismatch');
    }
    return { ...witness, conversationId, ...(liveProducer !== undefined ? { liveProducer } : {}) };
  };

  /** Local read identity only. Paid readers continue through readOneShotOriginInTx. */
  const readReadContextOriginInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited = new Set<string>(),
  ): NativeReadContextIdentity & {
    conversationId: string;
    liveProducer?: NativeLiveToolProducer;
  } => {
    const facts = readOriginalProducerInTx(host, tx, input, visited);
    const { conversationId, liveProducer, binding, current } = facts;
    const chapterContinuation = host.chapterContinuation(
      tx,
      input.sessionId,
      input.originalRequestId,
    );
    const witness = readNativeReadContextIdentity({
      ...input,
      conversationId,
      bindingJson: binding?.binding_json,
      ...(chapterContinuation === undefined ? {} : { chapterContinuation }),
      current: current.binding,
      actor,
      projectPath,
      fallbacks: input.fallbacks,
      maxOutputTokens: input.maxOutputTokens,
      planId: input.planId,
    });
    const nested = readOriginalAncestryInTx(host, tx, input, facts, witness);
    if (nested) {
      const parent = readReadContextOriginInTx(host, tx, nested.input, visited);
      if (
        nested.explicitParent !== parent.conversationId ||
        !sameRunBudgetBindingBlock(parent.block, witness.block)
      )
        return sessionRefusal('native-one-shot-original-parent-domain-mismatch');
    }
    return { ...witness, conversationId, ...(liveProducer !== undefined ? { liveProducer } : {}) };
  };

  return {
    readOneShotOriginInTx,
    readReadContextOriginInTx,
  };
}
