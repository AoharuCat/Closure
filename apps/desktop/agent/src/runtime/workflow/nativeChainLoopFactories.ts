import { randomUUID } from 'node:crypto';
import { type InChainReadonlyLoopRunner } from '../../nodes/revision-optimizer-node';
import { currentChainNodeScope } from '../chainNodeScope';
import { createReadonlyConvergenceGuard } from './childReadonlyGuards';
import {
  currentNativeChapterEnhancedAttempt,
  type NativeChapterOperation,
  type NativeChapterWriterToolBridge,
  type NativeChapterWriterToolScope,
} from '../../nodes/native-chapter-operation';
import {
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  type CreateNativeAgentLoopSession,
  type NativeAgentLoopSession,
} from '../../nodes/native-agent-loop';
import {
  type ExplicitChildTerminal,
  type SessionMessage,
  type SessionState,
  type ToolDefinition,
} from '../../types';
import type {
  NativeDialogueTurnArgs,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function createChainLoopFactories(
  ctx: WorkflowRuntimeContext,
  deps: {
    requireNativeDialogue: (
      projectPath: string,
      modelRefs: readonly (ModelRef | undefined)[],
    ) => Promise<NativeDialoguePorts>;
    runNativeDialogueTurn: (args: NativeDialogueTurnArgs) => Promise<SessionMessage[]>;
  },
) {
  const { projectToolSpecForNative } = ctx;
  const { requireNativeDialogue, runNativeDialogueTurn } = deps;

  const makeChainNativeLoopFactory = (
    chainSession: SessionState,
    operation: NativeChapterOperation,
  ): CreateNativeAgentLoopSession => {
    return async (args) => {
      const ports = await requireNativeDialogue(chainSession.projectPath, []);
      const laneRole = args.lane === 'writer' ? 'draft-writer-agent' : 'retrieval-agent';
      const observeNodeId = 'draft-writer-agent';
      const childOperation = await operation.child(
        args.lane === 'writer' ? 'writer-draft' : 'writer-selfcheck',
      );
      const { enhancedAttempt: _taggedSelection, ...untaggedChildOperation } = childOperation;
      const conversationId = `chain:${childOperation.ref.sessionId}:${childOperation.invocationKey}`;
      const abortSignal = args.signal ?? new AbortController().signal;
      let seeded = args.continuation !== undefined;
      let turnSeq = args.continuation?.turnSequence ?? 0;
      let predecessor = args.continuation?.predecessor;
      const {
        localRoot: _localRoot,
        toolOccurrence: _toolOccurrence,
        sourceRevisions: _sourceRevisions,
        onOperationBound: _onOperationBound,
        enhancedAttempt: _enhancedAttempt,
        ...memberOperation
      } = childOperation;
      const session: NativeAgentLoopSession = {
        loop: (loopArgs) => async (input) => {
          const isFirst = !seeded;
          seeded = true;
          turnSeq += 1;
          const turnConversationId = `${conversationId}:turn:${turnSeq}`;
          const turnRequestId = `child:${turnConversationId}`;
          const userContent = isFirst
            ? `${loopArgs.stablePrefix.map((m) => m.content).join('\n\n')}\n\n${input.userPrompt}`
            : input.userPrompt;
          const selectionRole = loopArgs.role ?? childOperation.role;
          const selectionPhase =
            loopArgs.phase ?? (args.lane === 'verify' ? 'verification' : undefined);
          let consecutiveToolErrors = false;
          let terminal: ExplicitChildTerminal | undefined;
          let writerBridge: NativeChapterWriterToolBridge | undefined;
          const turnOperation = {
            ...(isFirst
              ? untaggedChildOperation
              : { ...memberOperation, ref: operation.operation ?? childOperation.ref }),
            role: selectionRole,
            invocationKey: `${childOperation.invocationKey}:turn:${turnSeq}`,
            ...(currentNativeChapterEnhancedAttempt(selectionRole)
              ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(selectionRole) }
              : {}),
          };
          let effectiveTools: ToolDefinition[] = [...loopArgs.tools];
          let capturedCandidates: readonly PiNativeToolSpec[] | undefined;
          if (ports.readNativeOperationRoleToolCandidates) {
            const frozen = await ports.readNativeOperationRoleToolCandidates({
              operation: turnOperation.ref,
              role: selectionRole,
              ...(turnOperation.toolOccurrence === undefined
                ? {}
                : { toolOccurrence: turnOperation.toolOccurrence }),
            });
            const byId = new Map(frozen.map((spec) => [spec.id, spec]));
            effectiveTools = [];
            for (const tool of loopArgs.tools) {
              const spec = byId.get(tool.id);
              if (!spec) continue;
              const aligned = { ...tool, description: spec.description };
              if (JSON.stringify(projectToolSpecForNative(aligned)) === JSON.stringify(spec)) {
                effectiveTools.push(aligned);
              }
            }
            capturedCandidates = frozen;
          }
          const messages = await runNativeDialogueTurn({
            sessionId: chainSession.id,
            session: chainSession,
            userContent,
            requestId: turnRequestId,
            operation: turnOperation,
            ...(operation.readContext ? { readContext: operation.readContext } : {}),
            ...(selectionRole === 'writer-draft'
              ? {
                  onToolBridge: (bridge: NativeChapterWriterToolBridge) => {
                    writerBridge = bridge;
                  },
                }
              : {}),
            ...(predecessor ? { contextContinuation: predecessor } : {}),
            turnStartIndex: 0,
            onModelSelected: (modelRef) =>
              operation.recordModelSelection(selectionRole, modelRef, selectionPhase),
            systemPrompt: loopArgs.systemPrompt,
            tools: effectiveTools,
            ...(capturedCandidates === undefined ? {} : { toolCandidates: capturedCandidates }),
            modelRef: loopArgs.modelRef,
            thinking: loopArgs.thinking,
            fallbacks: loopArgs.fallbacks,
            abort: abortSignal,
            sendEvent: (event) => {
              if (event.type === 'delta') {
                const { messageId, channel, delta } = event.data;
                if (channel === 'text' || channel === 'reasoning') {
                  loopArgs.onDelta?.({ messageId, channel, delta });
                }
                return;
              }
              if (event.type === 'model-fallback') {
                const fact = operation.recordModelFallback(
                  selectionRole,
                  event.data,
                  selectionPhase,
                );
                loopArgs.onFallback?.(fact);
                operation.recordModelSelection(selectionRole, event.data.to, selectionPhase);
                return;
              }
            },
            onLaneMessage: () => {},
            onChildTerminal: (result) => {
              terminal = result;
            },
            lane: 'child',
            parentSessionId: chainSession.parentId,
            role: laneRole,
            enableQuestionChannel: false,
            childConversationId: turnConversationId,
            stopMarkers: [loopArgs.stopMarker],
            maxRounds: loopArgs.budget,
            onToolErrorStop: () => {
              consecutiveToolErrors = true;
              if (args.lane === 'writer')
                operation.markReadonlyToolFailure({
                  projectPath: chainSession.projectPath,
                  sessionId: turnConversationId,
                  originalRequestId: turnRequestId,
                });
            },
            ...(loopArgs.onToolCall !== undefined
              ? {
                  observeToolExecution: (d) =>
                    loopArgs.onToolCall!({
                      ...d,
                      nodeId: observeNodeId,
                      ...(currentChainNodeScope()?.chainRunId
                        ? { runId: currentChainNodeScope()!.chainRunId }
                        : {}),
                      ...(selectionPhase ? { phase: selectionPhase } : {}),
                    }),
                }
              : {}),
          }).catch((error) => {
            operation.recordNativeFailure(error);
            throw error;
          });
          if (selectionRole === 'writer-draft') {
            const scope: NativeChapterWriterToolScope = {
              sessionId: chainSession.id,
              ...(chainSession.parentId ? { parentSessionId: chainSession.parentId } : {}),
              childConversationId: turnConversationId,
              requestId: turnRequestId,
              operation: {
                ref: turnOperation.ref,
                source: turnOperation.source,
                role: turnOperation.role,
                invocationKey: turnOperation.invocationKey,
                attempt: turnOperation.attempt,
              },
            };
            operation.recordWriterOperation(
              {
                projectPath: chainSession.projectPath,
                sessionId: turnConversationId,
                originalRequestId: turnRequestId,
              },
              { kind: 'child', scope, bridge: writerBridge! },
            );
          }
          predecessor = { sessionId: turnConversationId, requestId: turnRequestId };
          const assistants = messages.filter((m) => m.role === 'assistant');
          const rounds = terminal?.committedRounds ?? assistants.length;
          const lastAssistant = assistants[assistants.length - 1];
          const content = terminal?.content ?? lastAssistant?.content ?? '';
          return {
            status: consecutiveToolErrors
              ? 'consecutive_errors'
              : loopArgs.stopMarker.length > 0 && content.includes(loopArgs.stopMarker)
                ? 'stopped'
                : 'turn_end',
            content,
            messages: [
              { id: randomUUID(), role: 'user', content: input.userPrompt, createdAt: Date.now() },
              ...messages,
            ],
            rounds,
            ...(terminal ? { terminal } : {}),
            continuation: { turnSequence: turnSeq, predecessor },
          };
        },
      };
      return session;
    };
  };

  const makeInChainReadonlyLoopRunner = (
    chainSession: SessionState,
    operation: NativeChapterOperation,
  ): InChainReadonlyLoopRunner => {
    return async (req) => {
      const ports = await requireNativeDialogue(chainSession.projectPath, []);
      const childOp = await operation.child(req.childRole);
      const { enhancedAttempt: _tagged, ...untaggedChildOp } = childOp;
      let effectiveTools: ToolDefinition[] = [...req.tools];
      let capturedCandidates: readonly PiNativeToolSpec[] | undefined;
      if (ports.readNativeOperationRoleToolCandidates) {
        const frozen = await ports.readNativeOperationRoleToolCandidates({
          operation: childOp.ref,
          role: req.childRole,
          ...(childOp.toolOccurrence === undefined
            ? {}
            : { toolOccurrence: childOp.toolOccurrence }),
        });
        const byId = new Map(frozen.map((spec) => [spec.id, spec]));
        effectiveTools = [];
        for (const tool of req.tools) {
          const spec = byId.get(tool.id);
          if (!spec) continue;
          const aligned = { ...tool, description: spec.description };
          if (JSON.stringify(projectToolSpecForNative(aligned)) === JSON.stringify(spec)) {
            effectiveTools.push(aligned);
          }
        }
        capturedCandidates = frozen;
      }
      const turnConversationId = `chain:${childOp.ref.sessionId}:${childOp.invocationKey}:turn:1`;
      const turnRequestId = `child:${turnConversationId}`;
      const userContent = req.messages
        .map((m) => m.content)
        .filter(Boolean)
        .join('\n\n');
      const turnOperation = {
        ...untaggedChildOp,
        role: req.childRole,
        invocationKey: `${childOp.invocationKey}:turn:1`,
        ...(currentNativeChapterEnhancedAttempt(req.childRole)
          ? { enhancedAttempt: currentNativeChapterEnhancedAttempt(req.childRole) }
          : {}),
      };
      // `piDialoguePorts` counts total committed assistant turns (tool rounds + 1 final JSON turn).
      const totalNativeRounds = Math.max(1, req.maxRounds ?? 6) + 1;
      const convergenceGuard =
        effectiveTools.length > 0
          ? createReadonlyConvergenceGuard({
              role: req.childRole,
              maxRounds: totalNativeRounds,
              tools: effectiveTools,
            })
          : undefined;
      const guardedTools = convergenceGuard ? convergenceGuard.wrappedTools : effectiveTools;
      let terminal: ExplicitChildTerminal | undefined;
      const messages = await runNativeDialogueTurn({
        sessionId: chainSession.id,
        session: chainSession,
        userContent,
        requestId: turnRequestId,
        operation: turnOperation,
        ...(operation.readContext ? { readContext: operation.readContext } : {}),
        turnStartIndex: 0,
        onModelSelected: (modelRef) => operation.recordModelSelection(req.childRole, modelRef),
        systemPrompt: req.systemPrompt,
        tools: guardedTools,
        ...(capturedCandidates !== undefined ? { toolCandidates: capturedCandidates } : {}),
        modelRef: req.modelRef,
        thinking: req.thinking,
        fallbacks: req.fallbacks,
        abort: req.abortSignal,
        sendEvent: (event) => {
          if (event.type === 'delta') {
            const { messageId, channel, delta } = event.data;
            if (channel === 'text' || channel === 'reasoning') {
              req.onDelta?.({ messageId, channel, delta });
            }
            return;
          }
          if (event.type === 'model-fallback') {
            operation.recordModelFallback(req.childRole, event.data);
            operation.recordModelSelection(req.childRole, event.data.to);
          }
        },
        onLaneMessage: () => {},
        onChildTerminal: (res) => {
          terminal = res;
        },
        lane: 'child',
        parentSessionId: chainSession.parentId,
        role: req.childRole,
        enableQuestionChannel: false,
        childConversationId: turnConversationId,
        maxRounds: totalNativeRounds,
        ...(convergenceGuard
          ? { shouldStripToolsForFinalRound: () => convergenceGuard.isFinalRoundDisabled() }
          : {}),
      }).catch((error) => {
        operation.recordNativeFailure(error);
        throw error;
      });
      const assistants = messages.filter((m) => m.role === 'assistant');
      const lastAssistant = assistants[assistants.length - 1];
      return { content: terminal?.content ?? lastAssistant?.content ?? '' };
    };
  };

  return { makeChainNativeLoopFactory, makeInChainReadonlyLoopRunner };
}
