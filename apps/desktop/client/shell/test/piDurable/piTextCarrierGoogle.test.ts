import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import {
  GOOGLE_SAFETY_CATEGORIES,
  STUDIO_COMMUNITY_COMMIT,
  type GoogleConnection,
  type ResolvedModel,
  type TextGenerationRequest,
} from '@closure/shared-contracts';
import { setGenerationUsageSink } from '@closure/model-protocols';
import {
  generatePiTextAttempt,
  classifyPiTextFailure,
} from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { googleEndpoint, googlePromptPriceBand } from '@closure/pi-runtime-host/runtime/piDurable/googleNative';
import { googleModelLimits } from '@closure/pi-runtime-host/runtime/piDurable/googleNative';
import { createNativePhysicalCallAccounting } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';

const selectedAuth = vi.hoisted(() => ({ current: true, calls: 0 }));
// This physical SDK fixture does not open Storage; avoid the package teardown importing the unrelated database graph.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/googleCredentials', () => ({
  resolveSelectedGoogleAuth: () => ({
    accessToken: 'synthetic-selected-token',
    assertDispatchCurrent: () => {
      selectedAuth.calls++;
      if (!selectedAuth.current) throw new Error('google-selected-credential-changed');
    },
    assertCurrent: () => {
      selectedAuth.calls++;
      if (!selectedAuth.current) throw new Error('google-selected-credential-changed');
    },
  }),
}));
const signatures = {
  thinking: Buffer.from('synthetic-thinking').toString('base64'),
  text: Buffer.from('synthetic-text').toString('base64'),
  tool: Buffer.from('synthetic-tool').toString('base64'),
};
const safety = Object.fromEntries(
  GOOGLE_SAFETY_CATEGORIES.map((category, index) => [
    category,
    index === 0
      ? 'OFF'
      : index === 1
        ? 'BLOCK_NONE'
        : index === 2
          ? 'BLOCK_ONLY_HIGH'
          : 'BLOCK_LOW_AND_ABOVE',
  ]),
) as NonNullable<GoogleConnection['safety']>;
function selected(protocol: ResolvedModel['protocol']): ResolvedModel {
  const base = {
    keyId: `owned-${protocol}`,
    modelId: 'gemini-3.1-pro-preview',
    protocol,
    capability: 'text' as const,
    vision: true,
    limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
    thinkingKind: 'gemini' as const,
  };
  const connection: GoogleConnection =
    protocol === 'google-vertex'
      ? {
          channel: 'vertex',
          identity: 'selected@example.invalid',
          project: 'selected-project',
          location: 'us-central1',
          credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
          safety,
        }
      : protocol === 'google-studio'
        ? {
            channel: 'studio-web',
            identity: 'studio@example.invalid',
            safety,
            qualification: {
              implementation: 'CLIProxyAPI-aistudio',
              commit: STUDIO_COMMUNITY_COMMIT,
              endpoint: 'http://127.0.0.1:9187/v1beta',
              identity: 'studio@example.invalid',
              evidenceId: 'synthetic-native-wire-contract',
              verifiedAt: '2026-10-31T00:00:00Z',
              nativeTools: true,
              thoughtSignatures: true,
              finalUsage: true,
              finishReasons: true,
              safetyTransmission: true,
              fullCompressedHistory: true,
              statelessNewSession: true,
              cancel: true,
              noAutomaticRetry: true,
              noAccountOrBillingSwitch: true,
              outputLimit: true,
              jsonResponse: true,
            },
          }
        : { channel: 'gemini-developer', identity: 'developer@example.invalid', safety };
  return {
    ...base,
    google: connection,
    apiKey: protocol === 'google-vertex' ? '' : 'synthetic-endpoint-key',
    baseUrl: googleEndpoint(connection, 'http://127.0.0.1:9187/v1beta'),
  };
}
const request: TextGenerationRequest = {
  model: 'gemini-3.1-pro-preview',
  messages: [{ role: 'user', content: '请用中文回答。' }],
  maxTokens: 4096,
};
const usage = {
  promptTokenCount: 17,
  candidatesTokenCount: 5,
  thoughtsTokenCount: 3,
  cachedContentTokenCount: 4,
  totalTokenCount: 25,
};
function chunk(parts: unknown[], finishReason?: string) {
  return {
    candidates: [
      { index: 0, content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) },
    ],
    ...(finishReason ? { usageMetadata: usage } : {}),
  };
}
function stream(chunks: unknown[]) {
  return new Response(chunks.map((row) => `data: ${JSON.stringify(row)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}
function script(
  reply: (body: Record<string, unknown>, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: {
    url: string;
    body: Record<string, unknown>;
    headers: Headers;
    signal: AbortSignal | null | undefined;
  }[] = [];
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({
      url: String(input),
      body,
      headers: new Headers(init?.headers),
      signal: init?.signal,
    });
    start();
    return reply(body, init);
  };
  return { calls, fetch, started };
}
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('External network is forbidden in the scripted Google fixture');
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  setGenerationUsageSink(undefined);
  selectedAuth.current = true;
  selectedAuth.calls = 0;
});

describe.each(['google-generative-ai', 'google-vertex', 'google-studio'] as const)(
  '%s actual installed Pi wire',
  (protocol) => {
    describe('physical usage finality', () => {
      function accounting() {
        const model = selected(protocol);
        return createNativePhysicalCallAccounting('google-physical-attempt', {
          snapshot: {
            modelRef: { keyId: model.keyId, modelId: model.modelId },
            protocol,
            connectionIdentity: 'scripted-frozen-google',
            snapshotId: 'scripted-google-price',
            pricing: {
              currency: 'USD',
              components: [
                { unit: 'input-tokens', per: 1_000_000, amount: 2 },
                { unit: 'output-tokens', per: 1_000_000, amount: 4 },
              ],
            },
          },
          facts: { provenance: 'scripted-google-finality' },
        });
      }
      it('keeps all reported counters provisional when cancelled before terminal usage', async () => {
        const cost = accounting(),
          controller = new AbortController();
        const fixture = script(
          (_body, init) =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(body) {
                  body.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({ ...chunk([{ text: 'Partial', thoughtSignature: signatures.text }]), usageMetadata: usage })}\n\n`,
                    ),
                  );
                  init?.signal?.addEventListener('abort', () => body.error(init.signal?.reason), {
                    once: true,
                  });
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
        );
        await expect(
          generatePiTextAttempt(
            selected(protocol),
            request,
            {
              fetch: fixture.fetch,
              signal: controller.signal,
              native: {
                context: {
                  messages: [{ role: 'user', content: 'Synthetic finality input', timestamp: 0 }],
                },
                preparation: {
                  assertCurrent: async () => undefined,
                  physicalAccounting: cost,
                } as never,
                onUsage: () => controller.abort(new DOMException('Synthetic stop', 'AbortError')),
              },
            },
            () => {},
          ),
        ).rejects.toThrow();
        expect(cost.settlementFields()).toEqual({ usageFinal: false });
        const records: unknown[] = [];
        setGenerationUsageSink((record) => {
          records.push(record);
        });
        cost.flush();
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({
          success: false,
          billableUsage: { measurement: 'actual', inputTokens: 17, outputTokens: 8 },
        });
      });
      it('does not finalize an earlier usage snapshot on a clean terminal event without usage', async () => {
        const cost = accounting();
        const { usageMetadata: _usage, ...terminal } = chunk([], 'STOP');
        const fixture = script(() =>
          stream([
            {
              ...chunk([{ text: 'Partial', thoughtSignature: signatures.text }]),
              usageMetadata: usage,
            },
            terminal,
          ]),
        );
        await generatePiTextAttempt(
          selected(protocol),
          request,
          {
            fetch: fixture.fetch,
            native: {
              context: {
                messages: [{ role: 'user', content: 'Synthetic finality input', timestamp: 0 }],
              },
              preparation: {
                assertCurrent: async () => undefined,
                physicalAccounting: cost,
              } as never,
            },
          },
          () => {},
        );
        expect(cost.settlementFields()).toEqual({ usageFinal: false });
      });
      it('withdraws final usage certification when later content contradicts the terminal receipt', async () => {
        const cost = accounting();
        const fixture = script(() =>
          stream([
            chunk([{ text: 'Terminal', thoughtSignature: signatures.text }], 'STOP'),
            {
              ...chunk([{ text: 'Invalid late content' }]),
              usageMetadata: { ...usage, candidatesTokenCount: 9, totalTokenCount: 29 },
            },
          ]),
        );
        await expect(
          generatePiTextAttempt(
            selected(protocol),
            request,
            {
              fetch: fixture.fetch,
              native: {
                context: {
                  messages: [{ role: 'user', content: 'Synthetic finality input', timestamp: 0 }],
                },
                preparation: {
                  assertCurrent: async () => undefined,
                  physicalAccounting: cost,
                } as never,
              },
            },
            () => {},
          ),
        ).rejects.toThrow('content-after-terminal');
        expect(cost.settlementFields()).toEqual({ usageFinal: false });
        const records: unknown[] = [];
        setGenerationUsageSink((record) => {
          records.push(record);
        });
        cost.flush();
        expect(records[0]).toMatchObject({ billableUsage: { inputTokens: 17, outputTokens: 12 } });
      });
      it('keeps a completed JSON usage receipt final when the answer is rejected by safety policy', async () => {
        const cost = accounting();
        const fixture = script(
          () =>
            new Response(JSON.stringify(chunk([], 'SAFETY')), {
              headers: { 'content-type': 'application/json' },
            }),
        );
        await expect(
          generatePiTextAttempt(selected(protocol), request, {
            fetch: fixture.fetch,
            responseMode: 'json',
            native: {
              context: {
                messages: [{ role: 'user', content: 'Synthetic finality input', timestamp: 0 }],
              },
              preparation: {
                assertCurrent: async () => undefined,
                physicalAccounting: cost,
              } as never,
            },
          }),
        ).rejects.toThrow('google-native-terminal-SAFETY');
        expect(cost.settlementFields()).toMatchObject({
          usageFinal: true,
          budgetActual: { tokens: 25 },
          priceCalculated: { basis: 'configured-price', moneyMicros: { USD: 66 } },
        });
      });
    });
    describe('D4 terminal publication boundaries', () => {
      it.each(['text', 'thinking', 'tool'] as const)(
        'refuses semantic %s in a later event after terminal finish and retains reported usage',
        async (kind) => {
          const late =
            kind === 'tool'
              ? { functionCall: { id: 'late-call', name: 'late_tool', args: {} } }
              : { text: 'LATE CONTENT', ...(kind === 'thinking' ? { thought: true } : {}) };
          const lateUsage = {
            ...usage,
            promptTokenCount: 20,
            candidatesTokenCount: 6,
            totalTokenCount: 29,
          };
          const fixture = script(() =>
            stream([
              chunk([{ text: '有效终态', thoughtSignature: signatures.text }], 'STOP'),
              {
                candidates: [{ content: { role: 'model', parts: [late] } }],
                usageMetadata: lateUsage,
              },
            ]),
          );
          const records: unknown[] = [];
          setGenerationUsageSink((row) => {
            records.push(row);
          });
          const messages: AssistantMessage[] = [];
          const reported: unknown[] = [];
          const failure = await generatePiTextAttempt(
            selected(protocol),
            request,
            {
              fetch: fixture.fetch,
              native: {
                context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
                onMessage: (message) => messages.push(message),
                onUsage: (value) => reported.push(value),
              },
            },
            () => {},
          ).catch((value) => value);
          expect(failure).toBeInstanceOf(Error);
          expect(failure.message).toContain('content-after-terminal');
          expect(classifyPiTextFailure(failure)).toMatchObject({
            kind: 'interrupted',
            eligible: false,
          });
          expect(messages).toHaveLength(1);
          expect(messages[0].stopReason).toBe('error');
          expect(JSON.stringify(messages[0].content)).not.toContain('LATE CONTENT');
          expect(JSON.stringify(messages[0].content)).not.toContain('late_tool');
          expect(reported.at(-1)).toMatchObject({
            promptTokens: 20,
            completionTokens: 9,
            thinkingTokens: 3,
            totalTokens: 29,
          });
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({
            success: false,
            inputTokens: 20,
            outputTokens: 9,
            thinkingTokens: 3,
            totalTokens: 29,
          });
          expect(fixture.calls).toHaveLength(1);
        },
      );
      it('accepts content in the terminal event and usage-only late events with exact signed-to-unsigned cold history', async () => {
        let saved: AssistantMessage | undefined;
        const model = selected(protocol);
        const fixture = script(() =>
          stream([
            chunk(
              [
                { text: '有签思考', thought: true, thoughtSignature: signatures.thinking },
                { text: '无签思考', thought: true },
                { text: '有签正文', thoughtSignature: signatures.text },
                { text: '无签正文' },
              ],
              'STOP',
            ),
            {
              usageMetadata: {
                ...usage,
                promptTokenCount: 20,
                candidatesTokenCount: 6,
                totalTokenCount: 29,
              },
            },
          ]),
        );
        const result = await generatePiTextAttempt(
          model,
          request,
          {
            fetch: fixture.fetch,
            native: {
              context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
              onMessage: (message) => {
                saved = message;
              },
            },
          },
          () => {},
        );
        expect(result).toMatchObject({
          text: '有签正文无签正文',
          reasoning: '有签思考无签思考',
          finishReason: 'stop',
          usage: { promptTokens: 20, completionTokens: 9, totalTokens: 29 },
        });
        expect(
          saved?.content.find((block) => block.type === 'text' && block.text === '无签正文'),
        ).toMatchObject({ type: 'text' });
        expect(
          saved?.content.find((block) => block.type === 'text' && block.text === '无签正文'),
        ).toHaveProperty('textSignature', undefined);
        expect(
          saved?.content.find(
            (block) => block.type === 'thinking' && block.thinking === '无签思考',
          ),
        ).toHaveProperty('thinkingSignature', undefined);
        const cold = JSON.parse(JSON.stringify(saved)) as AssistantMessage;
        await generatePiTextAttempt(
          model,
          request,
          {
            fetch: fixture.fetch,
            native: {
              context: { messages: [cold, { role: 'user', content: '继续', timestamp: 1 }] },
            },
          },
          () => {},
        );
        const body = JSON.stringify(fixture.calls[1].body);
        expect(body).toContain('无签正文');
        const parts = (
          fixture.calls[1].body.contents as { parts: Record<string, unknown>[] }[]
        ).flatMap((row) => row.parts);
        for (const text of ['无签正文', '无签思考'])
          expect(parts.find((part) => part.text === text)).not.toHaveProperty('thoughtSignature');
        expect(fixture.calls).toHaveLength(2);
      });
      it.each(['text', 'tool'] as const)(
        'keeps author Stop during the final awaited qualification from publishing successful %s',
        async (kind) => {
          const controller = new AbortController();
          let open!: () => void;
          let enter!: () => void;
          const entered = new Promise<void>((done) => {
            enter = done;
          });
          const finish = new Promise<void>((done) => {
            open = done;
          });
          let sawUsage = false;
          const records: unknown[] = [];
          setGenerationUsageSink((row) => {
            records.push(row);
          });
          const messages: AssistantMessage[] = [];
          const fixture = script(() =>
            stream([
              chunk(
                [
                  kind === 'text'
                    ? { text: '保留正文' }
                    : {
                        functionCall: {
                          id: 'owned-call',
                          name: 'owned_tool',
                          args: { value: '保留参数' },
                        },
                        thoughtSignature: signatures.tool,
                      },
                ],
                'STOP',
              ),
            ]),
          );
          const result = generatePiTextAttempt(
            selected(protocol),
            request,
            {
              fetch: fixture.fetch,
              signal: controller.signal,
              native: {
                context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
                onUsage: () => {
                  sawUsage = true;
                },
                onMessage: (message) => messages.push(message),
                preparation: {
                  assertCurrent: async () => {
                    if (sawUsage) {
                      enter();
                      await finish;
                    }
                  },
                } as never,
              },
            },
            () => {},
          ).catch((value) => value);
          await entered;
          const stop = new DOMException('D4 final qualification Stop', 'AbortError');
          controller.abort(stop);
          open();
          expect(await result).toBe(stop);
          expect(messages).toHaveLength(1);
          expect(messages[0].stopReason).toBe('aborted');
          expect(messages[0].content.length).toBeGreaterThan(0);
          if (kind === 'tool')
            expect(messages[0].content).toContainEqual(
              expect.objectContaining({
                type: 'toolCall',
                id: 'owned-call',
                name: 'owned_tool',
                arguments: { value: '保留参数' },
              }),
            );
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({
            success: false,
            inputTokens: 17,
            outputTokens: 8,
            thinkingTokens: 3,
            totalTokens: 25,
          });
          expect(fixture.calls).toHaveLength(1);
        },
      );
    });
    it('streams Chinese, thinking and exact usage with frozen categories and selected endpoint/auth', async () => {
      const model = selected(protocol);
      let native: AssistantMessage | undefined;
      const fixture = script(() =>
        stream([
          chunk([{ text: '分析', thought: true, thoughtSignature: signatures.thinking }]),
          chunk([{ text: '中文答案', thoughtSignature: signatures.text }], 'STOP'),
        ]),
      );
      const deltas: string[] = [];
      const response = await generatePiTextAttempt(
        model,
        { ...request, thinking: { level: 'high' } },
        {
          fetch: fixture.fetch,
          native: {
            context: { messages: [{ role: 'user', content: '请用中文回答。', timestamp: 0 }] },
            onMessage: (message) => {
              native = message;
            },
          },
        },
        (delta) => {
          deltas.push(delta.delta);
        },
      );
      expect(response).toMatchObject({
        text: '中文答案',
        reasoning: '分析',
        usage: {
          promptTokens: 17,
          completionTokens: 8,
          thinkingTokens: 3,
          totalTokens: 25,
          cacheReadTokens: 4,
        },
        finishReason: 'stop',
      });
      expect(deltas.join('')).toContain('中文答案');
      expect(fixture.calls).toHaveLength(1);
      const call = fixture.calls[0];
      expect(call.url).toBe(
        `${model.baseUrl}/models/${model.modelId}:streamGenerateContent?alt=sse`,
      );
      expect(call.body.safetySettings).toEqual(
        GOOGLE_SAFETY_CATEGORIES.map((category) => ({ category, threshold: safety[category] })),
      );
      expect(call.body.generationConfig).toMatchObject({
        maxOutputTokens: 4096,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
      });
      expect(native?.api).toBe(
        protocol === 'google-vertex' ? 'google-vertex' : 'google-generative-ai',
      );
      expect(native?.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'thinking', thinkingSignature: signatures.thinking }),
          expect.objectContaining({ type: 'text', textSignature: signatures.text }),
        ]),
      );
      if (protocol === 'google-vertex') {
        expect(call.headers.get('authorization')).toBe('Bearer synthetic-selected-token');
        expect(call.headers.has('x-goog-api-key')).toBe(false);
        expect(selectedAuth.calls).toBeGreaterThan(1);
        expect(call.url).not.toContain('ambient');
      } else expect(call.headers.get('x-goog-api-key')).toBe('synthetic-endpoint-key');
    });

    it('preserves native structured tool/signature and media history across a serialized cold continuation', async () => {
      const model = selected(protocol);
      let saved: AssistantMessage | undefined;
      const context: Context = {
        messages: [
          {
            role: 'system',
            content: '内部工具由 Closure 执行',
            toolsAdded: [
              {
                name: 'owned_tool',
                description: '测试工具',
                parameters: {
                  type: 'object',
                  properties: { value: { type: 'string' } },
                  required: ['value'],
                },
              },
            ],
            timestamp: 0,
          },
          { role: 'user', content: '请调用工具', timestamp: 0 },
        ],
      };
      const first = script(() =>
        stream([
          chunk(
            [
              {
                functionCall: { id: 'owned-call', name: 'owned_tool', args: { value: '中文' } },
                thoughtSignature: signatures.tool,
              },
            ],
            'STOP',
          ),
        ]),
      );
      const result = await generatePiTextAttempt(
        model,
        request,
        {
          fetch: first.fetch,
          native: {
            context,
            onMessage: (message) => {
              saved = message;
            },
          },
        },
        () => {},
      );
      expect(result.toolCalls?.[0]).toMatchObject({
        name: 'owned_tool',
        arguments: '{"value":"中文"}',
      });
      const cold = JSON.parse(JSON.stringify(saved)) as AssistantMessage;
      const tool = cold.content.find((block) => block.type === 'toolCall');
      if (!tool || tool.type !== 'toolCall') throw new Error('missing native tool');
      expect(tool.thoughtSignature).toBe(signatures.tool);
      const second = script(() => stream([chunk([{ text: '工具完成' }], 'STOP')]));
      const next: Context = {
        messages: [
          ...context.messages,
          cold,
          {
            role: 'toolResult',
            toolCallId: tool.id,
            toolName: tool.name,
            content: [
              { type: 'text', text: '已执行一次' },
              { type: 'image', data: 'AA==', mimeType: 'image/png' },
            ],
            isError: false,
            timestamp: 1,
          },
        ],
      };
      await generatePiTextAttempt(
        model,
        request,
        { fetch: second.fetch, native: { context: next } },
        () => {},
      );
      const contents = second.calls[0].body.contents as { parts: Record<string, unknown>[] }[];
      expect(
        contents.some((content) =>
          content.parts.some((part) => part.thoughtSignature === signatures.tool),
        ),
      ).toBe(true);
      expect(JSON.stringify(contents)).toContain('已执行一次');
      expect(JSON.stringify(contents)).toContain('inlineData');
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(1);
    });

    it('uses genuine nonstream JSON and distinguishes output truncation', async () => {
      const model = selected(protocol);
      const fixture = script(
        () =>
          new Response(JSON.stringify(chunk([{ text: '部分' }], 'MAX_TOKENS')), {
            headers: { 'content-type': 'application/json' },
          }),
      );
      const response = await generatePiTextAttempt(model, request, {
        fetch: fixture.fetch,
        responseMode: 'json',
      });
      expect(response.finishReason).toBe('length');
      expect(fixture.calls[0].url).toBe(`${model.baseUrl}/models/${model.modelId}:generateContent`);
    });

    it('serializes the full replacement compressed context as a fresh stateless native request', async () => {
      const model = selected(protocol);
      const fixture = script(() => stream([chunk([{ text: '继续' }], 'STOP')]));
      const oldRequest = {
        ...request,
        sessionKey: 'same-local-session',
        messages: [{ role: 'user' as const, content: '旧历史应由摘要替代' }],
      };
      await generatePiTextAttempt(model, oldRequest, { fetch: fixture.fetch }, () => {});
      await generatePiTextAttempt(
        model,
        {
          ...request,
          sessionKey: 'same-local-session',
          messages: [{ role: 'user', content: '摘要后的当前输入' }],
        },
        {
          fetch: fixture.fetch,
          native: {
            context: {
              messages: [
                { role: 'system', content: '已有工作摘要，由内部历史与压缩策略提供', timestamp: 0 },
                { role: 'user', content: '摘要后的当前输入', timestamp: 1 },
              ],
            },
          },
        },
        () => {},
      );
      expect(fixture.calls).toHaveLength(2);
      expect(JSON.stringify(fixture.calls[1].body)).toContain('已有工作摘要');
      expect(JSON.stringify(fixture.calls[1].body)).toContain('摘要后的当前输入');
      expect(JSON.stringify(fixture.calls[1].body)).not.toContain('旧历史应由摘要替代');
      expect(fixture.calls[1].body).not.toHaveProperty('sessionId');
    });

    it.each([402, 403, 429])('never retries or switches accounts after HTTP %i', async (status) => {
      const fixture = script(
        () =>
          new Response(
            JSON.stringify({ error: { code: status, message: 'synthetic access refusal' } }),
            { status, headers: { 'content-type': 'application/json' } },
          ),
      );
      await expect(
        generatePiTextAttempt(selected(protocol), request, { fetch: fixture.fetch }, () => {}),
      ).rejects.toMatchObject({ status });
      expect(fixture.calls).toHaveLength(1);
    });

    it('refuses a stream without a terminal reason and retains partial usage without retry', async () => {
      const fixture = script(() =>
        stream([{ ...chunk([{ text: '部分内容' }]), usageMetadata: { promptTokenCount: 17 } }]),
      );
      const observations: unknown[] = [];
      await expect(
        generatePiTextAttempt(
          selected(protocol),
          request,
          {
            fetch: fixture.fetch,
            native: {
              context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
              onUsage: (value) => observations.push(value),
            },
          },
          () => {},
        ),
      ).rejects.toThrow();
      expect(observations).toContainEqual({ promptTokens: 17 });
      expect(fixture.calls).toHaveLength(1);
    });

    it('cancels the same request without retry or a new session', async () => {
      const controller = new AbortController();
      const fixture = script(
        (_body, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const result = generatePiTextAttempt(
        selected(protocol),
        request,
        { fetch: fixture.fetch, signal: controller.signal },
        () => {},
      ).catch((error) => error);
      await Promise.race([
        fixture.started,
        result.then((error) => {
          throw error;
        }),
      ]);
      const stop = new DOMException('synthetic author Stop', 'AbortError');
      controller.abort(stop);
      expect(await result).toBe(stop);
      expect(fixture.calls).toHaveLength(1);
      expect(fixture.calls[0].signal?.aborted).toBe(true);
    });

    it('keeps safety refusal separate from output truncation with reported usage intact', async () => {
      const fixture = script(() => stream([chunk([{ text: '部分内容' }], 'SAFETY')]));
      const observed: unknown[] = [];
      await expect(
        generatePiTextAttempt(
          selected(protocol),
          request,
          {
            fetch: fixture.fetch,
            native: {
              context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
              onUsage: (value) => observed.push(value),
            },
          },
          () => {},
        ),
      ).rejects.toThrow('google-native-terminal-SAFETY');
      expect(observed).toContainEqual(
        expect.objectContaining({ promptTokens: 17, completionTokens: 8 }),
      );
      expect(fixture.calls).toHaveLength(1);
    });

    it('classifies an actual context rejection without retrying the same prompt', async () => {
      const fixture = script(
        () =>
          new Response(
            JSON.stringify({
              error: {
                message: 'The input token count exceeds the maximum number of tokens allowed',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          ),
      );
      await expect(
        generatePiTextAttempt(selected(protocol), request, { fetch: fixture.fetch }, () => {}),
      ).rejects.toMatchObject({ name: 'ProtocolContextOverflowError' });
      expect(fixture.calls).toHaveLength(1);
    });

    it.each(['stop', 'disconnect'] as const)(
      'preserves partial native output/usage on %s after the first useful streamed event',
      async (kind) => {
        const controller = new AbortController();
        let body!: ReadableStreamDefaultController<Uint8Array>;
        let useful!: () => void;
        const usefulEvent = new Promise<void>((resolve) => {
          useful = resolve;
        });
        let native: AssistantMessage | undefined;
        const fixture = script(
          (_value, init) =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(control) {
                  body = control;
                  body.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({ ...chunk([{ text: '保留部分' }]), usageMetadata: { promptTokenCount: 17 } })}\n\n`,
                    ),
                  );
                  init?.signal?.addEventListener(
                    'abort',
                    () => {
                      try {
                        body.error(init.signal?.reason);
                      } catch {
                        /* stream may already have failed */
                      }
                    },
                    { once: true },
                  );
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
        );
        const result = generatePiTextAttempt(
          selected(protocol),
          request,
          {
            fetch: fixture.fetch,
            signal: controller.signal,
            native: {
              context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
              onMessage: (message) => {
                native = message;
              },
            },
          },
          () => useful(),
        ).catch((error) => error);
        await Promise.race([
          usefulEvent,
          result.then((error) => {
            throw error;
          }),
        ]);
        if (kind === 'stop')
          controller.abort(new DOMException('synthetic Stop after text', 'AbortError'));
        else body.error(new TypeError('synthetic stream disconnect'));
        const failure: unknown = await result;
        expect(failure).toMatchObject({
          name: kind === 'stop' ? 'AbortError' : 'StreamInterruptedError',
        });
        expect(native?.content).toContainEqual(
          expect.objectContaining({ type: 'text', text: '保留部分' }),
        );
        expect(native?.diagnostics).toContainEqual(
          expect.objectContaining({ type: 'closure.usage-unknown' }),
        );
        expect(fixture.calls).toHaveLength(1);
      },
    );
  },
);

describe('Google readiness, authority and pricing boundaries', () => {
  it('rejects a malformed persisted native signature before physical I/O instead of silently dropping it', async () => {
    const model = selected('google-generative-ai');
    const fixture = script(() => stream([]));
    const signed: AssistantMessage = {
      role: 'assistant',
      api: 'google-generative-ai',
      provider: model.keyId,
      model: model.modelId,
      content: [
        {
          type: 'toolCall',
          id: 'call',
          name: 'owned_tool',
          arguments: {},
          thoughtSignature: 'not-base64',
        },
      ],
      stopReason: 'toolUse',
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    await expect(
      generatePiTextAttempt(model, request, {
        fetch: fixture.fetch,
        native: { context: { messages: [signed] } },
      }),
    ).rejects.toThrow('thought-signature-invalid');
    expect(fixture.calls).toHaveLength(0);
    expect(signed.content[0]).toMatchObject({ thoughtSignature: 'not-base64' });
  });
  it('projects cross-model Google-signed history in-memory by stripping signatures without mutating stored messages', async () => {
    const googleModel = selected('google-generative-ai');
    const openaiModel: ResolvedModel = {
      keyId: 'openai-key',
      modelId: 'gpt-4o-mini',
      protocol: 'openai-compatible',
      baseUrl: 'https://scripted.invalid/v1',
      apiKey: 'test-key',
      capability: 'text',
      vision: true,
    };
    const signed: AssistantMessage = {
      role: 'assistant',
      api: 'google-generative-ai',
      provider: googleModel.keyId,
      model: googleModel.modelId,
      content: [
        { type: 'thinking', thinking: 'step one reasoning', thinkingSignature: 'AQID' },
        { type: 'text', text: 'prior google reply', textSignature: 'BAUG' },
        {
          type: 'toolCall',
          id: 'call-1',
          name: 'owned_tool',
          arguments: { q: 'hi' },
          thoughtSignature: 'BwgJ',
        },
      ],
      stopReason: 'toolUse',
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const original = structuredClone(signed);
    const fixture = script(
      () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 0,
            model: openaiModel.modelId,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'switched ok' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const res = await generatePiTextAttempt(openaiModel, request, {
      fetch: fixture.fetch,
      native: {
        context: {
          messages: [
            { role: 'user', content: 'start', timestamp: 0 },
            signed,
            {
              role: 'toolResult',
              toolCallId: 'call-1',
              toolName: 'owned_tool',
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              timestamp: 0,
            },
            { role: 'user', content: 'continue', timestamp: 0 },
          ],
        },
      },
    });
    expect(res.text).toBe('switched ok');
    expect(fixture.calls).toHaveLength(1);
    const bodyText = JSON.stringify(fixture.calls[0].body);
    expect(bodyText).toContain('prior google reply');
    expect(bodyText).not.toContain('AQID');
    expect(bodyText).not.toContain('BAUG');
    expect(bodyText).not.toContain('BwgJ');
    expect(signed).toEqual(original);
  });
  it('rejects missing Studio evidence, extraBody and selected route changes before any I/O', async () => {
    const model = selected('google-studio');
    const fixture = script(() => stream([]));
    if (model.google?.channel !== 'studio-web') throw new Error('fixture');
    await expect(
      generatePiTextAttempt(
        { ...model, google: { ...model.google, qualification: undefined } },
        request,
        { fetch: fixture.fetch },
      ),
    ).rejects.toThrow('capabilities-unverified');
    await expect(
      generatePiTextAttempt({ ...model, extraBody: { safetySettings: [] } }, request, {
        fetch: fixture.fetch,
      }),
    ).rejects.toThrow('extraBody-unsupported');
    await expect(
      generatePiTextAttempt({ ...model, baseUrl: 'http://127.0.0.1:9188/v1beta' }, request, {
        fetch: fixture.fetch,
      }),
    ).rejects.toThrow('capabilities-unverified');
    expect(fixture.calls).toHaveLength(0);
  });
  it('fails before physical fetch when the retained source guard rejects', async () => {
    const fixture = script(() => stream([]));
    const refusal = new Error('synthetic current authority revoked');
    await expect(
      generatePiTextAttempt(
        selected('google-generative-ai'),
        request,
        {
          fetch: fixture.fetch,
          native: {
            context: { messages: [{ role: 'user', content: '问题', timestamp: 0 }] },
            preparation: {
              assertCurrent: async () => {
                throw refusal;
              },
            } as never,
          },
        },
        () => {},
      ),
    ).rejects.toBe(refusal);
    expect(fixture.calls).toHaveLength(0);
  });
  it('keeps the applicable 200K band local to one prompt and leaves unknown/web prices absent', () => {
    expect(
      googlePromptPriceBand('gemini-3.1-pro-preview', 'vertex', 200000, 'global'),
    ).toMatchObject({ inputPerMillion: 2, outputPerMillion: 12 });
    expect(
      googlePromptPriceBand('gemini-3.1-pro-preview', 'vertex', 200001, 'global'),
    ).toMatchObject({ inputPerMillion: 4, outputPerMillion: 18 });
    expect(googlePromptPriceBand('gemini-3.1-pro-preview', 'vertex', 12, 'global')).toMatchObject({
      inputPerMillion: 2,
    });
    expect(
      googlePromptPriceBand('gemini-3.1-pro-preview', 'vertex', 200001, 'us-central1'),
    ).toBeUndefined();
    expect(googlePromptPriceBand('unknown', 'vertex', 999999)).toBeUndefined();
    expect(googlePromptPriceBand('gemini-3.1-pro-preview', 'studio-web', 999999)).toBeUndefined();
  });
  it('uses official/registry limits on non-studio Google channels and explicit overrides', () => {
    expect(
      googleModelLimits('gemini-2.5-pro', { channel: 'gemini-developer', identity: 'fixture' }),
    ).toMatchObject({ contextWindow: 1048576, maxOutputTokens: 65536 });
    expect(
      googleModelLimits('gemini-4-neon', { channel: 'gemini-developer', identity: 'fixture' }),
    ).toEqual({ contextWindow: 1048576, maxOutputTokens: 65536 });
    expect(
      googleModelLimits('gemini-4-hydrogen', {
        channel: 'vertex',
        identity: 'fixture',
        project: 'p',
        location: 'global',
        credentialRef: 'google-selected:00000000-0000-0000-0000-000000000001',
      }),
    ).toEqual({ contextWindow: 1048576, maxOutputTokens: 65536 });
    expect(
      googleModelLimits(
        'gemini-4-neon',
        { channel: 'gemini-developer', identity: 'fixture' },
        { contextWindow: 500000 },
      ),
    ).toEqual({ contextWindow: 500000, maxOutputTokens: 65536 });
    expect(
      googleModelLimits('custom-unregistered-model', {
        channel: 'gemini-developer',
        identity: 'fixture',
      }),
    ).toBeUndefined();
    expect(
      googleModelLimits('gemini-2.5-pro', { channel: 'studio-web', identity: 'fixture' }),
    ).toBeUndefined();
    expect(
      googleModelLimits(
        'gemini-2.5-pro',
        { channel: 'studio-web', identity: 'fixture' },
        { contextWindow: 500000, maxOutputTokens: 8192 },
      ),
    ).toEqual({ contextWindow: 500000, maxOutputTokens: 8192 });
  });
});
