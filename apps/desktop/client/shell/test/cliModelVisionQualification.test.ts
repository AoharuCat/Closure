import { describe, expect, it, vi } from 'vitest';
import type {
  CliCapabilities,
  CliPreparedTurn,
  CliProviderAdapter,
  ModelConfig,
  ResolvedModel,
} from '@closure/shared-contracts';
import { resolveModel } from '../main/ipc/modelGatewayIpc';
import { qualifyCliExecution } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { createAntigravityCliAdapter } from '../main/runtime/cliBridge/antigravityAdapter';

const capabilities: CliCapabilities = {
  text: true,
  closureTools: false,
  streaming: true,
  structuredOutput: false,
  vision: true,
  nativeImageInput: 'unverified',
  toolIsolation: 'verified',
  dynamicTools: 'unverified',
  roundLimit: 'provider',
  usage: 'turn',
  exactResume: false,
};
const config = (modelId: string): ModelConfig => ({
  keys: [
    {
      id: 'selected',
      name: 'Selected',
      protocol: 'claude-code-cli',
      cliExecutable: 'owned-metadata-fixture',
      models: [
        {
          id: modelId,
          alias: 'No capability claim in this label',
          capability: 'text',
          enabled: true,
        },
      ],
    },
  ],
});

describe('main model vision facts at fresh CLI qualification', () => {
  it.each(['openai-compatible', 'claude-code-cli'] as const)(
    'resolves the same saved vision declaration for %s',
    (protocol) => {
      for (const vision of [true, false, undefined]) {
        const configured = config('unknown-owned-model');
        configured.keys[0].protocol = protocol;
        if (protocol === 'openai-compatible') {
          configured.keys[0].baseUrl = 'http://127.0.0.1:1';
          configured.keys[0].apiKey = 'owned-not-sent';
        }
        if (vision !== undefined) configured.keys[0].models[0].defaults = { vision };
        const resolved = resolveModel(
          { keyId: 'selected', modelId: 'unknown-owned-model' },
          configured,
        );
        if (vision === undefined) expect(resolved).not.toHaveProperty('vision');
        else expect(resolved.vision).toBe(vision);
      }
    },
  );
  it('reports AGY model vision without claiming qualification of its original-media carrier', () => {
    const adapter = createAntigravityCliAdapter({
      registry: () => undefined,
      resolveModelRef: () => {
        throw new Error('No model resolution');
      },
      consentStore: () => {
        throw new Error('No consent/configuration read');
      },
    });
    expect(adapter.capabilities).toMatchObject({ vision: false, nativeImageInput: 'unverified' });
  });
  it.each(['gpt-4o', 'unknown-owned-model'])(
    'preserves the existing API central fact for %s without adopting universal adapter vision',
    async (modelId) => {
      const selected = resolveModel({ keyId: 'selected', modelId }, config(modelId));
      if (modelId === 'gpt-4o') expect(selected.vision).toBe(true);
      else expect(selected).not.toHaveProperty('vision');
      const qualify = vi.fn<NonNullable<CliProviderAdapter['qualifyTurn']>>(
        async () => capabilities,
      );
      const run = vi.fn(async () => {
        throw new Error('No physical invocation');
      });
      const adapter: CliProviderAdapter = {
        protocol: 'claude-code-cli',
        capabilities,
        qualifyTurn: qualify,
        discover: async () => {
          throw new Error('No discovery');
        },
        runTurn: run,
      };
      const result = await qualifyCliExecution(adapter, selected, undefined, undefined, {
        captureArtifacts: false,
      });
      expect(qualify).toHaveBeenCalledOnce();
      if (modelId === 'gpt-4o') expect(qualify.mock.calls[0][0].modelVision).toBe(true);
      else expect(qualify.mock.calls[0][0]).not.toHaveProperty('modelVision');
      expect(result.capabilities.nativeImageInput).toBe('unverified');
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each([true, false, undefined])(
    'passes only the selected main fact %s to execution preparation and retains its live source check',
    async (modelVision) => {
      let current = true;
      const run = vi.fn(async () => {
        throw new Error('No physical invocation');
      });
      const assertCurrent = vi.fn(async () => {
        if (!current) throw new Error('owned-selected-source-changed');
      });
      const close = vi.fn(async () => undefined);
      const prepare = vi.fn<NonNullable<CliProviderAdapter['prepareTurn']>>(async () => ({
        qualification: capabilities,
        assertCurrent,
        run,
        close,
      }));
      const adapter: CliProviderAdapter = {
        protocol: 'claude-code-cli',
        capabilities,
        prepareTurn: prepare,
        discover: async () => {
          throw new Error('No discovery');
        },
        runTurn: run,
      };
      const model = {
        ...resolveModel(
          { keyId: 'selected', modelId: 'unknown-owned-model' },
          config('unknown-owned-model'),
        ),
        ...(modelVision === undefined ? {} : { vision: modelVision }),
      } as ResolvedModel;
      let prepared: CliPreparedTurn | undefined;
      try {
        prepared = (
          await qualifyCliExecution(adapter, model, undefined, undefined, {
            scope: {
              projectPath: process.cwd(),
              sessionId: 'owned-physical',
              requestId: 'owned-original',
              conversationId: '11',
            },
          })
        ).prepared;
        expect(prepare).toHaveBeenCalledOnce();
        if (modelVision === undefined)
          expect(prepare.mock.calls[0][0]).not.toHaveProperty('modelVision');
        else expect(prepare.mock.calls[0][0].modelVision).toBe(modelVision);
        expect(prepared).toBeDefined();
        current = false;
        await expect(prepared!.assertCurrent(new AbortController().signal)).rejects.toThrow(
          'owned-selected-source-changed',
        );
        expect(run).not.toHaveBeenCalled();
      } finally {
        await prepared?.close();
      }
      expect(close).toHaveBeenCalledOnce();
    },
  );
});
