import { runWithoutRunPhaseObserver } from '@closure/shell-core/model/runPhaseContext';
import { assertNativeArcRecipeCurrent } from '../../nativeArcCompletion';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { observeNativeResearchDelivery } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { REPLAY_EVIDENCE_MAX_PAGES, type TurnOutcome } from '../types/internalHostState';
import { nativeId } from '../types/ownerGuards';
import type { PiNativeChildResult } from '@closure/shared-contracts';
import type { Conversation, EntryId } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import { admitNativeChildTurn } from './nativeChildAdmission';
import { prepareNativeChildContextAndPreflight } from './nativeChildContextAndPreflight';

export function createRunNativeChildPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'runNativeChild'> {
  const {
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    exactOperationBindingInTx,
    readNativeAuthorityChainInTx,
    sourceValidators,
  } = deps.kernel;
  const {
    deferredTurnFinishes,
    enhancedConversationIntakes,
    enhancedConversationService,
    isNativeSafetyRefusalOutcome,
    releaseEnhancedDialogue,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const { executeTurn, finishNativeTurn, readAssistantEntryEvidence } = deps.turnEngine;
  return {
    async runNativeChild(initialInput, executeTool) {
      const admitted = await admitNativeChildTurn(deps, initialInput);
      if (!('kind' in admitted) || admitted.kind !== 'admitted') return admitted;
      const prepared = await prepareNativeChildContextAndPreflight(deps, admitted);
      if (!('kind' in prepared) || prepared.kind !== 'ready') return prepared;
      const {
        host,
        input,
        configured,
        discussionValidateSource,
        exact,
        solverDescendant,
        solverValidateSource,
        cap,
        local,
        localRef,
        replayRoot,
        parentConversationId,
        conversation,
        atlasRecipe,
        arcRecipe,
        enhancedNormalContent,
        enhancedNormalHistory,
        events,
        researchRef,
        researchCapture,
        reportRef,
        childConvKey,
        researchPreflightHook,
      } = prepared;
      let childFinalStatus: TurnOutcome['status'] = 'error';
      try {
        const outcome = await runWithoutRunPhaseObserver(async () => {
          try {
            return await executeTurn(host, {
              conversation,
              lane: 'background',
              modelRef: input.modelRef!,
              systemPrompt: input.systemPrompt,
              thinkingLevel: input.thinkingLevel,
              ...(input.thinkingOverride === undefined
                ? {}
                : { thinkingOverride: input.thinkingOverride }),
              tools: input.tools,
              ...(input.toolCandidates === undefined
                ? {}
                : { toolCandidates: input.toolCandidates }),
              ...(input.resolveTools === undefined ? {} : { resolveTools: input.resolveTools }),
              permissionMode: input.permissionMode,
              role: input.role,
              media: input.media,
              requestId: input.requestId,
              content: enhancedNormalContent ?? input.taskPrompt,
              history: enhancedNormalHistory,
              sourceRevisions: input.sourceRevisions,
              fallbacks: input.fallbacks,
              stopMarkers: input.stopMarkers,
              maxRounds: input.maxRounds,
              ...(cap === undefined ? {} : { maxOutputTokens: cap }),
              ...(configured === undefined
                ? {}
                : {
                    operationBudget: configured.block,
                    configuredOrigin: configured.origin,
                    generation: configured.selection.generation,
                  }),
              ...(solverDescendant && exact
                ? { generation: exact.generation, validateSource: solverValidateSource }
                : {}),
              ...((input.operation?.validateSource ??
                discussionValidateSource ??
                (configured === undefined
                  ? undefined
                  : sourceValidators.get(configured.conversationId))) === undefined
                ? {}
                : {
                    validateSource:
                      input.operation?.validateSource ??
                      discussionValidateSource ??
                      sourceValidators.get(configured!.conversationId),
                  }),
              ...(arcRecipe === undefined
                ? {}
                : {
                    validateSource: async () => {
                      await (
                        input.operation?.validateSource ??
                        discussionValidateSource ??
                        (configured ? sourceValidators.get(configured.conversationId) : undefined)
                      )?.();
                      assertNativeArcRecipeCurrent(arcRecipe);
                    },
                  }),
              ...(localRef === undefined || input.operation?.onOperationBound === undefined
                ? {}
                : {
                    onOperationBound: (() => {
                      let bound = false;
                      return async () => {
                        if (bound) return;
                        await host.runtime.adapter.transactionSyncQueued((tx) => {
                          exactOperationBindingInTx(host, tx, localRef!, true);
                          readNativeAuthorityChainInTx(host, tx, childConvKey, ['readonly']);
                        });
                        await input.operation!.onOperationBound!(localRef!);
                        bound = true;
                      };
                    })(),
                  }),
              ...(exact === undefined
                ? {}
                : {
                    exactOneShotOrigin: {
                      ...input.origin!,
                      conversationId: exact.conversationId,
                      ...(solverDescendant ? { configuredRoleWitness: true } : {}),
                    },
                  }),
              ...(input.toolErrorPolicy === undefined
                ? {}
                : { toolErrorPolicy: input.toolErrorPolicy }),
              parentConversationId,
              abort: input.abort,
              onEvent: (event) => {
                events.push(event);
                input.onEvent?.(event);
              },
              executeTool,
              externalSessionId: input.childSessionId,
              ...(input.externalMode === undefined ? {} : { externalMode: input.externalMode }),
            });
          } finally {
            safetyRefusalFallbackConversations.delete(childConvKey);
            enhancedPreflightChecks.delete(childConvKey);
            enhancedPreflightConversations.delete(childConvKey);
          }
        });
        childFinalStatus = outcome.status;
        if (outcome.status === 'aborted') return { status: 'aborted' };
        let enteredResearchEnhanced = false;
        let evidence: { text: string; stopReason?: string | undefined } | undefined;
        if (researchRef) {
          let shouldEnter = researchPreflightHook?.shouldEnterEnhanced() ?? false;
          let forceEffective = researchPreflightHook?.forceEffective() ?? false;
          if (
            !shouldEnter &&
            researchCapture?.config.safetyRefusalFallback &&
            (await isNativeSafetyRefusalOutcome(host, childConvKey, outcome))
          ) {
            const service = await enhancedConversationService(host);
            enhancedConversationIntakes.set(childConvKey, {
              ref: researchRef,
              operation: localRef!,
            });
            await host.runtime.adapter.transactionSyncQueued((tx) =>
              service.admitInTx(tx, { ref: researchRef, operation: localRef! }),
            );
            shouldEnter = true;
            forceEffective = true;
          }
          if (shouldEnter) {
            enteredResearchEnhanced = true;
            const released = await releaseEnhancedDialogue(
              host,
              researchRef,
              'research',
              input.abort,
              {
                executeTool,
                resolveTools:
                  input.resolveTools ??
                  (async () => {
                    if ((input.toolCandidates ?? input.tools).length)
                      throw new Error('native-enhanced-live-tool-resolver-required');
                    return [];
                  }),
                ...(input.prepareSolverTools
                  ? { prepareSolverTools: input.prepareSolverTools }
                  : {}),
              },
              undefined,
              { forceEffective },
            );
            childFinalStatus = 'completed';
            evidence = await readAssistantEntryEvidence(host, childConvKey, released.answerEntryId);
          }
        }
        if (!enteredResearchEnhanced) {
          if (outcome.status === 'error')
            return { status: 'error', error: outcome.error ?? 'unknown' };
          const final = [...events].reverse().find((event) => event.kind === 'assistant');
          evidence =
            outcome.answerEntryId !== undefined
              ? await readAssistantEntryEvidence(host, childConvKey, outcome.answerEntryId)
              : final !== undefined && final.kind === 'assistant'
                ? final
                : undefined;
        }
        // Replays emit no fresh events. Count only this exact input-to-answer range,
        // never later turns in a reused child conversation or provider attempts.
        const own = await host.runtime.storage.submissionByRequest(
          conversation.id,
          input.requestId,
          host.context,
        );
        let committedRounds = events.filter((event) => event.kind === 'assistant').length;
        if (own?.status === 'done' && outcome.answerEntryId !== undefined) {
          committedRounds = 0;
          let cursor: Parameters<Conversation['entries']>[2];
          for (let page = 0; ; page++) {
            if (page >= REPLAY_EVIDENCE_MAX_PAGES)
              throw new Error('native-child-round-evidence-exhausted');
            const entries = await conversation.entries(
              { minEntryId: own.entry, maxEntryId: nativeId(outcome.answerEntryId) as EntryId },
              50,
              cursor,
              host.context,
            );
            committedRounds += entries.items.filter(
              (entry) =>
                entry.byTaskId !== undefined &&
                entry.model?.some((message) => message.role === 'assistant'),
            ).length;
            if (entries.next === undefined) break;
            cursor = entries.next;
          }
        } else if (enteredResearchEnhanced && committedRounds === 0) {
          committedRounds = 1;
        }
        // These are explicit carriers emitted by the existing Anthropic text and
        // native gateway paths. This classification only retains unverified history;
        // neither an API name nor missing physical evidence grants qualification.
        // Missing/unknown APIs keep the locator and the original fail-closed reader.
        const arcAnswer =
          arcRecipe && outcome.answerEntryId !== undefined
            ? await host.runtime.storage.entry(
                nativeId(outcome.answerEntryId) as EntryId,
                host.context,
              )
            : undefined;
        const arcApi = arcAnswer?.entry.model?.find((message) => message.role === 'assistant')?.api;
        const unsupportedArcCarrier =
          arcApi === 'anthropic-messages' || arcApi === 'closure-gateway';
        const result: PiNativeChildResult = {
          status: 'completed',
          content: evidence?.text ?? '',
          ...(enteredResearchEnhanced && researchRef ? { enhancedGoal: researchRef } : {}),
          ...(evidence?.stopReason === undefined ? {} : { stopReason: evidence.stopReason }),
          committedRounds,
          nativeConversationId: childConvKey,
          ...(localRef === undefined ? {} : { operation: localRef }),
          ...(atlasRecipe && outcome.answerEntryId !== undefined
            ? {
                atlasSyncReviewLocator: {
                  operation: atlasRecipe.operation,
                  conversationId: childConvKey,
                  requestId: input.requestId,
                  answerEntryId: outcome.answerEntryId,
                },
              }
            : {}),
          ...(arcRecipe && outcome.answerEntryId !== undefined && !unsupportedArcCarrier
            ? {
                arcAuditLocator: {
                  operation: arcRecipe.operation,
                  conversationId: childConvKey,
                  requestId: input.requestId,
                  answerEntryId: outcome.answerEntryId,
                },
              }
            : {}),
        };
        observeNativeResearchDelivery(input, result);
        return result;
      } finally {
        researchPreflightHook?.cleanup();
        safetyRefusalFallbackConversations.delete(childConvKey);
        if (researchRef || reportRef) {
          enhancedConversationIntakes.delete(childConvKey);
        }
        if (researchRef) {
          const pendingReqId = deferredTurnFinishes.get(childConvKey);
          if (input.abort.aborted || deps.turnEngine.isHostClosingOrClosed(host)) {
            deferredTurnFinishes.delete(childConvKey);
            await finishNativeTurn(
              host,
              childConvKey,
              pendingReqId ?? researchRef.operation.originalRequestId,
              'aborted',
            );
          } else if (pendingReqId !== undefined) {
            const pausedGoal = await host.runtime.adapter.transactionSyncQueued((tx) => {
              const saved = readNativeEnhancedGoalState(tx, researchRef)?.state;
              return Boolean(saved && !saved.completed && saved.stage !== 'cancelled');
            });
            deferredTurnFinishes.delete(childConvKey);
            if (!pausedGoal) {
              await finishNativeTurn(
                host,
                childConvKey,
                pendingReqId,
                childFinalStatus === 'aborted'
                  ? 'aborted'
                  : childFinalStatus === 'completed'
                    ? 'completed'
                    : 'error',
              );
            }
          }
        }
      }
    },
  };
}
