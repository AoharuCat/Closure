import { afterEach, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import type { ModelConfig } from '@closure/shared-contracts';
import { setGenerationUsageSink } from '@closure/model-protocols';

const fixture = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: (identity: { custom?: string }) => identity.custom,
}));
vi.mock('../../main/ipc/agentImageParts', () => ({
  resolveImageParts: async (messages: unknown) => messages,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedHostContextOneShot: vi.fn(() => {
    throw new Error('Physical transport must not recursively enter native host');
  }),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  createGatewayModels,
  mapTranscriptToWire,
  resolveAssignmentProviderId,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { _resetBreakerForTest } from '@closure/shell-core/ipc/circuitBreaker';

function configured(streamingDisabled = false): void {
  fixture.config = {
    keys: [
      {
        id: 'primary',
        name: 'fixture primary',
        protocol: 'openai-compatible',
        baseUrl: 'https://primary.scripted.invalid',
        apiKey: 'synthetic-primary',
        streamingDisabled,
        models: [{ id: 'first-model', capability: 'text', enabled: true }],
      },
      {
        id: 'secondary',
        name: 'fixture secondary',
        protocol: 'openai-compatible',
        baseUrl: 'https://secondary.scripted.invalid',
        apiKey: 'synthetic-secondary',
        models: [{ id: 'second-model', capability: 'text', enabled: true }],
      },
    ],
  } as ModelConfig;
}
function response(model: string): Response {
  return new Response(
    JSON.stringify({
      id: 'fixture-response',
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'physical Pi answer',
            reasoning_content: 'physical Pi reasoning',
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
    }),
    { headers: { 'content-type': 'application/json' } },
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  _resetBreakerForTest();
  setGenerationUsageSink(undefined);
});

it('default native Models dispatch reaches installed Pi JSON with frozen assignment cap', async () => {
  configured();
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    return response(String(body.model));
  });
  const handle = createGatewayModels();
  const providerId = resolveAssignmentProviderId('primary', false, undefined, 13, {
    responseMode: 'json',
  });
  handle.ensureModel({ keyId: 'primary', modelId: 'first-model', providerId });
  handle.setProviderOutputCap(providerId, 13);
  handle.setProviderGeneration(providerId, { responseMode: 'json' });
  const model = handle.models.getModel(providerId, 'first-model')!;
  const terminal = await handle.models.completeSimple(
    model,
    { messages: [{ role: 'user', content: 'fixture question', timestamp: 0 }] },
    { maxTokens: 29 },
  );
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ stream: false, model: 'first-model', max_tokens: 13 });
  expect(terminal).toMatchObject({
    api: 'openai-completions',
    provider: 'primary',
    model: 'first-model',
    content: [
      { type: 'thinking', thinking: 'physical Pi reasoning' },
      { type: 'text', text: 'physical Pi answer' },
    ],
  });
});

it('retains shell fallback order, credentials and cap without provider internal retries', async () => {
  configured();
  const observed: { host: string; keyMatches: boolean; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', async (input: unknown, init: RequestInit) => {
    const host = new URL(String(input)).hostname;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    const headers = new Headers(init.headers);
    observed.push({
      host,
      keyMatches:
        headers.get('authorization') ===
        `Bearer synthetic-${host.startsWith('primary') ? 'primary' : 'secondary'}`,
      body,
    });
    return host.startsWith('primary')
      ? new Response(JSON.stringify({ error: { message: 'fixture unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        })
      : response(String(body.model));
  });
  const handle = createGatewayModels();
  const fallbacks = [{ ref: { keyId: 'secondary', modelId: 'second-model' } }];
  const providerId = resolveAssignmentProviderId('primary', false, fallbacks, 17, {
    responseMode: 'json',
  });
  handle.ensureModel({ keyId: 'primary', modelId: 'first-model', providerId });
  handle.setProviderFallbacks(providerId, fallbacks);
  handle.setProviderOutputCap(providerId, 17);
  handle.setProviderGeneration(providerId, { responseMode: 'json' });
  const terminal = await handle.models.completeSimple(
    handle.models.getModel(providerId, 'first-model')!,
    { messages: [{ role: 'user', content: 'fixture question', timestamp: 0 }] },
  );
  expect(
    observed.map((call) => [
      call.host,
      call.keyMatches,
      call.body.model,
      call.body.max_tokens,
      call.body.stream,
    ]),
  ).toEqual([
    ['primary.scripted.invalid', true, 'first-model', 17, false],
    ['secondary.scripted.invalid', true, 'second-model', 17, false],
  ]);
  expect(terminal).toMatchObject({
    api: 'openai-completions',
    provider: 'secondary',
    model: 'second-model',
  });
  expect(terminal.diagnostics?.some((diagnostic) => diagnostic.type === 'closure.fallback')).toBe(
    true,
  );
});

it('streamingDisabled uses Pi JSON and gateway declaration replacement keeps its order', async () => {
  configured(true);
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    return response(String(body.model));
  });
  const handle = createGatewayModels();
  handle.ensureModel({ keyId: 'primary', modelId: 'first-model' });
  const messages = [
    {
      role: 'system' as const,
      content: 'fixture',
      timestamp: 0,
      toolsAdded: [
        { name: 'replace', description: 'old', parameters: { type: 'object' } as never },
      ],
    },
    { role: 'user' as const, content: 'fixture question', timestamp: 0 },
    {
      role: 'system' as const,
      content: '',
      timestamp: 0,
      toolsRemoved: [{ name: 'replace' }],
      toolsAdded: [
        { name: 'replace', description: 'new', parameters: { type: 'object' } as never },
      ],
    },
  ];
  expect(mapTranscriptToWire(messages).tools).toMatchObject([
    { name: 'replace', description: 'new' },
  ]);
  const terminal = await handle.models.completeSimple(
    handle.models.getModel('primary', 'first-model')!,
    { messages },
  );
  expect(terminal.api).toBe('openai-completions');
  expect(bodies[0].stream).toBe(false);
  expect(bodies[0].tools).toMatchObject([{ function: { name: 'replace', description: 'new' } }]);
});

it.each(['antigravity-cli', 'claude-code-cli'] as const)(
  'refuses raw %s generation without a native carrier before provider I/O',
  async (protocol) => {
    fixture.config = {
      keys: [
        {
          id: 'external',
          name: 'Synthetic CLI',
          protocol,
          cliExecutable: 'fixture-owned',
          models: [{ id: 'cli-model', alias: 'CLI model', capability: 'text', enabled: true }],
        },
      ],
    };
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { handleGenerateText, handleGenerateTextStream } = await import(
      '../../main/ipc/modelGatewayIpc'
    );
    const payload = {
      ref: { keyId: 'external', modelId: 'cli-model' },
      request: { model: 'cli-model', messages: [{ role: 'user' as const, content: 'fixture' }] },
    };
    await expect(handleGenerateText(payload)).rejects.toThrow('external-native-carrier-required');
    await expect(handleGenerateTextStream(payload, undefined, () => undefined)).rejects.toThrow(
      'external-native-carrier-required',
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('refuses retired codex-cli generation before provider I/O with manual-reselect error', async () => {
  fixture.config = {
    keys: [
      {
        id: 'external',
        name: 'Retired Codex CLI',
        protocol: 'codex-cli',
        cliExecutable: 'fixture-owned',
        models: [{ id: 'cli-model', alias: 'CLI model', capability: 'text', enabled: true }],
      },
    ],
  };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { handleGenerateText, handleGenerateTextStream } = await import(
    '../../main/ipc/modelGatewayIpc'
  );
  const payload = {
    ref: { keyId: 'external', modelId: 'cli-model' },
    request: { model: 'cli-model', messages: [{ role: 'user' as const, content: 'fixture' }] },
  };
  await expect(handleGenerateText(payload)).rejects.toThrow('codex-cli-retired-manual-reselect');
  await expect(handleGenerateTextStream(payload, undefined, () => undefined)).rejects.toThrow(
    'codex-cli-retired-manual-reselect',
  );
  expect(fetch).not.toHaveBeenCalled();
});

it.each([false, true])(
  'D4 ordinary Main text handlers refuse plan selection with API credentials=%s, including fallback lists',
  async (credentials) => {
    configured();
    fixture.config!.keys.unshift({
      id: 'plan',
      name: 'Selected plan',
      protocol: 'openai-chatgpt',
      ...(credentials
        ? {
            baseUrl: 'https://must-not-bill.scripted.invalid',
            apiKey: 'synthetic-not-api-authority',
          }
        : {}),
      models: [{ id: 'gpt-6.1-sol', alias: 'Selected plan', capability: 'text', enabled: true }],
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { handleGenerateText, handleGenerateTextStream } = await import(
      '../../main/ipc/modelGatewayIpc'
    );
    const payload = {
      ref: { keyId: 'plan', modelId: 'gpt-6.1-sol' },
      request: {
        model: 'gpt-6.1-sol',
        messages: [{ role: 'user' as const, content: 'must remain native plan' }],
      },
    };
    for (const fallbacks of [undefined, [{ ref: { keyId: 'primary', modelId: 'first-model' } }]]) {
      await expect(handleGenerateText({ ...payload, fallbacks })).rejects.toThrow(
        'chatgpt-plan-native-admission-required',
      );
      await expect(
        handleGenerateTextStream({ ...payload, fallbacks }, undefined, () => undefined),
      ).rejects.toThrow('chatgpt-plan-native-admission-required');
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('D4 ordinary Main fallback skips a selected plan entry with trace without billing it as a paid API attempt', async () => {
  configured();
  fixture.config!.keys.push({
    id: 'plan',
    name: 'Selected plan',
    protocol: 'openai-chatgpt',
    baseUrl: 'https://must-not-bill.scripted.invalid',
    apiKey: 'synthetic-not-api-authority',
    models: [{ id: 'gpt-6.1-sol', alias: 'Selected plan', capability: 'text', enabled: true }],
  });
  const fetch = vi.fn(
    async (_input: unknown) =>
      new Response(JSON.stringify({ error: { message: 'fixture unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetch);
  const { handleGenerateText } = await import('../../main/ipc/modelGatewayIpc');
  await expect(
    handleGenerateText({
      ref: { keyId: 'primary', modelId: 'first-model' },
      request: { model: 'first-model', messages: [{ role: 'user', content: 'fixture' }] },
      fallbacks: [
        { ref: { keyId: 'plan', modelId: 'gpt-6.1-sol' } },
        { ref: { keyId: 'secondary', modelId: 'second-model' } },
      ],
    }),
  ).rejects.toThrow('chatgpt-plan-native-admission-required');
  expect(fetch).toHaveBeenCalledTimes(2);
  const urls = fetch.mock.calls.map(([input]) => String(input));
  expect(urls.every((url) => !url.includes('must-not-bill.scripted.invalid'))).toBe(true);
  expect(urls[0]).toContain('primary.scripted.invalid');
  expect(urls[1]).toContain('secondary.scripted.invalid');
});

it('D4 ordinary Main image, embedding and rerank handlers refuse selected plan before any physical I/O', async () => {
  fixture.config = {
    keys: [
      {
        id: 'plan',
        name: 'Selected plan',
        protocol: 'openai-chatgpt',
        baseUrl: 'https://must-not-bill.scripted.invalid',
        apiKey: 'synthetic-not-api-authority',
        models: [{ id: 'gpt-6.1-sol', alias: 'Selected plan', capability: 'text', enabled: true }],
      },
    ],
  };
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { handleGenerateImage, handleGenerateEmbedding, handleRerank } = await import(
    '../../main/ipc/modelGatewayIpc'
  );
  const ref = { keyId: 'plan', modelId: 'gpt-6.1-sol' };
  await expect(
    handleGenerateImage({ ref, request: { model: ref.modelId, prompt: 'fixture' } }),
  ).rejects.toThrow('chatgpt-plan-native-admission-required');
  await expect(handleGenerateEmbedding({ ref, request: { input: ['fixture'] } })).rejects.toThrow(
    'chatgpt-plan-native-admission-required',
  );
  await expect(
    handleRerank({ ref, request: { query: 'fixture', documents: ['fixture'] } }),
  ).rejects.toThrow('chatgpt-plan-native-admission-required');
  expect(fetch).not.toHaveBeenCalled();
});
