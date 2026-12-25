import { qualifySource } from '../../../../fs/sourceObserver';
import { resolveEnhancedConfigForSessionTrack } from '../../../../ipc/dualTrackShellHelpers';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import {
  classifyEnhancedStopReason,
  deriveEnhancedGoalTargetKey,
  resolveEnhancedGoalTargetChapterIds,
} from '@closure/pi-runtime-host/runtime/piDurable/enhancedGoalLifecycle';
import { createNativeContentRatingStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingStore';
import { nativeEnhancedBudgetFailureDimension } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  carrierKeyForSelection,
  withNativeEnhancedCarrierLease,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCarrierGuard';
import { chapterGoalLocator } from '../../nativeEnhancedChapter';
import {
  createNativeEnhancedClassification,
  evaluateNativePreflightSources,
  resolveNativeEnhancedClassificationPolicy,
} from '../../nativeEnhancedClassification';
import { nativeEnhancedDecisionOperationId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import {
  type EnhancedGoalTriggerReason,
  readNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { prepareNativeEnhancedMedia } from '../../nativeEnhancedMedia';
import { nativeSourceHash } from '../../nativeOperationTool';
import { EnhancedHostStopError, type EnhancedStopReason } from '@closure/desktop-agent';
import type {
  Json,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRunInput,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { ProjectHostState } from '../types/internalHostState';
import { createEnhancedGoalOriginalReader } from './enhancedGoalOriginalReader';

export async function prepareEnhancedGoalRun(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  input: PiNativeEnhancedGoalRunInput;
  consumer: PiNativeEnhancedGoalConsumer;
  key: string;
  controller: AbortController;
  signal: AbortSignal;
}) {
  const { deps, host, input, consumer, key, controller, signal } = params;
  const {
    enhancedPreflightOutcomes,
    enhancedSourceUpdateOwners,
    late,
    options,
    projectPath,
    readOperationSourceReceiptsInTx,
  } = deps.kernel;
  const {
    chapterCheckpoints,
    collectNativeProjectPreflightContext,
    enhancedDecisionContinuations,
    enhancedForceEffectiveRefs,
    enhancedGoalControllers,
    enhancedInitialOutcomeRefs,
    enhancedPublishedDecisions,
    retainEnhancedActivity,
  } = deps.enhanced;
  const readOriginal = createEnhancedGoalOriginalReader({ deps, host, input, signal });
  const initial = await host.runtime.adapter.transactionSyncQueued(readOriginal);
  const media = prepareNativeEnhancedMedia({
    projectPath,
    sessionId: input.ref.operation.sessionId,
    original: initial.original,
  });
  const assertCurrent = async () => {
    signal.throwIfAborted();
    media.assertCurrent();
    const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readNativeEnhancedGoalState(tx, input.ref),
    );
    if (saved?.state.publication.status === 'confirmed' && saved.state.candidate) {
      if (
        !(await consumer.validatePublished({
          data: saved.state.candidate.data as Readonly<Record<string, Json>>,
          receipt: saved.state.publication.receipt as Json,
        }))
      )
        throw new Error('native-enhanced-publication-readback-unconfirmed');
    } else if (!saved || saved.state.publication.status === 'pending') await input.validateSource();
    signal.throwIfAborted();
    const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
    if (
      current.original !== initial.original ||
      nativeSourceHash(current.capture) !== nativeSourceHash(initial.capture)
    )
      throw new Error('native-enhanced-original-changed');
  };
  const verifyMaterial = async (material: PiNativeEnhancedGoalRunInput['materials'][number]) => {
    const historical = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const saved = readNativeEnhancedGoalState(tx, input.ref)?.state;
      if (!saved?.publicationHistory?.length || !['write', 'revise'].includes(saved.family))
        return false;
      const frozen = saved.input?.materials.find(
        (item) => nativeSourceHash(item) === nativeSourceHash(material),
      );
      if (!frozen) throw new Error('native-enhanced-historical-material-mismatch');
      const root = readOriginal(tx).root;
      // These exact full bytes were SourceLifecycle-qualified before the
      // first publication and persisted with the original goal. Only the
      // original chapter's real mutation chain may advance their sources.
      assertNativeChapterSourceReceiptsCurrent(
        projectPath,
        root.revisions,
        readOperationSourceReceiptsInTx(host, tx, input.ref.operation),
      );
      return true;
    });
    if (historical) return;
    if (!consumer.readMaterial) throw new Error('native-enhanced-whole-material-reader-required');
    const observed = await consumer.readMaterial(material.source);
    if (
      !observed.complete ||
      observed.text !== material.text ||
      nativeSourceHash(observed.source) !== nativeSourceHash(material.source)
    )
      throw new Error('native-enhanced-material-payload-unqualified');
    const qualified = await (options.workbenchSources?.qualifySource({
      projectPath,
      ref: material.source,
    }) ?? qualifySource({ projectPath, ref: material.source, signal }));
    if (qualified.status !== 'current')
      throw new Error('native-enhanced-material-source-not-current');
  };
  const stopReason = (cause: unknown): EnhancedStopReason => {
    if (signal.aborted) return { kind: 'cancelled' };
    if (cause instanceof EnhancedHostStopError) return cause.reason;
    return classifyEnhancedStopReason(cause, false, nativeEnhancedBudgetFailureDimension);
  };
  const stopped = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (cause) {
      throw new EnhancedHostStopError(stopReason(cause));
    }
  };
  const decision = async (request: import('@closure/shared-contracts').DecisionRequest) =>
    stopped(async () => {
      const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeEnhancedGoalState(tx, input.ref),
      );
      const original = saved?.state.decisionOriginal ?? input.ref.operation;
      const actionId = saved?.state.continueActionIds.at(-1);
      if (actionId) enhancedDecisionContinuations.set(request, { ref: input.ref, actionId });
      if (
        saved?.state.publication.status === 'confirmed' &&
        saved.state.candidate &&
        ['goal-validation', 'content-rating'].includes(request.purpose)
      )
        enhancedPublishedDecisions.set(request, {
          ref: input.ref,
          candidateSha256: saved.state.candidate.hash,
          receiptSha256: nativeSourceHash(saved.state.publication.receipt),
        });
      else if (saved?.state.publicationHistory?.length) {
        const prior = saved.state.publicationHistory.at(-1)!;
        enhancedPublishedDecisions.set(request, {
          ref: input.ref,
          candidateSha256: prior.candidate.hash,
          receiptSha256: nativeSourceHash(prior.receipt),
          prior: true,
        });
      }
      const current = await host.runtime.adapter.transactionSyncQueued(readOriginal);
      const selectionForCarrier =
        request.purpose === 'content-rating'
          ? initial.capture.classifier
          : initial.capture.evaluator;
      const carrierKey = carrierKeyForSelection({
        keyId: request.model.keyId,
        backend: request.backend,
        ...(selectionForCarrier && 'endpoint' in selectionForCarrier.connection
          ? { endpoint: selectionForCarrier.connection.endpoint }
          : {}),
      });
      return withNativeEnhancedCarrierLease(
        {
          carrierKey,
          capacity: request.backend === 'llama-systemone' ? 1 : 8,
          label: `decision:${request.purpose}`,
        },
        () =>
          late.ports.runNativeEnhancedDecision!({
            operation: original,
            request,
            abort: signal,
            validateSource: assertCurrent,
            ...(nativeSourceHash(original) === nativeSourceHash(input.ref.operation) &&
            current.occurrence
              ? { toolOccurrence: current.occurrence }
              : {}),
          }),
      );
    });
  const decide: import('@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedRequirements').NativeEnhancedDecide = (request) => {
    if (!initial.capture.evaluator) throw new Error('native-enhanced-evaluator-unconfigured');
    return decision({
      ...request,
      input: [...request.input, ...media.images.map((image) => image.input)],
      model: initial.capture.evaluator.modelRef,
      backend: initial.capture.evaluator.connection.backend,
    });
  };
  const localRuntime = options.resolveLocalDecisionRuntime
    ? options.resolveLocalDecisionRuntime()
    : options.localDecisionRuntime;
  const store = createNativeContentRatingStore((fn) =>
    host.runtime.adapter.transactionSyncQueued(fn),
  );
  const classificationPolicy =
    options.enhancedClassificationPolicy ??
    resolveNativeEnhancedClassificationPolicy({
      capture: initial.capture,
      accessScopeKey: nativeSourceHash({ projectPath }),
      ...(localRuntime ? { localRuntime } : {}),
    });
  const { targetChapterIdFromGoal, cachedTargetChapterId } =
    await resolveEnhancedGoalTargetChapterIds({
      family: input.family,
      goalKey: input.ref.goalKey,
      materials: input.materials,
      readCheckpointSnapshot: (goalKey) => {
        const locator = chapterGoalLocator(goalKey);
        return host.runtime.adapter.transactionSyncQueued(
          (tx) =>
            chapterCheckpoints.read(tx, {
              projectPath,
              parentSessionId: locator.sessionId,
              expectedRunId: locator.runId,
              forCancellation: true,
            })?.snapshot,
        );
      },
    });
  const inferGoalTargetChapterId = (): string | undefined => cachedTargetChapterId;
  const preflightContext = await collectNativeProjectPreflightContext({
    targetChapterId: inferGoalTargetChapterId(),
    promptText: media.text,
  });
  const effectiveCapture = initial.capture.config.tracks
    ? {
        ...initial.capture,
        config: resolveEnhancedConfigForSessionTrack(projectPath, initial.capture.config, {
          sessionId: input.ref.operation.sessionId,
          targetChapterId: cachedTargetChapterId,
          writingRulesR18: preflightContext.writingRulesR18 === true,
        }).config,
      }
    : initial.capture;
  const preflight = await evaluateNativePreflightSources({
    config: effectiveCapture.config,
    ...preflightContext,
    materials: input.materials,
    ...(initial.summary
      ? {
          settingDocuments: [
            ...preflightContext.settingDocuments,
            {
              settingId: initial.summary.target.relativePath,
              content: initial.summary.target.source,
            },
          ],
        }
      : {}),
    store,
  });
  const hasPreflightOutcome = enhancedPreflightOutcomes.has(nativeSourceHash(input.ref));
  const forceEffective =
    (!hasPreflightOutcome && enhancedForceEffectiveRefs.has(nativeSourceHash(input.ref))) ||
    preflight.shortCircuitEffective;
  const triggerReason: EnhancedGoalTriggerReason | undefined =
    input.forceDirect === true
      ? 'force-direct'
      : (preflight.shortCircuitReason ??
        (enhancedForceEffectiveRefs.has(nativeSourceHash(input.ref))
          ? 'classifier-auto'
          : undefined));
  const hasInitialOutcome =
    enhancedInitialOutcomeRefs.has(nativeSourceHash(input.ref)) ||
    (consumer as { initialOutcome?: unknown }).initialOutcome !== undefined;
  const classification = createNativeEnhancedClassification({
    capture: effectiveCapture,
    operation: {
      operationId: nativeEnhancedDecisionOperationId(initial.root.rawBlock),
      budgetRef: initial.root.rawBlock.budgetRef,
      cancelGeneration: initial.cancelGeneration,
      signal,
    },
    store,
    executeDecision: (request) => decision(request),
    materials: preflight.remainingMaterials,
    exemptedSafeSources:
      preflight.exemptedSafeSources + media.images.length + (media.texts?.length ?? 0),
    reusedReferences: preflight.reusedReferences,
    allowReusableSourceCache: true,
    ...(localRuntime ? { localRuntime } : {}),
    policy: classificationPolicy,
    assertCurrent,
    proofPayload: async (proof) => {
      await assertCurrent();
      if (
        !effectiveCapture.classifier ||
        nativeSourceHash(proof.selection) !== nativeSourceHash(effectiveCapture.classifier) ||
        !classificationPolicy ||
        nativeSourceHash(proof.policy) !== nativeSourceHash(classificationPolicy)
      )
        return false;
      if (proof.kind === 'material') {
        await verifyMaterial(proof.material);
        return true;
      }
      if (proof.kind === 'prompt') return proof.promptText === media.text;
      const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeEnhancedGoalState(tx, input.ref),
      );
      const actual = saved?.state.pendingTvdData ?? saved?.state.candidate;
      return !!actual && nativeSourceHash(actual) === nativeSourceHash(proof.candidate);
    },
  });
  enhancedGoalControllers.set(key, controller);
  if (input.family === 'world-extraction')
    enhancedSourceUpdateOwners.set(nativeSourceHash(input.ref.operation), input.ref);
  const releaseActivity = retainEnhancedActivity();
  const targetKey = deriveEnhancedGoalTargetKey(
    input.ref.goalKey,
    input.family,
    input.family === 'revise' ? cachedTargetChapterId : targetChapterIdFromGoal,
  );
  return {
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
    store,
    targetChapterIdFromGoal,
    cachedTargetChapterId,
    inferGoalTargetChapterId,
    effectiveCapture,
    preflight,
    forceEffective,
    triggerReason,
    hasInitialOutcome,
    classification,
    releaseActivity,
    targetKey,
  };
}

export type PreparedEnhancedGoalRun = Awaited<ReturnType<typeof prepareEnhancedGoalRun>>;
