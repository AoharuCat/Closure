import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  type RerankerResourceCommand,
  type RerankerResourceResult,
  type RerankerResourceSnapshot,
} from '@closure/shared-contracts';
import {
  RERANKER_RESOURCES_CHANNELS,
  rerankerResourceCommandSchema,
} from '@closure/shared-contracts/server';
import { defineGuardedIpcDomain } from '../security/guardedIpc';

import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';

export interface RerankerResourcesIpcService {
  read(): Promise<RerankerResourceSnapshot>;
  command(input: RerankerResourceCommand): Promise<RerankerResourceResult>;
  subscribe(listener: (status: RerankerResourceSnapshot) => void): () => void;
}

export function registerRerankerResourcesIpc(
  service: RerankerResourcesIpcService,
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
      throw new Error('reranker-resources/untrusted-sender');
    }
  };

  const domain = defineGuardedIpcDomain({
    domain: 'local-ml',
    idempotent: false,
    syncPrecheck: true,
    assertSender,
  });

  domain.handle(RERANKER_RESOURCES_CHANNELS.read, () => service.read());
  domain.handle(RERANKER_RESOURCES_CHANNELS.command, (_event, raw: unknown) =>
    service.command(rerankerResourceCommandSchema.parse(raw)),
  );

  const unsubscribe = service.subscribe((status) => {
    const window = getMainWindow();
    if (
      window &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      trustedDocument &&
      documentUrl(window.webContents.getURL()) === trustedDocument
    ) {
      window.webContents.send(RERANKER_RESOURCES_CHANNELS.changed, status);
    }
  });

  return () => {
    unsubscribe();
    domain.dispose();
  };
}
