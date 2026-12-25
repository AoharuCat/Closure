import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { nativeChapterSourceMutationReceiptSchema } from '../../../nativeChapterSourceReceipt';
import {
  type ArchivableNativeEnhancedGoalState,
  collectLiveEnhancedGoalIds,
  isEnhancedGoalStopSaveState,
  supersedePriorEnhancedGoalsInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/enhancedGoalLifecycle';
import { nativeEnhancedRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import {
  nativeEnhancedGeneratorAvailable,
  selectNativeDirectAssignments,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import {
  carrierKeyForSelection,
  withNativeEnhancedCarrierLease,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCarrierGuard';
import { nativeEnhancedDecisionOperationId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import { runNativeEnhancedGoal as driveNativeEnhancedGoal } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoal';
import {
  nativeEnhancedGoalId,
  nativeEnhancedGoalView,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { classifyNativeEnhancedInputMedia } from '../../nativeEnhancedMedia';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { isCliProtocol } from '@closure/shared-contracts';
import { resolve } from 'node:path';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import { prepareEnhancedGoalRun } from './enhancedGoalPreflight';
import { createEnhancedGoalOnPublished } from './enhancedGoalOnPublished';
import { createEnhancedGoalSolver } from './enhancedGoalSolver';

export function createEnhancedGoalOrchestratorPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'runNativeEnhancedGoal'> {
  const {
    assertProject,
    enhancedPreflightOutcomes,
    enhancedSourceUpdateOwners,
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
    isNativeSafetyRefusalText,
  } = deps.enhanced;
  const { finishNativeTurn } = deps.turnEngine;
  return {
    async runNativeEnhancedGoal(input, consumer) {
      assertProject(input.ref.operation.projectPath);
      const host = await ensureHost();
      input = {
        ...input,
        ref: structuredClone(input.ref),
        fields: structuredClone(input.fields),
        materials: structuredClone(input.materials),
      };
      const key = nativeEnhancedGoalId(input.ref);
      const controller = new AbortController();
      const signal = AbortSignal.any([
        input.abort,
        controller.signal,
        enhancedDecisionLifetime.signal,
      ]);
      if (enhancedGoalControllers.has(key)) throw new Error('native-enhanced-goal-writer-busy');
      const continuing = enhancedGoalContinuationControllers.get(key);
      if (continuing && input.abort !== continuing.signal)
        throw new Error('native-enhanced-goal-writer-busy');
      input = { ...input, abort: signal };
      const prepared = await prepareEnhancedGoalRun({
        deps,
        host,
        input,
        consumer,
        key,
        controller,
        signal,
      });
      const {
        readOriginal,
        initial,
        assertCurrent,
        verifyMaterial,
        media,
        stopReason,
        stopped,
        decision,
        decide,
        localRuntime,
        classificationPolicy,
        effectiveCapture,
        preflight,
        forceEffective,
        triggerReason,
        hasInitialOutcome,
        classification,
        releaseActivity,
        targetKey,
      } = prepared;
      const onPublished = createEnhancedGoalOnPublished({
        deps,
        input,
        key,
        signal,
        prepared,
      });
      const solve = createEnhancedGoalSolver({
        deps,
        host,
        input,
        consumer,
        key,
        signal,
        prepared,
      });
      try {
        const existing = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const found = readNativeEnhancedGoalState(tx, input.ref);
          if (!found) {
            supersedePriorEnhancedGoalsInTx(tx, {
              projectPath,
              sessionId: input.ref.operation.sessionId,
              family: input.family,
              targetKey,
              excludeGoalId: key,
              liveGoalIds: collectLiveEnhancedGoalIds(
                enhancedGoalControllers,
                enhancedGoalContinuationControllers,
              ),
              nowMs: now(),
            });
          }
          return found;
        });
        if (!existing || existing.state.publication.status === 'pending')
          for (const material of input.materials) await verifyMaterial(material);
        const advance = () =>
          driveNativeEnhancedGoal(input, consumer, {
            capture: effectiveCapture,
            forceEffective,
            ...(triggerReason ? { triggerReason } : {}),
            hasInitialOutcome,
            scope: {
              operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
              requestId: input.ref.goalKey,
              signal,
            },
            sources: [
              {
                id: 'original-native-input',
                revision: nativeSourceHash(initial.original),
                kind: 'requirements',
                text: media.text,
              },
              ...(initial.summary
                ? [
                    {
                      id: 'summary-document',
                      revision: initial.summary.target.bodySha256,
                      kind: 'material' as const,
                      text: initial.summary.body,
                    },
                  ]
                : []),
              ...input.materials.map((material, index) => ({
                id: `material-${index + 1}`,
                revision: nativeSourceHash(material.source),
                kind: 'material' as const,
                text: material.text,
              })),
            ],
            read: () =>
              host.runtime.adapter.transactionSyncQueued((tx) =>
                readNativeEnhancedGoalState(tx, input.ref),
              ),
            save: (state, revision) =>
              host.runtime.adapter.transactionSyncQueued((tx) => {
                if (targetKey !== input.ref.goalKey)
                  (state as ArchivableNativeEnhancedGoalState).targetKey = targetKey;
                if (isEnhancedGoalStopSaveState(state))
                  exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
                else
                  readOriginal(
                    tx,
                    state.postGenerationSourceReceipt
                      ? nativeChapterSourceMutationReceiptSchema.parse(
                          state.postGenerationSourceReceipt,
                        )
                      : undefined,
                  );
                return writeNativeEnhancedGoalState(tx, state, revision, now());
              }),
            assertCurrent: () => stopped(assertCurrent),
            decide,
            classify: (state) =>
              stopped(async () => {
                const preflightOutcome = enhancedPreflightOutcomes.get(nativeSourceHash(input.ref));
                if (preflightOutcome !== undefined) {
                  enhancedPreflightOutcomes.delete(nativeSourceHash(input.ref));
                  if (preflightOutcome.kind === 'error') throw preflightOutcome.error;
                  if (preflightOutcome.originalMediaRatings?.length) {
                    state.originalMediaRatings = [
                      ...(state.originalMediaRatings ?? []),
                      ...preflightOutcome.originalMediaRatings,
                    ];
                  }
                  return preflightOutcome.verdict;
                }
                if (forceEffective)
                  return {
                    effective: true,
                    pending: false,
                    references: [...preflight.reusedReferences],
                  };
                const originalMedia = await classifyNativeEnhancedInputMedia({
                  state,
                  media,
                  capture: effectiveCapture,
                  originalSha256: nativeSourceHash(initial.original),
                  cancelGeneration: initial.cancelGeneration,
                  policyIdentity: classificationPolicy && nativeSourceHash(classificationPolicy),
                  ...(classificationPolicy ? { policy: classificationPolicy } : {}),
                  ...(localRuntime ? { localRuntime } : {}),
                  assertCurrent,
                  executeDecision: decision,
                });
                if (originalMedia.effective || originalMedia.pending)
                  return {
                    effective: originalMedia.effective,
                    pending: originalMedia.pending,
                    references: [...preflight.reusedReferences, ...originalMedia.references],
                  };
                const content = await classification(state);
                return {
                  effective: originalMedia.effective || content.effective,
                  pending: content.pending,
                  references: [...originalMedia.references, ...content.references],
                };
              }),
            stopReason,
            isSafetyRefusal: (cause) => {
              if (cause instanceof Error)
                return (
                  (cause as { code?: unknown }).code === 'tavern-refusal-intercepted' ||
                  isNativeSafetyRefusalText(cause.message)
                );
              if (isPlainObject(cause)) {
                if (cause.safetyRefusal === true || cause.code === 'tavern-refusal-intercepted')
                  return true;
                if (typeof cause.error === 'string') return isNativeSafetyRefusalText(cause.error);
              }
              return isNativeSafetyRefusalText(typeof cause === 'string' ? cause : undefined);
            },
            directAdmission: async (index) => {
              const assignment = selectNativeDirectAssignments(effectiveCapture.config)[index];
              if (
                !assignment ||
                !nativeEnhancedGeneratorAvailable(
                  effectiveCapture,
                  assignment,
                  readModelConfigFromDisk(),
                )
              )
                return 'generator-unavailable';
              return 'eligible';
            },
            onPublished,
            taggedAdmission: async (index) => {
              const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
              const assignment = initial.capture.config.taggedRetry.enabled
                ? initial.capture.config.taggedRetry.models[index]
                : undefined;
              if (
                !assignment ||
                !nativeEnhancedGeneratorAvailable(
                  initial.capture,
                  assignment,
                  readModelConfigFromDisk(),
                )
              )
                return 'generator-unavailable';
              const selected = nativeEnhancedRole(current.selection, initial.capture, {
                version: 1,
                ref: input.ref,
                role: input.role,
                phase: 'tagged',
                taggedIndex: index,
              });
              return nativeSourceHash(selected.modelRef) ===
                nativeSourceHash(current.selection.modelRef) &&
                nativeSourceHash(selected.generation) ===
                  nativeSourceHash(current.selection.generation) &&
                selected.thinkingLevel === current.selection.thinkingLevel
                ? 'duplicate-model-skipped'
                : 'eligible';
            },
            propose: (prompt, attempt, ordinal) =>
              stopped(async () => {
                const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
                const proposeModel = (options.resolveExternalModel ?? resolveModel)(
                  current.selection.modelRef,
                );
                const carrierKey = carrierKeyForSelection({
                  protocol: proposeModel.protocol,
                  keyId: current.selection.modelRef.keyId,
                });
                const answer = await withNativeEnhancedCarrierLease(
                  {
                    carrierKey,
                    capacity: isCliProtocol(proposeModel.protocol) ? 1 : 8,
                    label: 'enhanced-requirements',
                  },
                  () =>
                    late.ports.runNativeOperationOneShot!({
                      operation: input.ref.operation,
                      role: input.role,
                      enhancedAttempt: attempt,
                      source: 'enhanced-requirements',
                      invocationKey: `${key}:requirements`,
                      attempt: Math.max(1, ordinal),
                      userContent: media.generationParts.length
                        ? [{ type: 'text', text: prompt }, ...media.generationParts]
                        : prompt,
                      systemPrompt:
                        'Compile the requested source-bound requirement IR. Return only its JSON.',
                      ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
                      abort: signal,
                      validateSource: assertCurrent,
                    }),
                );
                return { content: answer.content, operation: answer.operation };
              }),
            solve,
          });
        // P0 B-10: Bounded cooperative-yield & no-progress safety valve to prevent unbounded spin loops.
        const MAX_COOPERATIVE_YIELD_BATCHES = 8;
        const MAX_STAGNANT_YIELD_BATCHES = 3;
        let yieldBatches = 0;
        let stagnantBatches = 0;
        let lastProgressFingerprint: string | undefined;
        for (;;) {
          const outcome = await advance();
          if (outcome.view.completed && ['chat', 'research'].includes(input.family)) {
            const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
              exactOperationBindingInTx(host, tx, input.ref.operation, 'history'),
            );
            await finishNativeTurn(
              host,
              original.conversationId,
              input.ref.operation.originalRequestId,
              'completed',
            );
          }
          const current = await host.runtime.adapter.transactionSyncQueued((tx) =>
            readNativeEnhancedGoalState(tx, input.ref),
          );
          if (
            !current?.state.revisionReady &&
            !current?.state.cooperativeYield &&
            current?.state.processingReason !== 'yield'
          )
            return outcome;
          yieldBatches++;
          const fingerprint = `${current.state.stage}:${current.state.candidate?.hash ?? ''}:${current.state.engine?.phase ?? ''}:${current.state.engine?.candidate?.hash ?? ''}:${current.state.publicationHistory?.length ?? 0}`;
          if (fingerprint === lastProgressFingerprint) stagnantBatches++;
          else {
            stagnantBatches = 0;
            lastProgressFingerprint = fingerprint;
          }
          if (
            yieldBatches >= MAX_COOPERATIVE_YIELD_BATCHES ||
            stagnantBatches >= MAX_STAGNANT_YIELD_BATCHES
          ) {
            const paused = await host.runtime.adapter.transactionSyncQueued((tx) => {
              const latest = readNativeEnhancedGoalState(tx, input.ref);
              if (!latest) return undefined;
              latest.state.completed = false;
              latest.state.stage = 'resource-paused';
              latest.state.processingReason = 'no-progress';
              latest.state.cooperativeYieldCount =
                (latest.state.cooperativeYieldCount ?? 0) + yieldBatches;
              delete latest.state.cooperativeYield;
              delete latest.state.revisionReady;
              delete latest.state.resumeRequested;
              const nextRev = writeNativeEnhancedGoalState(
                tx,
                latest.state,
                latest.revision,
                now(),
              );
              return { revision: nextRev, state: latest.state };
            });
            return paused ? { view: nativeEnhancedGoalView(input.ref, paused) } : outcome;
          }
          // A scheduler yield retains this execution and its original authority.
          // Physical attempts still pass through the same budget/currentness gates.
          await new Promise<void>((resolve) => setImmediate(resolve));
          await assertCurrent();
        }
      } finally {
        if (
          input.family === 'world-extraction' &&
          enhancedSourceUpdateOwners.get(nativeSourceHash(input.ref.operation)) === input.ref
        )
          enhancedSourceUpdateOwners.delete(nativeSourceHash(input.ref.operation));
        if (enhancedGoalControllers.get(key) === controller) enhancedGoalControllers.delete(key);
        releaseActivity();
      }
    },
  };
}
