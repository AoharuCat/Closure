import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  mapThinkingLevel,
  resolveEffectiveTurnThinking,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/turnThinkingControl';
import type { ProjectHostState, TurnOutcome } from '../types/internalHostState';
import { isCliProtocol } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import { createTurnHelpers, type ExecuteTurnInput } from './turnHelpersAndFollowUp';
import { createFollowUpReferenceResolver } from './followUpReference';
import { createExecuteTurnOriginChecks } from './executeTurnOriginChecks';
import { createExecuteTurnPreflight } from './executeTurnPreflight';
import { createExecuteTurnExternalQualify } from './executeTurnExternalQualify';
import { createExecuteTurnOwnerValidation } from './executeTurnOwnerValidation';
import { createExecuteTurnExternalBind } from './executeTurnExternalBind';
import { createExecuteTurnControlAndDispatch } from './executeTurnControlAndDispatch';
import { createExecuteTurnSubmitAndSettle } from './executeTurnSubmitAndSettle';
import { createCardRunLedgerAndViews } from './cardRunLedgerAndViews';

export function createHostTurnEngine({
  kernel,
  enhanced,
  tools,
}: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
}) {
  const {
    externalTurns,
    late,
    options,
    toolOriginalRequests,
    toolSelections,
    operationBinders,
    sourceValidators,
    chapterParentSourceGuards,
  } = kernel;
  const {
    deferredTurnFinishes,
    enhancedConversationIntakes,
    enhancedSolverVisibility,
    isNativeSafetyRefusalOutcome,
    safetyRefusalFallbackConversations,
  } = enhanced;
  const { stepRequestStartMs } = tools;

  const helpers = createTurnHelpers(kernel);
  const { isHostClosingOrClosed, resolveTurnRunBudget } = helpers;
  const resolveFollowUpReference = createFollowUpReferenceResolver(kernel);
  const executeTurnRef: {
    current?: (host: ProjectHostState, input: ExecuteTurnInput) => Promise<TurnOutcome>;
  } = {};
  const runOriginChecks = createExecuteTurnOriginChecks(kernel, enhanced, {
    resolveTurnRunBudget: helpers.resolveTurnRunBudget,
    resolveFollowUpReference,
    getExecuteTurn: () => executeTurnRef.current!,
  });
  const runPreflight = createExecuteTurnPreflight(kernel, enhanced, {
    turnAssignmentHash: helpers.turnAssignmentHash,
    runOriginChecks,
  });
  const qualifyExternalTurnSetup = createExecuteTurnExternalQualify(kernel);
  const buildExternalOwnerValidation = createExecuteTurnOwnerValidation(kernel);
  const setupAndBindExternalTurn = createExecuteTurnExternalBind(kernel, {
    qualifyExternalTurnSetup,
    buildExternalOwnerValidation,
  });
  const prepareTurnControlsAndProjection = createExecuteTurnControlAndDispatch(
    kernel,
    enhanced,
    tools,
    { omitTrailingUnansweredUserInputs: helpers.omitTrailingUnansweredUserInputs },
  );
  const submitAndSettleTurn = createExecuteTurnSubmitAndSettle(kernel, enhanced, tools, {
    isHostClosingOrClosed,
  });
  const ledger = createCardRunLedgerAndViews(kernel, enhanced, tools, { isHostClosingOrClosed });

  const executeTurn = async (
    host: ProjectHostState,
    input: ExecuteTurnInput,
  ): Promise<TurnOutcome> => {
    const preflightResult = await runPreflight(host, input);
    if ('status' in preflightResult) return preflightResult;
    const preflight = preflightResult;
    input = preflight.input;
    const { conversationId, plan, configuredModel, turnRunBudget, identityKey, assignmentHash } =
      preflight;

    input.onEvent({ kind: 'model_selected', modelRef: { ...input.modelRef } });
    let settleTurn!: (result: { error?: unknown }) => void;
    const turnToken = {
      settled: new Promise<{ error?: unknown }>((resolve) => {
        settleTurn = resolve;
      }),
      requestId: input.requestId,
      abort: input.abort,
      lifetime: new AbortController(),
    };
    let releaseExternal: (() => void) | undefined;
    let releaseActiveExternal: (() => void) | undefined;
    let cliBudget: import('@closure/shared-contracts').CliObservedBudget | undefined;
    let cliExecutionSource: import('@closure/shared-contracts').CliExecutionSource | undefined;
    const preparedTurns = new Set<import('@closure/shared-contracts').CliPreparedTurn>();
    host.activeTurns.set(conversationId, turnToken);
    host.turnIdentity.set(identityKey, assignmentHash);
    let externalCloseError: unknown;
    let turnCompletionError: unknown;
    try {
      if (!host.closed && !turnToken.abort.aborted) {
        await host.runtime.owner.renewQueued(host.runtime.adapter).catch(() => undefined);
      }
      const outcome = await (async (): Promise<TurnOutcome> => {
        let delegatedToSubmit = false;
        try {
          const { thinkingLevelForAgent, effectiveGeneration } =
            resolveEffectiveTurnThinking(input);
          const providerId = resolveAssignmentProviderId(
            input.modelRef.keyId,
            input.lane === 'background',
            input.fallbacks,
            input.maxOutputTokens,
            effectiveGeneration,
          );
          const cfgWin = configuredModel.limits?.contextWindow,
            cfgMax = configuredModel.limits?.maxOutputTokens;
          host.gateway.ensureModel({
            keyId: input.modelRef.keyId,
            modelId: input.modelRef.modelId,
            background: input.lane === 'background',
            providerId,
            configuredLimits: true,
            protocol: configuredModel.protocol,
            ...(typeof cfgWin === 'number' && Number.isSafeInteger(cfgWin) && cfgWin > 0
              ? { contextWindow: cfgWin }
              : {}),
            ...(typeof cfgMax === 'number' && Number.isSafeInteger(cfgMax) && cfgMax > 0
              ? { maxTokens: cfgMax }
              : {}),
          });
          const mixedHttpPrimary =
            input.externalMode === undefined &&
            ((turnRunBudget?.multiUnit !== undefined && (input.fallbacks?.length ?? 0) > 0) ||
              (input.fallbacks ?? []).some((entry) => {
                try {
                  return isCliProtocol(
                    (options.resolveExternalModel ?? resolveModel)(entry.ref).protocol,
                  );
                } catch {
                  return false;
                }
              }));
          if (input.externalMode !== undefined || mixedHttpPrimary) {
            const bound = await setupAndBindExternalTurn({
              host,
              input,
              preflight,
              turnToken,
              providerId,
              thinkingLevelForAgent,
              effectiveGeneration,
              mixedHttpPrimary,
              preparedTurns,
            });
            if ('status' in bound) return bound;
            releaseExternal = bound.releaseExternal;
            releaseActiveExternal = bound.releaseActiveExternal;
            cliBudget = bound.cliBudget;
            cliExecutionSource = bound.cliExecutionSource;
          }
          const readyControls = await prepareTurnControlsAndProjection({
            host,
            input,
            preflight,
            turnToken,
            providerId,
            thinkingLevelForAgent,
            effectiveGeneration,
            cliBudget,
            cliExecutionSource,
          });
          if ('status' in readyControls) return readyControls;
          delegatedToSubmit = true;
          return await submitAndSettleTurn({
            host,
            input,
            preflight,
            turnToken,
            projection: readyControls.projection,
            solverVisibility: readyControls.solverVisibility,
            releaseExternal,
            releaseActiveExternal,
            preparedTurns,
            setExternalCloseError: (err) => {
              externalCloseError ??= err;
            },
          });
        } finally {
          if (!delegatedToSubmit) {
            releaseActiveExternal?.();
            const external = externalTurns.get(conversationId);
            if (external !== undefined) {
              externalTurns.delete(conversationId);
              try {
                await external.close();
              } catch (error) {
                externalCloseError = error;
              }
            }
            for (const prepared of preparedTurns) {
              try {
                await prepared.close();
              } catch (error) {
                externalCloseError ??= error;
              }
            }
            releaseExternal?.();
            host.externalOwnerAuthority.delete(conversationId);
            host.admittedFacts.delete(conversationId);
            host.stopMarkers.delete(conversationId);
            host.markerHit.delete(conversationId);
            host.anyTerminalRound.delete(conversationId);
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
            enhancedSolverVisibility.delete(conversationId);
            toolOriginalRequests.delete(conversationId);
            toolSelections.delete(conversationId);
            operationBinders.delete(conversationId);
            sourceValidators.delete(conversationId);
            chapterParentSourceGuards.delete(conversationId);
          }
        }
      })();
      const enhancedIntake = enhancedConversationIntakes.get(conversationId);
      const closingBeforeFinish = isHostClosingOrClosed(host);
      const deferForSafetyFallback =
        !closingBeforeFinish &&
        safetyRefusalFallbackConversations.has(conversationId) &&
        outcome.status !== 'aborted' &&
        (await isNativeSafetyRefusalOutcome(host, conversationId, outcome));
      const shouldFinishNow =
        closingBeforeFinish ||
        ((!enhancedIntake ||
          nativeSourceHash(enhancedIntake.ref.operation) !==
            nativeSourceHash(enhancedIntake.operation)) &&
          !deferForSafetyFallback);
      const skippedOnShutdown = shouldFinishNow
        ? await ledger.finishNativeTurn(host, conversationId, input.requestId, outcome.status)
        : (deferredTurnFinishes.set(conversationId, input.requestId), false);
      if (skippedOnShutdown || isHostClosingOrClosed(host)) return { status: 'aborted' };
      if (externalCloseError !== undefined && outcome.status === 'completed')
        throw externalCloseError;
      return outcome;
    } catch (error) {
      turnCompletionError = error;
      throw error;
    } finally {
      turnToken.lifetime.abort(new Error('native-original-request-ended'));
      if (host.activeTurns.get(conversationId) === turnToken)
        host.activeTurns.delete(conversationId);
      const intake = enhancedConversationIntakes.get(conversationId);
      if (intake && nativeSourceHash(intake.ref.operation) !== nativeSourceHash(intake.operation))
        enhancedConversationIntakes.delete(conversationId);
      settleTurn(
        turnCompletionError !== undefined
          ? { error: turnCompletionError }
          : externalCloseError === undefined
            ? {}
            : { error: externalCloseError },
      );
    }
  };
  executeTurnRef.current = executeTurn;

  late.executeTurn = executeTurn;
  late.readAssistantEntryText = ledger.readAssistantEntryText;
  late.readConversationEntriesView = ledger.readConversationEntriesView;

  return {
    isHostClosingOrClosed,
    mapThinkingLevel,
    resolveTurnRunBudget,
    executeTurn,
    finishNativeTurn: ledger.finishNativeTurn,
    cardPayloadHashOf: ledger.cardPayloadHashOf,
    loadCardRun: ledger.loadCardRun,
    currentCardEpoch: ledger.currentCardEpoch,
    recordCardRunRow: ledger.recordCardRunRow,
    withCardCommandLock: ledger.withCardCommandLock,
    cardRunRecordOf: ledger.cardRunRecordOf,
    readAssistantEntryEvidence: ledger.readAssistantEntryEvidence,
    readAssistantEntryText: ledger.readAssistantEntryText,
    finishCardRun: ledger.finishCardRun,
  };
}

export type HostTurnEngine = ReturnType<typeof createHostTurnEngine>;
