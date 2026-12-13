import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { stream as streamGoogle } from '@earendil-works/pi-ai/api/google-generative-ai';
import { stream as streamVertex } from '@earendil-works/pi-ai/api/google-vertex';
import type { Model } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';

afterEach(() => vi.unstubAllGlobals());
const model = <T extends 'google-generative-ai' | 'google-vertex'>(api: T): Model<T> => ({
  id: 'TEST-gemini',
  name: 'TEST',
  api,
  provider: api,
  baseUrl: 'https://TEST.invalid/v1',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
});
const wire = {
  responseId: 'TEST-response',
  candidates: [
    {
      content: {
        role: 'model',
        parts: [
          { text: 'First', thoughtSignature: 'TEST-signature-one' },
          { text: 'Second', thoughtSignature: 'TEST-signature-two' },
          { text: 'Think first', thought: true, thoughtSignature: 'TEST-thought-one' },
          { text: 'Think next', thought: true, thoughtSignature: 'TEST-thought-two' },
          {
            functionCall: { id: 'TEST-call', name: 'read', args: { path: 'TEST' } },
            thoughtSignature: 'TEST-tool-signature',
          },
        ],
      },
      finishReason: 'STOP',
    },
  ],
  usageMetadata: {
    promptTokenCount: 5,
    cachedContentTokenCount: 2,
    candidatesTokenCount: 4,
    thoughtsTokenCount: 3,
    totalTokenCount: 12,
  },
};
const prompt = () =>
  normalizeContext({ messages: [{ role: 'user', content: 'TEST-prompt', timestamp: 0 }] });

it.each(['google-generative-ai', 'google-vertex'] as const)(
  '%s uses local JSON transport, real observer/mapping and distinct signed block boundaries',
  async (api) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('ambient transport forbidden');
      }),
    );
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    const transport: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(JSON.stringify(wire), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const observed: unknown[] = [];
    const common = {
      fetch: transport,
      maxRetries: 0,
      responseMode: 'json' as const,
      env: {},
      maxTokens: 77,
      identity: { userAgent: { custom: 'Closure-test' }, attribution: null },
      onPayload: (payload: unknown) => {
        const value = payload as { config: Record<string, unknown> };
        value.config.temperature = 0.25;
        return value;
      },
      onProviderStreamEvent: (event: unknown) => {
        observed.push(event);
      },
    };
    const events =
      api === 'google-generative-ai'
        ? streamGoogle(model(api), prompt(), { ...common, apiKey: 'TEST-local-key' })
        : streamVertex(model(api), prompt(), {
            ...common,
            accessToken: 'TEST-selected-access',
            project: 'TEST-project',
            location: 'TEST-location',
          });
    const result = await events.result();
    expect(result.stopReason, result.errorMessage).toBe('toolUse');
    expect(calls).toHaveLength(1);
    expect(observed).toHaveLength(1);
    expect(calls[0].url).toContain(':generateContent');
    expect(calls[0].url).not.toContain('streamGenerateContent');
    expect(calls[0].body).toMatchObject({
      generationConfig: { maxOutputTokens: 77, temperature: 0.25 },
    });
    if (api === 'google-vertex')
      expect(calls[0].headers.get('authorization')).toBe('Bearer TEST-selected-access');
    expect(result.content.filter((p) => p.type === 'text')).toEqual([
      { type: 'text', text: 'First', textSignature: 'TEST-signature-one' },
      { type: 'text', text: 'Second', textSignature: 'TEST-signature-two' },
    ]);
    expect(result.content.filter((p) => p.type === 'thinking')).toEqual([
      { type: 'thinking', thinking: 'Think first', thinkingSignature: 'TEST-thought-one' },
      { type: 'thinking', thinking: 'Think next', thinkingSignature: 'TEST-thought-two' },
    ]);
    expect(result.content.find((p) => p.type === 'toolCall')).toMatchObject({
      id: 'TEST-call',
      name: 'read',
      thoughtSignature: 'TEST-tool-signature',
    });
    expect(result.usage).toMatchObject({ input: 3, output: 7, cacheRead: 2, totalTokens: 12 });
  },
);

it('retains genuine SDK SSE when JSON mode is absent', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('ambient transport forbidden');
    }),
  );
  let url = '';
  const result = await streamGoogle(model('google-generative-ai'), prompt(), {
    apiKey: 'TEST-local-key',
    maxRetries: 0,
    fetch: async (input) => {
      url = String(input);
      return new Response('data: ' + JSON.stringify(wire) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  }).result();
  expect(result.stopReason, result.errorMessage).toBe('toolUse');
  expect(url).toContain(':streamGenerateContent');
});

it.each([402, 403, 429])(
  'zero retries means one SDK request on HTTP %s, with no ambient dispatch',
  async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('ambient transport forbidden');
      }),
    );
    const transport = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: status, message: 'TEST-refused' } }), {
          status,
        }),
    );
    const result = await streamVertex(model('google-vertex'), prompt(), {
      accessToken: 'TEST-selected-access',
      project: 'TEST-project',
      location: 'TEST-location',
      env: {},
      fetch: transport,
      maxRetries: 0,
      responseMode: 'json',
    }).result();
    expect(result.stopReason).toBe('error');
    expect(transport, result.errorMessage).toHaveBeenCalledTimes(1);
  },
);

it('selected Vertex auth refuses missing explicit project/location before transport instead of consulting ADC', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('ambient transport forbidden');
    }),
  );
  const transport = vi.fn(async () => new Response(JSON.stringify(wire)));
  const result = await streamVertex(model('google-vertex'), prompt(), {
    accessToken: 'TEST-selected-access',
    env: {},
    fetch: transport,
  }).result();
  expect(result.stopReason).toBe('error');
  expect(transport).not.toHaveBeenCalled();
});

it('the shipped SDK CJS entry uses the same request-local transport', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('ambient transport forbidden');
    }),
  );
  const require = createRequire(import.meta.url);
  const fromPi = createRequire(
    import.meta.resolve('@earendil-works/pi-ai/api/google-generative-ai'),
  );
  const { GoogleGenAI } = fromPi('@google/genai') as {
    GoogleGenAI: new (options: {
      apiKey: string;
      httpOptions: { fetch: typeof fetch; retryOptions: { attempts: number } };
    }) => {
      models: {
        generateContent(input: {
          model: string;
          contents: string;
        }): Promise<{ responseId?: string }>;
      };
    };
  };
  const transport = vi.fn(
    async () =>
      new Response(JSON.stringify(wire), { headers: { 'content-type': 'application/json' } }),
  );
  const client = new GoogleGenAI({
    apiKey: 'TEST-local-key',
    httpOptions: { fetch: transport, retryOptions: { attempts: 1 } },
  });
  const result = await client.models.generateContent({
    model: 'TEST-model',
    contents: 'TEST-prompt',
  });
  expect(result.responseId).toBe('TEST-response');
  expect(transport).toHaveBeenCalledTimes(1);
});
