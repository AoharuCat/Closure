import { describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import type { PiTextCarrierContext } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import type { NativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

const resolved: ResolvedModel = {
  keyId: 'fixture',
  modelId: 'fixture',
  protocol: 'openai-compatible',
  baseUrl: 'https://scripted.invalid/v1',
  apiKey: 'fixture-only',
  capability: 'text',
};
const projectPath = process.cwd();
const witness = {
  kind: 'model-preparation' as const,
  projectPath,
  conversationId: '11',
  taskId: '18',
  phase: 'generation' as const,
  ordinal: 2,
  attemptId: 'bb522193-40c5-4b54-9679-dc56fa2e178c',
};
const request = {
  model: 'fixture',
  messages: [{ role: 'user' as const, content: 'prepared text' }],
};
function context(
  assertCurrent: () => Promise<void>,
  sourceCheck: () => void,
): PiTextCarrierContext & { preparation: NativePreparationContext } {
  return {
    context: { messages: [{ role: 'user', content: 'prepared text', timestamp: 0 }] },
    preparation: {
      projectPath,
      witness,
      assertCurrent,
      directVision: false,
      supportsImagePreparation: true,
    },
    imageSourceChecks: new Set([sourceCheck]),
  };
}

describe('native preparation qualification at real Pi transport', () => {
  it.each(['request', 'native-tool-result'] as const)(
    'refuses generic-frame %s images before the actual fetch boundary',
    async (location) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const native = context(
        async () => undefined,
        () => undefined,
      );
      const input =
        location === 'request'
          ? {
              ...request,
              messages: [
                {
                  role: 'user' as const,
                  content: [
                    {
                      type: 'image' as const,
                      image: { b64Json: 'aW1hZ2U=', mimeType: 'image/png' },
                    },
                  ],
                },
              ],
            }
          : request;
      const imageContext =
        location === 'native-tool-result'
          ? {
              messages: [
                {
                  role: 'toolResult' as const,
                  toolCallId: 'call',
                  toolName: 'read-image',
                  isError: false,
                  content: [{ type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' }],
                  timestamp: 0,
                },
              ],
            }
          : native.context;
      await expect(
        generatePiTextAttempt({ ...resolved, vision: true }, input, {
          fetch,
          responseMode: 'json',
          native: {
            ...native,
            context: imageContext,
            preparation: { ...native.preparation!, supportsImagePreparation: false },
          },
        }),
      ).rejects.toThrow('exact-preparation-unsupported');
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each(['json', 'stream'] as const)(
    'does not fetch %s when native qualification changes after preparation',
    async (responseMode) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const sourceCheck = vi.fn();
      await expect(
        generatePiTextAttempt(resolved, request, {
          fetch,
          responseMode,
          native: context(async () => {
            throw new Error('exact-original-cancelled');
          }, sourceCheck),
        }),
      ).rejects.toThrow('exact-original-cancelled');
      expect(fetch).not.toHaveBeenCalled();
      expect(sourceCheck).not.toHaveBeenCalled();
    },
  );

  it('rechecks source bytes at the actual fetch boundary', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const assertCurrent = vi.fn(async () => undefined);
    await expect(
      generatePiTextAttempt(resolved, request, {
        fetch,
        responseMode: 'json',
        native: context(assertCurrent, () => {
          throw new Error('source-bytes-changed');
        }),
      }),
    ).rejects.toThrow('source-bytes-changed');
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('dispatches qualified prepared text once through the installed Pi JSON carrier', async () => {
    const assertCurrent = vi.fn(async () => undefined);
    const sourceCheck = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: 'scripted',
            object: 'chat.completion',
            model: 'fixture',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'answer' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    const response = await generatePiTextAttempt(resolved, request, {
      fetch,
      responseMode: 'json',
      native: context(assertCurrent, sourceCheck),
    });
    expect(response).toMatchObject({ text: 'answer', usage: { totalTokens: 7 } });
    expect(fetch).toHaveBeenCalledOnce();
    expect(assertCurrent).toHaveBeenCalledTimes(3);
    expect(sourceCheck).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({
      stream: false,
      messages: [{ role: 'user', content: 'prepared text' }],
    });
  });

  it('preserves the host-qualified custom vision image at the installed physical wire', async () => {
    const image = {
      type: 'image' as const,
      image: { b64Json: Buffer.from('exact-image').toString('base64'), mimeType: 'image/png' },
    };
    const native = context(
      async () => undefined,
      () => undefined,
    );
    const preparation = {
      ...native.preparation!,
      directVision: true,
      directVisionModel: { keyId: resolved.keyId, modelId: resolved.modelId },
    };
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(
          JSON.stringify({
            id: 'custom-vision',
            object: 'chat.completion',
            model: 'fixture',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'image answer' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    await generatePiTextAttempt(
      resolved,
      { ...request, messages: [{ role: 'user', content: [image] }] },
      {
        fetch,
        responseMode: 'json',
        native: {
          ...native,
          preparation,
          context: {
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image', data: image.image.b64Json, mimeType: image.image.mimeType },
                ],
                timestamp: 0,
              },
            ],
          },
        },
      },
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body)).messages[0].content).toContainEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${image.image.b64Json}` },
    });
  });

  it('cannot apply a dedicated vision grant to a different physical target', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const native = context(
      async () => undefined,
      () => undefined,
    );
    await expect(
      generatePiTextAttempt(resolved, request, {
        fetch,
        responseMode: 'json',
        native: {
          ...native,
          preparation: {
            ...native.preparation!,
            directVision: true,
            directVisionModel: { keyId: 'foreign', modelId: resolved.modelId },
          },
        },
      }),
    ).rejects.toThrow('vision-target-assignment-mismatch');
    expect(fetch).not.toHaveBeenCalled();
  });
});
