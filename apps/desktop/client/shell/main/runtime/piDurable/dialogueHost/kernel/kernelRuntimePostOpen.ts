import { defineExtension, type TaskId } from '@earendil-works/pi-durable';
import {
  buildCodeModeExtension,
  openClosureCodeModeLayer,
  registerCodeModeManifests,
} from '@closure/pi-runtime-host/runtime/codeMode';
import { ClosureAuthorApplicationLane } from '../../../researchAuthor';
import {
  assertChatgptPlanMutationCurrent,
  currentChatgptPlanTurn,
} from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { currentCommitSeq } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
import { runWithBackgroundCompactionValidationScope } from '@closure/pi-runtime-host/runtime/piDurable/derivedSummaryRegistry';
import { CARD_RUNS_EXTENSION_NAME, type TurnOutcome } from '../types/internalHostState';
import type { EnsureHostBudgetHookDeps } from './attemptRunBudgetHook';

export function createPreparationSourceValidator(input: {
  readonly authority: ClosurePiDurableRuntime['authority'];
  readonly actor: string;
  readonly projectPath: string;
  readonly sourceValidators: ReadonlyMap<string, () => void | Promise<void>>;
}) {
  const { authority, actor, projectPath, sourceValidators } = input;
  return async (conversationId: string, context?: { readonly phase?: string }): Promise<void> => {
    const current = authority.adjudicateMirror('conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    const isBackgroundAutoCompaction =
      context?.phase === 'compaction-summary' &&
      current.ok &&
      current.binding.revisions['closure.maintenance-kind'] !== 'manual-compaction';
    const validate = sourceValidators.get(conversationId);
    if (validate !== undefined) {
      if (isBackgroundAutoCompaction) {
        await runWithBackgroundCompactionValidationScope(conversationId, () => validate());
      } else {
        await validate();
      }
    } else if (
      current.ok &&
      current.binding.revisions['closure.operation-source-validation'] === 'required'
    ) {
      throw new Error('native-operation-source-validator-unavailable');
    }
  };
}

export async function wireOpenedKernelRuntime(
  runtime: ClosurePiDurableRuntime,
  deps: EnsureHostBudgetHookDeps,
): Promise<void> {
  const { core, readNativeAuthorityChainInTx } = deps;
  const {
    options,
    mutable,
    late,
    projectPath,
    actor,
    now,
    context,
    codeModeOptions,
    documentToolDeliveries,
    sourceValidators,
    cardRunTask,
  } = core;

  // Seal host synchronously when pi-durable fails/closes internally (no Session API calls inside subscribeClose).
  runtime.harness.subscribeClose(() => {
    if (mutable.closing !== undefined) return;
    mutable.runtimeFailed = true;
    if (mutable.state?.runtime === runtime) mutable.state.closed = true;
  });
  void runtime.harness.closed.then((end) => {
    if (end.kind === 'failed') mutable.runtimeFailureError = end.error;
    if (mutable.closing !== undefined) return;
    mutable.runtimeFailed = true;
    if (mutable.state?.runtime === runtime) mutable.state.closed = true;
    late.onRuntimeUnexpectedClose?.(end.kind === 'failed' ? end.error : undefined);
  });

  runtime.adapter.appendBeforeCommitHook((tx) => {
    const commitSeq = currentCommitSeq(tx);
    const entryRows =
      commitSeq === undefined
        ? []
        : tx.allSync<{ conversation_id: number }>(
            'SELECT DISTINCT conversation_id FROM entries WHERE commit_seq = ?',
            commitSeq,
          );
    const planTurn = currentChatgptPlanTurn();
    if (
      entryRows.length === 0 &&
      planTurn?.lease.signal.aborted &&
      mutable.state?.activeTurns.get(planTurn.conversationId)?.abort.aborted &&
      runtime.services.chatgptPlanTurnFor(planTurn.conversationId) === planTurn
    )
      return;
    assertChatgptPlanMutationCurrent({
      entryConversationIds: entryRows.map((row) => String(row.conversation_id)),
      lookup: (cid) => runtime.services.chatgptPlanTurnFor(cid),
      activeCount: runtime.services.activeChatgptPlanTurnCount(),
    });
  });

  runtime.adapter.appendBeforeCommitHook((tx) => {
    for (const [taskId, delivery] of documentToolDeliveries) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(taskId))
          ?.record ?? 'null',
      );
      const entryId =
        task?.state?.status === 'terminal' ? task.state.outcome?.result?.entryId : undefined;
      if (entryId === undefined) {
        if (task?.state?.status === 'terminal' && task.state.outcome?.status === 'faulted') {
          delivery.release();
          documentToolDeliveries.delete(taskId);
        }
        continue;
      }
      const row = tx.getSync<{ record: string; commit_seq: number }>(
        'SELECT record,commit_seq FROM entries WHERE id=?',
        entryId,
      );
      if (!row) continue;
      const entry = JSON.parse(row.record);
      if (entry.kind !== 'pi.tool-result' || String(entry.byTaskId) !== taskId) continue;
      if (row.commit_seq === currentCommitSeq(tx) && entry.model?.[0]?.isError !== true) {
        delivery.assertCurrent();
        delivery.release();
        documentToolDeliveries.delete(taskId);
      }
      if (row.commit_seq !== currentCommitSeq(tx) || entry.model?.[0]?.isError === true) {
        delivery.release();
        documentToolDeliveries.delete(taskId);
      }
    }
  });

  runtime.services.setPreparationSourceValidator(
    createPreparationSourceValidator({
      authority: runtime.authority,
      actor,
      projectPath,
      sourceValidators,
    }),
  );

  runtime.registry.install(
    defineExtension({ name: CARD_RUNS_EXTENSION_NAME, tasks: [cardRunTask] }),
  );

  if (codeModeOptions !== undefined) {
    const codeModeLayer =
      codeModeOptions.layer ??
      openClosureCodeModeLayer({ adapter: runtime.adapter, projectPath, now });
    mutable.codeModeLayerRef = codeModeLayer;
    runtime.registry.install(
      buildCodeModeExtension({
        deps: { services: runtime.services, authority: runtime.authority },
        layer: codeModeLayer,
        projectPath,
        actor,
        ...(codeModeOptions.localTools ? { localTools: [...codeModeOptions.localTools] } : {}),
        ...(codeModeOptions.globalTools ? { globalTools: [...codeModeOptions.globalTools] } : {}),
        ...(codeModeOptions.mcpLeaves ? { mcpLeaves: [...codeModeOptions.mcpLeaves] } : {}),
        ...(codeModeOptions.budgets ? { budgets: codeModeOptions.budgets } : {}),
        ...(codeModeOptions.scriptVersion ? { scriptVersion: codeModeOptions.scriptVersion } : {}),
      }),
    );
    registerCodeModeManifests(runtime.authority, {
      ...(codeModeOptions.localTools ? { localTools: [...codeModeOptions.localTools] } : {}),
      ...(codeModeOptions.globalTools ? { globalTools: [...codeModeOptions.globalTools] } : {}),
    });
    codeModeOptions.onInstalled?.({
      services: runtime.services,
      authority: runtime.authority,
    });
  }

  if (options.authorApplication !== undefined) {
    new ClosureAuthorApplicationLane({
      projectPath,
      actor,
      now,
      context,
      getRuntime: () => mutable.state?.runtime,
      qualifyNativeAuthorSession: (tx, sessionId) => {
        if (!mutable.state) throw new Error('native-author-host-unavailable');
        const mappings = tx.allSync<{ conversation_id: string }>(
          `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child')`,
          projectPath,
          sessionId,
        );
        if (mappings.length !== 1) throw new Error('native-author-session-map-unavailable');
        readNativeAuthorityChainInTx(mutable.state, tx, mappings[0].conversation_id, ['readonly']);
      },
      qualifyNativeToolSource: (tx, source, publication) => {
        if (!mutable.state) throw new Error('native-author-host-unavailable');
        late.qualifyNativeAuthorSourceInTx(mutable.state, tx, source, publication);
      },
      ...(options.onAuthorApplyPreSettle === undefined
        ? {}
        : { onAuthorApplyPreSettle: options.onAuthorApplyPreSettle }),
    });
  }

  // Idempotently settle orphaned running card runs whose task was never bound or already terminated.
  runtime.adapter.transactionSync((tx) => {
    tx.runSync(
      `UPDATE closure_pi_card_runs SET status = 'failed', updated_at_ms = ?
       WHERE project_path = ? AND status = 'running' AND native_task_id IS NULL`,
      now(),
      projectPath,
    );
  });
  const boundRunning = await runtime.adapter.all<{ run_id: string; native_task_id: string }>(
    `SELECT run_id, native_task_id FROM closure_pi_card_runs
     WHERE project_path = ? AND status = 'running' AND native_task_id IS NOT NULL`,
    projectPath,
  );
  for (const row of boundRunning) {
    const taskRecord = await runtime.harness.getTask(
      Number(row.native_task_id) as unknown as TaskId<TurnOutcome>,
      context,
    );
    if (taskRecord === undefined) {
      runtime.adapter.transactionSync((tx) => {
        tx.runSync(
          `UPDATE closure_pi_card_runs SET status = 'failed', updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
          now(),
          row.run_id,
        );
      });
      continue;
    }
    if (taskRecord.state.status !== 'terminal') continue;
    const outcome = taskRecord.state.outcome;
    const finalStatus =
      outcome.status === 'completed'
        ? 'completed'
        : outcome.status === 'aborted'
          ? 'aborted'
          : 'failed';
    runtime.adapter.transactionSync((tx) => {
      tx.runSync(
        `UPDATE closure_pi_card_runs SET status = ?, updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
        finalStatus,
        now(),
        row.run_id,
      );
    });
  }
}
