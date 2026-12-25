import { randomUUID } from 'node:crypto';
import type { createWorkflowRuntime } from '@closure/desktop-agent';
import type { NativeDialoguePorts, TextGenerationResponse } from '@closure/shared-contracts';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  readNativeChapterProjectDocument,
  createNativeChapterSourceValidator,
} from '../../main/runtime/nativeChapterSourceReceipt';

export const LIVE_CHAPTER_INTAKE_REF = {
  keyId: 'finite-chapter-author',
  modelId: 'finite-director',
};
/** Only the synthetic outer model. Child/model/source qualification stays real. */
export function liveChapterIntakeResponse(
  call: GatewayDispatchCall,
): TextGenerationResponse | undefined {
  if (
    call.payload.ref.keyId !== LIVE_CHAPTER_INTAKE_REF.keyId ||
    call.payload.ref.modelId !== LIVE_CHAPTER_INTAKE_REF.modelId
  )
    return undefined;
  return call.payload.request.messages.some((message) => message.role === 'tool')
    ? {
        model: LIVE_CHAPTER_INTAKE_REF.modelId,
        text: 'The requested chapter operation returned.',
        finishReason: 'stop',
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      }
    : {
        model: LIVE_CHAPTER_INTAKE_REF.modelId,
        text: '',
        finishReason: 'tool_use',
        toolCalls: [{ id: 'finite-live-write-chapter', name: 'write_chapter', arguments: '{}' }],
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      };
}
export function liveChapterSourcePort(
  host: ClosureDialogueHost,
): NonNullable<NativeDialoguePorts['createNativeChapterSourceValidator']> {
  return async (input) =>
    createNativeChapterSourceValidator({
      ...input,
      readOriginalSourceRevisions: (request) =>
        host.ports.readNativeOperationSourceRevisions!(request),
      readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
    });
}
type Workflow = ReturnType<typeof createWorkflowRuntime>;
/** A genuine main author input, live tool occurrence and production operation. */
export function liveChapterRunner(
  runtime: Workflow,
  host: ClosureDialogueHost,
  projectPath: string,
): Workflow['runChapterChain'] {
  return async (sessionId, artifacts, options) => {
    const candidates = runtime.captureChapterRoleToolCandidates('suggest');
    const capture = captureNativeOperation(
      {
        projectPath,
        roles: {
          'plan-review': {
            slot: 'plan-review',
            toolCandidates: candidates['plan-review'],
            permissionMode: 'suggest',
            maxRounds: 30,
          },
          'writer-selfcheck': {
            slot: 'writer-selfcheck',
            toolCandidates: candidates['writer-selfcheck'],
            permissionMode: 'suggest',
            maxRounds: 50,
          },
          'writer-draft': {
            slot: 'writer-draft',
            toolCandidates: candidates['writer-draft'],
            permissionMode: 'suggest',
            maxRounds: 50,
          },
        },
        runPlan: { planId: 'finite-live-chapter-plan' },
      },
      () => ({ ceilingTokens: 100000000 }),
    );
    const requestId = `explicit-author-chapter:${randomUUID()}`;
    const events: unknown[] = [];
    let summary: Awaited<ReturnType<Workflow['runChapterChain']>> | undefined;
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId,
        modelRef: LIVE_CHAPTER_INTAKE_REF,
        operationCapture: capture,
        userContent: 'Run this finite requested chapter operation.',
        tools: [
          {
            id: 'write_chapter',
            description: 'Owned chapter request',
            parametersJson: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
        permissionMode: 'suggest',
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: (event) => events.push(event),
      },
      async (call) => {
        summary = await runtime.runChapterChain(sessionId, artifacts, {
          ...options,
          nativeOperation: {
            original: {
              sessionId,
              originalRequestId: requestId,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId!,
                callId: call.callId,
                callIndex: call.callIndex!,
                toolName: call.toolName,
              },
            },
            basis: {
              version: 1,
              project: readNativeChapterProjectDocument(projectPath),
              style: { state: 'absent' },
              world: { state: 'absent' },
              priorChapters: [],
            },
          },
        });
        return { output: 'The chapter workflow returned its explicit summary.' };
      },
    );
    if (result.status !== 'completed' || summary === undefined)
      throw new Error(`finite live chapter intake: ${JSON.stringify({ result, events })}`);
    return summary;
  };
}
