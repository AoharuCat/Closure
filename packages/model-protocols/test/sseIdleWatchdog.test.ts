import { describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { ProtocolTimeoutError, classifyGenerationFailure } from '../src/errors';
import {
  DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS,
} from '../src/sseIdleWatchdog';
import { streamBuiltInHttpSse } from '../src/unifiedSseDriver';
import type { TurnEvent, UnifiedTurnRequest } from '../src/unifiedTransport';
import { isPolicyRetryableError, withPolicyStreamRetry } from '../src/withPolicyRetry';

function makeModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-sse-watchdog',
    modelId: 'test-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    apiKey: 'sk-synthetic',
    capability: 'text',
    ...overrides,
  };
}

function makeRequest(model: ResolvedModel, signal?: AbortSignal): UnifiedTurnRequest {
  return {
    model,
    messages: [{ role: 'user', content: 'ping' }],
    ...(signal ? { signal } : {}),
  };
}

async function collectAll(iter: AsyncIterable<TurnEvent>): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const ev of iter) {
    events.push(ev);
  }
  return events;
}

describe('P1-2 HTTP SSE first-byte & inter-chunk idle watchdog', () => {
  it('exports default 180s first-byte and 180s inter-chunk idle timeouts', () => {
    expect(DEFAULT_SSE_FIRST_BYTE_TIMEOUT_MS).toBe(180_000);
    expect(DEFAULT_SSE_CHUNK_IDLE_TIMEOUT_MS).toBe(180_000);
  });

  it('aborts hanging fetchFn on first-byte timeout and throws a retryable ProtocolTimeoutError', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        observedSignal?.addEventListener('abort', () => {
          reject(observedSignal?.reason ?? new DOMException('aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof globalThis.fetch;

    const model = makeModel();
    let caught: unknown;
    try {
      await collectAll(
        streamBuiltInHttpSse({
          protocol: 'openai-compatible',
          request: makeRequest(model),
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          fetchFn,
          attempt: 1,
          downgradedDeveloperRole: false,
          firstByteTimeoutMs: 35,
          chunkIdleTimeoutMs: 200,
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(observedSignal?.aborted).toBe(true);
    expect(caught).toBeInstanceOf(ProtocolTimeoutError);
    expect((caught as Error).message).toContain('first-byte timeout');
    expect(isPolicyRetryableError(caught)).toBe(true);
    expect(classifyGenerationFailure(caught)).toMatchObject({ eligible: true, kind: 'timeout' });
  });

  it('aborts stalled reader.read() on inter-chunk idle timeout and cancels the stream reader', async () => {
    const encoder = new TextEncoder();
    const cancelSpy = vi.fn(async () => {});
    let pullCount = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n'));
          return;
        }
        return new Promise<void>(() => {});
      },
      cancel: cancelSpy,
    });

    let observedSignal: AbortSignal | undefined;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof globalThis.fetch;

    const received: TurnEvent[] = [];
    let caught: unknown;
    try {
      for await (const ev of streamBuiltInHttpSse({
        protocol: 'openai-compatible',
        request: makeRequest(makeModel()),
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        fetchFn,
        attempt: 1,
        downgradedDeveloperRole: false,
        firstByteTimeoutMs: 200,
        chunkIdleTimeoutMs: 40,
      })) {
        received.push(ev);
      }
    } catch (err) {
      caught = err;
    }

    expect(received.some((e) => e.type === 'text-delta' && e.delta === 'Hel')).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(cancelSpy).toHaveBeenCalled();
    expect(caught).toBeInstanceOf(ProtocolTimeoutError);
    expect((caught as Error).message).toContain('idle timeout');
    expect(isPolicyRetryableError(caught)).toBe(true);
  });

  it('preserves external AbortSignal as AbortError without misclassifying it as ProtocolTimeoutError', async () => {
    const external = new AbortController();
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof globalThis.fetch;

    setTimeout(() => external.abort(new DOMException('User clicked stop', 'AbortError')), 15);

    let caught: unknown;
    try {
      await collectAll(
        streamBuiltInHttpSse({
          protocol: 'openai-compatible',
          request: makeRequest(makeModel(), external.signal),
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          fetchFn,
          attempt: 1,
          downgradedDeveloperRole: false,
          firstByteTimeoutMs: 500,
          chunkIdleTimeoutMs: 500,
        }),
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).not.toBeInstanceOf(ProtocolTimeoutError);
    expect((caught as Error)?.name).toBe('AbortError');
    expect(classifyGenerationFailure(caught)).toMatchObject({ eligible: false, kind: 'abort' });
  });

  it('retries cleanly via withPolicyStreamRetry after a first-byte timeout and succeeds on attempt 2', async () => {
    const encoder = new TextEncoder();
    let calls = 0;
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('aborted', 'AbortError'));
          });
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      });
      return Promise.resolve(
        new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      );
    }) as unknown as typeof globalThis.fetch;

    const retryEvents: string[] = [];
    const model = makeModel();
    const events = await collectAll(
      withPolicyStreamRetry(
        (ctx) =>
          streamBuiltInHttpSse({
            protocol: 'openai-compatible',
            request: makeRequest(model),
            messages: [{ role: 'user', content: 'hi' }],
            tools: [],
            fetchFn,
            attempt: ctx.attempt,
            downgradedDeveloperRole: false,
            firstByteTimeoutMs: 30,
            chunkIdleTimeoutMs: 100,
          }),
        {
          idempotent: true,
          delaysMs: [5],
          maxAttempts: 2,
          onRetry(info) {
            retryEvents.push(info.reasonCode);
          },
        },
        { countsAsChunk: (ev) => ev.type !== 'start' },
      ),
    );

    expect(calls).toBe(2);
    expect(retryEvents).toEqual(['network-timeout']);
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      type: 'done',
      text: 'Recovered',
    });
  });
});
