import { describe, expect, it, vi } from 'vitest';
import type { ModelConfig, ResolvedModel, TextGenerationRequest } from '@closure/shared-contracts';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';

vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));

const request: TextGenerationRequest = {
  model: 'fixture-model',
  messages: [{ role: 'user', content: 'fixture question' }],
  maxTokens: 42,
};
const keyless = (overrides: Partial<ResolvedModel>): ResolvedModel => ({
  keyId: 'fixture-key',
  modelId: 'fixture-model',
  protocol: 'openai-compatible',
  baseUrl: 'http://192.168.10.20:8080',
  apiKey: '',
  capability: 'text',
  ...overrides,
});

function scripted() {
  const calls: { url: string; headers: Headers }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    const body = url.includes('/messages')
      ? {
          id: 'fixture-response',
          type: 'message',
          role: 'assistant',
          model: 'fixture-model',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 3 },
        }
      : {
          id: 'fixture-response',
          model: 'fixture-model',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
        };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch, calls };
}

describe('pi text carrier keyless local admission', () => {
  it.each([
    ['localService LAN openai-compatible', keyless({ localService: true })],
    [
      'localService LAN anthropic-compatible',
      keyless({ localService: true, protocol: 'anthropic-compatible' }),
    ],
    ['loopback without localService', keyless({ baseUrl: 'http://127.0.0.1:11434' })],
  ])('admits keyless %s without sending the sentinel', async (_label, resolved) => {
    const fixture = scripted();
    const response = await generatePiTextAttempt(resolved, request, { fetch: fixture.fetch });
    expect(response.text).toBe('ok');
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0].url.startsWith(resolved.baseUrl)).toBe(true);
    expect(fixture.calls[0].headers.get('authorization')).toBeNull();
    expect(fixture.calls[0].headers.get('x-api-key')).toBeNull();
  });

  it('still rejects a keyless cloud endpoint before transport', async () => {
    const fixture = scripted();
    await expect(
      generatePiTextAttempt(keyless({ baseUrl: 'https://api.example.invalid' }), request, {
        fetch: fixture.fetch,
      }),
    ).rejects.toThrow(/No API key/);
    expect(fixture.calls).toHaveLength(0);
  });
});

describe('resolveModel localService projection', () => {
  const key = (id: string, extra: Record<string, unknown>) => ({
    id,
    name: id,
    protocol: 'openai-compatible',
    baseUrl: 'http://192.168.10.20:8080',
    apiKey: '',
    models: [{ id: 'fixture-model', capability: 'text', enabled: true }],
    ...extra,
  });
  const config = {
    keys: [
      key('lan-local', { localService: true }),
      key('cloud', { baseUrl: 'https://api.example.invalid', apiKey: 'cloud-secret' }),
    ],
  } as unknown as ModelConfig;

  it('carries localService only for declared local keys and still refuses keyless cloud', () => {
    expect(resolveModel({ keyId: 'lan-local', modelId: 'fixture-model' }, config)).toMatchObject({
      apiKey: '',
      localService: true,
    });
    const cloud = resolveModel({ keyId: 'cloud', modelId: 'fixture-model' }, config);
    expect('localService' in cloud).toBe(false);
    const keylessCloud = {
      keys: [key('cloud', { baseUrl: 'https://api.example.invalid' })],
    } as unknown as ModelConfig;
    expect(() => resolveModel({ keyId: 'cloud', modelId: 'fixture-model' }, keylessCloud)).toThrow(
      /missing its apiKey/,
    );
  });
});
