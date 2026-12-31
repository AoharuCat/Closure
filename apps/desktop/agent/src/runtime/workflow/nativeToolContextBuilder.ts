import type { NativeDialoguePorts, PiNativeToolCall } from '@closure/shared-contracts';
import { brandLiveNativeToolContext } from '../../gateway/liveFacadeBrand';
import type { ToolContext } from '../../types';
import type {
  NativeDialogueToolBridgeArgs,
  SolverToolScope,
  WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';

export function buildNativeLiveToolContext(input: {
  args: NativeDialogueToolBridgeArgs;
  call: PiNativeToolCall;
  ports: NativeDialoguePorts;
  nativeTurnReference: Readonly<{
    sessionId: string;
    originalRequestId: string;
    runPlan?: Readonly<{ planId: string }>;
  }>;
  ephemeralCarrier: boolean;
  solverScopeFor: (sessionId: string) => SolverToolScope | undefined;
  skillExecutor: WorkflowRuntimeContext['runtime'];
  questionChannel: WorkflowRuntimeContext['questionChannel'];
}): ToolContext {
  const {
    args,
    call,
    ports,
    nativeTurnReference,
    ephemeralCarrier,
    solverScopeFor,
    skillExecutor,
    questionChannel,
  } = input;

  return brandLiveNativeToolContext(
    {
      ...(call.nativeOccurrence ? { nativeOccurrence: call.nativeOccurrence } : {}),
      sessionId: args.sessionId,
      projectPath: args.session.projectPath,
      abort: call.abort ?? args.abort,
      nativeTurnReference: Object.freeze({
        ...nativeTurnReference,
        toolOccurrence: Object.freeze({
          kind: 'live-tool' as const,
          sourceMessageId: call.sourceMessageId,
          callId: call.callId,
          callIndex: call.callIndex,
          toolName: call.toolName,
        }),
      }),
      qualifyWorkbenchEffect: async ({ toolId, targets }) => {
        if (!ports.assertNativeWorkbenchEffect || !ports.prepareNativeWorkbenchEffect)
          throw new Error('workbench-external-authority-unavailable');
        const effect = {
          projectPath: args.session.projectPath,
          sessionId: nativeTurnReference.sessionId,
          originalRequestId: args.requestId,
          effect: { taskId: args.requestId, toolId, targets },
        };
        (call.abort ?? args.abort).throwIfAborted();
        await ports.assertNativeWorkbenchEffect(effect);
        if (
          args.operation?.source === 'atlas-authoring' &&
          args.operation.localRoot === true &&
          (toolId === 'atlas_edit' || toolId === 'atlas_operation') &&
          call.nativeOccurrence?.toolId === toolId &&
          call.nativeOccurrence.operation.sessionId === nativeTurnReference.sessionId &&
          call.nativeOccurrence.operation.originalRequestId === args.requestId
        ) {
          await call.nativeOccurrence.assertCurrent();
          return;
        }
        await ports.prepareNativeWorkbenchEffect(effect);
      },
      skillExecutor,
      ...(ephemeralCarrier && solverScopeFor(args.sessionId)
        ? { referenceReader: solverScopeFor(args.sessionId)!.referenceReader }
        : {}),
      ...(args.readContext ? { readContext: args.readContext } : {}),
      spawnDepth: args.spawnDepth ?? 0,
      ...(args.emitChildEvent !== undefined ? { emitChildEvent: args.emitChildEvent } : {}),
      ...(args.emitChainEvent !== undefined ? { emitChainEvent: args.emitChainEvent } : {}),
      ...(args.emitConfirmation !== undefined ? { emitConfirmation: args.emitConfirmation } : {}),
      ...(args.postWriteMode !== undefined ? { postWriteModeOverride: args.postWriteMode } : {}),
      ...(args.checkpointProfileOverride !== undefined
        ? { checkpointProfileOverride: args.checkpointProfileOverride }
        : {}),
      ...(args.enableQuestionChannel === false ? {} : { questionChannel }),
    },
    { toolName: call.toolName, sessionId: args.sessionId },
  );
}
