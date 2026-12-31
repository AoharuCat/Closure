import { once } from 'node:events';
import { createConnection } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { stream as streamGoogle } from '@earendil-works/pi-ai/api/google-generative-ai';
import { stream as streamVertex } from '@earendil-works/pi-ai/api/google-vertex';
import { stream as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { AssistantMessage, Model, OpenAIChatGPTAttempt } from '@earendil-works/pi-ai';

afterEach(() => vi.unstubAllGlobals());

const makeModel = <T extends 'google-generative-ai' | 'google-vertex' | 'anthropic-messages'>(
  api: T,
): Model<T> => ({
  id: 'TEST-d4-model',
  name: 'TEST D4',
  api,
  provider: api,
  baseUrl: 'https://TEST.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
});
const signedText = Buffer.from('TEST-d4-text-signature').toString('base64');
const signedThinking = Buffer.from('TEST-d4-thinking-signature').toString('base64');
const parts = [
  { text: 'signed text', thoughtSignature: signedText },
  { text: 'unsigned text' },
  { text: ' continuation' },
  { text: 'signed again', thoughtSignature: signedText },
  { text: 'signed thinking', thought: true, thoughtSignature: signedThinking },
  { text: 'unsigned thinking', thought: true },
  { text: 'thinking signed again', thought: true, thoughtSignature: signedThinking },
];
const googleWire = {
  responseId: 'TEST-d4-response',
  candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, totalTokenCount: 12 },
};

it.each([
  ['google-generative-ai', 'json'],
  ['google-generative-ai', 'sse'],
  ['google-vertex', 'json'],
  ['google-vertex', 'sse'],
] as const)(
  'CR11 %s %s keeps signed-to-unsigned text/thinking boundaries through cold JSON and real SDK request serialization',
  async (api, mode) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('ambient transport forbidden');
      }),
    );
    const bodies: { contents: { role: string; parts: Record<string, unknown>[] }[] }[] = [];
    const transport: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return mode === 'json'
        ? new Response(JSON.stringify(googleWire), {
            headers: { 'content-type': 'application/json' },
          })
        : new Response('data: ' + JSON.stringify(googleWire) + '\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
    };
    const context = normalizeContext({
      messages: [{ role: 'user', content: 'TEST first request', timestamp: 0 }],
    });
    const options = {
      fetch: transport,
      maxRetries: 0,
      env: {},
      responseMode: mode === 'json' ? ('json' as const) : undefined,
    };
    const first =
      api === 'google-vertex'
        ? await streamVertex(makeModel(api), context, {
            ...options,
            accessToken: 'TEST-selected-token',
            project: 'TEST-project',
            location: 'TEST-location',
          }).result()
        : await streamGoogle(makeModel(api), context, {
            ...options,
            apiKey: 'TEST-local-key',
          }).result();
    expect(first.stopReason, first.errorMessage).toBe('stop');
    expect(
      first.content
        .filter((block) => block.type === 'text')
        .map((block) => [block.text, block.textSignature]),
    ).toEqual([
      ['signed text', signedText],
      ['unsigned text continuation', undefined],
      ['signed again', signedText],
    ]);
    expect(
      first.content
        .filter((block) => block.type === 'thinking')
        .map((block) => [block.thinking, block.thinkingSignature]),
    ).toEqual([
      ['signed thinking', signedThinking],
      ['unsigned thinking', undefined],
      ['thinking signed again', signedThinking],
    ]);
    const cold: AssistantMessage = JSON.parse(JSON.stringify(first));
    const next = normalizeContext({
      messages: [
        ...context.messages,
        cold,
        { role: 'user', content: 'TEST continuation', timestamp: 1 },
      ],
    });
    const second =
      api === 'google-vertex'
        ? await streamVertex(makeModel(api), next, {
            ...options,
            accessToken: 'TEST-selected-token',
            project: 'TEST-project',
            location: 'TEST-location',
          }).result()
        : await streamGoogle(makeModel(api), next, {
            ...options,
            apiKey: 'TEST-local-key',
          }).result();
    expect(second.stopReason, second.errorMessage).toBe('stop');
    expect(bodies).toHaveLength(2);
    expect(bodies[1].contents.find((content) => content.role === 'model')?.parts).toEqual([
      { text: 'signed text', thoughtSignature: signedText },
      { text: 'unsigned text continuation' },
      { text: 'signed again', thoughtSignature: signedText },
      { text: 'signed thinking', thought: true, thoughtSignature: signedThinking },
      { text: 'unsigned thinking', thought: true },
      { text: 'thinking signed again', thought: true, thoughtSignature: signedThinking },
    ]);
  },
);

const anthropicWire = (stopReason: unknown) => ({
  id: 'TEST-d4-message',
  type: 'message',
  role: 'assistant',
  model: 'TEST-d4-model',
  content: [
    { type: 'text', text: 'TEST partial response' },
    { type: 'tool_use', id: 'TEST-d4-tool', name: 'owned_tool', input: { value: 'TEST' } },
  ],
  ...(stopReason === undefined ? {} : { stop_reason: stopReason }),
  usage: { input_tokens: 5, output_tokens: 7 },
});

it.each([
  ['absent', undefined],
  ['null', null],
  ['number', 0],
  ['boolean', false],
  ['object', {}],
  ['array', []],
  ['empty string', ''],
  ['nonterminal string', 'pending'],
])(
  'CR13 Anthropic JSON with %s stop_reason refuses completion and exposes zero tool/content effects',
  async (_label, stopReason) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('ambient transport forbidden');
      }),
    );
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).stream).toBe(false);
      return new Response(JSON.stringify(anthropicWire(stopReason)), {
        headers: { 'content-type': 'application/json' },
      });
    });
    const providerEvents: unknown[] = [];
    const events = streamAnthropic(
      makeModel('anthropic-messages'),
      normalizeContext({ messages: [{ role: 'user', content: 'TEST', timestamp: 0 }] }),
      {
        apiKey: 'TEST-local-key',
        fetch: request,
        responseMode: 'json',
        maxRetries: 0,
        env: {},
        onProviderStreamEvent: (event) => {
          providerEvents.push(event);
        },
      },
    );
    const kinds: string[] = [];
    let effects = 0;
    for await (const event of events) {
      kinds.push(event.type);
      if (event.type === 'toolcall_end') effects++;
    }
    const result = await events.result();
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe('error');
    expect(result.content).toEqual([]);
    expect(providerEvents).toEqual([]);
    expect(effects).toBe(0);
    expect(kinds).toEqual(['start', 'error']);
  },
);

it('CR13 Anthropic JSON with actual terminal tool_use retains the valid tool result', async () => {
  const events = streamAnthropic(
    makeModel('anthropic-messages'),
    normalizeContext({ messages: [{ role: 'user', content: 'TEST', timestamp: 0 }] }),
    {
      apiKey: 'TEST-local-key',
      fetch: async () =>
        new Response(JSON.stringify(anthropicWire('tool_use')), {
          headers: { 'content-type': 'application/json' },
        }),
      responseMode: 'json',
      maxRetries: 0,
      env: {},
    },
  );
  let effects = 0;
  for await (const event of events) if (event.type === 'toolcall_end') effects++;
  expect(effects).toBe(1);
  expect((await events.result()).stopReason).toBe('toolUse');
});

async function within<T>(pending: Promise<T>, limit = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('TEST operation did not settle after caller cancellation')),
          limit,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

it.each(['onAttempt', 'onIssuedClient'] as const)(
  'CR14 caller abort settles indefinitely pending %s and closes the loopback listener and connection',
  async (hook) => {
    const controller = new AbortController();
    let attempt!: OpenAIChatGPTAttempt;
    let entered!: () => void;
    const hookEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const never = () => new Promise<void>(() => {});
    const transport = vi.fn(async () => {
      throw new Error('token exchange forbidden before hooks settle');
    });
    const prompt = vi.fn(async () => {
      throw new Error('manual fallback forbidden');
    });
    const notify = vi.fn(async (event: { type: string; url?: string }) => {
      if (event.type !== 'auth_url') return;
      const auth = new URL(event.url!);
      const callback = new URL(attempt.redirectUri);
      callback.search = new URLSearchParams({
        state: auth.searchParams.get('state')!,
        code: 'TEST-code',
        client_id: 'TEST-issued-client',
      }).toString();
      expect((await fetch(callback)).status).toBe(200);
    });
    const login = openaiProvider().auth.oauth!.login(
      { signal: controller.signal, prompt, notify },
      {
        getDeviceId: () => '16cd8191-735c-400b-8e37-c672687d0a14',
        openaiChatGPT: {
          fetch: transport,
          onAttempt: (value) => {
            attempt = value;
            if (hook === 'onAttempt') {
              entered();
              return never();
            }
            return Promise.resolve();
          },
          onIssuedClient: () => {
            entered();
            return never();
          },
        },
      },
    );
    const outcome = login.then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    let socket: ReturnType<typeof createConnection> | undefined;
    try {
      await within(hookEntered);
      const address = new URL(attempt.redirectUri);
      socket = createConnection({ host: address.hostname, port: Number(address.port) });
      await within(once(socket, 'connect'));
      const activeSocket = socket;
      const closed = activeSocket.destroyed
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const onError = (error: NodeJS.ErrnoException) => {
              if (
                error.code === 'ECONNRESET' ||
                error.code === 'EPIPE' ||
                error.code === 'ECONNABORTED'
              ) {
                return;
              }
              activeSocket.off('close', onClose);
              reject(error);
            };
            const onClose = () => {
              activeSocket.off('error', onError);
              resolve();
            };
            activeSocket.on('error', onError);
            activeSocket.once('close', onClose);
          });
      controller.abort();
      expect((await within(outcome)).error).toMatchObject({
        name: 'AbortError',
        code: 'openai-oauth-cancelled',
      });
      await within(closed);
      await expect(
        fetch(attempt.redirectUri, { signal: AbortSignal.timeout(1000) }),
      ).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
      if (hook === 'onAttempt') expect(notify).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      socket?.destroy();
    }
  },
);
