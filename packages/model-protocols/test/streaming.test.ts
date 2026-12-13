import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import {
  ProtocolContextOverflowError,
  ProtocolHttpError,
  ProtocolTimeoutError,
  StreamInterruptedError,
} from '../src';
import type { GenerationDelta } from '../src';
import { postSse } from '../src/http';
import type { SseEvent } from '../src/http';
import { withRetry } from '../src/retry';
import {
  DEFAULT_TRANSIENT_MAX_ATTEMPTS,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
} from '../src/withPolicyRetry';

// Dogfood T1 Stage 0 — streaming + D2 resilience (design §1 / implement.md S0):
// postSse framing, dual-protocol delta mapping, retry-window split, first-event
// timeout, maxTokens guardrail + its compat degradations, and the streaming→
// non-streaming fallback.

const ORIGINAL_FETCH = globalThis.fetch;

type CapturedCall = { url: string; init?: RequestInit };
type Responder = (call: CapturedCall) => Response;

function anthropicModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'claude-3-5-sonnet-latest',
    protocol: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

function openaiModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'gpt-4o',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.openai.com',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

/** Mock fetch with a per-call responder queue (last responder repeats). */
function queuedFetch(captured: CapturedCall[], responders: Responder[]) {
  let call = 0;
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const entry = { url: String(input), init };
    captured.push(entry);
    const responder = responders[Math.min(call, responders.length - 1)];
    call += 1;
    return responder(entry);
  });
}

/**
 * SSE-shaped Response. Chunks are enqueued one per pull (each read() drains a
 * single chunk, so cross-chunk framing is exercised; pull-based enqueue is
 * also what makes `error` deliverable AFTER the chunks — erroring from start()
 * would discard the queued chunks). `hang` leaves the stream open forever
 * (dead-gateway simulation, observable only via its signal). When `signal`
 * aborts, the body errors with the abort reason — mirroring undici.
 */
function sseResponse(
  chunks: string[],
  opts: { error?: Error; hang?: boolean } = {},
  signal?: AbortSignal | null,
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => controller.error(signal?.reason ?? new TypeError('fetch failed'));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    },
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
        return;
      }
      if (opts.error) {
        controller.error(opts.error);
        return;
      }
      if (!opts.hang) controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A 200 JSON response whose body never arrives — only `signal`'s abort ends
 * it. Simulates the bounded non-streaming fallback sitting in flight while
 * the user cancels (CR-33).
 */
function hangingJsonResponse(signal?: AbortSignal | null): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => controller.error(signal?.reason ?? new TypeError('fetch failed'));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      // never enqueues, never closes — pending forever
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
}

function errorBody(message: string): unknown {
  return { error: { message, type: 'invalid_request_error' } };
}

// ── postSse framing ──

describe('postSse (SSE framing)', () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  async function collectEvents(chunks: string[]): Promise<SseEvent[]> {
    const events: SseEvent[] = [];
    globalThis.fetch = vi.fn(async () => sseResponse(chunks));
    await postSse({
      url: 'https://x.test/sse',
      body: {},
      onEvent: (e) => {
        events.push(e);
      },
    });
    return events;
  }

  it('reassembles data lines split across chunk boundaries', async () => {
    const events = await collectEvents(['data: {"a":', '1}\n\n', 'data: {"b', '":2}\n', '\n']);
    expect(events).toEqual([{ data: '{"a":1}' }, { data: '{"b":2}' }]);
  });

  it('joins multi-line data with newline and captures the event field', async () => {
    const events = await collectEvents(['event: message_start\ndata: line1\n', 'data: line2\n\n']);
    expect(events).toEqual([{ event: 'message_start', data: 'line1\nline2' }]);
  });

  it('ignores comments and frames without data lines', async () => {
    const events = await collectEvents([': keepalive\n\n', 'event: ping\n\n', 'data: x\n\n']);
    expect(events).toEqual([{ data: 'x' }]);
  });

  it('handles CRLF and lone CR terminators', async () => {
    const events = await collectEvents(['data: a\r\n\r\ndata: b\r\ndata: c\r\n\r\n']);
    expect(events).toEqual([{ data: 'a' }, { data: 'b\nc' }]);
  });

  it('normalizes non-2xx to ProtocolHttpError with the provider message', async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse(errorBody('bad key'), 401));
    await expect(
      postSse({ url: 'https://x.test/sse', body: {}, onEvent: () => {} }),
    ).rejects.toMatchObject({
      name: 'ProtocolHttpError',
      status: 401,
      message: 'bad key',
    });
  });

  it('propagates abort as AbortError, never as ProtocolHttpError', async () => {
    const controller = new AbortController();
    globalThis.fetch = vi.fn(async (_input, init) =>
      sseResponse(['data: partial\n\n'], { hang: true }, init?.signal),
    );
    const promise = postSse({
      url: 'https://x.test/sse',
      body: {},
      signal: controller.signal,
      onEvent: () => {},
    });
    setTimeout(() => controller.abort(), 10);
    const err = await promise.then(
      () => {
        throw new Error('expected rejection');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('AbortError');
    expect(err).not.toBeInstanceOf(ProtocolHttpError);
  });

  // CR-T1-003: message_stop received but the connection never closes
  // (keep-alive) — the read loop must stop gracefully once onEvent says stop.
  it("resolves when onEvent returns 'stop' even on a never-closing stream", async () => {
    const events: SseEvent[] = [];
    globalThis.fetch = vi.fn(async (_input, init) =>
      sseResponse(['data: terminal\n\n', ': keepalive\n\n'], { hang: true }, init?.signal),
    );
    await postSse({
      url: 'https://x.test/sse',
      body: {},
      onEvent: (e) => {
        events.push(e);
        return 'stop';
      },
    });
    expect(events).toEqual([{ data: 'terminal' }]);
  });

  it("does not dispatch frames buffered after the 'stop' frame in the same chunk", async () => {
    const events: SseEvent[] = [];
    // Both frames arrive in ONE chunk — the framer must not dispatch 'b' after
    // the callback stopped on 'a'.
    globalThis.fetch = vi.fn(async () => sseResponse(['data: a\n\ndata: b\n\n']));
    await postSse({
      url: 'https://x.test/sse',
      body: {},
      onEvent: (e) => {
        events.push(e);
        return e.data === 'a' ? 'stop' : undefined;
      },
    });
    expect(events).toEqual([{ data: 'a' }]);
  });
});

// ── Anthropic streaming path ──

function anthEvent(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

const ANTHROPIC_HAPPY = [
  anthEvent('message_start', { message: { usage: { input_tokens: 11 } } }),
  anthEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  anthEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '你' } }),
  anthEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '好' } }),
  anthEvent('content_block_stop', { index: 0 }),
  anthEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
  anthEvent('message_stop'),
];

// ── OpenAI-compatible streaming path ──

function openaiChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'gpt-4o',
    ...payload,
  })}\n\n`;
}

const OPENAI_DONE = 'data: [DONE]\n\n';

// ── maxTokens guardrail (non-streaming generateText) ──

// ── retry.ts defaults (D2) ──

describe('withRetry defaults (unified 7-step transient backoff)', () => {
  it('retries retryable failures across the unified 7-step backoff schedule by default', async () => {
    let calls = 0;
    const delays: number[] = [];
    const fn = vi.fn(async () => {
      calls += 1;
      throw new ProtocolHttpError('overloaded', 503, undefined);
    });
    await expect(
      withRetry(fn, {
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(calls).toBe(DEFAULT_TRANSIENT_MAX_ATTEMPTS);
    expect(delays).toEqual([...DEFAULT_TRANSIENT_RETRY_DELAYS_MS]);
  });

  it('respects explicit maxAttempts override (e.g. fail-fast 2 attempts)', async () => {
    let calls = 0;
    const fn = vi.fn(async () => {
      calls += 1;
      throw new ProtocolHttpError('overloaded', 503, undefined);
    });
    await expect(withRetry(fn, { maxAttempts: 2, sleep: async () => {} })).rejects.toMatchObject({
      status: 503,
    });
    expect(calls).toBe(2);
  });

  it('does not retry non-retryable failures', async () => {
    let calls = 0;
    const fn = vi.fn(async () => {
      calls += 1;
      throw new ProtocolHttpError('bad key', 401, undefined);
    });
    await expect(withRetry(fn)).rejects.toMatchObject({ status: 401 });
    expect(calls).toBe(1);
  });
});

// ── Dispatch-lane windows (dogfood R2 #7) ──
//
// Background lanes (child agents / chapter chains on top-spec thinking) get a
// 240s first-event window + EXACTLY ONE bounded non-streaming fallback
// (600s cap) after both streaming attempts time out; interactive lanes
// (absent lane, or explicit 'dialogue') keep the T1 D2 red line verbatim —
// timeout throws, never degrades (#50 would come right back).

// ── Instrumentation log hygiene (dogfood R2 CR-36) ──
//
// The failure-path warn used to dump the FULL request body (system + every
// message + tool schemas, untruncated) on every retry; the per-request info
// logs were production-always-on and carried the endpoint baseUrl. Now: the
// warn's request dump is bounded (2000-char fields, first 2 messages + an
// omitted marker, tool names only), the info logs sit behind
// ORISON_PROTOCOL_DEBUG, and endpoint domains never enter a log line.
