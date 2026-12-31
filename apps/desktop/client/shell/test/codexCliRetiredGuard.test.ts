import { describe, expect, it, vi } from 'vitest';
import type { CliProviderAdapter, ModelConfig } from '@closure/shared-contracts';

const state = vi.hoisted(() => ({ config: undefined as ModelConfig | undefined }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => state.config,
}));

import {
  discoverCliProvider,
  getCliProviderAdapter,
  registerCliProviderAdapter,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { resolveModel } from '../main/ipc/modelGatewayIpc';

describe('Codex CLI retirement guard', () => {
  it('refuses registering a codex-cli provider adapter', () => {
    const adapter: CliProviderAdapter = {
      protocol: 'codex-cli',
      capabilities: {
        text: true,
        closureTools: false,
        streaming: false,
        structuredOutput: false,
        vision: false,
        toolIsolation: 'unverified',
        dynamicTools: 'unverified',
        roundLimit: 'provider',
        usage: 'turn',
        exactResume: false,
      },
      discover: async () => ({
        protocol: 'codex-cli',
        status: 'unavailable',
        checkedAt: Date.now(),
        models: [],
      }),
      runTurn: async () => {
        throw new Error('retired');
      },
    };
    expect(() => registerCliProviderAdapter(adapter)).toThrow('codex-cli-retired-manual-reselect');
    expect(getCliProviderAdapter('codex-cli')).toBeUndefined();
  });

  it('reports codex-cli discovery as unavailable with retirement detail', async () => {
    const res = await discoverCliProvider({ protocol: 'codex-cli' });
    expect(res.protocol).toBe('codex-cli');
    expect(res.status).toBe('unavailable');
    expect(res.models).toEqual([]);
    expect(res.detail).toBe('codex-cli-retired-manual-reselect');
  });

  it('rejects resolving a legacy saved codex-cli model with manual-reselect error', () => {
    state.config = {
      keys: [
        {
          id: 'legacy-codex',
          name: 'Legacy Codex CLI',
          protocol: 'codex-cli',
          apiKey: '',
          cliExecutable: 'codex',
          models: [{ id: 'gpt-5-codex', capability: 'text', enabled: true }],
        },
      ],
    } as ModelConfig;
    expect(() => resolveModel({ keyId: 'legacy-codex', modelId: 'gpt-5-codex' })).toThrow(
      'codex-cli-retired-manual-reselect',
    );
  });
});
