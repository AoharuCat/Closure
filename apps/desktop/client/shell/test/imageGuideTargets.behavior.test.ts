import { beforeEach, describe, expect, it, vi } from 'vitest';
const { readConfig, resolve } = vi.hoisted(() => ({ readConfig: vi.fn(), resolve: vi.fn() }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: readConfig,
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({ resolveModel: resolve }));
});
vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({ resolveModel: resolve }));
});
import {
  readImageOperationGuideTargets,
  prepareImageOperationTarget,
} from '../main/imageStudio/imageOperationTarget';

// Load the real shared-cleanup module during collection with this file's mocks installed.
await import('@closure/storage-engine/db');

beforeEach(() => {
  readConfig.mockReset();
  resolve.mockReset();
});
describe('readonly image target projection', () => {
  it('reports no configured targets without selecting a model or opening Studio', () => {
    readConfig.mockReturnValue({ keys: [] });
    expect(readImageOperationGuideTargets()).toEqual([]);
    expect(resolve).not.toHaveBeenCalled();
    expect(readConfig).toHaveBeenCalledOnce();
  });
  it('reuses the real preparation capability mapping and returns no credentials or remote success', () => {
    readConfig.mockReturnValue({
      keys: [
        {
          id: 'image',
          name: 'Selected image account',
          protocol: 'openai-compatible',
          apiKey: 'private-fixture-key',
          models: [
            {
              id: 'nai-diffusion-4-5-full',
              alias: 'Image',
              enabled: true,
              capability: 'image',
              imageApi: 'novelai',
            },
            { id: 'chat', alias: 'Chat', enabled: true, capability: 'text' },
          ],
        },
      ],
    });
    resolve.mockReturnValue({
      keyId: 'image',
      protocol: 'openai-compatible',
      modelId: 'nai-diffusion-4-5-full',
      capability: 'image',
    });
    const targets = readImageOperationGuideTargets();
    expect(targets).toHaveLength(1);
    expect(targets[0].capabilities).toEqual(
      prepareImageOperationTarget({ keyId: 'image', modelId: 'nai-diffusion-4-5-full' })
        .capabilities,
    );
    expect(targets[0].capabilities).toMatchObject({
      generation: 'configured',
      remoteVerification: 'unverified',
    });
    expect(JSON.stringify(targets)).not.toContain('private-fixture-key');
  });
});
