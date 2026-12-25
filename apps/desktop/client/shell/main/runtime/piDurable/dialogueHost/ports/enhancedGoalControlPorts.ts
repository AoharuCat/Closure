import { qualifySource } from '../../../../fs/sourceObserver';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { assertNativeEnhancedAuthorAction } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAuthorAction';
import { addNativeEnhancedBudgetInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import { assertNativeEnhancedDecisionModelsCurrent } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import {
  nativeEnhancedGoalId,
  nativeEnhancedGoalView,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { nativeSourceHash } from '../../nativeOperationTool';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { Json } from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createEnhancedGoalControlPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'readNativeEnhancedGoal'
  | 'listNativeEnhancedGoals'
  | 'readNativeEnhancedContentRatings'
  | 'continueNativeEnhancedGoal'
  | 'cancelNativeEnhancedGoal'
> {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    late,
    now,
    options,
    projectPath,
  } = deps.kernel;
  const {
    enhancedDecisionLifetime,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    enhancedGoalRestorers,
    enhancedGoalViewInTx,
    enhancedOriginalWorkflowPendingInTx,
    retainEnhancedActivity,
  } = deps.enhanced;
  return {
    async readNativeEnhancedGoal({ ref }) {
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        enhancedGoalViewInTx(host, tx, ref),
      );
    },
    async listNativeEnhancedGoals({ operation }) {
      assertProject(operation.projectPath);
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, operation, 'history');
        return tx
          .allSync<{ goal_key: string }>(
            `SELECT goal_key FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=?
          AND json_extract(operation_json,'$.sessionId')=? AND json_extract(operation_json,'$.originalRequestId')=? ORDER BY updated_at_ms DESC`,
            projectPath,
            operation.sessionId,
            operation.originalRequestId,
          )
          .map((row) => enhancedGoalViewInTx(host, tx, { operation, goalKey: row.goal_key })!);
      });
    },
    async readNativeEnhancedContentRatings({ ref }) {
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      const projections = await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, ref.operation, 'history');
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) return [];
        return record.state.classificationReferences.flatMap((reference) => {
          // Intake images have private, goal-bound observations, not research
          // SourceRefs or generated candidates. Keep their recorded cache facts
          // in the goal checkpoint instead of inventing a public source row.
          if (
            record.state.originalMediaRatings?.some(
              (rating) => rating.id === reference.observationId,
            )
          )
            return [];
          const row = tx.getSync<{ observation_json: string; target_kind: 'source' | 'candidate' }>(
            `SELECT observation_json,'source' AS target_kind FROM closure_pi_content_ratings WHERE observation_id=?
            UNION ALL SELECT observation_json,'candidate' AS target_kind FROM closure_pi_candidate_content_ratings WHERE observation_id=?`,
            reference.observationId,
            reference.observationId,
          );
          if (!row) throw new Error('native-enhanced-rating-reference-unavailable');
          const observation = JSON.parse(
            row.observation_json,
          ) as import('@closure/shared-contracts').ContentRatingObservation;
          return [
            {
              observationId: observation.id,
              targetKind: row.target_kind,
              status: observation.status,
              cache: reference.cache,
              complete: observation.coverage.complete,
              ...(row.target_kind === 'source'
                ? {
                    source: observation.source,
                    coverage: observation.coverage,
                    rubricVersion: observation.rubricVersion,
                    observedAt: observation.observedAt,
                    ...(observation.status === 'current' ? { levels: observation.levels } : {}),
                  }
                : {}),
            },
          ];
        });
      });
      for (const projection of projections) {
        if (
          projection.targetKind !== 'source' ||
          !projection.source ||
          projection.status !== 'current'
        )
          continue;
        const current = await (options.workbenchSources?.qualifySource({
          projectPath,
          ref: projection.source,
        }) ?? qualifySource({ projectPath, ref: projection.source }));
        if (current.status !== 'current') {
          projection.status = 'stale';
          projection.complete = false;
          delete projection.levels;
        }
      }
      await host.runtime.adapter.transactionSyncQueued((tx) =>
        exactOperationBindingInTx(host, tx, ref.operation, 'history'),
      );
      return projections;
    },
    async continueNativeEnhancedGoal(input) {
      assertNativeEnhancedAuthorAction('continue', input);
      const { ref } = input;
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      const key = nativeEnhancedGoalId(ref);
      if (enhancedGoalControllers.has(key) || enhancedGoalContinuationControllers.has(key))
        throw new Error('native-enhanced-goal-writer-busy');
      const controller = new AbortController();
      enhancedGoalContinuationControllers.set(key, controller);
      const stopContinuation = () => controller.abort(enhancedDecisionLifetime.signal.reason);
      enhancedDecisionLifetime.signal.addEventListener('abort', stopContinuation, { once: true });
      if (enhancedDecisionLifetime.signal.aborted) stopContinuation();
      const releaseActivity = retainEnhancedActivity();
      try {
        const readControl = (tx: BetterSqliteTransactionContext) => {
          controller.signal.throwIfAborted();
          const record = readNativeEnhancedGoalState(tx, ref);
          if (!record) throw new Error('native-enhanced-goal-unavailable');
          const effectsStarted =
            record.state.publication.status !== 'pending' ||
            !!record.state.publicationHistory?.length;
          const original = exactOperationBindingInTx(
            host,
            tx,
            ref.operation,
            effectsStarted ? 'history' : false,
          );
          const authority = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            original.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
          if (!original.snapshot.enhancedGeneration)
            throw new Error('native-enhanced-operation-not-armed');
          assertNativeEnhancedDecisionModelsCurrent(
            original.snapshot.enhancedGeneration,
            readModelConfigFromDisk(),
          );
          return { record, original };
        };
        const before = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const { record } = readControl(tx);
          if (record.state.continueActionIds.includes(input.actionId)) {
            const addition = tx.getSync<{ addition_json: string }>(
              'SELECT addition_json FROM closure_pi_enhanced_budget_actions WHERE action_id=?',
              input.actionId,
            );
            if (
              nativeSourceHash(addition ? JSON.parse(addition.addition_json) : null) !==
              nativeSourceHash(input.additionalBudget ?? null)
            )
              throw new Error('native-enhanced-budget-action-conflict');
          }
          return {
            record,
            afterCompleted: enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state),
          };
        });
        if (
          before.record.state.continueActionIds.includes(input.actionId) &&
          !before.record.state.resumeRequested &&
          !before.afterCompleted
        )
          return nativeEnhancedGoalView(ref, before.record);
        const factory = enhancedGoalRestorers.get(before.record.state.family);
        const descriptor = before.record.state.input;
        if (!descriptor || !factory) throw new Error('native-enhanced-goal-restorer-unavailable');
        const original = await factory.restore(structuredClone(descriptor), controller.signal);
        const restored = {
          input: {
            ...descriptor,
            abort: controller.signal,
            validateSource: original.validateSource,
          },
          consumer: original.consumer,
        };
        if (before.record.state.publication.status === 'confirmed') {
          const saved = before.record.state;
          if (
            !saved.candidate ||
            !(await restored.consumer.validatePublished({
              data: saved.candidate.data as Readonly<Record<string, Json>>,
              receipt: saved.publication.receipt as Json,
            }))
          )
            throw new Error('native-enhanced-publication-readback-unconfirmed');
        } else if (before.record.state.publication.status === 'pending')
          await restored.input.validateSource();
        // Dispatching/unknown publications enter only the driver's read-only
        // reconciliation path; no source refresh can authorize effect replay.
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          const { original, record } = readControl(tx);
          if (!input.actionId || input.actionId.length > 256)
            throw new Error('native-enhanced-goal-action-invalid');
          if (record.state.completed) {
            if (record.revision !== input.expectedRevision)
              throw new Error('native-enhanced-goal-control-stale');
            if (
              !enhancedOriginalWorkflowPendingInTx(host, tx, ref, record.state) ||
              !restored.consumer.continueAfterCompleted
            )
              throw new Error('native-enhanced-goal-continuation-refused');
            if (input.additionalBudget)
              addNativeEnhancedBudgetInTx(tx, {
                ref,
                actionId: input.actionId,
                block: original.rawBlock,
                addition: input.additionalBudget,
                nowMs: now(),
              });
            return;
          }
          if (input.additionalBudget)
            addNativeEnhancedBudgetInTx(tx, {
              ref,
              actionId: input.actionId,
              block: original.rawBlock,
              addition: input.additionalBudget,
              nowMs: now(),
            });
          if (record.state.continueActionIds.includes(input.actionId)) return;
          if (record.revision !== input.expectedRevision)
            throw new Error('native-enhanced-goal-control-stale');
          if (!nativeEnhancedGoalView(ref, record).canContinue)
            throw new Error('native-enhanced-goal-continuation-refused');
          if (
            record.state.processingReason?.startsWith('budget-paused:') &&
            record.state.processingReason !== 'budget-paused:provider-quota' &&
            (original.rawBlock.multiUnit || original.rawBlock.ceilingTokens > 0) &&
            !input.additionalBudget
          )
            throw new Error('native-enhanced-budget-addition-required');
          record.state.continueActionIds.push(input.actionId);
          record.state.resumeRequested = true;
          writeNativeEnhancedGoalState(tx, record.state, record.revision, now());
        });
        const resumed = before.record.state.completed
          ? { view: nativeEnhancedGoalView(ref, before.record) }
          : await late.ports.runNativeEnhancedGoal!(restored.input, restored.consumer);
        if (resumed.view.completed) await restored.consumer.continueAfterCompleted?.();
      } finally {
        enhancedDecisionLifetime.signal.removeEventListener('abort', stopContinuation);
        if (enhancedGoalContinuationControllers.get(key) === controller)
          enhancedGoalContinuationControllers.delete(key);
        releaseActivity();
      }
      const view = await late.ports.readNativeEnhancedGoal!({ ref });
      if (!view) throw new Error('native-enhanced-goal-unavailable');
      return view;
    },
    async cancelNativeEnhancedGoal(input) {
      assertNativeEnhancedAuthorAction('cancel', input);
      const { ref } = input;
      assertProject(ref.operation.projectPath);
      const host = await ensureHost();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, ref.operation, 'history');
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) throw new Error('native-enhanced-goal-unavailable');
        if (record.revision !== input.expectedRevision)
          throw new Error('native-enhanced-goal-control-stale');
        if (record.state.completed) throw new Error('native-enhanced-goal-already-completed');
      });
      await late.ports.cancelNativeOperation!({
        operation: ref.operation,
        reason: 'enhanced-author-cancel',
      });
      enhancedGoalControllers
        .get(nativeEnhancedGoalId(ref))
        ?.abort(new Error('enhanced-author-cancel'));
      enhancedGoalContinuationControllers
        .get(nativeEnhancedGoalId(ref))
        ?.abort(new Error('enhanced-author-cancel'));
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const record = readNativeEnhancedGoalState(tx, ref);
        if (!record) throw new Error('native-enhanced-goal-unavailable');
        record.state.completed = false;
        record.state.stage = 'cancelled';
        record.state.processingReason = 'author-cancelled';
        writeNativeEnhancedGoalState(tx, record.state, record.revision, now());
      });
      const view = await late.ports.readNativeEnhancedGoal!({ ref });
      if (!view) throw new Error('native-enhanced-goal-unavailable');
      return view;
    },
  };
}
