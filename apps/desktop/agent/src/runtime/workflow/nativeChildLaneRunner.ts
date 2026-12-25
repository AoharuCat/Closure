import { logger } from '../../logger';
import { currentNativeChapterOperation } from '../../nodes/native-chapter-operation';
import type {
  NativeDialoguePorts,
  PiNativeOperationRef,
  PiNativeThinkingLevel,
  PiNativeThinkingOverride,
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { ExplicitChildTerminal, SessionMessage, ToolDefinition } from '../../types';
import { isAbortError, throwIfAborted } from './eventsAndGuards';
import type {
  NativeDialogueTurnArgs,
  NativeSolverTools,
} from './types/runtimeOptionsAndLeaderTypes';

export async function executeNativeChildLane(input: {
  args: NativeDialogueTurnArgs;
  ports: NativeDialoguePorts;
  externalMode: Parameters<NativeDialoguePorts['runNativeChild']>[0]['externalMode'];
  systemPrompt: Parameters<NativeDialoguePorts['runNativeChild']>[0]['systemPrompt'];
  toolCandidates: readonly PiNativeToolSpec[];
  resolveVisibleTools: () => ToolDefinition[];
  resolveTools: () => Promise<PiNativeToolSpec[]>;
  prepareSolverTools: NativeSolverTools;
  projectToolSpecForNative: (tool: ToolDefinition) => PiNativeToolSpec;
  executeTool: (call: PiNativeToolCall) => Promise<PiNativeToolExecutionResult>;
  thinkingLevel: PiNativeThinkingLevel | undefined;
  thinkingOverride: PiNativeThinkingOverride | undefined;
  projected: SessionMessage[];
  onEvent: (event: PiNativeTurnEvent) => void;
  getPartialContent: () => string;
  getAssistantRounds: () => number;
  publishAbortedPartial: () => void;
  projectEnhancedAnswer: () => void;
  setSourceOperation: (op: PiNativeOperationRef) => void;
}): Promise<SessionMessage[]> {
  const {
    args,
    ports,
    externalMode,
    systemPrompt,
    toolCandidates,
    resolveVisibleTools,
    resolveTools,
    prepareSolverTools,
    projectToolSpecForNative,
    executeTool,
    thinkingLevel,
    thinkingOverride,
    projected,
    onEvent,
    getPartialContent,
    getAssistantRounds,
    publishAbortedPartial,
    projectEnhancedAnswer,
    setSourceOperation,
  } = input;

  const emitChildTerm = (
    status: ExplicitChildTerminal['status'],
    extra?: Partial<ExplicitChildTerminal>,
  ) =>
    args.onChildTerminal?.({
      status,
      content: getPartialContent(),
      committedRounds: getAssistantRounds(),
      ...extra,
    });
  let childResult: Awaited<ReturnType<NativeDialoguePorts['runNativeChild']>>;
  try {
    throwIfAborted(args.abort);
    const childInput: Parameters<NativeDialoguePorts['runNativeChild']>[0] = {
      externalMode,
      childSessionId: args.childConversationId ?? args.sessionId,
      parentSessionId: args.origin?.sessionId ?? args.parentSessionId ?? args.sessionId,
      arcAudit: args.arcAudit,
      atlasSyncReview: args.atlasSyncReview,
      operation: args.operation,
      origin: args.origin,
      discussionClaim: args.discussionClaim,
      contextContinuation: args.contextContinuation,
      projectPath: args.session.projectPath,
      role: args.role ?? 'subagent',
      systemPrompt,
      taskPrompt: args.userContent,
      requestId: args.requestId,
      tools: resolveVisibleTools().map(projectToolSpecForNative),
      toolCandidates,
      resolveTools,
      prepareSolverTools,
      modelRef: args.modelRef,
      thinkingLevel,
      thinkingOverride,
      permissionMode: args.session.permissionMode ?? 'discussion',
      sourceRevisions: args.sourceRevisions,
      fallbacks: args.fallbacks?.length ? args.fallbacks : undefined,
      stopMarkers: args.stopMarkers?.length ? args.stopMarkers : undefined,
      maxRounds: args.maxRounds,
      toolErrorPolicy: 'three-consecutive-all-error-rounds',
      abort: args.abort,
      onEvent,
    };
    const completeInputReport = currentNativeChapterOperation()?.reportChildInput(childInput);
    setSourceOperation({
      projectPath: childInput.projectPath,
      sessionId: childInput.childSessionId,
      originalRequestId: childInput.requestId,
    });
    const pending = ports.runNativeChild(childInput, executeTool);
    childResult = await new Promise<Awaited<typeof pending>>((resolve, reject) => {
      let settled = false;
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        args.abort.removeEventListener('abort', cancelled);
        complete();
      };
      const cancelled = () =>
        finish(() => {
          void Promise.resolve()
            .then(() =>
              ports.cancelNativeRun({
                projectPath: args.session.projectPath,
                sessionId: args.childConversationId ?? args.sessionId,
                reason: 'explicit child cancelled',
              }),
            )
            .catch(() =>
              logger.warn(
                { sessionId: args.sessionId },
                'native child cancellation request failed',
              ),
            );
          reject(new DOMException('native child run aborted', 'AbortError'));
        });
      void pending.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
      if (args.abort.aborted) cancelled();
      else args.abort.addEventListener('abort', cancelled, { once: true });
    });
    completeInputReport?.(childResult);
  } catch (error) {
    emitChildTerm(args.abort.aborted || isAbortError(error) ? 'aborted' : 'error', {
      error: error instanceof Error ? error.message : String(error),
    });
    if (args.abort.aborted || isAbortError(error)) publishAbortedPartial();
    throw error;
  }
  if (childResult.status === 'aborted' || args.abort.aborted) {
    emitChildTerm('aborted');
    publishAbortedPartial();
    throw new DOMException('native child run aborted', 'AbortError');
  }
  if (childResult.status === 'error') {
    if (
      childResult.error === 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds'
    ) {
      emitChildTerm('stopped', { reason: 'tool-error-limit', error: childResult.error });
      args.onToolErrorStop?.();
      return projected;
    }
    if (
      childResult.error.includes('turn-round-budget-exceeded:maxRounds=') ||
      childResult.error.includes('cli-native-visible-round-limit-exceeded')
    ) {
      emitChildTerm('stopped', { reason: 'max-rounds', error: childResult.error });
      return projected;
    }
    emitChildTerm('error', { error: childResult.error });
    throw new Error(childResult.error);
  }
  if (childResult.enhancedGoal) projectEnhancedAnswer();
  const providerStopReason = childResult.stopReason;
  const outputLimited =
    providerStopReason !== undefined &&
    ['length', 'max_tokens', 'incomplete'].includes(providerStopReason);
  const providerStopped =
    providerStopReason !== undefined &&
    !['stop', 'end_turn', 'toolUse'].includes(providerStopReason);
  args.onChildTerminal?.({
    status: outputLimited || providerStopped ? 'stopped' : 'completed',
    ...(outputLimited
      ? { reason: 'output-limit' as const }
      : providerStopped
        ? { reason: 'provider-stop' as const }
        : {}),
    content: childResult.content,
    committedRounds: childResult.committedRounds ?? getAssistantRounds(),
    ...(childResult.arcAuditLocator ? { nativeArcLocator: childResult.arcAuditLocator } : {}),
    ...(childResult.atlasSyncReviewLocator
      ? { nativeAtlasSyncReviewLocator: childResult.atlasSyncReviewLocator }
      : {}),
    ...(providerStopReason === undefined ? {} : { providerStopReason }),
  });
  return projected;
}
