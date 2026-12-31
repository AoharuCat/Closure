import { vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type { GenerateTextPayload, TextGenerationResponse } from '@closure/shared-contracts';

// Only the headless transport/home and external provider are controlled. All
// originals, workbench answers, accepted tool tasks, writers and receipts are real.
const transport = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  provider: undefined as ((payload: GenerateTextPayload) => TextGenerationResponse) | undefined,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => transport.home,
    default: { ...actual, homedir: () => transport.home },
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => transport.home,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
    ipcMain: {
      handle: (name: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
        transport.handlers.set(name, handler),
    },
  };
});
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const actual = await original<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: () => ({
      keyId: 'atlas-write-offline',
      modelId: 'controlled-answer',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://offline.invalid',
      apiKey: 'TEST no network',
      capability: 'text' as const,
    }),
  };
});
vi.mock('../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: () => ({
      keyId: 'atlas-write-offline',
      modelId: 'controlled-answer',
      protocol: 'openai-compatible' as const,
      baseUrl: 'http://offline.invalid',
      apiKey: 'TEST no network',
      capability: 'text' as const,
    }),
    handleGenerateText: async (payload: GenerateTextPayload) => {
      if (!transport.provider) throw new Error('TEST unexpected external model invocation');
      return transport.provider(payload);
    },
    handleGenerateTextStream: async (payload: GenerateTextPayload) => {
      if (!transport.provider) throw new Error('TEST unexpected external model invocation');
      return transport.provider(payload);
    },
  };
});

export { transport };
