import { createSearchBoostReportNormal } from '../../tool/dispatch-researcher';
import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import { getSession, addMessage, updateStatus, loadSession } from '../../agent/session';
import { registry } from '../../tool/registry';
import type {
  NativeDialoguePorts,
  PiNativeEnhancedGoalConsumer,
  PiNativeEnhancedGoalRestorer,
  PiNativeToolCall,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import { type ChildStreamEvent, type SessionMessage } from '../../types';
import { persistSession } from './eventsAndGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type {
  ResearchReportOwner,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function registerChatAndResearchGoalRestorers(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<
    NativeDialogueBridge,
    'requireNativeDialogue' | 'createResearchReportRunner' | 'createNativeDialogueToolBridge'
  >,
  registerRestorerSafe: (restorer: PiNativeEnhancedGoalRestorer) => void,
): void {
  const { runtimeEventPump, projectToolSpecForNative, runtime } = ctx;
  const { requireNativeDialogue, createResearchReportRunner, createNativeDialogueToolBridge } =
    bridge;

  for (const family of ['chat', 'research'] as const)
    registerRestorerSafe({
      family,
      async restore(input, signal) {
        const research = family === 'research';
        const operation = input.ref.operation;
        const session =
          getSession(operation.sessionId) ??
          loadSession(operation.sessionId, operation.projectPath);
        if (!session || session.projectPath !== operation.projectPath)
          throw new Error('native-enhanced-chat-session-unavailable');
        const ports = await requireNativeDialogue(operation.projectPath, []);
        if (research && input.role === 'research-report') {
          if (
            !ports.restoreNativeEnhancedResearchReport ||
            !ports.readNativeOperationRoleToolCandidates
          )
            throw new Error('native-research-report-restore-unavailable');
          await runtime.refreshWorkbenchAuthority(session.id);
          return ports.restoreNativeEnhancedResearchReport(input, signal, async (original) => {
            signal.throwIfAborted();
            const specs = await ports.readNativeOperationRoleToolCandidates!({
              operation: original.operation,
              role: 'research-report',
              toolOccurrence: original.toolOccurrence,
            });
            const tools = specs.map((spec) => {
              const definition = registry.get(spec.id);
              if (!definition) throw new Error('native-research-report-tool-unavailable');
              const captured = { ...definition, description: spec.description };
              if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
                throw new Error('native-research-report-manifest-mismatch');
              return captured;
            });
            const originalReference = Object.freeze({
              sessionId: original.operation.sessionId,
              originalRequestId: original.operation.originalRequestId,
              toolOccurrence: original.toolOccurrence,
            });
            const emitChildEvent = (event: ChildStreamEvent) =>
              runtimeEventPump?.(session.id, { type: 'child', data: event });
            const bridgeInstance = await createNativeDialogueToolBridge(
              {
                sessionId: session.id,
                session,
                requestId: original.operation.originalRequestId,
                tools,
                toolCandidates: specs,
                modelRef: original.modelRef,
                abort: signal,
                lane: 'session',
                enableQuestionChannel: true,
                emitChildEvent,
                emitChainEvent: (event) => runtimeEventPump?.(session.id, event),
                emitConfirmation: (pending) =>
                  runtimeEventPump?.(session.id, { type: 'confirm_required', data: pending }),
              },
              (sourceMessageId) => {
                if (!ports.readNativeOperationAssistantText)
                  throw new Error('native-research-report-assistant-reader-unavailable');
                return ports.readNativeOperationAssistantText({
                  operation: original.operation,
                  sourceMessageId,
                });
              },
            );
            const owner: ResearchReportOwner = {
              sessionId: session.id,
              operation: original.operation,
              toolOccurrence: original.toolOccurrence,
              abort: signal,
              assertCurrent: () => signal.throwIfAborted(),
              memberAttempts: {
                [SEARCH_BOOST_ROLES.searcher]: 0,
                [SEARCH_BOOST_ROLES.summarizer]: 0,
              },
            };
            // Parsing and closing over the qualified original parameters does no
            // research. Only the host's later normal callback starts actual leaves.
            const runNormal = createSearchBoostReportNormal(original.params, {
              sessionId: session.id,
              projectPath: session.projectPath,
              abort: signal,
              nativeTurnReference: originalReference,
              skillExecutor: runtime,
              emitChildEvent,
            });
            return createResearchReportRunner(owner, bridgeInstance, runNormal);
          });
        }
        if (!ports.restoreNativeEnhancedDialogue || !ports.readNativeOperationRoleToolCandidates)
          throw new Error('native-enhanced-chat-restore-unavailable');
        await runtime.refreshWorkbenchAuthority(session.id);
        const bridgeRef: {
          current?: Awaited<ReturnType<typeof createNativeDialogueToolBridge>>;
        } = {};
        let emittedFinalAssistant = false;
        const emitRestoredAssistantMessage = (msg: SessionMessage) => {
          const liveSession = getSession(session.id) ?? session;
          const alreadyExists = msg.nativeEntryId
            ? liveSession.messages.some((m) => m.nativeEntryId === msg.nativeEntryId)
            : liveSession.messages.some((m) => m.id === msg.id);
          if (!alreadyExists) addMessage(liveSession.id, msg);
          liveSession.error = undefined;
          updateStatus(liveSession.id, 'idle');
          persistSession(liveSession);
          runtimeEventPump?.(liveSession.id, {
            type: 'assistant',
            data: {
              id: msg.id,
              content: msg.content,
              ...(msg.toolCalls?.length ? { toolCalls: msg.toolCalls } : {}),
              ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
            },
          });
          runtimeEventPump?.(liveSession.id, { type: 'done', data: { status: 'idle' } });
        };
        const onRestoreEvent = (event: PiNativeTurnEvent): void => {
          if (signal.aborted) return;
          if (event.kind === 'delta') {
            runtimeEventPump?.(session.id, {
              type: 'delta',
              data: { messageId: event.messageId, channel: event.field, delta: event.text },
            });
            return;
          }
          if (event.kind === 'assistant') {
            emittedFinalAssistant = true;
            const msg: SessionMessage = {
              id: event.messageId,
              nativeEntryId: event.nativeEntryId,
              role: 'assistant',
              content: event.text,
              ...(event.toolCalls.length > 0
                ? {
                    toolCalls: event.toolCalls.map((tc) => ({
                      id: tc.id,
                      name: tc.name,
                      arguments: tc.arguments,
                    })),
                  }
                : {}),
              createdAt: Date.now(),
              ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}),
              ...(event.reasoningSignature !== undefined
                ? { reasoningSignature: event.reasoningSignature }
                : {}),
              ...(event.modelRef !== undefined
                ? {
                    generatedBy: {
                      keyId: event.modelRef.keyId,
                      modelId: event.modelRef.modelId,
                      ...(event.modelIdentity === undefined
                        ? {}
                        : { reportedModelIds: event.modelIdentity.reportedModelIds }),
                    },
                  }
                : {}),
            };
            emitRestoredAssistantMessage(msg);
            return;
          }
          if (event.kind === 'model_fallback') {
            runtimeEventPump?.(session.id, {
              type: 'model-fallback',
              data: {
                from: event.from,
                to: event.to,
                reason: event.reason,
                attempt: event.attempt,
              },
            });
            return;
          }
          if (event.kind === 'compaction') {
            runtimeEventPump?.(session.id, {
              type: 'compaction',
              data: { compactedCount: event.compactedCount },
            });
            return;
          }
          if (event.kind === 'context_usage') {
            const { kind: _kind, ...data } = event;
            runtimeEventPump?.(session.id, { type: 'context-usage', data });
          }
        };
        // The host factory rebuilds only the original consumer. Physical execution
        // starts after its frozen metadata and the original tool bridge are ready.
        const restoreTools = {
          async executeTool(call: PiNativeToolCall) {
            if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
            signal.throwIfAborted();
            await runtime.refreshWorkbenchAuthority(session.id);
            return bridgeRef.current.executeTool(call);
          },
          async resolveTools() {
            if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
            signal.throwIfAborted();
            await runtime.refreshWorkbenchAuthority(session.id);
            return bridgeRef.current.resolveTools();
          },
          async prepareSolverTools(
            solverInput: Parameters<
              NonNullable<PiNativeEnhancedGoalConsumer['prepareSolverTools']>
            >[0],
          ) {
            if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
            signal.throwIfAborted();
            return bridgeRef.current.prepareSolverTools(solverInput);
          },
          onEvent: onRestoreEvent,
        } as Parameters<NonNullable<NativeDialoguePorts['restoreNativeEnhancedDialogue']>>[2];
        const restored = await ports.restoreNativeEnhancedDialogue(input, signal, restoreTools);
        const specs = await ports.readNativeOperationRoleToolCandidates({
          operation,
          role: input.role,
        });
        const tools = specs.map((spec) => {
          const definition = registry.get(spec.id);
          if (!definition) throw new Error('native-enhanced-chat-tool-unavailable');
          const captured = { ...definition, description: spec.description };
          if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
            throw new Error('native-enhanced-chat-tool-manifest-mismatch');
          return captured;
        });
        bridgeRef.current = await createNativeDialogueToolBridge(
          {
            sessionId: session.id,
            session,
            requestId: operation.originalRequestId,
            tools,
            toolCandidates: specs,
            modelRef: restored.modelRef,
            abort: signal,
            lane: research ? 'child' : 'session',
            parentSessionId: session.parentId,
            enableQuestionChannel: !research,
            emitChildEvent: (event) =>
              runtimeEventPump?.(session.id, { type: 'child', data: event }),
            emitChainEvent: (event) => runtimeEventPump?.(session.id, event),
            emitConfirmation: (pending) =>
              runtimeEventPump?.(session.id, { type: 'confirm_required', data: pending }),
          },
          restored.readSourceAssistant,
        );
        const wrappedConsumer: PiNativeEnhancedGoalConsumer = {
          ...restored.consumer,
          async publish(publishInput) {
            const receipt = await restored.consumer.publish(publishInput);
            if (
              !emittedFinalAssistant &&
              !signal.aborted &&
              typeof publishInput.data.content === 'string'
            ) {
              const recObj =
                receipt && typeof receipt === 'object'
                  ? (receipt as { entryId?: unknown })
                  : undefined;
              const nativeEntryId =
                recObj?.entryId !== undefined ? String(recObj.entryId) : undefined;
              emittedFinalAssistant = true;
              emitRestoredAssistantMessage({
                id: nativeEntryId
                  ? `enhanced-restored-${nativeEntryId}`
                  : `enhanced-restored-${Date.now()}`,
                ...(nativeEntryId ? { nativeEntryId } : {}),
                role: 'assistant',
                content: publishInput.data.content,
                createdAt: Date.now(),
              });
            }
            return receipt;
          },
        };
        return { validateSource: restored.validateSource, consumer: wrappedConsumer };
      },
    });
}
