import { describe, expect, it } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';

describe('native Kimi request output cap field', () => {
  it.each([
    { requested: undefined, expected: 32768 },
    { requested: 500000, expected: 500000 },
  ])('preserves cap $expected on the actual Pi wire', async ({ requested, expected }) => {
    const model: ResolvedModel = {
      keyId: 'synthetic-cap-key',
      modelId: 'kimi-k3',
      protocol: 'openai-compatible',
      baseUrl: 'https://scripted.invalid',
      apiKey: 'synthetic-fixture-key',
      capability: 'text',
      thinkingKind: 'kimi-k3',
      limits: { contextWindow: 2097152, maxOutputTokens: 524288 },
    };
    const bodies: Record<string, unknown>[] = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'fixture-cap',
          model: 'kimi-k3',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'fixture' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    };
    const result = await generatePiTextAttempt(
      model,
      {
        model: model.modelId,
        messages: [{ role: 'user', content: 'fixture' }],
        thinking: { level: 'high' },
        ...(requested === undefined ? {} : { maxTokens: requested }),
      },
      { fetch },
    );
    expect(result.text).toBe('fixture');
    expect(bodies).toHaveLength(1);
    expect(bodies[0].max_completion_tokens).toBe(expected);
    expect(bodies[0]).not.toHaveProperty('max_tokens');
  });
});
