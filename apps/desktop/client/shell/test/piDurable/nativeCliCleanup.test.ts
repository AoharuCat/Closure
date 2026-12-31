import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { CliProviderAdapter, ResolvedModel } from '@closure/shared-contracts';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP');
    },
    resolveModel: () => {
      throw new Error('fixture injects model');
    },
  })),
);
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { rmBestEffort } from './piDurableFixture';

it('keeps the first native provider failure when owned cancellation cleanup also throws', async () => {
  const projectPath = mkdtempSync(join(tmpdir(), 'closure-cli-cleanup-'));
  _setModelConfigDirForTest(join(projectPath, 'isolated-config'));
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities: {
      text: true,
      closureTools: true,
      streaming: true,
      structuredOutput: false,
      vision: false,
      toolIsolation: 'verified',
      dynamicTools: 'live',
      roundLimit: 'provider',
      usage: 'turn',
      exactResume: false,
    },
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'catalog',
      checkedAt: 1,
      models: [],
    }),
    runTurn: async () => {
      throw new Error('owned-first-provider-failure');
    },
    cancel: () => {
      throw new Error('owned-secondary-cleanup-failure');
    },
  };
  const unregister = registerCliProviderAdapter(adapter);
  const host = await openClosureDialogueHost({
    projectPath,
    qualifyExternalTurn: () => undefined,
    resolveExternalTurnMode: () => 'text-only',
    resolveExternalModel: () =>
      ({ protocol: 'claude-code-cli', cliExecutable: 'owned-fixture' }) as ResolvedModel,
    gateway: createGatewayModels({
      gatewayDispatch: async () => {
        throw new Error('unexpected HTTP');
      },
    }),
  });
  try {
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'cleanup-session',
        requestId: 'cleanup-request',
        userContent: 'Owned fixture',
        modelRef: { keyId: 'owned-key', modelId: 'owned-model' },
        tools: [],
        permissionMode: 'suggest',
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => ({ output: 'unused' }),
    );
    expect(result).toMatchObject({ status: 'error', error: 'owned-first-provider-failure' });
  } finally {
    await host.close();
    unregister();
    _setModelConfigDirForTest(null);
    rmBestEffort(projectPath);
  }
});
