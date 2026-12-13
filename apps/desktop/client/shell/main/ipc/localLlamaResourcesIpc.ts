import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  localLlamaBindOptionsSchema,
  localLlamaDownloadProgressSchema,
  type LocalLlamaActionResult,
  type LocalLlamaBindOptions,
  type LocalLlamaDownloadProgress,
  type LocalLlamaResourceStatus,
} from '@closure/shared-contracts';
import { LOCAL_LLAMA_RESOURCES_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { defineGuardedIpcDomain } from '../security/guardedIpc';

export interface LocalLlamaResourcesIpcService {
  getStatus(): Promise<LocalLlamaResourceStatus>;
  download(): Promise<LocalLlamaActionResult>;
  downloadRuntime(): Promise<LocalLlamaActionResult>;
  cancelDownload(input?: { operationId?: string }): Promise<LocalLlamaActionResult>;
  load(): Promise<LocalLlamaActionResult>;
  unload(): Promise<LocalLlamaActionResult>;
  bindDefault(options?: Partial<LocalLlamaBindOptions>): Promise<LocalLlamaActionResult>;
  importLocalGguf?(parentWindow?: BrowserWindow | null): Promise<LocalLlamaActionResult>;
  subscribeProgress(listener: (progress: LocalLlamaDownloadProgress) => void): () => void;
}

export const localLlamaCancelDownloadInputSchema = z
  .strictObject({
    operationId: z.string().trim().min(1).max(128).optional(),
  })
  .optional();

const noArgsTupleSchema = z.union([z.tuple([]), z.tuple([z.undefined()])]);

import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';

const strictBindOptionsInputSchema = localLlamaBindOptionsSchema
  .extend({
    importLocalGguf: z.boolean().optional(),
  })
  .strict()
  .optional();

function assertNoUnexpectedArgs(args: readonly unknown[]): void {
  if (args.length > 0 && args[0] !== undefined) {
    throw new Error('local-llama-resources/invalid-arguments');
  }
}

export function registerLocalLlamaResourcesIpc(
  service: LocalLlamaResourcesIpcService,
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): () => void {
  const trustedDocument = documentUrl(rendererDocumentUrl);
  const assertSender = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !trustedDocument ||
      documentUrl(event.senderFrame.url) !== trustedDocument ||
      documentUrl(event.sender.getURL()) !== trustedDocument
    ) {
      throw new Error('local-llama-resources/untrusted-sender');
    }
  };

  const domain = defineGuardedIpcDomain({
    domain: 'local-ml',
    idempotent: false,
    syncPrecheck: true,
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS, {
    assertSender,
    handler: (_event, ...args: unknown[]) => {
      assertNoUnexpectedArgs(args);
      return service.getStatus();
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD, {
    assertSender,
    handler: (_event, ...args: unknown[]) => {
      assertNoUnexpectedArgs(args);
      return service.download();
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME, {
    frame: 'main',
    syncPrecheck: true,
    schema: noArgsTupleSchema,
    validateArgsTuple: true,
    handler: (event) => {
      assertSender(event);
      return service.downloadRuntime();
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD, {
    assertSender,
    handler: (_event, raw?: unknown) => {
      const parsed = localLlamaCancelDownloadInputSchema.parse(raw);
      return service.cancelDownload(parsed);
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD, {
    assertSender,
    handler: (_event, ...args: unknown[]) => {
      assertNoUnexpectedArgs(args);
      return service.load();
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD, {
    assertSender,
    handler: (_event, ...args: unknown[]) => {
      assertNoUnexpectedArgs(args);
      return service.unload();
    },
  });

  domain.handle(LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT, {
    assertSender,
    handler: (_event, raw?: unknown) => {
      const parsed = strictBindOptionsInputSchema.parse(raw);
      if (parsed?.importLocalGguf) {
        if (service.importLocalGguf) {
          return service.importLocalGguf(getMainWindow());
        }
      }
      if (!parsed) {
        return service.bindDefault(undefined);
      }
      const { importLocalGguf: _ignored, ...bindOpts } = parsed;
      return service.bindDefault(bindOpts);
    },
  });

  const unsubscribe = service.subscribeProgress((progress) => {
    const validated = localLlamaDownloadProgressSchema.parse(progress);
    const window = getMainWindow();
    if (
      window &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      trustedDocument &&
      documentUrl(window.webContents.getURL()) === trustedDocument
    ) {
      window.webContents.send(LOCAL_LLAMA_RESOURCES_CHANNELS.PROGRESS_EVENT, validated);
    }
  });

  return () => {
    unsubscribe();
    domain.dispose();
  };
}
