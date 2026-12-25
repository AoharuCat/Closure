import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { createNativeChapterSourceValidator } from '../../../nativeChapterSourceReceipt';
import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import {
  consumeNativeEnhancedAttempt,
  issueNativeEnhancedAttempt,
  nativeEnhancedRole,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import type { NativeEnhancedConversationReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { nativeEnhancedGoalId, readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { OPERATION_ORIGIN_REVISION, parseNativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { ProjectHostState, TurnOutcome } from '../types/internalHostState';
import { type ConfiguredOrigin, exactToolSubset, nativeId } from '../types/ownerGuards';
import { EnhancedHostStopError } from '@closure/desktop-agent';
import {
  isCliProtocol,
  type Json,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeHistoryMessage,
  type PiNativeToolExecute,
  type PiNativeTurnInput,
  type PiNativeUserContent,
} from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createEnhancedConversationLifecycle } from './enhancedConversationLifecycle';

export function createRestoreEnhancedDialogue(
  kernel: HostKernel,
  state: SupportState,
  deps: {
    enhancedConversationService: ReturnType<
      typeof createEnhancedConversationLifecycle
    >['enhancedConversationService'];
  },
) {
  const {
    actor,
    assertProject,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    enhancedPreflightOutcomes,
    exactOperationBindingInTx,
    late,
    now,
    options,
    projectPath,
    readNativeAuthorityChainInTx,
    readOperationSourceReceiptsInTx,
  } = kernel;
  const { isNativeSafetyRefusalText, isNativeSafetyRefusalOutcome, readLatestChildAnswerEntryId } =
    state;
  const { enhancedConversationService } = deps;
  const restoreEnhancedDialogue = async (
    host: ProjectHostState,
    input: Omit<PiNativeEnhancedGoalRunInput, 'abort' | 'validateSource'>,
    signal: AbortSignal,
    tools: {
      executeTool: PiNativeToolExecute;
      resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
      prepareSolverTools?: PiNativeEnhancedGoalConsumer['prepareSolverTools'];
      onEvent?: PiNativeTurnInput['onEvent'];
    },
    initialOutcome?: TurnOutcome,
    restoreOpts?: { emitPublishedAssistant?: boolean },
  ) => {
    const research = input.family === 'research';
    if (
      (input.family !== 'chat' && !research) ||
      input.role !== (research ? 'researcher-agent' : 'dialogue-root') ||
      input.ref.goalKey !==
        `${research ? 'research' : 'dialogue'}:${input.ref.operation.originalRequestId}`
    )
      throw new Error('native-enhanced-dialogue-locator-invalid');
    const service = await enhancedConversationService(host);
    const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const root = exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
      if (
        root.snapshot.rootKind !== (research ? 'child' : 'session') ||
        root.snapshot.rootSource !== (research ? 'research-dispatch' : 'dialogue') ||
        !root.snapshot.enhancedGeneration
      )
        throw new Error('native-enhanced-dialogue-original-unavailable');
      const frozen = JSON.parse(
        root.revisions['closure.enhanced-original-input'] ?? 'null',
      ) as unknown;
      if (
        !isPlainObject(frozen) ||
        typeof frozen.systemPrompt !== 'string' ||
        !Array.isArray(frozen.history) ||
        (typeof frozen.content !== 'string' && !Array.isArray(frozen.content))
      )
        throw new Error('native-enhanced-dialogue-input-unavailable');
      return {
        ...root,
        frozen: frozen as {
          systemPrompt: string;
          content: PiNativeUserContent;
          history: readonly PiNativeHistoryMessage[];
        },
        selection: parseNativeConfiguredRole(root.snapshot.roles[input.role]),
      };
    });
    const source =
      original.revisions.native_chapter_source_basis === undefined
        ? undefined
        : await createNativeChapterSourceValidator({
            projectPath,
            operation: input.ref.operation,
            readOriginalSourceRevisions: async ({ operation }) =>
              host.runtime.adapter.transactionSyncQueued(
                (tx) => exactOperationBindingInTx(host, tx, operation, 'history').revisions,
              ),
            readReceipts: async ({ operation, expectedSourceRevisions }) =>
              host.runtime.adapter.transactionSyncQueued((tx) =>
                readOperationSourceReceiptsInTx(host, tx, operation, expectedSourceRevisions),
              ),
          });
    const validateSource = async () => {
      signal.throwIfAborted();
      await source?.validateSource();
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const current = exactOperationBindingInTx(host, tx, input.ref.operation, 'history');
        const verdict = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          current.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!verdict.ok) throw new Error(`native-enhanced-dialogue-${verdict.code}`);
        if (
          current.revisions['closure.enhanced-original-input'] !==
            original.revisions['closure.enhanced-original-input'] ||
          nativeSourceHash(current.snapshot) !== nativeSourceHash(original.snapshot)
        )
          throw new Error('native-enhanced-dialogue-original-changed');
      });
    };
    const conversation = await host.runtime.harness.conversation(
      nativeId(original.conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) throw new Error('native-enhanced-dialogue-conversation-unavailable');
    let first = initialOutcome;
    const publicationMessage = async (
      data: Readonly<Record<string, Json>>,
      candidateSha256: string,
    ): Promise<AssistantMessage> => {
      if (
        Object.keys(data).length !== 1 ||
        typeof data.content !== 'string' ||
        nativeSourceHash(data) !== candidateSha256
      )
        throw new Error('native-enhanced-dialogue-candidate-invalid');
      const state = await host.runtime.adapter.transactionSyncQueued(
        (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
      );
      if (
        !state?.candidate ||
        state.candidate.hash !== candidateSha256 ||
        state.publication.status !== 'dispatching'
      )
        throw new Error('native-enhanced-dialogue-candidate-not-dispatching');
      if (!state.engine) {
        const staged = await service.stage({
          ref: input.ref,
          operation: state.decisionOriginal ?? input.ref.operation,
        });
        if (staged.candidateSha256 !== candidateSha256)
          throw new Error('native-enhanced-dialogue-candidate-source-mismatch');
        return staged.message;
      }
      // Published text comes from actual workspace data with same-goal write_data metadata.
      const sessionId = `enhanced-tvd:${nativeEnhancedGoalId(input.ref)}:${state.solverAttempts}`;
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const operation = { projectPath, sessionId, originalRequestId: `${sessionId}:fresh` };
        const member = exactOperationBindingInTx(host, tx, operation, 'history');
        const origin = JSON.parse(
          member.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
        ) as ConfiguredOrigin;
        if (
          origin.kind !== 'operation' ||
          origin.enhanced?.phase !== 'tvd' ||
          nativeSourceHash(origin.enhanced.ref) !== nativeSourceHash(input.ref) ||
          !sameRunBudgetBindingBlock(member.rawBlock, original.rawBlock)
        )
          throw new Error('native-enhanced-dialogue-workspace-source-unavailable');
        const entries = tx.allSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? ORDER BY id DESC',
          Number(member.conversationId),
        );
        for (const row of entries) {
          const entry = JSON.parse(row.record);
          if (entry.kind !== 'pi.assistant' || !entry.byTaskId) continue;
          const message = entry.model?.[0] as AssistantMessage | undefined;
          if (
            message?.role !== 'assistant' ||
            !message.content.some(
              (part) =>
                part.type === 'toolCall' &&
                part.name === 'tvd_write_data' &&
                nativeSourceHash(part.arguments.data) === candidateSha256,
            )
          )
            continue;
          const task = JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', entry.byTaskId)
              ?.record ?? 'null',
          );
          if (
            task?.kind !== 'pi.generation' ||
            String(task.conversationId) !== member.conversationId
          )
            throw new Error('native-enhanced-dialogue-workspace-task-mismatch');
          const { errorMessage: _error, ...metadata } = message;
          return {
            ...metadata,
            content: [{ type: 'text' as const, text: data.content as string }],
            stopReason: 'stop' as const,
          };
        }
        throw new Error('native-enhanced-dialogue-workspace-message-unavailable');
      });
    };
    const receipt = (value: Json): NativeEnhancedConversationReceipt | undefined => {
      if (
        !isPlainObject(value) ||
        value.kind !== 'native-enhanced-conversation-publication' ||
        value.version !== 1 ||
        nativeSourceHash(value.ref) !== nativeSourceHash(input.ref)
      )
        return undefined;
      return value as unknown as NativeEnhancedConversationReceipt;
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      executeTool: tools.executeTool,
      resolveTools: tools.resolveTools,
      ...(tools.prepareSolverTools ? { prepareSolverTools: tools.prepareSolverTools } : {}),
      async normal(attempt) {
        if (first) {
          const outcome = first;
          first = undefined;
          if (outcome.status === 'aborted') throw new EnhancedHostStopError({ kind: 'cancelled' });
          if (await isNativeSafetyRefusalOutcome(host, original.conversationId, outcome)) {
            return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
          }
          if (outcome.status !== 'completed')
            throw new Error(outcome.error ?? 'native-enhanced-dialogue-normal-failed');
          const staged = await service.stage({ ref: input.ref, operation: input.ref.operation });
          return { kind: 'candidate', data: staged.data, operation: input.ref.operation };
        }
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, input.ref)?.state,
        );
        const ordinal = state?.normalAttempts ?? 1;
        const childSessionId = `enhanced-dialogue:${nativeEnhancedGoalId(input.ref)}:${ordinal}`;
        const token =
          attempt.attempt ??
          issueNativeEnhancedAttempt({
            version: 1,
            ref: input.ref,
            role: input.role,
            phase: 'normal',
          });
        await validateSource();
        const visible = exactToolSubset(
          original.selection.toolCandidates ?? [],
          await tools.resolveTools(),
        );
        const selected = nativeEnhancedRole(
          original.selection,
          original.snapshot.enhancedGeneration!,
          consumeNativeEnhancedAttempt(token, input.ref.operation, input.role),
          readModelConfigFromDisk(),
        );
        const isDirectMode =
          input.forceDirect === true ||
          original.snapshot.enhancedGeneration?.config.executionMode === 'tagged-direct' ||
          !original.snapshot.enhancedGeneration?.evaluator;
        if (
          tools.onEvent &&
          (selected.modelRef.keyId !== original.selection.modelRef.keyId ||
            selected.modelRef.modelId !== original.selection.modelRef.modelId)
        ) {
          tools.onEvent({
            kind: 'model_fallback',
            from: original.selection.modelRef,
            to: selected.modelRef,
            reason: isDirectMode ? 'enhanced-tagged-direct' : 'enhanced-tagged-retry',
            attempt: ordinal,
          });
          tools.onEvent({ kind: 'model_selected', modelRef: selected.modelRef });
        }
        const shouldStreamDirect =
          Boolean(tools.onEvent) && (attempt.strategy === 'normal' || isDirectMode);
        const externalMode = isCliProtocol(
          (options.resolveExternalModel ?? resolveModel)(selected.modelRef).protocol,
        )
          ? ('closure-tools' as const)
          : undefined;
        const answer = await late.ports.runNativeChild(
          {
            projectPath,
            parentSessionId: input.ref.operation.sessionId,
            childSessionId,
            requestId: `${childSessionId}:normal`,
            role: input.role,
            systemPrompt: original.frozen.systemPrompt,
            taskPrompt: typeof original.frozen.content === 'string' ? original.frozen.content : '',
            operation: {
              ref: input.ref.operation,
              role: input.role,
              enhancedAttempt: token,
              source: 'enhanced-dialogue-normal',
              invocationKey: nativeEnhancedGoalId(input.ref),
              attempt: ordinal,
              localRoot: true,
              validateSource,
            },
            tools: visible,
            toolCandidates: original.selection.toolCandidates ?? [],
            resolveTools: tools.resolveTools,
            permissionMode: original.selection.permissionMode ?? 'readonly',
            maxRounds: original.selection.maxRounds ?? 16,
            ...(shouldStreamDirect
              ? {
                  onEvent: (event) => {
                    if (
                      event.kind === 'delta' ||
                      event.kind === 'assistant_start' ||
                      event.kind === 'model_selected' ||
                      event.kind === 'model_fallback'
                    )
                      tools.onEvent!(event);
                  },
                }
              : {}),
            ...(externalMode === undefined ? {} : { externalMode }),
            abort: signal,
          },
          tools.executeTool,
        );
        if (answer.status === 'aborted') throw new EnhancedHostStopError({ kind: 'cancelled' });
        if (answer.status !== 'completed') throw new Error(answer.error);
        if (!answer.operation)
          throw new Error('native-enhanced-dialogue-normal-operation-unavailable');
        const childConvId = answer.nativeConversationId;
        if (childConvId) {
          const childAnswerEntryId = await readLatestChildAnswerEntryId(
            host,
            childConvId,
            `${childSessionId}:normal`,
          );
          if (
            await isNativeSafetyRefusalOutcome(host, childConvId, {
              status: 'completed',
              answerEntryId: childAnswerEntryId,
            })
          ) {
            await host.runtime.adapter.transactionSyncQueued((tx) =>
              service.admitInTx(tx, { ref: input.ref, operation: answer.operation! }),
            );
            return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
          }
        }
        const staged = await service.stage({ ref: input.ref, operation: answer.operation });
        if (
          !staged.data.content.trim() &&
          isNativeSafetyRefusalText(JSON.stringify(staged.message))
        ) {
          return Object.assign({ kind: 'failed' as const }, { safetyRefusal: true as const });
        }
        return { kind: 'candidate', data: staged.data, operation: answer.operation };
      },
      async publish({ data, candidateSha256 }) {
        await validateSource();
        const message = await publicationMessage(data, candidateSha256);
        const previous = await host.runtime.adapter.transactionSyncQueued(
          (tx) =>
            readNativeEnhancedGoalState(tx, input.ref)?.state.publicationHistory?.at(-1)?.receipt,
        );
        const prior = previous === undefined ? undefined : receipt(previous);
        if (previous !== undefined && !prior)
          throw new Error('native-enhanced-dialogue-previous-receipt-invalid');
        await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
        const published = await service.publish(
          {
            ref: input.ref,
            data: { content: data.content as string },
            candidateSha256,
            message,
            ...(prior ? { previousReceipt: prior } : {}),
          },
          conversation,
          host.context,
        );
        if (published.status !== 'confirmed')
          throw new Error('native-enhanced-dialogue-publication-unknown', {
            cause: published.cause,
          });
        if (restoreOpts?.emitPublishedAssistant && tools.onEvent) {
          const providerKeyId =
            typeof message.provider === 'string'
              ? message.provider.replace(/::bg$/, '')
              : original.selection.modelRef.keyId;
          tools.onEvent({
            kind: 'assistant',
            messageId: `pi@${published.receipt.entryId}`,
            nativeEntryId: String(published.receipt.entryId),
            text: data.content as string,
            toolCalls: [],
            modelRef: {
              keyId: providerKeyId,
              modelId: message.model || original.selection.modelRef.modelId,
            },
            stopReason: message.stopReason,
          });
        }
        return published.receipt as unknown as Json;
      },
      async validatePublished({ data, receipt: value }) {
        const actual = receipt(value);
        if (!actual) return false;
        const result = await service.readPublication({
          ref: input.ref,
          candidateSha256: nativeSourceHash(data),
          receipt: actual,
        });
        return result.status === 'confirmed';
      },
      async reconcilePublication({ candidateSha256 }) {
        const result = await service.readPublication({ ref: input.ref, candidateSha256 });
        return result.status === 'confirmed'
          ? { status: 'confirmed', receipt: result.receipt as unknown as Json }
          : { status: 'unknown' };
      },
      async preparePublishedRevision({ candidateSha256, receipt: value }) {
        const actual = receipt(value);
        return (
          !!actual &&
          (await service.preparePublishedRevision({
            ref: input.ref,
            candidateSha256,
            receipt: actual,
          }))
        );
      },
    };
    await validateSource();
    return {
      validateSource,
      consumer,
      modelRef: original.selection.modelRef,
      readSourceAssistant: (sourceMessageId: string) =>
        late.ports.readNativeOperationAssistantText!({
          operation: input.ref.operation,
          sourceMessageId,
        }),
    };
  };
  return restoreEnhancedDialogue;
}
