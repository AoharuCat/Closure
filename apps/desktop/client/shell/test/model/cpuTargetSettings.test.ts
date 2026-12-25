import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { targets, withTarget } from './cpuTargetFixtures';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { EmbeddingSettings } from '../../main/model/embeddingSettings';

vi.mock('../../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission() {},
  vectorIntegrationAvailable: () => false,
}));
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveModel: () => {
    throw new Error('TEST no remote model');
  },
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@closure/model-protocols', () => ({
  generateEmbeddings: () => {
    throw new Error('TEST HTTP must not execute');
  },
}));
vi.mock('@closure/pi-runtime-host/model/localEmbedding/artifactStore', () => ({
  ArtifactStore: class {
    subscribe() {
      return () => {};
    }
    get snapshot() {
      return {
        phase: 'unknown',
        operationId: null,
        catalogId: 'TEST',
        totalFiles: 12,
        totalBytes: 0,
        verifiedFiles: null,
        receivedBytes: null,
        errorCode: null,
        canRetry: false,
      };
    }
  },
}));
it('reports the current target catalog qualification without claiming artifact residency or index readiness', async () => {
  for (const target of [...targets, { platform: 'freebsd', arch: 'x64' }])
    await withTarget(target, async () => {
      const resources = createLocalResources(),
        base = path.resolve('TEST-settings-no-files');
      const settings = new EmbeddingSettings({
        packageRoot: base,
        writableRoot: base,
        runtimeDirectory: base,
        workerEntry: base,
        vectorDirectory: base,
        utility: {
          fork() {
            throw new Error('TEST status must not launch');
          },
        },
        resources,
        readConfig: () => ({ keys: [], embeddingBackend: 'local' }),
        retireVector: async () => {},
        publishedVectorOwner: () => undefined,
        prepareVector() {
          throw new Error('TEST status must not build vectors');
        },
      });
      expect(settings.snapshot.catalog.supported).toBe(
        target.platform === 'win32' && target.arch === 'x64',
      );
      expect(settings.snapshot).toMatchObject({
        runtime: { phase: 'unloaded' },
        artifacts: { phase: 'unknown' },
        vectorAdmission: false,
        activeBackend: null,
      });
      await settings.finishQuit();
    });
});
