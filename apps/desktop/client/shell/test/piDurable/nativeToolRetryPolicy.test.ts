import { finiteHttpModelResolver } from './finiteModelResolver';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';

const script = vi.hoisted(() => ({ requests: 0 }));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error('stream fixture required');
    },
    handleGenerateTextStream: async (
      ...args: Parameters<
        typeof import('../../main/ipc/modelGatewayIpc')['handleGenerateTextStream']
      >
    ) => {
      const native = args[4];
      if (native?.onMessage === undefined)
        throw new Error('actual native message callback required');
      await currentNativePreparationContext()?.assertCurrent();
      script.requests++;
      const failed = script.requests === 1;
      const callId = `call-${script.requests}`;
      const message: AssistantMessage = {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'native-retry-fixture',
        model: 'scripted',
        timestamp: Date.now(),
        content: failed ? [] : [{ type: 'toolCall', id: callId, name: 'lookup', arguments: {} }],
        stopReason: failed ? 'error' : 'toolUse',
        ...(failed ? { errorMessage: '503 Service unavailable' } : {}),
        usage: {
          input: 10,
          output: failed ? 0 : 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: failed ? 10 : 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      native.onMessage(message);
      return {
        model: 'scripted',
        text: '',
        finishReason: failed ? ('other' as const) : ('tool_use' as const),
        usage: {
          promptTokens: 10,
          completionTokens: failed ? 0 : 2,
          totalTokens: failed ? 10 : 12,
        },
        ...(failed ? {} : { toolCalls: [{ id: callId, name: 'lookup', arguments: '{}' }] }),
      };
    },
  })),
);
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

describe('qualified native request retry within a tool-error policy', () => {
  it('a known zero-output native request failure retries without counting or resetting a tool round', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'native-tool-retry-'));
    const host = await openClosureDialogueHost({
      resolveExternalModel: finiteHttpModelResolver([
        { keyId: 'native-retry-fixture', modelId: 'scripted' },
      ]),
      projectPath,
      gateway: createGatewayModels(),
    });
    let effects = 0;
    try {
      const result = await host.ports.runNativeTurn(
        {
          sessionId: 'writer',
          projectPath,
          requestId: 'retry-request',
          userContent: 'offline request',
          modelRef: { keyId: 'native-retry-fixture', modelId: 'scripted' },
          permissionMode: 'edit',
          tools: [
            {
              id: 'lookup',
              description: 'Offline lookup',
              parametersJson: { type: 'object', properties: {}, additionalProperties: false },
            },
          ],
          toolErrorPolicy: 'three-consecutive-all-error-rounds',
          maxRounds: 10,
          abort: new AbortController().signal,
          onEvent: () => {},
        },
        async () => {
          effects++;
          return { output: 'lookup failed', isError: true };
        },
      );
      expect(result).toEqual({
        status: 'error',
        error: 'unanswered: domain-wait: writer-tool-errors:three-consecutive-rounds',
      });
      expect(script.requests).toBe(4);
      expect(effects).toBe(3);
      // The original error and reported usage stay in native storage; policy filtering writes no replacement history.
      const history = await host.ports.readNativeSessionHistory?.({
        projectPath,
        sessionId: 'writer',
        limit: 20,
      });
      expect(history?.status).toBe('ok');
      const errors =
        history?.status === 'ok'
          ? history.entries.filter(
              (entry) =>
                entry.raw.kind === 'pi.assistant' &&
                (entry.raw.model as AssistantMessage[] | undefined)?.[0]?.stopReason === 'error',
            )
          : [];
      expect(errors).toHaveLength(1);
      expect(errors[0].raw.model).toMatchObject([
        { stopReason: 'error', usage: { input: 10, totalTokens: 10 } },
      ]);
    } finally {
      await host.close();
    }
  });
});
