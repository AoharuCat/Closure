import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { runTurnWithRefusalRollback } from '../preWriteCheckpoint';
import type { PiNativeTurnEvent } from '@closure/shared-contracts';
import { join } from 'node:path';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { TurnOutcome } from '../types/internalHostState';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import { prepareNativeTurnExecution } from './nativeTurnPrepare';

export function createRunNativeTurnPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'runNativeTurn'> {
  const { enhancedPreflightChecks, enhancedPreflightConversations, now, projectPath } = deps.kernel;
  const {
    deferredTurnFinishes,
    enhancedConversationIntakes,
    enhancedConversationService,
    isNativeSafetyRefusalOutcome,
    releaseEnhancedDialogue,
    resolveRefusalRollbackPolicy,
    safetyRefusalFallbackConversations,
  } = deps.enhanced;
  const { nativeUserContent, projectionModelRef } = deps.tools;
  const { executeTurn, finishNativeTurn } = deps.turnEngine;
  return {
    async runNativeTurn(initialInput, executeTool) {
      const prepared = await prepareNativeTurnExecution(deps, initialInput);
      if ('status' in prepared) return prepared;
      const {
        host,
        conversation,
        input,
        branchParent,
        operationBudget,
        generation,
        cap,
        ordinarySource,
        frozenOperation,
        enhancedCapture,
        enhancedRef,
        hasEnhancedFallbackArmed,
        needsInteractiveParentTurn,
        convKey,
        preflightHook,
        effectiveSystemPrompt,
      } = prepared;
      let finalStatus: TurnOutcome['status'] = 'error';
      try {
        const outcome = await runTurnWithRefusalRollback({
          host,
          conversation,
          conversationId: convKey,
          baseRequestId: input.requestId,
          abort: input.abort,
          now,
          onEvent: input.onEvent,
          notifyRetry: (retry) => notifyModelRetryEvent(retry),
          policy: resolveRefusalRollbackPolicy(
            enhancedCapture?.config.safetyRefusalFallback,
            enhancedCapture?.config.refusalSameModelRetries,
            input.sessionId,
          ),
          isHostClosingOrClosed: () => deps.turnEngine.isHostClosingOrClosed(host),
          isEnhancedPrivateStaging: () => enhancedConversationIntakes.has(convKey),
          hasEnhancedFallbackArmed,
          safetyRefusalFallbackConversations,
          isNativeSafetyRefusalOutcome,
          finishTurn: (reqId, st) => finishNativeTurn(host, convKey, reqId, st),
          executeAttempt: ({ requestId: attemptReqId, attemptIndex, postWriteAnchor }) =>
            executeTurn(host, {
              conversation,
              lane: 'dialogue',
              modelRef: input.modelRef!,
              systemPrompt: postWriteAnchor
                ? `${effectiveSystemPrompt ?? ''}${postWriteAnchor.systemPromptSuffix}`
                : effectiveSystemPrompt,
              thinkingLevel: input.thinkingLevel,
              thinkingOverride: input.thinkingOverride,
              tools: input.tools,
              toolCandidates: input.toolCandidates,
              resolveTools: input.resolveTools,
              permissionMode: input.permissionMode,
              role: input.role,
              media: input.media,
              requestId: attemptReqId,
              followUpOfRequestId: attemptIndex === 0 ? input.followUpOfRequestId : undefined,
              content: postWriteAnchor
                ? postWriteAnchor.continuationContent
                : nativeUserContent(input.userContent, input.sessionId),
              recoveredAuthorQuestion:
                attemptIndex === 0 ? input.recoveredAuthorQuestion : undefined,
              history: attemptIndex === 0 ? input.history : undefined,
              sourceRevisions: input.sourceRevisions,
              fallbacks: input.fallbacks,
              stopMarkers: input.stopMarkers,
              maxRounds: input.maxRounds,
              ...(operationBudget ? { operationBudget, generation, maxOutputTokens: cap } : {}),
              ...(ordinarySource
                ? {
                    validateSource: ordinarySource.validateSource,
                    onOperationBound: async () => {
                      ordinarySource!.bindOperation({
                        projectPath,
                        sessionId: input.sessionId,
                        originalRequestId: input.followUpOfRequestId ?? input.requestId,
                      });
                    },
                  }
                : {}),
              toolErrorPolicy: input.toolErrorPolicy,
              parentConversationId: branchParent,
              runPlan: input.runPlan,
              abort: input.abort,
              onEvent: input.onEvent,
              executeTool,
              externalSessionId: input.sessionId,
              externalMode: input.externalMode,
            }),
        }).finally(() => {
          safetyRefusalFallbackConversations.delete(convKey);
          enhancedPreflightChecks.delete(convKey);
          enhancedPreflightConversations.delete(convKey);
        });
        finalStatus = outcome.status;
        if (
          enhancedRef &&
          outcome.status !== 'aborted' &&
          !(
            needsInteractiveParentTurn &&
            outcome.status === 'error' &&
            outcome.error?.startsWith('unanswered:')
          )
        ) {
          const enhancedResolveTools =
            input.resolveTools ??
            (async () => {
              if ((input.toolCandidates ?? input.tools).length)
                throw new Error('native-enhanced-live-tool-resolver-required');
              return [];
            });
          const emitEnhancedPublished = (published: {
            answerEntryId: string;
            message: import('@earendil-works/pi-ai').AssistantMessage;
          }) => {
            finalStatus = 'completed';
            const { message } = published;
            input.onEvent({
              kind: 'assistant',
              messageId: `pi@${published.answerEntryId}`,
              nativeEntryId: published.answerEntryId,
              turnRequestId: input.followUpOfRequestId ?? input.requestId,
              text: message.content
                .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                .join(''),
              toolCalls: [],
              modelRef: projectionModelRef(message.provider, message.model),
              stopReason: message.stopReason,
            } as PiNativeTurnEvent);
            return {
              status: 'completed' as const,
              answerEntryId: published.answerEntryId,
              enhancedGoal: enhancedRef,
            };
          };
          if (needsInteractiveParentTurn) {
            const published = await releaseEnhancedDialogue(
              host,
              enhancedRef,
              'chat',
              input.abort,
              {
                executeTool,
                resolveTools: enhancedResolveTools,
                ...(input.prepareSolverTools
                  ? { prepareSolverTools: input.prepareSolverTools }
                  : {}),
                onEvent: input.onEvent,
              },
              outcome,
            );
            return emitEnhancedPublished(published);
          }
          let shouldEnterEnhancedGoal = preflightHook?.shouldEnterEnhanced() ?? false;
          let forceEffective = preflightHook?.forceEffective() ?? false;
          if (
            !shouldEnterEnhancedGoal &&
            enhancedCapture?.config.safetyRefusalFallback &&
            (await isNativeSafetyRefusalOutcome(host, convKey, outcome))
          ) {
            const service = await enhancedConversationService(host);
            enhancedConversationIntakes.set(convKey, {
              ref: enhancedRef,
              operation: enhancedRef.operation,
            });
            await host.runtime.adapter.transactionSyncQueued((tx) =>
              service.admitInTx(tx, { ref: enhancedRef, operation: enhancedRef.operation }),
            );
            shouldEnterEnhancedGoal = true;
            forceEffective = true;
          }
          if (shouldEnterEnhancedGoal) {
            const published = await releaseEnhancedDialogue(
              host,
              enhancedRef,
              'chat',
              input.abort,
              {
                executeTool,
                resolveTools: enhancedResolveTools,
                ...(input.prepareSolverTools
                  ? { prepareSolverTools: input.prepareSolverTools }
                  : {}),
                onEvent: input.onEvent,
              },
              undefined,
              { forceEffective },
            );
            return emitEnhancedPublished(published);
          }
        }
        if (outcome.status === 'completed')
          return { status: 'completed', answerEntryId: outcome.answerEntryId ?? '' };
        if (outcome.status === 'aborted') return { status: 'aborted' };
        return { status: 'error', error: outcome.error ?? 'unknown' };
      } finally {
        preflightHook?.cleanup();
        safetyRefusalFallbackConversations.delete(convKey);
        const pendingReqId = deferredTurnFinishes.get(convKey);
        if (enhancedRef) {
          enhancedConversationIntakes.delete(convKey);
          if (input.abort.aborted || deps.turnEngine.isHostClosingOrClosed(host)) {
            deferredTurnFinishes.delete(convKey);
            await finishNativeTurn(
              host,
              convKey,
              pendingReqId ?? enhancedRef.operation.originalRequestId,
              'aborted',
            );
          } else if (pendingReqId !== undefined) {
            const pausedGoal = await host.runtime.adapter.transactionSyncQueued((tx) => {
              const saved = readNativeEnhancedGoalState(tx, enhancedRef)?.state;
              return Boolean(saved && !saved.completed && saved.stage !== 'cancelled');
            });
            deferredTurnFinishes.delete(convKey);
            if (!pausedGoal) {
              await finishNativeTurn(
                host,
                convKey,
                pendingReqId,
                finalStatus === 'aborted'
                  ? 'aborted'
                  : finalStatus === 'completed'
                    ? 'completed'
                    : 'error',
              );
            }
          }
        } else if (pendingReqId !== undefined) {
          deferredTurnFinishes.delete(convKey);
          await finishNativeTurn(
            host,
            convKey,
            pendingReqId,
            finalStatus === 'aborted'
              ? 'aborted'
              : finalStatus === 'completed'
                ? 'completed'
                : 'error',
          );
        }
      }
    },
  };
}
