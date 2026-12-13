import { describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { UnifiedModelTransport, type TurnEvent } from '../src';

function makeGoogleModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-gemini',
    modelId: 'gemini-2.5-pro',
    protocol: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.invalid/v1beta',
    apiKey: 'AIza-synthetic',
    capability: 'text',
    ...overrides,
  };
}

function makeSseResponse(frames: readonly string[]): Response {
  const payload = frames.join('');
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(payload));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Round 14 · Gemini SSE synthetic toolCall ID non-collision', () => {
  it('generates unique per-stream synthetic IDs across consecutive turns when Gemini omits functionCall.id', async () => {
    const fetchMock: typeof globalThis.fetch = vi.fn(async () =>
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"read_chapters","args":{"mode":"list"}}},{"functionCall":{"name":"inspect_plot","args":{"mode":"overview"}}}]},"finishReason":"STOP"}]}\n\n',
      ]),
    ) as unknown as typeof globalThis.fetch;

    const transport = new UnifiedModelTransport({ fetch: fetchMock });

    const turn1Events: TurnEvent[] = [];
    for await (const ev of transport.streamTurn({
      model: makeGoogleModel(),
      messages: [{ role: 'user', content: 'turn 1' }],
    })) {
      turn1Events.push(ev);
    }

    const turn2 = await transport.collectTurn({
      model: makeGoogleModel({ protocol: 'google-vertex', baseUrl: 'https://vertex.invalid/v1' }),
      messages: [{ role: 'user', content: 'turn 2' }],
    });

    const turn1Done = turn1Events.find((e) => e.type === 'done');
    expect(turn1Done?.type).toBe('done');
    if (turn1Done?.type !== 'done') return;

    expect(turn1Done.toolCalls).toHaveLength(2);
    expect(turn2.toolCalls).toHaveLength(2);

    const [t1c0, t1c1] = turn1Done.toolCalls;
    const [t2c0, t2c1] = turn2.toolCalls;

    // Must never collide with bare legacy `google_call_0` / `google_call_1`
    expect(t1c0!.id).toMatch(/^google_call_[a-z0-9_]+_0$/i);
    expect(t1c1!.id).toMatch(/^google_call_[a-z0-9_]+_1$/i);
    expect(t2c0!.id).toMatch(/^google_call_[a-z0-9_]+_0$/i);
    expect(t2c1!.id).toMatch(/^google_call_[a-z0-9_]+_1$/i);

    // Distinct across turns AND within each turn
    const allIds = [t1c0!.id, t1c1!.id, t2c0!.id, t2c1!.id];
    expect(new Set(allIds).size).toBe(4);

    // Streaming tool-call-delta events must emit the exact same synthetic IDs
    const deltaIds = turn1Events
      .filter(
        (e): e is Extract<TurnEvent, { type: 'tool-call-delta' }> => e.type === 'tool-call-delta',
      )
      .map((e) => e.id);
    expect(deltaIds).toEqual([t1c0!.id, t1c1!.id]);
  });

  it('preserves explicit functionCall.id and replaces blank/whitespace-only IDs with unique synthetic IDs', async () => {
    const fetchMock: typeof globalThis.fetch = vi.fn(async () =>
      makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"gc_explicit_42","name":"recall_story","args":{"mode":"search"}}},{"functionCall":{"id":"   ","name":"inspect_world","args":{"mode":"bundle"}}}]},"finishReason":"STOP"}]}\n\n',
      ]),
    ) as unknown as typeof globalThis.fetch;

    const transport = new UnifiedModelTransport({ fetch: fetchMock });
    const res = await transport.collectTurn({
      model: makeGoogleModel(),
      messages: [{ role: 'user', content: 'mixed ids' }],
    });

    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls[0]?.id).toBe('gc_explicit_42');
    expect(res.toolCalls[1]?.id).toMatch(/^google_call_[a-z0-9_]+_1$/i);
  });
});
