import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import type { ResolvedModel, TextGenerationRequest } from '@closure/shared-contracts';
import {
  ProtocolCapabilityError,
  ProtocolContextOverflowError,
  ProtocolHttpError,
  ProtocolTimeoutError,
  setGenerationUsageSink,
} from '@closure/model-protocols';
import type { GenerationCallRecord } from '@closure/model-protocols';
import {
  classifyPiTextFailure,
  generatePiTextAttempt,
} from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';

// Physical provider cases do not open Storage. Do not import the unrelated database graph during package teardown.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

const model: ResolvedModel = {
  keyId: 'fixture-key',
  modelId: 'fixture-model',
  protocol: 'openai-compatible',
  baseUrl: 'https://scripted.invalid',
  apiKey: 'synthetic-fixture-key',
  capability: 'text',
};
const request: TextGenerationRequest = {
  model: model.modelId,
  messages: [{ role: 'user', content: 'fixture question' }],
  maxTokens: 42,
};
const completion = (
  usage: unknown = { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
) => ({
  id: 'fixture-response',
  model: model.modelId,
  choices: [
    { index: 0, message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' },
  ],
  ...(usage !== null ? { usage } : {}),
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sse = (chunks: unknown[]) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
const chunk = (delta: unknown, finish_reason: string | null = null, usage?: unknown) => ({
  id: 'fixture-response',
  model: model.modelId,
  choices: [{ index: 0, delta, finish_reason }],
  ...(usage ? { usage } : {}),
});
function scripted(
  reply: (
    body: Record<string, unknown>,
    init: RequestInit | undefined,
  ) => Response | Promise<Response>,
) {
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(input), body, headers: new Headers(init?.headers) });
    signalStarted();
    return reply(body, init);
  };
  return { fetch, calls, started };
}
function idleResponse(init: RequestInit | undefined): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        // Role/start metadata is observed, but does not prove useful output.
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(chunk({ role: 'assistant' }))}\n\n`),
        );
        init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
          once: true,
        });
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function deferredFetch() {
  let resolve!: (response: Response) => void;
  let reject!: (error: unknown) => void;
  let signal: AbortSignal | null | undefined;
  let listening = false;
  const fixture = scripted(
    (_body, init) =>
      new Promise<Response>((accept, refuse) => {
        signal = init?.signal;
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort);
          listening = false;
        };
        const onAbort = () => {
          cleanup();
          refuse(signal?.reason);
        };
        resolve = (response) => {
          cleanup();
          accept(response);
        };
        reject = (error) => {
          cleanup();
          refuse(error);
        };
        if (signal?.aborted) onAbort();
        else {
          signal?.addEventListener('abort', onAbort, { once: true });
          listening = true;
        }
      }),
  );
  return {
    ...fixture,
    resolve: (response: Response) => resolve(response),
    reject: (error: unknown) => reject(error),
    signal: () => signal,
    listening: () => listening,
  };
}

function anthropicCompletion() {
  return {
    id: 'owned-anthropic',
    type: 'message',
    role: 'assistant',
    model: model.modelId,
    content: [{ type: 'text', text: 'fixture answer' }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 3 },
  };
}

afterEach(() => {
  setGenerationUsageSink(undefined);
  vi.useRealTimers();
});

describe('installed Pi physical text carrier', () => {
  describe.each(['openai-compatible', 'anthropic-compatible'] as const)(
    '%s interactive timeout contract',
    (protocol) => {
      const selected = { ...model, protocol };

      it('accepts true JSON and usage after 700s without another request or retained timer', async () => {
        vi.useFakeTimers();
        const fixture = deferredFetch();
        const records: GenerationCallRecord[] = [];
        setGenerationUsageSink((record) => {
          records.push(record);
        });
        let settled = false;
        const result = generatePiTextAttempt(selected, request, { fetch: fixture.fetch });
        void result.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await fixture.started;
        await vi.advanceTimersByTimeAsync(700_000);
        expect(settled).toBe(false);
        expect(fixture.signal()?.aborted).toBe(false);
        fixture.resolve(
          json(protocol === 'anthropic-compatible' ? anthropicCompletion() : completion()),
        );
        expect(await result).toMatchObject({
          text: 'fixture answer',
          usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
        });
        expect(fixture.calls).toHaveLength(1);
        expect(fixture.calls[0].body.stream).toBe(false);
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ success: true, totalTokens: 11 });
        expect(fixture.signal()?.aborted).toBe(true);
        expect(fixture.listening()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each(['http', 'network'] as const)(
        'keeps a late %s failure after 700s distinct from an SDK timeout',
        async (kind) => {
          vi.useFakeTimers();
          const fixture = deferredFetch();
          const network = new TypeError('owned connection failed');
          const result = generatePiTextAttempt(selected, request, { fetch: fixture.fetch }).catch(
            (error) => error,
          );
          await fixture.started;
          await vi.advanceTimersByTimeAsync(700_000);
          if (kind === 'http') fixture.resolve(json({ error: { message: 'owned failure' } }, 503));
          else fixture.reject(network);
          const failure: unknown = await result;
          if (kind === 'http')
            expect(failure).toMatchObject({ name: 'ProtocolHttpError', status: 503 });
          else expect(failure).toBe(network);
          expect(failure).not.toBeInstanceOf(ProtocolTimeoutError);
          expect(fixture.calls).toHaveLength(1);
          expect(fixture.signal()?.aborted).toBe(true);
          expect(fixture.listening()).toBe(false);
          expect(vi.getTimerCount()).toBe(0);
        },
      );

      it('honors Stop after 700s and releases its one pending JSON fetch', async () => {
        vi.useFakeTimers();
        const fixture = deferredFetch();
        const controller = new AbortController();
        const stop = new DOMException('owned author Stop', 'AbortError');
        const result = generatePiTextAttempt(selected, request, {
          fetch: fixture.fetch,
          signal: controller.signal,
        }).catch((error) => error);
        await fixture.started;
        await vi.advanceTimersByTimeAsync(700_000);
        expect(fixture.signal()?.aborted).toBe(false);
        controller.abort(stop);
        expect(await result).toBe(stop);
        expect(fixture.calls).toHaveLength(1);
        expect(fixture.signal()?.aborted).toBe(true);
        expect(fixture.listening()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('honors Stop while reading a JSON body after headers and 700s', async () => {
        vi.useFakeTimers();
        const controller = new AbortController();
        let bodyCancelled = false;
        // This body deliberately has no fetch-signal listener: the carrier must
        // cancel its actively held reader, including a pending read, itself.
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            bodyCancelled = true;
          },
        });
        const fixture = scripted(
          () => new Response(body, { headers: { 'content-type': 'application/json' } }),
        );
        const stop = new DOMException('owned body Stop', 'AbortError');
        const result = generatePiTextAttempt(selected, request, {
          fetch: fixture.fetch,
          signal: controller.signal,
        }).catch((error) => error);
        await fixture.started;
        await vi.advanceTimersByTimeAsync(700_000);
        expect(bodyCancelled).toBe(false);
        expect(body.locked).toBe(true);
        controller.abort(stop);
        expect(await result).toBe(stop);
        expect(bodyCancelled).toBe(true);
        expect(body.locked).toBe(false);
        expect(fixture.calls).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('parses a genuine JSON body completed after 700s through the installed SDK', async () => {
        vi.useFakeTimers();
        let body!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
          },
        });
        const fixture = scripted(
          () =>
            new Response(stream, {
              headers: { 'content-type': 'application/json', 'x-request-id': 'owned-late-body' },
            }),
        );
        let settled = false;
        const result = generatePiTextAttempt(selected, request, { fetch: fixture.fetch });
        void result.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await fixture.started;
        await vi.advanceTimersByTimeAsync(700_000);
        expect(settled).toBe(false);
        expect(stream.locked).toBe(true);
        body.enqueue(
          new TextEncoder().encode(
            JSON.stringify(
              protocol === 'anthropic-compatible' ? anthropicCompletion() : completion(),
            ),
          ),
        );
        body.close();
        expect(await result).toMatchObject({ text: 'fixture answer', usage: { totalTokens: 11 } });
        expect(stream.locked).toBe(false);
        expect(fixture.calls).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it.each(['body-error', 'invalid-json'] as const)(
        'preserves %s classification when the true body finishes after 700s',
        async (kind) => {
          vi.useFakeTimers();
          const failure = new TypeError('owned body connection failed');
          const errors: unknown[] = [];
          for (const delay of [0, 700_000]) {
            let body!: ReadableStreamDefaultController<Uint8Array>;
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                body = controller;
              },
            });
            const fixture = scripted(
              () => new Response(stream, { headers: { 'content-type': 'application/json' } }),
            );
            const result = generatePiTextAttempt(selected, request, { fetch: fixture.fetch }).catch(
              (error) => error,
            );
            await fixture.started;
            await vi.advanceTimersByTimeAsync(delay);
            if (kind === 'body-error') body.error(failure);
            else {
              body.enqueue(new TextEncoder().encode('invalid JSON'));
              body.close();
            }
            errors.push(await result);
            expect(fixture.calls).toHaveLength(1);
            expect(stream.locked).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
          }
          expect(errors[1]).not.toBeInstanceOf(ProtocolTimeoutError);
          expect(classifyPiTextFailure(errors[1])).toEqual(classifyPiTextFailure(errors[0]));
          if (kind === 'body-error') expect(errors).toEqual([failure, failure]);
          else expect((errors[1] as Error).message).toBe((errors[0] as Error).message);
        },
      );

      it.each([204, 304])(
        'preserves bodyless HTTP %i rather than constructing an invalid buffered response',
        async (status) => {
          const fixture = scripted(
            () =>
              new Response(null, {
                status,
                statusText: 'Owned bodyless',
                headers: { 'x-request-id': 'owned-bodyless' },
              }),
          );
          const failure: unknown = await generatePiTextAttempt(selected, request, {
            fetch: fixture.fetch,
          }).catch((error) => error);
          if (status === 304)
            expect(failure).toMatchObject({ name: 'ProtocolHttpError', status: 304 });
          else {
            expect(failure).toBeInstanceOf(Error);
            expect(failure).not.toBeInstanceOf(ProtocolTimeoutError);
          }
          expect(fixture.calls).toHaveLength(1);
        },
      );

      it('honors a smaller original caller bound during an active JSON body read', async () => {
        vi.useFakeTimers();
        const fixture = deferredFetch();
        const controller = new AbortController();
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        const bound = new DOMException('owned original deadline', 'TimeoutError');
        const deadline = setTimeout(() => controller.abort(bound), 75);
        const result = generatePiTextAttempt(selected, request, {
          fetch: fixture.fetch,
          signal: controller.signal,
        }).catch((error) => error);
        try {
          await fixture.started;
          fixture.resolve(new Response(body, { headers: { 'content-type': 'application/json' } }));
          await vi.advanceTimersByTimeAsync(74);
          expect(fixture.signal()?.aborted).toBe(false);
          expect(body.locked).toBe(true);
          expect(cancelled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await result).toBe(bound);
          expect(fixture.calls).toHaveLength(1);
          expect(body.locked).toBe(false);
          expect(cancelled).toBe(true);
          expect(fixture.listening()).toBe(false);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          clearTimeout(deadline);
          controller.abort();
        }
      });
    },
  );

  it('lets an interactive stream finish after 700s of useful body and closes its reader', async () => {
    vi.useFakeTimers();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    let cancellations = 0;
    const fixture = scripted(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              body = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify(chunk({ content: 'useful output' }))}\n\n`,
                ),
              );
            },
            cancel() {
              cancellations++;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    let useful!: () => void;
    const ready = new Promise<void>((resolve) => {
      useful = resolve;
    });
    let settled = false;
    const result = generatePiTextAttempt(model, request, { fetch: fixture.fetch }, () => useful());
    void result.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await ready;
    for (let step = 0; step < 12; step += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: '' }))}\n\n`));
    }
    expect(settled).toBe(false);
    expect(fixture.calls).toHaveLength(1);
    body.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify(chunk({}, 'stop', { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 }))}\n\ndata: [DONE]\n\n`,
      ),
    );
    expect(await result).toMatchObject({ text: 'useful output', usage: { totalTokens: 11 } });
    expect(cancellations).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps Stop and reader cleanup after 700s of interactive stream body', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let cancelled = 0;
    let bodyAborted = false;
    let streamBody!: ReadableStreamDefaultController<Uint8Array>;
    const fixture = scripted(
      (_body, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(body) {
              streamBody = body;
              body.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify(chunk({ content: 'owned partial' }))}\n\n`,
                ),
              );
              init!.signal!.addEventListener(
                'abort',
                () => {
                  bodyAborted = true;
                  body.error(init!.signal!.reason);
                },
                { once: true },
              );
            },
            cancel() {
              cancelled++;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    let useful!: () => void;
    const ready = new Promise<void>((resolve) => {
      useful = resolve;
    });
    const result = generatePiTextAttempt(
      model,
      request,
      { fetch: fixture.fetch, signal: controller.signal },
      () => useful(),
    ).catch((error) => error);
    await ready;
    for (let step = 0; step < 12; step += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      streamBody.enqueue(
        new TextEncoder().encode(`data: ${JSON.stringify(chunk({ content: '' }))}\n\n`),
      );
    }
    expect(bodyAborted).toBe(false);
    const stop = new DOMException('owned stream Stop', 'AbortError');
    controller.abort(stop);
    expect(await result).toBe(stop);
    expect(bodyAborted).toBe(true);
    expect(cancelled).toBe(0); // errored reader, not a live pending stream
    expect(fixture.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses a configured first-useful window above 600s for stream headers without hidden replay', async () => {
    vi.useFakeTimers();
    const fixture = deferredFetch();
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 720 },
      request,
      { fetch: fixture.fetch },
      () => undefined,
    );
    const observed = result.catch((error) => error);
    await fixture.started;
    await vi.advanceTimersByTimeAsync(700_000);
    expect(fixture.signal()?.aborted).toBe(false);
    fixture.resolve(sse([chunk({ content: 'late useful' }, 'stop')]));
    expect(await observed).toMatchObject({ text: 'late useful' });
    expect(fixture.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still cancels a pending stream at its configured first-useful window above 600s', async () => {
    vi.useFakeTimers();
    const fixture = deferredFetch();
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 720 },
      request,
      { fetch: fixture.fetch },
      () => undefined,
    ).catch((error) => error);
    await fixture.started;
    await vi.advanceTimersByTimeAsync(719_999);
    expect(fixture.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBeInstanceOf(ProtocolTimeoutError);
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.listening()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses true JSON with exact endpoint, selected key/header identity and frozen cap', async () => {
    const fixture = scripted(() => json(completion()));
    const response = await generatePiTextAttempt(
      {
        ...model,
        clientUserAgent: 'fixture-client/1',
        customHeaders: { 'x-fixture': 'one' },
        extraBody: { fixture: { enabled: true } },
      },
      request,
      { fetch: fixture.fetch },
    );
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0].url).toBe('https://scripted.invalid/v1/chat/completions');
    expect(fixture.calls[0].headers.get('authorization') === `Bearer ${model.apiKey}`).toBe(true);
    expect(fixture.calls[0].headers.get('user-agent')).toBe('fixture-client/1');
    expect(fixture.calls[0].headers.get('x-fixture')).toBe('one');
    expect(fixture.calls[0].body).toMatchObject({
      stream: false,
      model: model.modelId,
      max_tokens: 42,
      fixture: { enabled: true },
    });
    expect(fixture.calls[0].body.stream_options).toBeUndefined();
    expect(response).toMatchObject({
      text: 'fixture answer',
      usage: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
    });
  });

  it('decodes reasoning/text/tool SSE through Pi and preserves known usage without double-counting reasoning', async () => {
    const fixture = scripted(() =>
      sse([
        chunk({ reasoning_content: 'fixture reasoning' }),
        chunk({ content: 'fixture text' }),
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call-one',
              type: 'function',
              function: { name: 'fixture_tool', arguments: '{"value":' },
            },
          ],
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '2}' } }] }, 'tool_calls', {
          prompt_tokens: 8,
          completion_tokens: 5,
          total_tokens: 13,
          completion_tokens_details: { reasoning_tokens: 3 },
        }),
      ]),
    );
    const deltas: string[] = [];
    const response = await generatePiTextAttempt(
      model,
      request,
      { fetch: fixture.fetch },
      (delta) => {
        deltas.push(delta.type);
      },
    );
    expect(fixture.calls[0].body.stream).toBe(true);
    expect(deltas).toContain('reasoning');
    expect(deltas).toContain('text');
    expect(deltas).toContain('tool');
    expect(response).toMatchObject({
      reasoning: 'fixture reasoning',
      text: 'fixture text',
      finishReason: 'tool_use',
      toolCalls: [{ id: 'call-one', name: 'fixture_tool', arguments: '{"value":2}' }],
      usage: { completionTokens: 5, thinkingTokens: 3, totalTokens: 13 },
    });
  });

  it('reports genuine HTTP usage before a later response observer failure without reporting it twice', async () => {
    const fixture = scripted(() =>
      sse([chunk({}, 'stop', { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 })]),
    );
    const onUsage = vi.fn();
    const observerFailure = new Error('fixture terminal observer rejected');
    await expect(
      generatePiTextAttempt(
        model,
        request,
        {
          fetch: fixture.fetch,
          responseMode: 'stream',
          tavern: { bypass: true },
          native: {
            context: { messages: [{ role: 'user', content: 'fixture question', timestamp: 0 }] },
            onUsage,
            onMessage: () => {
              throw observerFailure;
            },
          },
        },
        () => undefined,
      ),
    ).rejects.toBe(observerFailure);
    expect(onUsage.mock.calls).toEqual([
      [{ promptTokens: 8, completionTokens: 3, totalTokens: 11 }],
    ]);
    expect(fixture.calls).toHaveLength(1);
  });

  it('keeps Anthropic native multiple signatures, redacted blocks, media and exact tool arguments', async () => {
    const previous: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: model.keyId,
      model: model.modelId,
      content: [
        { type: 'thinking', thinking: 'earlier A', thinkingSignature: 'sig-A' },
        { type: 'thinking', thinking: '', thinkingSignature: 'opaque-old', redacted: true },
        { type: 'thinking', thinking: 'earlier B', thinkingSignature: 'sig-B' },
        { type: 'toolCall', id: 'old-call', name: 'fixture_tool', arguments: { value: 1 } },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 0,
    };
    const context: Context = {
      messages: [
        {
          role: 'system',
          content: 'fixture system',
          toolsAdded: [
            {
              name: 'fixture_tool',
              description: 'fixture',
              parameters: {
                type: 'object',
                properties: { value: { type: 'number' } },
                required: ['value'],
              } as never,
            },
          ],
          timestamp: 0,
        },
        {
          role: 'user',
          content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
          timestamp: 0,
        },
        previous,
        {
          role: 'toolResult',
          toolCallId: 'old-call',
          toolName: 'fixture_tool',
          content: [{ type: 'text', text: 'result' }],
          isError: false,
          timestamp: 0,
        },
      ],
    };
    const fixture = scripted(() =>
      json({
        type: 'message',
        id: 'fixture-anthropic',
        role: 'assistant',
        model: model.modelId,
        content: [
          { type: 'thinking', thinking: 'new A', signature: 'new-sig-A' },
          { type: 'text', text: 'answer' },
          { type: 'thinking', thinking: 'new B', signature: 'new-sig-B' },
          { type: 'redacted_thinking', data: 'opaque-new' },
          { type: 'tool_use', id: 'new-call', name: 'fixture_tool', input: { value: 2 } },
        ],
        stop_reason: 'tool_use',
        usage: {
          input_tokens: 4,
          output_tokens: 7,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
        },
      }),
    );
    let terminal: AssistantMessage | undefined;
    await generatePiTextAttempt(
      { ...model, protocol: 'anthropic-compatible', vision: true },
      {
        ...request,
        messages: [
          {
            role: 'user',
            content: [{ type: 'image', image: { b64Json: 'aW1hZ2U=', mimeType: 'image/png' } }],
          },
        ],
      },
      {
        fetch: fixture.fetch,
        native: {
          context,
          onMessage: (message) => {
            terminal = message;
          },
        },
      },
    );
    expect(new URL(fixture.calls[0].url).origin + new URL(fixture.calls[0].url).pathname).toBe(
      'https://scripted.invalid/v1/messages',
    );
    expect(new URL(fixture.calls[0].url).searchParams.get('beta')).toBe('true');
    expect(fixture.calls[0].headers.get('x-api-key') === model.apiKey).toBe(true);
    expect(fixture.calls[0].body.stream).toBe(false);
    const messages = fixture.calls[0].body.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    expect(messages[0].content).toContainEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' },
    });
    expect(messages.find((message) => message.role === 'assistant')?.content).toEqual([
      { type: 'thinking', thinking: 'earlier A', signature: 'sig-A' },
      { type: 'redacted_thinking', data: 'opaque-old' },
      { type: 'thinking', thinking: 'earlier B', signature: 'sig-B' },
      { type: 'tool_use', id: 'old-call', name: 'fixture_tool', input: { value: 1 } },
    ]);
    expect(terminal?.content.map((block) => block.type)).toEqual([
      'thinking',
      'text',
      'thinking',
      'thinking',
      'toolCall',
    ]);
    expect(
      terminal?.content
        .filter((block) => block.type === 'thinking')
        .map((block) => block.thinkingSignature),
    ).toEqual(['new-sig-A', 'new-sig-B', 'opaque-new']);
    expect(terminal?.usage).toMatchObject({
      input: 4,
      output: 7,
      cacheRead: 3,
      cacheWrite: 2,
      totalTokens: 16,
    });
    expect(previous.content[1]).toMatchObject({ redacted: true, thinkingSignature: 'opaque-old' });
  });

  it.each([
    ['absent', undefined, true],
    ['zero', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, false],
    ['partial', { prompt_tokens: 2 }, true],
    ['corrupt', { prompt_tokens: '2', completion_tokens: 0 }, true],
  ])('distinguishes %s usage from reported zero', async (_label, usage, unknown) => {
    const fixture = scripted(() => json(completion(usage ?? null)));
    let terminal: AssistantMessage | undefined;
    await generatePiTextAttempt(model, request, {
      fetch: fixture.fetch,
      native: {
        context: { messages: [{ role: 'user', content: 'fixture question', timestamp: 0 }] },
        onMessage: (message) => {
          terminal = message;
        },
      },
    });
    expect(
      terminal?.diagnostics?.some((diagnostic) => diagnostic.type === 'closure.usage-unknown') ??
        false,
    ).toBe(unknown);
  });

  it('reports exact HTTP failure/overflow with one request and no SDK retry', async () => {
    const failure = scripted(() => json({ error: { message: 'fixture unavailable' } }, 503));
    await expect(
      generatePiTextAttempt(model, request, { fetch: failure.fetch }),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(failure.calls).toHaveLength(1);
    const overflow = scripted(() => json({ error: { message: 'context_length_exceeded' } }, 400));
    await expect(
      generatePiTextAttempt(model, request, { fetch: overflow.fetch }),
    ).rejects.toBeInstanceOf(ProtocolContextOverflowError);
    expect(overflow.calls).toHaveLength(1);
  });

  it('preserves observer program error identity and forbids paid replay after output', async () => {
    const fixture = scripted(() => sse([chunk({ content: 'visible' }), chunk({}, 'stop')]));
    const error = new ProtocolHttpError('observer fixture bug', 503);
    let caught: unknown;
    try {
      await generatePiTextAttempt(
        model,
        request,
        { fetch: fixture.fetch, lane: 'background' },
        () => {
          throw error;
        },
      );
    } catch (failure) {
      caught = failure;
    }
    expect(caught).toBe(error);
    expect(classifyPiTextFailure(caught)).toMatchObject({ kind: 'program', eligible: false });
    expect(fixture.calls).toHaveLength(1);
  });

  it('retains partial output on interrupted stream and never sends JSON replay', async () => {
    const fixture = scripted(() => sse([chunk({ content: 'visible' })]));
    const failure = generatePiTextAttempt(
      model,
      request,
      { fetch: fixture.fetch, lane: 'background' },
      () => undefined,
    );
    await expect(failure).rejects.toMatchObject({
      name: 'StreamInterruptedError',
      accumulatedText: 'visible',
    });
    expect(fixture.calls).toHaveLength(1);
  });

  it('role/start events keep the window armed and background fallback uses one true JSON request', async () => {
    vi.useFakeTimers();
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((record) => {
      records.push(record);
    });
    const fixture = scripted((body, init) =>
      body.stream ? idleResponse(init) : json(completion()),
    );
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 0.025 },
      request,
      { fetch: fixture.fetch, lane: 'background', callId: 'finite-call' },
      () => undefined,
    );
    const observed = result.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await fixture.started;
    await vi.advanceTimersByTimeAsync(26);
    expect(await observed).toMatchObject({ value: { text: 'fixture answer' } });
    expect(fixture.calls.map((call) => call.body.stream)).toEqual([true, false]);
    expect(records.map((record) => [record.stream, record.success, record.callId])).toEqual([
      [true, false, 'finite-call'],
      [false, true, 'finite-call'],
    ]);
  });

  it('dialogue timeout and caller cancellation do not send a JSON fallback', async () => {
    vi.useFakeTimers();
    const fixture = scripted((_body, init) => idleResponse(init));
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 0.025 },
      request,
      { fetch: fixture.fetch },
      () => undefined,
    );
    const observed = result.catch((error) => error);
    await fixture.started;
    await vi.advanceTimersByTimeAsync(26);
    expect(await observed).toBeInstanceOf(ProtocolTimeoutError);
    const controller = new AbortController();
    const cancelled = generatePiTextAttempt(
      model,
      request,
      { fetch: fixture.fetch, signal: controller.signal, lane: 'background' },
      () => undefined,
    ).catch((error) => error);
    await vi.waitFor(() => {
      expect(fixture.calls).toHaveLength(2);
    });
    const abort = new DOMException('fixture stop', 'AbortError');
    controller.abort(abort);
    expect(await cancelled).toBe(abort);
    expect(fixture.calls).toHaveLength(2);
  });

  it('allows normal text generation while unsupported protocols and widened capabilities still reject before transport', async () => {
    const fixture = scripted(() => json(completion()));
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((record) => {
      records.push(record);
    });
    expect(await generatePiTextAttempt(model, request, { fetch: fixture.fetch })).toMatchObject({
      text: 'fixture answer',
    });
    expect(fixture.calls).toHaveLength(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ success: true, totalTokens: 11 });
    const denied = scripted(() => json(completion()));
    await expect(
      generatePiTextAttempt({ ...model, protocol: 'antigravity-cli' }, request, {
        fetch: denied.fetch,
      }),
    ).rejects.toBeInstanceOf(ProtocolCapabilityError);
    for (const extraBody of [
      { max_tokens: 43 },
      { tools: [{ name: 'ungranted' }] },
      { messages: [] },
      { stream: true },
      { model: 'other' },
    ]) {
      await expect(
        generatePiTextAttempt({ ...model, extraBody }, request, { fetch: denied.fetch }),
      ).rejects.toBeInstanceOf(ProtocolCapabilityError);
    }
    expect(denied.calls).toHaveLength(0);
  });

  it('retains timeout and successful JSON-fallback facts when streaming times out', async () => {
    vi.useFakeTimers();
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((record) => {
      records.push(record);
    });
    const fixture = scripted((body, init) =>
      body.stream ? idleResponse(init) : json(completion()),
    );
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 0.025 },
      request,
      { fetch: fixture.fetch, lane: 'background', callId: 'stream-timeout-fallback' },
      () => undefined,
    );
    await fixture.started;
    await vi.advanceTimersByTimeAsync(26);
    expect(await result).toMatchObject({ text: 'fixture answer' });
    expect(fixture.calls.map((call) => call.body.stream)).toEqual([true, false]);
    expect(
      records.map((record) => [record.stream, record.success, record.errorKind, record.callId]),
    ).toEqual([
      [true, false, 'timeout', 'stream-timeout-fallback'],
      [false, true, undefined, 'stream-timeout-fallback'],
    ]);
  });

  it('retains explicit thinking and sampling controls with configured header/TLS precedence', async () => {
    let hasDispatcher = false;
    const fixture = scripted((_body, init) => {
      hasDispatcher = 'dispatcher' in (init ?? {});
      return json(completion());
    });
    await generatePiTextAttempt(
      {
        ...model,
        thinkingKind: 'deepseek-v4',
        defaultTemperature: 0.2,
        defaultTopP: 0.8,
        defaultPresencePenalty: 0.1,
        defaultFrequencyPenalty: 0.3,
        clientUserAgent: 'earlier',
        customHeaders: { 'user-agent': 'explicit-fixture', authorization: 'fixture-auth-override' },
        verifySsl: true,
      },
      { ...request, temperature: 0.6, thinking: { level: 'high' } },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[0].body).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      top_p: 0.8,
      presence_penalty: 0.1,
      frequency_penalty: 0.3,
      max_tokens: 42,
    });
    expect(fixture.calls[0].body.temperature).toBeUndefined();
    expect(fixture.calls[0].headers.get('user-agent')).toBe('explicit-fixture');
    expect(fixture.calls[0].headers.get('authorization') === 'fixture-auth-override').toBe(true);
    expect(hasDispatcher).toBe(true);
    await generatePiTextAttempt(
      { ...model, thinkingKind: 'deepseek-v4' },
      { ...request, thinking: { level: 'off' } },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[1].body.thinking).toEqual({ type: 'disabled' });
    expect(fixture.calls[1].body.reasoning_effort).toBeUndefined();
    expect(fixture.calls[1].headers.get('user-agent')).toBeNull();
    await generatePiTextAttempt(
      { ...model, defaultTemperature: 0.2 },
      { ...request, temperature: 0.6 },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[2].body.temperature).toBe(0.6);
  });

  it('replays native same-name removal/addition order and preserves nested required/union schemas', async () => {
    const old = { type: 'object', properties: { old: { type: 'number' } }, required: ['old'] };
    const replacement = {
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { label: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
          required: ['label'],
        },
      },
      required: ['nested'],
    };
    const context: Context = {
      messages: [
        {
          role: 'system',
          content: 'fixture',
          timestamp: 0,
          toolsAdded: [
            { name: 'replace', description: 'old', parameters: old as never },
            { name: 'retained', description: 'retained', parameters: old as never },
          ],
        },
        { role: 'user', content: 'fixture question', timestamp: 0 },
        {
          role: 'system',
          content: '',
          timestamp: 0,
          toolsRemoved: [{ name: 'replace' }],
          toolsAdded: [{ name: 'replace', description: 'new', parameters: replacement as never }],
        },
      ],
    };
    const fixture = scripted(() => json(completion()));
    await generatePiTextAttempt(model, request, { fetch: fixture.fetch, native: { context } });
    const tools = fixture.calls[0].body.tools as {
      function: { name: string; description: string; parameters: unknown };
    }[];
    expect(tools.map((tool) => tool.function.name)).toEqual(['retained', 'replace']);
    expect(tools[1].function).toMatchObject({ description: 'new', parameters: replacement });
    expect(context.messages[0]).toMatchObject({
      toolsAdded: [{ parameters: old }, { parameters: old }],
    });
  });

  it.each(['current', 'history', 'tool'] as const)(
    'refuses unknown %s image capability before HTTP I/O',
    async (kind) => {
      const fixture = scripted(() => json(completion()));
      const image = {
        type: 'image' as const,
        image: { b64Json: 'aW1hZ2U=', mimeType: 'image/png' },
      };
      const context: Context = {
        messages:
          kind === 'tool'
            ? [
                {
                  role: 'toolResult',
                  toolCallId: 'unknown-image',
                  toolName: 'read_image',
                  isError: false,
                  timestamp: 0,
                  content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
                },
              ]
            : kind === 'history'
              ? [
                  {
                    role: 'user',
                    content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
                    timestamp: 0,
                  },
                ]
              : [],
      };
      await expect(
        generatePiTextAttempt(
          model,
          kind === 'current'
            ? { ...request, messages: [{ role: 'user', content: [image] }] }
            : request,
          { fetch: fixture.fetch, native: { context } },
        ),
      ).rejects.toThrow('native image: model-vision-unverified');
      expect(fixture.calls).toHaveLength(0);
    },
  );

  it.each(['current', 'history', 'tool'] as const)(
    'runs the captured main declaration guard after the last %s image source check',
    async (kind) => {
      const fixture = scripted(() => json(completion()));
      const image = {
        type: 'image' as const,
        image: { b64Json: 'aW1hZ2U=', mimeType: 'image/png' },
      };
      const context: Context = {
        messages:
          kind === 'tool'
            ? [
                {
                  role: 'toolResult',
                  toolCallId: 'owned-image',
                  toolName: 'read_image',
                  isError: false,
                  timestamp: 0,
                  content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
                },
              ]
            : kind === 'history'
              ? [
                  {
                    role: 'user',
                    content: [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }],
                    timestamp: 0,
                  },
                ]
              : [],
      };
      const original = structuredClone(context);
      let current = true;
      const sourceCheck = vi.fn(() => {
        current = false;
      });
      const refusal = new ProtocolCapabilityError('native image: model-vision-declaration-changed');
      const assertImageModelCurrent = vi.fn(() => {
        if (!current) throw refusal;
      });
      await expect(
        generatePiTextAttempt(
          { ...model, vision: true },
          kind === 'current'
            ? { ...request, messages: [{ role: 'user', content: [image] }] }
            : request,
          {
            fetch: fixture.fetch,
            assertImageModelCurrent,
            native: { context, imageSourceChecks: new Set([sourceCheck]) },
          },
        ),
      ).rejects.toBe(refusal);
      expect(sourceCheck).toHaveBeenCalledOnce();
      expect(assertImageModelCurrent).toHaveBeenCalledOnce();
      expect(fixture.calls).toHaveLength(0);
      expect(context).toEqual(original);
    },
  );

  it('refuses unproven current signed provenance and degrades nonvision tool images in-memory without mutating history', async () => {
    const fixture = scripted(() => json(completion()));
    const signed: AssistantMessage = {
      role: 'assistant',
      api: 'closure-gateway',
      provider: model.keyId,
      model: model.modelId,
      content: [
        {
          type: 'thinking',
          thinking: 'current native bytes',
          thinkingSignature: 'current-signature',
        },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 0,
    };
    await expect(
      generatePiTextAttempt(model, request, {
        fetch: fixture.fetch,
        native: { context: { messages: [signed] } },
      }),
    ).rejects.toThrow('exact physical provider provenance');
    expect(fixture.calls).toHaveLength(0);
    expect(signed.content[0]).toMatchObject({
      thinkingSignature: 'current-signature',
      thinking: 'current native bytes',
    });

    const toolMsg = {
      role: 'toolResult' as const,
      toolCallId: 'current-call',
      toolName: 'fixture_tool',
      content: [
        { type: 'text' as const, text: 'tool note' },
        { type: 'image' as const, data: 'aW1hZ2U=', mimeType: 'image/png' },
      ],
      isError: false,
      timestamp: 0,
    };
    const toolSnapshot = structuredClone(toolMsg);
    const nonVisionResult = await generatePiTextAttempt({ ...model, vision: false }, request, {
      fetch: fixture.fetch,
      native: { context: { messages: [{ role: 'user', content: 'hi', timestamp: 0 }, toolMsg] } },
    });
    expect(nonVisionResult.text).toBe('fixture answer');
    expect(fixture.calls).toHaveLength(1);
    const serialized = JSON.stringify(fixture.calls[0].body);
    expect(serialized).toContain('Historical tool image omitted');
    expect(serialized).not.toContain('aW1hZ2U=');
    expect(toolMsg).toEqual(toolSnapshot);
  });

  it('bounds the whole streaming body after useful output without paid replay', async () => {
    vi.useFakeTimers();
    const fixture = scripted(
      (_body, init) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify(chunk({ content: 'useful output' }))}\n\n`,
                ),
              );
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    let signalUseful!: () => void;
    const useful = new Promise<void>((resolve) => {
      signalUseful = resolve;
    });
    const result = generatePiTextAttempt(
      { ...model, timeoutSeconds: 1 },
      request,
      { fetch: fixture.fetch, lane: 'background' },
      () => signalUseful(),
    ).catch((error) => error);
    await useful;
    await vi.advanceTimersByTimeAsync(600_001);
    expect(await result).toMatchObject({
      name: 'StreamInterruptedError',
      accumulatedText: 'useful output',
    });
    expect(fixture.calls).toHaveLength(1);
  });

  it('disables carrier timers on unlimited policy while honoring manual AbortSignal', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fixture = scripted((_body, init) => idleResponse(init));
      const pending = generatePiTextAttempt(
        { ...model, requestTimeoutPolicy: 'unlimited', timeoutSeconds: 1 },
        request,
        { fetch: fixture.fetch, lane: 'background', signal: controller.signal },
      ).catch((error) => error);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(fixture.calls).toHaveLength(1);
      controller.abort(new DOMException('manual cancel', 'AbortError'));
      const err = await pending;
      expect(err).not.toBeInstanceOf(ProtocolTimeoutError);
      expect((err as Error).name).toBe('AbortError');
    } finally {
      vi.useRealTimers();
    }
  });
});
