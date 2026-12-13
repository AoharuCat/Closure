import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ResolvedModel } from '@closure/shared-contracts';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => path.join(process.resourcesPath, 'app.asar'),
    getPath: () => path.resolve(process.env.HOME ?? os.homedir(), 'first-provider-app-data'),
  },
  utilityProcess: { fork: vi.fn() },
}));
vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], embeddingBackend: 'remote' }),
  updateModelConfigFromMain: vi.fn(),
  setEmbeddingConfigurationChanged: vi.fn(),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => model,
  resolveModel: () => model,
}));
vi.mock('../main/db/index', () => ({ getDb: () => ({ prepare: () => ({ all: () => [] }) }) }));
vi.mock('../main/db/projectRepository', () => ({
  listProjects: () => [],
  getProjectById: () => undefined,
}));
vi.mock('../main/db/craftKbPaths', () => ({ listCraftMdFiles: () => [] }));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

import { createProductionEmbeddingSettings } from '../main/model/embeddingSettingsProduction';
import {
  closeVectorIntegration,
  embedVectorDocument,
  pendingVectorGeneration,
  publishedVectorIntegrationOwner,
} from '../main/db/vectorIntegration';

let server: Server;
let model: ResolvedModel;
const requests: Array<{ input: string[] }> = [];
const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
Object.defineProperty(process, 'resourcesPath', {
  configurable: true,
  value: path.resolve(process.env.HOME ?? os.homedir(), 'first-provider-resources'),
});
beforeAll(async () => {
  server = createServer(async (request, response) => {
    const pieces: Buffer[] = [];
    for await (const piece of request) pieces.push(Buffer.from(piece));
    requests.push(JSON.parse(Buffer.concat(pieces).toString()) as { input: string[] });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        data: [{ index: 0, embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 2 : 0)) }],
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST listener');
  model = {
    keyId: 'TEST-initial',
    modelId: 'TEST-initial-1536',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'TEST-secret',
  };
});
afterAll(async () => {
  await closeVectorIntegration();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
  else Reflect.deleteProperty(process, 'resourcesPath');
});
it('really installs the first verified remote provider for empty trusted inventory and serves newly arriving text', async () => {
  const service = createProductionEmbeddingSettings();
  await service.restoreStartup();
  const owner = publishedVectorIntegrationOwner();
  expect(owner).toBeDefined();
  expect(owner!.provider.descriptor).toMatchObject({
    mode: 'remote',
    model: 'TEST-initial-1536',
    dimension: 1536,
  });
  expect(service.snapshot).toMatchObject({
    activeBackend: 'remote',
    runtime: { phase: 'ready' },
    activation: { phase: 'provider-active' },
  });
  expect(pendingVectorGeneration()).toBeUndefined(); // No fake zero-source generation/receipt.
  const vector = await embedVectorDocument('First newly arriving text', {
    projectId: 'new-project',
    generation: 'first-content',
  });
  expect(vector).toHaveLength(1536);
  expect(requests).toHaveLength(2);
  expect(requests[1]!.input).toEqual(['First newly arriving text']);
  await service.prepareQuit();
  await closeVectorIntegration(async () => {});
  await service.finishQuit();
  expect(publishedVectorIntegrationOwner()).toBeUndefined();
});
