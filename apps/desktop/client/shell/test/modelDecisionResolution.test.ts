import { describe, expect, it, vi } from 'vitest';
import type { ApiKeyEntry, ModelConfig } from '@closure/shared-contracts';

// These resolution checks must not initialize the native host or dispatch a call.
// The protocol barrel starts unrelated CLI/transport dependency graphs. Keep real
// protocol errors, but fail if this pure configuration test attempts transport.
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  ...(await import('../../../../../packages/model-protocols/src/errors')),
  generateImage: () => {
    throw new Error('Unexpected image dispatch');
  },
  generateEmbeddings: () => {
    throw new Error('Unexpected embedding dispatch');
  },
  rerank: () => {
    throw new Error('Unexpected reranking dispatch');
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedHostContextOneShot: () => {
    throw new Error('Unexpected native dispatch');
  },
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/piTextCarrier', () => ({
  classifyPiTextFailure: () => {
    throw new Error('Unexpected physical failure');
  },
  generatePiTextAttempt: () => {
    throw new Error('Unexpected physical dispatch');
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => {
    throw new Error('Tests supply their exact model configuration');
  },
}));
import { resolveDefaultNativeModelRef, resolveModel } from '../main/ipc/modelGatewayIpc';

describe('decision connections stay outside generation resolution', () => {
  const judge: ApiKeyEntry = {
    id: 'judge',
    name: 'Decision',
    protocol: 'openai-compatible',
    apiKey: 'owned-not-sent',
    decision: {
      backend: 'google-decisions',
      endpoint: 'https://decision.example/v1beta/decisions',
    },
    models: [{ id: 'gemini-decision-1', alias: 'Judge', capability: 'decision', enabled: true }],
  };
  const generator: ApiKeyEntry = {
    id: 'generator',
    name: 'Writer',
    protocol: 'openai-compatible',
    apiKey: 'owned-not-sent',
    baseUrl: 'https://generation.example/v1',
    models: [{ id: 'writer', alias: 'Writer', capability: 'text', enabled: true }],
  };

  it('skips a leading decision connection for both automatic generation entry points', () => {
    const config: ModelConfig = { keys: [judge, generator] };
    expect(resolveDefaultNativeModelRef(config)).toEqual({ keyId: 'generator', modelId: 'writer' });
    expect(resolveModel({ keyId: 'default', modelId: 'default' }, config)).toMatchObject({
      keyId: 'generator',
      modelId: 'writer',
      capability: 'text',
    });
  });

  it('rejects an explicit judge before trying chat credentials or endpoints', () => {
    const config: ModelConfig = { keys: [judge, generator] };
    expect(() => resolveModel({ keyId: 'judge', modelId: 'gemini-decision-1' }, config)).toThrow(
      'decision-model-requires-decision-gateway',
    );
  });

  it('does not substitute a decision model when no generation model is configured', () => {
    expect(() => resolveDefaultNativeModelRef({ keys: [judge] })).toThrow('No enabled model');
    expect(() => resolveModel({ keyId: 'default', modelId: 'default' }, { keys: [judge] })).toThrow(
      'unknown key',
    );
  });
});
