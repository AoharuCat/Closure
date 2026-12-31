import {
  runPostDoneSummaryMaintenance,
  verifySummaryOriginInTx,
  verifySummaryPlacementInTx,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurnLifecycleHelpers';
import {
  appendMissingVerbatimConstraintsToInstructions,
  buildCompactionInstructions,
  extractVerbalConstraintsFromNativeEntries,
  isLcmCompactionInstructions,
} from '@closure/pi-runtime-host/runtime/lcm/summarizerPrompt';
import { PiRunBudgetReseedError, PiSubmissionConflictError } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import { discardNeverAdmittedTurnIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeEmptyOperationMap';
import type { SolverVisibility } from '../../nativeEnhancedVisibility';
import { isHostShutdownCause } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import type { ProjectHostState, TurnOutcome } from '../types/internalHostState';
import { nativeId } from '../types/ownerGuards';
import { withAbortSignal } from '@earendil-works/chord/context';
import { ConversationBusy, type TaskId } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { createTurnHelpers, ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { TurnPreflightReady } from './executeTurnPreflight';

export function createExecuteTurnSubmitAndSettle(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  tools: HostToolsAndProjection,
  deps: {
    isHostClosingOrClosed: ReturnType<typeof createTurnHelpers>['isHostClosingOrClosed'];
  },
) {
  const {
    actor,
    chapterParentSourceGuards,
    externalTurns,
    log,
    mutable,
    now,
    operationBinders,
    projectPath,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
    workbenchCheckpoints,
    workbenchInputs,
  } = kernel;
  const { enhancedSolverVisibility, resolveRefusalRollbackPolicy } = enhanced;
  const { nativeUserContent, stepRequestStartMs } = tools;
  const { isHostClosingOrClosed } = deps;

  return async function submitAndSettleTurn(params: {
    host: ProjectHostState;
    input: ExecuteTurnInput;
    preflight: TurnPreflightReady;
    turnToken: ProjectHostState['activeTurns'] extends Map<string, infer V> ? V : never;
    projection: ReturnType<HostToolsAndProjection['startProjection']>;
    solverVisibility: SolverVisibility | undefined;
    releaseExternal: (() => void) | undefined;
    releaseActiveExternal: (() => void) | undefined;
    preparedTurns: Set<import('@closure/shared-contracts').CliPreparedTurn>;
    setExternalCloseError: (err: unknown) => void;
  }): Promise<TurnOutcome> {
    const {
      host,
      input,
      preflight,
      turnToken,
      projection,
      solverVisibility,
      releaseExternal,
      releaseActiveExternal,
      preparedTurns,
      setExternalCloseError,
    } = params;
    const { assignmentHash, conversationId, plan, saved } = preflight;
    let externalCloseError: unknown;
    try {
      let aborted = false;
      const onAbort = (): void => {
        aborted = true;
        void input.conversation.abort(host.context).catch((error) => {
          log(
            `pi dialogue host: abort failed for ${conversationId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      };
      if (input.abort.aborted) onAbort();
      else input.abort.addEventListener('abort', onAbort, { once: true });

      try {
        // configure/seedHistory await 窗口内中止同样不得进入提交（同上短路语义）。
        if (input.abort.aborted) return { status: 'aborted' };
        if (input.compaction !== undefined) {
          await input.validateSource?.();
          const entryRows = await host.runtime.adapter.all<{ record: string }>(
            'SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC',
            Number(conversationId),
          );
          const nativeHistory = extractVerbalConstraintsFromNativeEntries(
            entryRows.map((row) => row.record),
          );
          const rawCompactionInstructions = input.compaction.instructions;
          const compactionInstructions = isLcmCompactionInstructions(rawCompactionInstructions)
            ? appendMissingVerbatimConstraintsToInstructions(
                rawCompactionInstructions!,
                nativeHistory.constraints,
              )
            : buildCompactionInstructions({
                targetTokens: Math.min(
                  Math.max(512, Math.floor((input.maxOutputTokens ?? 2_000) * 0.75)),
                  2_500,
                ),
                condensed: nativeHistory.hasPriorCompaction,
                ...(rawCompactionInstructions?.trim()
                  ? { customInstructions: rawCompactionInstructions.trim() }
                  : {}),
                ...(nativeHistory.constraints.length > 0
                  ? { verbatimConstraints: nativeHistory.constraints }
                  : {}),
              });
          const taskId = await input.conversation.compact(compactionInstructions, host.context);
          const cancelTask = () => {
            void host.runtime.harness
              .abortTask(taskId, host.context)
              .catch((error) => log(`native compaction abort: ${String(error)}`));
          };
          if (input.abort.aborted) cancelTask();
          else input.abort.addEventListener('abort', cancelTask, { once: true });
          try {
            const task = await host.runtime.harness.waitForTask(taskId, host.context);
            const externalFailure = externalTurns.get(conversationId)?.failureOutcome();
            if (externalFailure?.kind === 'error')
              return { status: 'error', error: externalFailure.message };
            if (task.state.status !== 'terminal')
              return { status: 'error', error: 'native-compaction-task-not-terminal' };
            const taskOutcome = task.state.outcome;
            if (
              input.abort.aborted ||
              taskOutcome.status === 'aborted' ||
              isHostClosingOrClosed(host)
            )
              return { status: 'aborted' };
            if (taskOutcome.status !== 'completed') {
              externalTurns
                .get(conversationId)
                ?.markNativeBoundaryStopped('native-compaction-failed');
              return {
                status: 'error',
                error:
                  externalTurns.get(conversationId)?.failureOutcome()?.message ??
                  `native-compaction-failed:${taskOutcome.status === 'failed' ? taskOutcome.error.message : taskOutcome.status}`,
              };
            }
            await input.validateSource?.();
            const result = taskOutcome.result;
            let entryId = result.entryId;
            if (result.submissionId !== undefined) {
              const placed = await host.runtime.adapter.get<{ id: number; record: string }>(
                'SELECT id, record FROM submissions WHERE id = ?',
                result.submissionId,
              );
              const record = placed ? JSON.parse(placed.record) : undefined;
              if (
                !record ||
                record.type !== 'write' ||
                record.status !== 'done' ||
                record.requestId !== `compaction:${taskId}` ||
                !Number.isSafeInteger(record.entry)
              )
                throw new Error('native-compaction-placement-unavailable');
              entryId = record.entry;
            }
            externalTurns.get(conversationId)?.markNativeCompactionCompleted();
            return {
              status: 'completed',
              ...(entryId === undefined ? {} : { answerEntryId: String(entryId) }),
            };
          } finally {
            input.abort.removeEventListener('abort', cancelTask);
          }
        }
        const submission = await input.conversation.submit(
          {
            type: 'input',
            content: input.content,
            requestId: input.requestId,
            whenBusy: 'reject',
          },
          host.context,
        );
        const settled = await submission.wait(host.context);
        await workbenchInputs.retire(conversationId);
        if (settled.status === 'done') {
          const external = externalTurns.get(conversationId);
          await external?.markNativeCompleted();
          try {
            await external?.retireCompletedGeneration();
          } catch (error) {
            externalCloseError ??= error;
            log('pi dialogue host: owned completed generation retire failed');
          }
          if (external?.supportsSummaryCarrier) {
            const joinContext = withAbortSignal(external.completionSignal, host.context);
            await runPostDoneSummaryMaintenance({
              seal: () => external.sealSummaryAdmissions(),
              inspectOrigin: (record) =>
                host.runtime.adapter.transactionSyncQueued((tx) =>
                  verifySummaryOriginInTx(tx, {
                    conversationId,
                    nativeConversationId: nativeId(conversationId),
                    actor,
                    attemptId: record.attemptId,
                    taskId: record.taskId,
                    nativeTaskId: nativeId(record.taskId),
                    carrierAttempt: record.carrier.attempt,
                    modelProvider: record.carrier.model.provider,
                    modelId: record.carrier.model.modelId,
                    originalRequestId: record.originalRequestId,
                  }),
                ),
              waitAndVerify: async (record) => {
                let task;
                try {
                  task = await host.runtime.harness.waitForTask(
                    nativeId(record.taskId) as TaskId,
                    joinContext,
                  );
                } finally {
                  external.finishSealedRollingTask(record.taskId);
                }
                if (task.state.status !== 'terminal')
                  throw new Error('cli-native-summary-join-not-terminal');
                const outcomeStatus = task.state.outcome.status;
                if (outcomeStatus === 'completed') {
                  const finalRecord =
                    external.latestSummaryAdmissionForTask(record.taskId) ?? record;
                  const result =
                    task.state.status === 'terminal' && task.state.outcome.status === 'completed'
                      ? task.state.outcome.result
                      : undefined;
                  await host.runtime.adapter.transactionSyncQueued((tx) => {
                    if (finalRecord.attemptId !== record.attemptId) {
                      verifySummaryOriginInTx(tx, {
                        conversationId,
                        nativeConversationId: nativeId(conversationId),
                        actor,
                        attemptId: finalRecord.attemptId,
                        taskId: finalRecord.taskId,
                        nativeTaskId: nativeId(finalRecord.taskId),
                        carrierAttempt: finalRecord.carrier.attempt,
                        modelProvider: finalRecord.carrier.model.provider,
                        modelId: finalRecord.carrier.model.modelId,
                        originalRequestId: finalRecord.originalRequestId,
                      });
                    }
                    verifySummaryPlacementInTx(tx, {
                      conversationId,
                      nativeConversationId: nativeId(conversationId),
                      attemptId: finalRecord.attemptId,
                      taskId: finalRecord.taskId,
                      firstKept: finalRecord.carrier.firstKept,
                      result,
                    });
                  });
                }
                return { outcomeStatus };
              },
              validateFinal: async () => {
                await input.validateSource?.();
                await external.assertCompletionCurrent();
              },
              abortTask: (taskId) =>
                host.runtime.harness.abortTask(nativeId(taskId) as TaskId, host.context),
              isOuterAborted: () => aborted || input.abort.aborted,
              log,
            });
          }
          return { status: 'completed', answerEntryId: String(settled.answer) };
        }
        // turn 终局 surface：native generation 已放弃，清会话级 unknownPresent hold（保留 task unknown 账）。
        host.runtime.services.clearUnknownPresent(conversationId);
        if (aborted || isHostClosingOrClosed(host)) return { status: 'aborted' };
        const externalFailure = externalTurns.get(conversationId)?.failureOutcome();
        if (externalFailure?.kind === 'error')
          return { status: 'error', error: externalFailure.message };
        if (settled.reason === 'aborted') return { status: 'aborted' };
        if (externalFailure === undefined && settled.reason === 'domain-wait') {
          // A source/preparation fault is not an ordinary native boundary.
          // Recheck the real source before classifying bounded provider cleanup.
          await sourceValidators.get(conversationId)?.();
          input.abort.throwIfAborted();
          externalTurns
            .get(conversationId)
            ?.markNativeBoundaryStopped(
              `native-boundary:${settled.reason}${typeof settled.detail === 'string' ? ':' + settled.detail : ''}`,
            );
        }
        // unanswered 的 detail 随行，使轮数保险丝与 provider model_error 可区分。
        const detailText =
          typeof settled.detail === 'string' && settled.detail !== '' ? `: ${settled.detail}` : '';
        return { status: 'error', error: `unanswered: ${settled.reason}${detailText}` };
      } catch (error) {
        if (
          aborted ||
          isHostClosingOrClosed(host) ||
          (!mutable.runtimeFailed && isHostShutdownCause(error))
        )
          return { status: 'aborted' };
        if (error instanceof ConversationBusy) {
          return { status: 'error', error: 'conversation-busy' };
        }
        if (error instanceof PiSubmissionConflictError) {
          return { status: 'error', error: `submission-conflict: ${error.message}` };
        }
        if (error instanceof PiRunBudgetReseedError) {
          return { status: 'error', error: `run-budget-reseed-conflict: ${error.message}` };
        }
        // native requestId 复用冲突归一到 submission-conflict 家族。
        const messageText = error instanceof Error ? error.message : String(error);
        if (messageText.includes('submission-payload-conflict')) {
          return { status: 'error', error: `submission-conflict: ${messageText}` };
        }
        return {
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        input.abort.removeEventListener('abort', onAbort);
        await projection.stop();
      }
    } finally {
      const external = externalTurns.get(conversationId);
      if (releaseExternal) {
        try {
          await external?.close();
        } catch (error) {
          externalCloseError ??= error;
          setExternalCloseError(error);
          log('pi dialogue host: owned external cleanup failed');
        } finally {
          releaseActiveExternal?.();
          releaseExternal();
          externalTurns.delete(conversationId);
        }
      }
      // Also owns preparations rejected after qualification but before carrier binding.
      for (const prepared of preparedTurns) {
        try {
          await prepared.close();
        } catch (error) {
          externalCloseError ??= error;
          setExternalCloseError(error);
          log('pi dialogue host: owned configuration cleanup failed');
        }
      }
      if (saved === undefined && externalCloseError === undefined) {
        try {
          await discardNeverAdmittedTurnIdentity(host.runtime.adapter, {
            projectPath,
            actor,
            conversationId,
            requestId: input.requestId,
            expectedHash: assignmentHash,
            token: turnToken,
            activeTurns: host.activeTurns,
            identities: host.turnIdentity,
          });
        } catch {
          log('pi dialogue host: pre-admission identity cleanup could not be proved');
        }
      }
      if (host.activeTurns.get(conversationId) === turnToken) {
        sourceValidators.delete(conversationId);
        chapterParentSourceGuards.delete(conversationId);
        toolOriginalRequests.delete(conversationId);
        toolSelections.delete(conversationId);
        operationBinders.delete(conversationId);
        host.admittedFacts.delete(conversationId);
        host.externalOwnerAuthority.delete(conversationId);
        host.toolExecute.delete(conversationId);
        host.rawToolExecute.delete(conversationId);
        enhancedSolverVisibility.delete(conversationId);
        host.stopMarkers.delete(conversationId);
        host.markerHit.delete(conversationId);
        host.turnRoundBudget.delete(conversationId);
        host.turnAssistantRounds.delete(conversationId);
        host.activeRunBudget.delete(conversationId);
        if (host.toolVisibility.get(conversationId)?.token === turnToken)
          host.toolVisibility.delete(conversationId);
        if (host.toolErrorPolicies.get(conversationId)?.token === turnToken)
          host.toolErrorPolicies.delete(conversationId);
        if (host.contextUsageEvents.get(conversationId)?.token === turnToken)
          host.contextUsageEvents.delete(conversationId);
        stepRequestStartMs.delete(conversationId);
      }
      if (externalCloseError !== undefined) setExternalCloseError(externalCloseError);
    }
  };
}
