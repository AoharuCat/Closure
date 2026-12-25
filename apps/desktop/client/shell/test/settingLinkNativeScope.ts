import assert from 'node:assert/strict';
import type { NativeReadContext, ResolvedModel } from '@closure/shared-contracts';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { openClosureDialogueHost } from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { finiteHttpModelResolver } from './piDurable/finiteModelResolver';

/** Real original native request/question/answer, with a bounded component transport. */
export async function settingLinkNativeScope(projectPath: string, id: string) {
  const operation = { projectPath, sessionId: `sg-${id}`, originalRequestId: `sg-${id}-original` };
  const choices = [
    {
      episodeId: 'ep',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ];
  const specs = [
    {
      id: 'ask_author',
      description: 'Choose original author read scope',
      parametersJson: { type: 'object' },
    },
  ];
  const params = { question: 'Use author planning references?', readContextChoices: choices };
  let calls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async () => ({
      model: 'sg-component',
      text: 'Scope question',
      finishReason: ++calls === 1 ? 'tool_use' : 'stop',
      usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      ...(calls === 1
        ? { toolCalls: [{ id: 'scope', name: 'ask_author', arguments: JSON.stringify(params) }] }
        : {}),
    }),
  });
  const model: ResolvedModel = {
    keyId: 'sg-component',
    modelId: 'sg-component',
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'component-only',
    capability: 'text',
  };
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'bounded-SG-component',
    contextWindow: 128,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    resolveExternalModel: finiteHttpModelResolver([model]),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 256 }) },
  });
  const capture = captureNativeAuthorOperation(
    { projectPath, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
    { planId: 'sg-read' },
    () => ({ ceilingTokens: 256 }),
  );
  const abort = new AbortController();
  try {
    const run = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        userContent: 'Inspect author references in this registered work.',
        permissionMode: 'discussion',
        modelRef: { keyId: model.keyId, modelId: model.modelId },
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'sg-read' },
        maxRounds: 3,
        abort: abort.signal,
        onEvent: () => undefined,
      },
      async (call) => {
        const question = await host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callIndex: call.callIndex,
            callId: call.callId,
            toolName: call.toolName,
          },
          params: call.args,
          questionId: `sg-${id}-scope`,
          choices,
        });
        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: question.candidates[0].headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath,
          sessionId: operation.sessionId,
          ref: question.ref,
          answer,
        });
        return { output: 'Original author scope selected', metadata: { authorAnswer: answer } };
      },
    );
    assert.equal(run.status, 'completed', JSON.stringify(run));
    let readContext: NativeReadContext | undefined;
    let validations = 0;
    let afterValidation: ((count: number) => void) | undefined;
    const validate = async () => {
      const resolved = await host.ports.readNativeReadContext!({
        ...operation,
        source: 'ordinary',
        ...(readContext ? { expectedContextSha256: readContext.contextSha256 } : {}),
      });
      if (resolved.status !== 'qualified')
        throw new Error(`sg-real-native-scope:${resolved.reason}`);
      readContext = resolved.context;
      validations += 1;
      afterValidation?.(validations);
    };
    await validate();
    return {
      host,
      operation,
      abort,
      setAfterValidation: (fn: typeof afterValidation) => {
        afterValidation = fn;
      },
      get validations() {
        return validations;
      },
      context: (params: Record<string, unknown>): ToolHandlerContext => ({
        params,
        projectDir: projectPath,
        sessionId: operation.sessionId,
        nativeTurnReference: operation,
        abort: abort.signal,
        readContext,
        validateReadContext: validate,
      }),
    };
  } catch (error) {
    await host.close();
    throw error;
  }
}
